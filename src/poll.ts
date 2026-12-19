// ===================================================================
//  poll.ts — HTTP-транспорт игры: длинный опрос вместо WebSocket
// ===================================================================
//
//  Клиент держит один висящий GET /poll и получает дельту событий после
//  своего курсора (since). Действия игры — обычные POST: /ready, /answer,
//  /start. Ни WS, ни SSE: всё это проходит через любой прокси и логируется
//  обычным access-log'ом.
//
//  Тайминги раундов остаются на сервере (game.ts), здесь только доставка
//  и проверки прав.
// ===================================================================

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { GameManager } from './game.js';
import type { GameConfig } from './types.js';
import { pollBroker, PollBusyError, type PollBroker } from './poll_broker.js';

const MAX_WAIT_MS = 25_000;
const DEFAULT_WAIT_MS = 20_000;
/** Не чаще одного старта в 3 секунды на команду — защита от двойного клика. */
const START_GUARD_MS = 3_000;

type Query = Record<string, string | undefined>;

function clampInt(raw: string | number | undefined, min: number, max: number, fallback: number): number {
  const value = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function tokenMatches(given: string, expected: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(given.toUpperCase().trim());
  const b = Buffer.from(expected.toUpperCase().trim());
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function gameIdOf(source: Record<string, unknown>, config: GameConfig): string {
  const raw = source.gameId ?? source.token;
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value || config.GAME_ID;
}

function teamOf(source: Record<string, unknown>): string {
  const raw = source.team ?? source.teamId;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function registerPollRoutes(
  fastify: FastifyInstance,
  gameManager: GameManager,
  config: GameConfig,
  broker: PollBroker = pollBroker
): void {
  // Команда могла дёрнуть /start дважды — помним последний старт.
  const lastStartAt = new Map<string, number>();

  // -----------------------------------------------------------------
  //  Long polling: GET /poll?gameId=&team=&since=&timeout=
  // -----------------------------------------------------------------
  fastify.get('/poll', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = (request.query ?? {}) as Query;
    const gameId = gameIdOf(query as Record<string, unknown>, config);
    const team = teamOf(query as Record<string, unknown>);

    if (!team) {
      return reply.code(400).send({ error: 'team is required' });
    }

    // since === null — первый заход: отдаём текущий seq и статус сразу,
    // иначе клиент смотрел бы на пустой экран до первого вопроса.
    const rawSince = query.since;
    const since =
      rawSince === undefined || rawSince === ''
        ? null
        : clampInt(rawSince, 0, Number.MAX_SAFE_INTEGER, 0);
    const timeoutMs = clampInt(query.timeout, 0, MAX_WAIT_MS, DEFAULT_WAIT_MS);

    // Оборванный клиентом запрос должен снять ожидание, а не висеть до таймаута.
    const controller = new AbortController();
    const onClose = () => controller.abort();
    request.raw.once('close', onClose);

    try {
      const result = await broker.poll(gameId, { since, timeoutMs, signal: controller.signal });
      // Комната «жива», пока её кто-то опрашивает: от этого зависит, остановит
      // ли её сборка мусора как брошенную (GameManager.reap / abandonMs).
      gameManager.touch(gameId);
      if (result.aborted && !result.reset && result.events.length === 0) {
        // Клиент ушёл — отвечать некому, но запрос надо корректно завершить.
        return reply.code(204).send();
      }
      return reply
        .header('cache-control', 'no-store')
        .send({ ...result, status: gameManager.getStatus(gameId) });
    } catch (err) {
      if (err instanceof PollBusyError) {
        return reply.code(429).send({ error: 'too many pollers for this room' });
      }
      throw err;
    } finally {
      request.raw.removeListener('close', onClose);
    }
  });

  // -----------------------------------------------------------------
  //  READY: POST /ready {gameId, team}
  // -----------------------------------------------------------------
  fastify.post('/ready', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const gameId = gameIdOf(body, config);
    const team = teamOf(body);

    if (!team) return reply.code(400).send({ error: 'team is required' });

    gameManager.handleReady(gameId, team);
    const readyTeams = gameManager.getReadyTeams(gameId);
    broker.append(gameId, { type: 'TEAM_READY_UPDATE', readyTeams });
    return reply.send({ ok: true, readyTeams });
  });

  // -----------------------------------------------------------------
  //  Ответ: POST /answer {gameId, team, answer, questionId?}
  // -----------------------------------------------------------------
  fastify.post('/answer', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const gameId = gameIdOf(body, config);
    const team = teamOf(body);
    const answer = String(body.answer ?? '').trim();

    if (!team) return reply.code(400).send({ error: 'team is required' });
    if (!answer) return reply.code(400).send({ error: 'answer is required' });

    // false — ответ пришёл вне активного вопроса; он уже записан в БД
    // с is_on_time = 0, поэтому просто сообщаем клиенту, что не в срок.
    const onTime = gameManager.handleAnswer(gameId, team, answer);
    return reply.send({ ok: true, onTime, state: gameManager.getStatus(gameId).state });
  });

  // -----------------------------------------------------------------
  //  Старт: POST /start {gameId, token, team?}
  // -----------------------------------------------------------------
  fastify.post('/start', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const gameId = gameIdOf(body, config);
    const team = teamOf(body);
    const token = typeof body.token === 'string' ? body.token : '';

    if (!config.ADMIN_TOKEN || !tokenMatches(token, config.ADMIN_TOKEN)) {
      return reply.code(403).send({
        error: 'start requires admin token',
        hint: 'POST /start с {"token": "<ADMIN_TOKEN>"} или ?admin_token=… в адресе страницы',
      });
    }

    const guardKey = `${gameId}:${team}`;
    const now = Date.now();
    const previous = lastStartAt.get(guardKey) ?? 0;
    if (now - previous < START_GUARD_MS) {
      return reply.code(429).send({ error: 'game is already starting' });
    }
    lastStartAt.set(guardKey, now);

    const rawPackage =
      typeof body.package === 'string'
        ? body.package
        : typeof body.packageId === 'string'
          ? body.packageId
          : '';
    const packageId = rawPackage.trim() || null;
    const result = gameManager.startGame(gameId, { packageId });
    if (!result.ok) {
      return reply.code(409).send({
        error: result.error || 'нет играбельных вопросов',
        gameId,
        packageId: result.packageId,
      });
    }
    return reply.send({
      ok: true,
      state: gameManager.getStatus(gameId).state,
      packageId: result.packageId,
      questions: result.questions,
    });
  });
}
