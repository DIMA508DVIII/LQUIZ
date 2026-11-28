// ===================================================================
//  question_key.ts — стабильный ключ вопроса, вычисляемый по тексту
// ===================================================================
//
//  Ключ не зависит ни от id в исходном JSON, ни от порядка файлов:
//  один и тот же текст в разных пакетах даёт один и тот же ключ,
//  поэтому импорт в банк идемпотентен, а дубликаты не размножаются.

import crypto from 'crypto';

/** Нормализация текста: NFC, ё→е, единые кавычки/тире, схлопывание пробелов, lower. */
export function normalizeText(input: string): string {
  return String(input ?? '')
    .normalize('NFC')
    .replace(/ё/g, 'е')
    .replace(/Ё/g, 'Е')
    .replace(/[«»„“”'`]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Ключ вопроса: `q_` + первые 16 hex символов sha1 от нормализованного текста. */
export function questionKey(text: string): string {
  const hash = crypto.createHash('sha1').update(normalizeText(text), 'utf8').digest('hex');
  return `q_${hash.slice(0, 16)}`;
}
