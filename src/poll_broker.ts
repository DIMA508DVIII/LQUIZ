// ===================================================================
//  poll_broker.ts — журнал событий комнаты для длинного опроса
// ===================================================================
//
//  Заменяет WebSocket-рассылку: вместо отправки кадра в сокеты события
//  складываются в буфер комнаты с монотонным номером (seq), а висящие
//  запросы GET /poll просыпаются, когда появляется что-то после их since.
//
//  Модуль намеренно ничего не знает про Fastify и HTTP — его тестируют
//  напрямую (scripts/test_polling.mjs), поэтому здесь нет ни config, ни
//  сети: только буфер, ожидающие и таймауты.
// ===================================================================

export interface PollEvent {
  seq: number;
  type: string;
  [key: string]: unknown;
}

export interface PollResult {
  /** Последний номер события на сервере — его клиент присылает назад как since */
  seq: number;
  /** Номер самого старого события в буфере (seq + 1, если буфер пуст) */
  firstSeq: number;
  /** События строго после since; при reset — пустой массив */
  events: PollEvent[];
  /** Клиент отстал или сервер перезапустился — нужен полный статус, а не дельта */
  reset: boolean;
  /** Запрос оборван клиентом или остановкой сервера */
  aborted: boolean;
}

/** Комната переполнена висящими запросами — маршрут отвечает 429. */
export class PollBusyError extends Error {
  constructor(readonly gameId: string, readonly limit: number) {
    super(`room ${gameId}: more than ${limit} pending pollers`);
    this.name = 'PollBusyError';
  }
}

interface Waiter {
  since: number;
  resolve: () => void;
}

interface GameLog {
  /** последний выданный номер события; 0 — событий ещё не было */
  seq: number;
  events: PollEvent[];
  waiters: Set<Waiter>;
  lastPollAt: number;
}

export interface PollBrokerOptions {
  /** Сколько последних событий держим на комнату (старые выкидываются) */
  maxEvents?: number;
  /** Сколько одновременно висящих запросов терпим на комнату */
  maxWaitersPerRoom?: number;
  /** Столько мс комната считается «живой» после последнего опроса */
  graceMs?: number;
  /** Часы — подменяются в тестах */
  now?: () => number;
}

const DEFAULT_MAX_EVENTS = 500;
const DEFAULT_MAX_WAITERS = 200;
const DEFAULT_GRACE_MS = 30_000;

export class PollBroker {
  private readonly logs = new Map<string, GameLog>();
  private readonly maxEvents: number;
  private readonly maxWaitersPerRoom: number;
  private readonly graceMs: number;
  private readonly now: () => number;

  constructor(options: PollBrokerOptions = {}) {
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxWaitersPerRoom = options.maxWaitersPerRoom ?? DEFAULT_MAX_WAITERS;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.now = options.now ?? Date.now;
  }

  // ---------------------------------------------------------------
  //  Запись
  // ---------------------------------------------------------------

  /**
   * Добавить событие в журнал комнаты и разбудить ожидающих.
   * Возвращает выданный seq — по нему клиент продолжит чтение.
   */
  append(gameId: string, message: Record<string, unknown>): number {
    const log = this.getLog(gameId);
    log.seq += 1;
    // type обязателен в контракте событий: без него клиент не разберёт кадр.
    const type = typeof message.type === 'string' ? message.type : 'UNKNOWN';
    log.events.push({ ...message, type, seq: log.seq });

    // Кольцевой буфер: старые события уходят, отставший клиент получит reset.
    while (log.events.length > this.maxEvents) log.events.shift();

    for (const waiter of log.waiters) {
      if (waiter.since < log.seq) waiter.resolve();
    }
    return log.seq;
  }

  // ---------------------------------------------------------------
  //  Чтение
  // ---------------------------------------------------------------

  /**
   * Длинный опрос: отдать всё после `since`, а если такого нет — ждать
   * до `timeoutMs`, пока событие не появится. `since === null` — «дай
   * только текущий seq и статус», отвечаем сразу (первый заход клиента).
   */
  async poll(
    gameId: string,
    options: { since: number | null; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<PollResult> {
    const timeoutMs = Math.max(0, options.timeoutMs ?? 20_000);
    const log = this.getLog(gameId);
    log.lastPollAt = this.now();

    if (options.since === null) return { ...this.readAfter(log, null), aborted: false };

    const immediate = this.readAfter(log, options.since);
    if (immediate.events.length > 0 || immediate.reset) return immediate;

    if (log.waiters.size >= this.maxWaitersPerRoom) {
      throw new PollBusyError(gameId, this.maxWaitersPerRoom);
    }

    const outcome = await this.waitForEvent(log, options.since, timeoutMs, options.signal);
    return { ...this.readAfter(log, options.since), aborted: outcome === 'aborted' };
  }

  /**
   * Снимок состояния журнала без ожидания — для первого запроса и для
   * тестов. reset здесь всегда false: это точка отсчёта, а не дельта.
   */
  snapshot(gameId: string): PollResult {
    const log = this.getLog(gameId);
    // В отличие от poll(since = null) отдаём весь буфер: это точка отсчёта
    // для тестов и диагностики, а не запрос клиента.
    return {
      seq: log.seq,
      firstSeq: log.events.length > 0 ? log.events[0].seq : log.seq + 1,
      events: [...log.events],
      reset: false,
      aborted: false,
    };
  }

  /** Есть ли в комнате живой клиент: висящий запрос или недавний опрос. */
  hasPollers(gameId: string): boolean {
    const log = this.logs.get(gameId);
    if (!log) return false;
    if (log.waiters.size > 0) return true;
    return this.now() - log.lastPollAt < this.graceMs;
  }

  stats(): { rooms: number; waiters: number; events: number } {
    let waiters = 0;
    let events = 0;
    for (const log of this.logs.values()) {
      waiters += log.waiters.size;
      events += log.events.length;
    }
    return { rooms: this.logs.size, waiters, events };
  }

  // ---------------------------------------------------------------
  //  Сборка мусора
  // ---------------------------------------------------------------

  /** Выбросить комнаты, где нет висящих запросов и давно не опрашивали. */
  prune(idleMs: number): number {
    const now = this.now();
    let dropped = 0;
    for (const [gameId, log] of this.logs) {
      if (log.waiters.size > 0) continue;
      if (now - log.lastPollAt < idleMs) continue;
      this.logs.delete(gameId);
      dropped += 1;
    }
    return dropped;
  }

  /**
   * Разбудить все висящие запросы (остановка сервера). Без этого
   * fastify.close() ждёт их до таймаута и контейнер получает SIGKILL.
   */
  closeAll(): number {
    let closed = 0;
    for (const log of this.logs.values()) {
      for (const waiter of log.waiters) {
        waiter.resolve();
        closed += 1;
      }
      log.waiters.clear();
    }
    return closed;
  }

  /** Полная очистка — только для тестов. */
  reset(): void {
    this.closeAll();
    this.logs.clear();
  }

  // ---------------------------------------------------------------
  //  Внутреннее
  // ---------------------------------------------------------------

  private getLog(gameId: string): GameLog {
    let log = this.logs.get(gameId);
    if (!log) {
      log = { seq: 0, events: [], waiters: new Set(), lastPollAt: this.now() };
      this.logs.set(gameId, log);
    }
    return log;
  }

  private readAfter(log: GameLog, since: number | null): PollResult {
    const firstSeq = log.events.length > 0 ? log.events[0].seq : log.seq + 1;

    // reset нужен в двух случаях:
    //  • клиент отстал и часть его событий уже выброшена буфером;
    //  • номер от клиента больше нашего — сервер перезапускался, счётчики разные.
    const behind = since !== null && since > 0 && since + 1 < firstSeq;
    const ahead = since !== null && since > log.seq;
    const reset = behind || ahead;

    return {
      seq: log.seq,
      firstSeq,
      events: reset || since === null ? [] : log.events.filter((event) => event.seq > since),
      reset,
      aborted: false,
    };
  }

  private waitForEvent(
    log: GameLog,
    since: number,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<'event' | 'timeout' | 'aborted'> {
    if (signal?.aborted) return Promise.resolve('aborted');

    return new Promise((resolve) => {
      let settled = false;
      const waiter: Waiter = { since, resolve: () => finish('event') };

      const finish = (outcome: 'event' | 'timeout' | 'aborted') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        log.waiters.delete(waiter);
        resolve(outcome);
      };

      const onAbort = () => finish('aborted');
      // Таймер намеренно не unref: иначе в тестах процесс завершится
      // раньше, чем сработает ожидаемое «пусто по таймауту».
      const timer = setTimeout(() => finish('timeout'), timeoutMs);

      log.waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** Число из окружения с безопасным дефолтом: пустая строка и мусор не должны
 *  обнулять лимиты (иначе комната сразу отвечает 429 всем). */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Общий на процесс журнал событий. Лимиты — из окружения:
 *   POLL_MAX_WAITERS  сколько одновременно висящих /poll терпит комната (200)
 *   POLL_MAX_EVENTS   глубина буфера событий на комнату (500)
 *   POLL_GRACE_MS     сколько комната живёт после последнего опроса (30 с)
 */
export const pollBroker = new PollBroker({
  maxEvents: envInt('POLL_MAX_EVENTS', DEFAULT_MAX_EVENTS),
  maxWaitersPerRoom: envInt('POLL_MAX_WAITERS', DEFAULT_MAX_WAITERS),
  graceMs: envInt('POLL_GRACE_MS', DEFAULT_GRACE_MS),
});
