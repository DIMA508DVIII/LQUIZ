// ===================================================================
//  docx_import.ts — импорт DOCX-пакета в банк вопросов «на лету»
// ===================================================================
//
//  Используется админ-роутом POST /admin/import-docx (кнопка в /dashboard
//  и будущая кнопка в host-APK): разбирает .docx через docx_parse.ts,
//  раскладывает картинки в qstns/qsns_pics (тот же каталог, что раздаёт
//  /media), пишет вопросы во временный questions_<PKG>.json и импортирует
//  его в question_bank через importQuestionsFromFiles(..., { replace: true })
//  (повторная загрузка пакета с тем же id заменяет его вопросы).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocx } from './docx_parse.js';
import { importQuestionsFromFiles, type FileImportStats } from './question_bank.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Каталог, который раздаёт /media (ровно как в db.ts/server.ts). */
function mediaDir(): string {
  return join(resolve(__dirname, '..', '..'), 'qstns', 'qsns_pics');
}

export interface DocxImportOptions {
  /** Явный id пакета; иначе транслитерируется из имени файла. */
  packageId?: string;
  /** Куда писать картинки (по умолчанию qstns/qsns_pics — каталог /media). */
  mediaDir?: string;
}

export interface DocxImportResult {
  ok: boolean;
  packageId: string;
  filename: string;
  questions: number;
  media: number;
  warnings: string[];
  stats: FileImportStats | null;
  error?: string;
}

const TRANSLIT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ў: 'u',
};

/** «Беларускае люстэрка 1.docx» → BELARUSKAE_LYUSTERKA_1; только [A-Z0-9_]. */
export function slugifyPackageName(raw: string): string {
  const base = String(raw ?? '')
    .replace(/\.(?:docx|doc)$/i, '')
    .replace(/^questions_?/i, '');
  const translit = base
    .toLowerCase()
    .split('')
    .map((ch) => TRANSLIT[ch] ?? ch)
    .join('');
  return translit
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function packageIdFromDocxFilename(filename: string): string {
  return slugifyPackageName(filename) || 'DOCX_PACKAGE';
}

/** Оставляет только безопасное имя файла (без каталогов и ..). */
export function sanitizeFileName(raw: string): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() ?? '';
  return base.replace(/[^\p{L}\p{N}._ ()+-]+/gu, '_').slice(0, 120) || 'package.docx';
}

/**
 * Разобрать DOCX и импортировать вопросы в банк.
 * Бросает исключение только на нечитаемом файле (это не ZIP/DOCX).
 */
export function importDocxBuffer(
  buffer: Buffer,
  filename: string,
  options: DocxImportOptions = {}
): DocxImportResult {
  const cleanName = sanitizeFileName(filename);
  const packageId =
    (options.packageId ? slugifyPackageName(options.packageId) : '') ||
    packageIdFromDocxFilename(cleanName);
  if (!/^[A-Z0-9_]{1,64}$/.test(packageId)) {
    throw new Error('Недопустимый id пакета (допустимы A-Z, 0-9, _; до 64 символов)');
  }

  const parsed = parseDocx(buffer);
  if (parsed.questions.length === 0) {
    return {
      ok: false,
      packageId,
      filename: cleanName,
      questions: 0,
      media: 0,
      warnings: parsed.warnings,
      stats: null,
      error: 'в DOCX не найдено ни одного вопроса — проверьте разметку пакета',
    };
  }

  // Картинки-раздатки — в тот же каталог, который раздаётся как /media.
  let written = 0;
  if (parsed.media.length > 0) {
    const dir = options.mediaDir || mediaDir();
    mkdirSync(dir, { recursive: true });
    for (const m of parsed.media) {
      const target = join(dir, m.fileName);
      if (!existsSync(target) || !readFileSync(target).equals(m.data)) {
        writeFileSync(target, m.data);
      }
      written++;
    }
  }

  // Временный JSON + импорт с заменой вопросов этого пакета.
  const tmpDir = mkdtempSync(join(tmpdir(), 'lquiz-docx-'));
  let stats: FileImportStats | null = null;
  try {
    const jsonFile = `questions_${packageId}.json`;
    writeFileSync(join(tmpDir, jsonFile), JSON.stringify(parsed.questions), 'utf8');
    const all = importQuestionsFromFiles(tmpDir, { file: jsonFile, packageId, replace: true });
    stats = all[0] ?? null;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  if (!stats || stats.errors.length > 0) {
    return {
      ok: false,
      packageId,
      filename: cleanName,
      questions: parsed.questions.length,
      media: written,
      warnings: parsed.warnings,
      stats,
      error: stats?.errors.join('; ') || 'импорт не дал результата',
    };
  }

  return {
    ok: true,
    packageId,
    filename: cleanName,
    questions: parsed.questions.length,
    media: written,
    warnings: parsed.warnings,
    stats,
  };
}
