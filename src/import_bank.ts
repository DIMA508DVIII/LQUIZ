// ===================================================================
//  import_bank.ts — импорт questions*.json из каталога src/ в банк
// ===================================================================
//
//  Запуск:  npm run import-bank        (по умолчанию LQUIZ/src)
//           npx tsx src/import_bank.ts /путь/к/каталогу
//
//  Идемпотентен: повторный запуск не создаёт дубликатов — ключ вопроса
//  считается по тексту. Вопросы без ответа в банк попадают (их нельзя играть,
//  пока ответ пустой), вопросы-заглушки отбрасываются. Текст и комментарии
//  чистятся от артефактов источников (chat-префиксы, \_, \u00a0, лишняя
//  пунктуация).

import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import { importQuestionsFromFiles, bankPackages, bankTotals } from './question_bank.js';
import { syncPackagesFromBank, listBankPackages, setPackageDifficulty, getInstance } from './db.js';
import { REPO_ROOT } from './paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// --dl 4.7 [--source rating.chgk.info] — заодно проставить TrueDL импортируемым
// пакетам: сложность в ЧГК относится к пакету, а не к отдельному вопросу.
const argv = process.argv.slice(2);
const flag = (name: string): string | null => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const dlRaw = flag('--dl');
const dlSource = flag('--source') ?? 'из файла пакета';
const dl = dlRaw === null ? null : Number.parseFloat(dlRaw.replace(',', '.'));
if (dlRaw !== null && (!Number.isFinite(dl as number) || (dl as number) <= 0)) {
  console.error(`❌ --dl: ожидается положительное число (например --dl 4.7), получено «${dlRaw}»`);
  process.exit(1);
}

const candidates = [
  argv.find((a) => !a.startsWith('--') && a !== dlRaw && a !== dlSource),
  process.env.BANK_SOURCE_DIR,
  // Пакет, который лежит в репозитории (BINGO TG), идёт первым: без аргумента
  // `npm run import-bank` должен импортировать именно его, а не искать примеры
  // в src/. Порядок важен, потому что сюда попадает первый существующий путь.
  resolve(__dirname, '..', 'data', 'bingo_tg'),
  resolve(__dirname, '..', 'questions'),
  resolve(REPO_ROOT, 'questions'),
  resolve(REPO_ROOT, 'src'),
  __dirname,
].filter(Boolean) as string[];

const dir = candidates.find((c) => existsSync(c));
if (!dir) {
  console.error(`❌ Каталог с JSON не найден. Пробовали: ${candidates.join(', ')}`);
  process.exit(1);
}

console.log(`📚 Банк: ${process.env.DB_FILE || resolve(__dirname, '..', 'hermes_chgk.db')}`);
console.log(`📂 Каталог с JSON: ${dir}\n`);

const stats = importQuestionsFromFiles(dir);

let inserted = 0;
let present = 0;
let noAnswer = 0;
let noText = 0;
let withComment = 0;
let placeholder = 0;

for (const s of stats) {
  console.log(`── ${s.file}  [${s.packageId}]`);
  console.log(
    `   всего ${s.total} | новых ${s.inserted} | уже в банке ${s.alreadyPresent} | ` +
      `без ответа ${s.withoutAnswer} | с комментарием ${s.withComment} | с картинкой ${s.withMedia} | без текста ${s.skippedNoText} | заглушек ${s.skippedPlaceholder}`
  );
  for (const e of s.errors) console.log(`   ❌ ${e}`);
  inserted += s.inserted;
  present += s.alreadyPresent;
  noAnswer += s.withoutAnswer;
  noText += s.skippedNoText;
  withComment += s.withComment;
  placeholder += s.skippedPlaceholder;
}

console.log('\n================ ИТОГ ================');
console.log(`файлов обработано: ${stats.length}`);
console.log(
  `новых: ${inserted} | уже было: ${present} | без ответа в источнике: ${noAnswer} | ` +
    `с комментарием: ${withComment} | без текста: ${noText} | заглушек: ${placeholder}`
);

const db = getInstance();
const totals = bankTotals();

console.log(
  `в банке всего: ${totals.total} | пригодных к игре: ${totals.playable} | ждут ответа: ${totals.missingAnswer}`
);

// Сложность — свойство пакета (TrueDL). Добиваем справочник новыми пакетами и,
// если задан --dl, проставляем значение всем пакетам из этого импорта.
const added = syncPackagesFromBank();
if (dl !== null) {
  for (const s of stats) setPackageDifficulty(s.packageId, dl, dlSource);
}
console.log(
  `пакеты (справочник: +${added}):` +
    (dl !== null ? ` TrueDL ${dl} → ${[...new Set(stats.map((s) => s.packageId))].join(', ')}` : '')
);
for (const p of listBankPackages()) {
  console.log(
    `  ${p.packageId}: ${p.questions} вопр.` +
      ` | TrueDL ${p.difficultyDl ?? '—'}${p.difficultySource ? ` (${p.difficultySource})` : ''}`
  );
}

const quick = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
console.log(`quick_check: ${quick.quick_check}`);
