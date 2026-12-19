#!/usr/bin/env node
// Собирает сервер LQUIZ в один ESM-файл для встраивания в Android-приложение
// (android/host). better-sqlite3 подменяется шимом на встроенном node:sqlite,
// потому что нативный аддон в APK не собрать.
//
// Запуск: node android/host/build_server.mjs [--out <файл>]

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdirSync, statSync, existsSync } from 'node:fs';
import esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
// Рабочий репозиторий: движок в improved/src. Публичная копия (publish/):
// движок лежит в корне — src/index.ts.
const engineRoot = existsSync(resolve(repoRoot, 'improved', 'src', 'index.ts'))
  ? resolve(repoRoot, 'improved')
  : repoRoot;
const shim = resolve(here, 'runtime', 'better_sqlite3_shim.cjs');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outfile = outIdx >= 0 && args[outIdx + 1]
  ? resolve(args[outIdx + 1])
  : resolve(here, 'build', 'server.mjs');

mkdirSync(dirname(outfile), { recursive: true });

const result = await esbuild.build({
  entryPoints: [resolve(engineRoot, 'src', 'index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  alias: { 'better-sqlite3': shim },
  banner: {
    js: "import { createRequire as __lqCreateRequire } from 'node:module';\nconst require = __lqCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
});

if (result.errors.length > 0) process.exit(1);
console.log(`server bundle: ${outfile} (${Math.round(statSync(outfile).size / 1024)} КБ)`);
