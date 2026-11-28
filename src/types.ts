// ===================================================================
//  types.ts — типы данных для LQUIZ
// ===================================================================

// --- Questions ---

export interface RawQuestion {
  id: number;
  text: string;
  commentary: string;
  answer: string;
  /** Пакет конкретного вопроса: в JSON-режиме один на всю колоду, в банке — свой. */
  packageId?: string;
  /** Картинка к вопросу: путь как в question_bank (`qsns_pics/<файл>`). */
  mediaPath?: string | null;
  /** text | graphics — часть кадров содержит ответ, это надо помнить при разборе. */
  mediaKind?: string | null;
  /** Описание картинки: alt для слабовидящих и материал для разбора спорных. */
  mediaDesc?: string | null;
  /** Атрибуция: автор вопроса, турнир/пакет-источник, ссылка на разбор. */
  author?: string | null;
  tournament?: string | null;
  sourceUrl?: string | null;
  /** TrueDL пакета (сложность — свойство пакета, см. таблицу packages). NULL — не заполнено. */
  difficulty?: number | null;
  /** Зачёт: дополнительные принимаемые ответы через `;`. */
  acceptedAnswers?: string | null;
  /** Незачёт: ответы, которые нельзя засчитать, через `;` — сильнее любого совпадения. */
  rejectedAnswers?: string | null;
}

export interface DBQuestion {
  game_id: string;
  question_id: number;
  question_text: string;
  correct_answer_id: string;
  comment: string;
  package_id: string;
  /** Картинка к вопросу (путь из банка) — переносится в копию комнаты при сидинге. */
  media_path?: string | null;
  media_kind?: string | null;
  media_desc?: string | null;
  /** TrueDL пакета, унаследованный вопросом при сидинге; NULL — у пакета не заполнено. */
  difficulty?: number | null;
  /** Зачёт: доп. ответы через `;` — принимаются наравне с correct_answer_id. */
  accepted_answers?: string | null;
  /** Незачёт: ответы через `;` — не засчитываются, даже если совпали с основным. */
  rejected_answers?: string | null;
}

export interface ArchiveQuestion {
  id: number;
  question_text: string;
  correct_answer_id: string;
  comment: string;
  package_id: string;
  source_file: string;
  /** комната, в которой вопрос играли последний раз */
  game_id: string | null;
  /** номер по порядку показа в этой комнате (1..N) */
  question_no: number | null;
  /** когда вопрос показывали последний раз */
  played_at: string | null;
  created_at: string;
  /** картинка к вопросу, если была */
  media_path?: string | null;
}

/** Комната в архиве: для переключателя на странице */
export interface ArchivedSession {
  gameId: string | null;
  questions: number;
  lastPlayed: string;
}

// --- Game state ---

export interface GameConfig {
  PORT: number;
  HOST: string;
  TOTAL_QUESTIONS: number;
  ROUND_TIME_MS: number;
  COOLDOWN_TIME_MS: number;
  POINTS_PER_CORRECT: number;
  PAUSE_AFTER_QUESTIONS: number;
  PAUSE_DURATION_MS: number;
  ADMIN_TOKEN: string;
  QUESTIONS_FILE: string;
  GAME_ID: string;
  /** true, если GAME_ID задан аргументом или переменной, а не взят по умолчанию */
  GAME_ID_EXPLICIT: boolean;
  /** Окно показа правильного ответа перед скорингом (было зашито 1500 мс) */
  ENDING_MS: number;
  /** Каталог локальной копии БД на ext4 ('' или 'off' — работать с оригиналом) */
  DB_COPY_DIR: string;
  /** Сливать изменения копии обратно в исходную БД при остановке */
  DB_SYNC_BACK: boolean;
  /** Поднимать бота-команду вместе с сервером (BOT=1) */
  BOT: boolean;
}

export interface MatchAnswer {
  id: number;
  game_id: string;
  question_id: number;
  team_id: string;
  team_answer: string;
  is_correct: number;
  submitted_at: string;
  is_on_time: number;
}

export interface LeaderboardEntry {
  game_id: string;
  team_id: string;
  score: number;
}

// --- Сообщения транспорта (события длинного опроса) ---

export type ClientMessage =
  | { type: 'START_GAME'; token?: string; isHost?: boolean }
  | { type: 'READY' }
  | { type: 'SUBMIT_ANSWER'; questionId: number; answer: string };

export type ServerMessage =
  | { type: 'GAME_STATE'; state: string }
  | { type: 'NEW_QUESTION'; question: DBQuestion }
  | { type: 'ROUND_ENDED'; questionId: number }
  | { type: 'SHOW_CORRECT_ANSWER'; questionId: number; answer: string }
  | { type: 'LEADERBOARD_UPDATE'; leaderboard: LeaderboardEntry[] }
  | { type: 'GAME_OVER'; leaderboard: LeaderboardEntry[] }
  | { type: 'GAME_PAUSED'; durationMs: number }
  | { type: 'GAME_RESUMING'; message: string }
  | { type: 'TEAM_READY_UPDATE'; readyTeams: string[] };

// --- Admin API types ---

export type AdminQuestion = DBQuestion;

export interface AdminAnswer extends Omit<MatchAnswer, 'is_correct' | 'is_on_time'> {
  is_correct: boolean;
  is_on_time: boolean;
}
