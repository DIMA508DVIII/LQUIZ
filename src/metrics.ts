// ===================================================================
//  metrics.ts — счётчики процесса для /status и алертов
// ===================================================================
//
// Сервер один и живёт в одном процессе, поэтому метрики — обычные
// счётчики в памяти без Redis/Prometheus. Наружу они отдаются в
// GET /status полем `metrics`; игра дополнительно пишет структурные
// строки `[EVENT] NAME {json}` в stdout (см. logEvent в game.ts).
//
// byStatus ограничен кодами 100..599 (StatusCode), иначе
// кардинальность словаря не ограничена; byClass — 1xx..5xx + other.
// ===================================================================

export interface StatusMetrics {
  /** ISO-время старта процесса (метрик) */
  startedAt: string;
  /** Сколько секунд прошло с startedAt */
  uptimeSec: number;
  requests: {
    /** Все HTTP-ответы, включая статику, /poll и админку */
    total: number;
    /** Точные коды (только встретившиеся), ключи — строки '200', '429', ... */
    byStatus: Record<string, number>;
    /** Классы 1xx..5xx + other */
    byClass: Record<string, number>;
  };
  /** Ответы 429 (лимит админки и переполнение /poll) */
  rateLimited: number;
  /** Все 4xx (включая 429) */
  clientErrors: number;
  /** Все 5xx */
  errors: number;
  /** Счётчики игровых событий (для /status; подробности — строки [EVENT]) */
  game: {
    started: number;
    finished: number;
    questionsShown: number;
    answers: number;
    onTime: number;
    late: number;
    rejected: number;
    correct: number;
    wrong: number;
    roomStops: number;
  };
}

const BASE_CLASSES = ['1xx', '2xx', '3xx', '4xx', '5xx', 'other'] as const;

let startedAtMs = Date.now();
let requestsTotal = 0;
let byStatus: Record<string, number> = {};
let byClass: Record<string, number> = emptyClasses();
let rateLimited = 0;
let clientErrors = 0;
let errors = 0;

let gameStarted = 0;
let gameFinished = 0;
let questionsShown = 0;
let answers = 0;
let answersOnTime = 0;
let answersLate = 0;
let answersRejected = 0;
let answersCorrect = 0;
let answersWrong = 0;
let roomStops = 0;

function emptyClasses(): Record<string, number> {
  return Object.fromEntries(BASE_CLASSES.map((key) => [key, 0]));
}

/** Учесть HTTP-ответ. Вызывается из onResponse-хука Fastify. */
export function recordHttpRequest(statusCode: number): void {
  requestsTotal += 1;
  const code = Number.isFinite(statusCode) ? Math.trunc(statusCode) : 0;
  if (code >= 100 && code <= 599) {
    const key = String(code);
    byStatus[key] = (byStatus[key] ?? 0) + 1;
    const cls = `${Math.floor(code / 100)}xx`;
    byClass[cls] = (byClass[cls] ?? 0) + 1;
  } else {
    byClass.other = (byClass.other ?? 0) + 1;
  }
  if (code === 429) rateLimited += 1;
  if (code >= 400 && code < 500) clientErrors += 1;
  if (code >= 500) errors += 1;
}

export function recordGameStarted(): void {
  gameStarted += 1;
}

export function recordGameFinished(): void {
  gameFinished += 1;
}

export function recordQuestionShown(): void {
  questionsShown += 1;
}

/** Сохранённый ответ: onTime=true — вовремя, false — опоздавший. */
export function recordAnswer(onTime: boolean): void {
  answers += 1;
  if (onTime) answersOnTime += 1;
  else answersLate += 1;
}

/** Ответ отброшен (нет активного вопроса или опоздал поверх вовремя данного). */
export function recordAnswerRejected(): void {
  answers += 1;
  answersRejected += 1;
}

export function recordAnswerScored(correct: boolean): void {
  if (correct) answersCorrect += 1;
  else answersWrong += 1;
}

export function recordRoomStopped(): void {
  roomStops += 1;
}

/** Снимок для /status (копия словарей, чтобы потребитель их не мутировал). */
export function snapshotMetrics(now: number = Date.now()): StatusMetrics {
  return {
    startedAt: new Date(startedAtMs).toISOString(),
    uptimeSec: Math.max(0, Math.round((now - startedAtMs) / 1000)),
    requests: {
      total: requestsTotal,
      byStatus: { ...byStatus },
      byClass: { ...byClass },
    },
    rateLimited,
    clientErrors,
    errors,
    game: {
      started: gameStarted,
      finished: gameFinished,
      questionsShown,
      answers,
      onTime: answersOnTime,
      late: answersLate,
      rejected: answersRejected,
      correct: answersCorrect,
      wrong: answersWrong,
      roomStops,
    },
  };
}

/** Полный сброс — только для тестов (и для прогонов на одном процессе). */
export function resetMetrics(now: number = Date.now()): void {
  startedAtMs = now;
  requestsTotal = 0;
  byStatus = {};
  byClass = emptyClasses();
  rateLimited = 0;
  clientErrors = 0;
  errors = 0;
  gameStarted = 0;
  gameFinished = 0;
  questionsShown = 0;
  answers = 0;
  answersOnTime = 0;
  answersLate = 0;
  answersRejected = 0;
  answersCorrect = 0;
  answersWrong = 0;
  roomStops = 0;
}

function promEscape(value: string): string {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/**
 * Текст формата Prometheus (0.0.4) для внешнего скрейпа `/metrics`.
 * Чистая функция от снимка — проверяется в scripts/test_metrics.mjs.
 */
export function renderPrometheusMetrics(s: StatusMetrics = snapshotMetrics()): string {
  const lines: string[] = [];
  const metric = (name: string, type: 'counter' | 'gauge', help: string, samples: Array<[string, number]>) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
    for (const [labels, value] of samples) {
      lines.push(`${name}${labels} ${Number.isFinite(value) ? value : 0}`);
    }
  };
  const startSec = Date.parse(s.startedAt) / 1000;
  metric('lquiz_up', 'gauge', '1 if the LQUIZ server is responding', [['', 1]]);
  metric('lquiz_start_time_seconds', 'gauge', 'Unix timestamp when process metrics started', [
    ['', Number.isFinite(startSec) ? startSec : 0],
  ]);
  metric('lquiz_uptime_seconds', 'gauge', 'Seconds since process metrics started', [['', s.uptimeSec]]);
  metric('lquiz_requests_total', 'counter', 'Total HTTP responses', [['', s.requests.total]]);
  for (const [code, n] of Object.entries(s.requests.byStatus)) {
    metric('lquiz_requests_by_status', 'counter', 'HTTP responses by status code', [
      [`{code="${promEscape(code)}"}`, n],
    ]);
  }
  for (const [cls, n] of Object.entries(s.requests.byClass)) {
    metric('lquiz_requests_by_class', 'counter', 'HTTP responses by status class', [
      [`{class="${promEscape(cls)}"}`, n],
    ]);
  }
  metric('lquiz_rate_limited_total', 'counter', 'HTTP 429 responses (rate limiter)', [['', s.rateLimited]]);
  metric('lquiz_client_errors_total', 'counter', 'HTTP 4xx responses', [['', s.clientErrors]]);
  metric('lquiz_errors_total', 'counter', 'HTTP 5xx responses', [['', s.errors]]);
  metric('lquiz_game_started_total', 'counter', 'Games started', [['', s.game.started]]);
  metric('lquiz_game_finished_total', 'counter', 'Games finished', [['', s.game.finished]]);
  metric('lquiz_questions_shown_total', 'counter', 'Questions shown', [['', s.game.questionsShown]]);
  metric('lquiz_answers_total', 'counter', 'Answers received (including rejected)', [['', s.game.answers]]);
  metric('lquiz_answers_on_time_total', 'counter', 'On-time answers', [['', s.game.onTime]]);
  metric('lquiz_answers_late_total', 'counter', 'Late answers', [['', s.game.late]]);
  metric('lquiz_answers_rejected_total', 'counter', 'Rejected answers', [['', s.game.rejected]]);
  metric('lquiz_answers_correct_total', 'counter', 'Answers scored correct', [['', s.game.correct]]);
  metric('lquiz_answers_wrong_total', 'counter', 'Answers scored wrong', [['', s.game.wrong]]);
  metric('lquiz_room_stops_total', 'counter', 'Room stops', [['', s.game.roomStops]]);
  return lines.join('\n') + '\n';
}
