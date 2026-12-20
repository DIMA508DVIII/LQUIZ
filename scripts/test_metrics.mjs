// ===================================================================
//  test_metrics.mjs — счётчики /status.metrics и метрики игры
//  Запуск: npx tsx scripts/test_metrics.mjs            (юнит)
//          npx tsx scripts/test_metrics.mjs --http PORT (ещё и HTTP)
//  Шаг в scripts/check.sh: юнит — до сервера, --http — после смоука/лимита.
// ===================================================================

import assert from 'node:assert/strict';

const m = await import('../src/metrics.js');

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};

// --- юнит: старт с нулей ---
m.resetMetrics(1000);
let s = m.snapshotMetrics(61000);
ok(s.startedAt === new Date(1000).toISOString(), 'startedAt ISO');
ok(s.uptimeSec === 60, 'uptimeSec = 60');
ok(s.requests.total === 0, 'нет запросов на старте');
ok(s.requests.byClass['2xx'] === 0 && s.requests.byClass['5xx'] === 0, 'классы инициализированы нулями');
ok(s.rateLimited === 0 && s.clientErrors === 0 && s.errors === 0, 'счётчики ошибок на нуле');
ok(s.game.started === 0 && s.game.finished === 0 && s.game.questionsShown === 0, 'игровые счётчики на нуле');

// --- юнит: HTTP-ответы ---
for (const code of [200, 204, 301, 404, 429, 500]) m.recordHttpRequest(code);
m.recordHttpRequest(90); // вне диапазона 100..599 → other
s = m.snapshotMetrics(61000);
ok(s.requests.total === 7, 'total = 7');
ok(s.requests.byStatus['200'] === 1 && s.requests.byStatus['429'] === 1 && s.requests.byStatus['500'] === 1, 'byStatus по кодам');
ok(s.requests.byClass['2xx'] === 2 && s.requests.byClass['3xx'] === 1, 'byClass 2xx/3xx');
ok(s.requests.byClass['4xx'] === 2 && s.requests.byClass['5xx'] === 1 && s.requests.byClass.other === 1, 'byClass 4xx/5xx/other');
ok(s.rateLimited === 1, '429 → rateLimited');
ok(s.clientErrors === 2, '404 + 429 → clientErrors');
ok(s.errors === 1, '500 → errors');

// --- юнит: игровые события ---
m.recordGameStarted();
m.recordQuestionShown();
m.recordQuestionShown();
m.recordAnswer(true); // вовремя
m.recordAnswer(false); // опоздал
m.recordAnswerRejected(); // отброшен
m.recordAnswerScored(true);
m.recordAnswerScored(false);
m.recordGameFinished();
m.recordRoomStopped();
s = m.snapshotMetrics(61000);
ok(s.game.started === 1 && s.game.finished === 1, 'started/finished');
ok(s.game.questionsShown === 2, 'questionsShown = 2');
ok(s.game.answers === 3 && s.game.onTime === 1 && s.game.late === 1 && s.game.rejected === 1, 'answers/onTime/late/rejected');
ok(s.game.correct === 1 && s.game.wrong === 1, 'correct/wrong');
ok(s.game.roomStops === 1, 'roomStops');

// --- снимок — копия, а не ссылка на внутренние словари ---
s.requests.byStatus['200'] = 999;
const again = m.snapshotMetrics(61000);
ok(again.requests.byStatus['200'] === 1, 'снимок не мутирует счётчик');

// --- Prometheus /metrics рендер ---
const prom = m.renderPrometheusMetrics(again);
ok(prom.includes('# TYPE lquiz_requests_total counter'), 'Prometheus TYPE');
ok(prom.includes('lquiz_up 1'), 'lquiz_up = 1');
ok(prom.includes('lquiz_requests_total 7'), 'lquiz_requests_total = 7');
ok(prom.includes('lquiz_requests_by_status{code="429"} 1'), 'by_status 429');
ok(prom.includes('lquiz_rate_limited_total 1'), 'rate_limited_total = 1');
ok(prom.includes('lquiz_errors_total 1'), 'errors_total = 1');
ok(prom.includes('lquiz_answers_total 3'), 'answers_total = 3');
ok(prom.includes('lquiz_answers_correct_total 1'), 'answers_correct_total = 1');
ok(prom.trim().endsWith('lquiz_room_stops_total 1'), 'последняя метрика room_stops');

// --- сброс ---
m.resetMetrics(5000);
s = m.snapshotMetrics(10000);
ok(s.requests.total === 0 && s.game.started === 0 && s.uptimeSec === 5, 'resetMetrics обнуляет всё');

// --- интеграция с живым сервером (--http PORT) ---
const args = process.argv.slice(2);
const httpIdx = args.indexOf('--http');
if (httpIdx !== -1) {
  const port = args[httpIdx + 1];
  assert.ok(port, 'нужен порт: --http PORT');
  const base = `http://127.0.0.1:${port}`;

  const first = await (await fetch(`${base}/status`)).json();
  ok(first.status === 'ok', '/status отвечает ok');
  ok(first.metrics && typeof first.metrics === 'object', '/status содержит metrics');
  const a = first.metrics;
  ok(a.requests.total > 0, 'requests.total > 0');
  ok(a.requests.byStatus !== undefined, 'byStatus присутствует');
  ok(typeof a.rateLimited === 'number' && a.rateLimited > 0, 'rateLimited > 0 (после лимита)');
  ok(a.requests.byStatus['429'] > 0, '429 посчитан в byStatus');
  ok(typeof a.errors === 'number' && typeof a.clientErrors === 'number', 'errors/clientErrors — числа');
  ok(a.game.started >= 1, 'game.started >= 1 (смоук)');
  ok(a.game.finished >= 1, 'game.finished >= 1 (смоук)');
  ok(a.game.questionsShown >= 3, 'game.questionsShown >= 3 (смоук)');
  ok(a.game.answers > 0, 'game.answers > 0 (смоук)');

  // 404 должен увеличить total и byStatus['404'].
  const before = a.requests.total;
  const r404 = await fetch(`${base}/__no_such_route__`);
  ok(r404.status === 404, 'несуществующий маршрут → 404');
  const second = await (await fetch(`${base}/status`)).json();
  const b = second.metrics;
  ok(b.requests.total >= before + 2, 'следующий /status видит /status + 404');
  ok(b.requests.byStatus['404'] >= 1, '404 посчитан в byStatus');
  ok(b.requests.byClass['4xx'] >= 1, '4xx посчитан в byClass');

  const promRes = await fetch(`${base}/metrics`);
  ok(promRes.status === 200, '/metrics → 200');
  ok((promRes.headers.get('content-type') || '').includes('text/plain'), '/metrics content-type text/plain');
  const promBody = await promRes.text();
  ok(promBody.includes('lquiz_up 1'), '/metrics: lquiz_up 1');
  ok(promBody.includes('lquiz_requests_total '), '/metrics: requests_total');
  ok(promBody.includes('lquiz_rate_limited_total '), '/metrics: rate_limited_total');
  ok(promBody.includes('lquiz_game_started_total '), '/metrics: game_started_total');
  ok(/lquiz_requests_by_status\{code="429"\} [1-9]/.test(promBody), '/metrics: 429 в by_status');
}

console.log(`✅ метрики: ${checks} проверок${httpIdx !== -1 ? ' (включая HTTP /status)' : ''}`);
