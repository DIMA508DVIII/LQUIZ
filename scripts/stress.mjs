// ===================================================================
//  scripts/stress.mjs — нагрузочный клиент (N команд, быстрый режим)
// ===================================================================
//  node scripts/stress.mjs <port> <teams> <questions> <gameId> <adminToken>
//
//  Что делает: поднимает N клиентов на длинном опросе (GET /poll), шлёт
//  READY от первых min(N, READY_LIMIT) команд, стартует игру, на каждый
//  NEW_QUESTION отвечает через случайную задержку и считает:
//   - время подключения всех клиентов,
//   - фан-аут TEAM_READY_UPDATE (сообщений/время),
//   - по каждому вопросу: приход NEW_QUESTION (skew p50/p95/max),
//   - сколько ответов отправлено и сколько событий/с прошло,
//   - количество ошибок опроса.
//
//  Важно: у комнаты есть лимит одновременно висящих запросов
//  (POLL_MAX_WAITERS, по умолчанию 200). Для прогона на 1000 команд сервер
//  надо поднять с POLL_MAX_WAITERS=1200, иначе клиенты получат 429 и
//  метрики покажут backpressure, а не задержки доставки.
// ===================================================================

import { PollClient } from './lib/poll_client.mjs';

const port = process.argv[2] || '3111';
const TEAMS = Number(process.argv[3] || '40');
const QUESTIONS = Number(process.argv[4] || '10');
const gameId = process.argv[5] || 'G1';
const adminToken = process.argv[6] || 'FASTTOKEN';
const READY_LIMIT = Number(process.env.READY_LIMIT || Math.min(TEAMS, 100));

const BASE = `http://127.0.0.1:${port}`;

const clients = [];
let connected = 0;
let connectErrors = 0;
let pollErrors = 0;
let readyUpdates = 0;
const msgCount = { total: 0 };
const questionArrivals = new Map(); // questionId -> [ts,...]
let gameOver = false;
let gameOverAt = 0;
let questionsSeen = 0;
let answersSent = 0;
const t0 = Date.now();

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

function connectOne(i) {
  const team = `T${i}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (ok) connected += 1;
      else connectErrors += 1;
      resolve();
    };

    const client = new PollClient({
      baseUrl: BASE,
      gameId,
      team,
      pollTimeoutMs: 20_000,
      onEvent: async (msg) => {
        // Первое событие (синтезированный GAME_STATE) = канал открыт.
        finish(true);
        msgCount.total += 1;

        switch (msg.type) {
          case 'NEW_QUESTION': {
            questionsSeen += 1;
            const ts = Date.now();
            const arr = questionArrivals.get(msg.questionId) || [];
            arr.push(ts);
            questionArrivals.set(msg.questionId, arr);
            // отвечаем через 100-400 мс (ANSWERS=no — режим «только слушаем»)
            const delay = 100 + Math.random() * 300;
            if (process.env.ANSWERS === 'no') break;
            setTimeout(() => {
              if (!client.open) return;
              client
                .send({
                  type: 'SUBMIT_ANSWER',
                  answer: `ans-${i}-${msg.questionId}`,
                  questionId: msg.questionId,
                })
                .then(() => {
                  answersSent += 1;
                })
                .catch(() => {});
            }, delay);
            break;
          }
          case 'TEAM_READY_UPDATE':
            readyUpdates += 1;
            break;
          case 'GAME_OVER':
            if (!gameOver) {
              gameOver = true;
              gameOverAt = Date.now();
            }
            break;
        }
      },
      onError: () => {
        pollErrors += 1;
        finish(false);
      },
    });

    clients[i] = client;
    client.start();
    // Страховка от вечного ожидания: если канал не открылся за 10 с — провал.
    setTimeout(() => finish(false), 10_000);
  });
}

async function main() {
  // 1. подключение
  const connectStart = Date.now();
  const BATCH = 100;
  for (let start = 0; start < TEAMS; start += BATCH) {
    const batch = [];
    for (let i = start; i < Math.min(start + BATCH, TEAMS); i += 1) batch.push(connectOne(i));
    await Promise.all(batch);
  }
  const connectMs = Date.now() - connectStart;
  await new Promise((r) => setTimeout(r, 300));

  // 2. READY от ограниченного набора команд
  const readyStart = Date.now();
  const readyN = Math.min(READY_LIMIT, TEAMS);
  for (let i = 0; i < readyN; i += 1) {
    const client = clients[i];
    if (client && client.open) await client.send({ type: 'READY' });
  }
  await new Promise((r) => setTimeout(r, 500));
  const readyMs = Date.now() - readyStart;

  // 3. старт игры
  const ctl = clients[0];
  if (!ctl || !ctl.open) {
    console.log(JSON.stringify({ error: 'нет управляющего клиента', connected, connectErrors }));
    process.exit(1);
  }
  const gameStart = Date.now();
  await ctl.send({ type: 'START_GAME', token: adminToken });

  // 4. ждём GAME_OVER (или таймаут)
  const deadline = Date.now() + QUESTIONS * 4000 + 15000;
  while (!gameOver && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const gameMs = (gameOver ? gameOverAt : Date.now()) - gameStart;

  // 5. отчёт
  const skews = [];
  const perQ = [];
  for (const [qid, arr] of questionArrivals) {
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    skews.push(max - min);
    perQ.push({ qid, clients: arr.length, spreadMs: max - min });
  }
  const report = {
    teams: TEAMS,
    gameId,
    connected,
    connectErrors,
    pollErrors,
    connectMs,
    connectPerClientMs: +(connectMs / Math.max(1, connected)).toFixed(2),
    readyN,
    readyFanoutMsgs: readyUpdates,
    readyMs,
    questionsSeen,
    expectedQuestionMsgs: QUESTIONS * connected,
    answersSent,
    gameOver,
    gameMs,
    msgTotal: msgCount.total,
    msgPerSec: +(msgCount.total / Math.max(0.001, gameMs / 1000)).toFixed(0),
    newQuestionSkewMs: {
      p50: pct(skews, 50),
      p95: pct(skews, 95),
      max: skews.length ? Math.max(...skews) : 0,
    },
    perQuestion: perQ.slice(0, 3),
    wallMs: Date.now() - t0,
  };
  console.log(JSON.stringify(report, null, 1));
  await Promise.all(clients.map((c) => c?.close?.()));
  setTimeout(() => process.exit(0), 200);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
