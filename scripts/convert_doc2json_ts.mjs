// ===================================================================
//  convert_doc2json_ts.mjs — CLI поверх src/docx_parse.ts
// ===================================================================
//  Запуск:
//    npx tsx scripts/convert_doc2json_ts.mjs <файл.docx> -o questions_<PKG>.json \
//        [--media-dir qstns/qsns_pics] [--embed-images] [--quiet]
//
//  Полный аналог scripts/convert_doc2json.py (тот же JSON и те же файлы
//  картинок). Нужен для проверки TS-порта на настольной машине и для
//  генерации пакетов без Python; в APK-хосте модуль docx_parse.ts
//  вызывается напрямую из сервера.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseDocx } from '../src/docx_parse.js';

function parseArgs(argv) {
  const args = { input: '', output: 'questions_BALKAN_2.json', mediaDir: 'qstns/qsns_pics', embed: false, quiet: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') args.output = argv[++i];
    else if (a === '--media-dir') args.mediaDir = argv[++i];
    else if (a === '--embed-images') args.embed = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else rest.push(a);
  }
  args.input = rest[0] ?? '';
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.input) {
  console.log(
    'Использование: convert_doc2json_ts.mjs <файл.docx> [-o questions_<PKG>.json] ' +
      '[--media-dir qstns/qsns_pics] [--embed-images] [--quiet]'
  );
  process.exit(args.help ? 0 : 1);
}
if (!existsSync(args.input)) {
  console.error(`Ошибка: файл не найден: ${args.input}`);
  process.exit(1);
}

let res;
try {
  res = parseDocx(readFileSync(args.input), { embedImages: args.embed });
} catch (err) {
  console.error(`Ошибка чтения DOCX: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (res.media.length > 0) {
  mkdirSync(args.mediaDir, { recursive: true });
  for (const m of res.media) {
    const target = join(args.mediaDir, m.fileName);
    if (!existsSync(target) || !readFileSync(target).equals(m.data)) writeFileSync(target, m.data);
  }
}

const outDir = dirname(args.output);
if (outDir && outDir !== '.' && !existsSync(outDir)) mkdirSync(outDir, { recursive: true });
writeFileSync(args.output, JSON.stringify(res.questions, null, 2) + '\n', 'utf8');

for (const w of res.warnings) console.error('⚠️  ' + w);
if (!args.quiet) {
  const embedded = res.questions.reduce(
    (n, q) => n + ['text', 'answer', 'commentary'].reduce((k, f) => k + (q[f].match(/data:image\//g)?.length ?? 0), 0),
    0
  );
  const mediaCount = res.questions.filter((q) => q.image).length;
  const ids = res.questions.map((q) => q.id);
  console.log(
    `Готово: ${res.questions.length} вопрос(ов) → ${args.output} (блоков в DOCX: ${res.totalBlocks}, картинок: ${
      args.embed ? `встроено ${embedded}` : `вынесено в файлы ${mediaCount}`
    })`
  );
  if (ids.length > 0) console.log(`ID: ${ids.join(', ')}`);
}
process.exit(res.questions.length > 0 ? 0 : 1);
