// ===================================================================
//  test_deck_rotation.mjs — колода собирается на каждый старт игры
//  Запуск: npx tsx scripts/test_deck_rotation.mjs   (шаг в scripts/check.sh)
//
//  Зачем: раньше вопросы сиделись один раз при запуске сервера, поэтому
//  повторный /start в той же комнате играл ту же колоду и в том же порядке,
//  а комната с другим gameId стартовала пустой (GAME_OVER, 0 вопросов).
//  Проверяем на копии БД: (1) при подъёме сервера в комнату ничего не пишется,
//  (2) три старта подряд в одной комнате дают три непересекающиеся колоды,
//  (3) комната с другим gameId получает свою колоду.
// ===================================================================

import assert from 'node:assert/strict';
import { spawn, execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SOURCE_DB = process.env.DB_FILE || join(ROOT, 'hermes_chgk.db');
const TMP_DB = `/tmp/lquiz_rotation_${process.pid}.db`;
const TOKEN = 'ROTTOK';
const ROOM = 'ROTA';
const OTHER = 'ROTB';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanupFiles = () => {
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let srv = null;
let failed = 0;
const check = (name, cond, extra = '') => {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
};

try {
  // Публичная копия репозитория (publish/) не содержит рабочей БД: тогда банк
  // собираем из вопросов пакета, лежащих рядом (questions/questions_*.json).
  const deckDir = join(ROOT, 'questions');
  if (existsSync(SOURCE_DB)) {
    execSync(`sqlite3 "${SOURCE_DB}" ".backup '${TMP_DB}'"`);
  } else if (existsSync(deckDir)) {
    execSync('npx tsx src/import_bank.ts questions', {
      cwd: ROOT,
      env: { ...process.env, DB_FILE: TMP_DB },
      stdio: 'ignore',
    });
  } else {
    throw new Error(`нет ни ${SOURCE_DB}, ни каталога ${deckDir}`);
  }

  const port = await freePort();
  const BASE = `http://127.0.0.1:${port}`;
  srv = spawn('node', ['dist/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DB_FILE: TMP_DB,
      PORT: String(port),
      HOST: '127.0.0.1',
      ADMIN_TOKEN: TOKEN,
      GAME_ID: ROOM,
      TOTAL_QUESTIONS: '3',
      ROUND_TIME_MS: '150',
      COOLDOWN_TIME_MS: '50',
      PAUSE_AFTER_QUESTIONS: '99',
      ENDING_MS: '50',
      PAUSE_DURATION_MS: '50',
      DB_SYNC_BACK: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', () => {});
  srv.stderr.on('data', () => {});

  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/status`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await sleep(200);
  }
  if (!ready) throw new Error('сервер не поднялся');
  console.log('  сервер поднят');

  // 1. При подъёме сервера комната ещё пуста и архив не пишется.
  const db = new Database(TMP_DB, { readonly: true });
  const qBoot = db.prepare('SELECT COUNT(*) AS c FROM questions WHERE game_id = ?').get(ROOM).c;
  const aBoot = db.prepare('SELECT COUNT(*) AS c FROM questions_arch WHERE game_id = ?').get(ROOM).c;
  db.close();
  check('при подъёме сервера вопросы в комнату не сидятся', qBoot === 0 && aBoot === 0, `questions=${qBoot}, arch=${aBoot}`);

  async function play(room, team) {
    let cursor = null;
    const texts = [];
    let started = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      const qs = new URLSearchParams({ gameId: room, team, timeout: '300' });
      if (cursor !== null) qs.set('since', String(cursor));
      const res = await fetch(`${BASE}/poll?${qs}`);
      const data = await res.json();
      for (const e of data.events || []) {
        if (e.type === 'NEW_QUESTION') texts.push(e.questionText);
        if (e.type === 'GAME_OVER') {
          cursor = data.seq;
          return { texts, started };
        }
      }
      cursor = data.seq;
      if (cursor !== null && !started) {
        started = true;
        await fetch(`${BASE}/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ gameId: room, team, token: TOKEN }),
        });
      }
    }
    return { texts, started, timeout: true };
  }

  const g1 = await play(ROOM, 'T1');
  const g2 = await play(ROOM, 'T2');
  const g3 = await play(ROOM, 'T3');
  const g4 = await play(OTHER, 'T4');

  const overlap = (a, b) => a.filter((t) => b.includes(t)).length;
  check('первый старт комнаты даёт колоду из 3 вопросов', g1.texts.length === 3, `получено ${g1.texts.length}`);
  check('второй старт той же комнаты — другая колода', g2.texts.length === 3 && overlap(g1.texts, g2.texts) === 0, `пересечение ${overlap(g1.texts, g2.texts)}`);
  check('третий старт той же комнаты не возвращает первую колоду', g3.texts.length === 3 && overlap(g1.texts, g3.texts) === 0 && overlap(g2.texts, g3.texts) === 0);
  check('комната с другим gameId стартует со своей колодой', g4.texts.length === 3 && overlap([...g1.texts, ...g2.texts, ...g3.texts], g4.texts) === 0, `получено ${g4.texts.length}`);

  // Сыгранная колода помечена, архив комнаты переписан последней партией.
  const db2 = new Database(TMP_DB, { readonly: true });
  const archived = db2.prepare('SELECT COUNT(*) AS c FROM questions_arch WHERE game_id = ?').get(ROOM).c;
  const playedNow = db2.prepare("SELECT COUNT(*) AS c FROM question_bank WHERE play_count > 0").get().c;
  const otherArch = db2.prepare('SELECT COUNT(*) AS c FROM questions_arch WHERE game_id = ?').get(OTHER).c;
  db2.close();
  check('архив комнаты — ровно её последняя партия (3 показа)', archived === 3, `строк ${archived}`);
  check('архив второй комнаты заполнен', otherArch === 3, `строк ${otherArch}`);
  check('в банке растёт счётчик сыгранных вопросов', playedNow >= 9, `play_count>0: ${playedNow}`);
} catch (err) {
  failed += 1;
  console.error(`  ❌ ошибка прогона: ${err.message}`);
} finally {
  if (srv) {
    srv.kill('SIGTERM');
    await sleep(400);
    srv.kill('SIGKILL');
  }
  cleanupFiles();
}

if (failed > 0) {
  console.error(`\n❌ колода на старт игры: провалено ${failed}`);
  process.exit(1);
}
console.log('\n✅ колода собирается на каждый старт игры: проверки пройдены');
