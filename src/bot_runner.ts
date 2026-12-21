// ===================================================================
//  bot_runner.ts — бот-команда как часть запуска сервера (BOT=1)
// ===================================================================
//
//  Зачем отдельный процесс, а не код в сервере: бот — обычная команда,
//  он должен видеть тот же HTTP-транспорт, ту же БД и те же правила, что
//  живой игрок. Скрипт scripts/bot.mjs уже это умеет, дублировать разбор
//  вопросов и выбор вариантов в сервере было бы второй копией логики.
//
//  Поведение при BOT=1:
//    1. `node scripts/bot.mjs --check` — есть ли модель (быстро, 3 с).
//    2. Нет модели/llama — в лог уходит причина, сервер играет без бота.
//    3. Есть — бот поднимается на этом же порту и комнате.
// ===================================================================

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GameConfig } from './types.js';

export interface BotHandle {
  stop(): void;
}

/** Сколько ждём проверку модели перед стартом бота. */
const PROBE_TIMEOUT_MS = 8_000;

export interface BotOptions {
  /** Корень репозитория LQUIZ (bot.mjs ищется в improved/scripts или scripts) */
  repoRoot: string;
  /** Рабочая БД сервера: бот обязан читать ту же (копию, а не оригинал) */
  dbFile: string;
}

/**
 * Поднять бота-команду. Возвращает null, если модель недоступна или скрипта
 * нет, — во всех случаях сервер продолжает работать без бота.
 */
export function startBot(config: GameConfig, options: BotOptions): BotHandle | null {
  const candidates = [
    join(options.repoRoot, 'improved', 'scripts', 'bot.mjs'),
    join(options.repoRoot, 'scripts', 'bot.mjs'),
  ];
  const script = candidates.find((p) => existsSync(p)) ?? candidates[0];
  if (!existsSync(script)) {
    console.warn(`⚠️  [BOT] BOT=1, но не найден ${script} — играем без бота`);
    return null;
  }

  const team = (process.env.BOT_TEAM || 'BotA').trim() || 'BotA';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Та же БД, что у сервера: в JSON-режиме вопросы комнаты лежат в копии,
    // и по оригиналу бот их не найдёт.
    DB_FILE: options.dbFile,
    // Игру запускает человек из админки; бот — только игрок. Автостарт
    // включается явно: BOT_START=1 (нужно для автономных прогонов).
    ADMIN_TOKEN: process.env.BOT_START === '1' ? config.ADMIN_TOKEN : '',
  };

  const probe = spawnSync(process.execPath, [script, '--check'], {
    env,
    timeout: PROBE_TIMEOUT_MS,
    encoding: 'utf8',
  });
  const probeText = `${probe.stdout ?? ''}${probe.stderr ?? ''}`.trim().replace(/\s+/g, ' ');
  const probeOk = probe.status === 0;

  if (!probeOk) {
    const reason = probeText || (probe.error ? probe.error.message : `код ${probe.status ?? '—'}`);
    console.warn(`⚠️  [BOT] BOT=1, но бот не стартует: ${reason}. Играем без бота.`);
    return null;
  }
  console.log(`🤖 [BOT] ${probeText || 'модель доступна'} — играет за «${team}»`);

  let child: ChildProcess | null = spawn(
    process.execPath,
    [script, String(config.PORT), config.GAME_ID, team],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const forward = (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      const text = line.trim();
      if (text) console.log(`[BOT] ${text}`);
    }
  };
  child.stdout?.on('data', forward);
  child.stderr?.on('data', forward);

  child.on('exit', (code, signal) => {
    if (code === 0) {
      console.log('🤖 [BOT] бот закончил игру');
    } else {
      console.warn(`⚠️  [BOT] бот завершился (${code ?? signal}) — игра продолжается без него`);
    }
    child = null;
  });

  return {
    stop(): void {
      if (!child) return;
      child.kill('SIGTERM');
      child = null;
    },
  };
}
