# LQUIZ — REST API Reference

## Base URL

```
http://localhost:3000
```

## Authentication

Admin endpoints require authentication via one of these methods:

| Method | Format | Example |
|--------|--------|---------|
| Query param | `?admin_token=TOKEN` | `?admin_token=ABCD1234` |
| Query param (алиас) | `?token=TOKEN` | `?token=ABCD1234` |
| Bearer header | `Authorization: Bearer TOKEN` | `Authorization: Bearer ABCD1234` |

Token is passed as CLI arg `[8]` or `ADMIN_TOKEN` env var. Case-insensitive matching.
Сравнение — постоянное по времени (`crypto.timingSafeEqual`).

### Rate limiting

Лимит стоит **перед** проверкой токена, поэтому перебор токена упирается в 429,
а не в 401-логи.

| Группа | Endpoints | Лимит |
|---|---|---|
| Панели | `GET /dashboard`, `/admin/answers`, `/admin/questions-arch`, `/admin/questions-bank`, `/admin/sessions`, `/admin/session/:id` | 60 запросов/мин на IP |
| Мутации | `POST /admin/start-game`, `/admin/toggle-correct`, `/admin/set-answer`, `/admin/accept-hint`, `/admin/import-docx` | 10 запросов/мин на IP |

При исчерпании:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 37
X-RateLimit-Remaining: 0

{"error":"Слишком много запросов, попробуйте позже","retryAfterSec":37}
```

`/status` и раздача статики не ограничены. Панели перезапрашивают себя раз в
5 секунд (12 запросов/мин на вкладку), поэтому 60 оставляет запас на пять
вкладок с одного адреса.

---

## Endpoints

### Team client

```
GET /
GET /client.html?gameId=GM1&team=Команда-1
```

No auth. Отдаёт одностраничный клиент команды; он сам открывает `/quiz`.

---

### Health Check

```
GET /status
```

No auth required. Returns:

```json
{
  "status": "ok",
  "timestamp": 1712345678901,
  "gameId": "GM1",
  "state": "IDLE",
  "questions": 36,
  "archived": 78,
  "rooms": 0,
  "metrics": {
    "startedAt": "2026-12-19T20:00:00.000Z",
    "uptimeSec": 123,
    "requests": {
      "total": 42,
      "byStatus": { "200": 40, "401": 1, "429": 1 },
      "byClass": { "1xx": 0, "2xx": 40, "3xx": 0, "4xx": 2, "5xx": 0, "other": 0 }
    },
    "rateLimited": 1,
    "clientErrors": 2,
    "errors": 0,
    "game": {
      "started": 1,
      "finished": 1,
      "questionsShown": 3,
      "answers": 4,
      "onTime": 4,
      "late": 0,
      "rejected": 0,
      "correct": 2,
      "wrong": 2,
      "roomStops": 0
    }
  }
}
```

`rooms` — число комнат в памяти (лобби/активные игры); в состоянии покоя 0.

`metrics` — счётчики процесса в памяти с момента старта (без внешнего сборщика):
`requests.total` — все HTTP-ответы (клиент, `/poll`, статика, админка; сам `/status` учитывается уже после ответа);
`byStatus` — точные коды 100..599, `byClass` — классы `1xx..5xx` + `other`;
`rateLimited` — ответы 429 (лимит админки и переполнение `/poll`), `clientErrors` — все 4xx, `errors` — все 5xx;
`game` — события игры: старты/финиши, показанные вопросы, ответы (`onTime`/`late`/`rejected`), зачтённые/незачтённые (`correct`/`wrong`), остановки комнат.

Игровые события дополнительно пишутся в stdout отдельными строками `[EVENT] NAME {json}`:
`GAME_STARTED`, `GAME_START_REJECTED`, `GAME_START_FAILED`, `NEW_QUESTION`, `ANSWER`, `ANSWER_REJECTED`, `SHOW_CORRECT_ANSWER`, `SCORE`, `GAME_PAUSED`, `GAME_RESUMED`, `GAME_OVER`, `GAME_STOPPED`, `ROOM_STOPPED`.
Пример: `[EVENT] NEW_QUESTION {"gameId":"GM1","questionId":2,"index":1,"total":36}`.

### Prometheus `GET /metrics`

```http
GET /metrics
```

Без авторизации (как `/status`), отдаёт те же счётчики в текстовом формате Prometheus 0.0.4:
`lquiz_up`, `lquiz_start_time_seconds`, `lquiz_uptime_seconds`, `lquiz_requests_total`,
`lquiz_requests_by_status{code="…"}`, `lquiz_requests_by_class{class="…"}`,
`lquiz_rate_limited_total`, `lquiz_client_errors_total`, `lquiz_errors_total`,
`lquiz_game_started_total`, `lquiz_game_finished_total`, `lquiz_questions_shown_total`,
`lquiz_answers_total`, `lquiz_answers_on_time_total`, `lquiz_answers_late_total`,
`lquiz_answers_rejected_total`, `lquiz_answers_correct_total`, `lquiz_answers_wrong_total`,
`lquiz_room_stops_total`. Пример scrape-конфига, правил алертов и ротации логов —
[`MONITORING.md`](MONITORING.md).

---

### Dashboard

```
GET /dashboard?admin_token=YOUR_TOKEN
```

Auth: **Required**

Returns HTML dashboard page showing:

- Current question text
- Live answer submissions with checkboxes (toggle-correct)
- Live leaderboard table
- Ready team list
- Room picker + rooms table (state, question, pollers, ready teams) with stop buttons
- Join link + QR code for players (`/qr.png?data=<url-encoded link>`)

---

### Start Game

```
POST /admin/start-game?admin_token=YOUR_TOKEN&gameId=ROOM&package=PACKAGE_ID
```

Auth: **Required**

Triggers game start in the room from `gameId` (query or body; defaults to `GAME_ID`). `package`/`packageId` (query или body) — необязательный выбор пакета банка: колода собирается только из вопросов этого пакета (`question_bank.package_id`). Без него — все играбельные вопросы банка. В режиме `QUESTIONS_FILE` выбор пакета не применяется (вернётся 400). Несуществующий/пустой пакет → `409 {error}` без запуска игры. Вызов `POST /start` также принимает `package`/`packageId` в теле.

Calls `gameManager.startGame(gameId, {packageId})`, which begins the round cycle and broadcasts the first `NEW_QUESTION`. Returns:

```json
{
  "message": "Game started",
  "gameId": "GM1",
  "packageId": "BINGO_TG",
  "questions": 36
}
```

`packageId` — `null`, если выбран «Все пакеты».

---

### List Rooms

```
GET /admin/rooms?admin_token=YOUR_TOKEN
```

Auth: **Required**

Returns rooms currently kept in memory (active games, lobbies with ready teams). Сортировка: активные сверху, затем по последней активности.

```json
{
  "defaultGameId": "GM1",
  "rooms": [
    {
      "gameId": "GM1",
      "state": "QUESTION",
      "questionIndex": 3,
      "totalQuestions": 36,
      "readyTeams": ["Team1"],
      "pollers": true,
      "startedAt": 1797697505601,
      "packageId": null,
      "lastActivityAt": 1797697734939
    }
  ]
}
```

`pollers` — есть ли в комнате висящий `/poll` или опрос был за последние `POLL_GRACE_MS` (30 с).

---

### Stop Room

```
POST /admin/stop-room?admin_token=YOUR_TOKEN
```

Auth: **Required**

Body (или query `gameId`):

```json
{ "gameId": "GM1" }
```

Снимает таймеры, очищает комнату и удаляет её из памяти; всем клиентам комнаты уходит событие `ROOM_STOPPED` (клиент возвращается в лобби), статус комнаты становится `IDLE`. Комнату можно снова запустить через `/start` или `/admin/start-game`.

```json
{ "ok": true, "gameId": "GM1" }
```

`404` — комнаты в памяти нет; `401` — нет/неверный токен.

**Автоостановка брошенных комнат:** активная комната, которую никто не опрашивает дольше `ROOM_ABANDON_MS` (по умолчанию 5 минут, `GameManager.reap`), останавливается автоматически с тем же событием `ROOM_STOPPED` — «забытая» партия не крутит вопросы до конца колоды. `/poll` обновляет время последней активности комнаты.

---

### Import DOCX Package

```
POST /admin/import-docx?admin_token=YOUR_TOKEN&filename=SBR-4.docx&package=SBR_4
Content-Type: application/octet-stream
<сырые байты .docx>
```

Auth: **Required** (write limiter 10/мин). Тело — сам файл (до 50 МБ), не multipart.
`filename` — имя файла (для id пакета и журнала), `package` — необязательный явный id
(иначе транслитерируется из имени: `SBR-4.docx` → `SBR_4`, `Беларускае люстэрка 1.docx` →
`BELARUSKAE_LYUSTERKA_1`). Разбор — `src/docx_parse.ts` (тот же алгоритм, что у
`scripts/convert_doc2json.py`), импорт — `importQuestionsFromFiles(..., { replace: true })`:
старые вопросы пакета с тем же id заменяются. Картинки-раздатки сохраняются в
`qstns/qsns_pics/inline_<sha1>.<ext>` и доступны по `/media/<файл>`.

Ответ `200`:

```json
{
  "ok": true,
  "packageId": "SBR_4",
  "filename": "SBR-4.docx",
  "questions": 36,
  "media": 0,
  "warnings": [],
  "stats": { "total": 36, "inserted": 36, "alreadyPresent": 0, "withoutAnswer": 0, "withMedia": 0, "errors": [] }
}
```

Ошибки: `400` — не ZIP/DOCX или неверный id пакета; `422` — в файле не найдено ни одного
вопроса (например, глоссарий); `401` — нет/неверный токен. В `/dashboard` есть карточка
«📄 Импорт пакета из DOCX» с выбором файла (работает в браузере и в `AdminActivity` на Android).

---

### QR Code

```
GET /qr.png?data=<url-encoded http(s) URL>
```

Без токена (rate limit панели 60/мин). Возвращает PNG 360×360 с QR-кодом ссылки (до 512 символов, только `http://`/`https://`; иначе `400`). Используется дашбордом и экраном хоста для ссылки `http://<IP>:<PORT>/?gameId=<ROOM>`: игрок наводит камеру — клиент открывается в браузере и спрашивает название команды.

---

### Toggle Answer Correctness

```
POST /admin/toggle-correct?admin_token=YOUR_TOKEN
```

Auth: **Required**

Body:

```json
{
  "gameId": "GM1",
  "questionId": 1,
  "teamId": "Команда-1",
  "value": true
}
```

Sets `is_correct` flag on the answer, recomputes leaderboard. Returns:

```json
{
  "success": true
}
```

---

### Answer Audit

```
GET /admin/answers?admin_token=YOUR_TOKEN
```

Auth: **Required**

Returns HTML audit panel with:

- Start game button
- Answers table with editable correctness checkboxes
- Leaderboard table
- Ready team list

---

### Questions Archive

```
GET /admin/questions-arch?admin_token=YOUR_TOKEN&limit=50&offset=0&gameId=GM1
```

Auth: **Required**

Query params:

| Param | Default | Description |
|-------|---------|-------------|
| `limit` | 50 | Page size (максимум 500) |
| `offset` | 0 | Page offset |
| `gameId` | — | Только вопросы этой комнаты; пусто — все комнаты |

Returns HTML table with paginated questions. Порядок — как в игре: свежая
комната сверху, внутри комнаты по номеру показа.

| Column | Description |
|--------|-------------|
| `№` | `question_no` — номер показа в комнате (1..N); «—» у строк до миграции |
| `Текст вопроса` | `question_text` |
| `Ответ` | `correct_answer_id` |
| `Пакет` | `package_id` (+ `· DL 4.7` — TrueDL пакета, если заполнен) |
| `Источник` | `source_file` (`question_bank` или путь к JSON) |
| `Комната` | `game_id` |
| `Сыгран` | `played_at`, для старых строк — `created_at` |

Сверху — чипы-переключатели комнат (ссылки с `gameId`), внизу — пагинация,
которая сохраняет фильтр.

---

### Bank Questions (очередь на ответы)

```
GET /admin/questions-bank?admin_token=YOUR_TOKEN&pkg=PICS_OCR&needs=1&answer=no&hint=yes&limit=50&offset=0
```

Auth: **Required**. Только чтение: страница показывает, что лежит в банке, что
ждёт ответа, чему нужна картинка и где модель уже предложила подсказку.

| Param | Default | Description |
|-------|---------|-------------|
| `limit` | 50 | Размер страницы (максимум 500) |
| `offset` | 0 | Смещение |
| `pkg` | — | `package_id` (чипы-пакеты сверху) |
| `needs` | — | `0` — картинка не нужна, `1` — без картинки не понять, `n` — не размечено |
| `answer` | — | `no` — без ответа, `yes` — с ответом |
| `hint` | — | `yes` — есть подсказка локальной модели, `no` — нет |
| `echo` | `no` | `no` — только осмысленные подсказки, `yes` — только «эхо» вопроса, `all` — все |
| `conf` | — | `высокая` / `средняя` / `низкая` — уверенность модели |

| Column | Description |
|--------|-------------|
| `Пакет` | `package_id` (+ `· DL 4.7` — TrueDL пакета, если заполнен) |
| `Картинка` | `needs_media`: «нужна» / «не нужна» / «?» (не размечено) |
| `Тип` | `media_kind` |
| `Фото` | миниатюра по `media_path` со ссылкой на оригинал |
| `Вопрос` | `question_text` (обрезан до 260 символов) |
| `Ответ` | `answer` банка; «—» значит вопрос ещё не играбельный |
| `Подсказка ИИ` | `answer_suggestions.answer` + `confidence`; это ПРЕДЛОЖЕНИЕ модели (~13% точности), а не ответ банка. Бейдж «маска из вопроса» / «обрывок» / «слово из вопроса» — `echo_reason` |
| `Действие` | кнопки «Принять» (подсказка модели) и «Записать» (свой ответ) |

### Session History

```http
GET /admin/sessions?admin_token=YOUR_TOKEN&limit=50&offset=0&gameId=GM1
GET /admin/session/GM1-20261220T071821-a1b2?admin_token=YOUR_TOKEN
```

Auth: **Required**. История партий (схема v7): каждая партия комнаты получает свой
`session_id` и остаётся в `session_history` даже после переигровки комнаты.

`GET /admin/sessions` — список из `v_session_history` (свежие сверху; фильтр `gameId`,
`limit` до 200, `offset`):

```json
{
  "sessions": [{
    "session_id": "GM1-20261220T071821-a1b2",
    "game_id": "GM1",
    "package_id": "BALKAN_2",
    "started_at": "2026-12-20 07:18:21",
    "finished_at": "2026-12-20 07:20:05",
    "duration_ms": 104000,
    "questions_total": 36,
    "questions_asked": 36,
    "teams_total": 2,
    "answers_total": 40,
    "correct_total": 12,
    "correct_pct": 30,
    "top_team": "TeamA",
    "top_score": 70,
    "status": "FINISHED"
  }],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

`GET /admin/session/:id` — снимок партии: `session`, `questions` (из `v_session_questions`:
ключ, текст, ответ, комментарий, `asked_at`/`ended_at`, счётчики слота), `answers`
(из `game_answers`) и `leaderboard` (из `v_session_leaderboard`). Неизвестный id → `404`.

---

### Accept Answer Hint

```
POST /admin/accept-hint?admin_token=YOUR_TOKEN
Content-Type: application/json

{"questionKey": "q_408e7bd2adefca03"}
```

Auth: **Required**. Переносит подсказку модели в `question_bank.answer` и
удаляет её из `answer_suggestions` (одной транзакцией).

| Code | Body | Когда |
|------|------|-------|
| 200 | `{"ok":true,"answer":"очки"}` | подсказка принята |
| 400 | `{"ok":false,"error":"questionKey is required"}` | пустой ключ |
| 409 | `{"ok":false,"error":"подсказки для этого вопроса нет"}` | подсказку уже приняли, она «эхо» и не создавалась, ключ неверный |
| 409 | `{"ok":false,"error":"у вопроса уже есть ответ"}` | ответ заполнен раньше — не перетираем |

---

### Set Bank Answer (свой ответ)

```
POST /admin/set-answer?admin_token=YOUR_TOKEN
Content-Type: application/json

{"questionKey": "q_026951a0ae8e79ba", "answer": "подкаблучник", "overwrite": false}
```

Auth: **Required**. Записывает ответ в `question_bank.answer` и удаляет подсказку
модели. Подряд идущие пробелы схлопываются, ответ обрезается по краям.

| Code | Body | Когда |
|------|------|-------|
| 200 | `{"ok":true,"answer":"подкаблучник"}` | записано |
| 400 | `{"ok":false,"error":"questionKey is required"}` | пустой ключ |
| 404 | `{"ok":false,"error":"вопроса нет в банке"}` | неизвестный ключ |
| 409 | `{"ok":false,"error":"у вопроса уже есть ответ"}` | нужен `overwrite: true` |
| 409 | `{"ok":false,"error":"пустой ответ"}` | ответ из одних пробелов |

---

### Сложность пакета и правила зачёта

Сложность — характеристика **пакета** (как TrueDL на rating.chgk.info), а не отдельного
вопроса. Хранится в таблице `packages`:

| Поле | Тип | Смысл |
|---|---|---|
| `package_id` | TEXT PK | идентификатор пакета (из имени файла колоды) |
| `title` | TEXT | человекочитаемое название, если известно |
| `difficulty_dl` | REAL | TrueDL пакета; `NULL` — не заполнено (не «ноль») |
| `difficulty_source` | TEXT | откуда значение: `rating.chgk.info`, `вручную`, `из файла пакета` |

При сидинге комнаты значение пакета копируется в `questions.difficulty` — так вопросам
пакета достаётся одна и та же сложность, а `NULL` остаётся `NULL`.

Зачёт и незачёт — тоже данные пакета, поля `question_bank.accepted_answers` /
`rejected_answers` (и их копии в `questions`): зачёт даёт `POINTS_PER_CORRECT` очков,
незачёт — 0, даже если ответ совпал с официальным.

```bash
npx tsx scripts/set_pack_difficulty.mjs                                  # список пакетов и TrueDL
npx tsx scripts/set_pack_difficulty.mjs --pack BINGO_TG --dl 4.7 --source rating.chgk.info
```

---

### Static Assets

```
GET /images/*
GET /media/*
```

`/images` — картинки из `qstns/images/`. `/media` — картинки, распознанные из
скриншотов: раздаёт `qstns/qsns_pics/`, имя файла берётся из `media_path`
банка (`qsns_pics/<файл>` → `/media/<файл>`, `images/<файл>` → `/images/<файл>`).
Листинг каталогов закрыт, кириллица и пробелы в именах поддерживаются.

**`@` и `,` в именах не кодируются.** `@fastify/static` декодирует путь через
`decodeURI`, который не раскрывает зарезервированные символы: `photo_32%40….jpg`
отдаёт 404, `photo_32@….jpg` — 200. Файлы с `#` через эти роуты недоступны (в
`qsns_pics` такой один и ни к одному вопросу не привязан).

---

## Long polling protocol (без WebSocket и SSE)

Клиент держит один висящий `GET /poll` и получает дельту событий после своего
курсора `since`. Действия — обычные POST. Держать соединение «навсегда» не
нужно: сервер сам отвечает по таймауту (по умолчанию 20 с), а клиент сразу
открывает следующий запрос.

### GET /poll

| Param | Required | Description |
|-------|----------|-------------|
| `gameId` | Yes | Идентификатор комнаты (`token` — алиас старого клиента) |
| `team` | Yes | Имя команды (`teamId` — алиас) |
| `since` | No | Курсор: последний полученный `seq`. Без него сервер сразу отдаёт `seq` и `status` (первый заход, без ожидания) |
| `timeout` | No | Сколько держать запрос, мс: по умолчанию 20000, максимум 25000 |

Ответ:

```json
{
  "seq": 12,
  "firstSeq": 9,
  "events": [
    { "seq": 10, "type": "NEW_QUESTION", "questionId": 1, "questionText": "…" }
  ],
  "reset": false,
  "aborted": false,
  "status": { "type": "GAME_STATE", "state": "QUESTION", "timeLeft": 30000 }
}
```

| Поле | Что значит |
|---|---|
| `seq` | Курсор: его клиент присылает в следующий запрос как `since` |
| `events` | Всё строго после `since`, по порядку, без дублей |
| `reset` | `true` — клиент отстал (буфер на 500 событий) или сервер перезапускался: дельту не отдаём, надо применить `status` и продолжить с `seq` |
| `aborted` | `true` — запрос оборван (вкладка закрыта, сервер остановился); на такой ответ приходит `204` |
| `status` | Тот же `GAME_STATE`, что раньше приходил кадром при подключении |

Коды: `400` — нет `team`; `429` — в комнате больше `POLL_MAX_WAITERS`
висящих запросов (200 по умолчанию); `204` — ожидание прервано.

### POST /ready

```json
{ "gameId": "GM1", "team": "Команда-1" }
```

Ответ: `{ "ok": true, "readyTeams": ["Команда-1"] }`. Комнате сразу уходит
событие `TEAM_READY_UPDATE`.

### POST /answer

```json
{ "gameId": "GM1", "team": "Команда-1", "answer": "Ответ на вопрос", "questionId": 1 }
```

Ответ: `{ "ok": true, "onTime": true, "state": "QUESTION" }`. `onTime: false` —
ответ пришёл вне активного вопроса (в БД он сохраняется с `is_on_time = 0`).
Пустой `answer` или отсутствие `team` — `400`.

### POST /start

```json
{ "gameId": "GM1", "team": "Команда-1", "token": "ADMIN_TOKEN" }
```

`403` без совпадающего `ADMIN_TOKEN`, `429` при повторном старте чаще раза в
3 секунды (защита от двойного клика).

### События (server → client, поле `events`)

```json
// Initial state — приходит в поле status первого ответа, а не событием
{
  "type": "GAME_STATE",
  "gameId": "GM1",
  "state": "IDLE",
  "isActive": false,
  "isPaused": false,
  "questionId": null,
  "questionIndex": null,
  "questionText": "",
  "timeLeft": 0,
  "totalQuestions": 36,
  "leaderboard": [],
  "readyTeams": []
}

// New question active
{
  "type": "NEW_QUESTION",
  "questionId": 1,
  "questionIndex": 1,
  "questionText": "Текст вопроса",
  "timeLeft": 30000,
  "totalQuestions": 36
}

// Time's up
{ "type": "ROUND_ENDED", "questionId": 1 }

// Show correct answer (сразу после ROUND_ENDED; скоринг — через ENDING_MS = 1.5s)
{
  "type": "SHOW_CORRECT_ANSWER",
  "questionId": 1,
  "answer": "Правильный ответ",
  "correctAnswer": "Правильный ответ",
  "comment": "Комментарий"
}

// Leaderboard updated
{
  "type": "LEADERBOARD_UPDATE",
  "leaderboard": [
    { "team_id": "Команда-1", "score": 30 },
    { "team_id": "Команда-2", "score": 20 }
  ]
}

// Game over
{
  "type": "GAME_OVER",
  "leaderboard": [ { "team_id": "Команда-1", "score": 30 } ],
  "finalScore": 30
}

// Paused (раз в PAUSE_AFTER_QUESTIONS вопросов; 0 отключает паузы)
{
  "type": "GAME_PAUSED",
  "reason": "Pause after question 12",
  "message": "Перерыв после вопроса 12",
  "durationMs": 30000,
  "duration": 30000
}

// Resuming
{ "type": "GAME_RESUMING", "message": "Игра продолжается", "duration": 0 }

// Team ready list
{ "type": "TEAM_READY_UPDATE", "readyTeams": ["Команда-1", "Команда-2"] }
```

Каждое событие несёт свой `seq` — по нему клиент и двигает курсор.

### Переменные окружения транспорта

| Переменная | По умолчанию | Что задаёт |
|---|---|---|
| `POLL_MAX_WAITERS` | 200 | Висящих `/poll` на комнату; лишние получают `429` |
| `POLL_MAX_EVENTS` | 500 | Глубина буфера событий на комнату (старше — `reset`) |
| `POLL_GRACE_MS` | 30000 | Сколько комната считается «живой» после последнего опроса |

---

## Client Example

```javascript
let cursor = null;

async function pollLoop() {
  for (;;) {
    const qs = new URLSearchParams({ gameId: 'GM1', team: 'Команда-1', timeout: '20000' });
    if (cursor !== null) qs.set('since', String(cursor));

    const res = await fetch(`/poll?${qs}`, { cache: 'no-store' });
    if (res.status === 204) continue;                 // прервано остановкой сервера
    if (res.status === 429) { await sleep(1500); continue; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    if (cursor === null || data.reset) applyStatus(data.status);

    for (const event of data.events) {
      switch (event.type) {
        case 'NEW_QUESTION':
          displayQuestion(event.questionId, event.questionText);
          startTimer(event.timeLeft);
          break;
        case 'ROUND_ENDED':
          stopTimer();
          break;
        case 'SHOW_CORRECT_ANSWER':
          showCorrectAnswer(event.correctAnswer);
          break;
        case 'LEADERBOARD_UPDATE':
          updateLeaderboard(event.leaderboard);
          break;
        case 'GAME_OVER':
          showGameOver(event.leaderboard);
          return;
      }
    }
    cursor = data.seq;
  }
}

async function submitAnswer(answer, questionId) {
  await fetch('/answer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ gameId: 'GM1', team: 'Команда-1', questionId, answer }),
  });
}
```

---

## Changelog

### 2026-12-21 — импорт DOCX в банк (`POST /admin/import-docx`)

- `POST /admin/import-docx` (auth, write limiter, тело — байты `.docx`, до 50 МБ): парсит `src/docx_parse.ts`, сохраняет картинки в `qstns/qsns_pics`, импортирует пакет с заменой (`importQuestionsFromFiles(..., { replace: true })`); id пакета из `?package=` или имени файла (транслит).
- `/dashboard`: карточка «📄 Импорт пакета из DOCX» (input type=file + поле ID пакета) — работает и в Android `AdminActivity`.
- Проверки: `scripts/test_docx_import.mjs` (юнит + HTTP) в `npm run check`.

### 2026-12-19 — Prometheus `/metrics`, CI Actions v7, тесты миграций

- Добавлен `GET /metrics` (Prometheus 0.0.4, без авторизации) с теми же счётчиками, что и `/status.metrics`; рендер — `renderPrometheusMetrics` в `src/metrics.ts`. Пример scrape-конфига, алертов и ротации логов — `docs/MONITORING.md`, пример logrotate — `scripts/lquiz.logrotate.example`.
- CI: `actions/checkout@v4`/`actions/setup-node@v4` → `@v7` (убирает предупреждение Node 20 на раннере).
- `scripts/test_migrations.mjs`: миграция старой `questions_arch` (UNIQUE по тексту/пакету → `game_id`+`question_no`, сохранение строк, повторный прогон) и идемпотентность `src/import_answers.py` (двойной `--apply` не плодит `answers`/`answer_sources`; в publish-копии тест импортёра пропускается — скрипт RAG вне publish).
- `scripts/test_metrics.mjs` проверяет Prometheus-рендер и `/metrics` по HTTP.

### 2026-12-19 — история партий (схема v7) и уборка

- Схема **v7**: `game_sessions`, `game_session_questions` (снимок `question_key` + текста/ответа/комментария), `game_answers`, `session_history`; вьюхи `v_session_questions`, `v_session_leaderboard`, `v_session_history`. Каждая партия комнаты получает свой `session_id` (`${gameId}-${YYYYMMDDTHHMMSS}-${4hex}`), переигровка комнаты больше не стирает историю прошлых партий; `questions_arch` по-прежнему обновляется как «последняя партия комнаты».
- `GameManager`: старт → `createGameSession`, показ вопроса → `markSessionAsked`, ответ → `saveSessionAnswer` (то же правило, что у `match_answers`: опоздавший не затирает вовремя данный), конец раунда → `markSessionEnded`, скоринг → `updateSessionAnswerCorrectness`, `GAME_OVER` → `finalizeSession('FINISHED')`, остановка/GC/выход → `ABORTED`; повторная финализация идемпотентна.
- Админка: `GET /admin/sessions` (список из `v_session_history`, `?gameId=&limit=&offset=`), `GET /admin/session/:id` (`session`, `questions`, `answers`, `leaderboard`); в `/admin/rooms` у комнаты появился `sessionId`.
- Проверки: `scripts/test_sessions.mjs` (юнит на временной БД + HTTP после смоука) в `npm run check`; рабочая БД мигрирована v6 → v7 с бэкапом.
- Уборка: 5 старых неиспользуемых медиафайлов `BALKAN_2` перенесены в бэкап; `convert_balkan.py` (корень) удалён из репозитория (заменён `convert_doc2json.py`); `qstns`-рабочие материалы добавлены в `.gitignore`; в `KNOWN_ISSUES`/`BACKLOG` обновлены устаревшие числа банка (3454/425/3029, подсказки 2143/1617).

### 2026-12-19 — `/status.metrics` и события игры в логе

- `GET /status` дополнен объектом `metrics`: счётчики HTTP-запросов (`requests.total`, `byStatus`, `byClass`), `rateLimited` (429), `clientErrors` (4xx), `errors` (5xx) и игровые счётчики (`game.started/finished/questionsShown/answers/onTime/late/rejected/correct/wrong/roomStops`); `startedAt`/`uptimeSec` — время работы процесса.
- Счётчики HTTP собираются хуком `onResponse` (включая 429 из лимитера, 404 и 5xx); игра пишет структурные строки `[EVENT] NAME {json}` в stdout: `GAME_STARTED`, `NEW_QUESTION`, `ANSWER`, `ANSWER_REJECTED`, `SHOW_CORRECT_ANSWER`, `SCORE`, `GAME_PAUSED`, `GAME_RESUMED`, `GAME_OVER`, `GAME_STOPPED`, `ROOM_STOPPED` (плюс `GAME_START_REJECTED`/`GAME_START_FAILED`).
- Проверки: `scripts/test_metrics.mjs` (юнит + HTTP против живого сервера) добавлен в `npm run check`; смоук дополнительно проверяет наличие `[EVENT]`-строк в логе.

### 2026-12-19 — комнаты, остановка, QR

- `GET /admin/rooms` — список комнат в памяти (state, вопрос, pollers, readyTeams, packageId выбранного пакета); `POST /admin/stop-room` — остановить/сбросить комнату с событием `ROOM_STOPPED` (клиент возвращается в лобби, готов снова нажать «Я ГОТОВ»); `/start` и `/admin/start-game` принимают `gameId` в query или body.
- Выбор пакета в админке: `GET /dashboard` — select «Пакет» (пакеты банка с числом играбельных вопросов, «Все пакеты (421)»), выбор уходит в `/admin/start-game?...&package=…`; колода собирается только из выбранного пакета (`loadBankDeck(limit, gameId, packageId)`, `bankPackageOptions()`), комната помнит `packageId`; пустой/неизвестный пакет → 409.
- Брошенные активные комнаты (нет `/poll` дольше `ROOM_ABANDON_MS`, по умолчанию 5 мин) останавливаются сборкой мусора с тем же `ROOM_STOPPED`; `/poll` отмечает активность (`GameManager.touch`).
- `GET /qr.png?data=…` — PNG QR-код ссылки игрока; дашборд показывает таблицу комнат, поле комнаты, QR и ссылку для подключения.
- `GET /status` дополнен полем `rooms` (число комнат в памяти).
- Мобильный клиент: лидерборд над вопросом на ширине ≤768px; в Android-приложении — кнопка «Вставить ссылку из буфера» (разбирает `http://host:port/?gameId=…&team=…`).

### 2026-12-14 — нормализация ответов (схема v6)

- Сравнение ответов: не важны регистр, `ё/е`, кавычки, HTML-сущности, пробелы, ведущее «Ответ:» и хвостовая пунктуация; для `[скобок]` принимаются варианты без вставки и со вставкой.
- `accepted_answers`/`rejected_answers` делятся по запятой и `;`.
- `question_bank.answer` миграцией шага 6 очищен: «Зачёт: …» из текста перенесён в `accepted_answers`, хвостовая точка снята (255 из 400 строк на рабочей копии).

### 2026-12-14 — `timeLeft` = остаток раунда

- `GAME_STATE.timeLeft` (поле `status` в `GET /poll`) — оставшееся время текущего вопроса, а не полный `ROUND_TIME_MS`; вне состояния `QUESTION` — 0.
- Клиент использует его для обратного отсчёта; `NEW_QUESTION` по-прежнему несёт полную длительность раунда.

### 2026-12-14 — колода на каждый старт, схема v5

- `POST /start` и `POST /admin/start-game` для любого `gameId` собирают колоду в момент старта: `questions` комнаты заменяются новой колодой, её ответы и лидерборд очищаются, `questions_arch` комнаты переписывается на показа новой партии.
- Схема БД: `question_bank.play_count INTEGER DEFAULT 0`, `question_bank.last_played_at TEXT` (шаг 5, `user_version = 5`); признак «уже играли» для `loadBankDeck` берётся оттуда.

### 2026-12-14 — опоздавший ответ не переписывает принятый

- `POST /answer`: если у команды по текущему вопросу уже есть ответ, пришедший вовремя (`is_on_time = 1`), опоздавший запрос (`onTime: false`) возвращает `onTime: false`, но строку в `match_answers` не меняет; очки сохраняются.

### 2026-11-28 — длинный опрос вместо WebSocket

- Транспорт игры: `GET /poll` (курсор `since`), действия — `POST /ready`,
  `/answer`, `/start`. Маршрут `ws://…/quiz` удалён, зависимость
  `@fastify/websocket` убрана.
- События те же, но приходят дельтой в поле `events`; `GAME_STATE` отдаётся
  в поле `status` первого ответа и после `reset`.
- Новые лимиты: `POLL_MAX_WAITERS` (200), `POLL_MAX_EVENTS` (500),
  `POLL_GRACE_MS` (30 с).

### 2026-11-02 — архив вопросов

- `GET /admin/questions-arch` поддерживает `?gameId=`; порядок строк — как в игре.
- Колонки: `№` (`question_no`), `Комната` (`game_id`), `Сыгран` (`played_at`)
  вместо одного `id`.
- `archived` в `/status` — число показов (строк архива), а не число уникальных
  текстов: вопрос, сыгранный в двух комнатах, даёт две строки.
