#!/usr/bin/env bash
# Устанавливает git-хуки проекта. Запуск из improved/: bash scripts/install-hooks.sh
set -eu
REPO_ROOT="$(git rev-parse --show-toplevel)"
HOOKS_DIR="$REPO_ROOT/.git/hooks"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/git-hooks"

mkdir -p "$HOOKS_DIR"
for hook in "$SRC"/*; do
  name="$(basename "$hook")"
  cp "$hook" "$HOOKS_DIR/$name"
  chmod +x "$HOOKS_DIR/$name"
  printf 'установлен %s\n' "$HOOKS_DIR/$name"
done

printf '\nГотово. Отключить разово: git push --no-verify\n'
