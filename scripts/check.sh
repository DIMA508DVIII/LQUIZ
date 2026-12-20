#!/usr/bin/env bash
# ===================================================================
#  scripts/check.sh — одна команда вместо CI
# ===================================================================
#
#  Что делает:
#    1. tsc --noEmit            (типы)
#    2. tsc                     (сборка в dist — проверяем, что собирается)
#    3. scripts/test_acceptance + scripts/test_polling (правила зачёта и транспорт)
#    4. копия рабочей БД        (sqlite3 .backup, WAL учитывается)
#    5. сервер на свободном порту с одноразовым ADMIN_TOKEN
#    6. scripts/smoke.mjs       (игровой цикл по длинному опросу)
#    7. гашение сервера и удаление временной БД
#
#  Запуск:  npm run check        (или: bash scripts/check.sh)
#  Код выхода 0 — всё зелёное; 1 — где-то упало (в логе видно, где).
#
#  БД и медиа не трогаются: играем на копии, оригинал открывается только
#  на чтение через .backup.
# ===================================================================
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

DB_REAL="${DB_FILE:-$REPO_ROOT/hermes_chgk.db}"
TMP_DB="$(mktemp /tmp/lquiz_check_XXXXXX.db)"
TMP_MEMOJSON="$(mktemp -d /tmp/lquiz_memojson_XXXXXX)"
PORT=""
SERVER_PID=""
FAILED=0

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null
    for _ in $(seq 1 20); do kill -0 "$SERVER_PID" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$SERVER_PID" 2>/dev/null
  fi
  rm -f "$TMP_DB" "$TMP_DB-wal" "$TMP_DB-shm"
  rm -rf "$TMP_MEMOJSON"
}
trap cleanup EXIT

step() { printf '\n\033[1m== %s ==\033[0m\n' "$1"; }
ok()   { printf '  ✅ %s\n' "$1"; }
bad()  { printf '  ❌ %s\n' "$1"; FAILED=1; }

# --- 1. типы ---------------------------------------------------------
step "типы (tsc --noEmit)"
if npm run --silent type-check; then ok "типы в порядке"; else bad "ошибки типов"; exit 1; fi

# --- 2. сборка -------------------------------------------------------
step "сборка (tsc → dist)"
if npm run --silent build; then ok "dist собран"; else bad "сборка упала"; exit 1; fi

# --- 3. копия БД -----------------------------------------------------
step "правила зачёта"
if npx tsx scripts/test_acceptance.mjs; then :; else bad "правила зачёта (зачёт/незачёт)"; fi

step "длинный опрос (юнит)"
if npx tsx scripts/test_polling.mjs; then :; else bad "юнит-тесты длинного опроса"; fi

step "опоздавший ответ (юнит)"
if npx tsx scripts/test_late_answer.mjs; then :; else bad "опоздавший ответ затирает вовремя данный"; fi

step "колода на старт игры"
if npx tsx scripts/test_deck_rotation.mjs; then :; else bad "колода не пересобирается на старт игры"; fi

step "комнаты и QR"
if npx tsx scripts/test_rooms.mjs; then :; else bad "комнаты: список/остановка/автозакрытие/QR"; fi

step "метрики (юнит)"
if npx tsx scripts/test_metrics.mjs; then :; else bad "метрики: счётчики запросов/429/ошибок/событий"; fi

step "история партий (юнит)"
if npx tsx scripts/test_sessions.mjs; then :; else bad "история партий: таблицы/счётчики/идемпотентность"; fi

step "миграции и import_answers (юнит)"
if npx tsx scripts/test_migrations.mjs; then :; else bad "миграция старой questions_arch / import_answers.py"; fi

step "DOCX-парсер (юнит)"
if npx tsx scripts/test_docx_parse.mjs; then :; else bad "DOCX-парсер (docx_parse.ts): форматы заголовков/меток, картинки, дубли id"; fi

step "memojson JSON-пакет (юнит)"
if npx tsx scripts/test_memojson.mjs; then :; else bad "memojson: импорт/замена пакета из JSON"; fi

step "DOCX-импорт в банк (юнит)"
if npx tsx scripts/test_docx_import.mjs; then :; else bad "DOCX-импорт: importDocxBuffer / замена пакета / ошибки"; fi

# Бот как параметр сервера (BOT=1) перед стартом зовёт `bot.mjs --check`.
# Проверяем оба исхода без модели: есть/нет — код выхода 0/3.
step "бот: проверка модели (--check)"
if BOT_MODEL=random node scripts/bot.mjs --check > /dev/null; then
  ok "BOT_MODEL=random → модель не нужна"
else
  bad "bot.mjs --check с random вернул ошибку"
fi
BOT_API=openai BOT_BASE_URL=http://127.0.0.1:1/v1 node scripts/bot.mjs --check > /dev/null 2>&1
if [ "$?" = "3" ]; then
  ok "мёртвый эндпоинт → код 3 (сервер продолжит без бота)"
else
  bad "нет модели, а --check вернул не 3"
fi

step "копия БД"
if [ -f "$DB_REAL" ]; then
  if sqlite3 "$DB_REAL" ".backup '$TMP_DB'"; then
    ok "$(basename "$DB_REAL") → копия $(du -h "$TMP_DB" | cut -f1)"
  else
    bad "не удалось скопировать БД"; exit 1
  fi
else
  # Публичная копия: рабочей базы нет, банк собираем из пакета (questions/).
  DECK="${START_DECK_DIR:-$REPO_ROOT/questions}"
  if [ -d "$DECK" ] && DB_FILE="$TMP_DB" npx tsx src/import_bank.ts "$DECK" > /dev/null 2>&1; then
    ok "базы нет — банк собран из $(basename "$DECK"): $(sqlite3 "$TMP_DB" 'select count(*) from question_bank;') вопросов"
  else
    bad "нет файла БД ($DB_REAL) и не удалось импортировать пакет из $DECK"; exit 1
  fi
fi

# --- 4. свободный порт и сервер -------------------------------------
step "сервер на копии"
for candidate in $(shuf -i 3210-3299); do
  if ! ss -ltn 2>/dev/null | grep -q ":$candidate "; then PORT="$candidate"; break; fi
done
if [ -z "$PORT" ]; then bad "не нашёл свободный порт в 3210–3299"; exit 1; fi

ADMIN_TOKEN="check$RANDOM$RANDOM"
GAME_ID="CHECK$RANDOM"

cat > "$TMP_MEMOJSON/questions_memojson.json" <<'EOF'
[
  {"id": 1, "text": "Какой город является столицей Франции и известен Эйфелевой башней?", "answer": "Париж"},
  {"id": 2, "text": "Какая река протекает через Египет и впадает в Средиземное море?", "answer": "Нил"}
]
EOF

DB_FILE="$TMP_DB" PORT="$PORT" HOST=127.0.0.1 \
ADMIN_TOKEN="$ADMIN_TOKEN" GAME_ID="$GAME_ID" \
MEMOJSON_FILE="$TMP_MEMOJSON/questions_memojson.json" \
TOTAL_QUESTIONS=3 ROUND_TIME_MS=3000 COOLDOWN_TIME_MS=500 PAUSE_AFTER_QUESTIONS=99 \
node dist/index.js > /tmp/lquiz_check_server.log 2>&1 &
SERVER_PID=$!

ready=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/status" > /dev/null 2>&1; then ready=1; break; fi
  kill -0 "$SERVER_PID" 2>/dev/null || break
  sleep 0.25
done
if [ "$ready" = "1" ]; then
  ok "порт $PORT, токен одноразовый"
else
  bad "сервер не поднялся — смотри /tmp/lquiz_check_server.log"
  tail -15 /tmp/lquiz_check_server.log
  exit 1
fi

# --- 5. смоук --------------------------------------------------------
step "смоук игрового цикла"
# DB_FILE обязателен: smoke сверяет ответы с банком той же БД, на которой
# играет сервер (в публичной копии рабочей базы нет — там своя, из пакета).
if ADMIN_TOKEN="$ADMIN_TOKEN" DB_FILE="$TMP_DB" node scripts/smoke.mjs "$PORT" "$GAME_ID" TeamA TeamB; then
  ok "смоук прошёл"
else
  bad "смоук упал"
  tail -15 /tmp/lquiz_check_server.log
fi

step "история партий (HTTP)"
if npx tsx scripts/test_sessions.mjs --http "$PORT" "$ADMIN_TOKEN"; then
  ok "история партий: /admin/sessions и состав партии после смоука"
else
  bad "история партий: /admin/sessions или состав партии"
fi

step "memojson JSON-пакет (HTTP)"
if npx tsx scripts/test_memojson.mjs --http "$PORT" "$ADMIN_TOKEN"; then
  ok "memojson: пакет в списке админки и старт игры из него"
else
  bad "memojson: пакет не появился в списке или не стартует"
fi

step "DOCX-импорт в банк (HTTP)"
if npx tsx scripts/test_docx_import.mjs --http "$PORT" "$ADMIN_TOKEN"; then
  ok "DOCX: кнопка в дашборде, /admin/import-docx, пакет стартует игру"
else
  bad "DOCX: импорт через админку не сработал"
fi

# --- 6. лимиты частоты ----------------------------------------------
step "лимит частоты на админке"
CODES=""
for _ in $(seq 1 70); do
  CODES="$CODES $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/dashboard")"
done
HITS=$(echo "$CODES" | tr ' ' '\n' | grep -c '^401$' || true)
LIMITED=$(echo "$CODES" | tr ' ' '\n' | grep -c '^429$' || true)
if [ "$LIMITED" -gt 0 ] && [ "$HITS" -ge 50 ]; then
  ok "70 запросов без токена: $HITS отказов по токену, $LIMITED по лимиту"
else
  bad "лимит не сработал: 200-х $HITS, 429-х $LIMITED"
fi

# --- 6b. метрики /status и события игры в логе -----------------------
step "метрики /status и события игры"
if npx tsx scripts/test_metrics.mjs --http "$PORT"; then
  ok "метрики /status: запросы, 429, ошибки, события игры"
else
  bad "метрики /status не сошлись"
fi
EVENTS_OK=1
for ev in GAME_STARTED NEW_QUESTION ANSWER SHOW_CORRECT_ANSWER SCORE GAME_OVER; do
  if ! grep -q "^\[EVENT\] $ev " /tmp/lquiz_check_server.log; then
    EVENTS_OK=0
    bad "в логе нет события [EVENT] $ev"
  fi
done
if [ "$EVENTS_OK" = "1" ]; then
  ok "события игры в логе: GAME_STARTED, NEW_QUESTION, ANSWER, SHOW_CORRECT_ANSWER, SCORE, GAME_OVER"
fi

# --- 7. версия схемы -------------------------------------------------
step "версия схемы"
VERSION=$(sqlite3 "$TMP_DB" "pragma user_version")
TABLES=$(sqlite3 "$TMP_DB" "select count(*) from sqlite_master where type='table'")
if [ "$VERSION" -ge 1 ]; then
  ok "user_version = $VERSION, таблиц $TABLES"
else
  bad "user_version = $VERSION (миграция не проставила версию)"
fi

printf '\n'
if [ "$FAILED" = "0" ]; then
  printf '\033[32m✅ ПРОВЕРКА ПРОЙДЕНА\033[0m\n'
  exit 0
fi
printf '\033[31m❌ ПРОВЕРКА НЕ ПРОЙДЕНА\033[0m\n'
exit 1
