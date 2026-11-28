// ===================================================================
//  scripts/lib/poll_client.mjs — клиент команды на длинном опросе
// ===================================================================
//
//  Общая заготовка для служебных скриптов (smoke, bot, stress, probe):
//  держит висящий GET /poll с курсором since и отправляет действия
//  обычными POST. Интерфейс намеренно похож на прежний WebSocket-клиент:
//    client.send({ type: 'READY' })            → POST /ready
//    client.send({ type: 'SUBMIT_ANSWER', … }) → POST /answer
//    client.send({ type: 'START_GAME', token })→ POST /start
//  События приходят в onEvent в том же виде, что раньше приходили в сокет;
//  на входе и после reset дополнительно синтезируется GAME_STATE из статуса.
// ===================================================================

const ROUTES = {
  READY: '/ready',
  SUBMIT_ANSWER: '/answer',
  START_GAME: '/start',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class PollClient {
  constructor({
    baseUrl = 'http://127.0.0.1:3000',
    gameId,
    team,
    pollTimeoutMs = 20_000,
    onEvent = () => {},
    onError = (err) => console.log(`[${team}] опрос: ${err.message}`),
    log = () => {},
  }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.gameId = gameId;
    this.team = team;
    this.pollTimeoutMs = pollTimeoutMs;
    this.onEvent = onEvent;
    this.onError = onError;
    this.log = log;
    this.cursor = null;
    this.stopped = false;
    this.running = Promise.resolve();
  }

  /** Открыт ли «канал» — замена ws.readyState === WebSocket.OPEN. */
  get open() {
    return !this.stopped;
  }

  start() {
    this.running = this.loop();
    return this;
  }

  async close() {
    this.stopped = true;
    this.controller?.abort();
    await this.running.catch(() => {});
  }

  /** Кадр в стиле прежнего WS: маппится на POST-маршрут игры. */
  async send(message) {
    const route = ROUTES[message?.type];
    if (!route) {
      this.log(`неизвестный кадр: ${message?.type}`);
      return { ok: false, status: 0, data: {} };
    }

    const body = { gameId: this.gameId, team: this.team };
    if (message.type === 'SUBMIT_ANSWER') {
      body.answer = message.answer;
      body.questionId = message.questionId;
    }
    if (message.type === 'START_GAME') body.token = message.token ?? '';

    return this.post(route, body);
  }

  async post(path, body = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ gameId: this.gameId, team: this.team, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) this.log(`${path} → ${res.status} ${data.error ?? ''}`);
    return { ok: res.ok, status: res.status, data };
  }

  async loop() {
    while (!this.stopped) {
      this.controller = new AbortController();
      try {
        const qs = new URLSearchParams({
          gameId: this.gameId,
          team: this.team,
          timeout: String(this.pollTimeoutMs),
        });
        if (this.cursor !== null) qs.set('since', String(this.cursor));

        const res = await fetch(`${this.baseUrl}/poll?${qs}`, {
          cache: 'no-store',
          signal: this.controller.signal,
        });

        if (res.status === 204) continue;                       // разбудили при остановке сервера
        if (res.status === 429) { await sleep(500); continue; }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        const firstResponse = this.cursor === null;
        this.cursor = data.seq;

        // Совместимость с прежним клиентом: при подключении и после сброса
        // курсора приходил кадр GAME_STATE — синтезируем его из статуса.
        if (firstResponse || data.reset) {
          if (data.status) {
            await this.onEvent({ ...data.status, type: 'GAME_STATE' });
          }
        }
        for (const event of data.events ?? []) await this.onEvent(event);
      } catch (err) {
        if (this.stopped) return;
        this.onError(err);
        await sleep(1000);
      }
    }
  }
}

export { sleep };
