// ===================================================================
//  answer_clean.ts — чистка и сравнение ответов (банк + игровой зачёт)
// ===================================================================
//  Один модуль для импорта/миграции БД и для скоринга: правила не должны
//  расходиться между сохранённым ответом и тем, что сравнивает сервер.
//
//  Что учитывается по реальным данным банка (3450 вопросов, 400 с ответом):
//   • 254 ответа кончатся точкой — «Бульдозерная выставка.» не совпадала
//     с вводом игрока без точки;
//   • 8 ответов несут «Зачёт: …» прямо в тексте — хвост уезжал в answer
//     вместо accepted_answers и делал вопрос незачитываемым;
//   • 27 ответов в кавычках, 39 с необязательными вставками в [скобках];
//   • HTML-сущности из выгрузок (&quot;, &#x27;) и звёздочки markdown.
// ===================================================================

const HTML_ENTITIES: Array<[RegExp, string]> = [
  [/&#x27;|&#39;|&apos;/gi, "'"],
  [/&quot;|&#34;/gi, '"'],
  [/&nbsp;/gi, ' '],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&amp;/gi, '&'],
];

function decodeEntities(value: string): string {
  let out = value;
  for (const [re, repl] of HTML_ENTITIES) out = out.replace(re, repl);
  return out;
}

const TRAILING_PUNCT = /[\s.!?…*]+$/;

/**
 * Нормализованная форма ответа для сравнения: регистр, ё→е, кавычки,
 * HTML-сущности, неразрывные пробелы, пробелы по краям/двойные, ведущее
 * «Ответ: », хвостовая пунктуация. Внутренняя пунктуация не трогается
 * («From .yu to .me», «45 градусов» — значимые).
 */
export function normalizeAnswer(value: unknown): string {
  let text = decodeEntities(String(value ?? ''))
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»„“”"'`´]/g, '')
    .replace(/[–—−]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^(?:ответ|answer)\s*[:\-]\s*/i, '');
  text = text.replace(TRAILING_PUNCT, '');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Варианты написания основного/зачётного ответа. Квадратные скобки в ЧГК —
 * необязательная часть («[Владимир Яковлевич] Ворошилов»): принимаем и без
 * скобок, и с их содержимым, и как написано.
 */
export function answerVariants(raw: unknown): string[] {
  const text = decodeEntities(String(raw ?? ''));
  const out = new Set<string>();
  const add = (v: string) => {
    if (v) out.add(v);
  };
  add(normalizeAnswer(text));
  if (/\[[^\]]*\]/.test(text)) {
    add(normalizeAnswer(text.replace(/\[[^\]]*\]/g, ' ')));
    add(normalizeAnswer(text.replace(/[\[\]]/g, ' ')));
  }
  return [...out];
}

/** Разбить сырой список по разделителю, сохраняя исходное написание частей.
 *  HTML-сущности раскодируются ДО разбиения: `&#x27;` содержит «;», и сплит
 *  по «;» разрывал один зачётный ответ на два («adrian&#x27» + «s»). */
export function rawAnswerParts(raw: unknown, sep: RegExp): string[] {
  return decodeEntities(String(raw ?? ''))
    .split(sep)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/**
 * Обрезать хвосты «Зачёт: …» и «Комментарий: …» от ответа и вернуть зачёт
 * отдельно. Берётся самый ранний из двух разделов; зачёт может идти до
 * комментария, но не наоборот.
 */
export function splitAnswerSections(raw: unknown): { main: string; zachet: string | null } {
  // NFC обязателен: в выгрузках «й» встречается разложенным («и» + U+0306),
  // иначе «Комментарий:» не ловится регулярным выражением.
  const text = decodeEntities(String(raw ?? '')).normalize('NFC');
  // \b в JS не работает для кириллицы (она не входит в \w): «Зачёт:» в начале
  // строки иначе не находился вовсе. Граница слова — «не буква» слева.
  const zMatch = /(?<![а-яёa-z])зач[её]т\s*:/i.exec(text);
  const cMatch = /(?<![а-яёa-z])комментари[йя]\s*:/i.exec(text);
  const positions = [zMatch?.index, cMatch?.index].filter(
    (n): n is number => typeof n === 'number'
  );
  const cutAt = positions.length ? Math.min(...positions) : text.length;

  let zachet: string | null = null;
  if (zMatch && zMatch.index === cutAt) {
    const rest = text.slice(zMatch.index + zMatch[0].length);
    const nextComment = /(?<![а-яёa-z])комментари[йя]\s*:/i.exec(rest);
    zachet = nextComment ? rest.slice(0, nextComment.index) : rest;
  }
  return { main: text.slice(0, cutAt), zachet };
}

/**
 * Чистка ответа для хранения в банке (не для сравнения): убирает
 * markdown-экранирование, неразрывные пробелы, хвостовые «***» и точку
 * (в ЧГК она — знак конца ответа, а не часть ответа).
 */
export function cleanStoredAnswer(raw: unknown): string {
  return decodeEntities(String(raw ?? ''))
    .replace(/\\u00a0/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\\([_*`#\[\]()~>+])/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim()
    .replace(/[\s*]+$/g, '')
    .replace(/\.+$/g, '')
    .replace(/[\s*]+$/g, '')
    .replace(/^[:\-\s]+/, '')
    .trim();
}

/**
 * «Зачёт: психотерапевт, психиатр.» → «психотерапевт; психиатр» —
 * в формате accepted_answers (список альтернатив через «;»).
 */
export function parseZachetList(rawTail: string | null): string | null {
  if (!rawTail) return null;
  const items = rawTail
    .split(/[,;\n]+/)
    .map((t) => cleanStoredAnswer(t))
    .filter((t) => t.length > 0 && !/^(точный ответ|по смыслу)$/i.test(t));
  const unique = [...new Set(items)];
  return unique.length ? unique.join('; ') : null;
}

/** Зачёт из текста ответа (для импорта и миграции). */
export function zachetFromAnswer(raw: unknown): string | null {
  return parseZachetList(splitAnswerSections(raw).zachet);
}

/** Только основной ответ, без хвостов «Зачёт:»/«Комментарий:» и точки. */
export function mainAnswerFrom(raw: unknown): string {
  return cleanStoredAnswer(splitAnswerSections(raw).main);
}
