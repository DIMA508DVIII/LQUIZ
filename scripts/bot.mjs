// ===================================================================
//  scripts/bot.mjs — бот-команда для LQUIZ: маленькая модель выбирает
//  ОДИН из перемешанных вариантов ответа (в списке есть и верный).
//
//  Зачем так, а не «свободный ответ»:
//   • движок сравнивает ответ по точной строке (isAcceptedAnswer), любая
//     переформулировка = неверно → модель должна выбирать, а не писать;
//   • видно, что бот «не всё отвечает»: пас и промах управляются ручками,
//     а не надеждой на слабую модель.
//
//  Запуск (сервер уже поднят и сидировал колоду):
//    ADMIN_TOKEN=bot node scripts/bot.mjs [PORT] [GAME_ID] [TEAM]
//
//  Ручки (env):
//    BOT_MODEL        имя модели; 'random' — без модели (умолчание ornith-1.5:9b)
//    OLLAMA_URL       http://127.0.0.1:11434
//    BOT_API          ollama (умолчание) | openai — openai идёт в /v1/chat/completions
//                     (llama.cpp llama-server, LM Studio, vLLM, Strata)
//    BOT_BASE_URL     база OpenAI-совместимого сервера (умолчание http://127.0.0.1:18080/v1)
//    BOT_PROMPT       basic (умолчание) | strict | fewshot | cot — формулировка задания
//    BOT_SYSTEM_PROMPT  свой system-промпт поверх выбранного
//    BOT_THINKING     off (умолчание) — гасить reasoning у думающих моделей
//    BOT_OPTIONS      сколько вариантов показывать, включая верный (4)
//    BOT_SKIP_P       доля вопросов, которые бот пропускает не спрашивая модель (0.10)
//    BOT_GUESS_P      доля вопросов, где модель игнорируется и берётся случайный вариант (0.10)
//    BOT_MAX_WAIT_MS  таймаут запроса к модели (6000)
//    BOT_SEED         зерно перемешивания/случайностей (для воспроизводимых прогонов)
//    BOT_DELAY_MIN/MAX  задержка перед отправкой, доля раунда (0.2 / 0.7)
//    DB_FILE          та же БД, что у сервера (иначе improved/hermes_chgk.db)
// ===================================================================

import { PollClient } from './lib/poll_client.mjs';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const port = process.argv[2] || '8082';
const gameId = process.argv[3] || 'GM1';
const team = process.argv[4] || 'Bot';
const adminToken = process.env.ADMIN_TOKEN || '';

const MODEL = process.env.BOT_MODEL || 'ornith-1.5:9b';
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
// ollama — /api/chat; openai — /v1/chat/completions (Strata, LM Studio, vLLM).
const API = String(process.env.BOT_API || 'ollama').toLowerCase();
const BASE_URL =
  process.env.BOT_BASE_URL || (API === 'openai' ? 'http://127.0.0.1:18080/v1' : OLLAMA_URL);
const API_KEY = process.env.BOT_API_KEY || 'strata-local';
// У «думающих» моделей ответ съедают reasoning-токены: 8 хватает Ollama-классике,
// но не модели, которая сначала рассуждает.
const MAX_TOKENS = Number(process.env.BOT_MAX_TOKENS || (API === 'openai' ? 96 : 8));
// llama.cpp/OpenAI-совместимый сервер: гасим reasoning через chat_template_kwargs.
// BOT_THINKING=on оставляет рассуждения включёнными (нужно для cot-прогонов).
const THINKING_OFF = String(process.env.BOT_THINKING || 'off').toLowerCase() !== 'on';
const OPTIONS = Math.max(2, Number(process.env.BOT_OPTIONS || 4));
const SKIP_P = clamp01(Number(process.env.BOT_SKIP_P ?? 0.10));
const GUESS_P = clamp01(Number(process.env.BOT_GUESS_P ?? 0.10));
const MAX_WAIT_MS = Number(process.env.BOT_MAX_WAIT_MS || 6000);
const DELAY_MIN = Number(process.env.BOT_DELAY_MIN || 0.2);
const DELAY_MAX = Number(process.env.BOT_DELAY_MAX || 0.7);
// Откуда брать дистракторы: other (по умолчанию) — ответы ДРУГИХ пакетов,
// same — того же пакета, any — из всего банка. Свои соседи по пакету дают
// утечки («Пита Мондриана» рядом с «[Пит] Мондриан»), поэтому по умолчанию other.
const DISTRACTOR_SCOPE = String(process.env.BOT_DISTRACTOR_SCOPE || 'other').toLowerCase();
// Явный список пакетов-доноров: BOT_DISTRACTOR_PACKAGES=BINGO_TG,BALKAN_2.
// Сильнее scope: неверные варианты берутся только из этих пакетов.
const DISTRACTOR_PACKAGES = String(process.env.BOT_DISTRACTOR_PACKAGES || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
// 0 — гонять модель на CPU (Ollama reload в CPU, VRAM освобождается)
const NUM_GPU = process.env.BOT_NUM_GPU === undefined ? null : Number(process.env.BOT_NUM_GPU);
const DB_FILE = process.env.DB_FILE || join(__dirname, '..', 'hermes_chgk.db');

// ---------------------------------------------------------------
//  Проверка доступности модели: `node scripts/bot.mjs --check`
// ---------------------------------------------------------------
//
// Сервер запускает её перед тем, как поднимать бота (параметр BOT=1):
// нет модели — играем без бота, но в логе остаётся причина.
// Коды выхода: 0 — модель есть (или не нужна), 3 — недоступна.
async function checkModel() {
  if (MODEL === 'random') return { ok: true, detail: 'BOT_MODEL=random — модель не нужна' };

  const endpoint = API === 'openai' ? BASE_URL.replace(/\/+$/, '') : OLLAMA_URL;
  try {
    if (API === 'openai') {
      const res = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return { ok: false, detail: `модель ${MODEL} недоступна (${endpoint}): HTTP ${res.status}` };
      const data = await res.json().catch(() => ({}));
      const names = (data.data || data.models || []).map((item) => String(item.id || item.name || item.model));
      if (names.length === 0 || names.includes(MODEL)) {
        return { ok: true, detail: `модель ${MODEL} доступна (${endpoint})` };
      }
      return {
        ok: false,
        detail: `модель ${MODEL} не найдена на ${endpoint} (сервер отдаёт: ${names.slice(0, 5).join(', ') || '—'})`,
      };
    }

    const res = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ok: false, detail: `Ollama недоступна (${endpoint}): HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    const names = (data.models || []).map((item) => String(item.name || ''));
    const family = MODEL.split(':')[0];
    const found = names.some((name) => name === MODEL || name.startsWith(`${MODEL}:`) || name.split(':')[0] === family);
    return found
      ? { ok: true, detail: `модель ${MODEL} доступна (${endpoint})` }
      : { ok: false, detail: `модель ${MODEL} не найдена в Ollama (${endpoint})` };
  } catch (error) {
    const reason = error?.name === 'TimeoutError' ? 'таймаут 3 с' : error?.message || String(error);
    return { ok: false, detail: `модель ${MODEL} недоступна (${endpoint}): ${reason}` };
  }
}

if (process.argv.includes('--check')) {
  const result = await checkModel();
  console.log(result.detail);
  process.exit(result.ok ? 0 : 3);
}

// ---------------------------------------------------------------
//  Детерминированный ГПСЧ: прогон должен повторяться
// ---------------------------------------------------------------
function clamp01(value) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(Number(process.env.BOT_SEED || 20261128));
// Дистракторы, уже показанные в этой игре (по нормализованному тексту).
const usedDistractors = new Set();
const chance = (p) => rand() < p;
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ---------------------------------------------------------------
//  Банк: берём ровно то, что движок будет сравнивать
// ---------------------------------------------------------------
const norm = (text) =>
  String(text ?? '')
    .normalize('NFC')
    .replace(/[ёЁ]/g, (ch) => (ch === 'ё' ? 'е' : 'Е'))
    .replace(/[«»„“”'`]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const db = new Database(DB_FILE, { readonly: true });

// Колода комнаты: correct_answer_id — та самая строка скоринга.
const stmtGameQuestion = db.prepare(
  'SELECT question_text, correct_answer_id, accepted_answers, rejected_answers, difficulty, package_id ' +
    'FROM questions WHERE game_id = ? AND question_id = ?'
);
// Запасной путь (колода из JSON / другой комнаты): банк по тексту вопроса.
const stmtBankByText = db.prepare(
  'SELECT answer AS correct_answer_id, accepted_answers, rejected_answers, difficulty, package_id ' +
    'FROM question_bank WHERE question_text_norm = ?'
);
const POOL_WHERE =
  'answer IS NOT NULL AND length(answer) BETWEEN ? AND ? AND answer NOT LIKE ? AND instr(answer, char(10)) = 0';
const stmtBankPool = {
  any: db.prepare(`SELECT answer FROM question_bank WHERE ${POOL_WHERE} LIMIT 4000`),
  same: db.prepare(`SELECT answer FROM question_bank WHERE ${POOL_WHERE} AND package_id = ? LIMIT 4000`),
  other: db.prepare(
    `SELECT answer FROM question_bank WHERE ${POOL_WHERE} AND ifnull(package_id, '') <> ? LIMIT 4000`
  ),
};

function lookup(message) {
  const byId = stmtGameQuestion.get(gameId, Number(message.questionId));
  if (byId && byId.correct_answer_id) return byId;
  const byText = stmtBankByText.get(norm(message.questionText));
  return byText || null;
}

// ---------------------------------------------------------------
//  Варианты ответа
// ---------------------------------------------------------------
// Скоринг режет основной ответ по запятой: «Пушкин, Александр Сергеевич»
// засчитывается только куском. Поэтому вариант — всегда ОДИН кусок.
function correctVariants(row) {
  return String(row.correct_answer_id || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function tokens(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-zа-яё0-9]+/u)
      .filter((t) => t.length > 1)
  );
}

// Дистрактор должен выглядеть как ответ, а не как фрагмент разбора:
// «[Юрий Сергеевич] Рытхэу.» или «любые три буквы из набора «A», «B»…» выдают
// верный вариант с первого взгляда.
function distractorOk(value) {
  const text = String(value ?? '').trim();
  if (text.length < 2 || text.length > 60) return false;
  if (/[[\]«»"()!?;:]/.test(text)) return false;
  if (/\d/.test(text)) return false;
  if (text.split(/\s+/).length > 4) return false;
  if (/зачет|итого|ответ/i.test(text)) return false;
  return true;
}

function overlaps(a, b) {
  const left = tokens(a);
  for (const token of tokens(b)) if (left.has(token)) return true;
  return false;
}

function buildOptions(row) {
  const accepted = String(row.accepted_answers || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const rejected = String(row.rejected_answers || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);

  const correctPool = correctVariants(row);
  if (correctPool.length === 0) return null;

  // Вариант-верный: всегда один кусок; если кусков несколько — берём случайный.
  const correct = pick(correctPool);
  const acceptedAll = new Set([...correctPool, ...accepted].map(norm));

  const options = [correct];
  const seen = new Set([norm(correct)]);
  // Дистрактор не должен повторяться в другой вопрос той же игры: команда
  // запоминает варианты, и одна и та же «неверная» строка дважды — палево.
  const usedHere = new Set([...usedDistractors].map(norm));

  const add = (candidate, allowUsed = false) => {
    const text = String(candidate || '').trim();
    if (!text || options.length >= OPTIONS) return;
    const key = norm(text);
    if (seen.has(key) || acceptedAll.has(key)) return;
    if (overlaps(text, correct)) return; // «Пушкин» против «Пушкин, Александр…»
    if (Array.from(seen).some((existing) => overlaps(existing, text))) return;
    if (!allowUsed && usedHere.has(key)) return;
    seen.add(key);
    usedDistractors.add(key);
    options.push(text);
  };

  // Сначала незачёт — это уже отобранные правдоподобные ошибки.
  for (const item of shuffle(rejected)) add(item);

  // Потом ответы из банка, сопоставимой длины. По умолчанию — из ДРУГИХ
  // пакетов: сосед по тому же пакету утекает в следующий вопрос колоды.
  const correctLen = correct.length;
  const low = Math.max(2, Math.floor(correctLen * 0.5));
  const high = Math.min(120, Math.ceil(correctLen * 2));
  const packageId = String(row.package_id || '');
  const poolRows = (() => {
    if (DISTRACTOR_PACKAGES.length > 0) {
      const placeholders = DISTRACTOR_PACKAGES.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT answer FROM question_bank WHERE ${POOL_WHERE} AND package_id IN (${placeholders}) LIMIT 4000`)
        .all(low, high, '%Зачет%', ...DISTRACTOR_PACKAGES);
      if (rows.length > 0) return rows;
    }
    if (DISTRACTOR_SCOPE === 'same' && packageId) {
      return stmtBankPool.same.all(low, high, '%Зачет%', packageId);
    }
    if (DISTRACTOR_SCOPE !== 'any' && packageId) {
      const others = stmtBankPool.other.all(low, high, '%Зачет%', packageId);
      if (others.length > 0) return others;
    }
    return stmtBankPool.any.all(low, high, '%Зачет%');
  })();
  const candidates = shuffle(poolRows.map((row) => row.answer).filter(distractorOk));
  for (const item of candidates) add(item);
  // Второй проход разрешает повторы: на коротких ответах пул иначе даёт 2 варианта.
  if (options.length < Math.min(3, OPTIONS)) for (const item of candidates) add(item, true);

  // Добор из всего банка: на коротких ответах полоса длины даёт 1–2 кандидата.
  if (options.length < Math.min(3, OPTIONS)) {
    const filler = db
      .prepare(`SELECT answer FROM question_bank WHERE ${POOL_WHERE} LIMIT 4000`)
      .all(Math.max(2, low - 2), Math.max(12, high), '%Зачет%')
      .map((row) => row.answer)
      .filter(distractorOk);
    for (const item of shuffle(filler)) add(item, true);
  }

  if (process.env.BOT_DEBUG_OPTIONS) {
    console.log(`  варианты (${row.package_id || '—'}): ${options.map((o) => `«${o}»`).join(' · ')}`);
  }
  return options.length >= 2 ? shuffle(options) : null;
}

// ---------------------------------------------------------------
//  Модель: выбор буквы из списка
// ---------------------------------------------------------------
const LETTERS = 'ABCDEFGH';

// Промпт выбирается через BOT_PROMPT: basic | strict | fewshot | cot.
// basic — исторический промпт бота (по умолчанию), остальные — варианты для
// сравнения на калибровке (BOT_EVAL): какая формулировка вытягивает больше.
const PROMPT_KIND = String(process.env.BOT_PROMPT || 'basic').toLowerCase();
// Свой системный промпт поверх выбранного (BOT_SYSTEM_PROMPT=…).
const EXTRA_SYSTEM = process.env.BOT_SYSTEM_PROMPT || '';

function optionsBlock(options) {
  return options.map((option, index) => `${LETTERS[index]}) ${option}`).join('\n');
}

const PROMPTS = {
  // Исторический промпт: одна инструкция, без роли и примеров.
  basic: (question, lines) => ({
    system: EXTRA_SYSTEM || null,
    user:
      `Вопрос турнира «Что? Где? Когда?»:\n${question}\n\n` +
      `Варианты ответа:\n${lines}\n\n` +
      'Выбери ровно один вариант, который считаешь правильным. ' +
      'Если не знаешь — ответь ПАС. Ответ — одна буква без пояснений.',
  }),

  // Роль + жёсткий формат ответа: борется с «болтливыми» моделями,
  // у которых ответ съедают рассуждения и точки.
  strict: (question, lines) => ({
    system:
      EXTRA_SYSTEM ||
      'Ты игрок команды на турнире «Что? Где? Когда?» (спортивное ЧГК). ' +
        'Тебе дают вопрос и варианты ответа, ты выбираешь один. ' +
        'Отвечай строго одной латинской буквой — без слов, пояснений и знаков препинания. ' +
        'Если ни один вариант не подходит — ответь ПАС.',
    user: `Вопрос:\n${question}\n\nВарианты:\n${lines}\n\nОтвет одним символом:`,
  }),

  // Два примера формата: модель видит, как выглядит «вопрос → буква».
  fewshot: (question, lines) => ({
    system: EXTRA_SYSTEM || null,
    user:
      'Формат: вопрос ЧГК и варианты; нужно выбрать верный.\n\n' +
      'Пример 1.\nВопрос: В 1889 году инженер предложил использовать свою башню для научных опытов. ' +
      'Что установили на её вершине в 1898 году?\nВарианты:\nA) метеостанцию\nB) антенну\nC) лифт\nD) ресторан\nОтвет: B\n\n' +
      'Пример 2.\nВопрос: Этот город называют «Северной Венецией» из-за каналов.\n' +
      'Варианты:\nA) Амстердам\nB) Брюгге\nC) Санкт-Петербург\nD) Стокгольм\nОтвет: C\n\n' +
      `Теперь сам.\nВопрос: ${question}\nВарианты:\n${lines}\n\n` +
      'Ответ — одна буква (A, B, C или D). Если не знаешь — ПАС.',
  }),

  // Короткое рассуждение перед ответом: помогает на многоходовых вопросах,
  // но требует больше токенов и парсится по ПОСЛЕДНЕЙ букве.
  cot: (question, lines) => ({
    system:
      EXTRA_SYSTEM ||
      'Ты сильный игрок «Что? Где? Когда?». Рассуждай коротко: ищи в вопросе ' +
        'подсказки, отбрасывай невозможные варианты, затем дай ответ.',
    user:
      `Вопрос:\n${question}\n\nВарианты:\n${lines}\n\n` +
      'Сначала 1–2 предложения рассуждения, затем последней строкой «Ответ: <буква>». ' +
      'Если варианты не подходят — «Ответ: ПАС».',
  }),
};

/** Готовит system/user для выбранного промпта (cot парсится по последней букве). */
function buildPrompt(questionText, options) {
  const builder = PROMPTS[PROMPT_KIND] || PROMPTS.basic;
  const built = builder(String(questionText ?? ''), optionsBlock(options));
  return {
    system: built.system,
    user: built.user,
    preferLast: PROMPT_KIND === 'cot',
  };
}

async function askModel(questionText, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MAX_WAIT_MS);
  const prompt = buildPrompt(questionText, options);
  const messages = [
    ...(prompt.system ? [{ role: 'system', content: prompt.system }] : []),
    { role: 'user', content: prompt.user },
  ];
  const openai = API === 'openai';
  const url = openai
    ? `${BASE_URL.replace(/\/+$/, '')}/chat/completions`
    : `${OLLAMA_URL}/api/chat`;
  const headers = {
    'content-type': 'application/json',
    ...(openai ? { authorization: `Bearer ${API_KEY}` } : {}),
  };
  const body = openai
    ? {
        model: MODEL,
        stream: false,
        temperature: 0,
        max_tokens: MAX_TOKENS,
        messages,
        // llama.cpp: у «думающих» шаблонов ответ съедают reasoning-токены.
        ...(THINKING_OFF ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      }
    : {
        model: MODEL,
        stream: false,
        // qwen3 и родственные понимают think:false; остальные игнорируют
        think: false,
        messages,
        options: {
          temperature: 0,
          num_predict: MAX_TOKENS,
          num_ctx: 4096,
          ...(NUM_GPU === null ? {} : { num_gpu: NUM_GPU }),
        },
      };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const text = openai
      ? String(data.choices?.[0]?.message?.content ?? '')
      : String(data.message?.content ?? data.response ?? '');
    // BOT_DEBUG_RAW=1 — печатать сырой ответ модели: без этого не видно, почему
    // промпт «молчит» или стабильно выбирает не ту букву.
    if (process.env.BOT_DEBUG_RAW) {
      console.log(`  модель: ${JSON.stringify(text.slice(0, 160))}`);
    }
    return parseLetter(text, options, prompt.preferLast);
  } catch (error) {
    console.log(`[${team}] модель: ${error.name === 'AbortError' ? 'таймаут' : error.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseLetter(text, options, preferLast = false) {
  const count = options.length;
  const raw = String(text ?? '').trim();
  // «Пас» ищем только в начале ответа: в рассуждении слово может встретиться
  // в середине («пас — это когда…»), а решение всё равно в последней строке.
  if (preferLast ? /^\s*(пас|pass)/i.test(raw) : /пас|pass|не\s*знаю/i.test(raw)) {
    return { index: -1, why: 'пас' };
  }

  // 1. Отдельно стоящая латинская буква: «B», «Ответ: B», «(C)».
  const upper = raw.toUpperCase();
  const pattern = /(?:^|[\s\n(.:\-])([A-H])(?=$|[\s).,:;\-])/;
  const latin = preferLast
    ? [...upper.matchAll(new RegExp(pattern.source, 'g'))].pop()
    : upper.match(pattern);
  if (latin) {
    const index = LETTERS.indexOf(latin[1]);
    if (index >= 0 && index < count) return { index, why: 'выбор' };
  }

  // 2. Кириллическая нумерация: А/Б/В/Г… (но не первая буква слова).
  const cyrillic = { А: 0, Б: 1, В: 2, Г: 3, Д: 4, Е: 5, Ж: 6, З: 7 };
  const cyr = upper.match(/(?:^|[\s\n(.:\-])([А-З])(?=$|[\s).,:;\-])/);
  if (cyr && cyr[1] in cyrillic && cyrillic[cyr[1]] < count) {
    return { index: cyrillic[cyr[1]], why: 'выбор' };
  }

  // 3. Модель повторила текст варианта — сопоставляем с ним.
  const answerText = norm(raw.replace(/^[A-HА-З][).:]\s*/i, ''));
  const match = options.findIndex((option) => norm(option) === answerText);
  if (match >= 0) return { index: match, why: 'выбор' };

  return null;
}

// ---------------------------------------------------------------
//  Игровой цикл
// ---------------------------------------------------------------
const stats = { questions: 0, answered: 0, correct: 0, skipped: 0, failedParse: 0, latency: [] };
let gameOver = false;
let client = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function currentOptionsFor(message) {
  const row = lookup(message);
  if (!row) {
    console.log(`[${team}] ⚠️ вопрос Q${message.questionId} не найден в банке — пропуск`);
    return null;
  }
  return buildOptions(row);
}

async function onQuestion(message) {
  stats.questions += 1;
  const started = Date.now();

  if (chance(SKIP_P)) {
    stats.skipped += 1;
    console.log(`[${team}] Q${message.questionIndex} — пас (политика ${Math.round(SKIP_P * 100)}%)`);
    return;
  }

  const options = currentOptionsFor(message);
  if (!options) {
    stats.skipped += 1;
    return;
  }

  let choice = null;
  if (MODEL === 'random') {
    choice = { index: Math.floor(rand() * options.length), why: 'random' };
  } else if (chance(GUESS_P)) {
    choice = { index: Math.floor(rand() * options.length), why: 'угадал' };
  } else {
    choice = await askModel(message.questionText, options);
  }

  if (!choice || choice.index < 0) {
    stats.skipped += 1;
    stats.failedParse += choice ? 1 : 0;
    console.log(`[${team}] Q${message.questionIndex} — пас (${choice?.why || 'нет разбора'})`);
    return;
  }

  const answer = options[choice.index];
  const latency = Date.now() - started;
  stats.latency.push(latency);

  // Человеческий темп: не отвечать мгновенно, но успеть до конца раунда.
  const round = Number(message.timeLeft) || 0;
  const delay = round > 0 ? round * (DELAY_MIN + rand() * (DELAY_MAX - DELAY_MIN)) : 0;
  const wait = Math.min(delay, Math.max(0, round - latency - 200));
  if (wait > 0) await sleep(wait);

  if (!client || !client.open) return;
  await client.send({ type: 'SUBMIT_ANSWER', questionId: message.questionId, answer });
  stats.answered += 1;

  // Верно/неверно знает сервер; здесь считаем по совпадению с верным куском.
  const row = lookup(message);
  const isRight = row ? correctVariants(row).some((variant) => norm(variant) === norm(answer)) : false;
  if (isRight) stats.correct += 1;
  console.log(
    `[${team}] Q${message.questionIndex} «${message.questionText.slice(0, 50)}…» → ` +
      `«${answer}» ${isRight ? '✅' : '❌'} (${latency} мс, ${choice.why})`
  );
}

let readySent = false;

function connect() {
  client = new PollClient({
    baseUrl: `http://127.0.0.1:${port}`,
    gameId,
    team,
    pollTimeoutMs: 20_000,
    onEvent: async (msg) => {
      if (msg.type === 'GAME_STATE') {
        // Синтезированный статус = канал открыт: как раньше ws.on('open').
        if (!readySent) {
          readySent = true;
          await client.send({ type: 'READY' });
          console.log(`[${team}] подключён к комнате ${gameId}`);
        }
      } else if (msg.type === 'NEW_QUESTION') {
        onQuestion(msg).catch((error) => console.error(`[${team}] ошибка: ${error.message}`));
      } else if (msg.type === 'GAME_OVER') {
        gameOver = true;
        await client.close();
      } else if (msg.type === 'ERROR') {
        console.log(`[${team}] ОШИБКА: ${msg.message}`);
      }
    },
    onError: (error) => console.log(`[${team}] опрос: ${error.message}`),
  });

  client.start();
}

function report() {
  const answered = stats.answered || 0;
  const avg = stats.latency.length
    ? Math.round(stats.latency.reduce((sum, value) => sum + value, 0) / stats.latency.length)
    : 0;
  console.log('\n=== БОТ: ИТОГ ===');
  console.log(
    `модель ${MODEL}${NUM_GPU === 0 ? ' (CPU)' : ''} · вариантов ${OPTIONS} · дистракторы ${DISTRACTOR_PACKAGES.join('+') || DISTRACTOR_SCOPE} · ` +
      `пропуск ${Math.round(SKIP_P * 100)}% · угадывание ${Math.round(GUESS_P * 100)}%`
  );
  console.log(
    `вопросов ${stats.questions}, ответил ${answered}, промолчал ${stats.skipped}, ` +
      `верно ${stats.correct} (${answered ? Math.round((stats.correct / answered) * 100) : 0}% ответов), ` +
      `средняя задержка ${avg} мс`
  );
}

// ---------------------------------------------------------------
//  Калибровка без сервера: BOT_EVAL=N прогоняет N случайных
//  играбельных вопросов из банка и показывает точность бота.
//  Это и есть ручка «сколько бот набирает» — модели и K вариантов
//  подбираются здесь, а не догадками в живой игре.
// ---------------------------------------------------------------
async function runEval(count) {
  // Выборка детерминирована BOT_SEED: иначе сравнение «4 варианта против 6»
  // идёт на разных вопросах и ничего не значит.
  const evalPackage = String(process.env.BOT_EVAL_PACKAGE || '').trim();
  const all = evalPackage
    ? db
        .prepare(
          'SELECT question_text, answer AS correct_answer_id, accepted_answers, rejected_answers, difficulty, package_id ' +
            'FROM v_bank_playable WHERE package_id = ? ORDER BY question_key'
        )
        .all(evalPackage)
    : db
        .prepare(
          'SELECT question_text, answer AS correct_answer_id, accepted_answers, rejected_answers, difficulty, package_id ' +
            'FROM v_bank_playable ORDER BY question_key'
        )
        .all();
  const rows = shuffle(all).slice(0, count);

  let asked = 0;
  let answered = 0;
  let correct = 0;
  let passes = 0;
  const latSum = [];

  for (const row of rows) {
    const options = buildOptions(row);
    if (!options) continue;
    asked += 1;

    if (chance(SKIP_P)) {
      passes += 1;
      continue;
    }

    const started = Date.now();
    let choice;
    if (MODEL === 'random') choice = { index: Math.floor(rand() * options.length), why: 'random' };
    else if (chance(GUESS_P)) choice = { index: Math.floor(rand() * options.length), why: 'угадал' };
    else choice = await askModel(row.question_text, options);
    const latency = Date.now() - started;

    if (!choice || choice.index < 0) {
      passes += 1;
      continue;
    }
    answered += 1;
    latSum.push(latency);
    const isRight = norm(options[choice.index]) === norm(pick(correctVariants(row)));
    if (isRight) correct += 1;
  }

  const avg = latSum.length ? Math.round(latSum.reduce((a, b) => a + b, 0) / latSum.length) : 0;
  console.log('\n=== КАЛИБРОВКА ===');
  console.log(
    `модель ${MODEL}${NUM_GPU === 0 ? ' (CPU)' : ''} · вариантов ${OPTIONS} · дистракторы ${DISTRACTOR_PACKAGES.join('+') || DISTRACTOR_SCOPE} · ` +
      `пропуск ${Math.round(SKIP_P * 100)}% · угадывание ${Math.round(GUESS_P * 100)}%`
  );
  console.log(
    `вопросов ${asked}, ответил ${answered}, промолчал ${passes}, верно ${correct} ` +
      `(${answered ? Math.round((correct / answered) * 100) : 0}% ответов, ` +
      `${asked ? Math.round((correct / asked) * 100) : 0}% всех вопросов), средняя задержка ${avg} мс`
  );
}

if (process.env.BOT_EVAL) {
  await runEval(Math.max(1, Number(process.env.BOT_EVAL)));
  db.close();
  process.exit(0);
}

connect();
// Старт игры — только если задан токен (иначе бот просто играет в чужой комнате).
await sleep(500);
if (adminToken && client && client.open) {
  await client.send({ type: 'START_GAME', token: adminToken });
}

const deadline = Date.now() + Number(process.env.BOT_GAME_TIMEOUT_MS || 15 * 60 * 1000);
while (!gameOver && Date.now() < deadline) await sleep(300);

report();
db.close();
process.exit(gameOver ? 0 : 1);
