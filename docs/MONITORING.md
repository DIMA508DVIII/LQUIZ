# Мониторинг и эксплуатация LQUIZ

## Что уже есть в процессе

- `GET /status` — health-check и `metrics` (JSON): HTTP-запросы `total/byStatus/byClass`,
  `rateLimited` (429), `clientErrors` (4xx), `errors` (5xx), игровые счётчики `game.*`,
  `startedAt`/`uptimeSec`.
- `GET /metrics` — те же счётчики в текстовом формате Prometheus 0.0.4 (без авторизации,
  как `/status`): `lquiz_up`, `lquiz_uptime_seconds`, `lquiz_requests_total`,
  `lquiz_requests_by_status{code}`, `lquiz_requests_by_class{class}`, `lquiz_rate_limited_total`,
  `lquiz_errors_total`, `lquiz_game_started_total`, `lquiz_game_finished_total`,
  `lquiz_questions_shown_total`, `lquiz_answers_total`, `lquiz_answers_correct_total`, …
- stdout: HTTP-лог Fastify (JSON) и человекочитаемые `[GAME]`/`[ANSWER]`/`[SCORE]`-строки;
  игровые события — структурные строки `[EVENT] NAME {json}` (`GAME_STARTED`, `NEW_QUESTION`,
  `ANSWER`, `SHOW_CORRECT_ANSWER`, `SCORE`, `GAME_OVER`, `ROOM_STOPPED`, …).

Проверка вручную:

```bash
curl -fsS http://127.0.0.1:3000/status | jq .metrics
curl -fsS http://127.0.0.1:3000/metrics | grep -E '^lquiz_(up|requests_total|errors_total)'
```

## Prometheus (внешний сбор)

Сервер не поднимает Prometheus сам — он только отдаёт `/metrics` для скрейпа.
Пример `prometheus.yml`:

```yaml
scrape_configs:
  - job_name: lquiz
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['192.168.31.202:3000']   # адрес машины с LQUIZ
```

Пример правил алертов (`lquiz.rules.yml`):

```yaml
groups:
  - name: lquiz
    rules:
      - alert: LquizDown
        expr: up{job="lquiz"} == 0
        for: 1m
        labels: { severity: critical }
        annotations: { summary: 'LQUIZ {{ $labels.instance }} недоступен' }

      - alert: LquizServerErrors
        expr: increase(lquiz_errors_total[5m]) > 0
        for: 2m
        labels: { severity: warning }
        annotations: { summary: 'LQUIZ: HTTP 5xx за 5 минут' }

      - alert: LquizRateLimitBurst
        expr: increase(lquiz_rate_limited_total[5m]) > 30
        for: 2m
        labels: { severity: info }
        annotations: { summary: 'LQUIZ: много 429 (лимитер админки/поллинга)' }
```

Без Prometheus healthcheck можно повесить на `GET /status`: ожидаемый `200` и
`"status":"ok"`. Полезная проверка для алерта — `curl -fsS .../status` + `jq -e '.metrics and .status=="ok"'`.
При рестарте процесса счётчики начинаются с нуля (`lquiz_start_time_seconds` показывает
время старта).

## Ротация логов

Сервер пишет в stdout/stderr и не создаёт файл лога сам: ротацией занимается процесс,
который его запустил (systemd/journald, `nohup > файл`, контейнер). Варианты:

- **systemd/journald**: `journalctl -u lquiz --vacuum-time=14d` (или `SystemMaxUse=` в
  `journald.conf`).
- **Файл + logrotate**: если запускаете как `node dist/index.js >> /var/log/lquiz/server.log 2>&1`,
  используйте пример `scripts/lquiz.logrotate.example` (суточная ротация, 14 архивов,
  `copytruncate` — процесс не нужно перезапускать):

```bash
sudo cp scripts/lquiz.logrotate.example /etc/logrotate.d/lquiz
sudo logrotate -d /etc/logrotate.d/lquiz    # проверка конфига
sudo logrotate -f /etc/logrotate.d/lquiz    # принудительный прогон
```

- **Контейнер**: `--log-opt max-size=10m --log-opt max-file=5`.

## События игры для разбора

```bash
grep '^\[EVENT\] ' server.log | tail -50
grep '^\[EVENT\] \(GAME_OVER\|ROOM_STOPPED\|GAME_START_REJECTED\)' server.log
```

`config_json` в `game_sessions` хранит снимок настроек партии (без `ADMIN_TOKEN`), а
`/admin/sessions` и `/admin/session/:id` — историю и детали завершённых/остановленных партий.
