// ===================================================================
//  test_memojson.mjs — пакет `memojson` из JSON (MEMOJSON_FILE / поле хоста)
//  Запуск: npx tsx scripts/test_memojson.mjs              (юнит на временной БД)
//          npx tsx scripts/test_memojson.mjs --http PORT TOKEN
//  Шаг в scripts/check.sh.
// ===================================================================

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const PID = process.pid;
const DB = `/tmp/lquiz_test_memojson_${PID}.db`;
const DIR = `/tmp/lquiz_test_memojson_${PID}`;
process.env.DB_FILE = DB;

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};
const rmDb = (p) => {
  for (const f of [p, `${p}-wal`, `${p}-shm`]) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
};

const db = await import('../src/db.js');
const bank = await import('../src/question_bank.js');

try {
  rmDb(DB);
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  const file = join(DIR, 'questions_memojson.json');
  const writeJson = (obj) => writeFileSync(file, JSON.stringify(obj), 'utf-8');

  const first = [
    { id: 1, text: 'Столица Франции, город с Эйфелевой башней и Лувром?', answer: 'Париж', commentary: 'столица' },
    { id: 2, text: 'Второй тестовый вопрос про реку в Египте и её дельту?', answer: 'Нил' },
  ];
  writeJson(first);
  const st1 = bank.importQuestionsFromFiles(DIR, {
    file: 'questions_memojson.json',
    packageId: 'memojson',
    replace: true,
  });
  ok(st1.length === 1 && st1[0].packageId === 'memojson', 'импорт только нужного файла с package_id memojson');
  ok(st1[0].inserted === 2 && st1[0].errors.length === 0, 'импортированы 2 вопроса');

  const dbRef = db.getInstance();
  const opts1 = bank.bankPackageOptions();
  const m1 = opts1.find((p) => p.packageId === 'memojson');
  ok(m1 && m1.playable === 2 && m1.total === 2, 'memojson в bankPackageOptions (2 играбельных)');

  // другой пакет и подсказка к вопросу memojson не должны пострадать/остаться
  writeFileSync(
    join(DIR, 'questions_otherpkg.json'),
    JSON.stringify([
      { id: 1, text: 'Уникальный вопрос другого пакета про горы и высокие вершины?', answer: 'Эверест' },
    ]),
    'utf-8'
  );
  const stOther = bank.importQuestionsFromFiles(DIR, { file: 'questions_otherpkg.json' });
  ok(stOther[0].packageId === 'OTHERPKG' && stOther[0].inserted === 1, 'другой пакет импортирован');
  const otherKey = dbRef
    .prepare("SELECT question_key FROM question_bank WHERE package_id = 'OTHERPKG' LIMIT 1")
    .get().question_key;
  const oldKey = dbRef
    .prepare("SELECT question_key FROM question_bank WHERE package_id = 'memojson' ORDER BY question_key LIMIT 1")
    .get().question_key;
  dbRef.exec(`
    CREATE TABLE IF NOT EXISTS answer_suggestions (
      question_key TEXT PRIMARY KEY,
      answer TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'ai',
      model TEXT,
      confidence TEXT,
      with_image INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  dbRef
    .prepare("INSERT INTO answer_suggestions (question_key, answer, confidence) VALUES (?, ?, ?)")
    .run(oldKey, 'подсказка', 'низкая');

  // Заменяем memojson новым JSON: старые строки и подсказки исчезают, OTHERPKG остаётся
  writeJson([{ id: 7, text: 'Новый вопрос про моря и океаны для проверки замены пакета?', answer: 'Тихий' }]);
  const st2 = bank.importQuestionsFromFiles(DIR, {
    file: 'questions_memojson.json',
    packageId: 'memojson',
    replace: true,
  });
  ok(st2[0].inserted === 1, 'замена: новый вопрос импортирован');
  const rows = dbRef.prepare("SELECT question_key, question_text FROM question_bank WHERE package_id = 'memojson'").all();
  ok(rows.length === 1 && rows[0].question_text.includes('Новый вопрос'), 'замена: старых строк memojson нет');
  const oldRow = dbRef.prepare('SELECT 1 FROM question_bank WHERE question_key = ?').get(oldKey);
  ok(!oldRow, 'старый ключ memojson удалён');
  const oldSugg = dbRef.prepare('SELECT 1 FROM answer_suggestions WHERE question_key = ?').get(oldKey);
  ok(!oldSugg, 'подсказка старого ключа memojson удалена');
  const otherRow = dbRef.prepare('SELECT 1 FROM question_bank WHERE question_key = ?').get(otherKey);
  ok(Boolean(otherRow), 'другой пакет не задет заменой');
} finally {
  try {
    db.closeInstance();
  } catch {}
  rmDb(DB);
  rmSync(DIR, { recursive: true, force: true });
}

// --- HTTP: пакет memojson должен быть в списке пакетов и стартовать игру ---
const args = process.argv.slice(2);
const httpIdx = args.indexOf('--http');
if (httpIdx !== -1) {
  const port = args[httpIdx + 1];
  const token = args[httpIdx + 2];
  assert.ok(port && token, 'нужны PORT и ADMIN_TOKEN');
  const base = `http://127.0.0.1:${port}`;
  const enc = encodeURIComponent(token);

  const dash = await fetch(`${base}/dashboard?admin_token=${enc}`);
  ok(dash.status === 200, '/dashboard → 200');
  const html = await dash.text();
  ok(html.includes('<option value="memojson"'), 'в выпадающем списке пакетов есть memojson');
  ok(/memojson — \d+ играбельных/.test(html), 'memojson показан с числом играбельных');

  const room = 'MEMOCHECK';
  const start = await fetch(
    `${base}/admin/start-game?admin_token=${enc}&gameId=${room}&package=memojson`,
    { method: 'POST' }
  );
  ok(start.status === 200, `старт комнаты ${room} с пакетом memojson → 200 (${start.status})`);
  const started = await start.json();
  ok(started.packageId === 'memojson', 'start-game вернул packageId=memojson');
  ok(started.questions === 2, `в колоде 2 вопроса из JSON (${started.questions})`);

  const roomsRes = await fetch(`${base}/admin/rooms?admin_token=${enc}`);
  const rooms = await roomsRes.json();
  const r = (rooms.rooms || []).find((x) => x.gameId === room);
  ok(Boolean(r) && r.packageId === 'memojson', 'комната в /admin/rooms с пакетом memojson');

  const stop = await fetch(`${base}/admin/stop-room?admin_token=${enc}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ gameId: room }),
  });
  ok(stop.status === 200, 'комната memojson остановлена');
}

console.log(
  `✅ memojson: ${checks} проверок${httpIdx !== -1 ? ' (включая HTTP: список пакетов и старт)' : ''}`
);
