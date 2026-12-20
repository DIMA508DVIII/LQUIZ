# LQUIZ — движок квиза, Android-приложения и пакет BINGO TG

Сервер командных викторин: длинный опрос вместо WebSocket, админ-панель, комнаты
с QR-подключением, выбор пакета, SQLite, импорт вопросов из пакетов. Плюс два
Android-приложения: клиент команды и сервер-хост на телефоне. В репозитории —
работающий движок и **только один пакет вопросов** — `questions/questions_BINGO_TG.json`
(213 вопросов, 264 КБ, из разборов Telegram-канала CHGK «BINGO»).

```
src/          движок (TypeScript, Fastify)
scripts/      старт, смоук, бот, проверки
questions/    только пакет BINGO TG (questions_BINGO_TG.json)
android/      Android-приложения: app/ (клиент, WebView) и host/ (сервер на телефоне)
docs/         архитектура, API, известные проблемы, бэклог
```

## Требования

- Node.js >= 18 (`engines` в `package.json`; проверено на v26.7.0)
- `better-sqlite3` ставится prebuilt-бинарником — компилятор не нужен

Если в окружении `NODE_ENV=production`, npm пропускает devDependencies: ставьте
`npm ci --include=dev`, иначе не будет `typescript` и `tsx`.

## Быстрый старт

```bash
npm ci --include=dev
npm start
```

`npm start` собирает `dist/`, при пустом банке импортирует колоду из `questions/`
и поднимает сервер на `http://localhost:3000`:

| Что | Адрес |
|---|---|
| клиент команды | `http://localhost:3000/?gameId=GM1&team=ИмяКоманды` |
| админ-панель | `http://localhost:3000/dashboard?admin_token=<TOKEN>` |
| статус | `http://localhost:3000/status` |

`ADMIN_TOKEN` печатается при старте; если не задан — генерируется каждый запуск.

Другие команды:

```bash
npm run dev                       # tsx, без сборки
npm run import-bank -- questions  # только импорт пакета в базу
npm run smoke -- 3000 GM1 TOKEN   # смоук: игра от старта до GAME_OVER
npm run check                     # полная проверка: транспорт, бот, смоук, схема БД
```

## Настройка

Приоритет: аргументы командной строки → `.env` → значения по умолчанию.

| Переменная | Что задаёт | По умолчанию |
|---|---|---|
| `PORT` | порт | `3000` |
| `HOST` | адрес прослушивания | `0.0.0.0` |
| `TOTAL_QUESTIONS` | вопросов в партии | `36` |
| `ROUND_TIME_MS` | время раунда | `30000` |
| `COOLDOWN_TIME_MS` | пауза между раундами | `3000` |
| `POINTS_PER_CORRECT` | очки за верный ответ | `10` |
| `ADMIN_TOKEN` | токен админки | генерируется |
| `GAME_ID` | комната по умолчанию | `GM1` |
| `DB_FILE` | файл базы SQLite | `hermes_chgk.db` |
| `START_DECK_DIR` | откуда брать пакет при первом старте | `questions/` |
| `START_SKIP_IMPORT` | `1` — не импортировать пакет | — |
| `QUESTIONS_FILE` | JSON-файл вместо банка в SQLite | — |
| `BOT` | `1` — поднять бота-команду вместе с сервером | `0` |

Те же значения принимаются позиционными аргументами:
`node dist/index.js PORT HOST TOTAL_QUESTIONS ROUND_TIME_MS COOLDOWN_TIME_MS POINTS
ADMIN_TOKEN QUESTIONS_FILE GAME_ID …` — полный список в `docs/`.

## Android-приложения (`android/`)

- **`android/app`** — клиент команды: WebView вокруг `client.html` с сервера
  (адрес сервера, комната, команда; «Открыть в браузере», «Вставить ссылку из
  буфера»), `com.lquiz.mobile`, без ботов, APK ~29 КБ.
- **`android/host`** — сервер LQUIZ на телефоне: встроенный Node.js 24.24
  (Termux arm64), бандл `server.mjs` из этого же движка, `better-sqlite3` заменён
  шимом на `node:sqlite`, в APK — БД, собранная из `questions/questions_BINGO_TG.json`,
  и медиа играбельных вопросов (в BINGO TG их нет). На экране: порт, число вопросов,
  **время раунда («Раунд, с»)**, комната, токен, QR/ссылка для игроков, список
  комнат со стартом/остановкой, админка внутри приложения, лог. `com.lquiz.host`,
  arm64-v8a, ~38 МБ.

Сборка (нужны JDK 17+ с `jlink`, Android SDK, `patchelf`, `sqlite3`, `dpkg-deb`;
один раз `npm ci --include=dev` в корне — esbuild и tsx для бандла/БД):

```bash
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64   # путь к JDK
export ANDROID_HOME=/opt/android-sdk
bash android/host/build_runtime.sh                     # Node+бандл+БД BINGO TG → assets/jniLibs
cd android && ./gradlew :app:assembleRelease :host:assembleRelease
# → app/build/outputs/apk/release/app-release.apk (~29 КБ)
# → host/build/outputs/apk/release/host-release.apk (~38 МБ)
```

Подробности (OnePlus/фон, Wi-Fi/hotspot, adb, ограничения) — в `android/README.md`.
В публичной копии движок лежит в корне (`src/`, `questions/`), а не в `improved/`;
`build_server.mjs` и `build_runtime.sh` поддерживают оба варианта и при отсутствии
рабочей БД собирают её из `questions/` (только BINGO TG).

## Конвертер DOCX → JSON (`scripts/convert_doc2json.py`)

Скрипт на основе прежнего `convert_balkan.py`, но читает сам Word-файл `.docx`
(стандартная библиотека Python 3, без `python-docx`). Пример — пакет
«Балканский (а)синхрон» (`Turnir Balkan-2.docx`):

```bash
python3 scripts/convert_doc2json.py "/mnt/g/4GK/Turnir Balkan-2.docx" \
    -o questions_BALKAN_2.json --media-dir qstns/qsns_pics
```

- разбирает блоки «Вопрос N» (Ответ/Ответы, Зачёт/Зачет, Комментарий,
  Источник/Источники, Автор), заголовки туров («Тур 2», «Редактор», «Тестеры»)
  в вопросы не попадают;
- картинки-раздатки из `word/media` сохраняет в `qstns/qsns_pics/inline_<sha1>.<ext>`
  и прописывает в JSON поля `image`/`media_kind`/`needs_media` (обёртка
  «Раздаточный материал» снимается, подпись остаётся) — файл сразу импортируется
  `npm run import-bank -- <каталог>`; флаг `--embed-images` встраивает картинки
  в текст как `data:image/...;base64` (старый формат);
- `Зачёт:` остаётся в `answer` отдельной строкой — движок переносит его в
  `accepted_answers`;
- на `Turnir Balkan-2.docx`: 36 вопросов (id 1..36), 5 картинок-раздаток
  (плюс иллюстрация в комментарии вопроса 14 в обычном режиме пропускается).
  В публичной копии по-прежнему лежит только пакет BINGO TG; конвертер
  предназначен для генерации других пакетов в рабочую копию.

Полное описание аргументов, разбора и ограничений — в [`docs/CONVERTER.md`](docs/CONVERTER.md).

Тот же разбор есть на TypeScript (`src/docx_parse.ts`, без зависимостей) — для импорта
прямо из админки и с телефона в host-APK:

- `POST /admin/import-docx?admin_token=…&filename=Имя.docx[&package=ID]` (тело — байты
  `.docx`, `Content-Type: application/octet-stream`, до 50 МБ): парсит пакет, кладёт
  картинки в `qstns/qsns_pics`, импортирует вопросы в банк с заменой пакета с тем же id;
- в `/dashboard` — карточка «📄 Импорт пакета из DOCX» (выбор файла + необязательный ID
  пакета), работает и в Android-админке (`AdminActivity`);
- в host-APK — кнопка «📄 Импорт DOCX-пакета с телефона» (системный выбор файла, без
  разрешений на хранилище);
- CLI для настольной проверки: `npx tsx scripts/convert_doc2json_ts.mjs <docx> -o questions_<PKG>.json`;
- тесты — `scripts/test_docx_parse.mjs` и `scripts/test_docx_import.mjs` в `npm run check`.

## Вопросы

В публичной копии намеренно только один пакет: `questions/questions_BINGO_TG.json` —
213 вопросов, все с ответами; после импорта в чистый банк — 213 играбельных;
остальные пакеты в публичную версию не входят):

| Поле | Что это |
|---|---|
| `id` | номер внутри пакета |
| `text` | текст вопроса с ремарками чтецу |
| `answer` | зачётный ответ в том виде, в каком он принимается |
| `commentary` | разбор и источники (есть у 209 из 213) |
| `author` | автор вопроса |
| `tournament` | турнир/пакет, если известен |
| `sourceUrl` | ссылка на публикацию разбора |

Медиа в пакете нет — только текст. Свой пакет: положить файл `questions_*.json`
в каталог и указать `START_DECK_DIR=этот_каталог npm start` (или
`npm run import-bank -- этот_каталог`). Имя файла обязано начинаться с `questions` —
импортёр берёт только `questions*.json`, иначе «файлов обработано: 0» и пустой банк.
Повторный импорт дублей не создаёт: ключ вопроса — sha1 нормализованного текста.

Две модели колоды: банк в SQLite (по умолчанию, с ротацией по сыгранности — вопросы
без истории идут первыми) и явный JSON-файл через `QUESTIONS_FILE`.

## Бот-команда

`BOT=1 npm start` поднимает вместе с сервером команду-бота (`scripts/bot.mjs`),
которая играет по тому же HTTP-транспорту, что живой игрок. Нужна локальная модель
с OpenAI-совместимым API:

```bash
BOT=1 BOT_MODEL=ornith9 BOT_BASE_URL=http://127.0.0.1:18085/v1 npm start
```

Нет модели или сервера — сервер всё равно стартует, причина в логе:
`⚠️ [BOT] BOT=1, но бот не стартует: …`. Промпт: `BOT_PROMPT=basic|strict|fewshot|cot`
(универсальный — `strict`); `node scripts/bot.mjs --check` проверяет доступность модели.

## Проверка

```bash
npm run check
```

17 проверок транспорта длинного опроса, два прогона `bot.mjs --check` (модель есть /
модели нет), смоук-игра с подсчётом очков, лимит частоты на админке, версия схемы БД.

## Структура

```
src/index.ts          вход
src/server.ts         HTTP-роуты, комнаты, статика
src/poll.ts           длинный опрос — единственный транспорт
src/game.ts           раунды, ответы, очки
src/db.ts             SQLite: схема, миграции
src/question_bank.ts  банк вопросов и импорт пакетов
src/docx_parse.ts     DOCX → вопросы (TS-порт конвертера)
src/docx_import.ts    импорт DOCX в банк (POST /admin/import-docx)
src/bot_runner.ts     старт бота дочерним процессом
android/              Android-приложения (app — клиент, host — сервер на телефоне)
scripts/start.mjs     сборка + импорт колоды + сервер
scripts/bot.mjs       бот-игрок (LLM по HTTP)
scripts/convert_doc2json.py  DOCX (Balkan-2 и др.) → JSON вопросов
scripts/convert_doc2json_ts.mjs  то же на TS (docx_parse.ts)
scripts/check.sh      проверки
.github/workflows/check.yml  CI: npm run check на push/PR
scripts/lquiz.logrotate.example  пример ротации файла лога
docs/CONVERTER.md     описание конвертера DOCX → JSON
docs/MONITORING.md    Prometheus, алерты, ротация логов
docs/                 API, архитектура, известные проблемы, бэклог
```

## Права на вопросы

Вопросы — из открытых разборов турниров и канала BINGO; права принадлежат авторам и
редакторам пакетов. Автор указан в каждом вопросе (`author`), ссылка на разбор — в
`sourceUrl`. Пакет — для игры и обучения, не для перепродажи.

## Обновление пакета

JSON — снимок на ноябрь 2026, собранный из первичных публикаций (по одной на разбор).
Новые выпуски добавляются отдельным файлом `questions_*.json` в `questions/`;
история изменений — в `git log`.
