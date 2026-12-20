// ===================================================================
//  game.ts — игровой цикл: вопрос → конец раунда → показ ответа →
//            (1.5s) → скоринг → кулдаун → следующий вопрос
// ===================================================================

import { getQuestions } from './db.js';
import { mediaUrlFor } from './media_url.js';
import { normalizeAnswer, answerVariants, rawAnswerParts } from './answer_clean.js';
import * as dbAnswers from './db_answers.js';
import {
  recordAnswer,
  recordAnswerRejected,
  recordAnswerScored,
  recordGameFinished,
  recordGameStarted,
  recordQuestionShown,
  recordRoomStopped,
} from './metrics.js';
import * as sessions from './sessions.js';
import type { GameConfig, DBQuestion, LeaderboardEntry, MatchAnswer } from './types.js';

export type BroadcastFn = (gameId: string, message: Record<string, unknown>) => void;

/** Структурная строка события игры в stdout: `[EVENT] NAME {json}`. */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.log(`[EVENT] ${event} ${JSON.stringify(fields)}`);
}

export type GameState = 'IDLE' | 'QUESTION' | 'ENDING' | 'PAUSED' | 'GAME_OVER';

/** Задержка между ROUND_ENDED/SHOW_CORRECT_ANSWER и скорингом (см. docs/API.md) */
// Окно показа правильного ответа приходит из конфига (ENDING_MS, по умолчанию 1500 мс):
// раньше константа здесь задавала минимум партии — 36 вопросов не могли пройти быстрее 54 с.
const ENDING_MS_DEFAULT = 1500;

type TimerKey = 'questionTimer' | 'endingTimer' | 'cooldownTimer' | 'pauseTimer';

/** Кто сообщает GameManager, есть ли в комнате живые сокеты (политика GC). */
export interface RoomReaperPolicy {
  /** Через сколько мс после последней активности комнату можно выбросить */
  idleMs: number;
  /** Через сколько мс без игроков активную игру останавливаем (по умолчанию = idleMs) */
  abandonMs?: number;
  hasSockets: (gameId: string) => boolean;
}

/**
 * Доставка колоды в комнату перед стартом. Раньше вопросы сиделись один раз
 * при запуске сервера, и второй турнир в той же комнате играл ту же колоду,
 * а комната с другим gameId стартовала пустой. Теперь сервер подаёт эту функцию
 * и она срабатывает на каждый старт игры — для любой комнаты.
 */
export type PrepareDeckFn = (
  gameId: string,
  options?: PrepareDeckOptions
) => { count: number; label?: string };

/** Выбор колоды: пусто — все играбельные вопросы банка. */
export interface PrepareDeckOptions {
  packageId?: string | null;
}

export interface StartGameResult {
  ok: boolean;
  questions: number;
  packageId: string | null;
  error?: string;
}

interface Room {
  state: GameState;
  questions: DBQuestion[];
  /** индекс текущего вопроса, 0-based; -1 пока игра не начата */
  currentIndex: number;
  ready: Set<string>;
  questionTimer: NodeJS.Timeout | null;
  endingTimer: NodeJS.Timeout | null;
  cooldownTimer: NodeJS.Timeout | null;
  pauseTimer: NodeJS.Timeout | null;
  /** последнее событие в комнате — по нему работает сборка мусора */
  lastActivityAt: number;
  /** когда стартовала текущая партия (null — игра не запускалась) */
  startedAt: number | null;
  /** выбранный пакет для колоды (null — все пакеты банка) */
  packageId: string | null;
  /** момент конца текущего вопроса (ms) — из него считается остаток раунда */
  questionDeadline: number | null;
  /** id текущей/последней партии в слое истории (game_sessions) */
  sessionId: string | null;
}

function emptyRoom(): Room {
  return {
    state: 'IDLE',
    questions: [],
    currentIndex: -1,
    ready: new Set<string>(),
    questionTimer: null,
    endingTimer: null,
    cooldownTimer: null,
    pauseTimer: null,
    lastActivityAt: Date.now(),
    startedAt: null,
    packageId: null,
    questionDeadline: null,
    sessionId: null,
  };
}

export interface GameStatus {
  type: 'GAME_STATE';
  gameId: string;
  state: GameState;
  isActive: boolean;
  isPaused: boolean;
  questionId: number | null;
  questionIndex: number | null;
  questionText: string;
  /** URL картинки текущего вопроса ('' — картинки нет) */
  mediaUrl: string;
  /** описание картинки для alt */
  mediaDesc: string;
  timeLeft: number;
  totalQuestions: number;
  leaderboard: LeaderboardEntry[];
  readyTeams: string[];
}

/** Строка списка комнат для админки и экрана хоста. */
export interface RoomSummary {
  gameId: string;
  state: GameState;
  questionIndex: number | null;
  totalQuestions: number;
  readyTeams: string[];
  pollers: boolean;
  startedAt: number | null;
  packageId: string | null;
  lastActivityAt: number;
  /** id партии в истории (game_sessions); null — игра не запускалась */
  sessionId: string | null;
}

// Короткая цитата для лога: длинные тексты не нужны в журнале.
function brief(value: unknown, max = 70): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export class GameManager {
  private rooms = new Map<string, Room>();
  private readonly reaper?: RoomReaperPolicy;

  constructor(
    private readonly broadcast: BroadcastFn,
    private readonly config: GameConfig,
    reaper?: RoomReaperPolicy,
    private readonly prepareDeck?: PrepareDeckFn
  ) {
    this.reaper = reaper;
  }

  // ---------------------------------------------------------------
  //  Внутреннее
  // ---------------------------------------------------------------

  private getRoom(gameId: string): Room {
    let room = this.rooms.get(gameId);
    if (!room) {
      room = emptyRoom();
      this.rooms.set(gameId, room);
    }
    room.lastActivityAt = Date.now();
    return room;
  }

  /** Таймер с unref(): сам по себе он не должен держать процесс живым. */
  private arm(room: Room, key: TimerKey, ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      room[key] = null;
      fn();
    }, ms);
    timer.unref();
    room[key] = timer;
  }

  private clearTimers(room: Room): void {
    for (const key of ['questionTimer', 'endingTimer', 'cooldownTimer', 'pauseTimer'] as const) {
      if (room[key]) {
        clearTimeout(room[key] as NodeJS.Timeout);
        room[key] = null;
      }
    }
  }

  private currentQuestion(room: Room): DBQuestion | undefined {
    return room.currentIndex >= 0 ? room.questions[room.currentIndex] : undefined;
  }

  private leaderboard(gameId: string): LeaderboardEntry[] {
    return dbAnswers.recomputeLeaderboard(gameId, this.config.POINTS_PER_CORRECT);
  }

  // ---------------------------------------------------------------
  //  Публичный API
  // ---------------------------------------------------------------

  getStatus(gameId: string): GameStatus {
    // Только чтение: раньше здесь вызывался getRoom(), который создавал
    // комнату на любой запрос — зритель с произвольным gameId (или сканер)
    // оставлял её в памяти навсегда.
    const room = this.rooms.get(gameId) ?? emptyRoom();
    const question = this.currentQuestion(room);
    return {
      type: 'GAME_STATE',
      gameId,
      state: room.state,
      isActive: room.state === 'QUESTION' || room.state === 'ENDING' || room.state === 'PAUSED',
      isPaused: room.state === 'PAUSED',
      questionId: question?.question_id ?? null,
      questionIndex: room.currentIndex >= 0 ? room.currentIndex + 1 : null,
      questionText: question?.question_text ?? '',
      mediaUrl: mediaUrlFor(question?.media_path),
      mediaDesc: question?.media_desc ?? '',
      timeLeft:
        room.state === 'QUESTION' && room.questionDeadline
          ? Math.max(0, room.questionDeadline - Date.now())
          : 0,
      totalQuestions: room.questions.length,
      leaderboard: this.leaderboard(gameId),
      readyTeams: Array.from(room.ready),
    };
  }

  startGame(gameId: string, options: PrepareDeckOptions = {}): StartGameResult {
    const room = this.getRoom(gameId);
    const packageId = options.packageId?.trim() || null;
    room.packageId = packageId;
    this.clearTimers(room);

    // Колода собирается на каждый старт: повторная игра в той же комнате
    // получает следующую порцию неигранных вопросов, а комната с другим
    // gameId — свою колоду, а не пустую таблицу.
    if (this.prepareDeck) {
      try {
        const prepared = this.prepareDeck(gameId, { packageId });
        if (prepared?.label) {
          console.log(`[GAME] ${gameId}: колода собрана — ${prepared.label}`);
        }
      } catch (err) {
        console.error(`[GAME] ${gameId}: не удалось собрать колоду: ${(err as Error).message}`);
        logEvent('GAME_START_FAILED', { gameId, error: (err as Error).message });
        room.state = 'GAME_OVER';
        room.questions = [];
        room.currentIndex = -1;
        this.broadcast(gameId, { type: 'GAME_OVER', leaderboard: [], finalScore: 0 });
        return {
          ok: false,
          questions: 0,
          packageId,
          error: `не удалось собрать колоду: ${(err as Error).message}`,
        };
      }
    }

    room.questions = getQuestions(gameId).slice(0, this.config.TOTAL_QUESTIONS);
    room.currentIndex = -1;
    room.ready = new Set<string>();
    room.startedAt = Date.now();

    if (room.questions.length === 0) {
      room.state = 'GAME_OVER';
      const where = packageId ? `в пакете ${packageId}` : 'в банке';
      console.log(`[GAME] ${gameId}: старт отклонён — ${where} нет вопросов с заполненным ответом`);
      logEvent('GAME_START_REJECTED', { gameId, reason: 'no_questions', packageId });
      this.broadcast(gameId, { type: 'GAME_OVER', leaderboard: [], finalScore: 0 });
      return {
        ok: false,
        questions: 0,
        packageId,
        error: `${where} нет играбельных вопросов с заполненным ответом`,
      };
    }

    room.state = 'QUESTION';
    this.leaderboard(gameId); // обнуляем/пересчитываем очки перед стартом

    // Новая партия — новая строка в истории; прошлую (если её остановили
    // повторным стартом) закрываем как ABORTED, не затирая.
    if (room.sessionId) {
      try {
        sessions.finalizeSession(room.sessionId, 'ABORTED');
      } catch (err) {
        console.error(`[SESSION] ${gameId}: не удалось закрыть прошлую сессию: ${(err as Error).message}`);
      }
    }
    try {
      room.sessionId = sessions.createGameSession({
        gameId,
        packageId,
        totalQuestions: room.questions.length,
        pointsPerCorrect: this.config.POINTS_PER_CORRECT,
        config: {
          TOTAL_QUESTIONS: this.config.TOTAL_QUESTIONS,
          ROUND_TIME_MS: this.config.ROUND_TIME_MS,
          COOLDOWN_TIME_MS: this.config.COOLDOWN_TIME_MS,
          PAUSE_AFTER_QUESTIONS: this.config.PAUSE_AFTER_QUESTIONS,
          PAUSE_DURATION_MS: this.config.PAUSE_DURATION_MS,
          ENDING_MS: this.config.ENDING_MS,
          POINTS_PER_CORRECT: this.config.POINTS_PER_CORRECT,
        },
        questions: room.questions.map((q, index) => ({
          slotIndex: index + 1,
          text: q.question_text,
          answer: q.correct_answer_id,
          comment: q.comment,
          packageId: q.package_id,
        })),
      });
    } catch (err) {
      room.sessionId = null;
      console.error(`[SESSION] ${gameId}: не удалось создать сессию: ${(err as Error).message}`);
    }

    console.log(
      `[GAME] ${gameId}: старт — вопросов ${room.questions.length}` +
        `${packageId ? `, пакет ${packageId}` : ''}, раунд ${Math.round(this.config.ROUND_TIME_MS / 1000)} с, ` +
        `очков за верный ${this.config.POINTS_PER_CORRECT}` +
        `${room.sessionId ? `, сессия ${room.sessionId}` : ''}`
    );
    recordGameStarted();
    logEvent('GAME_STARTED', {
      gameId,
      questions: room.questions.length,
      packageId,
      sessionId: room.sessionId,
    });
    this.nextQuestion(gameId, room);
    return { ok: true, questions: room.questions.length, packageId };
  }

  handleReady(gameId: string, teamId: string): void {
    this.getRoom(gameId).ready.add(teamId);
  }

  getReadyTeams(gameId: string): string[] {
    return Array.from(this.getRoom(gameId).ready);
  }

  /** Ответ команды. Принимается только во время активного вопроса. */
  handleAnswer(gameId: string, teamId: string, answerText: string): boolean {
    const room = this.getRoom(gameId);
    const question = this.currentQuestion(room);
    const onTime = room.state === 'QUESTION' && question !== undefined;

    if (!question) {
      console.log(`[ANSWER] ${gameId}: ${teamId} — активного вопроса нет, ответ отброшен`);
      recordAnswerRejected();
      logEvent('ANSWER_REJECTED', { gameId, team: teamId, reason: 'no_question' });
      return false;
    }

    // Опоздавший ответ не перезаписывает вовремя данный (см. saveAnswer):
    // иначе верная команда теряет очко, если запрос дошёл после конца раунда.
    const previous = dbAnswers.getAnswer(gameId, question.question_id, teamId);
    if (!onTime && previous?.is_on_time) {
      console.log(
        `[ANSWER] ${gameId}: Q${question.question_id} ${teamId} «${brief(answerText, 60)}» — ` +
          'опоздал, вовремя данный ответ сохранён'
      );
      recordAnswerRejected();
      logEvent('ANSWER_REJECTED', {
        gameId,
        team: teamId,
        questionId: question.question_id,
        reason: 'late_after_ontime',
      });
      return false;
    }

    dbAnswers.saveAnswer({
      game_id: gameId,
      question_id: question.question_id,
      team_id: teamId,
      team_answer: answerText,
      is_on_time: onTime,
    });
    try {
      sessions.saveSessionAnswer(
        room.sessionId,
        room.currentIndex + 1,
        teamId,
        answerText,
        onTime
      );
    } catch (err) {
      console.error(`[SESSION] ${gameId}: не удалось сохранить ответ в историю: ${(err as Error).message}`);
    }
    console.log(
      `[ANSWER] ${gameId}: Q${question.question_id} ${teamId} «${brief(answerText, 60)}» ` +
        `${onTime ? 'вовремя' : 'опоздал — очков не будет'}`
    );
    recordAnswer(onTime);
    logEvent('ANSWER', {
      gameId,
      team: teamId,
      questionId: question.question_id,
      onTime,
      answer: brief(answerText, 60),
    });
    return onTime;
  }

  stopGame(gameId: string): void {
    const room = this.getRoom(gameId);
    this.clearTimers(room);
    if (room.sessionId) {
      try {
        sessions.finalizeSession(room.sessionId, 'ABORTED');
      } catch (err) {
        console.error(`[SESSION] ${gameId}: не удалось закрыть сессию при остановке: ${(err as Error).message}`);
      }
      room.sessionId = null;
    }
    room.state = 'IDLE';
    room.currentIndex = -1;
    console.log(`[GAME] ${gameId}: игра остановлена (было вопросов ${room.questions.length})`);
    logEvent('GAME_STOPPED', { gameId, questions: room.questions.length });
  }

  /** Отметить активность комнаты (например, очередной /poll) без её создания. */
  touch(gameId: string): void {
    const room = this.rooms.get(gameId);
    if (room) room.lastActivityAt = Date.now();
  }

  /** Список комнат в памяти — для админки и экрана хоста. */
  listRooms(): RoomSummary[] {
    const isActive = (state: GameState) =>
      state === 'QUESTION' || state === 'ENDING' || state === 'PAUSED';
    return Array.from(this.rooms.entries())
      .map(([gameId, room]) => ({
        gameId,
        state: room.state,
        questionIndex: room.currentIndex >= 0 ? room.currentIndex + 1 : null,
        totalQuestions: room.questions.length,
        readyTeams: Array.from(room.ready),
        pollers: this.reaper ? this.reaper.hasSockets(gameId) : false,
        startedAt: room.startedAt,
        packageId: room.packageId,
        lastActivityAt: room.lastActivityAt,
        sessionId: room.sessionId,
      }))
      .sort((a, b) => {
        const diff = Number(isActive(b.state)) - Number(isActive(a.state));
        if (diff !== 0) return diff;
        if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
        return a.gameId.localeCompare(b.gameId);
      });
  }

  /**
   * Полностью остановить и убрать комнату из памяти: таймеры снимаются,
   * клиенты получают ROOM_STOPPED и возвращаются в лобби. Возвращает false,
   * если комнаты не было.
   */
  stopRoom(gameId: string, reason = 'остановлена ведущим'): boolean {
    const room = this.rooms.get(gameId);
    if (!room) return false;

    if (room.sessionId) {
      try {
        sessions.finalizeSession(room.sessionId, 'ABORTED');
      } catch (err) {
        console.error(`[SESSION] ${gameId}: не удалось закрыть сессию комнаты: ${(err as Error).message}`);
      }
    }
    this.clearTimers(room);
    room.state = 'IDLE';
    room.questions = [];
    room.currentIndex = -1;
    room.ready = new Set<string>();
    room.questionDeadline = null;
    room.startedAt = null;
    room.packageId = null;
    room.sessionId = null;
    this.rooms.delete(gameId);

    console.log(`[ROOM] ${gameId}: остановлена — ${reason}`);
    recordRoomStopped();
    logEvent('ROOM_STOPPED', { gameId, reason });
    this.broadcast(gameId, {
      type: 'ROOM_STOPPED',
      gameId,
      message: `Игра остановлена (${reason})`,
    });
    return true;
  }

  // ---------------------------------------------------------------
  //  Сборка мусора: комнаты не должны жить дольше, чем игра
  // ---------------------------------------------------------------

  /**
   * Выбрасывает из памяти комнаты, в которых нет ни сокетов, ни активной игры.
   * Вызывается периодически и сразу после ухода последнего сокета.
   */
  reap(): number {
    const policy = this.reaper;
    if (!policy) return 0;

    const now = Date.now();
    const abandonMs = policy.abandonMs ?? policy.idleMs;
    let dropped = 0;

    for (const [gameId, room] of this.rooms) {
      const hasSockets = policy.hasSockets(gameId);
      // Есть живые команды — комнату не трогаем ни в каком состоянии.
      if (hasSockets) continue;

      const active = room.state === 'QUESTION' || room.state === 'ENDING' || room.state === 'PAUSED';
      const idleFor = now - room.lastActivityAt;

      if (active) {
        // Осиротевшая игра: все разошлись и дольше abandonMs никто не опрашивал —
        // останавливаем, а не держим таймеры до конца колоды.
        if (idleFor < abandonMs) continue;
        this.clearTimers(room);
        if (room.sessionId) {
          try {
            sessions.finalizeSession(room.sessionId, 'ABORTED');
          } catch (err) {
            console.error(`[SESSION] ${gameId}: не удалось закрыть брошенную сессию: ${(err as Error).message}`);
          }
          room.sessionId = null;
        }
        this.rooms.delete(gameId);
        dropped += 1;
        this.broadcast(gameId, {
          type: 'ROOM_STOPPED',
          gameId,
          message: 'Игра остановлена: игроки отключились',
        });
        console.log(
          `[GC] комната ${gameId} остановлена: нет игроков ${Math.round(idleFor / 1000)} с (state=${room.state})`
        );
        recordRoomStopped();
        logEvent('ROOM_STOPPED', { gameId, reason: 'abandoned' });
        continue;
      }

      // Пустая/отработавшая комната без игроков: выгружаем сразу.
      if (room.sessionId) {
        try {
          sessions.finalizeSession(room.sessionId, 'ABORTED');
        } catch (err) {
          console.error(`[SESSION] ${gameId}: не удалось закрыть сессию при выгрузке: ${(err as Error).message}`);
        }
        room.sessionId = null;
      }
      this.clearTimers(room);
      this.rooms.delete(gameId);
      dropped += 1;
      console.log(
        `[GC] комната ${gameId} выгружена (state=${room.state}, idle ${Math.round(idleFor / 1000)} с, сокетов нет)`
      );
    }
    return dropped;
  }

  /** Счётчики для /status и алертов: сколько комнат держим и что в них. */
  stats(): { rooms: number; active: number; states: Record<string, number> } {
    const states: Record<string, number> = {};
    let active = 0;
    for (const room of this.rooms.values()) {
      states[room.state] = (states[room.state] ?? 0) + 1;
      if (room.state === 'QUESTION' || room.state === 'ENDING' || room.state === 'PAUSED') active += 1;
    }
    return { rooms: this.rooms.size, active, states };
  }

  /** Жёсткая очистка перед выходом: снимаем все таймеры, чтобы процесс завершился. */
  disposeAll(): void {
    for (const [gameId, room] of this.rooms) {
      this.clearTimers(room);
      if (room.sessionId) {
        try {
          sessions.finalizeSession(room.sessionId, 'ABORTED');
        } catch (err) {
          console.error(`[SESSION] ${gameId}: не удалось закрыть сессию при выходе: ${(err as Error).message}`);
        }
        room.sessionId = null;
      }
    }
    this.rooms.clear();
  }

  // ---------------------------------------------------------------
  //  Цикл раунда
  // ---------------------------------------------------------------

  private nextQuestion(gameId: string, room: Room): void {
    room.currentIndex += 1;

    if (room.currentIndex >= room.questions.length) {
      this.finishGame(gameId, room);
      return;
    }

    const question = room.questions[room.currentIndex];
    room.state = 'QUESTION';
    room.questionDeadline = Date.now() + this.config.ROUND_TIME_MS;

    this.broadcast(gameId, {
      type: 'NEW_QUESTION',
      questionId: question.question_id,
      questionIndex: room.currentIndex + 1,
      questionText: question.question_text,
      // basename + encodeURIComponent: имена кадров с пробелами и скобками
      mediaUrl: mediaUrlFor(question.media_path),
      mediaDesc: question.media_desc ?? '',
      timeLeft: this.config.ROUND_TIME_MS,
      totalQuestions: room.questions.length,
    });

    console.log(
      `[GAME] ${gameId}: Q${room.currentIndex + 1}/${room.questions.length} ` +
        `(id ${question.question_id}) «${brief(question.question_text)}»`
    );
    recordQuestionShown();
    sessions.markSessionAsked(room.sessionId, room.currentIndex + 1);
    logEvent('NEW_QUESTION', {
      gameId,
      questionId: question.question_id,
      index: room.currentIndex + 1,
      total: room.questions.length,
    });

    this.arm(room, 'questionTimer', this.config.ROUND_TIME_MS, () => this.endQuestion(gameId, room));
  }

  private endQuestion(gameId: string, room: Room): void {
    const question = this.currentQuestion(room);
    if (!question) return;

    room.state = 'ENDING';
    room.questionDeadline = null;
    this.broadcast(gameId, { type: 'ROUND_ENDED', questionId: question.question_id });

    this.broadcast(gameId, {
      type: 'SHOW_CORRECT_ANSWER',
      questionId: question.question_id,
      answer: question.correct_answer_id,
      correctAnswer: question.correct_answer_id,
      comment: question.comment ?? '',
    });

    console.log(
      `[GAME] ${gameId}: Q${question.question_id} время вышло, правильный ответ «${brief(question.correct_answer_id, 60)}»`
    );
    logEvent('SHOW_CORRECT_ANSWER', {
      gameId,
      questionId: question.question_id,
      answer: brief(question.correct_answer_id, 60),
    });
    try {
      sessions.markSessionEnded(room.sessionId, room.currentIndex + 1);
    } catch (err) {
      console.error(`[SESSION] ${gameId}: не удалось отметить конец вопроса: ${(err as Error).message}`);
    }

    this.arm(
      room,
      'endingTimer',
      this.config.ENDING_MS ?? ENDING_MS_DEFAULT,
      () => this.scoreQuestion(gameId, room, question)
    );
  }

  private scoreQuestion(gameId: string, room: Room, question: DBQuestion): void {
    const answers = dbAnswers.getAnswersForQuestion(gameId, question.question_id);
    if (answers.length === 0) {
      console.log(`[SCORE] ${gameId}: Q${question.question_id} — ответов нет`);
    }
    for (const answer of answers) {
      if (!answer.is_on_time) {
        console.log(`[SCORE] ${gameId}: Q${question.question_id} ${answer.team_id} — опоздал, не зачтён`);
        continue; // очки только за ответы в отведённое время
      }
      const isCorrect = isAcceptedAnswer(
        answer,
        question.correct_answer_id,
        question.accepted_answers,
        question.rejected_answers
      );
      dbAnswers.updateAnswerCorrectness(gameId, question.question_id, answer.team_id, isCorrect);
      try {
        sessions.updateSessionAnswerCorrectness(room.sessionId, room.currentIndex + 1, answer.team_id, isCorrect);
      } catch (err) {
        console.error(`[SESSION] ${gameId}: не удалось обновить зачёт в истории: ${(err as Error).message}`);
      }
      console.log(
        `[SCORE] ${gameId}: Q${question.question_id} ${answer.team_id} — ` +
          `${isCorrect ? 'верно' : 'неверно'} «${brief(answer.team_answer, 40)}»`
      );
      recordAnswerScored(isCorrect);
      logEvent('SCORE', {
        gameId,
        questionId: question.question_id,
        team: answer.team_id,
        correct: isCorrect,
      });
    }

    const leaderboard = this.leaderboard(gameId);
    this.broadcast(gameId, { type: 'LEADERBOARD_UPDATE', leaderboard });
    console.log(
      `[SCORE] ${gameId}: Q${question.question_id} итог — ` +
        (leaderboard.map((entry) => `${entry.team_id}: ${entry.score}`).join(', ') || 'пусто')
    );

    this.arm(room, 'cooldownTimer', this.config.COOLDOWN_TIME_MS, () => {
      const answeredCount = room.currentIndex + 1;
      const hasMore = answeredCount < room.questions.length;

      if (hasMore && this.config.PAUSE_AFTER_QUESTIONS > 0 && answeredCount % this.config.PAUSE_AFTER_QUESTIONS === 0) {
        this.pause(gameId, room, answeredCount);
      } else if (hasMore) {
        this.nextQuestion(gameId, room);
      } else {
        this.finishGame(gameId, room);
      }
    });
  }

  private pause(gameId: string, room: Room, answeredCount: number): void {
    room.state = 'PAUSED';
    sessions.setSessionStatus(room.sessionId, 'PAUSED');
    this.broadcast(gameId, {
      type: 'GAME_PAUSED',
      reason: `Pause after question ${answeredCount}`,
      message: `Перерыв после вопроса ${answeredCount}`,
      durationMs: this.config.PAUSE_DURATION_MS,
      duration: this.config.PAUSE_DURATION_MS,
    });

    console.log(
      `[GAME] ${gameId}: пауза после Q${answeredCount} на ${Math.round(this.config.PAUSE_DURATION_MS / 1000)} с`
    );
    logEvent('GAME_PAUSED', {
      gameId,
      afterQuestion: answeredCount,
      durationMs: this.config.PAUSE_DURATION_MS,
    });

    this.arm(room, 'pauseTimer', this.config.PAUSE_DURATION_MS, () => {
      sessions.setSessionStatus(room.sessionId, 'RUNNING');
      this.broadcast(gameId, {
        type: 'GAME_RESUMING',
        message: 'Игра продолжается',
        duration: 0,
      });
      logEvent('GAME_RESUMED', { gameId });
      this.nextQuestion(gameId, room);
    });
  }

  private finishGame(gameId: string, room: Room): void {
    this.clearTimers(room);
    room.state = 'GAME_OVER';
    room.lastActivityAt = Date.now();
    const leaderboard = this.leaderboard(gameId);
    try {
      const history = sessions.finalizeSession(room.sessionId, 'FINISHED');
      if (history) {
        logEvent('SESSION_FINISHED', {
          gameId,
          sessionId: history.session_id,
          status: history.status,
          questionsAsked: history.questions_asked,
          answers: history.answers_total,
          correct: history.correct_total,
        });
      }
    } catch (err) {
      console.error(`[SESSION] ${gameId}: не удалось записать историю партии: ${(err as Error).message}`);
    }
    console.log(
      `[GAME] ${gameId}: конец игры — ` +
        (leaderboard.map((entry) => `${entry.team_id}: ${entry.score}`).join(', ') || 'без ответов')
    );
    recordGameFinished();
    logEvent('GAME_OVER', {
      gameId,
      teams: leaderboard.length,
      topScore: leaderboard[0]?.score ?? 0,
      sessionId: room.sessionId,
    });
    this.broadcast(gameId, {
      type: 'GAME_OVER',
      leaderboard,
      finalScore: leaderboard[0]?.score ?? 0,
    });
  }
}

// -----------------------------------------------------------------
//  Проверка ответа: основной ответ + зачёт (доп. ответы), минус незачёт
// -----------------------------------------------------------------
//
// Основной ответ и зачёт разбиваются по запятой и «;» (в пакетах встречаются
// оба разделителя: «Вал Адриана, Антонинов вал» в зачёте, «а, б» в ответе).
// Незачёт сильнее любого совпадения: если ответ игрока есть в rejected_answers,
// он не засчитывается, даже когда совпал с основным или с зачётом.
//
// Сравнение идёт через normalizeAnswer (см. answer_clean.ts): регистр, ё/е,
// кавычки, HTML-сущности, пробелы, ведущее «Ответ:» и хвостовая пунктуация
// не важны — иначе 254 из 400 ответов банка с точкой на конце не засчитывались
// бы игроку, который ввёл ответ без точки. Для ответов со скобками
// («[Владимир Яковлевич] Ворошилов») принимаются все варианты написания.

export function splitAcceptedAnswers(
  correctAnswerId: string,
  acceptedAnswers?: string | null,
  rejectedAnswers?: string | null
): { accepted: string[]; rejected: string[] } {
  const normalize = (value: string) => normalizeAnswer(value);
  const split = (raw: string | null | undefined, sep: RegExp) =>
    rawAnswerParts(raw, sep).map(normalize).filter((t) => t.length > 0);

  return {
    accepted: [
      ...split(correctAnswerId, /[,;]/),
      ...split(acceptedAnswers, /[,;]/),
    ],
    rejected: split(rejectedAnswers, /[;,\n]/),
  };
}

export function isAcceptedAnswer(
  answer: MatchAnswer,
  correctAnswerId: string,
  acceptedAnswers?: string | null,
  rejectedAnswers?: string | null
): boolean {
  const submitted = normalizeAnswer(answer.team_answer);
  if (!submitted) return false;

  const rejected = rawAnswerParts(rejectedAnswers, /[;,\n]/).map(normalizeAnswer);
  if (rejected.includes(submitted)) return false;

  // Варианты считаем по сырым частям, чтобы сохранить скобки и кавычки.
  const variants = new Set<string>();
  for (const part of rawAnswerParts(correctAnswerId, /[,;]/)) {
    for (const v of answerVariants(part)) variants.add(v);
  }
  for (const part of rawAnswerParts(acceptedAnswers, /[,;]/)) {
    for (const v of answerVariants(part)) variants.add(v);
  }
  variants.delete('');
  return variants.has(submitted);
}
