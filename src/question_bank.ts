// ===================================================================
//  question_bank.ts — банк вопросов: импорт JSON-пакетов и выдача колоды
// ===================================================================
//
//  В банк попадают ВСЕ вопросы, включая вопросы без ответа: их можно хранить и
//  дополнять позже, но в игровую сессию они не выдаются, пока answer пустой
//  (фильтр в loadBankDeck / вьюха v_bank_playable). Ключ считается по тексту
//  вопроса (question_key.ts), поэтому повторный импорт того же файла или тот же
//  вопрос из другого пакета не создаёт дубликат.

import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { normalizeText, questionKey } from './question_key.js';
import { extractInlineMedia } from './media_url.js';
import {
  cleanStoredAnswer,
  parseZachetList,
  splitAnswerSections,
  zachetFromAnswer,
} from './answer_clean.js';
import { getInstance } from './db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Картинки к вопросам: media_path хранится относительно qstns/
// ('qsns_pics/<файл>' из OCR-корпуса, 'images/<файл>' из старых пакетов).
const QSTNS_ROOT = join(__dirname, '..', '..', 'qstns');

// Битая ссылка на картинку = вопрос, который нельзя задать: игрок увидит пустое
// место вместо раздатки. Такие в колоду не берём (считаем отдельно).
export function mediaFileExists(mediaPath: string): boolean {
  const rel = String(mediaPath ?? '').replace(/^\/+/, '');
  if (!rel) return false;
  return existsSync(join(QSTNS_ROOT, rel));
}

// Пакет по имени файла: известные пакеты — явно, остальные — из имени.
const PACKAGE_BY_FILE: Record<string, string> = {
  'questions.json': 'KRUG_SET',
  'questions__.json': 'KRUG_SET_V2',
  'questions_MC.json': 'MC_SET',
  'questions_sbr_4.json': 'SBR_4',
  'questions_turnir_balkan_2.json': 'BALKAN_2',
  'questions_Беларускае люстэрка.json': 'BELARUS_MIRROR',
};

export function packageIdForFile(fileName: string): string {
  if (PACKAGE_BY_FILE[fileName]) return PACKAGE_BY_FILE[fileName];
  const base = fileName.replace(/\.json$/i, '').replace(/^questions_?/i, '');
  const slug = base
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  return slug || 'BANK';
}

export interface FileImportStats {
  file: string;
  packageId: string;
  total: number;
  inserted: number;
  alreadyPresent: number;
  withoutAnswer: number;
  withComment: number;
  withMedia: number;
  skippedNoText: number;
  skippedPlaceholder: number;
  errors: string[];
}

// Картинка к вопросу: путь относительно каталога qstns (например qsns_pics/x.png).
export function cleanMediaPath(raw: unknown): string | null {
  const value = String(raw ?? '').trim().replace(/\\/g, '/');
  return value ? value : null;
}

const MEDIA_KINDS = new Set(['text', 'graphics', 'unknown']);

// Метка «нужна ли графика»: text | graphics | unknown.
export function cleanMediaKind(raw: unknown): string | null {
  const value = String(raw ?? '').trim().toLowerCase();
  return MEDIA_KINDS.has(value) ? value : null;
}

// needs_media: 1 — вопрос без картинки не понять, 0 — текст самодостаточен,
// null — не размечено (старые импорты).
export function cleanNeedsMedia(raw: unknown): number | null {
  if (raw === true) return 1;
  if (raw === false) return 0;
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === '1' || value === 'true' || value === 'yes' || value === 'да') return 1;
  if (value === '0' || value === 'false' || value === 'no' || value === 'нет') return 0;
  return null;
}

// Вопросы-заглушки из источников (пустышки, а не реальные вопросы).
const PLACEHOLDER_RE = /^(пропущенн\S*\s+вопрос|вопрос\s+пропущен|заглушка|нет\s+вопроса)$/i;

// Чистка текста: неразрывные пробелы, markdown-экранирование (\_ → _),
// лишние пробелы. Переводы строк сохраняются.
export function cleanText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\\u00a0/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/\\([_*`#\[\]()~>+])/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
}

// У вопросов встречается мусорная ведущая пунктуация («. Словенская церковь…»)
// и маркеры чат-экспорта («❓», «*[Раздаточный материал…»).
export function cleanQuestionText(raw: unknown): string {
  return cleanText(raw)
    .replace(/^[\s.,;:❓✓✔*•·]+/, '')
    .replace(/^#вопрос\b[\s:—-]*/i, '')
    .trim();
}

// Ответы иногда содержат дописанные «Комментарий:» / «Зачёт:» и «***».
// Хвост «Зачёт:» в answer делал вопрос незачитываемым (сравнение шло с целой
// строкой вместе с «Зачёт: психотерапевт…»), поэтому теперь он отрезается:
// хвост разбирается отдельно через zachetFromAnswer() в accepted_answers.
export function cleanAnswer(raw: unknown): string {
  return cleanStoredAnswer(splitAnswerSections(raw).main);
}

export { zachetFromAnswer };

// Комментарии из чат-экспорта идут с префиксом «[дата] А?Ч?Г?К?М ОТВЕТ:».
export function cleanCommentary(raw: unknown): string | null {
  const text = cleanText(raw)
    .replace(/^\[[^\]\n]{0,40}\][^\n]{0,90}?ОТВЕТ:\s*/i, '')
    .replace(/^[.,;:]+[ \t]*/, '')
    .replace(/^\*+\s*/, '')
    .trim();
  return text ? text : null;
}

// Если комментарий в источнике дописан в answer после «Комментарий:».
export function commentaryFromAnswer(raw: unknown): string | null {
  const text = String(raw ?? '');
  const match = text.match(/Комментари[йя]\s*:([\s\S]*)$/i);
  return match ? cleanCommentary(match[1]) : null;
}

// Атрибуция: автор, турнир и ссылка на разбор. Приходят свободным текстом,
// поэтому чистим так же, как остальной текст, и ограничиваем длину — в источнике
// встречаются целые абзацы вместо имени автора.
export function cleanAttribution(raw: unknown): string | null {
  const text = cleanText(raw)
    .replace(/^[:\-\s]+/, '')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
  return text ? text.slice(0, 300) : null;
}

// TrueDL пакета (сложность — свойство пакета, а не вопроса): шкала ~1–10, шаг 0.01.
// Мусор и нули — null: «нет оценки» честнее выдуманной единицы.
export function cleanDifficulty(raw: unknown): number | null {
  const text = String(raw ?? '').replace(',', '.').trim();
  if (!text) return null;
  const num = Number.parseFloat(text);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(Math.min(num, 30) * 100) / 100;
}

// Список ответов зачёта/незачёта: массив или строка. Строка может прийти
// с готовым «Зачёт:» и любым из разделителей «;», «|», запятая, перевод строки
// (в пакетах встречается «Вал Адриана, Антонинов вал»).
export function cleanAnswerList(raw: unknown): string | null {
  if (Array.isArray(raw)) {
    const list = raw
      .map((v) => cleanStoredAnswer(v).replace(/^[:\-\s]+/, '').trim())
      .filter((p) => p.length > 0);
    return list.length ? [...new Set(list)].join('; ') : null;
  }
  const text = String(raw ?? '').replace(/^\s*(?:зач[её]т|незач[её]т)\s*:\s*/i, '');
  if (!text.trim()) return null;
  return parseZachetList(text.replace(/\|/g, ';'));
}

interface BankRow {
  question_key: string;
  question_text: string;
  question_text_norm: string;
  answer: string;
  comment: string | null;
  package_id: string | null;
  source_file: string | null;
  media_path?: string | null;
  media_kind?: string | null;
  media_desc?: string | null;
  needs_media?: number | null;
  author?: string | null;
  tournament?: string | null;
  source_url?: string | null;
  difficulty?: number | null;
  accepted_answers?: string | null;
  rejected_answers?: string | null;
  play_count?: number | null;
  last_played_at?: string | null;
}

export interface ImportQuestionsOptions {
  /** Импортировать только этот файл (по имени, без пути). */
  file?: string;
  /** Явный package_id (иначе — packageIdForFile). */
  packageId?: string;
  /** Заменить содержимое пакета: старые строки пакета и их подсказки удаляются в той же транзакции. */
  replace?: boolean;
}

// Импорт всех questions*.json из каталога dir. Идемпотентен.
export function importQuestionsFromFiles(
  dir: string,
  options: ImportQuestionsOptions = {}
): FileImportStats[] {
  const db = getInstance();

  const files = readdirSync(dir)
    .filter((f) => /^questions.*\.json$/i.test(f))
    .filter((f) => !options.file || f === options.file)
    .sort();

  const findStmt = db.prepare('SELECT question_key FROM question_bank WHERE question_text_norm = ?');
  const upsertStmt = db.prepare(`
    INSERT INTO question_bank
      (question_key, question_text, question_text_norm, answer, comment, package_id, source_file,
       media_path, media_kind, media_desc, needs_media, author, tournament, source_url,
        difficulty, accepted_answers, rejected_answers)
       VALUES (@key, @text, @norm, @answer, @comment, @packageId, @source,
             @mediaPath, @mediaKind, @mediaDesc, @needsMedia, @author, @tournament, @sourceUrl,
             @difficulty, @acceptedAnswers, @rejectedAnswers)
    ON CONFLICT(question_text_norm) DO UPDATE SET
      answer = CASE
        WHEN trim(ifnull(question_bank.answer, '')) = '' THEN excluded.answer
        ELSE question_bank.answer
      END,
      comment = CASE
        WHEN trim(ifnull(question_bank.comment, '')) = '' THEN excluded.comment
        ELSE question_bank.comment
      END,
      author = CASE
        WHEN trim(ifnull(question_bank.author, '')) = '' THEN excluded.author
        ELSE question_bank.author
      END,
      tournament = CASE
        WHEN trim(ifnull(question_bank.tournament, '')) = '' THEN excluded.tournament
        ELSE question_bank.tournament
      END,
      source_url = CASE
        WHEN trim(ifnull(question_bank.source_url, '')) = '' THEN excluded.source_url
        ELSE question_bank.source_url
      END,
      difficulty = CASE
        WHEN question_bank.difficulty IS NULL THEN excluded.difficulty
        ELSE question_bank.difficulty
      END,
      accepted_answers = CASE
        WHEN trim(ifnull(question_bank.accepted_answers, '')) = '' THEN excluded.accepted_answers
        ELSE question_bank.accepted_answers
      END,
      rejected_answers = CASE
        WHEN trim(ifnull(question_bank.rejected_answers, '')) = '' THEN excluded.rejected_answers
        ELSE question_bank.rejected_answers
      END,
      media_path = CASE
        WHEN ifnull(question_bank.media_path, '') = '' THEN excluded.media_path
        ELSE question_bank.media_path
      END,
      media_kind = CASE
        WHEN ifnull(question_bank.media_kind, '') = '' THEN excluded.media_kind
        ELSE question_bank.media_kind
      END,
      media_desc = CASE
        WHEN ifnull(question_bank.media_desc, '') = '' THEN excluded.media_desc
        ELSE question_bank.media_desc
      END,
      needs_media = CASE
        WHEN question_bank.needs_media IS NULL THEN excluded.needs_media
        ELSE question_bank.needs_media
      END
  `);

  const stats: FileImportStats[] = [];

  for (const file of files) {
    const packageId = options.packageId || packageIdForFile(file);
    const stat: FileImportStats = {
      file,
      packageId,
      total: 0,
      inserted: 0,
      alreadyPresent: 0,
      withoutAnswer: 0,
      withComment: 0,
      withMedia: 0,
      skippedNoText: 0,
      skippedPlaceholder: 0,
      errors: [],
    };

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (err) {
      stat.errors.push(`не удалось прочитать JSON: ${(err as Error).message}`);
      stats.push(stat);
      continue;
    }

    const list = Array.isArray(raw) ? raw : (raw as { questions?: unknown[] })?.questions;
    if (!Array.isArray(list)) {
      stat.errors.push('ожидался массив вопросов');
      stats.push(stat);
      continue;
    }

    stat.total = list.length;

    const insertMany = db.transaction((items: Array<Record<string, unknown>>) => {
      if (options.replace) {
        const oldKeys = db
          .prepare('SELECT question_key FROM question_bank WHERE package_id = ?')
          .all(packageId) as Array<{ question_key: string }>;
        const hasSuggestions = Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'answer_suggestions'")
            .get()
        );
        const hasSkips = Boolean(
          db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'answer_suggestion_skips'")
            .get()
        );
        const delSuggestion = hasSuggestions
          ? db.prepare('DELETE FROM answer_suggestions WHERE question_key = ?')
          : null;
        const delSkip = hasSkips
          ? db.prepare('DELETE FROM answer_suggestion_skips WHERE question_key = ?')
          : null;
        for (const row of oldKeys) {
          delSuggestion?.run(row.question_key);
          delSkip?.run(row.question_key);
        }
        db.prepare('DELETE FROM question_bank WHERE package_id = ?').run(packageId);
      }
      for (const item of items) {
        // Раздатка может лежать тегом в тексте вопроса — вынимаем её до чистки.
        const inline = extractInlineMedia(item?.text);
        const text = cleanQuestionText(inline.text);
        const answer = cleanAnswer(item?.answer);

        if (!text) {
          stat.skippedNoText++;
          continue;
        }
        if (text.length < 12 || PLACEHOLDER_RE.test(text)) {
          stat.skippedPlaceholder++;
          continue;
        }

        // комментарий: поле commentary/comment, иначе хвост answer после «Комментарий:»
        const comment = cleanCommentary(item?.commentary ?? item?.comment) ?? commentaryFromAnswer(item?.answer);

        // картинка к вопросу (из OCR-импорта): путь + метка «нужна ли графика»
        const mediaPath = cleanMediaPath(item?.image ?? item?.media) ?? inline.media;
        const mediaKind = cleanMediaKind(item?.media_kind ?? item?.mediaKind);
        const mediaDescRaw = cleanText(item?.media_desc ?? item?.mediaDesc);
        const mediaDesc = mediaDescRaw ? mediaDescRaw : null;
        const needsMedia = cleanNeedsMedia(item?.needs_media ?? item?.needsMedia);
        const author = cleanAttribution(item?.author);
        const tournament = cleanAttribution(item?.tournament);
        const sourceUrl = cleanAttribution(item?.source_url ?? item?.sourceUrl);
        const difficulty = cleanDifficulty(item?.difficulty ?? item?.сложность);
        const acceptedAnswers =
          cleanAnswerList(
            item?.accepted_answers ?? item?.acceptedAnswers ?? item?.accepted ?? item?.zachet
          ) ?? zachetFromAnswer(item?.answer);
        const rejectedAnswers = cleanAnswerList(
          item?.rejected_answers ?? item?.rejectedAnswers ?? item?.rejected ?? item?.nezachet
        );

        const norm = normalizeText(text);
        const exists = findStmt.get(norm) as { question_key: string } | undefined;

        upsertStmt.run({
          key: exists?.question_key ?? questionKey(text),
          text,
          norm,
          answer,
          comment,
          packageId,
          source: file,
          mediaPath,
          mediaKind,
          mediaDesc,
          needsMedia,
          author,
          tournament,
          sourceUrl,
          difficulty,
          acceptedAnswers,
          rejectedAnswers,
        });

        if (!answer) stat.withoutAnswer++;
        if (comment) stat.withComment++;
        if (mediaPath) stat.withMedia++;
        if (exists) stat.alreadyPresent++;
        else stat.inserted++;
      }
    });

    try {
      insertMany(list as Array<Record<string, unknown>>);
    } catch (err) {
      stat.errors.push(`ошибка вставки: ${(err as Error).message}`);
    }

    stats.push(stat);
  }

  return stats;
}

export interface BankQuestion {
  key: string;
  text: string;
  answer: string;
  comment: string;
  packageId: string;
  media: string | null;
  mediaKind: string | null;
  mediaDesc: string | null;
  difficulty: number | null;
  acceptedAnswers: string | null;
  rejectedAnswers: string | null;
}

export interface BankDeck {
  questions: BankQuestion[];
  /** всего играбельных вопросов в банке */
  available: number;
  /** из них ни разу не игранных (попадают в колоду первыми) */
  fresh: number;
  /** помечено «не играть» (стоп-флаг not_playable) */
  excluded: number;
  /** отброшено, потому что файл картинки не найден */
  skippedMissingMedia: number;
}

// Колода из банка: только вопросы с непустым ответом.
// Детерминированный псевдослучайный порядок: колода одной комнаты при
// перезапуске собирается так же, но две разные комнаты получают разный набор.
function seedFrom(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Колода банка: сначала вопросы, которые ещё ни разу не играли, затем давно
// игранные. Раньше бралось `ORDER BY question_key LIMIT n`, поэтому второй
// турнир повторял первый один в один.
export function loadBankDeck(limit: number, gameId = '', packageId = ''): BankDeck {
  const db = getInstance();
  const pkg = packageId.trim();

  const rows = db
    .prepare(
      // needs_media=1 — без картинки вопрос не понять, поэтому в колоду он
      // попадает только если картинка есть: иначе игрокам нечего показать.
      `SELECT question_key, question_text, answer, comment, package_id,
              media_path, media_kind, media_desc, needs_media,
              difficulty, accepted_answers, rejected_answers,
              play_count, last_played_at
         FROM question_bank
        WHERE answer IS NOT NULL AND trim(answer) <> ''
          AND COALESCE(not_playable, 0) = 0
          AND NOT (COALESCE(needs_media, 0) = 1 AND ifnull(trim(media_path), '') = '')
          AND (? = '' OR package_id = ?)`
    )
    .all(pkg, pkg) as BankRow[];

  // Файл картинки обязан существовать: иначе вопрос неиграбелен по факту.
  const playable = rows.filter((row) => !row.media_path || mediaFileExists(row.media_path));
  const skippedMissingMedia = rows.length - playable.length;
  const excluded = (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM question_bank
          WHERE COALESCE(not_playable, 0) = 1 AND (? = '' OR package_id = ?)`
      )
      .get(pkg, pkg) as { cnt: number }
  ).cnt;

  // Что уже играли — по счётчику в самом банке (play_count/last_played_at).
  // Архив для этого не годится: он хранит только последнюю партию комнаты,
  // и после третьей игры в той же комнате первая колода снова считалась свежей.
  const fresh: BankRow[] = [];
  const used: Array<{ row: BankRow; last: string }> = [];
  for (const row of playable) {
    const played = Number(row.play_count ?? 0) > 0;
    if (!played) fresh.push(row);
    else used.push({ row, last: row.last_played_at ?? '' });
  }

  // Свежие — в перемешанном порядке (сид от комнаты), игранные — от старых к новым.
  const random = mulberry32(seedFrom(`${gameId}|${limit}`));
  for (let i = fresh.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
  }
  used.sort((a, b) => (a.last < b.last ? -1 : a.last > b.last ? 1 : 0));

  const ordered = [...fresh, ...used.map((u) => u.row)].slice(0, limit);

  return {
    available: playable.length,
    fresh: fresh.length,
    excluded,
    skippedMissingMedia,
    questions: ordered.map((r) => ({
      key: r.question_key,
      text: r.question_text,
      answer: r.answer,
      comment: r.comment ?? '',
      packageId: r.package_id ?? 'BANK',
      // needs_media=0 — картинка для ответа не нужна, а кадр это скриншот
      // трансляции, где часто уже виден ответ (проверено: «Ответ: Красный круг»
      // прямо в кадре). Таким вопросам картинку игрокам не показываем.
      // NULL — не размечено (рукописные пакеты, раздатка) → показываем.
      media: r.needs_media === 0 ? null : r.media_path ?? null,
      mediaKind: r.media_kind ?? null,
      mediaDesc: r.media_desc ?? null,
      difficulty: r.difficulty ?? null,
      acceptedAnswers: r.accepted_answers ?? null,
      rejectedAnswers: r.rejected_answers ?? null,
    })),
  };
}

export interface BankTotals {
  total: number;
  playable: number;
  missingAnswer: number;
}

// Пометить вопросы колоды сыгранными: вызывается при старте игры, когда колода
// уже записана в комнату. Ротация следующего старта возьмёт другие свежие.
export function markBankPlayed(keys: string[]): number {
  if (keys.length === 0) return 0;
  const db = getInstance();
  const stmt = db.prepare(
    `UPDATE question_bank
        SET play_count = COALESCE(play_count, 0) + 1,
            last_played_at = CURRENT_TIMESTAMP
      WHERE question_key = ?`
  );
  const tx = db.transaction((list: string[]) => {
    let changed = 0;
    for (const key of list) changed += stmt.run(key).changes;
    return changed;
  });
  return tx(keys);
}

export function bankTotals(): BankTotals {
  const db = getInstance();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN answer IS NOT NULL AND trim(answer) <> '' THEN 1 ELSE 0 END) AS playable
         FROM question_bank`
    )
    .get() as { total: number; playable: number | null };
  const playable = row.playable ?? 0;
  return { total: row.total, playable, missingAnswer: row.total - playable };
}

export function countBankQuestions(): number {
  const db = getInstance();
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM question_bank WHERE answer IS NOT NULL AND trim(answer) <> ''`)
    .get() as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function bankPackages(): Array<{ packageId: string; cnt: number }> {
  const db = getInstance();
  return db
    .prepare(
      `SELECT package_id AS packageId, COUNT(*) AS cnt
         FROM question_bank
        WHERE answer IS NOT NULL AND trim(answer) <> ''
        GROUP BY package_id
        ORDER BY cnt DESC`
    )
    .all() as Array<{ packageId: string; cnt: number }>;
}

export interface BankPackageOption {
  packageId: string;
  /** сколько вопросов пакета реально попадут в колоду (те же условия, что у loadBankDeck) */
  playable: number;
  /** всего вопросов пакета в банке */
  total: number;
}

/** Пакеты для выбора в админке: только те, где есть играбельные вопросы. */
export function bankPackageOptions(): BankPackageOption[] {
  const db = getInstance();
  return db
    .prepare(
      `SELECT package_id AS packageId,
              SUM(CASE WHEN playable = 1 THEN 1 ELSE 0 END) AS playable,
              COUNT(*) AS total
         FROM (
           SELECT package_id,
                  CASE WHEN answer IS NOT NULL AND trim(answer) <> ''
                        AND COALESCE(not_playable, 0) = 0
                        AND NOT (COALESCE(needs_media, 0) = 1 AND ifnull(trim(media_path), '') = '')
                       THEN 1 ELSE 0 END AS playable
             FROM question_bank
         )
        GROUP BY package_id
       HAVING playable > 0
        ORDER BY playable DESC, packageId`
    )
    .all() as BankPackageOption[];
}
