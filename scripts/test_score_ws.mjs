// ===================================================================
//  test_score_ws.mjs — сквозная проверка зачёта/незачёта на живом движке
// ===================================================================
//  Запуск (сервер уже поднят):
//    node scripts/test_score_ws.mjs <port> <gameId> <adminToken> "<ответ1>" "<ответ2>"
//
//  Имя файла историческое («ws»): транспорт теперь длинный опрос
//  (GET /poll + POST /ready|/answer|/start), но сценарий тот же.
//
//  Подключается одной командой, стартует игру, отвечает заданными строками
//  по вопросам по порядку и печатает, что сказал сервер: SHOW_CORRECT_ANSWER
//  и LEADERBOARD_UPDATE. Нужен, чтобы проверить правила зачёта на живом
//  движке, а не только на юнит-тестах.
// ===================================================================

import { PollClient } from './lib/poll_client.mjs';

const [port, gameId, adminToken, ...answers] = process.argv.slice(2);
if (!port || !gameId || !adminToken) {
  console.error('usage: node scripts/test_score_ws.mjs <port> <gameId> <adminToken> "<answer1>" ...');
  process.exit(2);
}

const BASE = `http://127.0.0.1:${port}`;
const TEAM = 'ACHECK';
let qIndex = 0;
let score = null;

const team = new PollClient({
  baseUrl: BASE,
  gameId,
  team: TEAM,
  pollTimeoutMs: 3000,
  onEvent: async (msg) => {
    if (msg.type === 'NEW_QUESTION') {
      const answer = answers[qIndex] ?? '';
      console.log(`Q${msg.questionId}: отвечаю «${answer}»`);
      await team.send({ type: 'SUBMIT_ANSWER', answer, questionId: msg.questionId });
      qIndex += 1;
    } else if (msg.type === 'SHOW_CORRECT_ANSWER') {
      console.log(`Q${msg.questionId}: правильный ответ «${msg.answer}»`);
    } else if (msg.type === 'LEADERBOARD_UPDATE') {
      const me = (msg.leaderboard ?? []).find((e) => e.team_id === TEAM);
      score = me?.score ?? 0;
      console.log(`  счёт ${TEAM}: ${score}`);
    } else if (msg.type === 'GAME_OVER') {
      const me = (msg.leaderboard ?? []).find((e) => e.team_id === TEAM);
      console.log(`ИТОГ: ${me?.score ?? 0} очков`);
      await team.close();
      process.exit(0);
    }
  },
  onError: (err) => {
    console.error('опрос упал:', err.message ?? err);
    process.exit(1);
  },
});

team.start();
await team.send({ type: 'READY' });

// Старт игры от админа: тот же транспорт, отдельная «команда».
const admin = new PollClient({ baseUrl: BASE, gameId, team: 'ADMIN', pollTimeoutMs: 3000 });
admin.start();
await admin.send({ type: 'READY' });
setTimeout(() => {
  admin.send({ type: 'START_GAME', token: adminToken }).catch(() => {});
}, 300);

setTimeout(() => {
  console.error('таймаут: игра не дошла до GAME_OVER');
  process.exit(1);
}, 60_000);
