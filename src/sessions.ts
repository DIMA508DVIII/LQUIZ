// ===================================================================
//  sessions.ts — история партий: старт, вопросы, ответы, итог
// ===================================================================
//
// Слой 2–3 из references/question-key-design.md (упрощённый, без ломки
// существующих questions/match_answers/leaderboard): каждая партия получает
// session_id и навсегда остаётся в game_sessions / game_answers /
// session_history, даже если ту же комнату переиграли.
// ===================================================================

import { randomBytes } from 'node:crypto';
import { getInstance } from './db.js';
import { cleanQuestionText } from './question_bank.js';
import { normalizeText, questionKey } from './question_key.js';

export type SessionStatus = 'RUNNING' | 'PAUSED' | 'FINISHED' | 'ABORTED';

export interface SessionQuestionInput {
  slotIndex?: number;
  questionKey?: string;
  text: string;
  answer: string;
  comment?: string | null;
  packageId?: string | null;
}

export interface CreateGameSessionInput {
  gameId: string;
  packageId?: string | null;
  totalQuestions?: number;
  pointsPerCorrect: number;
  /** Снимок конфига; ADMIN_TOKEN сюда не передавать. */
  config?: Record<string, unknown>;
  questions: SessionQuestionInput[];
}

export interface SessionHistoryRow {
  session_id: string;
  game_id: string;
  package_id: string | null;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  questions_total: number;
  questions_asked: number;
  teams_total: number;
  answers_total: number;
  correct_total: number;
  correct_pct: number;
  top_team: string | null;
  top_score: number | null;
  status: string;
  points_per_correct: number | null;
  config_json: string | null;
}

export interface SessionQuestionRow {
  session_id: string;
  game_id: string;
  status: string;
  slot_index: number;
  question_key: string;
  question_text: string;
  correct_answer: string;
  comment: string;
  package_id: string | null;
  asked_at: string | null;
  ended_at: string | null;
  answers_count: number;
  correct_count: number;
}

export interface SessionAnswerRow {
  id: number;
  session_id: string;
  slot_index: number;
  question_key: string;
  team_id: string;
  team_answer: string;
  is_correct: number;
  is_on_time: number;
  submitted_at: string;
}

export interface SessionLeaderboardRow {
  session_id: string;
  team_id: string;
  correct_count: number;
  score: number;
}

function stampUtc(now: Date = new Date()): string {
  // 20261220T071821 (YYYYMMDDTHHMMSS, UTC)
  return now.toISOString().replace(/[-:]/g, '').slice(0, 15);
}

function newSessionId(gameId: string): string {
  const safeRoom = String(gameId || 'room').replace(/[^A-Za-z0-9_.-]+/g, '_');
  return `${safeRoom}-${stampUtc()}-${randomBytes(2).toString('hex')}`;
}

/** Ключ вопроса по тексту: из банка, если текст там есть, иначе по нормализованному тексту. */
export function questionKeyForText(text: string): string {
  const cleaned = cleanQuestionText(text);
  const norm = normalizeText(cleaned);
  const row = getInstance()
    .prepare('SELECT question_key FROM question_bank WHERE question_text_norm = ?')
    .get(norm) as { question_key: string } | undefined;
  return row?.question_key ?? questionKey(cleaned);
}

export function createGameSession(input: CreateGameSessionInput): string {
  const db = getInstance();
  const sessionId = newSessionId(input.gameId);
  const total = input.totalQuestions ?? input.questions.length;
  const questions = [...input.questions].sort(
    (a, b) => (a.slotIndex ?? 0) - (b.slotIndex ?? 0)
  );

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO game_sessions
         (session_id, game_id, package_id, status, started_at, total_questions,
          points_per_correct, config_json)
       VALUES (?, ?, ?, 'RUNNING', CURRENT_TIMESTAMP, ?, ?, ?)`
    ).run(
      sessionId,
      input.gameId,
      input.packageId ?? null,
      total,
      input.pointsPerCorrect,
      input.config ? JSON.stringify(input.config) : null
    );

    const insertQuestion = db.prepare(
      `INSERT INTO game_session_questions
         (session_id, slot_index, question_key, question_text, correct_answer, comment, package_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    questions.forEach((q, index) => {
      const slot = q.slotIndex ?? index + 1;
      const key = q.questionKey ?? questionKeyForText(q.text);
      insertQuestion.run(
        sessionId,
        slot,
        key,
        q.text,
        q.answer ?? '',
        q.comment ?? '',
        q.packageId ?? input.packageId ?? null
      );
    });
  });
  tx();
  return sessionId;
}

export function markSessionAsked(sessionId: string | null, slotIndex: number): void {
  if (!sessionId) return;
  getInstance()
    .prepare(
      `UPDATE game_session_questions
          SET asked_at = COALESCE(asked_at, CURRENT_TIMESTAMP)
        WHERE session_id = ? AND slot_index = ?`
    )
    .run(sessionId, slotIndex);
}

export function markSessionEnded(sessionId: string | null, slotIndex: number): void {
  if (!sessionId) return;
  getInstance()
    .prepare(
      `UPDATE game_session_questions
          SET ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP)
        WHERE session_id = ? AND slot_index = ?`
    )
    .run(sessionId, slotIndex);
}

function refreshSlotCounts(sessionId: string, slotIndex: number): void {
  getInstance()
    .prepare(
      `UPDATE game_session_questions
          SET answers_count = (SELECT COUNT(*) FROM game_answers
                                WHERE session_id = ? AND slot_index = ?),
              correct_count = (SELECT COALESCE(SUM(is_correct), 0) FROM game_answers
                                WHERE session_id = ? AND slot_index = ?)
        WHERE session_id = ? AND slot_index = ?`
    )
    .run(sessionId, slotIndex, sessionId, slotIndex, sessionId, slotIndex);
}

export function saveSessionAnswer(
  sessionId: string | null,
  slotIndex: number,
  teamId: string,
  teamAnswer: string,
  isOnTime: boolean
): void {
  if (!sessionId) return;
  const db = getInstance();
  const q = db
    .prepare('SELECT question_key FROM game_session_questions WHERE session_id = ? AND slot_index = ?')
    .get(sessionId, slotIndex) as { question_key: string } | undefined;
  if (!q) return;

  const tx = db.transaction(() => {
    // То же правило, что у match_answers: опоздавший ответ не затирает
    // вовремя данный; перезапись — если прошлый был опоздавшим или новый вовремя.
    db.prepare(
      `INSERT INTO game_answers
         (session_id, slot_index, question_key, team_id, team_answer, is_correct, is_on_time, submitted_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(session_id, slot_index, team_id) DO UPDATE SET
         team_answer  = excluded.team_answer,
         is_on_time   = excluded.is_on_time,
         submitted_at = CURRENT_TIMESTAMP,
         is_correct   = 0
       WHERE game_answers.is_on_time = 0 OR excluded.is_on_time = 1`
    ).run(sessionId, slotIndex, q.question_key, teamId, teamAnswer, isOnTime ? 1 : 0);
    refreshSlotCounts(sessionId, slotIndex);
  });
  tx();
}

export function updateSessionAnswerCorrectness(
  sessionId: string | null,
  slotIndex: number,
  teamId: string,
  isCorrect: boolean
): boolean {
  if (!sessionId) return false;
  const db = getInstance();
  const tx = db.transaction(() => {
    const info = db
      .prepare(
        `UPDATE game_answers SET is_correct = ?
          WHERE session_id = ? AND slot_index = ? AND team_id = ?`
      )
      .run(isCorrect ? 1 : 0, sessionId, slotIndex, teamId);
    refreshSlotCounts(sessionId, slotIndex);
    return info.changes > 0;
  });
  return tx();
}

export function setSessionStatus(sessionId: string | null, status: SessionStatus): void {
  if (!sessionId) return;
  // После финализации статус не трогаем (FINISHED/ABORTED — окончательный).
  getInstance()
    .prepare(
      `UPDATE game_sessions SET status = ?
        WHERE session_id = ?
          AND NOT EXISTS (SELECT 1 FROM session_history WHERE session_id = game_sessions.session_id)`
    )
    .run(status, sessionId);
}

/**
 * Зафиксировать итог партии: одна строка session_history на сессию.
 * Идемпотентно: повторный вызов (например, stopRoom после GAME_OVER)
 * возвращает уже записанную историю и не переписывает её.
 */
export function finalizeSession(
  sessionId: string | null,
  status: 'FINISHED' | 'ABORTED' = 'FINISHED'
): SessionHistoryRow | null {
  if (!sessionId) return null;
  const db = getInstance();
  const existing = getSessionHistory(sessionId);
  if (existing) return existing;

  const session = db
    .prepare(
      `SELECT session_id, game_id, package_id, started_at, total_questions, points_per_correct
         FROM game_sessions WHERE session_id = ?`
    )
    .get(sessionId) as
    | {
        session_id: string;
        game_id: string;
        package_id: string | null;
        started_at: string;
        total_questions: number;
        points_per_correct: number;
      }
    | undefined;
  if (!session) return null;

  const stats = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM game_session_questions
           WHERE session_id = @id AND asked_at IS NOT NULL) AS questions_asked,
         (SELECT COUNT(DISTINCT team_id) FROM game_answers WHERE session_id = @id) AS teams_total,
         (SELECT COUNT(*) FROM game_answers WHERE session_id = @id) AS answers_total,
         (SELECT COALESCE(SUM(is_correct), 0) FROM game_answers WHERE session_id = @id) AS correct_total`
    )
    .get({ id: sessionId }) as {
    questions_asked: number;
    teams_total: number;
    answers_total: number;
    correct_total: number;
  };

  const top = db
    .prepare(
      `SELECT team_id, SUM(is_correct) * ? AS score
         FROM game_answers WHERE session_id = ?
        GROUP BY team_id
        ORDER BY SUM(is_correct) DESC, team_id ASC
        LIMIT 1`
    )
    .get(session.points_per_correct, sessionId) as
    | { team_id: string; score: number }
    | undefined;

  const timing = db
    .prepare(
      `SELECT CURRENT_TIMESTAMP AS finished_at,
              CAST(ROUND((julianday('now') - julianday(?)) * 86400000) AS INTEGER) AS duration_ms`
    )
    .get(session.started_at) as { finished_at: string; duration_ms: number };

  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE game_sessions
          SET status = ?, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
        WHERE session_id = ?`
    ).run(status, sessionId);
    db.prepare(
      `INSERT OR IGNORE INTO session_history
         (session_id, game_id, package_id, started_at, finished_at, duration_ms,
          questions_total, questions_asked, teams_total, answers_total, correct_total,
          top_team, top_score, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      sessionId,
      session.game_id,
      session.package_id,
      session.started_at,
      timing.finished_at,
      Math.max(0, timing.duration_ms ?? 0),
      session.total_questions,
      stats.questions_asked,
      stats.teams_total,
      stats.answers_total,
      stats.correct_total,
      top?.team_id ?? null,
      top?.score ?? null,
      status
    );
  });
  tx();
  return getSessionHistory(sessionId) ?? null;
}

export function getSessionHistory(sessionId: string): SessionHistoryRow | undefined {
  return getInstance()
    .prepare('SELECT * FROM v_session_history WHERE session_id = ?')
    .get(sessionId) as SessionHistoryRow | undefined;
}

export function listSessionHistory(
  limit = 50,
  offset = 0,
  gameId?: string
): SessionHistoryRow[] {
  const db = getInstance();
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 500);
  const safeOffset = Math.max(0, Math.trunc(offset));
  if (gameId) {
    return db
      .prepare(
        `SELECT * FROM v_session_history WHERE game_id = ?
          ORDER BY finished_at DESC, started_at DESC, session_id DESC
          LIMIT ? OFFSET ?`
      )
      .all(gameId, safeLimit, safeOffset) as SessionHistoryRow[];
  }
  return db
    .prepare(
      `SELECT * FROM v_session_history
        ORDER BY finished_at DESC, started_at DESC, session_id DESC
        LIMIT ? OFFSET ?`
    )
    .all(safeLimit, safeOffset) as SessionHistoryRow[];
}

export function countSessionHistory(gameId?: string): number {
  const db = getInstance();
  const row = (
    gameId
      ? db.prepare('SELECT COUNT(*) AS count FROM session_history WHERE game_id = ?').get(gameId)
      : db.prepare('SELECT COUNT(*) AS count FROM session_history').get()
  ) as { count: number } | undefined;
  return row?.count ?? 0;
}

export function getSessionQuestions(sessionId: string): SessionQuestionRow[] {
  return getInstance()
    .prepare(
      `SELECT * FROM v_session_questions WHERE session_id = ? ORDER BY slot_index ASC`
    )
    .all(sessionId) as SessionQuestionRow[];
}

export function getSessionAnswers(sessionId: string, slotIndex?: number): SessionAnswerRow[] {
  const db = getInstance();
  if (slotIndex !== undefined) {
    return db
      .prepare(
        `SELECT * FROM game_answers WHERE session_id = ? AND slot_index = ?
          ORDER BY submitted_at ASC, id ASC`
      )
      .all(sessionId, slotIndex) as SessionAnswerRow[];
  }
  return db
    .prepare(
      `SELECT * FROM game_answers WHERE session_id = ?
        ORDER BY slot_index ASC, submitted_at ASC, id ASC`
    )
    .all(sessionId) as SessionAnswerRow[];
}

export function getSessionLeaderboard(sessionId: string): SessionLeaderboardRow[] {
  return getInstance()
    .prepare(
      `SELECT * FROM v_session_leaderboard WHERE session_id = ?
        ORDER BY score DESC, team_id ASC`
    )
    .all(sessionId) as SessionLeaderboardRow[];
}
