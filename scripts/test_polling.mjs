// ===================================================================
//  test_polling.mjs — юнит-тесты журнала событий длинного опроса
// ===================================================================
//  Запуск: npx tsx scripts/test_polling.mjs   (шаг в scripts/check.sh)
//
//  Почему отдельный файл: длинный опрос — единственное место, где ошибка
//  молча теряет событие (команда не увидит вопрос) или, наоборот, отдаёт
//  его дважды. Смоук проверяет счастливый путь через сеть, здесь — краевые
//  случаи буфера: отставание, перезапуск сервера, таймаут, обрыв, лимит
//  висящих запросов и сборка мусора.
//
//  Никакого HTTP и Fastify: только PollBroker с подменяемыми часами.
// ===================================================================

import assert from 'node:assert/strict';
import { PollBroker, PollBusyError } from '../src/poll_broker.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push(`  ✅ ${name}`);
  } catch (err) {
    failed += 1;
    results.push(`  ❌ ${name}\n     ${err instanceof Error ? err.message : String(err)}`);
  }
}

// -------------------------------------------------------------------
//  Базовый поток событий
// -------------------------------------------------------------------

await check('append выдаёт монотонный seq и сохраняет type', () => {
  const broker = new PollBroker();
  assert.equal(broker.append('G', { type: 'A' }), 1);
  assert.equal(broker.append('G', { type: 'B', payload: 42 }), 2);
  assert.equal(broker.append('G', { type: 'C' }), 3);

  const snapshot = broker.snapshot('G');
  assert.equal(snapshot.seq, 3);
  assert.deepEqual(
    snapshot.events.map((e) => e.type),
    ['A', 'B', 'C']
  );
  assert.equal(snapshot.events[1].payload, 42);
});

await check('событие без type не ломает контракт (получает UNKNOWN)', () => {
  const broker = new PollBroker();
  broker.append('G', { something: 1 });
  assert.equal(broker.snapshot('G').events[0].type, 'UNKNOWN');
});

await check('since = null отдаёт только seq, без ожидания и без событий', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const startedAt = Date.now();
  const result = await broker.poll('G', { since: null, timeoutMs: 5000 });
  assert.equal(result.seq, 1);
  assert.deepEqual(result.events, []);
  assert.equal(result.reset, false);
  assert.ok(Date.now() - startedAt < 200, 'первый заход не должен ждать таймаут');
});

await check('курсор 0 отдаёт всю историю буфера сразу', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });
  broker.append('G', { type: 'B' });

  const result = await broker.poll('G', { since: 0, timeoutMs: 5000 });
  assert.deepEqual(
    result.events.map((e) => e.type),
    ['A', 'B']
  );
  assert.equal(result.seq, 2);
});

await check('курсор на последнем событии отдаёт только новое', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });
  broker.append('G', { type: 'B' });
  broker.append('G', { type: 'C' });

  const result = await broker.poll('G', { since: 2, timeoutMs: 5000 });
  assert.deepEqual(
    result.events.map((e) => e.type),
    ['C']
  );
});

// -------------------------------------------------------------------
//  Ожидание
// -------------------------------------------------------------------

await check('висящий опрос просыпается на новом событии', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const startedAt = Date.now();
  const pending = broker.poll('G', { since: 1, timeoutMs: 5000 });
  await sleep(30);
  broker.append('G', { type: 'B' });

  const result = await pending;
  assert.deepEqual(
    result.events.map((e) => e.type),
    ['B']
  );
  assert.ok(Date.now() - startedAt < 1000, 'должно проснуться сразу, а не по таймауту');
});

await check('по таймауту возвращает пустоту, а не ошибку', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const startedAt = Date.now();
  const result = await broker.poll('G', { since: 1, timeoutMs: 80 });
  const spent = Date.now() - startedAt;

  assert.deepEqual(result.events, []);
  assert.equal(result.aborted, false);
  assert.ok(spent >= 60, `ждать должен около таймаута, а ждал ${spent} мс`);
});

await check('два висящих клиента получают каждое событие ровно один раз', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });
  broker.append('G', { type: 'B' });

  const first = broker.poll('G', { since: 2, timeoutMs: 2000 });
  const second = broker.poll('G', { since: 2, timeoutMs: 2000 });
  await sleep(20);
  broker.append('G', { type: 'C' });
  broker.append('G', { type: 'D' });

  assert.deepEqual(
    (await first).events.map((e) => e.type),
    ['C', 'D']
  );
  assert.deepEqual(
    (await second).events.map((e) => e.type),
    ['C', 'D']
  );

  // Повторный опрос с новым курсором ничего не дублирует.
  const repeat = await broker.poll('G', { since: 4, timeoutMs: 50 });
  assert.deepEqual(repeat.events, []);
});

await check('обрыв (AbortSignal) снимает ожидание как aborted', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const controller = new AbortController();
  const pending = broker.poll('G', { since: 1, timeoutMs: 5000, signal: controller.signal });
  await sleep(20);
  controller.abort();

  const result = await pending;
  assert.equal(result.aborted, true);
  assert.deepEqual(result.events, []);
  assert.equal(broker.stats().waiters, 0, 'ожидающий должен быть снят с учёта');
});

await check('лимит висящих запросов даёт PollBusyError', async () => {
  const broker = new PollBroker({ maxWaitersPerRoom: 1 });
  broker.append('G', { type: 'A' });

  const first = broker.poll('G', { since: 1, timeoutMs: 300 });
  await sleep(20);

  await assert.rejects(
    () => broker.poll('G', { since: 1, timeoutMs: 300 }),
    (err) => err instanceof PollBusyError
  );

  await first;
});

// -------------------------------------------------------------------
//  Отставание и перезапуск
// -------------------------------------------------------------------

await check('отставший клиент получает reset вместо дырки в потоке', async () => {
  const broker = new PollBroker({ maxEvents: 3 });
  for (let i = 1; i <= 5; i += 1) broker.append('G', { type: `E${i}` });

  const result = await broker.poll('G', { since: 1, timeoutMs: 1000 });
  assert.equal(result.reset, true);
  assert.deepEqual(result.events, [], 'при reset дельту не отдаём — клиент возьмёт статус');
  assert.equal(result.seq, 5);
  assert.equal(result.firstSeq, 3, 'в буфере остались только последние три события');
});

await check('курсор из прошлой жизни сервера (since > seq) даёт reset', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const result = await broker.poll('G', { since: 42, timeoutMs: 1000 });
  assert.equal(result.reset, true);
  assert.equal(result.seq, 1);
});

await check('reset не срабатывает на штатном курсоре', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });
  const result = await broker.poll('G', { since: 1, timeoutMs: 50 });
  assert.equal(result.reset, false);
});

// -------------------------------------------------------------------
//  Живость комнаты и сборка мусора
// -------------------------------------------------------------------

await check('hasPollers: висящий запрос держит комнату, таймаут — нет', async () => {
  let now = 1_000_000;
  const broker = new PollBroker({ now: () => now, graceMs: 0 });
  broker.append('G', { type: 'A' });

  assert.equal(broker.hasPollers('G'), false, 'до первого опроса комнаты нет в учёте');
  assert.equal(broker.hasPollers('НЕТ_ТАКОЙ'), false);

  const pending = broker.poll('G', { since: 1, timeoutMs: 200 });
  await sleep(20);
  assert.equal(broker.hasPollers('G'), true);

  await pending;
  now += 1000;
  assert.equal(broker.hasPollers('G'), false, 'после таймаута клиент считается ушедшим');
});

await check('grace-период держит комнату после последнего опроса', async () => {
  let now = 1_000_000;
  const broker = new PollBroker({ now: () => now, graceMs: 30_000 });
  await broker.poll('G', { since: null, timeoutMs: 0 });

  now += 29_000;
  assert.equal(broker.hasPollers('G'), true);

  now += 2_000;
  assert.equal(broker.hasPollers('G'), false);
});

await check('prune выбрасывает комнату без клиентов и не трогает живую', async () => {
  let now = 1_000_000;
  const broker = new PollBroker({ now: () => now, graceMs: 0 });

  await broker.poll('МЁРТВАЯ', { since: null, timeoutMs: 0 });
  broker.append('ЖИВАЯ', { type: 'A' });
  const pending = broker.poll('ЖИВАЯ', { since: 1, timeoutMs: 5000 });

  now += 60_000;
  assert.equal(broker.prune(10_000), 1, 'должна уйти ровно одна комната');
  assert.equal(broker.stats().rooms, 1);

  await pending;
  broker.closeAll();
});

await check('closeAll будит висящие запросы (остановка сервера)', async () => {
  const broker = new PollBroker();
  broker.append('G', { type: 'A' });

  const startedAt = Date.now();
  const pending = broker.poll('G', { since: 1, timeoutMs: 5000 });
  await sleep(20);
  assert.equal(broker.closeAll(), 1);

  const result = await pending;
  assert.equal(result.aborted, false);
  assert.ok(Date.now() - startedAt < 1000, 'closeAll должен разбудить сразу');
  assert.equal(broker.stats().waiters, 0);
});

// -------------------------------------------------------------------
//  Итог
// -------------------------------------------------------------------

console.log(results.join('\n'));
const total = results.length;
if (failed === 0) {
  console.log(`\n✅ длинный опрос: ${total} проверок пройдено`);
  process.exit(0);
}
console.log(`\n❌ длинный опрос: провалено ${failed} из ${total}`);
process.exit(1);
