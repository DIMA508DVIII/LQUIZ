// ===================================================================
//  test_docx_import.mjs — импорт DOCX в банк (POST /admin/import-docx)
//  Запуск: npx tsx scripts/test_docx_import.mjs              (юнит на временной БД)
//          npx tsx scripts/test_docx_import.mjs --http PORT TOKEN
//  Шаг в scripts/check.sh.
// ===================================================================

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const PID = process.pid;
const DB = `/tmp/lquiz_test_docx_import_${PID}.db`;
const MEDIA = `/tmp/lquiz_test_docx_media_${PID}`;
process.env.DB_FILE = DB;

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};
const rmDb = (p) => {
  for (const f of [p, `${p}-wal`, `${p}-shm`]) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
};

// --- минимальный ZIP/DOCX-писатель (как в test_docx_parse.mjs) -------
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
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
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const para = (text, imageRid = null) => {
  const runs = text
    .split('\n')
    .map((ln) => `<w:t xml:space="preserve">${esc(ln)}</w:t>`)
    .join('<w:br/>');
  const drawing = imageRid ? `<w:r><w:drawing><a:blip r:embed="${imageRid}"/></w:drawing></w:r>` : '';
  return `<w:p><w:r>${runs}</w:r>${drawing}</w:p>`;
};
function makeDocx(paragraphs, { media = {}, rels = [] } = {}) {
  const files = {
    '[Content_Types].xml': '<Types/>',
    'word/document.xml':
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' +
      paragraphs.join('') +
      '</w:body></w:document>',
    'word/_rels/document.xml.rels':
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      rels.map((r) => `<Relationship Id="${r.id}" Target="${r.target}"/>`).join('') +
      '</Relationships>',
  };
  for (const [p, d] of Object.entries(media)) files[p] = d;
  return buildZip(files);
}

const db = await import('../src/db.js');
const bank = await import('../src/question_bank.js');
const docxImport = await import('../src/docx_import.js');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_DIGEST = createHash('sha1').update(PNG).digest('hex').slice(0, 12);

// Два вопроса, у первого картинка-раздатка; имя файла — с кириллицей и пробелом.
const DOCX_WITH_IMAGE = makeDocx(
  [
    para('Вопрос 1.'),
    para('[Раздаточный материал: подпись]', 'rId1'),
    para('Что изображено на картинке из теста импорта DOCX?'),
    para('Ответ: тестовый ответ.'),
    para('Комментарий: тестовый комментарий.'),
    para('Вопрос 2.'),
    para('Второй вопрос тестового DOCX-пакета для импорта?'),
    para('Ответ: второй ответ.'),
  ],
  { media: { 'word/media/image1.png': PNG }, rels: [{ id: 'rId1', target: 'media/image1.png' }] }
);

// Два вопроса без картинок (для HTTP-шага, чтобы не писать файлы в медиа-каталог).
const DOCX_HTTP = makeDocx([
  para('Вопрос 1.'),
  para('HTTP-вопрос DOCX-пакета про загрузку файлов через админку?'),
  para('Ответ: загрузка.'),
  para('Вопрос 2.'),
  para('Второй HTTP-вопрос DOCX-пакета про импорт в банк вопросов?'),
  para('Ответ: импорт.'),
]);

// Пакет-глоссарий: вопросов нет.
const DOCX_EMPTY = makeDocx([para('А'), para('Airbnb – служба бронирования')]);

try {
  rmDb(DB);
  rmSync(MEDIA, { recursive: true, force: true });
  mkdirSync(MEDIA, { recursive: true });

  // --- slug пакета из имени файла
  ok(docxImport.packageIdFromDocxFilename('SBR-4.docx') === 'SBR_4', 'SBR-4.docx → SBR_4');
  ok(
    docxImport.packageIdFromDocxFilename('Беларускае люстэрка 1.docx') === 'BELARUSKAE_LYUSTERKA_1',
    'кириллица транслитерируется в BELARUSKAE_LYUSTERKA_1'
  );

  // --- импорт с картинкой
  const res1 = docxImport.importDocxBuffer(DOCX_WITH_IMAGE, 'Беларускае люстэрка 1.docx', {
    mediaDir: MEDIA,
  });
  ok(res1.ok === true, 'импорт DOCX прошёл');
  ok(res1.packageId === 'BELARUSKAE_LYUSTERKA_1', 'packageId из имени файла');
  ok(res1.questions === 2 && res1.media === 1, '2 вопроса, 1 картинка');
  ok(res1.stats && res1.stats.inserted === 2 && res1.stats.errors.length === 0, 'импортировано 2 вопроса');
  const mediaFile = join(MEDIA, `inline_${PNG_DIGEST}.png`);
  ok(existsSync(mediaFile) && readFileSync(mediaFile).equals(PNG), 'картинка записана в mediaDir');
  const dbRef = db.getInstance();
  const rows = dbRef
    .prepare("SELECT question_text, answer, media_path, needs_media FROM question_bank WHERE package_id = 'BELARUSKAE_LYUSTERKA_1' ORDER BY question_text")
    .all();
  ok(rows.length === 2, 'в банке 2 строки пакета');
  ok(
    rows.some((r) => r.media_path === `qsns_pics/inline_${PNG_DIGEST}.png` && r.needs_media === 1),
    'media_path и needs_media записаны'
  );
  ok(
    rows.every((r) => r.answer && r.answer.trim().length > 0),
    'у вопросов есть ответы'
  );
  const opts = bank.bankPackageOptions();
  const pkgOpt = opts.find((p) => p.packageId === 'BELARUSKAE_LYUSTERKA_1');
  ok(Boolean(pkgOpt) && pkgOpt.total === 2, 'пакет виден в bankPackageOptions');

  // --- повторный импорт с явным packageId заменяет только этот пакет
  const res2 = docxImport.importDocxBuffer(DOCX_HTTP, 'ignored.docx', { packageId: 'TEST_PKG', mediaDir: MEDIA });
  ok(res2.ok && res2.packageId === 'TEST_PKG' && res2.stats.inserted === 2, 'импорт с явным packageId');
  const changed = makeDocx([
    para('Вопрос 1.'),
    para('Изменённый вопрос пакета TEST_PKG после повторной загрузки DOCX?'),
    para('Ответ: новый.'),
  ]);
  const res3 = docxImport.importDocxBuffer(changed, 'ignored.docx', { packageId: 'TEST_PKG', mediaDir: MEDIA });
  ok(res3.ok && res3.stats.inserted === 1, 'повторный импорт TEST_PKG');
  const testRows = dbRef.prepare("SELECT question_text FROM question_bank WHERE package_id = 'TEST_PKG'").all();
  ok(
    testRows.length === 1 && testRows[0].question_text.includes('Изменённый'),
    'старые вопросы TEST_PKG заменены'
  );
  const stillThere = dbRef
    .prepare("SELECT COUNT(*) AS n FROM question_bank WHERE package_id = 'BELARUSKAE_LYUSTERKA_1'")
    .get().n;
  ok(stillThere === 2, 'другой пакет не задет');

  // --- ошибки
  const resEmpty = docxImport.importDocxBuffer(DOCX_EMPTY, 'Запоминаю.docx', { mediaDir: MEDIA });
  ok(resEmpty.ok === false && /не найдено/.test(resEmpty.error || ''), 'глоссарий → ok:false с ошибкой');
  let threw = false;
  try {
    docxImport.importDocxBuffer(Buffer.from('not a docx'), 'bad.docx', { mediaDir: MEDIA });
  } catch (err) {
    threw = /ZIP|docx|архив/i.test(String(err));
  }
  ok(threw, 'не-DOCX → исключение');
  ok(
    docxImport.slugifyPackageName('плохой id!') === 'PLOHOY_ID',
    'packageId санитизируется: «плохой id!» → PLOHOY_ID'
  );
  threw = false;
  try {
    docxImport.importDocxBuffer(DOCX_HTTP, 'bad.docx', { packageId: 'A'.repeat(70), mediaDir: MEDIA });
  } catch (err) {
    threw = /Недопустимый id пакета/.test(String(err));
  }
  ok(threw, 'слишком длинный packageId (>64) → исключение');
} finally {
  try {
    db.closeInstance();
  } catch {}
  rmDb(DB);
  rmSync(MEDIA, { recursive: true, force: true });
}

// --- HTTP: загрузка DOCX через /admin/import-docx и кнопка в /dashboard ---
const args = process.argv.slice(2);
const httpIdx = args.indexOf('--http');
if (httpIdx !== -1) {
  const port = args[httpIdx + 1];
  const token = args[httpIdx + 2];
  assert.ok(port && token, 'нужны PORT и ADMIN_TOKEN');
  const base = `http://127.0.0.1:${port}`;
  const enc = encodeURIComponent(token);

  // Дашборд: карточка импорта и валидный <script> (все функции объявлены)
  const dash = await fetch(`${base}/dashboard?admin_token=${enc}`);
  ok(dash.status === 200, '/dashboard → 200');
  const html = await dash.text();
  ok(html.includes('id="docxFile"') && html.includes('function importDocx()'), 'в дашборде есть поле файла и importDocx()');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  ok(scripts.length >= 1, 'в дашборде есть <script>');
  for (const code of scripts) new vm.Script(code); // только компиляция: SyntaxError, если JS битый
  ok(true, 'скрипт дашборда синтаксически валиден');

  // Без токена — 401
  const noAuth = await fetch(`${base}/admin/import-docx?filename=x.docx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: DOCX_HTTP,
  });
  ok(noAuth.status === 401, `без токена → 401 (${noAuth.status})`);

  // Мусор вместо DOCX — 400
  const garbage = await fetch(`${base}/admin/import-docx?admin_token=${enc}&filename=bad.docx`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('not a docx'),
  });
  ok(garbage.status === 400, `не-DOCX → 400 (${garbage.status})`);

  // Реальный DOCX — 200, пакет в списке и стартует игру
  const imp = await fetch(
    `${base}/admin/import-docx?admin_token=${enc}&filename=${encodeURIComponent('Docx HTTP Test.docx')}`,
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: DOCX_HTTP }
  );
  ok(imp.status === 200, `импорт DOCX → 200 (${imp.status})`);
  const impData = await imp.json();
  ok(impData.ok === true && impData.packageId === 'DOCX_HTTP_TEST', `packageId=DOCX_HTTP_TEST (${impData.packageId})`);
  ok(impData.questions === 2 && impData.stats.inserted === 2, 'HTTP-импорт: 2 вопроса');

  const dash2 = await fetch(`${base}/dashboard?admin_token=${enc}&package=DOCX_HTTP_TEST`);
  const html2 = await dash2.text();
  ok(html2.includes('<option value="DOCX_HTTP_TEST"'), 'новый пакет виден в списке пакетов дашборда');

  const room = 'DOCXCHECK';
  const start = await fetch(
    `${base}/admin/start-game?admin_token=${enc}&gameId=${room}&package=DOCX_HTTP_TEST`,
    { method: 'POST' }
  );
  ok(start.status === 200, `старт комнаты ${room} с DOCX_HTTP_TEST → 200 (${start.status})`);
  const started = await start.json();
  ok(started.packageId === 'DOCX_HTTP_TEST' && started.questions === 2, 'колода из 2 вопросов импортированного пакета');
  const stop = await fetch(`${base}/admin/stop-room?admin_token=${enc}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ gameId: room }),
  });
  ok(stop.status === 200, 'комната DOCXCHECK остановлена');
}

console.log(
  `✅ docx_import: ${checks} проверок${httpIdx !== -1 ? ' (включая HTTP: импорт DOCX, дашборд, старт игры)' : ''}`
);
