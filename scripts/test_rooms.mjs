// ===================================================================
//  test_rooms.mjs — комнаты: список, остановка, автозакрытие, QR
//  Запуск: npx tsx scripts/test_rooms.mjs   (шаг в scripts/check.sh)
//
//  Проверяем на копии БД и живом сервере:
//   (1) /admin/rooms и /admin/stop-room требуют токен;
//   (2) список показывает запущенные комнаты и кто их опрашивает;
//   (3) остановка комнаты убирает её из списка, а клиент получает
//       ROOM_STOPPED и статус IDLE;
//   (4) комнату можно снова запустить после остановки;
//   (5) брошенная активная игра (никто не опрашивает) останавливается
//       сборкой мусора через ROOM_ABANDON_MS;
//   (6) /qr.png отдаёт PNG для http(s)-ссылки и 400 на мусор;
//   (7) дашборд содержит блоки комнат и подключения (QR).
// ===================================================================

import assert from 'node:assert/strict';
import { spawn, execSync, execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const SOURCE_DB = process.env.DB_FILE || join(ROOT, 'hermes_chgk.db');
const TMP_DB = `/tmp/lquiz_rooms_${process.pid}.db`;
const TOKEN = 'ROOMTOK';
const ROOM = 'ROOMA';
const ROOM_B = 'ROOMB';
const ROOM_C = 'ABAN';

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
let keepA = true;
const check = (name, cond, extra = '') => {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
};

try {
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
      ROUND_TIME_MS: '400',
      COOLDOWN_TIME_MS: '50',
      PAUSE_AFTER_QUESTIONS: '99',
      ENDING_MS: '50',
      PAUSE_DURATION_MS: '50',
      DB_SYNC_BACK: '0',
      ROOM_GC_INTERVAL_MS: '150',
      ROOM_ABANDON_MS: '1200',
      ROOM_IDLE_MS: '60000',
      POLL_GRACE_MS: '100',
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

  const auth = `admin_token=${encodeURIComponent(TOKEN)}`;
  const startRoom = (room) =>
    fetch(`${BASE}/admin/start-game?${auth}&gameId=${encodeURIComponent(room)}`, {
      method: 'POST',
    }).then((r) => r.json());
  const rooms = () =>
    fetch(`${BASE}/admin/rooms?${auth}`).then((r) => r.json());
  const pollOnce = async (room, team, since = null, timeoutMs = 150) => {
    const qs = new URLSearchParams({ gameId: room, team, timeout: String(timeoutMs) });
    if (since !== null) qs.set('since', String(since));
    const res = await fetch(`${BASE}/poll?${qs}`);
    return res.json();
  };

  // 1. Авторизация админских маршрутов комнат.
  const noToken = await fetch(`${BASE}/admin/rooms`);
  const noStop = await fetch(`${BASE}/admin/stop-room`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gameId: ROOM }),
  });
  check('/admin/rooms без токена → 401', noToken.status === 401, `http=${noToken.status}`);
  check('/admin/stop-room без токена → 401', noStop.status === 401, `http=${noStop.status}`);

  // 2. Две комнаты стартуют независимо; комнату A держим живым опросом.
  await startRoom(ROOM);
  await startRoom(ROOM_B);
  let cursorA = null;
  const keepAlive = (async () => {
    while (keepA) {
      try {
        const data = await pollOnce(ROOM, 'KeepAlive', cursorA, 600);
        cursorA = data.seq;
      } catch {}
      await sleep(5);
    }
  })();

  await sleep(250);
  const list1 = await rooms();
  const byId = (data, id) => data.rooms.find((r) => r.gameId === id);
  check('список комнат отдаётся', Array.isArray(list1.rooms) && list1.defaultGameId === ROOM);
  check('в списке обе запущенные комнаты', Boolean(byId(list1, ROOM) && byId(list1, ROOM_B)), JSON.stringify(list1.rooms.map((r) => r.gameId)));
  check('комната A — QUESTION с опрашивающими', byId(list1, ROOM)?.state === 'QUESTION' && byId(list1, ROOM)?.pollers === true);
  check('комната B — QUESTION без опрашивающих', byId(list1, ROOM_B)?.state === 'QUESTION' && byId(list1, ROOM_B)?.pollers === false);

  // 3. Остановка B: событие ROOM_STOPPED у клиента, статус IDLE, комнаты нет в списке.
  const beforeB = await pollOnce(ROOM_B, 'TB');
  const stopRes = await fetch(`${BASE}/admin/stop-room?${auth}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gameId: ROOM_B }),
  });
  const stopBody = await stopRes.json();
  check('/admin/stop-room отвечает ok', stopRes.status === 200 && stopBody.ok === true, JSON.stringify(stopBody));
  const afterStopB = await pollOnce(ROOM_B, 'TB', beforeB.seq);
  const stoppedEvent = (afterStopB.events || []).find((e) => e.type === 'ROOM_STOPPED');
  check('клиент остановленной комнаты получил ROOM_STOPPED', Boolean(stoppedEvent));
  check('статус остановленной комнаты — IDLE', afterStopB.status?.state === 'IDLE', `state=${afterStopB.status?.state}`);
  const list2 = await rooms();
  check('остановленной комнаты нет в списке', !byId(list2, ROOM_B), JSON.stringify(list2.rooms.map((r) => r.gameId)));
  const missStop = await fetch(`${BASE}/admin/stop-room?${auth}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gameId: 'NOPE' }),
  });
  check('повторная остановка несуществующей комнаты → 404', missStop.status === 404, `http=${missStop.status}`);

  // 4. После остановки комнату можно запустить снова.
  await startRoom(ROOM_B);
  const list3 = await rooms();
  check('комната B снова стартует', byId(list3, ROOM_B)?.state === 'QUESTION');

  // 4b. Выбор пакета в админке: колода только из выбранного пакета.
  const sql = (q) => execFileSync('sqlite3', [TMP_DB, q], { encoding: 'utf8' }).trim();
  const topPkg = sql(
    "SELECT package_id FROM v_bank_playable GROUP BY 1 HAVING COUNT(*) >= 3 ORDER BY COUNT(*) DESC LIMIT 1"
  );
  const dashPkg = await (
    await fetch(`${BASE}/dashboard?${auth}&package=${encodeURIComponent(topPkg)}`)
  ).text();
  check(
    'дашборд: select пакетов и выбранный пакет',
    dashPkg.includes('id="packageSelect"') &&
      dashPkg.includes(`value="${topPkg}" selected`) &&
      dashPkg.includes('Все пакеты'),
    `pkg=${topPkg}`
  );
  const pkgStartRes = await fetch(
    `${BASE}/admin/start-game?${auth}&gameId=PKG1&package=${encodeURIComponent(topPkg)}`,
    { method: 'POST' }
  );
  const pkgStart = await pkgStartRes.json();
  check(
    'старт с выбранным пакетом возвращает пакет и число вопросов',
    pkgStartRes.status === 200 && pkgStart.packageId === topPkg && pkgStart.questions === 3,
    JSON.stringify(pkgStart)
  );
  const pkgQuestions = sql(
    "SELECT COUNT(DISTINCT package_id) || '|' || COUNT(*) || '|' || MIN(package_id) || '|' || MAX(package_id) FROM questions WHERE game_id='PKG1'"
  );
  check(
    'колода собрана только из выбранного пакета',
    pkgQuestions === `1|3|${topPkg}|${topPkg}`,
    pkgQuestions
  );
  const listPkg = await rooms();
  check(
    'комната помнит выбранный пакет',
    byId(listPkg, 'PKG1')?.packageId === topPkg,
    JSON.stringify(byId(listPkg, 'PKG1'))
  );
  const badPkg = await fetch(`${BASE}/admin/start-game?${auth}&gameId=PKGBAD&package=NOPE`, {
    method: 'POST',
  });
  check(
    'несуществующий пакет → 409 и комната не создана',
    badPkg.status === 409 && !byId(await rooms(), 'PKGBAD'),
    `http=${badPkg.status}`
  );

  // 5. Брошенная активная комната (без опросов) снимается через ROOM_ABANDON_MS.
  await startRoom(ROOM_C);
  const beforeC = await pollOnce(ROOM_C, 'TC');
  // Больше не опрашиваем C — ждём abandonMs (1200 мс) + несколько тиков GC.
  await sleep(2200);
  const list4 = await rooms();
  check('брошенная комната остановлена сборкой мусора', !byId(list4, ROOM_C), JSON.stringify(list4.rooms.map((r) => r.gameId)));
  const afterC = await pollOnce(ROOM_C, 'TC', beforeC.seq);
  const abandonEvent = (afterC.events || []).find((e) => e.type === 'ROOM_STOPPED');
  check('клиент брошенной комнаты получил ROOM_STOPPED', Boolean(abandonEvent));
  check('статус брошенной комнаты — IDLE', afterC.status?.state === 'IDLE');

  keepA = false;
  await keepAlive;

  // 6. QR-эндпоинт.
  const joinUrl = `${BASE}/?gameId=${ROOM}`;
  const qr = await fetch(`${BASE}/qr.png?data=${encodeURIComponent(joinUrl)}`);
  const qrBuf = Buffer.from(await qr.arrayBuffer());
  check('/qr.png отдаёт PNG', qr.status === 200 && qr.headers.get('content-type') === 'image/png' && qrBuf.subarray(0, 4).toString('hex') === '89504e47', `http=${qr.status}, ${qrBuf.length} байт`);
  const qrBad = await fetch(`${BASE}/qr.png?data=${encodeURIComponent('javascript:alert(1)')}`);
  check('/qr.png отклоняет не-http ссылку', qrBad.status === 400, `http=${qrBad.status}`);

  // 7. Дашборд: комнаты, поле комнаты, QR.
  const dashRes = await fetch(`${BASE}/dashboard?${auth}`);
  const dash = await dashRes.text();
  check(
    'дашборд содержит комнаты, поле комнаты и QR',
    dashRes.status === 200 &&
      dash.includes('Комнаты в памяти') &&
      dash.includes('id="roomInput"') &&
      dash.includes('/qr.png?data=') &&
      dash.includes('stopRoom(')
  );
  check('QR-ссылка дашборда содержит room A', dash.includes(`?gameId=${ROOM}`));
} catch (err) {
  failed += 1;
  console.error(`  ❌ ошибка прогона: ${err.message}`);
} finally {
  keepA = false;
  if (srv) {
    srv.kill('SIGTERM');
    await sleep(400);
    srv.kill('SIGKILL');
  }
  cleanupFiles();
}

if (failed > 0) {
  console.error(`\n❌ комнаты и QR: провалено ${failed}`);
  process.exit(1);
}
console.log('\n✅ комнаты и QR: проверки пройдены');
