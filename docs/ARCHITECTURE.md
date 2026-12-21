## Game Flow

```
START → NEW_QUESTION → [30s timer] → ROUND_ENDED → SHOW_CORRECT_ANSWER
  → [1.5s] → SCORING → COOLDOWN → [NEXT]
  │
  └─ every 12 questions: PAUSE (30s)
  └─ after 36 questions: GAME_OVER
```

### State Machine

```
             ┌────────┐
             │  IDLE  │
             └───┬────┘
                 │ startGame()
                 ▼
     ┌───────────────────────┐
 ┌──►│       QUESTION        │   ROUND_ENDED + SHOW_CORRECT_ANSWER
 │   │   (ROUND_TIME_MS)     │───────────────┐
 │   └───────────────────────┘               │
 │                                           ▼
 │                                  ┌─────────────────┐
 │                                  │     ENDING      │
 │                                  │   (ENDING_MS)   │
 │                                  └────────┬────────┘
 │                                           │ scoreQuestion()
 │            ┌──────────────────────────────┴──────────────┐
 │            │ есть следующий вопрос                       │ вопросов больше нет
 │            ▼                                             ▼
 │   ┌────────────────────┐                        ┌──────────────────┐
 │   │       PAUSED       │  GAME_PAUSED →         │    GAME_OVER     │
 │   │ (PAUSE_DURATION_MS)│  GAME_RESUMING         │   (leaderboard)  │
 │   └─────────┬──────────┘                        └──────────────────┘
 │             │ следующий вопрос
 └─────────────┘
```

### Scoring Logic

1. Correct answer = any of the comma-separated accepted answers (case-insensitive, trimmed)
2. Points only added if: correct AND answered within time limit
3. Manual correction via admin UI recomputes score as `count(is_correct) * POINTS_PER_CORRECT`

## REST Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/status` | None | Health check + счётчики вопросов/архива/метрик (`metrics`) |
| GET | `/metrics` | None | Счётчики в формате Prometheus 0.0.4 (`lquiz_*`) |
| GET | `/` , `/client.html` | None | Клиент команды (открывает `/quiz`) |
| GET | `/dashboard` | Admin | Live game state + answers + leaderboard |
| GET | `/images/*` | None | Static images from `qstns/images/` |
| GET | `/media/*` | None | Картинки из `qstns/qsns_pics/` (поле `media_path` банка) |
| POST | `/admin/start-game` | Admin | Start a new game |
| POST | `/admin/toggle-correct` | Admin | Manually mark answer correct/incorrect |
| GET | `/admin/answers` | Admin | Live audit panel (тот же рендер, что `/dashboard`) |
| GET | `/admin/questions-arch` | Admin | Архив: свежая комната сверху, внутри по номеру показа; `?gameId=`, `limit`, `offset` |
| GET | `/admin/sessions` | Admin | История партий (`v_session_history`): `?gameId=`, `limit`, `offset` |
| GET | `/admin/session/:id` | Admin | Снимок партии: вопросы, ответы, лидерборд |

### Подсказки модели (`answer_suggestions`)

Для вопросов без ответа локальная модель может предлагать **подсказки** — они
живут отдельно от банка и никогда не попадают в `question_bank.answer` сами:

| объект | назначение |
|---|---|
| `answer_suggestions` | `question_key` PK, `answer`, `source='ai'`, `model`, `confidence` (высокая/средняя/низкая), `with_image`, `echo_reason`, `created_at` |
| `answer_suggestion_skips` | отказы модели («НЕ ЗНАЮ»), чтобы не спрашивать повторно |
| `v_bank_suggestions` | вьюха для просмотра: вопрос + подсказка + уверенность, только там, где `answer` пуст |

**Пометка «эхо» — `echo_reason`.** Модель часто не отвечает, а переписывает
слово из вопроса (маску, имя героя или термин). `src/hint_echo.ts` классифицирует
такие подсказки (`mask` / `short` / `echo`), признак пишется в
`answer_suggestions.echo_reason` миграцией `classifyAnswerSuggestions()` на
старте сервера.

**Приём подсказки.** `POST /admin/accept-hint` → `db.acceptAnswerHint()`:
подсказка переносится в `question_bank.answer` и удаляется из
`answer_suggestions` одной транзакцией; если у вопроса уже есть ответ — 409,
чтобы не перетереть эталон. Свой ответ записывается через
`POST /admin/set-answer`. После этого вопрос сразу попадает в
`v_bank_playable` и в колоду (если выполнены условия по картинке).

**Base64-раздатки в тексте.** Если вопрос пришёл с картинкой прямо в тексте
(`![Image](data:image/png;base64,…)`), `migrateInlineDataImagesToMedia()` на
старте декодирует её в `qstns/qsns_pics/inline_<sha1>.<ext>`, пишет `media_path`,
ставит `needs_media = 1`, вырезает картинку и обёртку `[Раздаточный материал: …]`
(подпись внутри сохраняется), пересчитывает `question_key`. Отдельная
`stripDataImagesFromComments()` чистит те же data-URI в `comment`, оставляя
текст. Обе идемпотентны.

### Admin Auth

Admin token is passed as CLI arg `[8]` or environment variable `ADMIN_TOKEN`
(если не задан — генерируется случайный hex, он печатается в лог при старте).
Принимается как `?admin_token=TOKEN`, как алиас `?token=TOKEN` и как
`Authorization: Bearer TOKEN`. Case-insensitive comparison (uppercased).

## Транспорт: длинный опрос (без WebSocket)

`GET /poll?gameId=…&team=…&since=<seq>&timeout=20000` держит запрос до появления
событий или таймаута и возвращает дельту `{ seq, firstSeq, events, reset, status }`.
Действия — обычные POST: `/ready` (команда готова), `/answer` (ответ),
`/start` (старт с `ADMIN_TOKEN`). Полный протокол, события и коды ответов —
в [`API.md`](API.md) («Long polling protocol»).

Комнаты: `gameId` — комната, в ней может быть сколько угодно команд. События
(`NEW_QUESTION`, `ROUND_ENDED`, `SHOW_CORRECT_ANSWER`, `LEADERBOARD_UPDATE`,
`GAME_OVER`, `GAME_PAUSED`, `GAME_RESUMING`, `TEAM_READY_UPDATE`, `ROOM_STOPPED`)
приходят в поле `events`; `GAME_STATE` — в поле `status`.

### Картинка к вопросу (media)

Цепочка целиком — `question_bank.media_*` → `questions.media_*` (при сидинге) →
`mediaUrl` в `NEW_QUESTION`/`GAME_STATE` → `<img>` в `src/client.html` → колонка
«Фото» в архиве админки.

- `src/media_url.ts` — единственное место, где путь превращается в URL. Два
  источника: `qsns_pics/<файл>` → `/media/<файл>` и
  `images/<файл>` (старые пакеты) → `/images/<файл>`; префикс папки срезается,
  потому что статика раздаётся уже изнутри неё. Путь без имени файла (пустой,
  пробелы, хвостовой слэш) → `''`, клиент тогда просто не рисует картинку.
- **`@` и `,` в имени файла нельзя percent-кодировать.** `@fastify/static`
  декодирует путь через `decodeURI`, а он не раскодирует зарезервированные
  символы: `photo_32%4027-03-2023.jpg` → 404, `photo_32@27-03-2023.jpg` → 200.
  Поэтому `mediaUrlFor` оставляет `: ; @ & = + $ ,` сырыми и кодирует остальное.
  `#` и `?` сырыми в пути отправить нельзя — файлы с ними через эти роуты не
  отдаются (в `qsns_pics` такой файл один, ни к одному вопросу не привязан).
- **Раздатка бывает тегом внутри текста.** В некоторых старых пакетах картинка записана
  как `<br><img src="/images/photo_17@….jpg" alt="Вопрос 3">` прямо в
  `question_text`. Клиент рендерит текст через `textContent` (защита от XSS),
  поэтому игрок видел кусок HTML. Исправлено: `extractInlineMedia()` в
  `src/media_url.ts` вынимает `src` в `media_path` (при импорте — в
  `importQuestionsFromFiles`, для уже лежащих строк — миграция
  `migrateInlineImagesToMedia` с пересчётом ключа), разметка из текста
  вырезается.
- `needs_media=1` значит «без картинки вопрос не понять»: `loadBankDeck` такие
  вопросы без `media_path` в колоду не берёт. Дополнительно не берутся вопросы
  с `not_playable = 1` и с несуществующим файлом картинки — оба случая считаются
  и печатаются в логе. Что важнее: `needs_media = 0` — картинка **не**
  показывается (в колоде `media: null`), потому что кадр это скриншот
  трансляции и в нём часто виден ответ; `NULL` (раздатка рукописных пакетов)
  показывается.
- Админка: `GET /admin/questions-bank` — очередь на ответы с фильтрами
  (`pkg`, `needs`, `answer`, `hint`), миниатюрами и подсказками ИИ
  (`db.getBankQuestions` / `countBankQuestions` / `listBankPackages`). Страница
  только читает; перенос подсказки в `answer` пока делается SQL-ом вручную.
- Часть кадров содержит ответ (доска), поэтому картинка живёт столько же,
  сколько текст вопроса: `SHOW_CORRECT_ANSWER` перерисовывает блок целиком.
- Кэш: имена файлов не меняются, поэтому при правке картинки на месте нужен
  `?v=…` или сброс кэша браузера.

### Broadcasting

No STOMP — direct per-socket JSON. `broadcastToRoom()` fans out to every live socket in a room.

---

## CLI Arguments

| Arg | Meaning | Default |
|-----|---------|---------|
| 0 | PORT | 3000 |
| 1 | HOST | 0.0.0.0 |
| 2 | TOTAL_QUESTIONS | 36 |
| 3 | ROUND_TIME_MS | 30000 |
| 4 | COOLDOWN_TIME_MS | 3000 |
| 5 | POINTS_PER_CORRECT | 10 |
| 6 | PAUSE_AFTER_QUESTIONS | 12 |
| 7 | PAUSE_DURATION_MS | 30000 |
| 8 | ADMIN_TOKEN | random |
| 9 | QUESTIONS_FILE | пусто → банк `question_bank` |
| 10 | GAME_ID | GM1 |

## Запуск и проверка

```bash
npm run import-bank -- questions # импорт пакета questions/questions_BINGO_TG.json в банк
npm run build && npm start      # прод: dist/index.js
npm run dev                     # dev: tsx src/index.ts
node scripts/smoke.mjs 3000 GM1 TeamA TeamB   # смоук-тест цикла (банк в SQLite)
```

### Адреса для команд при старте

`fastify.listen()` возвращает первый попавшийся интерфейс (в WSL — `10.255.255.254`
из `lo`), поэтому сервер отдельно печатает блок «По локальной сети»:
`collectLanUrls()` (`src/server.ts`) собирает IPv4-адреса всех интерфейсов,
отбрасывает `lo`/`docker*`/`veth*`/`br-*`/`tun*` и link-local `169.254.*`,
сортирует по приоритету `192.168.x` → `10.x` → прочие приватные. Там же
печатается LAN-адрес админки.

### Два режима запуска: JSON или банк

```bash
# А. явный JSON: QUESTIONS_FILE задан
node dist/index.js 3000 0.0.0.0 36 30000 3000 10 12 30000 TOKEN /путь/questions.json GM1
QUESTIONS_FILE=/путь/questions.json npm start

# Б. банк SQLite: QUESTIONS_FILE пуст (режим по умолчанию)
npm start
DB_FILE=/путь/копия.db npm start          # другая БД — прод-файл не трогаем
```

JSON ищется как: указанный путь → относительно cwd → `src/questions.json` рядом
с кодом → `src/questions.json` в cwd. В репозитории пакет вопросов лежит в
`questions/questions_BINGO_TG.json`; формат — массив или `{ "questions": [...] }`
с полями `id`, `text`, `answer`, `commentary`.

`package_id` берётся **из имени файла** (`packageIdForFile`, `src/question_bank.ts`) —
той же логикой, что и при импорте в банк, иначе архив теряет провенанс:
`questions_BINGO_TG.json` → `BINGO_TG`, прочие — slug из имени.
`GAME_ID` (комната) и `package_id` — разные сущности: пакет определяется
источником вопросов, комната — аргументом `[10]`. Если в JSON-режиме `GAME_ID`
не задан явно (`GAME_ID_EXPLICIT === false`, `src/config.ts`), комната
переименовывается в имя пакета при подъёме, и `config.GAME_ID` заменяется —
поэтому админка (`/dashboard`, `/admin/start-game`) по умолчанию работает
с той же комнатой. В режиме банка комната остаётся `GM1` (колода смешана из
нескольких пакетов), а состав колоды печатается в строке `[GAME] … колода собрана`.

**Колода собирается на каждый старт игры, а не при запуске сервера.**
`prepareDeck` в `src/server.ts` вызывается из `GameManager.startGame()` для
любого `gameId`: на каждом `/start` вопросы пишутся в `questions` комнаты
(`saveQuestions` чистит прошлую партию и её ответы), архив `questions_arch`
переписывается на показа именно этой партии, а колода из банка помечается
сыгранной (`markBankPlayed`). Поэтому повторный турнир в той же комнате
получает следующие неигранные вопросы, а комната с другим `gameId` — свою
колоду (раньше вопросы сиделись один раз при подъёме и чужая комната
стартовала пустой). В JSON-режиме в архив попадают только первые
`TOTAL_QUESTIONS` вопросов файла — ровно то, что играется.

### Где лежит БД

SQLite-файл — `hermes_chgk.db` в корне проекта (путь считается как
`join(__dirname, '..')`, поэтому один и тот же файл и для `src/` через tsx, и
для `dist/`). При первом запуске он создаётся и наполняется пакетом из `questions/`.

Переопределяется переменной `DB_FILE` — так тесты и прогоны на копии не пишут в
прод-файл:

```bash
DB_FILE=/tmp/copy.db npx tsx src/index.ts 8081
```

## Банк вопросов

`questions.json` для старта больше не обязателен: если `QUESTIONS_FILE` не задан,
колода комнаты собирается из таблицы `question_bank` — берутся только вопросы с
непустым `answer`.

**Ротация колоды** (`loadBankDeck(limit, gameId)`): сначала идут вопросы с
`question_bank.play_count = 0` (ни разу не играли), затем — самые давно игранные
(`last_played_at` по возрастанию); внутри группы свежих порядок перемешивается
детерминированно от сида `gameId|limit` (mulberry32 над FNV-хешем), поэтому
перезапуск сервера даёт ту же колоду при том же счёте игр, а другая комната —
другой набор. Счётчик `play_count`/`last_played_at` растёт в `markBankPlayed`
при старте игры. Архив `questions_arch` для ротации не годится: он хранит
только последнюю партию комнаты (ключ `game_id` + `question_no`), и после
третьей игры в той же комнате первая колода снова выглядела свежей.

Перед стартом в лог печатается, сколько свежих вопросов осталось
(`банк: 36 из N играбельных (свежих M)`), а если свежих меньше колоды —
предупреждение: значит, турнир начал повторять ранее сыгранные вопросы, пора
пополнять банк ответами. Проверено на копии БД: три комнаты подряд дали 108
уникальных вопросов без единого пересечения.

- Ключ вопроса — `q_` + `sha1(normalize(текст))[:16]` (`src/question_key.ts`);
  `question_text_norm` уникален, поэтому один и тот же вопрос из разных пакетов
  не дублируется, а `id` из JSON ни на что не влияет.
- `answer` в банке может быть пустым: вопрос без ответа **хранится**, но в игровую
  сессию не попадает, пока ответ не заполнен. Две вьюхи: `v_bank_playable`
  (пригодные к игре) и `v_bank_missing_answer` (очередь на ответ).
- Импорт — `npm run import-bank` (`src/import_bank.ts`): сканирует
  `questions/questions*.json`, идемпотентен, считает «ждут ответа» отдельно и
  заполняет пустой ответ, если он появился в источнике. Можно указать свой
  каталог: `npx tsx src/import_bank.ts /путь`.
- Комментарии берутся из поля `commentary` (или `comment`), а если в источнике
  они дописаны в `answer` после «Комментарий:» — оттуда. При импорте из текста
  снимаются артефакты чат-экспорта: префикс `[дата] … ОТВЕТ:`, маркеры `❓`/`*`,
  ведущая пунктуация, markdown-экранирование `\_`, неразрывные пробелы.
  Вопросы-заглушки («Пропущенный вопрос») в банк не попадают.
- `QUESTIONS_FILE` задан явно — работает прежний путь через JSON-файл.

При старте активные вопросы игры перезаписываются из банка или `QUESTIONS_FILE`,
а в `questions_arch` пишется по строке на каждый показ — с комнатой и номером,
поэтому архив читается в том же порядке, в каком шли вопросы.

Заполнить ответ на «ждущий» вопрос:

```sql
UPDATE question_bank SET answer = '...' WHERE question_key = 'q_...';
-- либо найти очередь: SELECT * FROM v_bank_missing_answer;
```

После этого вопрос сразу участвует в следующих стартах игры — повторный импорт
не нужен.

## Схема БД и миграции

Схема версионирована: `PRAGMA user_version` — текущая версия, таблица
`schema_migrations` — журнал применённых шагов. Шаги описаны массивом
`SCHEMA_STEPS` в `src/db.ts`: шаг с версией N переводит схему N-1 → N и
выполняется ровно один раз, в транзакции вместе с записью в журнал и
обновлением `user_version`.

Два поведения на старте:

| `user_version` | что делает сервер |
|---|---|
| `< SCHEMA_VERSION` | прогоняет недостающие шаги, логирует `схема N → M`, ставит версию |
| `= SCHEMA_VERSION` | ничего, только открывает БД |
| `> SCHEMA_VERSION` | **отказ стартовать**: «база новее кода» (соединение закрывается) |

Последнее важно: старый сервер не знает про новые колонки и писал бы в
полузнакомую схему. Добавляя миграцию, увеличьте `SCHEMA_VERSION` и добавьте шаг
в `SCHEMA_STEPS` — не правьте старый шаг, иначе базы разойдутся.

Текущая `SCHEMA_VERSION = 7`; шаг 7 — слой истории партий.

## История партий (схема v7)

`src/session_schema.ts` (таблицы/вьюхи) + `src/sessions.ts` (API). Отдельный слой,
не ломающий `questions` / `match_answers` / `leaderboard`:

- `game_sessions` — одна строка на партию: `session_id` (`${gameId}-${YYYYMMDDTHHMMSS}-${4hex}`),
  `game_id`, `package_id`, `status` (`RUNNING|PAUSED|FINISHED|ABORTED`), `started_at`/`finished_at`,
  `total_questions`, `points_per_correct`, `config_json` (без `ADMIN_TOKEN`).
- `game_session_questions` — снимок колоды на старте: `slot_index`, `question_key`, текст,
  ответ, комментарий, пакет, `asked_at`/`ended_at`, `answers_count`/`correct_count`. Снимок
  нужен, чтобы JSON-режим и правки банка не меняли прошлое.
- `game_answers` — ответы партии (`session_id`, `slot_index`, `question_key`, `team_id`,
  `team_answer`, `is_correct`, `is_on_time`); правило перезаписи то же, что у `match_answers`:
  опоздавший не затирает вовремя данный.
- `session_history` — одна краткая строка на партию при `finalizeSession` (`GAME_OVER` →
  `FINISHED`, остановка/GC/выход → `ABORTED`): длительность, вопросы, команды, ответы, верные,
  процент, топ-команда/счёт.
- Вьюхи: `v_session_questions`, `v_session_leaderboard` (очки = `SUM(is_correct) * points_per_correct`),
  `v_session_history` (с `correct_pct`). Чтение — `GET /admin/sessions` и `GET /admin/session/:id`.

`GameManager` создаёт сессию в `startGame` (повторный старт закрывает прошлую как `ABORTED`),
отмечает `markSessionAsked` в `nextQuestion`, пишет ответ в `handleAnswer`, обновляет зачёт
в скоринге, закрывает вопрос в `endQuestion` и финализирует в `finishGame`. Старый
`questions_arch` остаётся «последней партией комнаты» для страницы архива; история
переигровок комнаты теперь сохраняется в `game_sessions`/`session_history`. Проверка —
`scripts/test_sessions.mjs` (юнит + HTTP после смоука).

## Лимит частоты на админке

`src/rate_limit.ts` — счётчик с фиксированным окном в памяти процесса.
Правила: панели (`/dashboard`, `/admin/answers`,
`-arch`, `-bank`) — 60 запросов в минуту на IP; мутации (`start-game`,
`toggle-correct`, `set-answer`, `accept-hint`) — 10 в минуту. 60 выбрано из
расчёта: панель перезапрашивает себя раз в 5 секунд, это 12 запросов в минуту на
вкладку.

Лимит стоит **перед** `requireAdmin`: перебор токена упирается в 429, а не в
401-логи. Ответ — `429` с `Retry-After` и `X-RateLimit-Remaining`. Сравнение
токена — `timingSafeEqual` с выравниванием длины, чтобы задержка не подсказывала
угаданный префикс.

## Проверка одной команды

`npm run check` (`scripts/check.sh`) прогоняет то, что раньше делалось руками:
`tsc --noEmit` → `tsc` (в `dist`) → копия рабочей БД через `sqlite3 .backup` →
сервер на свободном порту 3210–3299 с одноразовым `ADMIN_TOKEN` → `scripts/smoke.mjs`
→ проверка лимита (70 запросов без токена: ~60 × 401 и ~10 × 429) → проверка
`user_version`. Временная БД удаляется на выходе, рабочая не трогается.
`bash scripts/install-hooks.sh` ставит `pre-push`, который вызывает эту же
проверку.

## Project Structure

```
.
├── src/
│   ├── index.ts              # Entry point
│   ├── config.ts             # Settings (CLI + .env)
│   ├── types.ts              # TypeScript definitions
│   ├── db.ts                 # DB schema + question helpers
│   ├── db_answers.ts         # Answers + leaderboard helpers
│   ├── session_schema.ts     # Схема v7: game_sessions/game_answers/session_history + вьюхи
│   ├── sessions.ts           # История партий: createGameSession, ответы, finalizeSession
│   ├── metrics.ts            # Счётчики /status.metrics
│   ├── game.ts               # Game loop logic
│   ├── poll.ts               # Длинный опрос: GET /poll + POST /ready|/answer|/start
│   ├── poll_broker.ts        # Журнал событий комнаты (курсор, буфер, ожидающие)
│   ├── admin.ts              # REST admin routes
│   ├── docx_parse.ts         # DOCX → вопросы (TS-порт convert_doc2json для хоста/сервера)
│   ├── docx_import.ts        # Импорт DOCX в банк (POST /admin/import-docx)
│   ├── server.ts             # Fastify init + bootstrap
│   └── client.html           # Клиент команды
├── scripts/
│   ├── smoke.mjs             # Смоук-тест по длинному опросу
│   ├── test_sessions.mjs     # История партий (юнит + HTTP)
│   ├── test_metrics.mjs      # Метрики /status, /metrics и [EVENT]
│   ├── test_migrations.mjs   # Старая questions_arch + import_answers.py ×2
│   ├── test_memojson.mjs     # Пакет memojson из JSON (юнит + HTTP)
│   ├── test_docx_parse.mjs   # DOCX-парсер docx_parse.ts (синтетические DOCX)
│   ├── test_docx_import.mjs  # Импорт DOCX в банк через /admin/import-docx (юнит + HTTP)
│   ├── lquiz.logrotate.example # Пример ротации файла лога
│   ├── convert_doc2json.py   # DOCX → JSON вопросов, см. docs/CONVERTER.md
│   └── convert_doc2json_ts.mjs # CLI поверх docx_parse.ts (тот же JSON)
├── docs/
│   ├── ARCHITECTURE.md     # This file
│   ├── API.md              # REST API reference
│   ├── MONITORING.md       # Prometheus, алерты, ротация логов
│   └── CONVERTER.md        # Конвертер DOCX → JSON (Python + TS-порт)
├── android/                # Android-приложения: app/ (клиент) и host/ (сервер на телефоне)
├── questions/
│   └── questions_BINGO_TG.json # Единственный пакет вопросов (213 вопросов)
├── .env.example            # Environment template
├── package.json            # Dependencies
├── tsconfig.json           # TypeScript config
├── hermes_chgk.db          # SQLite (создаётся при первом запуске)
├── dist/                   # Compiled output
└── node_modules/           # Dependencies
```

## Known Issues

Полный реестр с доказательствами и планом — [`KNOWN_ISSUES.md`](KNOWN_ISSUES.md).
Ниже — только то, что попадает в эту часть документа (устаревшие/узкие заметки).


| Issue | File | Description |
|-------|------|-------------|
| Повторный запуск комнаты | `questions_arch` | Архив по-прежнему хранит последнюю партию комнаты (ключ `game_id`+`question_no`), но история партий теперь не теряется: схема v7 (`game_sessions`, `game_session_questions`, `game_answers`, `session_history`, вьюхи) пишет каждую партию со своим `session_id`; `/admin/sessions`, `/admin/session/:id` |
---

# Часть II. LQUIZ — Architecture & Technical Design (весь проект)

> Актуализировано под реальный код проекта.

## Overview

Lightweight Multiplayer Quiz Engine — Node.js-based quiz game server with long-polling transport.

## Technical Stack

| Layer | Technology |
|-------|-----------|
| **Backend** | Node.js + Fastify 5 (TypeScript) |
| **Data Access** | SQLite (better-sqlite3, synchronous, zero-copy) |
| **Real-time** | Длинный опрос: висящий `GET /poll` + курсор `since` (без WS и SSE) |
| **Frontend** | Single-page HTML (vanilla JS + `fetch`) |
| **Dev** | tsx (TypeScript execution), tsc (build to dist/) |

## Database Schema

### 1. `questions` — Active question bank

| Column | Type | Description |
|--------|------|-------------|
| game_id | TEXT (PK) | Game identifier |
| question_id | INTEGER (PK) | Question sequence number |
| question_text | TEXT | Question content (HTML allowed) |
| correct_answer_id | TEXT | Accepted answer(s, comma-separated) |
| comment | TEXT | Commentary / answer |
| package_id | TEXT | Source package identifier |
| media_path | TEXT — картинка к вопросу, копия `question_bank.media_path` (2026-11-04) |
| media_kind | TEXT — `text` / `graphics` |
| media_desc | TEXT — описание картинки (уходит в `alt`) |

### 2. `match_answers` — Team submissions

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK AUTOINCREMENT | Unique row |
| game_id | TEXT | Game identifier |
| question_id | INTEGER | Question number |
| team_id | TEXT | Team name |
| team_answer | TEXT | Submitted answer |
| is_correct | BOOLEAN | Auto-set after round end |
| submitted_at | DATETIME | Timestamp |
| is_on_time | BOOLEAN | Answered within time limit |

**Constraint:** `UNIQUE(game_id, question_id, team_id)`

### 3. `leaderboard` — Per-team scores

| Column | Type | Description |
|--------|------|-------------|
| game_id | TEXT (PK) | Game identifier |
| team_id | TEXT (PK) | Team name |
| score | INTEGER | Running score |

### 4. `questions_arch` — архив показов

Одна строка = один показ вопроса в комнате. Ключ — `UNIQUE(game_id, question_no)`:
повторный запуск той же комнаты перезаписывает свои же строки, разные комнаты
не конфликтуют.

| Column | Type | Description |
|--------|------|-------------|
| id | INTEGER PK AUTOINCREMENT |
| game_id | TEXT — комната (`GAME_ID`); NULL у строк до миграции 2026-11-02 |
| question_no | INTEGER — номер показа в комнате (1..N), он же порядок игры |
| question_text | TEXT |
| correct_answer_id | TEXT |
| comment | TEXT |
| package_id | TEXT |
| source_file | TEXT — `question_bank` либо путь к JSON |
| media_path | TEXT — картинка к вопросу, если была (2026-11-04) |
| played_at | DATETIME — время последнего показа |
| created_at | DATETIME — время первой записи строки |

Чтение: `getArchivedQuestions(limit, offset, gameId?)`. С фильтром комнаты —
`question_no ASC`; без фильтра комнаты идут по времени последней игры, внутри
комнаты по номеру (`MAX(played_at) OVER (PARTITION BY game_id)`; без группировки
метки одной игры, разъехавшиеся на секунды, рвут список). `listArchivedSessions()`
отдаёт комнаты с количеством вопросов для переключателя на странице.

### 5. `question_bank` — источник колоды по умолчанию

Ключ — текст вопроса, а не `id` из JSON: `question_key` = `q_` + `sha1(normalize(текст))[:16]`,
`question_text_norm` уникален, поэтому один и тот же вопрос из разных пакетов не
дублируется.

| Column | Type | Description |
|--------|------|-------------|
| question_key | TEXT PK — `q_<sha1>` |
| question_text | TEXT |
| question_text_norm | TEXT UNIQUE — нормализованный текст |
| answer | TEXT — NULL/пусто разрешено, такой вопрос не играется |
| comment | TEXT |
| package_id | TEXT |
| source_file | TEXT |
| media_path | TEXT — `qsns_pics/<файл>` → URL `/media/<файл>`, `images/<файл>` → `/images/<файл>` |
| media_kind | TEXT — `text` / `graphics` (нужна картинка) |
| media_desc | TEXT |
| needs_media | INTEGER — `1` вопрос без картинки не понять, `0` текст самодостаточен, `NULL` не размечено |
| not_playable | INTEGER — `1` = помечен «не играть»: в колоду не попадает, из банка не удаляется |
| not_playable_reason | TEXT — почему снят с игры (для разбора) |
| created_at | DATETIME |

Вьюхи: `v_bank_playable` (играбельные: непустой `answer`, `not_playable = 0`,
и при `needs_media = 1` картинка указана) и `v_bank_missing_answer` (очередь на
заполнение ответа). Вьюхи пересоздаются на каждом старте (`DROP` + `CREATE`):
`CREATE VIEW IF NOT EXISTS` оставлял старую версию без учёта media и флага.

Колонки `media_*` добавляются миграцией `ensureBankMediaColumns()`, стоп-флаг —
`ensureBankPlayableFlag()`, ограничение `answer NOT NULL` снимается пересборкой
таблицы (`migrateBankAnswerNullable()`), раздатка из тегов в тексте —
`migrateInlineImagesToMedia()` (см. ниже).

**Чего вьюха не видит.** Существование файла картинки проверяет только
`loadBankDeck` (`mediaFileExists`): SQLite не умеет смотреть на диск. Поэтому
`v_bank_playable` может показать 2, а колода собраться из 1 — если у одного
вопроса `media_path` ведёт в несуществующий файл. В логе это видно строкой
`не в колоде: помечено «не играть» N, без файла картинки M`.
