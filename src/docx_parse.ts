// ===================================================================
//  docx_parse.ts — разбор DOCX-пакета ЧГК в вопросы LQUIZ (TS-порт)
// ===================================================================
//
//  Порт improved/scripts/convert_doc2json.py на TypeScript без внешних
//  зависимостей: ZIP читается через node:zlib (inflateRawSync), XML
//  разбирается лёгким токенайзером. Нужен для импорта DOCX с телефона
//  (host-APK: встроенный Node.js), где Python-скрипта нет.
//
//  Что делает:
//    * заголовки вопросов: «Вопрос N.» / «Вопрос №N.» / «Вопрос N:»
//      (текст может идти в том же абзаце или на следующей строке) и
//      числовая нумерация «N. текст» / «N)» / «N.» отдельным абзацем;
//      числовая принимается после заголовка тура или после вопроса с уже
//      найденным ответом (списки источников «1. https://…» не вопросы);
//    * абзац режется на строки, заголовок ищется в начале любой строки;
//    * метки Ответ:/Зачёт:/Комментарий:/Источник:/Автор: режутся внутри
//      абзаца (после \n, пробела или точки), мн. ч. «Комментарии:»/«Авторы:»;
//    * картинки-раздатки вынимаются из word/media, дедуплицируются по sha1
//      и возвращаются в `media` (файлы пишет вызывающий код); по умолчанию
//      в JSON путь `qsns_pics/inline_<sha1>.<ext>`, либо data-URI при
//      embedImages;
//    * повтор номера вопроса (два тура с нумерацией с 1) → следующий
//      свободный id + предупреждение; 0 блоков → предупреждение.
//
//  Формат результата совпадает с convert_doc2json.py (id, text, answer,
//  commentary, image/media_kind/needs_media), плюс список файлов картинок.

import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export interface DocxQuestion {
  id: number;
  text: string;
  answer: string;
  commentary: string;
  image?: string;
  media_kind?: string;
  needs_media?: number;
}

export interface DocxMediaFile {
  /** путь как в банке: `qsns_pics/inline_<sha1>.<ext>` */
  path: string;
  /** имя файла без каталога */
  fileName: string;
  mime: string;
  data: Buffer;
}

export interface DocxParseOptions {
  /** Встроить картинки в текст как `![Image](data:image/...;base64,...)`. */
  embedImages?: boolean;
  /** Префикс пути картинок в поле image (по умолчанию `qsns_pics/`). */
  mediaPrefix?: string;
}

export interface DocxParseResult {
  questions: DocxQuestion[];
  warnings: string[];
  /** Сколько блоков-заголовков нашлось в документе. */
  totalBlocks: number;
  /** Файлы картинок, на которые ссылаются вопросы (уникальные по path). */
  media: DocxMediaFile[];
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  'image/tiff': 'tiff',
};

// В JS `\b` не работает с кириллицей (она не \w), поэтому конец слова —
// через явный lookahead `(?![а-яёa-z0-9_])`.
const QUESTION_RE = /^\s*Вопрос\s*№?\s*(\d+)\s*[.:]?\s*([\s\S]*)$/;
const NUMERIC_HEADER_RE = /^\s*(\d+)\s*[.)]\s*([\s\S]*)$/;
const SECTION_HEADING_RE =
  /^\s*(?:Тур\s+(?:\d+|[а-яё]+)(?![а-яёa-z0-9_])|(?:Первый|Второй|Третий|Четвёртый|Четвертый|Пятый|Шестой|Седьмой)\s+тур(?![а-яёa-z0-9_])|Редактор[ыа]?(?![а-яёa-z0-9_])|Тестер[ыа]?(?![а-яёa-z0-9_]))/i;
const LABEL_RE =
  /^\s*(Ответы|Ответ|Зачёт|Зачет|Комментарии|Комментарий|Источники|Источник|Авторы|Автор)\s*:\s*([\s\S]*)$/;
const LABEL_INLINE_RE =
  /(?:(?<=\s)|(?<=[.!?;]))(?=(?:Ответы|Ответ|Зачёт|Зачет|Комментарии|Комментарий|Источники|Источник|Авторы|Автор)\s*:)/g;
const URLISH_RE = /^\s*(?:https?:\/\/|www\.)/i;

const ANSWER_LABELS = new Set(['Ответ', 'Ответы', 'Зачёт', 'Зачет']);
const END_LABELS = new Set(['Автор', 'Авторы']);

// -----------------------------------------------------------------
//  ZIP (только чтение: stored + deflate)
// -----------------------------------------------------------------

interface ZipEntry {
  name: string;
  method: number;
  compSize: number;
  localOffset: number;
}

function readZipEntries(buf: Buffer): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>();
  const EOCD_SIG = 0x06054b50;
  const minPos = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Не ZIP-архив (не найден EOCD) — это не .docx');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 не поддерживается');
  }
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('Повреждён центральный каталог ZIP');
    }
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    entries.set(name, { name, method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipFile(buf: Buffer, entry: ZipEntry): Buffer {
  const lo = entry.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) {
    throw new Error(`Повреждён локальный заголовок ZIP: ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const dataStart = lo + 30 + nameLen + extraLen;
  const data = buf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return inflateRawSync(data);
  throw new Error(`Неподдерживаемый метод сжатия ZIP (${entry.method}) в ${entry.name}`);
}

// -----------------------------------------------------------------
//  XML-токенайзер (достаточно для word/document.xml)
// -----------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (whole, ent: string) => {
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'amp') return '&';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return whole;
  });
}

interface TagInfo {
  name: string;
  attrs: string;
  closing: boolean;
  selfClosing: boolean;
}

function parseTagBody(body: string): TagInfo | null {
  if (!body || body.startsWith('!') || body.startsWith('?')) return null;
  let s = body;
  let closing = false;
  if (s.startsWith('/')) {
    closing = true;
    s = s.slice(1);
  }
  let selfClosing = false;
  if (!closing && s.endsWith('/')) {
    selfClosing = true;
    s = s.slice(0, -1);
  }
  const m = /^([^\s/>]+)/.exec(s);
  if (!m) return null;
  return { name: m[1], attrs: s.slice(m[0].length), closing, selfClosing };
}

function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(attrs);
  if (!m) return null;
  return decodeXmlEntities(m[1] ?? m[2] ?? '');
}

function* tokenizeXml(xml: string): Generator<{ kind: 'text' | 'tag'; value: string }> {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (i < n) yield { kind: 'text', value: xml.slice(i) };
      return;
    }
    if (lt > i) yield { kind: 'text', value: xml.slice(i, lt) };
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const content = end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      if (content) yield { kind: 'text', value: content };
      i = end === -1 ? n : end + 3;
      continue;
    }
    // Ищем закрывающий '>', пропуская кавычки внутри атрибутов.
    let j = lt + 1;
    let quote = '';
    while (j < n) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    const body = xml.slice(lt + 1, j);
    yield { kind: 'tag', value: body };
    i = j + 1;
  }
}

// -----------------------------------------------------------------
//  Чтение DOCX: абзацы + картинки
// -----------------------------------------------------------------

interface ParsedImage {
  mime: string;
  ext: string;
  data: Buffer;
}

interface DocxParagraph {
  text: string;
  images: ParsedImage[];
}

function normalizeText(text: string): string {
  let t = text.replace(/\u00a0/g, ' ').replace(/\\xa0/g, ' ');
  t = t.replace(/\u00ad/g, '');
  t = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  t = t.replace(/[ \t]+/g, ' ');
  return t.trim();
}

function loadRelationships(zip: Map<string, ZipEntry>, buf: Buffer): Map<string, string> {
  const rels = new Map<string, string>();
  const entry = zip.get('word/_rels/document.xml.rels');
  if (!entry) return rels;
  const xml = readZipFile(buf, entry).toString('utf8');
  for (const m of xml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const attrs = m[1];
    const id = attrValue(attrs, 'Id');
    const target = attrValue(attrs, 'Target');
    if (!id || !target) continue;
    if (attrValue(attrs, 'TargetMode') === 'External') continue;
    const path = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('word', target));
    rels.set(id, path);
  }
  return rels;
}

function readDocxParagraphs(buf: Buffer): DocxParagraph[] {
  const zip = readZipEntries(buf);
  const docEntry = zip.get('word/document.xml');
  if (!docEntry) throw new Error('В архиве нет word/document.xml — это не .docx');
  const xml = readZipFile(buf, docEntry).toString('utf8');
  const rels = loadRelationships(zip, buf);

  interface RawPara {
    text: string;
    rids: string[];
  }
  const rawParas: RawPara[] = [];
  const open: RawPara[] = [];
  let inText = false;

  const appendToOpen = (value: string): void => {
    for (const p of open) p.text += value;
  };
  const addRid = (rid: string | null): void => {
    if (!rid) return;
    for (const p of open) {
      if (!p.rids.includes(rid)) p.rids.push(rid);
    }
  };

  for (const token of tokenizeXml(xml)) {
    if (token.kind === 'text') {
      if (inText) appendToOpen(decodeXmlEntities(token.value));
      continue;
    }
    const tag = parseTagBody(token.value);
    if (!tag) continue;
    const { name, attrs, closing, selfClosing } = tag;

    if (closing) {
      if (name === 'w:t') {
        inText = false;
      } else if (name === 'w:p') {
        open.pop();
      }
      continue;
    }

    if (name === 'w:p') {
      const para: RawPara = { text: '', rids: [] };
      rawParas.push(para);
      if (!selfClosing) open.push(para);
    } else if (name === 'w:t') {
      if (!selfClosing) inText = true;
    } else if (name === 'w:tab') {
      appendToOpen('\t');
    } else if (name === 'w:br' || name === 'w:cr') {
      appendToOpen('\n');
    } else if (name === 'w:noBreakHyphen') {
      appendToOpen('-');
    } else if (name === 'a:blip') {
      addRid(attrValue(attrs, 'r:embed') ?? attrValue(attrs, 'r:link'));
    } else if (name === 'v:imagedata') {
      addRid(attrValue(attrs, 'r:id') ?? attrValue(attrs, 'o:relid'));
    }
  }

  const result: DocxParagraph[] = [];
  const dataCache = new Map<string, Buffer | null>();
  for (const para of rawParas) {
    const text = normalizeText(para.text);
    const images: ParsedImage[] = [];
    const seenHashes = new Set<string>();
    for (const rid of para.rids) {
      const path = rels.get(rid);
      if (!path) continue;
      const ext = posix.extname(path).toLowerCase();
      const mime = MIME_BY_EXT[ext];
      if (!mime) continue; // .wdp (JPEG XR) и служебные форматы пропускаем
      let data: Buffer | null;
      if (dataCache.has(path)) {
        data = dataCache.get(path) ?? null;
      } else {
        const entry = zip.get(path);
        data = entry ? readZipFile(buf, entry) : null;
        dataCache.set(path, data);
      }
      if (!data) continue;
      const digest = createHash('sha1').update(data).digest('hex');
      if (seenHashes.has(digest)) continue;
      seenHashes.add(digest);
      images.push({ mime, ext: EXT_BY_MIME[mime] ?? 'bin', data });
    }
    if (text || images.length > 0) result.push({ text, images });
  }
  return result;
}

// -----------------------------------------------------------------
//  Разбор структуры (порт split_blocks / parse_question_block)
// -----------------------------------------------------------------

type BlockItem =
  | { type: 'text'; value: string }
  | { type: 'image'; value: ParsedImage };

interface Block {
  num: number;
  items: BlockItem[];
  has_content?: boolean;
  has_answer?: boolean;
  closed?: boolean;
  finished?: boolean;
  source_list?: boolean;
}

function splitLabelLines(text: string): string[] {
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let last = 0;
    LABEL_INLINE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LABEL_INLINE_RE.exec(line)) !== null) {
      const pos = m.index;
      if (m[0].length === 0) LABEL_INLINE_RE.lastIndex = pos + 1;
      if (pos > last) {
        const chunk = line.slice(last, pos).trim();
        if (chunk) out.push(chunk);
      }
      last = pos;
      if (pos >= line.length) break;
    }
    const chunk = line.slice(last).trim();
    if (chunk) out.push(chunk);
  }
  return out;
}

function looksLikeQuestionStart(rest: string): boolean {
  const first = rest.split('\n', 1)[0].trim();
  if (!first) return false;
  if (URLISH_RE.test(first) || first.includes('://')) return false;
  const low = first.toLowerCase();
  if (/^(?:лоав|см\.|см |см:|t\.me\/)/.test(low)) return false;
  if (/^(?:дуплет|блиц|внимание|\[|\(|раздаточный)/.test(low)) return true;
  if (first.length < 25) return false;
  return first.includes('?') || first.length >= 55;
}

function numericHeaderOk(
  num: number,
  rest: string,
  current: Block | null,
  lastNum: number,
  tourSeen: boolean
): boolean {
  if (tourSeen) return true;
  if (!current) return false;
  if (current.closed) return false;
  if (!current.has_answer) return false;
  if (current.source_list) return false;
  if (!(num === lastNum + 1 || num > lastNum)) return false;
  if (!rest) return true;
  return looksLikeQuestionStart(rest);
}

function trackSection(block: Block, text: string): void {
  const m = LABEL_RE.exec(text);
  if (!m) return;
  const label = m[1];
  if (ANSWER_LABELS.has(label)) block.has_answer = true;
  else if (END_LABELS.has(label)) block.finished = true;
}

function* iterParagraphLines(paragraphs: DocxParagraph[]): Generator<DocxParagraph> {
  for (const para of paragraphs) {
    const lines = para.text
      .split('\n')
      .map((ln) => ln.trim())
      .filter((ln) => ln.length > 0);
    if (lines.length === 0) {
      if (para.images.length > 0) yield { text: '', images: para.images };
      continue;
    }
    for (let idx = 0; idx < lines.length; idx++) {
      yield { text: lines[idx], images: idx === 0 ? para.images : [] };
    }
  }
}

function splitBlocks(paragraphs: DocxParagraph[]): Block[] {
  const blocks: Block[] = [];
  let current: Block | null = null;
  let lastNum = 0;
  let tourSeen = false;

  for (const para of iterParagraphLines(paragraphs)) {
    const text = para.text.trim();
    let num: number | null = null;
    let rest = '';
    if (text) {
      const m = QUESTION_RE.exec(text);
      if (m) {
        num = Number.parseInt(m[1], 10);
        rest = m[2].trim();
      } else {
        const mn = NUMERIC_HEADER_RE.exec(text);
        if (mn) {
          const candidate = Number.parseInt(mn[1], 10);
          const candidateRest = mn[2].trim();
          if (numericHeaderOk(candidate, candidateRest, current, lastNum, tourSeen)) {
            num = candidate;
            rest = candidateRest;
          } else if (current) {
            // Отвергнутая строка «N. …» — вероятно, пункт списка источников.
            current.source_list = true;
          }
        }
      }
    }
    if (num !== null) {
      current = { num, items: [], has_answer: false };
      blocks.push(current);
      lastNum = num;
      tourSeen = false;
      if (para.images.length > 0) {
        for (const img of para.images) current.items.push({ type: 'image', value: img });
        current.has_content = true;
      }
      for (const chunk of rest ? splitLabelLines(rest) : []) {
        current.items.push({ type: 'text', value: chunk });
        current.has_content = true;
        trackSection(current, chunk);
      }
      continue;
    }

    if (text && SECTION_HEADING_RE.test(text)) {
      tourSeen = true;
      if (current) current.closed = true;
      continue;
    }
    if (!current) continue;
    if (current.closed) continue;
    if (para.images.length > 0) {
      for (const img of para.images) current.items.push({ type: 'image', value: img });
      current.has_content = true;
    }
    if (text) {
      for (const chunk of splitLabelLines(text)) {
        current.items.push({ type: 'text', value: chunk });
        current.has_content = true;
        trackSection(current, chunk);
      }
      if (!NUMERIC_HEADER_RE.test(text)) current.source_list = false;
    }
  }
  return blocks;
}

function stripRazdatkaWrapper(parts: string[]): string {
  const text = parts
    .filter((p) => p.trim())
    .join('\n\n')
    .trim();
  const m = /^\s*\[\s*Раздаточный материал:([\s\S]*?)\]\s*/i.exec(text);
  if (!m) return text;
  const inner = m[1].trim().replace(/^\*+/, '').replace(/\*+$/, '').trim();
  const rest = text.slice(m[0].length).trim();
  return (inner ? inner + '\n\n' + rest : rest).trim();
}

function decorateQuestionParts(parts: string[]): string {
  const lines: string[] = [];
  for (let value of parts) {
    value = value.trim();
    if (!value) continue;
    if (value.startsWith('[Раздаточный материал:')) {
      const header = value.slice('[Раздаточный материал:'.length).trim();
      value = '*[Раздаточный материал:*';
      if (header) value += '\n\n' + header;
    } else if (value === ']') {
      value = '*]*';
    }
    lines.push(value);
  }
  return lines.join('\n\n').trim();
}

function imageDataUri(img: ParsedImage): string {
  return `![Image](data:${img.mime};base64,${img.data.toString('base64')})`;
}

function parseQuestionBlock(
  block: Block,
  opts: Required<Pick<DocxParseOptions, 'embedImages' | 'mediaPrefix'>>,
  warnings: string[],
  media: Map<string, DocxMediaFile>
): DocxQuestion {
  let section: 'question' | 'answer' | 'commentary' = 'question';
  const questionParts: string[] = [];
  const questionImages: ParsedImage[] = [];
  let droppedCommentImages = 0;
  const answerParts: string[] = [];
  const acceptedParts: string[] = [];
  const commentaryParts: string[] = [];

  for (const item of block.items) {
    if (item.type === 'image') {
      if (section === 'question') {
        if (opts.embedImages) questionParts.push(imageDataUri(item.value));
        else questionImages.push(item.value);
      } else if (section === 'answer') {
        if (opts.embedImages) answerParts.push(imageDataUri(item.value));
      } else if (opts.embedImages) {
        commentaryParts.push(imageDataUri(item.value));
      } else {
        droppedCommentImages++;
      }
      continue;
    }
    const text = item.value.trim();
    if (!text) continue;
    const m = LABEL_RE.exec(text);
    if (m) {
      const label = m[1];
      const rest = m[2].trim();
      if (label === 'Ответ' || label === 'Ответы') {
        section = 'answer';
        answerParts.push(rest);
        continue;
      }
      if (label === 'Зачёт' || label === 'Зачет') {
        section = 'answer';
        acceptedParts.push('Зачёт:' + (rest ? ' ' + rest : ''));
        continue;
      }
      if (label === 'Комментарий' || label === 'Комментарии') {
        section = 'commentary';
        if (rest) commentaryParts.push(rest);
        continue;
      }
      // Источник / Источники / Автор / Авторы — хвост комментария
      section = 'commentary';
      commentaryParts.push(label + ':' + (rest ? ' ' + rest : ''));
      continue;
    }
    if (section === 'question') questionParts.push(text);
    else if (section === 'answer') answerParts.push(text);
    else commentaryParts.push(text);
  }

  let answer = answerParts.filter((p) => p).join('\n\n').trim();
  if (acceptedParts.length > 0) {
    const accepted = acceptedParts.join('\n\n');
    answer = answer ? (answer + '\n\n' + accepted).trim() : accepted;
  }

  const result: DocxQuestion = {
    id: block.num,
    text: '',
    answer,
    commentary: commentaryParts.filter((p) => p).join('\n\n').trim(),
  };

  if (questionImages.length > 0 && !opts.embedImages) {
    if (questionImages.length > 1) {
      warnings.push(
        `Вопрос ${block.num}: картинок в вопросе ${questionImages.length}, в поле image пойдёт первая`
      );
    }
    const img = questionImages[0];
    const digest = createHash('sha1').update(img.data).digest('hex').slice(0, 12);
    const ext = EXT_BY_MIME[img.mime] ?? 'bin';
    const fileName = `inline_${digest}.${ext}`;
    const path = `${opts.mediaPrefix}${fileName}`;
    if (!media.has(path)) media.set(path, { path, fileName, mime: img.mime, data: img.data });
    result.text = stripRazdatkaWrapper(questionParts);
    result.image = path;
    result.media_kind = 'graphics';
    result.needs_media = 1;
  } else {
    result.text = decorateQuestionParts(questionParts);
  }

  if (droppedCommentImages > 0) {
    warnings.push(
      `Вопрос ${block.num}: картинка в комментарии пропущена (--embed-images встроит её в текст)`
    );
  }
  return result;
}

// -----------------------------------------------------------------
//  Публичная функция
// -----------------------------------------------------------------

export function parseDocx(buf: Buffer | Uint8Array, options: DocxParseOptions = {}): DocxParseResult {
  const opts = {
    embedImages: options.embedImages ?? false,
    mediaPrefix: options.mediaPrefix ?? 'qsns_pics/',
  };
  const paragraphs = readDocxParagraphs(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const blocks = splitBlocks(paragraphs);
  const questions: DocxQuestion[] = [];
  const warnings: string[] = [];
  const media = new Map<string, DocxMediaFile>();
  const usedIds = new Set<number>();
  let maxId = 0;

  for (const block of blocks) {
    const q = parseQuestionBlock(block, opts, warnings, media);
    if (!q.text) {
      warnings.push(`Вопрос ${q.id}: пустой текст — пропущен`);
      continue;
    }
    if (!q.answer) warnings.push(`Вопрос ${q.id}: не найден ответ`);
    if (usedIds.has(q.id)) {
      const newId = Math.max(maxId, ...usedIds) + 1;
      warnings.push(`Вопрос ${q.id}: номер уже встречался — присвоен id ${newId}`);
      q.id = newId;
    }
    usedIds.add(q.id);
    if (q.id > maxId) maxId = q.id;
    questions.push(q);
  }
  if (blocks.length === 0) {
    warnings.push(
      'Не найдено ни одного блока «Вопрос N» или «N.» — проверьте разметку DOCX ' +
        '(поддерживаются «Вопрос N.», «Вопрос №N.», «Вопрос N:» и числовая нумерация «N.»)'
    );
  }
  return {
    questions,
    warnings,
    totalBlocks: blocks.length,
    media: [...media.values()],
  };
}
