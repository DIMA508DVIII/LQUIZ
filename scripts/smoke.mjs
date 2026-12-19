// ===================================================================
//  scripts/smoke.mjs — смоук-тест игрового цикла по длинному опросу
// ===================================================================
//
//  Запуск (сервер уже поднят):
//    ADMIN_TOKEN=smoke node scripts/smoke.mjs [port] [gameId] [teamA] [teamB] [questionsFile]
//  ADMIN_TOKEN должен совпадать с токеном сервера — без него старт отклоняется.
//
//  Транспорт — тот же, что у браузерного клиента: висящий GET /poll с
//  курсором since плюс POST /ready, /answer, /start. WebSocket не нужен,
//  поэтому смоук заодно проверяет, что игра играется без него.
//
//  Ответы для команды A берутся по тексту вопроса из банка question_bank,
//  поэтому смоук работает и с колодой из банка, и с колодой из JSON-файла.
//
//  Проверяет: подключение → READY → старт → вопросы идут → ответы
//  принимаются → ROUND_ENDED/SHOW_CORRECT_ANSWER → скоринг → GAME_OVER,
//  и что очки получила только ответившая верно команда.
//  Выходит с кодом 1, если ожидаемые события не пришли.
// ===================================================================

import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const port = process.argv[2] || '3111';
const gameId = process.argv[3] || 'GM1';
const teamA = process.argv[4] || 'TeamA';
const teamB = process.argv[5] || 'TeamB';
// В публичной копии src/questions.json (пример KRUG_SET) не поставляется —
// там единственный пакет questions/questions_BINGO_TG.json; ответы для банка
// смоук всё равно берёт по тексту из question_bank, JSON нужен только как запасной.
const defaultQuestionFiles = [
  join(__dirname, '..', 'src', 'questions.json'),
  join(__dirname, '..', 'questions', 'questions_BINGO_TG.json'),
];
const questionsFile =
  process.argv[6] || defaultQuestionFiles.find((p) => existsSync(p)) || defaultQuestionFiles[0];

const BASE = `http://127.0.0.1:${port}`;
/** Опрос висит 3 с: событие приходит сразу, таймаут — только когда в комнате тихо. */
const POLL_TIMEOUT_MS = 3000;
const WRONG_ANSWER = 'заведомо неверный ответ';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- словарь ответов: JSON-колода и банк question_bank -----------------

const bank = JSON.parse(readFileSync(questionsFile, 'utf-8'));
const answerById = new Map(bank.map((q) => [q.id, String(q.answer || '').split(',')[0].trim()]));

// Ответы из банка question_bank — по нормализованному тексту вопроса.
function normalize(text) {
  return String(text ?? '')
    .normalize('NFC')
    .replace(/ё/g, 'е')
    .replace(/Ё/g, 'Е')
    .replace(/[«»„“”'`]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const answerByText = new Map();
const dbFile = process.env.DB_FILE || join(__dirname, '..', 'hermes_chgk.db');
try {
  const db = new Database(dbFile, { readonly: true });
  const rows = db.prepare('SELECT question_text_norm, answer FROM question_bank').all();
  for (const row of rows) answerByText.set(row.question_text_norm, String(row.answer || '').split(',')[0].trim());
  db.close();
  console.log(`банк ответов: ${answerByText.size} (${dbFile})`);
} catch (err) {
  console.log(`банк ответов недоступен: ${err.message}`);
}

// --- клиент команды на длинном опросе ----------------------------------

const seen = [];
const scores = new Map();
let gameOver = false;

class PollTeam {
  constructor(team) {
    this.team = team;
    this.cursor = null;
    this.stopped = false;
    this.running = Promise.resolve();
  }

  async post(path, body = {}) {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameId, team: this.team, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) console.log(`[${this.team}] ${path} → ${res.status} ${data.error ?? ''}`);
    return { ok: res.ok, status: res.status, data };
  }

  start() {
    this.running = this.loop();
    return this;
  }

  async loop() {
    while (!this.stopped) {
      try {
        const qs = new URLSearchParams({ gameId, team: this.team, timeout: String(POLL_TIMEOUT_MS) });
        if (this.cursor !== null) qs.set('since', String(this.cursor));

        const res = await fetch(`${BASE}/poll?${qs}`, { cache: 'no-store' });
        if (res.status === 204) continue;
        if (res.status === 429) {
          await sleep(500);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        this.cursor = data.seq;
        if (data.reset) console.log(`[${this.team}] ⚠️ курсор сброшен — сервер просит полный статус`);

        for (const event of data.events ?? []) {
          seen.push({ team: this.team, type: event.type });
          await this.onEvent(event);
        }
      } catch (err) {
        if (this.stopped) return;
        console.log(`[${this.team}] опрос упал: ${err.message}`);
        await sleep(300);
      }
    }
  }

  async onEvent(msg) {
    if (msg.type === 'NEW_QUESTION') {
      const accepted = answerByText.get(normalize(msg.questionText)) || answerById.get(msg.questionId) || '';
      if (!accepted && this.team === teamA) {
        console.log(`[${this.team}] ⚠️ нет ответа для Q${msg.questionId} — сверьте колоду`);
      }
      const answer = this.team === teamA ? accepted : WRONG_ANSWER;
      await this.post('/answer', { answer, questionId: msg.questionId });
      console.log(`[${this.team}] Q${msg.questionId} "${String(msg.questionText).slice(0, 60)}..." → ответ: "${answer}"`);
    }

    if (msg.type === 'SHOW_CORRECT_ANSWER') {
      console.log(`[${this.team}] правильный ответ: ${msg.correctAnswer}`);
    }

    if (msg.type === 'LEADERBOARD_UPDATE' || msg.type === 'GAME_OVER') {
      for (const row of msg.leaderboard || []) scores.set(row.team_id, row.score);
      console.log(`[${this.team}] ${msg.type}: ${JSON.stringify(msg.leaderboard)}`);
    }

    if (msg.type === 'GAME_PAUSED') console.log(`[${this.team}] пауза: ${msg.message}`);
    if (msg.type === 'GAME_RESUMING') console.log(`[${this.team}] продолжаем: ${msg.message}`);
    if (msg.type === 'ERROR') console.log(`[${this.team}] ОШИБКА: ${msg.message}`);

    if (msg.type === 'GAME_OVER') {
      gameOver = true;
      this.stopped = true;
    }
  }
}

const clientA = new PollTeam(teamA).start();
const clientB = new PollTeam(teamB).start();

await sleep(300);
await clientA.post('/ready');
await clientB.post('/ready');
console.log('→ READY отправлен, стартуем игру');

// Старт принимается только с админ-токеном; берём тот же, что у сервера.
const started = await clientA.post('/start', { token: process.env.ADMIN_TOKEN || 'SMOKE' });
if (!started.ok) {
  console.log(`[${teamA}] старт отклонён: ${started.status} ${started.data.error ?? ''}`);
  clientA.stopped = true;
  clientB.stopped = true;
  process.exit(1);
}

const deadline = Date.now() + 90_000;
while (!gameOver && Date.now() < deadline) {
  await sleep(200);
}

clientA.stopped = true;
clientB.stopped = true;
await Promise.all([clientA.running, clientB.running]);

// --- итог --------------------------------------------------------------

const types = new Set(seen.map((s) => s.type));
const required = ['NEW_QUESTION', 'ROUND_ENDED', 'SHOW_CORRECT_ANSWER', 'LEADERBOARD_UPDATE', 'GAME_OVER'];
const missing = required.filter((t) => !types.has(t));

console.log('\n=== ИТОГ ===');
console.log('сообщения:', [...types].sort().join(', '));
console.log('очки:', JSON.stringify(Object.fromEntries(scores)));
console.log(`${teamA} должен быть впереди ${teamB}`);

const scoreA = scores.get(teamA) ?? 0;
const scoreB = scores.get(teamB) ?? 0;
const problems = [];

if (missing.length > 0) problems.push(`не пришли сообщения: ${missing.join(', ')}`);
if (!gameOver) problems.push('игра не дошла до GAME_OVER за 90 с');
if (scoreA <= scoreB) problems.push(`ожидалось score(${teamA}) > score(${teamB}), а вышло ${scoreA} и ${scoreB}`);
if (scoreA <= 0) problems.push(`${teamA} не получила очков за верные ответы`);

if (problems.length === 0) {
  console.log('✅ СМОУК-ТЕСТ ПРОЙДЕН: игра играется по длинному опросу, очки считаются верно');
  process.exit(0);
}

for (const problem of problems) console.log(`❌ ${problem}`);
console.log('❌ СМОУК-ТЕСТ ПРОВАЛЕН');
process.exit(1);
