#!/usr/bin/env node
/**
 * Запуск движка «из коробки»: собирает dist (через prestart), при первом старте
 * импортирует колоду из data/bingo_tg, если банк пуст, и только потом поднимает сервер.
 *
 * Зачем: на чистом клоне dist/ и hermes_chgk.db отсутствуют, поэтому голый
 * `node dist/index.js` не работает, а сервер с пустым банком бесполезен («банк пуст»).
 *
 * Переменные окружения:
 *   DB_FILE=путь        — своя база (импорт проверяет именно её)
 *   START_SKIP_IMPORT=1 — не трогать банк, стартовать как есть
 *   START_DECK_DIR=путь — откуда брать пакет (по умолчанию data/bingo_tg)
 *
 * Все остальные аргументы пробрасываются серверу как есть.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'dist', 'index.js');
// Колода по умолчанию: data/bingo_tg (рабочий репозиторий) или questions
// (публичная копия, где пакет лежит рядом с README) — что найдётся первым.
const DECK_DIR =
  process.env.START_DECK_DIR ||
  [path.join(ROOT, 'data', 'bingo_tg'), path.join(ROOT, 'questions')].find((d) => existsSync(d)) ||
  path.join(ROOT, 'data', 'bingo_tg');
const dbPath = process.env.DB_FILE || path.join(ROOT, 'hermes_chgk.db');

const log = (msg) => console.log(`[start] ${msg}`);

async function bankCount() {
  if (!existsSync(dbPath)) return 0;
  try {
    // better-sqlite3 — обычная зависимость движка, доступна и без dev-пакетов
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      return db.prepare('select count(*) as n from question_bank').get().n;
    } finally {
      db.close();
    }
  } catch {
    return 0; // файла нет таблицы — считаем, что банк пуст
  }
}

// tsx нужен для импорта колоды (import_bank.ts — TypeScript).
// 1) обычный путь — dev-зависимость: node_modules/.bin/tsx;
// 2) если ставили без dev (npm ci в NODE_ENV=production), берём через npx:
//    без этого банк молча остаётся пустым и сервер стартует «играть нечем».
function findTsx() {
  const bin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  if (existsSync(bin)) return { command: bin, args: [] };
  const cli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (existsSync(cli)) return { command: process.execPath, args: [cli] };
  return { command: 'npx', args: ['--yes', 'tsx'] };
}

function importDeck() {
  const files = existsSync(DECK_DIR) ? readdirSync(DECK_DIR).filter((f) => f.endsWith('.json')) : [];
  if (files.length === 0) {
    log(`пакет не найден в ${DECK_DIR} — стартую с пустым банком`);
    return false;
  }
  const tsx = findTsx();
  log(`банк пуст — импортирую ${DECK_DIR} (через ${path.basename(tsx.command)})`);
  const r = spawnSync(tsx.command, [...tsx.args, path.join(ROOT, 'src', 'import_bank.ts'), DECK_DIR], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (r.status !== 0) {
    log(`импорт завершился с кодом ${r.status} — стартую как есть`);
    return false;
  }
  return true;
}

if (!existsSync(SERVER)) {
  log('нет dist/index.js — собрать: npm run build (или запустить через npm start)');
  process.exit(1);
}

if (process.env.START_SKIP_IMPORT !== '1') {
  const before = await bankCount();
  if (before > 0) {
    log(`банк на месте: ${before} вопросов (${path.relative(ROOT, dbPath) || dbPath})`);
  } else {
    importDeck();
    const after = await bankCount();
    log(after > 0 ? `готово: ${after} вопросов в банке` : 'банк остался пустым — играть нечем');
  }
}

const child = spawn(process.execPath, [SERVER, ...process.argv.slice(2)], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => child.kill(sig));
}
child.on('exit', (code, signal) => {
  process.exit(signal ? 0 : (code ?? 0));
});
