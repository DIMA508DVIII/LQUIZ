// ===================================================================
//  admin.ts — REST admin routes (Fastify) + аудит-панель
// ===================================================================

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { GameConfig, ArchiveQuestion, ArchivedSession } from './types.js';
import type { GameManager, RoomSummary } from './game.js';
import * as db from './db.js';
import { bankPackageOptions } from './question_bank.js';
import { mediaUrlFor } from './media_url.js';
import { HINT_ECHO_LABELS, normalizeForMatch } from './hint_echo.js';
import { timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import QRCode from 'qrcode';
import { RateLimiter, rateLimitKey } from './rate_limit.js';
import * as dbAnswers from './db_answers.js';
import { snapshotMetrics, renderPrometheusMetrics } from './metrics.js';
import * as sessions from './sessions.js';
import { importDocxBuffer } from './docx_import.js';

// -----------------------------------------------------------------
//  Хелперы
// -----------------------------------------------------------------

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Первый LAN-адрес машины (для ссылки/QR, которую сканируют телефоны игроков). */
function lanIPv4(): string | null {
  const candidates: string[] = [];
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const item of list ?? []) {
        if (item.family !== 'IPv4' || item.internal) continue;
        const ip = item.address;
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) candidates.push(ip);
      }
    }
  } catch {
    // нет сетевых интерфейсов — вернём null
  }
  return candidates[0] ?? null;
}

export function registerAdminRoutes(
  fastify: FastifyInstance,
  config: GameConfig,
  gameManager: GameManager
): void {
  const expectedToken = config.ADMIN_TOKEN.toUpperCase();

  // Лимиты частоты. Панели сами себя перезапрашивают раз в 5 секунд
  // (renderAuditPanel), то есть 12 запросов в минуту на вкладку — 60 оставляет
  // запас на пять вкладок. Мутации редкие и опасные: 10 в минуту хватает с
  // головой, а перебор токена по ним становится бессмысленным.
  const panelLimiter = new RateLimiter({ max: 60, windowMs: 60_000 });
  const writeLimiter = new RateLimiter({ max: 10, windowMs: 60_000 });

  const guard = (limiter: RateLimiter, group: string) =>
    (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void): void => {
      const verdict = limiter.take(rateLimitKey(req.ip, group));
      if (!verdict.allowed) {
        req.log.warn({ url: req.url, ip: req.ip, group }, '[ADMIN] лимит частоты исчерпан');
        reply
          .code(429)
          .header('Retry-After', String(verdict.retryAfterSec))
          .header('X-RateLimit-Remaining', '0')
          .send({
            error: 'Слишком много запросов, попробуйте позже',
            retryAfterSec: verdict.retryAfterSec,
          });
        return;
      }
      reply.header('X-RateLimit-Remaining', String(verdict.remaining));
      done();
    };

  // Сравнение постоянное по времени: обычное !== даёт понять по задержке,
  // сколько символов токена угадано. Длины выравниваем, чтобы и по ним не
  // отличать «почти верный» токен от совсем неверного.
  const tokenMatches = (given: string, expected: string): boolean => {
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) {
      timingSafeEqual(a, Buffer.alloc(a.length));
      return false;
    }
    return timingSafeEqual(a, b);
  };

  const tokenFrom = (req: FastifyRequest): string => {
    const query = (req.query ?? {}) as Record<string, string | undefined>;
    const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    return (query.admin_token || query.token || bearer || 'NONE').toUpperCase();
  };

  // preHandler: пропускает запрос дальше только с верным токеном
  const requireAdmin = (req: FastifyRequest, reply: FastifyReply, done: (err?: Error) => void) => {
    if (!tokenMatches(tokenFrom(req), expectedToken)) {
      // Панели логируются на уровне warn, поэтому отказ пишем явно — иначе
      // попытки входа без токена пропадали бы из журнала вместе с автообновлением.
      req.log.warn({ url: req.url }, '[ADMIN] отказ: неверный или отсутствующий токен');
      reply.code(401).send({ error: 'Unauthorized' });
      return;
    }
    done();
  };

  // Импорт DOCX: тело запроса — сырые байты файла (см. POST /admin/import-docx).
  const DOCX_BODY_LIMIT = 50 * 1024 * 1024;
  fastify.addContentTypeParser(
    [
      'application/octet-stream',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/zip',
    ],
    { parseAs: 'buffer', bodyLimit: DOCX_BODY_LIMIT },
    (_request, body, done) => done(null, body)
  );

  // --- Health check (без авторизации) ---
  fastify.get('/status', (request, reply) => {
    return reply.send({
      status: 'ok',
      timestamp: Date.now(),
      gameId: config.GAME_ID,
      state: gameManager.getStatus(config.GAME_ID).state,
      questions: db.countQuestions(config.GAME_ID),
      archived: db.countArchivedQuestions(),
      rooms: gameManager.listRooms().length,
      metrics: snapshotMetrics(),
    });
  });

  // --- Prometheus scrape endpoint (без авторизации, как /status) ---
  fastify.get('/metrics', (_request, reply) => {
    return reply
      .type('text/plain; version=0.0.4; charset=utf-8')
      .send(renderPrometheusMetrics());
  });

  // --- QR-код PNG для ссылки подключения (только http/https, до 512 символов) ---
  fastify.get(
    '/qr.png',
    { preHandler: [guard(panelLimiter, 'panel')], logLevel: 'warn' },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const data = String(((request.query ?? {}) as Record<string, unknown>).data ?? '').trim();
      if (!data || data.length > 512 || !/^https?:\/\//i.test(data)) {
        return reply.code(400).send({ error: 'data must be an http(s) URL up to 512 chars' });
      }
      try {
        const png = await QRCode.toBuffer(data, {
          type: 'png',
          width: 360,
          margin: 1,
          errorCorrectionLevel: 'M',
        });
        return reply
          .type('image/png')
          .header('cache-control', 'public, max-age=3600')
          .send(png);
      } catch (err) {
        request.log.warn({ err }, '[QR] не удалось сгенерировать QR');
        return reply.code(500).send({ error: 'qr generation failed' });
      }
    }
  );

  // --- Список комнат в памяти (админка и экран хоста) ---
  fastify.get(
    '/admin/rooms',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    (_request, reply) => {
      return reply.send({
        defaultGameId: config.GAME_ID,
        rooms: gameManager.listRooms(),
      });
    }
  );

  // --- Остановить/сбросить комнату: таймеры снимаются, клиенты получают ROOM_STOPPED ---
  fastify.post(
    '/admin/stop-room',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin] },
    (request, reply) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const body = (request.body ?? {}) as { gameId?: string };
      const gameId = String(body.gameId ?? query.gameId ?? '').trim();
      if (!gameId) return reply.code(400).send({ ok: false, error: 'gameId is required' });
      const stopped = gameManager.stopRoom(gameId);
      if (!stopped) return reply.code(404).send({ ok: false, error: 'room not found' });
      return reply.send({ ok: true, gameId });
    }
  );

  // --- Импорт DOCX-пакета в банк (кнопка в /dashboard и будущая кнопка в APK) ---
  fastify.post(
    '/admin/import-docx',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin], bodyLimit: DOCX_BODY_LIMIT, logLevel: 'warn' },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const body = request.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return reply
          .code(400)
          .send({ ok: false, error: 'ожидалось тело .docx (Content-Type: application/octet-stream)' });
      }
      const headerName = request.headers['x-filename'];
      const filename = String(
        query.filename || (Array.isArray(headerName) ? headerName[0] : headerName || '') || 'package.docx'
      );
      try {
        const result = importDocxBuffer(body, filename, { packageId: query.package || query.packageId });
        if (!result.ok) {
          request.log.warn(
            { packageId: result.packageId, filename: result.filename, warnings: result.warnings },
            '[DOCX] импорт не удался'
          );
          return reply.code(422).send(result);
        }
        request.log.info(
          {
            packageId: result.packageId,
            questions: result.questions,
            inserted: result.stats?.inserted,
            media: result.media,
          },
          '[DOCX] пакет импортирован'
        );
        return reply.send(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        request.log.warn({ err }, '[DOCX] ошибка разбора/импорта');
        return reply.code(400).send({ ok: false, error: message });
      }
    }
  );

  // --- Аудит-панель: /dashboard и /admin/answers ---
  const panelHandler = (request: FastifyRequest, reply: FastifyReply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const gameId = query.gameId || config.GAME_ID;
    const status = gameManager.getStatus(gameId);
    const answers = dbAnswers.getMatchAnswers(gameId);
    const leaderboard = dbAnswers.getLeaderboard(gameId);
    const packages = config.QUESTIONS_FILE ? [] : bankPackageOptions();
    const requestedPackage = String(query.package ?? query.packageId ?? '').trim();
    const selectedPackage = packages.some((p) => p.packageId === requestedPackage)
      ? requestedPackage
      : '';

    return reply
      .type('text/html; charset=utf-8')
      .send(
        renderAuditPanel({
          gameId,
          adminToken: config.ADMIN_TOKEN,
          questionText: status.questionText,
          questionId: status.questionId,
          state: status.state,
          totalQuestions: status.totalQuestions,
          answers,
          leaderboard,
          readyTeams: gameManager.getReadyTeams(gameId),
          archived: db.countArchivedQuestions(),
          rooms: gameManager.listRooms(),
          packages,
          selectedPackage,
          joinUrl: `http://${lanIPv4() ?? '127.0.0.1'}:${config.PORT}/?gameId=${encodeURIComponent(gameId)}`,
        })
      );
  };

  // Панели перезапрашивают себя каждые несколько секунд: лог на уровне info
  // превращался в поток одинаковых строк и глушил игровые события.
  fastify.get(
    '/dashboard',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    panelHandler
  );
  fastify.get(
    '/admin/answers',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    panelHandler
  );

  // --- Старт игры ---
  fastify.post(
    '/admin/start-game',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin] },
    (request, reply) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const body = (request.body ?? {}) as { gameId?: string; package?: string; packageId?: string };
      const gameId = String(body.gameId ?? query.gameId ?? '').trim() || config.GAME_ID;
      const rawPackage = String(
        body.package ?? body.packageId ?? query.package ?? query.packageId ?? ''
      ).trim();
      const packageId = rawPackage || null;
      if (packageId) {
        if (config.QUESTIONS_FILE) {
          return reply
            .code(400)
            .send({ error: 'выбор пакета доступен только в режиме банка (QUESTIONS_FILE задан)' });
        }
        const available = bankPackageOptions().some((p) => p.packageId === packageId);
        if (!available) {
          return reply
            .code(409)
            .send({ error: `в пакете ${packageId} нет играбельных вопросов`, packageId });
        }
      }
      const result = gameManager.startGame(gameId, { packageId });
      if (!result.ok) {
        return reply.code(409).send({
          error: result.error || 'нет играбельных вопросов',
          gameId,
          packageId: result.packageId,
        });
      }
      return reply.send({
        message: 'Game started',
        gameId,
        packageId: result.packageId,
        questions: result.questions,
      });
    }
  );

  // --- Ручная правка правильности ответа ---
  fastify.post(
    '/admin/toggle-correct',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin] },
    (request, reply) => {
    const body = (request.body ?? {}) as {
      gameId?: string;
      questionId?: number | string;
      teamId?: string;
      value?: boolean | number | string;
    };

    const gameId = body.gameId || config.GAME_ID;
    const questionId = parsePositiveInt(body.questionId, -1);
    const teamId = body.teamId ?? '';

    if (questionId < 0 || !teamId) {
      return reply.code(400).send({ error: 'gameId, questionId and teamId are required' });
    }

    const value = body.value === true || body.value === 1 || body.value === '1';
    const changed = dbAnswers.updateAnswerCorrectness(gameId, questionId, teamId, value);

    if (!changed) {
      return reply.code(404).send({ error: 'Answer not found' });
    }

      const leaderboard = dbAnswers.recomputeLeaderboard(gameId, config.POINTS_PER_CORRECT);
      return reply.send({ success: true, leaderboard });
    }
  );

  // --- История партий: список завершённых/остановленных сессий ---
  fastify.get(
    '/admin/sessions',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    (request, reply) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const limit = Math.min(parsePositiveInt(query.limit, 50) || 50, 200);
      const offset = parsePositiveInt(query.offset, 0);
      const gameId = String(query.gameId ?? '').trim();
      return reply.send({
        sessions: sessions.listSessionHistory(limit, offset, gameId || undefined),
        total: sessions.countSessionHistory(gameId || undefined),
        limit,
        offset,
      });
    }
  );

  // --- Одна партия: снимок вопросов, ответы, лидерборд ---
  fastify.get(
    '/admin/session/:id',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    (request, reply) => {
      const id = String((request.params as { id?: string }).id ?? '').trim();
      if (!id) return reply.code(400).send({ error: 'session id is required' });
      const session = sessions.getSessionHistory(id);
      if (!session) return reply.code(404).send({ error: 'session not found' });
      return reply.send({
        session,
        questions: sessions.getSessionQuestions(id),
        answers: sessions.getSessionAnswers(id),
        leaderboard: sessions.getSessionLeaderboard(id),
      });
    }
  );

  // --- Архив вопросов ---
  fastify.get(
    '/admin/questions-arch',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin] },
    (request, reply) => {
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const limit = Math.min(parsePositiveInt(query.limit, 50) || 50, 500);
    const offset = parsePositiveInt(query.offset, 0);
    const gameId = String(query.gameId ?? '').trim();

    const rows = db.getArchivedQuestions(limit, offset, gameId || undefined);
    const count = db.countArchivedQuestions(gameId || undefined);
    const sessions = db.listArchivedSessions();

    return reply
      .type('text/html; charset=utf-8')
      .send(
        renderQuestionsArchHtml(rows, count, limit, offset, config.ADMIN_TOKEN, gameId, sessions)
      );
    }
  );

  // --- Банк вопросов: очередь на ответы и подсказки ИИ ---
  // Только чтение: страница показывает, что лежит в банке, какие вопросы ждут
  // ответа, каким нужна картинка и где модель уже предложила подсказку.
  fastify.get(
    '/admin/questions-bank',
    { preHandler: [guard(panelLimiter, 'panel'), requireAdmin], logLevel: 'warn' },
    (request, reply) => {
      const query = (request.query ?? {}) as Record<string, string | undefined>;
      const limit = Math.min(parsePositiveInt(query.limit, 50) || 50, 500);
      const offset = parsePositiveInt(query.offset, 0);

      const filters: db.BankListFilters = {
        packageId: String(query.pkg ?? '').trim(),
        needs:
          query.needs === '0' || query.needs === '1' || query.needs === 'n' ? query.needs : '',
        answer: query.answer === 'yes' || query.answer === 'no' ? query.answer : '',
        hint: query.hint === 'yes' || query.hint === 'no' ? query.hint : '',
        // по умолчанию сверяем только то, что не является эхом вопроса
        echo: query.echo === 'yes' ? 'yes' : query.echo === 'all' ? '' : 'no',
        conf:
          query.conf === 'высокая' || query.conf === 'средняя' || query.conf === 'низкая'
            ? query.conf
            : '',
      };

      const rows = db.getBankQuestions(filters, limit, offset);
      const count = db.countBankQuestions(filters);
      const packages = db.listBankPackages();

      return reply
        .type('text/html; charset=utf-8')
        .send(
          renderBankHtml(rows, count, limit, offset, config.ADMIN_TOKEN, filters, packages)
        );
    }
  );

  // --- Записать свой ответ (ручная сверка) ---
  fastify.post(
    '/admin/set-answer',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin] },
    (request, reply) => {
    const body = (request.body ?? {}) as {
      questionKey?: string;
      answer?: string;
      overwrite?: boolean;
    };
    const questionKey = String(body.questionKey ?? '').trim();
    if (!questionKey) return reply.code(400).send({ ok: false, error: 'questionKey is required' });

    const result = db.setBankAnswer(questionKey, String(body.answer ?? ''), {
      overwrite: body.overwrite === true,
    });
      if (!result.ok) {
        return reply.code(result.error === 'вопроса нет в банке' ? 404 : 409).send(result);
      }
      return reply.send(result);
    }
  );

  // --- Принять подсказку модели как ответ банка ---
  fastify.post(
    '/admin/accept-hint',
    { preHandler: [guard(writeLimiter, 'write'), requireAdmin] },
    (request, reply) => {
    const body = (request.body ?? {}) as { questionKey?: string };
    const questionKey = String(body.questionKey ?? '').trim();
    if (!questionKey) return reply.code(400).send({ ok: false, error: 'questionKey is required' });

      const result = db.acceptAnswerHint(questionKey);
      if (!result.ok) return reply.code(409).send(result);
      return reply.send(result);
    }
  );
}

// -----------------------------------------------------------------
//  HTML: аудит-панель
// -----------------------------------------------------------------

interface PanelData {
  gameId: string;
  adminToken: string;
  questionText: string;
  questionId: number | null;
  state: string;
  totalQuestions: number;
  answers: Array<{
    game_id: string;
    question_id: number;
    team_id: string;
    team_answer: string;
    is_correct: number;
    is_on_time: number;
    submitted_at: string;
  }>;
  leaderboard: Array<{ team_id: string; score: number }>;
  readyTeams: string[];
  archived: number;
  rooms: RoomSummary[];
  packages: Array<{ packageId: string; playable: number; total: number }>;
  selectedPackage: string;
  joinUrl: string;
}

function renderAuditPanel(data: PanelData): string {
  const rowsHtml = data.answers.length
    ? data.answers
        .map(
          (a) => `<tr>
      <td><input type="checkbox" data-gameid="${escapeHtml(a.game_id)}" data-questionid="${a.question_id}" data-teamid="${escapeHtml(a.team_id)}" ${
            a.is_correct ? 'checked' : ''
          } onchange="toggleCorrect(this)"></td>
      <td>${a.question_id}</td>
      <td>${escapeHtml(a.team_id)}</td>
      <td>${escapeHtml(a.team_answer)}</td>
      <td>${a.is_correct ? '✅' : '❌'}</td>
      <td>${a.is_on_time ? '⏱️' : '🐌'}</td>
      <td>${escapeHtml(a.submitted_at)}</td>
    </tr>`
        )
        .join('')
    : '<tr><td colspan="7" style="text-align:center;color:#94a3b8;padding:16px;">Ответов пока нет</td></tr>';

  const leaderboardHtml = data.leaderboard.length
    ? data.leaderboard
        .map(
          (l, i) => `<tr><td>${i + 1}</td><td>${escapeHtml(l.team_id)}</td><td>${l.score}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="3" style="text-align:center;color:#94a3b8;padding:16px;">Пока никто не ответил</td></tr>';

  const readyHtml = data.readyTeams.length
    ? data.readyTeams.map((t) => `<li>${escapeHtml(t)}</li>`).join('')
    : '<li style="color:#94a3b8;">Никто</li>';

  const roomsHtml = data.rooms.length
    ? `<table><thead><tr><th>Комната</th><th>Пакет</th><th>Состояние</th><th>Вопрос</th><th>Игроки</th><th>Готовы</th><th></th></tr></thead><tbody>${data.rooms
        .map((r) => {
          const progress =
            r.questionIndex !== null
              ? `${r.questionIndex} / ${r.totalQuestions}`
              : r.totalQuestions > 0
                ? `— / ${r.totalQuestions}`
                : '—';
          const stopBtn =
            r.state !== 'IDLE' || r.totalQuestions > 0
              ? `<button class="danger" data-room="${escapeHtml(r.gameId)}" onclick="stopRoom(this.dataset.room)">⏹ Остановить</button>`
              : '';
          return `<tr>
      <td><b>${escapeHtml(r.gameId)}</b></td>
      <td>${escapeHtml(r.packageId || 'все')}</td>
      <td><span class="state">${escapeHtml(r.state)}</span></td>
      <td>${progress}</td>
      <td>${r.pollers ? '🟢 опрашивают' : '⚪ нет'}</td>
      <td>${escapeHtml(r.readyTeams.join(', ') || '—')}</td>
      <td style="white-space:nowrap;"><a class="mini" href="/dashboard?admin_token=${encodeURIComponent(
        data.adminToken
      )}&gameId=${encodeURIComponent(r.gameId)}${
        data.selectedPackage ? `&package=${encodeURIComponent(data.selectedPackage)}` : ''
      }">показать</a> ${stopBtn}</td>
    </tr>`;
        })
        .join('')}</tbody></table>`
    : '<p class="muted">Активных комнат нет.</p>';

  const qrSrc = `/qr.png?data=${encodeURIComponent(data.joinUrl)}`;

  const totalPlayable = data.packages.reduce((sum, p) => sum + p.playable, 0);
  const packageOptionsHtml = data.packages.length
    ? `<option value="">Все пакеты (${totalPlayable})</option>${data.packages
        .map(
          (p) =>
            `<option value="${escapeHtml(p.packageId)}"${
              p.packageId === data.selectedPackage ? ' selected' : ''
            }>${escapeHtml(p.packageId)} — ${p.playable} играбельных</option>`
        )
        .join('')}`
    : '<option value="">режим JSON (пакет из файла)</option>';

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>LQUIZ — админ-панель</title>
<style>
  body { font-family: Arial, sans-serif; max-width: 1200px; margin: 0 auto; padding: 20px; background:#f1f5f9; color:#0f172a; }
  .card { background: #fff; padding: 16px; margin: 12px 0; border-radius: 10px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 8px; text-align: left; border-bottom: 1px solid #e2e8f0; font-size: 14px; }
  button { padding: 8px 16px; background: #3b82f6; color: #fff; border: none; border-radius: 6px; cursor: pointer; }
  button:hover { background: #2563eb; }
  .state { display:inline-block; padding: 3px 10px; border-radius: 999px; background:#e2e8f0; font-size: 13px; }
  .muted { color:#64748b; font-size: 13px; }
  .row { display:flex; gap:24px; flex-wrap:wrap; }
  .row > div { flex:1; min-width:280px; }
  button.danger { background:#dc2626; padding:6px 10px; font-size:13px; }
  button.danger:hover { background:#b91c1c; }
  button.secondary { background:#475569; }
  button.secondary:hover { background:#334155; }
  a.mini { font-size:13px; margin-right:6px; white-space:nowrap; }
  .qr { display:block; margin:10px 0; border:1px solid #e2e8f0; border-radius:8px; background:#fff; }
  code.url { display:inline-block; background:#f1f5f9; padding:6px 8px; border-radius:6px; word-break:break-all; }
</style>
</head>
<body>
<h1>LQUIZ — админ-панель</h1>
<div class="card">
  <div style="display:flex; justify-content:space-between; align-items:center; gap:16px; flex-wrap:wrap;">
    <div>
      <span class="state">${escapeHtml(data.state)}</span>
      <span class="muted">комната ${escapeHtml(data.gameId)} · архив: ${data.archived} · <a href="/admin/questions-arch?admin_token=${encodeURIComponent(
        data.adminToken
      )}">архив вопросов</a> · <a href="/admin/questions-bank?admin_token=${encodeURIComponent(
        data.adminToken
      )}">банк вопросов</a></span>
    </div>
    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; justify-content:flex-end;">
      <label class="muted" for="packageSelect">Пакет:</label>
      <select id="packageSelect"${data.packages.length ? '' : ' disabled'} style="padding:6px 8px; border:1px solid #cbd5e1; border-radius:6px; max-width:260px;">
        ${packageOptionsHtml}
      </select>
      <label class="muted" for="roomInput">Комната:</label>
      <input id="roomInput" value="${escapeHtml(data.gameId)}" style="padding:6px 8px; border:1px solid #cbd5e1; border-radius:6px; width:120px;">
      <button onclick="startGame()">▶️ Начать игру</button>
      <button class="secondary" onclick="viewRoom()">👁 Показать</button>
    </div>
  </div>
</div>

<div class="card">
  <h2>🎛 Комнаты в памяти</h2>
  ${roomsHtml}
  <p class="muted">«Остановить» снимает таймеры и возвращает клиентов в лобби (событие ROOM_STOPPED). Брошенные игры без игроков сервер останавливает сам.</p>
</div>

<div class="card">
  <h2>📄 Импорт пакета из DOCX</h2>
  <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap;">
    <input type="file" id="docxFile" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document">
    <input id="docxPackage" placeholder="ID пакета (необязательно)" style="padding:6px 8px; border:1px solid #cbd5e1; border-radius:6px; width:220px;">
    <button onclick="importDocx()">📥 Импортировать DOCX</button>
  </div>
  <p id="docxStatus" class="muted" style="margin:10px 0 0;">Файл .docx с телефона или компьютера. ID пакета по умолчанию берётся из имени файла; если такой пакет уже есть, его вопросы заменяются.</p>
</div>

<div class="card">
  <h2>📱 Подключение игроков</h2>
  <div class="row">
    <div>
      <p class="muted">Ссылка для входа (откройте камерой или вставьте в браузер — имя команды спросят при входе):</p>
      <p><code class="url">${escapeHtml(data.joinUrl)}</code></p>
      <img class="qr" src="${qrSrc}" alt="QR-код для подключения" width="220" height="220">
    </div>
    <div>
      <p class="muted">Как подключиться:</p>
      <ul style="margin:0; padding-left:20px; font-size:14px;">
        <li>Наведите камеру телефона на QR — откроется клиент в браузере.</li>
        <li>В приложении LQUIZ введите адрес сервера и комнату <b>${escapeHtml(
          data.gameId
        )}</b>, либо скопируйте ссылку и нажмите в приложении «Вставить ссылку из буфера».</li>
        <li>Комната в клиенте должна совпадать с комнатой, где нажали «Начать игру».</li>
      </ul>
    </div>
  </div>
</div>

<div class="card">
  <h2>🎮 Вопрос ${data.questionId ?? '—'} / ${data.totalQuestions || '—'}</h2>
  <div>${data.questionText || '<span class="muted">Игра не запущена</span>'}</div>
</div>

<div class="row">
  <div class="card">
    <h2>🏆 Лидерборд</h2>
    <table><thead><tr><th>#</th><th>Команда</th><th>Очки</th></tr></thead><tbody>${leaderboardHtml}</tbody></table>
  </div>
  <div class="card">
    <h2>✅ Отметились (READY)</h2>
    <ul style="margin:0; padding-left:20px;">${readyHtml}</ul>
  </div>
</div>

<div class="card">
  <h2>📋 Лог ответов</h2>
  <table>
    <thead><tr><th>Верно</th><th>№</th><th>Команда</th><th>Ответ</th><th>Статус</th><th>Время</th><th>Отправлен</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <p class="muted">Страница обновляется автоматически раз в 5 секунд.</p>
</div>

<script>
const ADMIN_TOKEN = ${JSON.stringify(data.adminToken)};
let busy = false;

function startGame() {
  const input = document.getElementById('roomInput');
  const room = ((input && input.value) || '').trim();
  if (!room) { alert('Укажите комнату (gameId)'); if (input) input.focus(); return; }
  const pkgSelect = document.getElementById('packageSelect');
  const pkg = pkgSelect ? pkgSelect.value : '';
  busy = true;
  let url = '/admin/start-game?admin_token=' + encodeURIComponent(ADMIN_TOKEN) + '&gameId=' + encodeURIComponent(room);
  if (pkg) url += '&package=' + encodeURIComponent(pkg);
  fetch(url, { method: 'POST' })
    .then(res => res.json())
    .then(data => {
      busy = false;
      if (data.error) { alert('Ошибка: ' + data.error); return; }
      let next = '/dashboard?admin_token=' + encodeURIComponent(ADMIN_TOKEN) + '&gameId=' + encodeURIComponent(room);
      if (pkg) next += '&package=' + encodeURIComponent(pkg);
      location.href = next;
    })
    .catch(() => { busy = false; alert('Ошибка сети'); });
}

function viewRoom() {
  const input = document.getElementById('roomInput');
  const room = ((input && input.value) || '').trim() || ${JSON.stringify(data.gameId)};
  const pkgSelect = document.getElementById('packageSelect');
  const pkg = pkgSelect ? pkgSelect.value : '';
  let next = '/dashboard?admin_token=' + encodeURIComponent(ADMIN_TOKEN) + '&gameId=' + encodeURIComponent(room);
  if (pkg) next += '&package=' + encodeURIComponent(pkg);
  location.href = next;
}

function stopRoom(room) {
  if (!confirm('Остановить комнату ' + room + '? Клиенты вернутся в лобби.')) return;
  busy = true;
  fetch('/admin/stop-room?admin_token=' + encodeURIComponent(ADMIN_TOKEN), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ gameId: room })
  })
    .then(res => res.json())
    .then(data => {
      busy = false;
      if (!data.ok) { alert('Ошибка: ' + (data.error || 'unknown')); return; }
      location.reload();
    })
    .catch(() => { busy = false; alert('Ошибка сети'); });
}

function toggleCorrect(checkbox) {
  busy = true;
  const body = {
    gameId: checkbox.dataset.gameid,
    questionId: parseInt(checkbox.dataset.questionid, 10),
    teamId: checkbox.dataset.teamid,
    value: checkbox.checked
  };
  fetch('/admin/toggle-correct?admin_token=' + encodeURIComponent(ADMIN_TOKEN), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
    .then(res => res.json())
    .then(data => {
      busy = false;
      if (!data.success) {
        alert('Ошибка: ' + (data.error || 'unknown'));
        checkbox.checked = !checkbox.checked;
      }
    })
    .catch(() => {
      busy = false;
      alert('Ошибка сети');
      checkbox.checked = !checkbox.checked;
    });
}

function importDocx() {
  const input = document.getElementById('docxFile');
  const file = input && input.files && input.files[0];
  const status = document.getElementById('docxStatus');
  if (!file) { alert('Выберите файл .docx'); return; }
  if (!/\\.docx$/i.test(file.name)) { alert('Нужен файл .docx (старый бинарный .doc не поддерживается)'); return; }
  const pkgInput = document.getElementById('docxPackage');
  const pkg = ((pkgInput && pkgInput.value) || '').trim();
  if (status) status.textContent = 'Загрузка и разбор файла…';
  busy = true;
  let url = '/admin/import-docx?admin_token=' + encodeURIComponent(ADMIN_TOKEN) +
    '&filename=' + encodeURIComponent(file.name);
  if (pkg) url += '&package=' + encodeURIComponent(pkg);
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file
  })
    .then(res => res.json().then(data => ({ status: res.status, data })))
    .then(({ status: code, data }) => {
      busy = false;
      if (!data.ok) {
        const msg = (data.error || ('HTTP ' + code)) +
          (data.warnings && data.warnings.length ? '\\n' + data.warnings.join('\\n') : '');
        if (status) status.textContent = 'Ошибка: ' + msg;
        alert('Ошибка импорта: ' + msg);
        return;
      }
      const total = (data.stats ? (data.stats.inserted + data.stats.alreadyPresent) : data.questions);
      if (status) {
        status.textContent = 'Готово: пакет ' + data.packageId + ' — ' + total +
          ' вопросов (новых ' + (data.stats ? data.stats.inserted : data.questions) +
          ', картинок ' + data.media + ')';
      }
      setTimeout(() => {
        location.href = '/dashboard?admin_token=' + encodeURIComponent(ADMIN_TOKEN) +
          '&package=' + encodeURIComponent(data.packageId);
      }, 1200);
    })
    .catch(() => { busy = false; if (status) status.textContent = 'Ошибка сети'; alert('Ошибка сети'); });
}

setInterval(() => {
  if (busy) return;
  const el = document.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return;
  const fileInput = document.getElementById('docxFile');
  if (fileInput && fileInput.files && fileInput.files.length) return;
  location.reload();
}, 5000);
</script>
</body>
</html>`;
}

// -----------------------------------------------------------------
//  HTML: архив вопросов
// -----------------------------------------------------------------

function renderQuestionsArchHtml(
  rows: ArchiveQuestion[],
  count: number,
  limit: number,
  offset: number,
  adminToken: string,
  gameId: string,
  sessions: ArchivedSession[]
): string {
  const token = encodeURIComponent(adminToken);
  const prevOffset = Math.max(0, offset - limit);
  const nextOffset = offset + limit;
  const hasNext = nextOffset < count;

  // № — номер показа в комнате, поэтому список читается сверху вниз ровно так,
  // как вопросы задавались.
  const htmlRows = rows.length
    ? rows
        .map(
          (row) => `<tr>
      <td class="num">${row.question_no ?? '—'}</td>
      <td>${escapeHtml(row.question_text)}</td>
      <td>${escapeHtml(row.correct_answer_id)}</td>
      <td>${escapeHtml(row.package_id || '—')}</td>
      <td>${
        row.media_path
          ? `<a href="${escapeHtml(mediaUrlFor(row.media_path))}" target="_blank" rel="noopener">
               <img src="${escapeHtml(mediaUrlFor(row.media_path))}" alt="картинка к вопросу"
                    style="max-width:80px;max-height:56px;border-radius:4px;border:1px solid #e2e8f0;">
             </a>`
          : '<span class="muted">—</span>'
      }</td>
      <td class="muted">${escapeHtml(row.source_file || '—')}</td>
      <td>${escapeHtml(row.game_id || '—')}</td>
      <td class="muted">${escapeHtml(row.played_at || row.created_at)}</td>
    </tr>`
        )
        .join('')
    : '<tr><td colspan="8" style="text-align:center;padding:20px;color:#94a3b8;">Нет записей</td></tr>';

  const href = (value: string): string =>
    `/admin/questions-arch?admin_token=${token}&limit=${limit}&offset=0` +
    (value ? `&gameId=${encodeURIComponent(value)}` : '');

  const totalCount = sessions.reduce((sum, s) => sum + s.questions, 0);
  const chips = [
    `<a class="chip${gameId ? '' : ' active'}" href="${href('')}">Все <span class="cnt">${totalCount}</span></a>`,
    ...sessions
      .filter((s) => s.gameId)
      .map(
        (s) =>
          `<a class="chip${s.gameId === gameId ? ' active' : ''}" href="${href(
            s.gameId as string
          )}">${escapeHtml(s.gameId)} <span class="cnt">${s.questions}</span></a>`
      ),
  ].join('');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>LQUIZ — архив вопросов</title>
<style>
  body { font-family: sans-serif; background:#f1f5f9; padding:20px; margin:0; }
  table { width:100%; border-collapse:collapse; background:#fff; border-radius:8px; overflow:hidden; }
  th, td { padding:10px; text-align:left; border-bottom:1px solid #e2e8f0; font-size:14px; }
  th { background:#f8fafc; }
  .container { max-width:1200px; margin:0 auto; }
  .header { display:flex; justify-content:space-between; align-items:center; background:#fff; padding:15px 20px; border-radius:8px; margin-bottom:12px; gap:12px; flex-wrap:wrap; }
  .badge { background:#3b82f6; color:white; padding:4px 12px; border-radius:20px; font-size:14px; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; background:#fff; padding:12px 20px; border-radius:8px; margin-bottom:16px; }
  .chip { background:#e2e8f0; color:#0f172a; padding:5px 12px; border-radius:999px; font-size:13px; }
  .chip.active { background:#3b82f6; color:#fff; }
  .chip .cnt { opacity:.65; margin-left:4px; }
  .num { font-weight:600; color:#3b82f6; text-align:right; width:48px; }
  .muted { color:#64748b; }
  a { color:#3b82f6; text-decoration:none; }
  button.accept, button.save { padding: 4px 10px; font-size: 12px; color:#fff; border:none; border-radius:6px; cursor:pointer; }
  button.accept { background:#16a34a; }
  button.save { background:#2563eb; }
  button.accept:disabled, button.save:disabled { background:#94a3b8; cursor:default; }
  .actions { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
  .actions input.own { width: 130px; padding: 4px 6px; font-size: 12px; border:1px solid #cbd5e1; border-radius:6px; }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>📚 Архив вопросов</h2>
      <div>
        <span class="badge">Всего: ${count}</span>
        <a href="/admin/questions-bank?admin_token=${token}">Банк вопросов</a>
        <a href="/dashboard?admin_token=${token}">← Назад в админку</a>
      </div>
    </div>
    <div class="chips">${chips}</div>
    <table>
      <thead><tr><th>№</th><th>Текст вопроса</th><th>Ответ</th><th>Пакет</th><th>Фото</th><th>Источник</th><th>Комната</th><th>Сыгран</th></tr></thead>
      <tbody>${htmlRows}</tbody>
    </table>
    <p class="muted" style="text-align:center;">Порядок — как задавались: свежая комната сверху, внутри комнаты по номеру показа.</p>
    <div style="margin-top:12px; display:flex; gap:12px; justify-content:center;">
      ${
        offset > 0
          ? `<a href="?admin_token=${token}&limit=${limit}&offset=${prevOffset}${
              gameId ? `&gameId=${encodeURIComponent(gameId)}` : ''
            }">◀ Предыдущие</a>`
          : ''
      }
      ${
        hasNext
          ? `<a href="?admin_token=${token}&limit=${limit}&offset=${nextOffset}${
              gameId ? `&gameId=${encodeURIComponent(gameId)}` : ''
            }">Следующие ▶</a>`
          : ''
      }
    </div>
  </div>
</body>
</html>`;
}

// -----------------------------------------------------------------
//  HTML: банк вопросов
// -----------------------------------------------------------------

function truncate(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function renderBankHtml(
  rows: db.BankListRow[],
  count: number,
  limit: number,
  offset: number,
  adminToken: string,
  filters: db.BankListFilters,
  packages: db.PackageInfo[]
): string {
  const prevOffset = Math.max(0, offset - limit);
  const nextOffset = offset + limit;
  const hasNext = nextOffset < count;

  const href = (patch: Partial<db.BankListFilters>, nextOffsetValue = 0): string => {
    const merged = { ...filters, ...patch };
    const params = new URLSearchParams({
      admin_token: adminToken,
      limit: String(limit),
      offset: String(nextOffsetValue),
    });
    if (merged.packageId) params.set('pkg', merged.packageId);
    if (merged.needs) params.set('needs', merged.needs);
    if (merged.answer) params.set('answer', merged.answer);
    if (merged.hint) params.set('hint', merged.hint);
    if (merged.echo !== undefined) params.set('echo', merged.echo);
    if (merged.conf) params.set('conf', merged.conf);
    return `/admin/questions-bank?${params.toString()}`;
  };

  const chip = (label: string, active: boolean, link: string, count?: number): string =>
    `<a class="chip${active ? ' active' : ''}" href="${link}">${escapeHtml(label)}${
      count === undefined ? '' : ` <span class="cnt">${count}</span>`
    }</a>`;

  // Сложность — свойство пакета (TrueDL), поэтому показываем её рядом с именем:
  // иначе на странице не видно, чем пакеты отличаются по трудности.
  const dlByPackage = new Map(packages.map((pkg) => [pkg.packageId, pkg.difficultyDl]));
  const packageChips = [
    chip('Все пакеты', !filters.packageId, href({ packageId: '' })),
    ...packages.map((pkg) =>
      chip(
        pkg.difficultyDl === null ? pkg.packageId : `${pkg.packageId} · DL ${pkg.difficultyDl}`,
        filters.packageId === pkg.packageId,
        href({ packageId: pkg.packageId }),
        pkg.questions
      )
    ),
  ].join('');

  const needsChips = [
    chip('Любая картинка', !filters.needs, href({ needs: '' })),
    chip('можно без картинки (0)', filters.needs === '0', href({ needs: '0' })),
    chip('нужна картинка (1)', filters.needs === '1', href({ needs: '1' })),
    chip('не размечено', filters.needs === 'n', href({ needs: 'n' })),
  ].join('');

  const answerChips = [
    chip('Любой ответ', !filters.answer, href({ answer: '' })),
    chip('без ответа', filters.answer === 'no', href({ answer: 'no' })),
    chip('с ответом', filters.answer === 'yes', href({ answer: 'yes' })),
  ].join('');

  const hintChips = [
    chip('Любая подсказка', !filters.hint, href({ hint: '' })),
    chip('с подсказкой ИИ', filters.hint === 'yes', href({ hint: 'yes' })),
    chip('без подсказки', filters.hint === 'no', href({ hint: 'no' })),
  ].join('');

  // Уверенность модели: сверку начинают с «высокой», поэтому фильтр отдельный.
  const confChips = [
    chip('Любая уверенность', !filters.conf, href({ conf: '' })),
    chip('высокая', filters.conf === 'высокая', href({ conf: 'высокая' })),
    chip('средняя', filters.conf === 'средняя', href({ conf: 'средняя' })),
    chip('низкая', filters.conf === 'низкая', href({ conf: 'низкая' })),
  ].join('');

  // «Эхо» — подсказка переписывает слово из вопроса (маска, имя, термин);
  // такие почти никогда не верны, поэтому по умолчанию они скрыты.
  const echoChips = [
    chip('только осмысленные', filters.echo === 'no', href({ echo: 'no' })),
    chip('все подсказки', filters.echo === '', href({ echo: 'all' })),
    chip('только эхо вопроса', filters.echo === 'yes', href({ echo: 'yes' })),
  ].join('');

  const htmlRows = rows.length
    ? rows
        .map((row) => {
          const thumb = row.media_path
            ? `<a href="${escapeHtml(mediaUrlFor(row.media_path))}" target="_blank" rel="noopener">
                 <img src="${escapeHtml(mediaUrlFor(row.media_path))}" alt="картинка к вопросу"
                      style="max-width:80px;max-height:56px;border-radius:4px;border:1px solid #e2e8f0;">
               </a>`
            : '<span class="muted">—</span>';
          const needs =
            row.needs_media === 1
              ? '<span class="badge warn">нужна</span>'
              : row.needs_media === 0
                ? '<span class="badge">не нужна</span>'
                : '<span class="muted">?</span>';
          return `<tr>
      <td>${escapeHtml(row.package_id || '—')}${
        dlByPackage.get(row.package_id ?? '') != null
          ? `<span class="muted"> · DL ${dlByPackage.get(row.package_id ?? '')}</span>`
          : ''
      }</td>
      <td>${needs}</td>
      <td class="muted">${escapeHtml(row.media_kind || '—')}</td>
      <td>${thumb}</td>
      <td>${escapeHtml(truncate(row.question_text, 260))}</td>
      <td>${row.answer ? escapeHtml(truncate(row.answer, 60)) : '<span class="muted">—</span>'}</td>
      <td>${
        row.hint
          ? `${escapeHtml(truncate(row.hint, 60))} <span class="muted">${escapeHtml(
              row.hint_confidence || ''
            )}</span>${
              row.echo_reason
                ? ` <span class="badge warn">${escapeHtml(
                    HINT_ECHO_LABELS[row.echo_reason] || row.echo_reason
                  )}</span>`
                : ''
            }`
          : '<span class="muted">—</span>'
      }</td>
      <td><div class="actions">${
        row.hint && !row.answer
          ? `<button class="accept" onclick="acceptHint(this, '${encodeURIComponent(
              row.question_key
            )}')">✓ Принять</button>`
          : ''
      }<input class="own" type="text" placeholder="свой ответ" value="">
        <button class="save" onclick="saveAnswer(this, '${encodeURIComponent(
          row.question_key
        )}')">Записать</button>
      </div></td>
    </tr>`;
        })
        .join('')
    : '<tr><td colspan="8" style="text-align:center;padding:20px;color:#94a3b8;">Ничего не найдено</td></tr>';

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>LQUIZ — банк вопросов</title>
<style>
  body { font-family: sans-serif; background:#f1f5f9; padding:20px; margin:0; }
  table { width:100%; border-collapse:collapse; background:#fff; border-radius:8px; overflow:hidden; }
  th, td { padding:8px 10px; text-align:left; border-bottom:1px solid #e2e8f0; font-size:13px; vertical-align:top; }
  th { background:#f8fafc; }
  .container { max-width:1400px; margin:0 auto; }
  .header { display:flex; justify-content:space-between; align-items:center; background:#fff; padding:15px 20px; border-radius:8px; margin-bottom:12px; gap:12px; flex-wrap:wrap; }
  .badge { background:#e2e8f0; color:#0f172a; padding:2px 8px; border-radius:999px; font-size:12px; white-space:nowrap; }
  .badge.warn { background:#fde68a; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; background:#fff; padding:10px 20px; border-radius:8px; margin-bottom:8px; }
  .chip { background:#e2e8f0; color:#0f172a; padding:4px 11px; border-radius:999px; font-size:13px; }
  .chip.active { background:#3b82f6; color:#fff; }
  .chip .cnt { opacity:.65; margin-left:4px; }
  .muted { color:#64748b; }
  a { color:#3b82f6; text-decoration:none; }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h2>📚 Банк вопросов</h2>
      <div>
        <span class="badge">Найдено: ${count}</span>
        <a href="/dashboard?admin_token=${encodeURIComponent(adminToken)}">← Назад в админку</a>
        <a href="/admin/questions-arch?admin_token=${encodeURIComponent(adminToken)}">Архив</a>
      </div>
    </div>
    <div class="chips">${packageChips}</div>
    <div class="chips">${needsChips}</div>
    <div class="chips">${answerChips}</div>
    <div class="chips">${hintChips}</div>
    <div class="chips">${confChips}</div>
    <div class="chips">${echoChips}</div>
    <table>
      <thead><tr><th>Пакет</th><th>Картинка</th><th>Тип</th><th>Фото</th><th>Вопрос</th><th>Ответ</th><th>Подсказка ИИ</th><th>Действие</th></tr></thead>
      <tbody>${htmlRows}</tbody>
    </table>
    <p class="muted" style="text-align:center;">
      Подсказка ИИ — предложение локальной модели (точность ~13%), не ответ банка.
      «нужна» = без картинки вопрос не понять; «не нужна» = кадр не показываем,
      чтобы он не выдал ответ.
    </p>
    <div style="margin-top:12px; display:flex; gap:12px; justify-content:center;">
      ${offset > 0 ? `<a href="${href({}, prevOffset)}">◀ Предыдущие</a>` : ''}
      ${hasNext ? `<a href="${href({}, nextOffset)}">Следующие ▶</a>` : ''}
    </div>
  </div>
<script>
const ADMIN_TOKEN = ${JSON.stringify(adminToken)};
async function saveAnswer(btn, encodedKey) {
  const key = decodeURIComponent(encodedKey);
  const input = btn.parentElement.querySelector('input.own');
  const answer = (input.value || '').trim();
  if (!answer) { input.focus(); return; }

  const post = async (overwrite) => {
    const res = await fetch('/admin/set-answer?admin_token=' + encodeURIComponent(ADMIN_TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionKey: key, answer, overwrite }),
    });
    return { res, data: await res.json() };
  };

  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = '…';
  try {
    let { res, data } = await post(false);
    if (!res.ok && data.error === 'у вопроса уже есть ответ') {
      if (!confirm('У вопроса уже есть ответ. Перезаписать?')) { btn.disabled = false; btn.textContent = original; return; }
      ({ res, data } = await post(true));
    }
    if (!res.ok || !data.ok) {
      btn.disabled = false;
      btn.textContent = '✕ ' + (data.error || res.status);
      return;
    }
    const cells = btn.closest('tr').children;
    const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    cells[cells.length - 3].innerHTML = '<b>' + esc(data.answer) + '</b> <span class="muted">записано</span>';
    cells[cells.length - 2].innerHTML = '<span class="muted">—</span>';
    btn.textContent = '✓';
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '✕ сеть';
  }
}

async function acceptHint(btn, encodedKey) {
  const key = decodeURIComponent(encodedKey);
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const res = await fetch('/admin/accept-hint?admin_token=' + encodeURIComponent(ADMIN_TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionKey: key }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      btn.textContent = '✕ ' + (data.error || res.status);
      return;
    }
    // колонки: …, Вопрос, Ответ, Подсказка ИИ, Действие
    const cells = btn.closest('tr').children;
    const escapeCell = (v) => String(v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    cells[cells.length - 3].innerHTML = '<b>' + escapeCell(data.answer) + '</b> <span class="muted">принято</span>';
    cells[cells.length - 2].innerHTML = '<span class="muted">—</span>';
    cells[cells.length - 1].textContent = '';
  } catch (err) {
    btn.textContent = '✕ сеть';
  }
}
</script>
</body>
</html>`;
}
