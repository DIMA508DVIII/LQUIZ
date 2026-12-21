// ===================================================================
//  test_docx_parse.mjs — проверка TS-порта convert_doc2json (docx_parse.ts)
// ===================================================================
//  Запуск: npx tsx scripts/test_docx_parse.mjs   (шаг в scripts/check.sh)
//
//  Часть 1 — синтетические DOCX (собираются в памяти, без внешних файлов):
//  варианты заголовков, метки внутри абзаца, источники, дубли id, картинки.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { parseDocx } from '../src/docx_parse.js';

// --- минимальный ZIP-писатель (stored или deflate) -------------------
function buildZip(files, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

const xmlEscape = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function para(text, { imageRid = null } = {}) {
  const lines = text.split('\n');
  const runs = [];
  lines.forEach((line, i) => {
    if (i > 0) runs.push('<w:br/>');
    runs.push(`<w:t xml:space="preserve">${xmlEscape(line)}</w:t>`);
  });
  let drawing = '';
  if (imageRid) {
    drawing = `<w:r><w:drawing><a:blip r:embed="${imageRid}"/></w:drawing></w:r>`;
  }
  return `<w:p><w:r>${runs.join('')}</w:r>${drawing}</w:p>`;
}

function makeDocx(paragraphsXml, { media = {}, rels = [] } = {}) {
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
      `<w:body>${paragraphsXml.join('')}</w:body></w:document>`,
    'word/_rels/document.xml.rels':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      rels
        .map((r) => `<Relationship Id="${r.id}" Target="${r.target}" Type="${r.type ?? 'image'}"/>`)
        .join('') +
      '</Relationships>',
  };
  for (const [path, data] of Object.entries(media)) files[path] = data;
  return buildZip(files, { deflate: true });
}

let passed = 0;
const ok = (name) => {
  passed++;
  console.log(`  ✅ ${name}`);
};

// ===================================================================
//  1. Синтетика: заголовки, метки, источники, дубли id
// ===================================================================
console.log('\n== синтетический DOCX: форматы заголовков и меток ==');
{
  const paragraphs = [
    // инструкции до тура — не вопросы, хотя начинаются с «1.»
    para('1. Указания ведущему, которые нельзя зачитывать.'),
    para('2. Ещё одна инструкция ведущему.'),
    para('Тур 1'),
    // числовой заголовок + метки в одной строке и после точки
    para(
      '1. Первый вопрос про что-то длинное и интересное, с ответом в конце?\n' +
        'Ответ: ответ1. Зачёт: зачёт1.\n' +
        'Комментарий: коммент1.\n' +
        'Источники:\n' +
        '1. https://example.com/1\n' +
        '2. ЛОАВ\n' +
        '3. Беседы с аборигенами и поиск по частоте шазамов в означенных городах и кафе.\n' +
        'Автор: Тест'
    ),
    // «Вопрос №N.» и ответ на следующей строке
    para('Вопрос №2.\nВторой вопрос тоже достаточно длинный?'),
    para('Ответ: ответ2\nЗачёт: зачёт2'),
    // «Вопрос N:» с текстом в том же абзаце и «Комментарий:» сразу после точки
    para('Вопрос 3: Третий вопрос?'),
    para('Ответ: ответ3.Комментарий: слитно после точки'),
    // «N. текст» + дуплет
    para('4. Четвёртый вопрос с дуплетом?'),
    para('Ответ: ответ4'),
    para('5. Дуплет. Два вопроса по 30 секунд обсуждения каждый.'),
    para('Ответ: ответ5'),
    // новый тур и повтор номера 6 (должен стать id 7)
    para('Тур 2.'),
    para('6. Шестой вопрос после второго тура?'),
    para('Ответ: ответ6'),
    para('Вопрос 6.'),
    para('Седьмой вопрос с повторным номером?'),
    para('Ответ: ответ7'),
  ];
  const res = parseDocx(makeDocx(paragraphs));
  assert.equal(res.questions.length, 7, 'должно быть 7 вопросов');
  assert.deepEqual(
    res.questions.map((q) => q.id),
    [1, 2, 3, 4, 5, 6, 7]
  );
  assert.equal(res.warnings.length, 1, `одно предупреждение о дубле id, а не ${res.warnings.length}`);
  assert.match(res.warnings[0], /номер уже встречался/);

  const q = Object.fromEntries(res.questions.map((x) => [x.id, x]));
  assert.equal(q[1].answer, 'ответ1.\n\nЗачёт: зачёт1.');
  assert.match(q[1].commentary, /^коммент1\./);
  assert.match(q[1].commentary, /Источники:/);
  assert.match(q[1].commentary, /Автор: Тест/);
  assert.equal(q[2].text, 'Второй вопрос тоже достаточно длинный?');
  assert.equal(q[2].answer, 'ответ2\n\nЗачёт: зачёт2');
  assert.equal(q[3].text, 'Третий вопрос?');
  assert.equal(q[3].answer, 'ответ3.');
  assert.equal(q[3].commentary, 'слитно после точки');
  assert.match(q[5].text, /^Дуплет\./);
  assert.equal(q[6].answer, 'ответ6');
  assert.equal(q[7].text, 'Седьмой вопрос с повторным номером?');
  ok('7 вопросов: Вопрос №N./N:/N. текст/N) + метки внутри абзаца, источники не вопросы, дубль id→7');
}

// ===================================================================
//  2. Синтетика: варианты заголовков туров и нумерация с 1 после тура
// ===================================================================
console.log('\n== синтетический DOCX: заголовки туров ==');
{
  const paragraphs = [
    para('Тур первый'),
    para('1. Первый вопрос первого тура?'),
    para('Ответ: а'),
    para('Второй тур'),
    para('1. Первый вопрос второго тура?'),
    para('Ответ: б'),
  ];
  const res = parseDocx(makeDocx(paragraphs));
  assert.equal(res.questions.length, 2);
  assert.deepEqual(
    res.questions.map((x) => x.id),
    [1, 2],
    'повтор номера 1 после «Второй тур» перенумеровывается в 2'
  );
  ok('«Тур первый» / «Второй тур» обрывают блок и разрешают нумерацию с 1');
}

// ===================================================================
//  3. Синтетика: картинки (раздатка, комментарий, --embed-images)
// ===================================================================
console.log('\n== синтетический DOCX: картинки ==');
{
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // условные байты PNG
  const digest = createHash('sha1').update(png).digest('hex').slice(0, 12);
  const paragraphs = [
    para('Вопрос 1.'),
    para('[Раздаточный материал: подпись к картинке]', { imageRid: 'rIdImg1' }),
    para('Что изображено на картинке?'),
    para('Ответ: тест'),
    para('Комментарий: пояснение'),
    para('', { imageRid: 'rIdImg2' }),
    para('Вопрос 2.'),
    para('Второй вопрос без картинки?'),
    para('Ответ: два'),
  ];
  const docx = makeDocx(paragraphs, {
    media: { 'word/media/image1.png': png, 'word/media/image2.jpg': Buffer.from('fakejpg') },
    rels: [
      { id: 'rIdImg1', target: 'media/image1.png' },
      { id: 'rIdImg2', target: 'media/image2.jpg' },
    ],
  });
  const res = parseDocx(docx);
  assert.equal(res.questions.length, 2);
  assert.equal(res.media.length, 1);
  assert.equal(res.questions[0].image, `qsns_pics/inline_${digest}.png`);
  assert.equal(res.questions[0].media_kind, 'graphics');
  assert.equal(res.questions[0].needs_media, 1);
  assert.equal(res.media[0].fileName, `inline_${digest}.png`);
  assert.equal(res.media[0].data.equals(png), true);
  assert.equal(res.questions[0].text.includes('[Раздаточный материал'), false);
  assert.match(res.questions[0].text, /подпись к картинке/);
  assert.equal(res.questions[1].image, undefined);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /картинка в комментарии пропущена/);

  const emb = parseDocx(docx, { embedImages: true });
  assert.equal(emb.media.length, 0);
  assert.match(emb.questions[0].text, /data:image\/png;base64,/);
  assert.equal(emb.questions[0].image, undefined);
  ok('картинка-раздатка → inline_<sha1>.png, комментарий пропущен, --embed-images → data-URI');
}

// ===================================================================
//  4. Синтетика: пустой документ
// ===================================================================
console.log('\n== синтетический DOCX: не пакет вопросов ==');
{
  const res = parseDocx(makeDocx([para('А'), para('Airbnb – служба бронирования')]));
  assert.equal(res.questions.length, 0);
  assert.equal(res.totalBlocks, 0);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /Не найдено ни одного блока/);
  ok('0 блоков → предупреждение о разметке');
}

console.log(`\n✅ docx_parse: ${passed} проверок пройдено`);
