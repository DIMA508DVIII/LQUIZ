// ===================================================================
//  paths.ts — корни проекта: движок в корне (publish) или в improved/
// ===================================================================

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Каталог движка: где лежат src/, package.json и hermes_chgk.db. */
export const MODULE_ROOT = resolve(__dirname, '..');

/**
 * Корень репозитория с общими каталогами (questions/, qstns/).
 * Рабочая копия: движок в improved/, корень на уровень выше.
 * Публичная копия: движок в корне репозитория.
 */
const parentRoot = resolve(__dirname, '..', '..');
export const REPO_ROOT = existsSync(join(parentRoot, 'improved', 'package.json'))
  ? parentRoot
  : MODULE_ROOT;

/** Каталог медиа (media_path хранится относительно него). */
export const QSTNS_ROOT = join(REPO_ROOT, 'qstns');
