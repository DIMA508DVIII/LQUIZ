// ===================================================================
//  server.ts — Fastify: статика, клиент, маршруты, bootstrap
// ===================================================================

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { join, dirname, resolve, basename } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { networkInterfaces } from 'os';
import { registerAdminRoutes } from './admin.js';
import { GameManager } from './game.js';
import { registerPollRoutes } from './poll.js';
import { startBot, type BotHandle } from './bot_runner.js';
import { pollBroker } from './poll_broker.js';
import * as db from './db.js';
import { loadBankDeck, markBankPlayed, packageIdForFile, importQuestionsFromFiles } from './question_bank.js';
import { extractInlineMedia } from './media_url.js';
import { recordHttpRequest } from './metrics.js';
import type { GameConfig, RawQuestion } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// improved/src -> improved/src/../.. = корень репозитория LQUIZ
const REPO_ROOT = resolve(__dirname, '..', '..');

const fastify: FastifyInstance = Fastify({ logger: true });

// Счётчики HTTP для /status.metrics: onResponse видит и 429 из лимитера
// (preHandler), и 404, и 5xx от обработчика ошибок Fastify.
fastify.addHook('onResponse', async (_request, reply) => {
  recordHttpRequest(reply.statusCode);
});
fastify.addHook('onError', async (request, _reply, error) => {
  request.log.error({ err: error }, '[ERROR] ошибка обработки запроса');
});

// Сколько держим в памяти отработавшую/осиротевшую комнату и как часто
// проверяем (10 минут хватает, чтобы админка дочитала итоги игры).
// Переопределяется переменными окружения — удобно для тестов и для
// маленьких ВМ, где памяти мало.
const ROOM_IDLE_MS = Number(process.env.ROOM_IDLE_MS ?? 10 * 60_000);
// Активную игру без единого опрашивающего клиента останавливаем через 5 минут:
// иначе «забытая» тестовая комната продолжает крутить вопросы до конца колоды.
const ROOM_ABANDON_MS = Number(process.env.ROOM_ABANDON_MS ?? 5 * 60_000);
const ROOM_GC_INTERVAL_MS = Number(process.env.ROOM_GC_INTERVAL_MS ?? 60_000);

// -----------------------------------------------------------------
//  Загрузка вопросов из JSON в БД комнаты
// -----------------------------------------------------------------

function resolveQuestionsFile(filePath: string): string {
  const candidates = [
    filePath,
    resolve(process.cwd(), filePath),
    join(__dirname, 'questions.json'),
    join(process.cwd(), 'src', 'questions.json'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(`Questions file not found. Tried: ${candidates.join(', ')}`);
}

// Что попало в комнату — печатаем в лог, чтобы GM1 не был безымянным.
export interface SeededDeck {
  count: number;
  packageId: string;
  label: string;
}

function seedQuestionsFromJSON(gameId: string, filePath: string, limit: number): SeededDeck {
  const targetPath = resolveQuestionsFile(filePath);
  // Пакет — по имени файла (та же логика, что при импорте в банк): раньше здесь
  // стоял хардкод KRUG_SET, и любой другой JSON архивировался как KRUG_SET.
  const packageId = packageIdForFile(basename(targetPath));
  const raw = JSON.parse(readFileSync(targetPath, 'utf-8')) as RawQuestion[] | { questions: RawQuestion[] };
  const list = Array.isArray(raw) ? raw : raw.questions;

  // Раздатка может быть тегом внутри текста (<img src="/images/…">): клиент
  // рендерит текст через textContent, поэтому тег надо вынуть в media.
  const questions: RawQuestion[] = list.map((q) => {
    const inline = extractInlineMedia(q.text);
    // Файлы пакетов бывают и в snake_case — читаем оба написания.
    const loose = q as RawQuestion & { accepted_answers?: string | null; rejected_answers?: string | null };
    return {
      id: Number(q.id),
      text: inline.text,
      commentary: String(q.commentary ?? ''),
      answer: String(q.answer ?? ''),
      mediaPath: inline.media,
      // Пакет может нести правила зачёта и сложность прямо в JSON:
      // без этого поля терялись при игре по файлу (в банке они работали).
      acceptedAnswers: q.acceptedAnswers ?? loose.accepted_answers ?? null,
      rejectedAnswers: q.rejectedAnswers ?? loose.rejected_answers ?? null,
      difficulty: q.difficulty ?? null,
    };
  });

  db.saveQuestions(gameId, questions, packageId);

  // Игра идёт в порядке возрастания question_id (getQuestions сортирует так же),
  // поэтому номер показа = место в этом порядке, а не порядок в JSON.
  // В архив пишем только то, что реально попадёт в игру (TOTAL_QUESTIONS):
  // раньше комнату с лимитом 3 записывали в архив на все 213 вопросов файла.
  const playOrder = [...questions].sort((a, b) => a.id - b.id).slice(0, limit);
  playOrder.forEach((q, index) => {
    db.archiveQuestion(
      {
        game_id: gameId,
        question_id: q.id,
        question_text: q.text,
        correct_answer_id: q.answer,
        comment: q.commentary,
        package_id: packageId,
        media_path: q.mediaPath ?? null,
      },
      targetPath,
      index + 1
    );
  });
  db.pruneArchivedSession(gameId, playOrder.length);

  const label = `пакет ${packageId} (${questions.length} вопросов из ${basename(targetPath)})`;
  console.log(`✅ [DATA] ${questions.length} вопросов из ${targetPath} → комната ${gameId} · ${label}`);
  return { count: questions.length, packageId, label };
}

// -----------------------------------------------------------------
//  Загрузка вопросов из банка (когда JSON для старта не передан)
// -----------------------------------------------------------------

function seedQuestionsFromBank(gameId: string, limit: number, packageId = ''): SeededDeck {
  const pkg = packageId.trim();
  const deck = loadBankDeck(limit, gameId, pkg);

  if (deck.questions.length === 0) {
    console.warn(
      pkg
        ? `⚠️  [BANK] В пакете ${pkg} нет играбельных вопросов с заполненным ответом.`
        : '⚠️  [BANK] В банке нет вопросов с заполненным ответом. ' +
            'Импортируйте их: npm run import-bank'
    );
    db.saveQuestions(gameId, [], 'BANK');
    return { count: 0, packageId: 'BANK', label: pkg ? `пакет ${pkg} пуст` : 'банк пуст' };
  }

  const questions: RawQuestion[] = deck.questions.map((q, index) => ({
    id: index + 1,
    text: q.text,
    commentary: q.comment,
    answer: q.answer,
    packageId: q.packageId,
    mediaPath: q.media,
    mediaKind: q.mediaKind,
    mediaDesc: q.mediaDesc,
    difficulty: q.difficulty,
    acceptedAnswers: q.acceptedAnswers,
    rejectedAnswers: q.rejectedAnswers,
  }));

  db.saveQuestions(gameId, questions, 'BANK');
  // Отмечаем колоду сыгранной здесь, на старте игры: следующий старт (в этой
  // же комнате или в другой) возьмёт другие свежие вопросы.
  markBankPlayed(deck.questions.map((q) => q.key));

  deck.questions.forEach((q, index) => {
    db.archiveQuestion(
      {
        game_id: gameId,
        question_id: index + 1,
        question_text: q.text,
        correct_answer_id: q.answer,
        comment: q.comment,
        package_id: q.packageId,
        media_path: q.media,
      },
      'question_bank',
      index + 1
    );
  });
  db.pruneArchivedSession(gameId, deck.questions.length);

  // Из каких пакетов собрана колода — видно в логе и в строке подключения.
  const packages = [...new Set(deck.questions.map((q) => q.packageId))].sort();
  const label =
    `банк${pkg ? ` [пакет ${pkg}]` : ''}: ${questions.length} из ${deck.available} играбельных ` +
    `(свежих ${deck.fresh}), пакетов ${packages.length} (${packages.join(', ')})`;

  if (deck.excluded > 0 || deck.skippedMissingMedia > 0) {
    console.log(
      `ℹ️  [BANK] не в колоде: помечено «не играть» ${deck.excluded}, ` +
        `без файла картинки ${deck.skippedMissingMedia}`
    );
  }

  if (deck.fresh < questions.length) {
    console.warn(
      `⚠️  [BANK] Свежих вопросов меньше колоды (${deck.fresh} из ${questions.length}) — ` +
        'в наборе есть уже сыгранные ранее. Пополнить банк ответами: ' +
        'v_bank_missing_answer / v_bank_suggestions'
    );
  }

  console.log(
    `✅ [BANK] ${questions.length} из ${deck.available} вопросов банка → комната ${gameId} · ${label}`
  );
  if (questions.length < limit) {
    console.warn(
      `⚠️  [BANK] ${pkg ? `В пакете ${pkg}` : 'В банке'} только ${deck.available} вопросов с ответом, а TOTAL_QUESTIONS=${limit}`
    );
  }

  return { count: questions.length, packageId: 'BANK', label };
}

// -----------------------------------------------------------------
//  Адреса для игры по локальной сети
// -----------------------------------------------------------------

// Слушаем 0.0.0.0, но fastify.listen() возвращает первый попавшийся интерфейс:
// в WSL это 10.255.255.254 из lo, по нему телефон не подключится. Поэтому
// собираем реальные IPv4-адреса и отсекаем служебные интерфейсы.
const SKIP_IFACE = /^(lo|docker|br-|veth|virbr|cni|kube|tun|tap)/;

function collectLanUrls(port: number): string[] {
  const found: Array<{ ip: string; rank: number }> = [];

  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (!addrs || SKIP_IFACE.test(name)) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      if (ip.startsWith('169.254.')) continue;        // link-local
      // приоритет: домашние/офисные сети, затем прочие приватные
      const rank = ip.startsWith('192.168.')
        ? 0
        : /^10\./.test(ip)
        ? 1
        : /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
        ? 2
        : 3;
      found.push({ ip, rank });
    }
  }

  return [...new Set(found.sort((a, b) => a.rank - b.rank).map((x) => x.ip))];
}

// -----------------------------------------------------------------
//  Bootstrap
// -----------------------------------------------------------------

function importMemoJsonFromEnv(): void {
  const filePath = (process.env.MEMOJSON_FILE ?? '').trim();
  if (!filePath) return;
  if (!existsSync(filePath)) {
    console.warn(`⚠️  [MEMOJSON] файл не найден: ${filePath}`);
    return;
  }
  try {
    const fileName = basename(filePath);
    const stats = importQuestionsFromFiles(dirname(filePath), {
      file: fileName,
      packageId: 'memojson',
      replace: true,
    });
    const st = stats[0];
    if (!st) {
      console.warn(`⚠️  [MEMOJSON] файл ${fileName} не подошёл под questions*.json`);
      return;
    }
    if (st.errors.length > 0) {
      console.warn(`⚠️  [MEMOJSON] ${st.errors.join('; ')}`);
      return;
    }
    const imported = st.inserted + st.alreadyPresent;
    console.log(
      `✅ [MEMOJSON] пакет memojson: ${imported} вопросов ` +
        `(новых ${st.inserted}, без ответа ${st.withoutAnswer}, пропущено ${st.skippedNoText + st.skippedPlaceholder})`
    );
    if (imported === 0) {
      console.warn('⚠️  [MEMOJSON] в JSON не нашлось вопросов для импорта');
    }
  } catch (err) {
    console.warn(`⚠️  [MEMOJSON] не удалось импортировать ${filePath}: ${(err as Error).message}`);
  }
}

export async function bootstrap(config: GameConfig): Promise<void> {
  // 1. БД
  // Сначала выбор рабочего файла: если разрешена копия на ext4 — снимаем её
  // ДО первого getInstance(), иначе откроется оригинал на drvfs.
  db.configureDatabase(config.DB_COPY_DIR);
  db.getInstance();
  console.log(
    `🗄️  БД: ${db.dbPath()}${db.isUsingCopy() ? ' (локальная копия)' : ''}` +
      (config.DB_SYNC_BACK && db.isUsingCopy() ? ' · слияние при остановке: включено' : '')
  );

  // 1b. Если передан JSON-пакет (поле в Android-хосте или MEMOJSON_FILE в env),
  // импортируем/заменяем пакет `memojson` в банке ДО сборки колоды. Ошибки JSON
  // не валят сервер: пишем предупреждение и работаем с остальным банком.
  importMemoJsonFromEnv();

  // 2. Игровой менеджер
  // Комнаты живут в памяти: пустые выкидываем сразу, отработавшие — по TTL,
  // чтобы админка успела дочитать итоги (см. GameManager.reap()).
  // Транспорт — длинный опрос: события складываются в журнал pollBroker,
  // а висящие GET /poll забирают их по курсору since.
  // Колода подаётся на каждый старт игры (prepareDeck): повторный турнир в той
  // же комнате получает следующую порцию неигранных вопросов, а комната с
  // другим gameId — свою колоду. Раньше вопросы сиделись один раз при запуске.
  const prepareDeck = (
    gameId: string,
    options?: { packageId?: string | null }
  ): SeededDeck =>
    config.QUESTIONS_FILE
      ? seedQuestionsFromJSON(gameId, config.QUESTIONS_FILE, config.TOTAL_QUESTIONS)
      : seedQuestionsFromBank(gameId, config.TOTAL_QUESTIONS, options?.packageId ?? '');

  const gameManager = new GameManager(
    (gameId, message) => {
      pollBroker.append(gameId, message);
    },
    config,
    {
      idleMs: ROOM_IDLE_MS,
      abandonMs: ROOM_ABANDON_MS,
      hasSockets: (gameId) => pollBroker.hasPollers(gameId),
    },
    prepareDeck
  );

  // 3. Режим вопросов: явный JSON или банк. Сами вопросы в БД здесь не пишем —
  // это делает prepareDeck на старте игры (одна точка правды для всех комнат).
  // В JSON-режиме комната по умолчанию называется по пакету (имя файла):
  // запуск «из коробки» даёт комнату SBR_4, а не безымянную GM1. Явно заданный
  // GAME_ID (аргумент или env) не переопределяется.
  let deckMode: string;
  if (config.QUESTIONS_FILE) {
    const resolved = resolveQuestionsFile(config.QUESTIONS_FILE);
    const derived = packageIdForFile(basename(resolved));
    if (!config.GAME_ID_EXPLICIT) {
      config.GAME_ID = derived;
      console.log(`🏷️  GAME_ID не задан — комната по имени пакета: ${derived}`);
    }
    deckMode = `пакет ${derived} (${basename(resolved)})`;
  } else {
    deckMode = `колода из банка (до ${config.TOTAL_QUESTIONS} вопросов)`;
  }
  console.log(`🎲 Комната ${config.GAME_ID} · ${deckMode} — колода собирается на каждый старт игры`);

  // 4. Транспорт игры: длинный опрос (GET /poll) + действия POST /ready|/answer|/start
  registerPollRoutes(fastify, gameManager, config, pollBroker);

  // 5. Статика с картинками вопросов (если папка есть)
  const imagesRoot = join(REPO_ROOT, 'qstns', 'images');
  if (existsSync(imagesRoot)) {
    await fastify.register(fastifyStatic, { root: imagesRoot, prefix: '/images' });
    console.log(`🖼️  Static images: ${imagesRoot} → /images`);
  } else {
    console.warn(`⚠️  Папка картинок не найдена (${imagesRoot}) — /images отключён`);
  }

  // Картинки, распознанные из скриншотов (банк, media_path = qsns_pics/<file>):
  // раздаём по /media/<file> прямо из исходной папки, без копирования.
  // Папку создаём заранее: импорт DOCX (POST /admin/import-docx) может положить
  // туда картинки уже после старта, а статик-роут должен быть зарегистрирован.
  const mediaRoot = join(REPO_ROOT, 'qstns', 'qsns_pics');
  try {
    mkdirSync(mediaRoot, { recursive: true });
  } catch (err) {
    console.warn(`⚠️  Не удалось создать папку qsns_pics (${mediaRoot}): ${(err as Error).message}`);
  }
  if (existsSync(mediaRoot)) {
    await fastify.register(fastifyStatic, {
      root: mediaRoot,
      prefix: '/media',
      decorateReply: false,
      // имена файлов кириллические и с пробелами — отдаём как есть
      index: false,
    });
    console.log(`🗂️  Static media: ${mediaRoot} → /media`);
  } else {
    console.warn(`⚠️  Папка qsns_pics не найдена (${mediaRoot}) — /media отключён`);
  }

  // 6. Клиент команд
  const clientCandidates = [
    join(__dirname, 'client.html'),
    join(__dirname, '..', 'src', 'client.html'),
    join(process.cwd(), 'src', 'client.html'),
  ];
  const serveClient = (_request: unknown, reply: import('fastify').FastifyReply) => {
    for (const candidate of clientCandidates) {
      if (existsSync(candidate)) {
        return reply.type('text/html; charset=utf-8').send(readFileSync(candidate, 'utf-8'));
      }
    }
    return reply.code(404).send('client.html not found');
  };
  fastify.get('/', serveClient);
  fastify.get('/client.html', serveClient);

  // 7. REST + админка
  registerAdminRoutes(fastify, config, gameManager);

  // 8. Слушаем
  let gcTimer: NodeJS.Timeout | null = null;
  let botHandle: BotHandle | null = null;
  try {
    const address = await fastify.listen({ port: config.PORT, host: config.HOST });
    console.log(`✅ Server online: ${address}`);
    console.log(`🔑 ADMIN_TOKEN: [ ${config.ADMIN_TOKEN} ]`);
    console.log(`📊 Админ-панель: ${address}/dashboard?admin_token=${config.ADMIN_TOKEN}`);
    console.log(`🎮 Клиент команды: ${address}/?gameId=${config.GAME_ID}&team=Team1`);
    // Что именно в комнате: gameId — это комната, а не пакет, поэтому пакет
    // печатаем отдельно (в режиме банка их несколько).
    console.log(`🎲 Комната ${config.GAME_ID} · ${deckMode}`);

    // Бот-команда вместе с сервером (BOT=1). Модель может быть недоступна —
    // тогда в логе остаётся причина, а игра идёт как обычно, без бота.
    if (config.BOT) {
      botHandle = startBot(config, { repoRoot: REPO_ROOT, dbFile: db.dbPath() });
    }

    // Сборка мусора комнат и журналов событий: без этого Map комнат и
    // буферы событий растут на каждый уникальный gameId и не уменьшаются.
    gcTimer = setInterval(() => {
      const dropped = gameManager.reap();
      const pruned = pollBroker.prune(ROOM_IDLE_MS);
      const live = pollBroker.stats();
      if (dropped > 0 || pruned > 0) {
        console.log(
          `[GC] выгружено комнат: ${dropped}, журналов: ${pruned}; ` +
            `в памяти комнат ${live.rooms}, ожидающих ${live.waiters}, событий ${live.events}`
        );
      }
    }, ROOM_GC_INTERVAL_MS);
    gcTimer.unref();

    // Строка для игры по локальной сети: по ней команда заходит с телефона/ноутбука.
    const lanIps = collectLanUrls(config.PORT);
    if (lanIps.length) {
      const link = (ip: string) =>
        `http://${ip}:${config.PORT}/?gameId=${encodeURIComponent(config.GAME_ID)}&team=Team1`;
      console.log('🌐 По локальной сети:');
      for (const ip of lanIps) console.log(`   🎮 команда: ${link(ip)}`);
      console.log(
        `   📊 админка: http://${lanIps[0]}:${config.PORT}/dashboard?admin_token=${config.ADMIN_TOKEN}`
      );
    } else {
      console.warn(
        '⚠️  LAN-адрес не найден (виден только loopback) — команды смогут зайти лишь с этой машины'
      );
    }
  } catch (err) {
    console.error('❌ Error starting server:', err);
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    console.log(`\n${signal} — останавливаюсь...`);
    // Сначала будим висящие /poll и снимаем таймеры: пока висят setTimeout,
    // event loop жив, процесс не выходит и контейнер получает SIGKILL
    // через весь grace-период — снаружи это выглядит как «зомби».
    const woken = pollBroker.closeAll();
    if (botHandle) botHandle.stop();
    if (gcTimer) clearInterval(gcTimer);
    gameManager.disposeAll();
    console.log(`[SHUTDOWN] ожидающих опросов разбужено: ${woken}, комнат осталось: ${gameManager.stats().rooms}`);
    try {
      await Promise.race([
        fastify.close(),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
    } catch (err) {
      console.error('[SHUTDOWN] fastify.close() не завершился штатно:', err);
    }
    db.closeInstance();
    // Результаты партии живут в копии на ext4 — сливаем их в оригинал,
    // иначе после рестарта пропадут ответы, лидерборд и archived-вопросы.
    if (config.DB_SYNC_BACK) db.syncBackToOriginal();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

export { fastify };
