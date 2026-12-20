// ===================================================================
//  test_migrations.mjs — миграция старой questions_arch и идемпотентность
//  src/import_answers.py. Запуск: npx tsx scripts/test_migrations.mjs
//  (шаг в scripts/check.sh). В publish-копии тест import_answers.py
//  пропускается: скрипт RAG живёт вне publish-дерева.
// ===================================================================

import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IMPROVED = resolve(__dirname, '..');
const REPO_ROOT = resolve(IMPROVED, '..');
const PID = process.pid;
const DB = `/tmp/lquiz_test_migrations_${PID}.db`;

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

process.env.DB_FILE = DB;

// --------------------------------------------------------------------
//  1. Старая questions_arch: UNIQUE(question_text, package_id), без
//     game_id/question_no/played_at — ensureArchiveLayout должен
//     пересобрать таблицу, сохранив строки, и быть идемпотентным.
// --------------------------------------------------------------------
{
  rmDb(DB);
  const raw = new Database(DB);
  raw.exec(`
    CREATE TABLE questions_arch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question_text TEXT NOT NULL,
      correct_answer_id TEXT NOT NULL,
      comment TEXT,
      package_id TEXT,
      source_file TEXT,
      last_played_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(question_text, package_id)
    );
    INSERT INTO questions_arch
      (question_text, correct_answer_id, comment, package_id, source_file, last_played_at, created_at)
    VALUES
      ('Старый вопрос 1', 'Ответ 1', 'Комментарий 1', 'OLD', 'old.json', '2026-01-02 03:04:05', '2026-01-01 00:00:00'),
      ('Старый вопрос 2', 'Ответ 2', '', 'OLD', 'old.json', NULL, '2026-01-01 01:02:03');
  `);
  raw.pragma('user_version = 0');
  raw.close();

  const db = await import('../src/db.js');
  const dbRef = db.getInstance();
  ok(Number(dbRef.pragma('user_version', { simple: true })) === 7, 'миграция старой БД → v7');

  const cols = new Set(dbRef.prepare("PRAGMA table_info('questions_arch')").all().map((c) => c.name));
  ok(cols.has('game_id') && cols.has('question_no') && cols.has('played_at'), 'новые колонки архива есть');
  const sql = dbRef
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='questions_arch'")
    .get().sql;
  ok(/UNIQUE\s*\(\s*game_id\s*,\s*question_no\s*\)/i.test(sql), 'новый ключ UNIQUE(game_id, question_no)');
  ok(!/UNIQUE\s*\(\s*question_text\s*,\s*package_id\s*\)/i.test(sql), 'старого ключа по тексту больше нет');
  const idx = dbRef
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_arch_game'")
    .get();
  ok(Boolean(idx), 'индекс idx_arch_game создан');

  const rows = dbRef.prepare('SELECT * FROM questions_arch ORDER BY id').all();
  ok(rows.length === 2, 'обе старые строки сохранены');
  ok(rows[0].question_text === 'Старый вопрос 1' && rows[0].correct_answer_id === 'Ответ 1', 'текст и ответ строки 1');
  ok(rows[0].comment === 'Комментарий 1' && rows[0].package_id === 'OLD' && rows[0].source_file === 'old.json', 'метаданные строки 1');
  ok(rows[0].game_id === null && rows[0].question_no === null, 'старые строки без привязки к комнате/номеру');
  ok(rows[0].played_at === '2026-01-02 03:04:05', 'played_at взят из last_played_at');
  ok(rows[1].played_at === '2026-01-01 01:02:03', 'played_at fallback на created_at');
  const apiRows = db.getArchivedQuestions(10, 0);
  ok(apiRows.length === 2 && db.countArchivedQuestions() === 2, 'getArchivedQuestions видит мигрированные строки');

  // Повторный прогон шага 1 (сброс user_version) не должен продублировать/потерять строки.
  db.closeInstance();
  const raw2 = new Database(DB);
  raw2.exec('DELETE FROM schema_migrations;');
  raw2.pragma('user_version = 0');
  raw2.close();
  const dbRef2 = db.getInstance();
  ok(Number(dbRef2.pragma('user_version', { simple: true })) === 7, 'повторная миграция → v7');
  const rows2 = dbRef2.prepare('SELECT * FROM questions_arch ORDER BY id').all();
  ok(rows2.length === 2 && rows2[0].question_text === 'Старый вопрос 1', 'повторная миграция идемпотентна');
  ok(rows2[0].played_at === '2026-01-02 03:04:05', 'played_at не переписан при повторе');
  db.closeInstance();
  rmDb(DB);
}

// --------------------------------------------------------------------
//  2. import_answers.py — двойной --apply не плодит answers/answer_sources
//     и не меняет hits. Скрипт RAG лежит в корневом src/ (вне publish).
// --------------------------------------------------------------------
const importAnswers = join(REPO_ROOT, 'src', 'import_answers.py');
let skippedImportAnswers = false;
if (existsSync(importAnswers)) {
  const bankDb = `/tmp/lquiz_test_import_answers_bank_${PID}.db`;
  const answersDb = `/tmp/lquiz_test_import_answers_out_${PID}.db`;
  rmDb(bankDb);
  rmDb(answersDb);

  const bank = new Database(bankDb);
  bank.exec(`
    CREATE TABLE question_bank (
      question_key TEXT PRIMARY KEY,
      question_text TEXT NOT NULL,
      answer TEXT,
      package_id TEXT
    );
    INSERT INTO question_bank (question_key, question_text, answer, package_id) VALUES
      ('q_a', 'Вопрос 1', 'Ответ один.

Зачёт: ответ первый', 'PACK'),
      ('q_b', 'Вопрос 2', '1) красная; 2) синяя', 'PACK'),
      ('q_c', 'Вопрос 3', '«Партизан», «Ювентус»', 'PACK'),
      ('q_d', 'Вопрос 4', NULL, 'PACK');
  `);
  bank.close();

  const out = new Database(answersDb);
  out.exec('CREATE TABLE facts (id INTEGER PRIMARY KEY, title TEXT);');
  out.prepare('INSERT INTO facts (id, title) VALUES (1, ?)').run('Ответ один');
  out.close();

  const run = () => {
    const r = spawnSync(
      'python3',
      [importAnswers, '--apply', '--bank-db', bankDb, '--answers-db', answersDb],
      { encoding: 'utf-8' }
    );
    assert.equal(r.status, 0, `import_answers.py упал: ${r.stderr || r.stdout}`);
    return r.stdout;
  };

  const firstOut = run();
  const snap = (() => {
    const c = new Database(answersDb, { readonly: true });
    const res = {
      answers: c.prepare('SELECT COUNT(*) AS n FROM answers').get().n,
      sources: c.prepare('SELECT COUNT(*) AS n FROM answer_sources').get().n,
      hits: c.prepare('SELECT COALESCE(SUM(hits), 0) AS n FROM answers').get().n,
      linked: c.prepare('SELECT COUNT(*) AS n FROM answers WHERE fact_id IS NOT NULL').get().n,
      variants: c.prepare('SELECT COUNT(*) AS n FROM answers WHERE is_variant = 1').get().n,
      main: c.prepare("SELECT hits, is_variant FROM answers WHERE value_norm = 'ответ один'").get(),
    };
    c.close();
    return res;
  })();
  ok(snap.answers >= 4, `answers созданы (${snap.answers})`);
  ok(snap.sources >= 5, `answer_sources созданы (${snap.sources})`);
  ok(snap.main && snap.main.hits === 1 && snap.main.is_variant === 0, 'основной ответ: hits=1, is_variant=0');
  ok(snap.linked === 1, 'факт связан с ответом');
  ok(firstOut.includes('записано: новых'), 'первый прогон отчитался о записи');

  const secondOut = run();
  const snap2 = (() => {
    const c = new Database(answersDb, { readonly: true });
    const res = {
      answers: c.prepare('SELECT COUNT(*) AS n FROM answers').get().n,
      sources: c.prepare('SELECT COUNT(*) AS n FROM answer_sources').get().n,
      hits: c.prepare('SELECT COALESCE(SUM(hits), 0) AS n FROM answers').get().n,
      linked: c.prepare('SELECT COUNT(*) AS n FROM answers WHERE fact_id IS NOT NULL').get().n,
      variants: c.prepare('SELECT COUNT(*) AS n FROM answers WHERE is_variant = 1').get().n,
    };
    c.close();
    return res;
  })();
  ok(secondOut.includes('новых 0'), 'второй прогон: новых 0');
  ok(secondOut.includes('новых источников 0'), 'второй прогон: новых источников 0');
  ok(
    snap2.answers === snap.answers &&
      snap2.sources === snap.sources &&
      snap2.hits === snap.hits &&
      snap2.linked === snap.linked &&
      snap2.variants === snap.variants,
    'второй --apply не изменил ни одной цифры'
  );

  rmDb(bankDb);
  rmDb(answersDb);
} else {
  skippedImportAnswers = true;
}

console.log(
  `✅ миграции и import_answers: ${checks} проверок` +
    (skippedImportAnswers ? ' (import_answers.py пропущен: вне publish-дерева)' : ' (включая import_answers.py ×2)')
);
