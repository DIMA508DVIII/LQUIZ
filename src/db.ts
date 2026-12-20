// ===================================================================
//  db.ts — схема БД + helpers по вопросам (better-sqlite3)
// ===================================================================

import Database from 'better-sqlite3';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { RawQuestion, DBQuestion, ArchiveQuestion, ArchivedSession } from './types.js';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, statSync, readFileSync, rmSync, renameSync, chownSync } from 'node:fs';
import { dirname as pathDirname, resolve } from 'node:path';
import { normalizeText, questionKey } from './question_key.js';
import { extractInlineMedia } from './media_url.js';
import { classifyHintEcho } from './hint_echo.js';
import { mainAnswerFrom, zachetFromAnswer } from './answer_clean.js';
import { ensureSessionTables } from './session_schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Оригинал БД: improved/hermes_chgk.db (или DB_FILE, если задан явно).
// Рабочий путь может отличаться от оригинала — см. configureDatabase().
const ORIGINAL_DB_PATH = process.env.DB_FILE || join(__dirname, '..', 'hermes_chgk.db');

let DB_PATH = ORIGINAL_DB_PATH;
let usingCopy = false;

/** Путь, с которым реально работаем (для логов и /status). */
export function dbPath(): string {
  return DB_PATH;
}

/** true, если работаем с локальной копией на ext4. */
export function isUsingCopy(): boolean {
  return usingCopy;
}

interface CopySidecar {
  src_mtime_ms: number;
  src_size: number;
  copied_at: string;
}

function sourceSignature(path: string): { mtimeMs: number; size: number } | undefined {
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return undefined;
  }
}

function readSidecar(path: string): CopySidecar | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as CopySidecar;
  } catch {
    return undefined;
  }
}

function vacuumInto(sourcePath: string, targetPath: string): void {
  for (const stale of [targetPath, `${targetPath}-wal`, `${targetPath}-shm`]) {
    try {
      rmSync(stale, { force: true });
    } catch {
      /* файла нет — и хорошо */
    }
  }
  const src = new Database(sourcePath);
  try {
    // VACUUM INTO даёт консистентную копию с учётом WAL и без мусора.
    src.prepare('VACUUM INTO ?').run(targetPath);
  } finally {
    src.close();
  }
}

/**
 * Копирует банк в локальный каталог на ext4 и переключает работу на копию.
 *
 * Зачем: /mnt/c — это drvfs, там GET /status отвечает 410 мс против 1.8 мс на
 * ext4, а партия на 500 команд идёт 34.8 с вместо 28.1 с. Копия снимается
 * один раз при старте (VACUUM INTO) и переиспользуется, пока оригинал не
 * изменился; изменения копии при остановке сливаются назад (syncBackToOriginal).
 *
 * Копия не делается, если задан DB_FILE (явный путь важнее скорости) или
 * DB_COPY_DIR выключен.
 */
export function configureDatabase(copyDir: string): void {
  DB_PATH = ORIGINAL_DB_PATH;
  usingCopy = false;

  const dir = (copyDir || '').trim();
  if (process.env.DB_FILE) return; // явный путь — не трогаем
  if (!dir || ['off', '0', 'no', 'false'].includes(dir.toLowerCase())) return;

  const target = join(dir, 'hermes_chgk.db');
  const sidecarPath = `${target}.source.json`;
  const src = sourceSignature(ORIGINAL_DB_PATH);

  try {
    mkdirSync(dir, { recursive: true });
    const sidecar = readSidecar(sidecarPath);
    const targetExists = sourceSignature(target) !== undefined;
    const stale =
      !targetExists || !sidecar || !src || sidecar.src_size !== src.size || sidecar.src_mtime_ms !== src.mtimeMs;

    if (stale) {
      if (!src) throw new Error(`исходная БД не найдена: ${ORIGINAL_DB_PATH}`);
      vacuumInto(ORIGINAL_DB_PATH, target);
      if (src) {
        writeFileSync(
          sidecarPath,
          JSON.stringify({ src_mtime_ms: src.mtimeMs, src_size: src.size, copied_at: new Date().toISOString() }, null, 1)
        );
      }
      console.log(`📦 [DB] копия банка → ${target} (${Math.round((src?.size ?? 0) / 1024 / 1024)} МБ)`);
    } else {
      console.log(`📦 [DB] работаем с уже снятой копией: ${target}`);
    }
    DB_PATH = target;
    usingCopy = true;
    // Владелец — как у родительского каталога (/home/dima → dima), иначе сервер,
    // запущенный от dima, не сможет писать в свою же копию.
    try {
      const parent = statSync(pathDirname(dir));
      chownSync(dir, parent.uid, parent.gid);
      for (const f of [target, sidecarPath]) {
        try {
          chownSync(f, parent.uid, parent.gid);
        } catch {
          /* файла ещё нет — не страшно */
        }
      }
    } catch {
      /* chown доступен только root — на остальных машинах пропускаем */
    }
  } catch (err) {
    DB_PATH = ORIGINAL_DB_PATH;
    usingCopy = false;
    console.warn(
      `⚠️  [DB] копию в ${dir} сделать не удалось (${(err as Error).message}) — работаю с оригиналом ${ORIGINAL_DB_PATH}`
    );
  }
}

/**
 * Сливает копию обратно в оригинал: результаты партии (match_answers,
 * leaderboard, questions_arch) не должны теряться при рестарте.
 * Пишем через временный файл и rename, чтобы оригинал не остался полурванным.
 */
export function syncBackToOriginal(): void {
  if (!usingCopy || DB_PATH === ORIGINAL_DB_PATH) return;

  const tmp = `${ORIGINAL_DB_PATH}.sync.tmp`;
  try {
    const copy = new Database(DB_PATH);
    try {
      copy.pragma('wal_checkpoint(TRUNCATE)');
      copy.prepare('VACUUM INTO ?').run(tmp);
    } finally {
      copy.close();
    }
    for (const stale of [`${ORIGINAL_DB_PATH}-wal`, `${ORIGINAL_DB_PATH}-shm`]) {
      try {
        rmSync(stale, { force: true });
      } catch {
        /* нет — ок */
      }
    }
    renameSync(tmp, ORIGINAL_DB_PATH);
    const src = sourceSignature(ORIGINAL_DB_PATH);
    if (src) {
      writeFileSync(
        `${DB_PATH}.source.json`,
        JSON.stringify(
          { src_mtime_ms: src.mtimeMs, src_size: src.size, copied_at: new Date().toISOString() },
          null,
          1
        )
      );
    }
    console.log(`📦 [DB] результаты слиты обратно в ${ORIGINAL_DB_PATH}`);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    console.error(`❌ [DB] не удалось слить копию обратно: ${(err as Error).message}`);
  }
}

let db: Database.Database | undefined;

// -----------------------------------------------------------------
//  Public API
// -----------------------------------------------------------------

export function getInstance(): Database.Database {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    try {
      createSchema();
    } catch (error) {
      // Без этого «база новее кода» оставляла бы открытое соединение, и
      // следующий вызов getInstance() отдал бы БД, которую никто не проверил.
      db.close();
      db = undefined;
      throw error;
    }
  }
  return db;
}

export function closeInstance(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}

// -----------------------------------------------------------------
//  Schema
// -----------------------------------------------------------------

// Версия схемы БД. Растёт вместе с миграциями; база помнит свою версию в
// PRAGMA user_version, а журнал применённых шагов лежит в schema_migrations.
// Правило: шаг с версией N выполняется ровно один раз и переводит схему N-1 → N.
export const SCHEMA_VERSION = 7;

interface SchemaStep {
  version: number;
  name: string;
  run: () => void;
}

// Шаг 1 — вся схема, накопленная до версионирования: существующие базы уже
// имеют эти таблицы и колонки, поэтому шаг идемпотентен (IF NOT EXISTS и
// проверки PRAGMA table_info) и просто проставляет версию.
const SCHEMA_STEPS: SchemaStep[] = [
  {
    version: 1,
    name: 'базовая схема: таблицы, медиа-колонки, base64-раздатки, вьюхи банка',
    run: () => {
      createTables();
      migrateBankAnswerNullable();
      ensureBankMediaColumns();
      ensureBankPlayableFlag();
      migrateInlineImagesToMedia();
      migrateInlineDataImagesToMedia();
      stripDataImagesFromComments();
      classifyAnswerSuggestions();
      ensureBankViews();
      ensureArchiveLayout();
      ensureQuestionsMediaColumns();
      ensureArchiveMediaColumn();
    },
  },
  {
    version: 2,
    name: 'атрибуция банка: author, tournament, source_url',
    run: () => {
      ensureBankAttributionColumns();
    },
  },
  {
    version: 3,
    name: 'сложность и правила зачёта: difficulty, accepted_answers, rejected_answers',
    run: () => {
      ensureScoringColumns();
    },
  },
  {
    version: 4,
    name: 'сложность пакета (TrueDL) в таблице packages',
    run: () => {
      ensurePackagesTable();
    },
  },
  {
    version: 5,
    name: 'ротация колоды: play_count и last_played_at в question_bank',
    run: () => {
      ensureBankPlayColumns();
    },
  },
  {
    version: 6,
    name: 'ответы банка: хвостовое «Зачёт:» в accepted_answers, чистка пунктуации',
    run: () => {
      normalizeBankAnswers();
    },
  },
  {
    version: 7,
    name: 'история партий: game_sessions, game_session_questions, game_answers, session_history + вьюхи',
    run: () => {
      ensureSessionTables(getInstance());
    },
  },
];

function createSchema(): void {
  const dbRef = getInstance();
  const version = Number(dbRef.pragma('user_version', { simple: true }) || 0);

  // База новее кода: старый сервер не знает про новые колонки и молча писал бы
  // в полузнакомую схему. Честнее не стартовать вовсе.
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `база новее кода: схема ${version}, код знает ${SCHEMA_VERSION}. ` +
        'Обновите сервер или укажите другую БД через DB_FILE — работать на ' +
        'схеме, которую этот код не проверял, нельзя.'
    );
  }

  dbRef.exec(`
    -- журнал миграций: по нему видно, какие шаги эта база уже прошла
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  if (version === SCHEMA_VERSION) return;

  const record = dbRef.prepare(
    'INSERT OR REPLACE INTO schema_migrations (version, name) VALUES (?, ?)'
  );

  for (const step of SCHEMA_STEPS) {
    if (step.version <= version) continue;
    const started = Date.now();
    dbRef.transaction(() => {
      step.run();
      record.run(step.version, step.name);
      dbRef.pragma(`user_version = ${step.version}`);
    })();
    console.log(
      `🔧 [DB] схема ${version} → ${step.version} «${step.name}»: ${Date.now() - started} мс`
    );
  }
}

// Шаг 5: ротация колоды «по сыгранности» хранится в самом банке.
// Раньше признак «уже играли» брался из questions_arch, но архив хранит только
// последнюю партию комнаты (ключ game_id+question_no): после третьей игры в той
// же комнате первая колода снова выглядела свежей. play_count/last_played_at
// переживают переигровки и не зависят от комнаты.
function ensureBankPlayColumns(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('question_bank')").all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  if (!columns.has('play_count')) {
    dbRef.exec('ALTER TABLE question_bank ADD COLUMN play_count INTEGER DEFAULT 0');
  }
  if (!columns.has('last_played_at')) {
    dbRef.exec('ALTER TABLE question_bank ADD COLUMN last_played_at TEXT');
  }
  dbRef.exec('CREATE INDEX IF NOT EXISTS idx_bank_play ON question_bank(play_count, last_played_at)');

  // Бэкфилл на существующей базе: то, что уже есть в архиве показов, считаем
  // сыгранным — иначе после миграции колода начнётся со старых вопросов.
  const archived = dbRef
    .prepare(
      `SELECT question_text, MAX(COALESCE(played_at, created_at)) AS last
         FROM questions_arch
        GROUP BY question_text`
    )
    .all() as Array<{ question_text: string; last: string | null }>;
  const mark = dbRef.prepare(
    `UPDATE question_bank
        SET play_count = CASE WHEN COALESCE(play_count, 0) = 0 THEN 1 ELSE play_count END,
            last_played_at = ?
      WHERE question_text_norm = ? AND COALESCE(play_count, 0) = 0`
  );
  for (const row of archived) {
    mark.run(row.last ?? null, normalizeText(row.question_text));
  }
}

// Шаг 6: «Зачёт: …», прилипший к answer, уезжает в accepted_answers, а хвостовая
// пунктуация (254 из 400 ответов кончались точкой) снимается. Правила — те же,
// что у импортёра (answer_clean.ts), поэтому переимпорт не создаст дубль.
function normalizeBankAnswers(): void {
  const dbRef = getInstance();
  const rows = dbRef
    .prepare(
      "SELECT question_key, answer, accepted_answers FROM question_bank WHERE answer IS NOT NULL AND trim(answer) <> ''"
    )
    .all() as Array<{ question_key: string; answer: string; accepted_answers: string | null }>;
  const update = dbRef.prepare(
    'UPDATE question_bank SET answer = ?, accepted_answers = ? WHERE question_key = ?'
  );

  let answered = 0;
  let zachetAdded = 0;
  for (const row of rows) {
    const cleanAnswerText = mainAnswerFrom(row.answer);
    const zachet = zachetFromAnswer(row.answer);
    const hadZachetInAnswer = zachet !== null;
    let accepted = row.accepted_answers;
    if (zachet) {
      if (!accepted || !accepted.trim()) {
        accepted = zachet;
      } else {
        const existing = accepted.split(';').map((s) => s.trim()).filter(Boolean);
        const additions = zachet
          .split('; ')
          .filter((z) => !existing.some((e) => e.toLowerCase() === z.toLowerCase()));
        if (additions.length) accepted = [...existing, ...additions].join('; ');
      }
    }
    const changedText = cleanAnswerText !== row.answer;
    const changedAccepted = (accepted ?? null) !== (row.accepted_answers ?? null);
    if (changedText || changedAccepted) {
      update.run(cleanAnswerText, accepted ?? null, row.question_key);
      answered += 1;
      if (hadZachetInAnswer) zachetAdded += 1;
    }
  }
  console.log(
    `🔧 [DB] ответы банка: обновлено ${answered} из ${rows.length}, «Зачёт:» перенесён в accepted_answers у ${zachetAdded}`
  );
}

function createTables(): void {
  const dbRef = getInstance();

  dbRef.exec(`
    CREATE TABLE IF NOT EXISTS questions (
      game_id TEXT NOT NULL,
      question_id INTEGER NOT NULL,
      question_text TEXT NOT NULL,
      correct_answer_id TEXT NOT NULL,
      comment TEXT,
      package_id TEXT,
      -- копия media_* из банка: без этого картинка терялась при старте игры
      media_path TEXT,
      media_kind TEXT,
      media_desc TEXT,
      PRIMARY KEY (game_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS match_answers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id TEXT NOT NULL,
      question_id INTEGER NOT NULL,
      team_id TEXT NOT NULL,
      team_answer TEXT NOT NULL,
      is_correct BOOLEAN DEFAULT 0,
      submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_on_time BOOLEAN DEFAULT 0,
      UNIQUE(game_id, question_id, team_id)
    );

    CREATE TABLE IF NOT EXISTS leaderboard (
      game_id TEXT NOT NULL,
      team_id TEXT NOT NULL,
      score INTEGER DEFAULT 0,
      PRIMARY KEY (game_id, team_id)
    );

    -- Порядок показа храним явно (game_id + question_no): id растёт по вставке,
    -- а повторно сыгранный вопрос остаётся на старом id, из-за чего список шёл
    -- не в том порядке, в каком вопросы задавались.
    CREATE TABLE IF NOT EXISTS questions_arch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id TEXT,
      question_no INTEGER,
      question_text TEXT NOT NULL,
      correct_answer_id TEXT NOT NULL,
      comment TEXT,
      package_id TEXT,
      source_file TEXT,
      media_path TEXT,
      played_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(game_id, question_no)
    );

    -- Банк вопросов: ключ по тексту вопроса, только вопросы с заполненным ответом.
    -- Источник колоды по умолчанию, когда JSON для старта не передан.
    -- answer может быть пустым: такой вопрос хранится в банке, но в игровую
    -- сессию не попадает, пока ответ не заполнят (см. v_bank_playable).
    CREATE TABLE IF NOT EXISTS question_bank (
      question_key TEXT PRIMARY KEY,
      question_text TEXT NOT NULL,
      question_text_norm TEXT NOT NULL UNIQUE,
      answer TEXT,
      comment TEXT,
      package_id TEXT,
      source_file TEXT,
      media_path TEXT,
      media_kind TEXT,
      media_desc TEXT,
      needs_media INTEGER,
      -- 1 — вопрос помечен «не играть» (в колоду не попадает, из банка не удаляется)
      not_playable INTEGER DEFAULT 0,
      not_playable_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_bank_package ON question_bank(package_id);
    CREATE INDEX IF NOT EXISTS idx_ma_game ON match_answers(game_id);
    CREATE INDEX IF NOT EXISTS idx_ma_question ON match_answers(question_id);
    CREATE INDEX IF NOT EXISTS idx_lb_game ON leaderboard(game_id);
  `);
}

// media_* появились позже: у существующих БД этих колонок нет — добавляем.
function ensureBankMediaColumns(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('question_bank')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const wanted: Array<[string, string]> = [
    ['media_path', 'TEXT'],
    ['media_kind', 'TEXT'],
    ['media_desc', 'TEXT'],
    // 1 — без картинки вопрос не понять (решает, играбелен ли текст без media)
    ['needs_media', 'INTEGER'],
  ];
  for (const [name, type] of wanted) {
    if (!columns.has(name)) dbRef.exec(`ALTER TABLE question_bank ADD COLUMN ${name} ${type}`);
  }
}

// Вьюхи банка: играбельные вопросы и «очередь на ответ».
// Вьюхи пересоздаются на каждом старте (DROP + CREATE): CREATE VIEW IF NOT
// EXISTS оставлял старую версию v_bank_playable, которая не знала ни про media,
// ни про стоп-флаг.
const BANK_VIEWS_SQL = `
  DROP VIEW IF EXISTS v_bank_playable;
  DROP VIEW IF EXISTS v_bank_missing_answer;

  -- Играбельный = есть ответ, нет стоп-флага «не играть», и если без картинки
  -- вопрос не понять — картинка указана.
  CREATE VIEW v_bank_playable AS
    SELECT * FROM question_bank
     WHERE answer IS NOT NULL AND trim(answer) <> ''
       AND COALESCE(not_playable, 0) = 0
       AND NOT (COALESCE(needs_media, 0) = 1 AND ifnull(trim(media_path), '') = '');

  CREATE VIEW v_bank_missing_answer AS
    SELECT question_key, question_text, package_id, source_file
      FROM question_bank
     WHERE answer IS NULL OR trim(answer) = '';
`;

// Картинка к вопросу жила только в банке: в копию комнаты (questions) она не
// переносилась, поэтому в игру не доезжала. Добавляем колонки к существующим БД.
function ensureQuestionsMediaColumns(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('questions')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const wanted: Array<[string, string]> = [
    ['media_path', 'TEXT'],
    ['media_kind', 'TEXT'],
    ['media_desc', 'TEXT'],
  ];
  for (const [name, type] of wanted) {
    if (!columns.has(name)) dbRef.exec(`ALTER TABLE questions ADD COLUMN ${name} ${type}`);
  }
}

// В архиве картинка нужна для разбора спорных вопросов в админке.
function ensureArchiveMediaColumn(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('questions_arch')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!columns.has('media_path')) dbRef.exec('ALTER TABLE questions_arch ADD COLUMN media_path TEXT');
}

// Стоп-флаг «не играть»: вопрос остаётся в банке (текст, ответ, комментарий),
// но в колоду не попадает. Нужен, когда картинку взять негде или вопрос
// оказался непригодным, а терять запись не хочется.
function ensureBankPlayableFlag(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('question_bank')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const wanted: Array<[string, string]> = [
    ['not_playable', 'INTEGER DEFAULT 0'],
    ['not_playable_reason', 'TEXT'],
  ];
  for (const [name, type] of wanted) {
    if (!columns.has(name)) dbRef.exec(`ALTER TABLE question_bank ADD COLUMN ${name} ${type}`);
  }
}

// Атрибуция вопроса: кто автор, из какого турнира/пакета он пришёл и где лежит
// разбор. Без этих колонок импорт из Telegram-канала терял авторство навсегда:
// в банке были только package_id и source_file (имя JSON-файла).
function ensureBankAttributionColumns(): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('question_bank')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const wanted: Array<[string, string]> = [
    ['author', 'TEXT'],
    ['tournament', 'TEXT'],
    ['source_url', 'TEXT'],
  ];
  for (const [name, type] of wanted) {
    if (!columns.has(name)) dbRef.exec(`ALTER TABLE question_bank ADD COLUMN ${name} ${type}`);
  }
}

// Сложность и правила зачёта живут и в банке, и в копии комнаты:
// колода собирается из банка в `questions` при старте игры, а скоринг читает
// уже копию комнаты, поэтому колонки нужны в обеих таблицах.
const SCORING_COLUMNS: Array<[string, string]> = [
  // средняя сложность турнира (1–5) или оценка вопроса; NULL — не проставлена
  ['difficulty', 'REAL'],
  // зачёт: доп. ответы через «;» — принимаются наравне с основным
  ['accepted_answers', 'TEXT'],
  // незачёт: ответы через «;» — не принимаются, даже если совпали
  ['rejected_answers', 'TEXT'],
];

function addColumns(table: string, wanted: Array<[string, string]>): void {
  const dbRef = getInstance();
  const columns = new Set(
    (dbRef.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  for (const [name, type] of wanted) {
    if (!columns.has(name)) dbRef.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

function ensureScoringColumns(): void {
  addColumns('question_bank', SCORING_COLUMNS);
  addColumns('questions', SCORING_COLUMNS);
}

// Сложность — характеристика ПАКЕТА (как TrueDL на rating.chgk.info), а не оценка
// отдельного вопроса: в ЧГК трудность считается по всему турниру/пакету сразу.
// Держим её в справочнике `packages`, чтобы не дублировать одно число в каждой
// строке банка и не выдумывать сложность вопросам, у которых её нет.
function ensurePackagesTable(): void {
  const dbRef = getInstance();
  dbRef.exec(`
    CREATE TABLE IF NOT EXISTS packages (
      package_id TEXT PRIMARY KEY,
      title TEXT,
      -- TrueDL пакета: меньше — проще. NULL — не заполнено (не «ноль»).
      difficulty_dl REAL,
      -- откуда взято: rating.chgk.info, вручную, из файла пакета
      difficulty_source TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  syncPackagesFromBank();
}

/** Добить справочник пакетами, которые уже есть в банке (идемпотентно). */
export function syncPackagesFromBank(): number {
  return getInstance()
    .prepare(
      `INSERT OR IGNORE INTO packages (package_id)
         SELECT DISTINCT package_id FROM question_bank WHERE ifnull(package_id, '') <> ''`
    )
    .run().changes;
}

// Часть пакета KRUG_SET держит раздатку тегом прямо в тексте вопроса
// (<img src="/images/…">), из-за чего клиент показывал игроку кусок HTML:
// он рендерит текст через textContent. Тег вынимаем в media_path, текст чистим.
// Ключ вопроса считается по тексту, поэтому строку пере-ключаем (вместе с
// подсказками ИИ) — иначе следующий импорт создал бы дубль.
function migrateInlineImagesToMedia(): void {
  const dbRef = getInstance();
  const rows = dbRef
    .prepare(
      "SELECT question_key, question_text, media_path FROM question_bank WHERE question_text LIKE '%<img%'"
    )
    .all() as Array<{ question_key: string; question_text: string; media_path: string | null }>;
  if (rows.length === 0) return;

  const hasSuggestions = Boolean(
    dbRef
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'answer_suggestions'")
      .get()
  );

  let moved = 0;
  let merged = 0;

  dbRef.transaction(() => {
    for (const row of rows) {
      const { text, media } = extractInlineMedia(row.question_text);
      if (!text || text === row.question_text) continue;

      const norm = normalizeText(text);
      const key = questionKey(text);
      const clash = dbRef
        .prepare('SELECT question_key FROM question_bank WHERE question_key = ? OR question_text_norm = ?')
        .get(key, norm) as { question_key: string } | undefined;

      if (clash && clash.question_key !== row.question_key) {
        // чистая копия уже в банке — строка с тегом лишняя
        dbRef.prepare('DELETE FROM question_bank WHERE question_key = ?').run(row.question_key);
        merged++;
        continue;
      }

      dbRef
        .prepare(
          `UPDATE question_bank
              SET question_key = ?, question_text = ?, question_text_norm = ?,
                  media_path = COALESCE(media_path, ?)
            WHERE question_key = ?`
        )
        .run(key, text, norm, media, row.question_key);

      if (hasSuggestions) {
        dbRef
          .prepare('UPDATE OR IGNORE answer_suggestions SET question_key = ? WHERE question_key = ?')
          .run(key, row.question_key);
        dbRef
          .prepare('UPDATE OR IGNORE answer_suggestion_skips SET question_key = ? WHERE question_key = ?')
          .run(key, row.question_key);
      }
      moved++;
    }
  })();

  console.log(
    `🔧 [BANK] раздатка из текста вынесена в media_path: ${moved} вопросов` +
      (merged ? `, схлопнуто дублей ${merged}` : '')
  );
}

// Картинка раздатки бывает не файлом и не <img>, а data-URI прямо в тексте:
// OCR-импорт вставил в вопрос мегабайт base64 (`![Image](data:image/png;base64,…)`),
// и такой текст уезжал в игру целиком. Вынимаем в файл qstns/qsns_pics, ставим
// media_path, тексту оставляем только сам вопрос.
const DATA_IMAGE_RE = /!\[Image\]\(data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)\)/g;

// «[Раздаточный материал:*  <картинка>  подпись  *]*» — обёртку убираем, но
// подпись внутри оставляем: в ней бывает часть вопроса (название картины с
// пропуском). Скобки и звёздочки — разметка импорта, они игроку не нужны.
function stripRazdatkaWrapper(value: string): string {
  const match = value.match(/^\s*\[\s*Раздаточный материал:([\s\S]*?)\]\s*\*?\s*/i);
  if (!match) return value;
  const inner = match[1].replace(/^[\s*]+/, '').replace(/[\s*]+$/, '').trim();
  const rest = value.slice(match[0].length).replace(/^\s*\*+\s*/, '');
  return inner ? `${inner}\n\n${rest}` : rest;
}

function bankMediaDir(): string {
  // ровно тот каталог, который раздаёт роут /media (см. server.ts)
  return join(resolve(__dirname, '..', '..'), 'qstns', 'qsns_pics');
}

function migrateInlineDataImagesToMedia(): void {
  const dbRef = getInstance();
  const rows = dbRef
    .prepare(
      `SELECT question_key, question_text, media_path, needs_media
         FROM question_bank
        WHERE question_text LIKE '%data:image/%base64,%'`
    )
    .all() as Array<{
    question_key: string;
    question_text: string;
    media_path: string | null;
    needs_media: number | null;
  }>;
  if (rows.length === 0) return;

  const hasSuggestions = Boolean(
    dbRef
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'answer_suggestions'")
      .get()
  );

  let moved = 0;
  let bytes = 0;
  const dir = bankMediaDir();

  dbRef.transaction(() => {
    for (const row of rows) {
      const images: Array<{ ext: string; data: Buffer }> = [];
      const text = row.question_text
        .replace(DATA_IMAGE_RE, (_match, ext: string, payload: string) => {
          images.push({ ext: ext.toLowerCase(), data: Buffer.from(payload.replace(/\s+/g, ''), 'base64') });
          return '';
        })
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n');

      const cleanedText = stripRazdatkaWrapper(text).trim();

      if (images.length === 0 || !cleanedText) continue;

      // файл кладём рядом с остальными раздатками, имя — от содержимого
      let media = row.media_path;
      if (!media) {
        const digest = createHash('sha1').update(images[0].data).digest('hex').slice(0, 12);
        const fileName = `inline_${digest}.${images[0].ext === 'jpeg' ? 'jpg' : images[0].ext}`;
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, fileName), images[0].data);
          media = `qsns_pics/${fileName}`;
          bytes += images[0].data.byteLength;
        } catch (error) {
          console.warn(`⚠️  [BANK] не удалось записать раздатку ${fileName}: ${String(error)}`);
        }
      }

      const norm = normalizeText(cleanedText);
      const key = questionKey(cleanedText);
      const clash = dbRef
        .prepare('SELECT question_key FROM question_bank WHERE question_key = ? OR question_text_norm = ?')
        .get(key, norm) as { question_key: string } | undefined;

      if (clash && clash.question_key !== row.question_key) {
        dbRef.prepare('DELETE FROM question_bank WHERE question_key = ?').run(row.question_key);
        continue;
      }

      dbRef
        .prepare(
          `UPDATE question_bank
              SET question_key = ?, question_text = ?, question_text_norm = ?,
                  media_path = COALESCE(media_path, ?), media_kind = COALESCE(media_kind, 'graphics'),
                  needs_media = 1
            WHERE question_key = ?`
        )
        .run(key, cleanedText, norm, media, row.question_key);

      if (hasSuggestions) {
        dbRef
          .prepare('UPDATE OR IGNORE answer_suggestions SET question_key = ? WHERE question_key = ?')
          .run(key, row.question_key);
        dbRef
          .prepare('UPDATE OR IGNORE answer_suggestion_skips SET question_key = ? WHERE question_key = ?')
          .run(key, row.question_key);
      }
      moved++;
    }
  })();

  console.log(
    `🔧 [BANK] data-URI раздатки вынесены в файлы: ${moved} вопросов, ${Math.round(bytes / 1024)} КБ`
  );
}

// В комментариях те же data-URI: 941 КБ base64 в одном комментарии. Абзац-текст
// («Источник», «Автор», пояснение) оставляем, картинку выбрасываем — она не
// отображается нигде, а место занимает.
function stripDataImagesFromComments(): void {
  const dbRef = getInstance();
  const rows = dbRef
    .prepare("SELECT question_key, comment FROM question_bank WHERE comment LIKE '%data:image/%base64,%'")
    .all() as Array<{ question_key: string; comment: string }>;
  if (rows.length === 0) return;

  const update = dbRef.prepare('UPDATE question_bank SET comment = ? WHERE question_key = ?');
  let freed = 0;
  dbRef.transaction(() => {
    for (const row of rows) {
      const cleaned = row.comment
        .replace(DATA_IMAGE_RE, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      freed += row.comment.length - cleaned.length;
      update.run(cleaned, row.question_key);
    }
  })();

  console.log(
    `🔧 [BANK] base64-картинки вырезаны из комментариев: ${rows.length} шт., освобождено ${Math.round(freed / 1024)} КБ`
  );
}

// Подсказки модели часто не отвечают, а переписывают слово из вопроса
// (маску, имя героя, термин). Такие строки отсеиваем заранее — 27% очереди
// «высокой» уверенности на замере. Признак храним в answer_suggestions.echo_reason,
// чтобы по нему шёл фильтр в админке; новые подсказки классифицируются на старте.
function classifyAnswerSuggestions(): void {
  const dbRef = getInstance();
  if (!hasAnswerSuggestions()) return;

  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('answer_suggestions')").all() as Array<{ name: string }>).map(
      (c) => c.name
    )
  );
  if (!columns.has('echo_reason')) {
    dbRef.exec('ALTER TABLE answer_suggestions ADD COLUMN echo_reason TEXT');
  }

  const rows = dbRef
    .prepare(
      `SELECT s.question_key AS key, s.answer AS hint, b.question_text AS text
         FROM answer_suggestions s
         LEFT JOIN question_bank b ON b.question_key = s.question_key
        WHERE s.echo_reason IS NULL`
    )
    .all() as Array<{ key: string; hint: string; text: string | null }>;
  if (rows.length === 0) return;

  const update = dbRef.prepare('UPDATE answer_suggestions SET echo_reason = ? WHERE question_key = ?');
  const counts: Record<string, number> = {};
  dbRef.transaction(() => {
    for (const row of rows) {
      const reason = classifyHintEcho(row.hint, row.text ?? '');
      update.run(reason, row.key);
      const label = reason || 'ok';
      counts[label] = (counts[label] ?? 0) + 1;
    }
  })();

  console.log(
    `🔧 [HINTS] проверено ${rows.length}: без эха ${counts.ok ?? 0}, ` +
      `маска ${counts.mask ?? 0}, обрывок ${counts.short ?? 0}, слово из вопроса ${counts.echo ?? 0}`
  );
}

function ensureBankViews(): void {
  getInstance().exec(BANK_VIEWS_SQL);
}

// SQLite не умеет снимать NOT NULL через ALTER — пересобираем таблицу банка,
// если она была создана со старым ограничением answer NOT NULL.
function migrateBankAnswerNullable(): void {
  const dbRef = getInstance();
  const row = dbRef
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'question_bank'")
    .get() as { sql?: string } | undefined;

  if (!row?.sql || !/answer\s+TEXT\s+NOT\s+NULL/i.test(row.sql)) return;

  dbRef.transaction(() => {
    dbRef.exec(`
      DROP VIEW IF EXISTS v_bank_playable;
      DROP VIEW IF EXISTS v_bank_missing_answer;

      CREATE TABLE question_bank_new (
        question_key TEXT PRIMARY KEY,
        question_text TEXT NOT NULL,
        question_text_norm TEXT NOT NULL UNIQUE,
        answer TEXT,
        comment TEXT,
        package_id TEXT,
        source_file TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO question_bank_new
        (question_key, question_text, question_text_norm, answer, comment, package_id, source_file, created_at)
      SELECT question_key, question_text, question_text_norm, answer, comment, package_id, source_file, created_at
        FROM question_bank;
      DROP TABLE question_bank;
      ALTER TABLE question_bank_new RENAME TO question_bank;
    `);
  })();

  console.log('🔧 [BANK] answer теперь nullable: вопросы без ответа хранятся, но не играются');
}

// Архив: одна строка = один показ вопроса в комнате (game_id + question_no).
// Раньше стоял UNIQUE(question_text, package_id) + INSERT OR IGNORE: вопрос,
// сыгранный в новой комнате, оставался на старом месте, и список комнаты
// переставал соответствовать порядку игры. Меняем ключ — таблицу пересобираем,
// SQLite не умеет снимать UNIQUE через ALTER.
function ensureArchiveLayout(): void {
  const dbRef = getInstance();
  const row = dbRef
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'questions_arch'")
    .get() as { sql?: string } | undefined;
  if (!row?.sql) return;

  const columns = new Set(
    (dbRef.prepare("PRAGMA table_info('questions_arch')").all() as Array<{ name: string }>).map((c) => c.name)
  );
  const oldKey = /UNIQUE\s*\(\s*question_text\s*,\s*package_id\s*\)/i.test(row.sql);
  const upToDate =
    !oldKey && columns.has('game_id') && columns.has('question_no') && columns.has('played_at');

  if (upToDate) {
    dbRef.exec('CREATE INDEX IF NOT EXISTS idx_arch_game ON questions_arch(game_id, question_no)');
    return;
  }

  dbRef.transaction(() => {
    dbRef.exec(`
      CREATE TABLE questions_arch_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id TEXT,
        question_no INTEGER,
        question_text TEXT NOT NULL,
        correct_answer_id TEXT NOT NULL,
        comment TEXT,
        package_id TEXT,
        source_file TEXT,
        media_path TEXT,
        played_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(game_id, question_no)
      );
    `);

    const legacy = dbRef.prepare('SELECT * FROM questions_arch').all() as Array<Record<string, unknown>>;
    const insert = dbRef.prepare(`
      INSERT OR IGNORE INTO questions_arch_new
        (game_id, question_no, question_text, correct_answer_id, comment,
         package_id, source_file, media_path, played_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of legacy) {
      insert.run(
        (r.game_id as string) ?? null,
        (r.question_no as number) ?? null,
        String(r.question_text ?? ''),
        String(r.correct_answer_id ?? ''),
        (r.comment as string) ?? '',
        (r.package_id as string) ?? '',
        (r.source_file as string) ?? '',
        (r.media_path as string) ?? null,
        ((r.last_played_at as string) || (r.created_at as string) || null) as string | null,
        (r.created_at as string) ?? null
      );
    }

    dbRef.exec(`
      DROP TABLE questions_arch;
      ALTER TABLE questions_arch_new RENAME TO questions_arch;
      CREATE INDEX IF NOT EXISTS idx_arch_game ON questions_arch(game_id, question_no);
    `);
  })();

  console.log('🔧 [ARCH] архив пересобран: строка = показ вопроса, порядок игры сохраняется');
}

// -----------------------------------------------------------------
//  Questions helpers
// -----------------------------------------------------------------

export function clearQuestions(gameId: string): void {
  const dbRef = getInstance();
  dbRef.prepare('DELETE FROM questions WHERE game_id = ?').run(gameId);
  dbRef.prepare('DELETE FROM match_answers WHERE game_id = ?').run(gameId);
  dbRef.prepare('DELETE FROM leaderboard WHERE game_id = ?').run(gameId);
}

// Полная замена набора вопросов комнаты: чистим прошлый прогон и пишем новый.
export function saveQuestions(gameId: string, questions: RawQuestion[], packageId = ''): number {
  const dbRef = getInstance();
  const tx = dbRef.transaction((rows: RawQuestion[]) => {
    dbRef.prepare('DELETE FROM questions WHERE game_id = ?').run(gameId);
    dbRef.prepare('DELETE FROM match_answers WHERE game_id = ?').run(gameId);
    dbRef.prepare('DELETE FROM leaderboard WHERE game_id = ?').run(gameId);

    const insert = dbRef.prepare(`
      INSERT OR REPLACE INTO questions
        (game_id, question_id, question_text, correct_answer_id, comment, package_id,
         media_path, media_kind, media_desc, difficulty, accepted_answers, rejected_answers)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const q of rows) {
      // У колоды из банка пакет свой у каждого вопроса; в JSON-режиме один на всех.
      const questionPackage = q.packageId || packageId;
      // Сложность — свойство пакета (TrueDL): из справочника `packages`, и только
      // если там пусто — то, что пришло в файле.
      const difficulty = getPackageDifficulty(questionPackage) ?? q.difficulty ?? null;
      insert.run(
        gameId,
        q.id,
        q.text,
        q.answer || '',
        q.commentary || '',
        questionPackage,
        q.mediaPath ?? null,
        q.mediaKind ?? null,
        q.mediaDesc ?? null,
        difficulty,
        q.acceptedAnswers ?? null,
        q.rejectedAnswers ?? null
      );
    }
    return rows.length;
  });

  return tx(questions);
}

export function getQuestions(gameId: string): DBQuestion[] {
  const dbRef = getInstance();
  const stmt = dbRef.prepare(
    'SELECT * FROM questions WHERE game_id = ? ORDER BY question_id ASC'
  );
  return stmt.all(gameId) as DBQuestion[];
}

export function getQuestion(gameId: string, questionId: number): DBQuestion | undefined {
  const dbRef = getInstance();
  const stmt = dbRef.prepare(
    'SELECT * FROM questions WHERE game_id = ? AND question_id = ?'
  );
  return stmt.get(gameId, questionId) as DBQuestion | undefined;
}

export function countQuestions(gameId: string): number {
  const dbRef = getInstance();
  const row = dbRef
    .prepare('SELECT COUNT(*) AS count FROM questions WHERE game_id = ?')
    .get(gameId) as { count: number } | undefined;
  return row?.count ?? 0;
}

// Архив читается в порядке игры: свежая комната сверху, внутри комнаты —
// по номеру показа. Строки без question_no (до миграции) уходят в конец.
// -----------------------------------------------------------------
//  Банк вопросов для админки (чтение, без правок)
// -----------------------------------------------------------------

export interface BankListFilters {
  packageId?: string;
  /** '' — все, '0' — картинка не нужна, '1' — без картинки не понять, 'n' — не размечено */
  needs?: string;
  /** '' — все, 'yes' — с ответом, 'no' — без ответа */
  answer?: string;
  /** '' — все, 'yes' — есть подсказка ИИ, 'no' — нет */
  hint?: string;
  /** '' — все, 'no' — без эха (есть смысл сверять), 'yes' — только эхо */
  echo?: string;
  /** '' — любая, 'высокая' | 'средняя' | 'низкая' — уверенность модели */
  conf?: string;
}

export interface BankListRow {
  question_key: string;
  package_id: string | null;
  question_text: string;
  answer: string | null;
  comment: string | null;
  needs_media: number | null;
  media_kind: string | null;
  media_path: string | null;
  /** подсказка локальной модели (answer_suggestions), не ответ банка */
  hint: string | null;
  hint_confidence: string | null;
  /** '' — сверять есть смысл; mask/short/echo — модель переписала слово из вопроса */
  echo_reason: string | null;
}

function hasAnswerSuggestions(): boolean {
  return Boolean(
    getInstance()
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'answer_suggestions'")
      .get()
  );
}

// Ответы-подсказки лежат в отдельной таблице и могут отсутствовать (чистая БД,
// свежий клон): тогда колонки просто пустые, а не падаем на JOIN.
function bankListSnippets(): { join: string; cols: string } {
  const joins: string[] = [];
  const cols: string[] = [];

  if (hasAnswerSuggestions()) {
    joins.push('LEFT JOIN answer_suggestions s ON s.question_key = b.question_key');
    cols.push('s.answer AS hint', 's.confidence AS hint_confidence', 's.echo_reason AS echo_reason');
  } else {
    cols.push('NULL AS hint', 'NULL AS hint_confidence', 'NULL AS echo_reason');
  }

  return { join: joins.join(' '), cols: cols.join(', ') };
}

function bankListWhere(filters: BankListFilters): { sql: string; params: Record<string, unknown> } {
  const parts: string[] = ['1 = 1'];
  const params: Record<string, unknown> = {};

  if (filters.packageId) {
    parts.push('b.package_id = @packageId');
    params.packageId = filters.packageId;
  }
  if (filters.needs === '0' || filters.needs === '1') {
    parts.push('COALESCE(b.needs_media, -1) = @needs');
    params.needs = Number(filters.needs);
  }
  // 'n' — не размечено (рукописные пакеты: раздатка есть, needs_media пустой)
  if (filters.needs === 'n') parts.push('b.needs_media IS NULL');
  if (filters.answer === 'yes') parts.push("b.answer IS NOT NULL AND trim(b.answer) <> ''");
  if (filters.answer === 'no') parts.push("(b.answer IS NULL OR trim(b.answer) = '')");
  if (filters.hint === 'yes') parts.push('s.answer IS NOT NULL');
  if (filters.hint === 'no') parts.push('s.answer IS NULL');
  if (filters.conf === 'высокая' || filters.conf === 'средняя' || filters.conf === 'низкая') {
    parts.push('s.confidence = @conf');
    params.conf = filters.conf;
  }
  if (filters.echo === 'no') parts.push("ifnull(s.echo_reason, '') = ''");
  if (filters.echo === 'yes') parts.push("ifnull(s.echo_reason, '') <> ''");

  return { sql: parts.join(' AND '), params };
}

export function getBankQuestions(
  filters: BankListFilters,
  limit = 50,
  offset = 0
): BankListRow[] {
  const dbRef = getInstance();
  const { join, cols } = bankListSnippets();
  const where = bankListWhere(filters);
  return dbRef
    .prepare(
      `SELECT b.question_key, b.package_id, b.question_text, b.answer, b.comment,
              b.needs_media, b.media_kind, b.media_path, ${cols}
         FROM question_bank b
         ${join}
        WHERE ${where.sql}
        ORDER BY b.package_id, b.question_key
        LIMIT @limit OFFSET @offset`
    )
    .all({ ...where.params, limit, offset }) as BankListRow[];
}

/**
 * Принять подсказку модели как ответ банка: переносим в question_bank.answer и
 * удаляем подсказку, чтобы она не всплывала повторно. Ответ заполняем только
 * если он пустой — ручной/эталонный ответ не перетираем.
 */
export function acceptAnswerHint(questionKey: string): {
  ok: boolean;
  answer?: string;
  error?: string;
} {
  const dbRef = getInstance();
  if (!hasAnswerSuggestions()) return { ok: false, error: 'таблицы подсказок нет' };

  const suggestion = dbRef
    .prepare('SELECT answer FROM answer_suggestions WHERE question_key = ?')
    .get(questionKey) as { answer: string } | undefined;
  if (!suggestion) return { ok: false, error: 'подсказки для этого вопроса нет' };

  const bankRow = dbRef
    .prepare('SELECT answer FROM question_bank WHERE question_key = ?')
    .get(questionKey) as { answer: string | null } | undefined;
  if (!bankRow) return { ok: false, error: 'вопроса нет в банке' };
  if (String(bankRow.answer ?? '').trim() !== '') {
    return { ok: false, error: 'у вопроса уже есть ответ' };
  }

  const answer = String(suggestion.answer ?? '')
    .replace(/\s*\*{3,}\s*$/, '')
    .trim();
  if (!answer) return { ok: false, error: 'пустой ответ модели' };

  dbRef.transaction(() => {
    dbRef.prepare('UPDATE question_bank SET answer = ? WHERE question_key = ?').run(answer, questionKey);
    dbRef.prepare('DELETE FROM answer_suggestions WHERE question_key = ?').run(questionKey);
  })();

  return { ok: true, answer };
}

/**
 * Записать свой ответ в банк (кнопка «Записать» на странице банка).
 * Эталон не перетираем: при уже заполненном ответе нужен overwrite.
 * Подсказку модели после решения удаляем — она больше не нужна.
 */
export function setBankAnswer(
  questionKey: string,
  answer: string,
  options: { overwrite?: boolean } = {}
): { ok: boolean; answer?: string; error?: string } {
  const dbRef = getInstance();
  const row = dbRef
    .prepare('SELECT answer FROM question_bank WHERE question_key = ?')
    .get(questionKey) as { answer: string | null } | undefined;
  if (!row) return { ok: false, error: 'вопроса нет в банке' };

  const clean = String(answer ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return { ok: false, error: 'пустой ответ' };
  if (String(row.answer ?? '').trim() !== '' && !options.overwrite) {
    return { ok: false, error: 'у вопроса уже есть ответ' };
  }

  dbRef.transaction(() => {
    dbRef.prepare('UPDATE question_bank SET answer = ? WHERE question_key = ?').run(clean, questionKey);
    if (hasAnswerSuggestions()) {
      dbRef.prepare('DELETE FROM answer_suggestions WHERE question_key = ?').run(questionKey);
    }
  })();

  return { ok: true, answer: clean };
}

export function countBankQuestions(filters: BankListFilters): number {
  const dbRef = getInstance();
  const { join } = bankListSnippets();
  const where = bankListWhere(filters);
  return (
    dbRef
      .prepare(`SELECT COUNT(*) AS cnt FROM question_bank b ${join} WHERE ${where.sql}`)
      .get(where.params) as { cnt: number }
  ).cnt;
}

/** Пакет в справочнике: TrueDL и сколько его вопросов лежит в банке. */
export interface PackageInfo {
  packageId: string;
  title: string | null;
  questions: number;
  /** TrueDL пакета (меньше — проще), NULL — не заполнено */
  difficultyDl: number | null;
  difficultySource: string | null;
}

/** Пакеты банка со сложностью — для чипов и таблицы на странице. */
export function listBankPackages(): PackageInfo[] {
  return getInstance()
    .prepare(
      `SELECT p.package_id AS packageId, p.title AS title, p.difficulty_dl AS difficultyDl,
              p.difficulty_source AS difficultySource,
              (SELECT COUNT(*) FROM question_bank b WHERE b.package_id = p.package_id) AS questions
         FROM packages p
        WHERE EXISTS (SELECT 1 FROM question_bank b WHERE b.package_id = p.package_id)
        ORDER BY questions DESC, p.package_id`
    )
    .all() as PackageInfo[];
}

/** TrueDL пакета — сложность наследуется всеми вопросами пакета. */
export function getPackageDifficulty(packageId: string | null | undefined): number | null {
  if (!packageId) return null;
  const row = getInstance()
    .prepare('SELECT difficulty_dl FROM packages WHERE package_id = ?')
    .get(packageId) as { difficulty_dl: number | null } | undefined;
  return row?.difficulty_dl ?? null;
}

/** Проставить TrueDL пакету. NULL — стереть значение (не «ноль»). */
export function setPackageDifficulty(
  packageId: string,
  difficultyDl: number | null,
  source: string | null = 'вручную'
): void {
  const id = packageId.trim();
  if (!id) throw new Error('пустой package_id');
  getInstance()
    .prepare(
      `INSERT INTO packages (package_id, difficulty_dl, difficulty_source)
       VALUES (@id, @dl, @src)
       ON CONFLICT(package_id) DO UPDATE SET
         difficulty_dl = excluded.difficulty_dl,
         difficulty_source = excluded.difficulty_source,
         updated_at = CURRENT_TIMESTAMP`
    )
    .run({ id, dl: difficultyDl, src: difficultyDl === null ? null : source });
}

export function getArchivedQuestions(
  limit = 50,
  offset = 0,
  gameId?: string
): ArchiveQuestion[] {
  const dbRef = getInstance();
  if (gameId) {
    return dbRef
      .prepare(
        `SELECT * FROM questions_arch
          WHERE game_id = ?
          ORDER BY question_no IS NULL, COALESCE(question_no, id) ASC, id ASC
          LIMIT ? OFFSET ?`
      )
      .all(gameId, limit, offset) as ArchiveQuestion[];
  }

  // Порядок: свежая комната сверху, внутри комнаты — как вопросы задавались.
  // session_last считается по комнате целиком: отметки played_at у строк одной
  // игры могут разъехаться на секунды, и без группировки список рвался.
  return dbRef
    .prepare(
      `SELECT * FROM (
         SELECT *,
                MAX(COALESCE(played_at, created_at)) OVER (PARTITION BY game_id) AS session_last
           FROM questions_arch
       )
        ORDER BY session_last DESC,
                 game_id DESC,
                 question_no IS NULL,
                 COALESCE(question_no, id) ASC,
                 id ASC
        LIMIT ? OFFSET ?`
    )
    .all(limit, offset) as ArchiveQuestion[];
}

export function countArchivedQuestions(gameId?: string): number {
  const dbRef = getInstance();
  const row = (
    gameId
      ? dbRef.prepare('SELECT COUNT(*) AS count FROM questions_arch WHERE game_id = ?').get(gameId)
      : dbRef.prepare('SELECT COUNT(*) AS count FROM questions_arch').get()
  ) as { count: number } | undefined;
  return row?.count ?? 0;
}

// Комнаты в архиве — для переключателя на странице.
export function listArchivedSessions(): ArchivedSession[] {
  const dbRef = getInstance();
  return dbRef
    .prepare(
      `SELECT game_id AS gameId,
              COUNT(*) AS questions,
              MAX(COALESCE(played_at, created_at)) AS lastPlayed
         FROM questions_arch
        GROUP BY game_id
        ORDER BY lastPlayed DESC, gameId ASC`
    )
    .all() as ArchivedSession[];
}

// Одна строка на показ: (game_id, question_no). Повторный запуск той же
// комнаты перезаписывает свою же строку, чужие комнаты не трогаются.
export function archiveQuestion(
  question: DBQuestion,
  sourceFile: string,
  questionNo?: number
): void {
  const dbRef = getInstance();
  const stmt = dbRef.prepare(`
    INSERT INTO questions_arch
      (game_id, question_no, question_text, correct_answer_id, comment,
       package_id, source_file, media_path, played_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(game_id, question_no) DO UPDATE SET
      question_text     = excluded.question_text,
      correct_answer_id = excluded.correct_answer_id,
      comment           = excluded.comment,
      package_id        = excluded.package_id,
      source_file       = excluded.source_file,
      media_path        = COALESCE(excluded.media_path, questions_arch.media_path),
      played_at         = CURRENT_TIMESTAMP
  `);
  stmt.run(
    question.game_id,
    questionNo ?? null,
    question.question_text,
    question.correct_answer_id,
    question.comment ?? '',
    question.package_id ?? '',
    sourceFile,
    question.media_path ?? null
  );
}

// Комната стала короче — подрезаем номера, которых в этой игре уже нет.
export function pruneArchivedSession(gameId: string, keepCount: number): number {
  const info = getInstance()
    .prepare('DELETE FROM questions_arch WHERE game_id = ? AND question_no > ?')
    .run(gameId, keepCount);
  return info.changes;
}
