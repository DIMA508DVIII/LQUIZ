# LQUIZ — известные проблемы и принятые решения

Реестр открытых вопросов и заметок по эксплуатации. Порядок — по цене
последствий, а не по сложности.

---

## Картинки к вопросам (media)

**Статус: работает.** Цепочка собрана: `question_bank.media_*` → `questions.media_*`
→ `mediaUrl`/`mediaDesc` в `NEW_QUESTION`/`GAME_STATE` → `<img>` в клиенте →
колонка «Фото» в архиве админки. Подробности — `docs/ARCHITECTURE.md` →
«Картинка к вопросу (media)».

Что учесть при работе с медиа:

- файлы с `#` в имени через `/media` и `/images` не отдаются
  (`@fastify/static` декодирует путь через `decodeURI`, а `#` сырым в пути
  отправить нельзя) — такой файл лучше переименовать;
- `v_bank_playable` не проверяет существование файла картинки (SQLite не видит
  диск) — это делает `loadBankDeck`. Расхождение «вьюха 2 / колода 1» законно,
  в логе есть строка `без файла картинки N`;
- картинка-раздатка внутри текста вопроса (`<img src="/images/…">`) вынимается
  в `media_path` при импорте и миграцией `migrateInlineImagesToMedia`, потому
  что клиент рендерит текст через `textContent` (защита от XSS);
- вопросы с `needs_media = 1` без картинки и с флагом `not_playable = 1` в
  колоду не попадают.

## Тесты и CI

**Статус: есть.** `npm run check` (`scripts/check.sh`) гоняет:
`tsc --noEmit` → `tsc` → `test_acceptance.mjs` (правила зачёта/незачёта) →
`test_polling.mjs` (длинный опрос) → `test_late_answer.mjs` → `test_deck_rotation.mjs` →
`test_rooms.mjs` (комнаты/остановка/автослив/QR/выбор пакета) → `test_metrics.mjs`
(метрики `/status`, `/metrics` и `[EVENT]`) → `test_sessions.mjs` (история партий) →
`test_migrations.mjs` → `test_docx_parse.mjs` → `test_memojson.mjs` →
`test_docx_import.mjs` → `bot.mjs --check` (оба исхода без модели) → смоук
игрового цикла → лимит частоты и версию схемы БД. При отсутствии рабочей БД
(чистый клон) копия банка собирается из `questions/`.

`.github/workflows/check.yml` запускает это на push в `main`, pull_request и
workflow_dispatch (Node 22, `npm ci --include=dev`, sqlite3 CLI при
необходимости).

## Процесс: версии схемы, rate limiting, метрики

- **Версии схемы.** `SCHEMA_VERSION` + `PRAGMA user_version` + журнал
  `schema_migrations(version, name, applied_at)`. Если `user_version > SCHEMA_VERSION`,
  старт прерывается: «база новее кода: схема N, код знает M».
- **Лимит частоты.** `src/rate_limit.ts` — счётчик с фиксированным окном в
  памяти процесса. Панели 60/мин на IP, мутации 10/мин, `429` +
  `Retry-After` + `X-RateLimit-Remaining`. Лимит проверяется до токена,
  поэтому перебор токена ограничен. Токен сравнивается через `timingSafeEqual`.
- **Метрики.** `GET /status` отдаёт `metrics`: `requests.total`/`byStatus`/`byClass`,
  `rateLimited` (429), `clientErrors` (4xx), `errors` (5xx), `game` (старты,
  вопросы, ответы, зачёт, остановки комнат), `startedAt`/`uptimeSec`;
  `GET /metrics` отдаёт те же счётчики в формате Prometheus 0.0.4 (`lquiz_*`).
  События игры пишутся в stdout строками `[EVENT] NAME {json}`. Примеры
  scrape-конфига, алертов и ротации логов — `docs/MONITORING.md` и
  `scripts/lquiz.logrotate.example`.

---

## Сознательно принято (не баг)

- **Админ-токен в query-строке** (`?admin_token=…`) — принято для удобства
  тестирования. Учесть при публикации наружу: токен попадает в логи Fastify
  (`"url":"/admin/questions-arch?admin_token=…"`), в историю браузера и в
  `Referer`. Перед внешним доступом заменить на заголовок `Authorization`
  или cookie.

## Закрыто

| дата | проблема | решение |
|---|---|---|
| 2026-11-02 | Архив вопросов выводился не в порядке игры | Схема «строка = показ»: `UNIQUE(game_id, question_no)`, `played_at`, сортировка по комнате и номеру |
| 2026-11-02 | Комната по умолчанию была безымянной (`GM1`) даже когда грузился понятный пакет | В JSON-режиме `GAME_ID` по умолчанию = имя пакета (`GAME_ID_EXPLICIT`), явно заданный не переопределяется |
| 2026-11-02 | `PACKAGE_ID` был захардкожен — любой JSON архивировался под чужим пакетом | Пакет берётся из имени файла (`packageIdForFile`) |
| 2026-11-02 | Каждая игра получала одну и ту же колоду | Колода собирается по сыгранности: сначала не игранные ни разу, затем самые давние; перемешивание с сидом комнаты |
| 2026-11-02 | Старт игры без авторизации — любой игрок мог перезапустить турнир | Нужен `admin_token`; повторный старт чаще раза в 3 с гасится |
| 2026-11-02 | Клиент подставлял текст вопроса в `innerHTML` | `showQuestion()` строит DOM через `textContent`, `esc()` для ответа, комментария и лидерборда |
| 2026-11-04 | Вопросы с раздаткой-тегом в тексте показывали игроку HTML вместо картинки | `extractInlineMedia()` вынимает `src` в `media_path` (импорт + миграция), `mediaUrlFor` оставляет `@ ,` сырыми под `decodeURI`; стоп-флаг `not_playable` и проверка `mediaFileExists` в `loadBankDeck` |
| 2026-11-04 | Картинка к вопросу не доходила до игрока | Колонки `media_*` в `questions` + миграции, `mediaUrl`/`mediaDesc` в `NEW_QUESTION`/`GAME_STATE`, `<img>` в клиенте, «Фото» в архиве |
| 2026-11-28 | WebSocket-транспорт заменён длинным опросом | `GET /poll` с курсором `since`, действия — `POST /ready`, `/answer`, `/start` |
| 2026-12-19 | Переигровка комнаты стирала историю прошлых партий | Схема v7: `game_sessions`, `game_session_questions`, `game_answers`, `session_history`; `/admin/sessions`, `/admin/session/:id` |
