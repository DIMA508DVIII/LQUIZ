#!/usr/bin/env node
/**
 * set_pack_difficulty.mjs — TrueDL пакета (сложность — характеристика ПАКЕТА).
 *
 * В ЧГК трудность считается не по отдельному вопросу, а по пакету/турниру целиком
 * (как TrueDL на rating.chgk.info). Здесь мы её и храним: таблица `packages`.
 * Вопросы наследуют значение пакета — в копию комнаты оно попадает при сидинге.
 *
 * Запуск:
 *   npx tsx scripts/set_pack_difficulty.mjs                 # показать пакеты
 *   npx tsx scripts/set_pack_difficulty.mjs --pack BINGO_TG --dl 4.7
 *   npx tsx scripts/set_pack_difficulty.mjs --pack BINGO_TG --dl 4.7 --source rating.chgk.info
 *   npx tsx scripts/set_pack_difficulty.mjs --pack BINGO_TG --clear
 *
 * DB_FILE=путь — работать с другой базой (по умолчанию improved/hermes_chgk.db).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBankPackages, setPackageDifficulty, syncPackagesFromBank, getInstance } from '../src/db.js';

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};

const pack = flag('--pack');
const dlRaw = flag('--dl');
const source = flag('--source');
const clear = argv.includes('--clear');
const dbPath =
  process.env.DB_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hermes_chgk.db');

syncPackagesFromBank();
const packages = listBankPackages();

if (!pack) {
  console.log(`📚 Пакеты в банке (${dbPath}):\n`);
  for (const p of packages) {
    console.log(
      `  ${p.packageId.padEnd(18)} ${String(p.questions).padStart(5)} вопр.   ` +
        `TrueDL ${p.difficultyDl ?? '—'}${p.difficultySource ? `  (${p.difficultySource})` : ''}`
    );
  }
  console.log(
    '\nПроставить: --pack <ID> --dl <число> [--source <откуда>]; стереть: --pack <ID> --clear'
  );
  process.exit(0);
}

const known = packages.find((p) => p.packageId === pack);
if (!known) {
  console.error(
    `❌ Пакет «${pack}» в банке не найден. Есть: ${packages.map((p) => p.packageId).join(', ') || '—'}`
  );
  process.exit(1);
}

if (clear) {
  setPackageDifficulty(pack, null, null);
  console.log(`🧽 ${pack}: TrueDL стёрт (вопросы пакета останутся без сложности)`);
  process.exit(0);
}

if (dlRaw === null) {
  console.error('❌ Нужен --dl <число> (например --dl 4.7) или --clear');
  process.exit(1);
}

const dl = Number.parseFloat(dlRaw.replace(',', '.'));
if (!Number.isFinite(dl) || dl <= 0 || dl > 30) {
  console.error(`❌ --dl: ожидается число 0 < DL ≤ 30, получено «${dlRaw}»`);
  process.exit(1);
}

setPackageDifficulty(pack, dl, source ?? 'вручную');
const row = getInstance()
  .prepare('SELECT difficulty_dl, difficulty_source FROM packages WHERE package_id = ?')
  .get(pack);
console.log(
  `✅ ${pack}: TrueDL ${row.difficulty_dl}` +
    `${row.difficulty_source ? ` (${row.difficulty_source})` : ''} · ${known.questions} вопросов наследуют это значение`
);
