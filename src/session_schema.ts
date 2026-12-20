// ===================================================================
//  session_schema.ts — слой истории партий (схема v7)
// ===================================================================
//
// Отдельный слой, не зависящий от questions / match_answers / leaderboard:
// комнату можно переигрывать сколько угодно — каждая партия получает свой
// session_id и остаётся в истории. Вопросы в партии — снимок (текст/ответ/
// комментарий/ключ), чтобы смена колоды или банка не переписала прошлое.
// ===================================================================

import type Database from 'better-sqlite3';

export const SESSION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS game_sessions (
    session_id         TEXT PRIMARY KEY,
    game_id            TEXT NOT NULL,
    package_id         TEXT,
    status             TEXT NOT NULL DEFAULT 'RUNNING', -- RUNNING|PAUSED|FINISHED|ABORTED
    started_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at        DATETIME,
    total_questions    INTEGER NOT NULL DEFAULT 0,
    points_per_correct INTEGER NOT NULL DEFAULT 10,
    config_json        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_gs_game ON game_sessions(game_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS game_session_questions (
    session_id     TEXT NOT NULL REFERENCES game_sessions(session_id) ON DELETE CASCADE,
    slot_index     INTEGER NOT NULL,                 -- 1..N, порядок показа
    question_key   TEXT NOT NULL,                    -- q_<16 hex> (ключ банка или по тексту)
    -- Снимок на случай JSON-режима и правок банка: история не должна зависеть
    -- от того, что сейчас лежит в question_bank.
    question_text  TEXT NOT NULL DEFAULT '',
    correct_answer TEXT NOT NULL DEFAULT '',
    comment        TEXT,
    package_id     TEXT,
    asked_at       DATETIME,
    ended_at       DATETIME,
    answers_count  INTEGER NOT NULL DEFAULT 0,
    correct_count  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, slot_index)
  );
  CREATE INDEX IF NOT EXISTS idx_gsq_key ON game_session_questions(question_key);

  CREATE TABLE IF NOT EXISTS game_answers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT NOT NULL REFERENCES game_sessions(session_id) ON DELETE CASCADE,
    slot_index   INTEGER NOT NULL,
    question_key TEXT NOT NULL,
    team_id      TEXT NOT NULL,
    team_answer  TEXT NOT NULL,
    is_correct   INTEGER NOT NULL DEFAULT 0,
    is_on_time   INTEGER NOT NULL DEFAULT 0,
    submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(session_id, slot_index, team_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ga_session ON game_answers(session_id, slot_index);
  CREATE INDEX IF NOT EXISTS idx_ga_key ON game_answers(question_key);
  CREATE INDEX IF NOT EXISTS idx_ga_team ON game_answers(session_id, team_id);

  CREATE TABLE IF NOT EXISTS session_history (
    session_id      TEXT PRIMARY KEY REFERENCES game_sessions(session_id) ON DELETE CASCADE,
    game_id         TEXT NOT NULL,
    package_id      TEXT,
    started_at      DATETIME NOT NULL,
    finished_at     DATETIME NOT NULL,
    duration_ms     INTEGER NOT NULL DEFAULT 0,
    questions_total INTEGER NOT NULL DEFAULT 0,
    questions_asked INTEGER NOT NULL DEFAULT 0,
    teams_total     INTEGER NOT NULL DEFAULT 0,
    answers_total   INTEGER NOT NULL DEFAULT 0,
    correct_total   INTEGER NOT NULL DEFAULT 0,
    top_team        TEXT,
    top_score       INTEGER,
    status          TEXT NOT NULL DEFAULT 'FINISHED'      -- FINISHED|ABORTED
  );
  CREATE INDEX IF NOT EXISTS idx_sh_game ON session_history(game_id, finished_at DESC);

  DROP VIEW IF EXISTS v_session_questions;
  DROP VIEW IF EXISTS v_session_leaderboard;
  DROP VIEW IF EXISTS v_session_history;

  CREATE VIEW v_session_questions AS
  SELECT sq.session_id, gs.game_id, gs.status, sq.slot_index, sq.question_key,
         COALESCE(NULLIF(sq.question_text, ''), qb.question_text, '') AS question_text,
         COALESCE(NULLIF(sq.correct_answer, ''), qb.answer, '') AS correct_answer,
         COALESCE(NULLIF(sq.comment, ''), qb.comment, '') AS comment,
         COALESCE(sq.package_id, qb.package_id) AS package_id,
         sq.asked_at, sq.ended_at, sq.answers_count, sq.correct_count
    FROM game_session_questions sq
    JOIN game_sessions gs USING (session_id)
    LEFT JOIN question_bank qb ON qb.question_key = sq.question_key;

  CREATE VIEW v_session_leaderboard AS
  SELECT a.session_id, a.team_id,
         SUM(a.is_correct)                         AS correct_count,
         SUM(a.is_correct) * gs.points_per_correct AS score
    FROM game_answers a JOIN game_sessions gs USING (session_id)
   GROUP BY a.session_id, a.team_id, gs.points_per_correct;

  CREATE VIEW v_session_history AS
  SELECT h.session_id, h.game_id, h.package_id, h.started_at, h.finished_at,
         h.duration_ms, h.questions_total, h.questions_asked, h.teams_total,
         h.answers_total, h.correct_total,
         CASE WHEN h.answers_total > 0
              THEN ROUND(100.0 * h.correct_total / h.answers_total, 1)
              ELSE 0 END AS correct_pct,
         h.top_team, h.top_score, h.status,
         gs.points_per_correct, gs.config_json
    FROM session_history h LEFT JOIN game_sessions gs USING (session_id);
`;

export function ensureSessionTables(db: Database.Database): void {
  db.exec(SESSION_SCHEMA_SQL);
}
