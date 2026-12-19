#!/usr/bin/env bash
# ===================================================================
#  android/host/build_runtime.sh — подготовка Android-хоста LQUIZ
# ===================================================================
# Собирает всё, что кладётся в APK-сервер:
#   1. встроенный Node.js (Termux-сборка под arm64) + его .so → jniLibs;
#   2. серверный бандл improved/ (esbuild, один ESM-файл, SQLite через
#      node:sqlite-шим вместо better-sqlite3) → assets/server/server.mjs;
#   3. client.html, рабочую БД банка и медиа играбельных вопросов → assets.
#
# Запуск (из любой папки):  bash android/host/build_runtime.sh
# Требуется: patchelf, sqlite3, node (для esbuild), curl, dpkg-deb, xz.
# ===================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$HERE/.." && pwd)"
REPO_ROOT="$(cd "$ANDROID_DIR/.." && pwd)"
# Рабочий репозиторий: движок в improved/. Публичная копия (publish/):
# движок и questions/ лежат в корне.
IMPROVED="$REPO_ROOT/improved"
[ -f "$IMPROVED/src/index.ts" ] || IMPROVED="$REPO_ROOT"
CACHE="$HERE/.cache"
ASSETS="$HERE/src/main/assets"
JNI="$HERE/src/main/jniLibs/arm64-v8a"
BASE_URL="https://packages-cf.termux.dev/apt/termux-main/pool/main"

command -v patchelf >/dev/null || { echo "❌ нужен patchelf (apt install patchelf)"; exit 1; }
command -v sqlite3 >/dev/null || { echo "❌ нужен sqlite3"; exit 1; }
command -v node >/dev/null || { echo "❌ нужен node"; exit 1; }
command -v dpkg-deb >/dev/null || { echo "❌ нужен dpkg-deb"; exit 1; }

mkdir -p "$CACHE" "$ASSETS/server" "$JNI" "$ASSETS/qstns/images" "$ASSETS/qstns/qsns_pics"

# --- 1. Node.js + библиотеки из Termux -------------------------------
echo "== runtime: Node.js (Termux, arm64)"
DEBS=(
  "node.deb|$BASE_URL/n/nodejs-lts/nodejs-lts_24.24.0-1_aarch64.deb"
  "zlib.deb|$BASE_URL/z/zlib/zlib_1.4_aarch64.deb"
  "cares.deb|$BASE_URL/c/c-ares/c-ares_1.34.9_aarch64.deb"
  "libsqlite.deb|$BASE_URL/libs/libsqlite/libsqlite_3.55.0_aarch64.deb"
  "openssl.deb|$BASE_URL/o/openssl/openssl_1%3A4.1.1_aarch64.deb"
  "icu.deb|$BASE_URL/libi/libicu/libicu_79.1_aarch64.deb"
  "cxx.deb|$BASE_URL/libc/libc%2B%2B/libc%2B%2B_30_aarch64.deb"
)
for item in "${DEBS[@]}"; do
  name="${item%%|*}"; url="${item#*|}"
  if [ ! -f "$CACHE/$name" ]; then
    echo "  скачиваю $name"
    curl -fsSL -o "$CACHE/$name" "$url"
  fi
done

EXTRACT="$CACHE/extracted"
if [ ! -f "$EXTRACT/.done" ]; then
  rm -rf "$EXTRACT"; mkdir -p "$EXTRACT"
  for item in "${DEBS[@]}"; do
    name="${item%%|*}"
    dpkg-deb -x "$CACHE/$name" "$EXTRACT"
  done
  touch "$EXTRACT/.done"
fi
PREFIX="$EXTRACT/data/data/com.termux/files/usr"

rm -f "$JNI"/*.so
cp "$PREFIX/bin/node" "$JNI/liblquiznode.so"
cp "$PREFIX/lib/libc++_shared.so" "$JNI/"
cp "$PREFIX/lib/libcares.so" "$JNI/"
cp "$PREFIX/lib/libsqlite3.so.3.55.0" "$JNI/libsqlite3.so"
cp "$PREFIX/lib/libz.so.1.4" "$JNI/libz.so"
cp "$PREFIX/lib/libcrypto.so.4" "$JNI/libcrypto.so"
cp "$PREFIX/lib/libssl.so.4" "$JNI/libssl.so"
cp "$PREFIX/lib/libicui18n.so.79.1" "$JNI/libicui18n.so"
cp "$PREFIX/lib/libicuuc.so.79.1" "$JNI/libicuuc.so"
cp "$PREFIX/lib/libicudata.so.79.1" "$JNI/libicudata.so"
chmod 644 "$JNI"/*.so

# Android упаковывает только lib*.so; версии в именах убираем и правим SONAME/NEEDED.
patchelf --replace-needed libz.so.1 libz.so \
         --replace-needed libcrypto.so.4 libcrypto.so \
         --replace-needed libssl.so.4 libssl.so \
         --replace-needed libicui18n.so.79 libicui18n.so \
         --replace-needed libicuuc.so.79 libicuuc.so \
         --remove-rpath "$JNI/liblquiznode.so"
patchelf --set-soname libz.so --remove-rpath "$JNI/libz.so"
patchelf --set-soname libcrypto.so --remove-rpath "$JNI/libcrypto.so"
patchelf --set-soname libssl.so --replace-needed libcrypto.so.4 libcrypto.so --remove-rpath "$JNI/libssl.so"
patchelf --set-soname libicui18n.so --replace-needed libicuuc.so.79 libicuuc.so --remove-rpath "$JNI/libicui18n.so"
patchelf --set-soname libicuuc.so --replace-needed libicudata.so.79 libicudata.so --remove-rpath "$JNI/libicuuc.so"
patchelf --set-soname libicudata.so --remove-rpath "$JNI/libicudata.so"
patchelf --replace-needed libz.so.1 libz.so --remove-rpath "$JNI/libsqlite3.so"
patchelf --remove-rpath "$JNI/libc++_shared.so" "$JNI/libcares.so" 2>/dev/null || true
echo "  jniLibs: $(du -sh "$JNI" | cut -f1)"

# --- 2. Серверный бандл + клиент -------------------------------------
echo "== server bundle"
node "$HERE/build_server.mjs" --out "$ASSETS/server/server.mjs" >/dev/null
cp "$IMPROVED/src/client.html" "$ASSETS/server/client.html"

# --- 3. БД и медиа играбельных вопросов ------------------------------
echo "== assets: БД и медиа"
DB_SRC="$IMPROVED/hermes_chgk.db"
if [ -f "$DB_SRC" ]; then
  echo "  БД: $DB_SRC"
else
  # Публичная копия: рабочей БД нет, собираем банк из questions/ (BINGO TG).
  DB_SRC="$CACHE/hermes_chgk.build.db"
  rm -f "$DB_SRC" "$DB_SRC-wal" "$DB_SRC-shm"
  echo "  БД: рабочей нет, собираю банк из $IMPROVED/questions"
  ( cd "$IMPROVED" && DB_FILE="$DB_SRC" npx tsx src/import_bank.ts "$IMPROVED/questions" >/dev/null )
fi
cp "$DB_SRC" "$ASSETS/hermes_chgk.db"

MEDIA_LIST="$(sqlite3 "$DB_SRC" \
  "SELECT DISTINCT media_path FROM v_bank_playable WHERE media_path IS NOT NULL AND media_path <> '';")"
rm -f "$ASSETS/qstns/images/"* "$ASSETS/qstns/qsns_pics/"*
while IFS= read -r rel; do
  [ -z "$rel" ] && continue
  case "$rel" in
    images/*)      src="$REPO_ROOT/qstns/$rel";      dst="$ASSETS/qstns/$rel" ;;
    qsns_pics/*)   src="$REPO_ROOT/qstns/$rel";      dst="$ASSETS/qstns/$rel" ;;
    *)             echo "  ⚠️ неизвестный media_path: $rel"; continue ;;
  esac
  if [ -f "$src" ]; then
    cp "$src" "$dst"
  else
    echo "  ⚠️ файл не найден: $src"
  fi
done <<< "$MEDIA_LIST"
echo "  медиа: $(find "$ASSETS/qstns" -type f | wc -l) файл(ов), $(du -sh "$ASSETS/qstns" | cut -f1)"

echo "✅ runtime готов:"
echo "   assets: $(du -sh "$ASSETS" | cut -f1)  (server.mjs $(du -h "$ASSETS/server/server.mjs" | cut -f1), БД $(du -h "$ASSETS/hermes_chgk.db" | cut -f1))"
echo "   jniLibs: $(du -sh "$JNI" | cut -f1)"
