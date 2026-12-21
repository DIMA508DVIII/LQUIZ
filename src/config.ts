// ===================================================================
//  config.ts — загрузка настроек (CLI → .env → defaults)
// ===================================================================
//
// CLI: node dist/index.js PORT HOST TOTAL_QUESTIONS ROUND_TIME_MS
//      COOLDOWN_TIME_MS POINTS_PER_CORRECT PAUSE_AFTER_QUESTIONS
//      PAUSE_DURATION_MS ADMIN_TOKEN QUESTIONS_FILE GAME_ID
//      ENDING_MS DB_COPY_DIR DB_SYNC_BACK BOT
// ===================================================================

import dotenv from 'dotenv';
import crypto from 'crypto';
import type { GameConfig } from './types.js';

dotenv.config();

function arg(index: number, fallback: string): string {
  const cli = process.argv.slice(2)[index];
  if (cli !== undefined && cli !== '') return cli;
  return fallback;
}

function int(value: string, fallback: number): number {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// GAME_ID по умолчанию не «настоящий»: в JSON-режиме комната переименуется
// в имя пакета (см. bootstrap), но только если её не задали явно.
const GAME_ID_FROM_CLI = process.argv.slice(2)[10];
const GAME_ID_FROM_ENV = process.env.GAME_ID;
const GAME_ID_EXPLICIT =
  (GAME_ID_FROM_CLI !== undefined && GAME_ID_FROM_CLI !== '') ||
  (GAME_ID_FROM_ENV !== undefined && GAME_ID_FROM_ENV !== '');

const config: GameConfig = {
  PORT: int(arg(0, process.env.PORT || '3000'), 3000),
  HOST: arg(1, process.env.HOST || '0.0.0.0'),
  TOTAL_QUESTIONS: int(arg(2, process.env.TOTAL_QUESTIONS || '36'), 36),
  ROUND_TIME_MS: int(arg(3, process.env.ROUND_TIME_MS || '30000'), 30000),
  COOLDOWN_TIME_MS: int(arg(4, process.env.COOLDOWN_TIME_MS || '3000'), 3000),
  POINTS_PER_CORRECT: int(arg(5, process.env.POINTS_PER_CORRECT || '10'), 10),
  PAUSE_AFTER_QUESTIONS: int(arg(6, process.env.PAUSE_AFTER_QUESTIONS || '12'), 12),
  PAUSE_DURATION_MS: int(arg(7, process.env.PAUSE_DURATION_MS || '30000'), 30000),
  ADMIN_TOKEN: arg(8, process.env.ADMIN_TOKEN || crypto.randomBytes(3).toString('hex'))
    .toUpperCase()
    .trim(),
  // Пусто = брать колоду из банка question_bank (только вопросы с заполненным ответом).
  QUESTIONS_FILE: arg(9, process.env.QUESTIONS_FILE || ''),
  GAME_ID: arg(10, GAME_ID_FROM_ENV || 'GM1'),
  GAME_ID_EXPLICIT,
  // Окно показа правильного ответа. Раньше было const ENDING_MS = 1500 в game.ts,
  // из-за чего минимальная партия на 36 вопросов упиралась в 54 с.
  ENDING_MS: int(arg(11, process.env.ENDING_MS || '1500'), 1500),
  // Копия БД на быстром локальном диске (необязательно): на drvfs/ftp-шарах
  // база тормозит. 'off' или '' отключает копирование; DB_FILE (если задан)
  // отменяет копию целиком.
  DB_COPY_DIR: arg(12, process.env.DB_COPY_DIR ?? '').trim(),
  DB_SYNC_BACK: !['0', 'false', 'no', 'off'].includes(
    arg(13, process.env.DB_SYNC_BACK || '1').trim().toLowerCase()
  ),
  // Бот-команда вместе с сервером: 1 — поднять scripts/bot.mjs на этой же
  // машине (комната, порт и БД — от сервера). Нет модели — пишем в лог
  // причину и играем без бота, сервер при этом работает как обычно.
  BOT: ['1', 'true', 'on', 'yes'].includes(arg(14, process.env.BOT || '0').trim().toLowerCase()),
};

export { config };
export type { GameConfig };
