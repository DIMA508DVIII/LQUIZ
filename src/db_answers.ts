// ===================================================================
//  db_answers.ts — ответы команд, лидерборд, готовность
// ===================================================================

import { getInstance } from './db.js';
import type { MatchAnswer, LeaderboardEntry } from './types.js';

export interface AnswerInput {
  game_id: string;
  question_id: number;
  team_id: string;
  team_answer: string;
  is_on_time: boolean;
}

// -----------------------------------------------------------------
//  Answers
// -----------------------------------------------------------------

export function saveAnswer(input: AnswerInput): MatchAnswer | undefined {
  const dbRef = getInstance();
  // Опоздавший ответ не должен затирать вовремя данный: раньше здесь был
  // INSERT OR REPLACE, и клик, дошедший после конца раунда (state ENDING),
  // заменял верный ответ с is_on_time=1 на опоздавший с is_on_time=0 —
  // скоринг такую команду очков лишал. Перезапись разрешена, только если
  // прошлый ответ был опоздавшим (можно ответить вовремя) или новый —
  // вовремя (команда передумала внутри раунда).
  const stmt = dbRef.prepare(`
    INSERT INTO match_answers
      (game_id, question_id, team_id, team_answer, is_correct, submitted_at, is_on_time)
    VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(game_id, question_id, team_id) DO UPDATE SET
      team_answer = excluded.team_answer,
      is_on_time  = excluded.is_on_time,
      submitted_at = CURRENT_TIMESTAMP,
      is_correct  = 0
    WHERE match_answers.is_on_time = 0 OR excluded.is_on_time = 1
  `);
  stmt.run(
    input.game_id,
    input.question_id,
    input.team_id,
    input.team_answer,
    input.is_on_time ? 1 : 0
  );
  return getAnswer(input.game_id, input.question_id, input.team_id);
}

export function getAnswer(
  gameId: string,
  questionId: number,
  teamId: string
): MatchAnswer | undefined {
  const dbRef = getInstance();
  return dbRef
    .prepare('SELECT * FROM match_answers WHERE game_id = ? AND question_id = ? AND team_id = ?')
    .get(gameId, questionId, teamId) as MatchAnswer | undefined;
}

export function getAnswersForQuestion(gameId: string, questionId: number): MatchAnswer[] {
  const dbRef = getInstance();
  return dbRef
    .prepare('SELECT * FROM match_answers WHERE game_id = ? AND question_id = ? ORDER BY submitted_at ASC')
    .all(gameId, questionId) as MatchAnswer[];
}

export function getMatchAnswers(gameId: string): MatchAnswer[] {
  const dbRef = getInstance();
  return dbRef
    .prepare('SELECT * FROM match_answers WHERE game_id = ? ORDER BY question_id ASC, submitted_at ASC')
    .all(gameId) as MatchAnswer[];
}

export function updateAnswerCorrectness(
  gameId: string,
  questionId: number,
  teamId: string,
  isCorrect: boolean
): boolean {
  const dbRef = getInstance();
  const info = dbRef
    .prepare('UPDATE match_answers SET is_correct = ? WHERE game_id = ? AND question_id = ? AND team_id = ?')
    .run(isCorrect ? 1 : 0, gameId, questionId, teamId);
  return info.changes > 0;
}

// -----------------------------------------------------------------
//  Leaderboard
// -----------------------------------------------------------------

export function getLeaderboard(gameId: string): LeaderboardEntry[] {
  const dbRef = getInstance();
  return dbRef
    .prepare('SELECT game_id, team_id, score FROM leaderboard WHERE game_id = ? ORDER BY score DESC, team_id ASC')
    .all(gameId) as LeaderboardEntry[];
}

// Единственный источник правды по очкам: пересчёт из match_answers.
// Так ручные правки в админке и автоскоринг не расходятся.
export function recomputeLeaderboard(gameId: string, pointsPerCorrect: number): LeaderboardEntry[] {
  const dbRef = getInstance();
  const teams = dbRef
    .prepare('SELECT DISTINCT team_id FROM match_answers WHERE game_id = ?')
    .all(gameId) as Array<{ team_id: string }>;

  const upsert = dbRef.prepare(`
    INSERT INTO leaderboard (game_id, team_id, score) VALUES (?, ?, ?)
    ON CONFLICT(game_id, team_id) DO UPDATE SET score = excluded.score
  `);

  const tx = dbRef.transaction(() => {
    for (const { team_id } of teams) {
      const row = dbRef
        .prepare('SELECT COUNT(*) AS count FROM match_answers WHERE game_id = ? AND team_id = ? AND is_correct = 1')
        .get(gameId, team_id) as { count: number } | undefined;
      upsert.run(gameId, team_id, (row?.count ?? 0) * pointsPerCorrect);
    }
    // чистка команд, у которых не осталось ни одного ответа
    const known = teams.map((t) => t.team_id);
    const existing = dbRef
      .prepare('SELECT team_id FROM leaderboard WHERE game_id = ?')
      .all(gameId) as Array<{ team_id: string }>;
    for (const { team_id } of existing) {
      if (!known.includes(team_id)) {
        dbRef.prepare('DELETE FROM leaderboard WHERE game_id = ? AND team_id = ?').run(gameId, team_id);
      }
    }
  });
  tx();

  return getLeaderboard(gameId);
}

export function resetLeaderboard(gameId: string): void {
  const dbRef = getInstance();
  dbRef.prepare('DELETE FROM leaderboard WHERE game_id = ?').run(gameId);
}

// Команды, от которых уже прилетел хотя бы один ответ (используется в аудит-панели)
export function getReadyTeams(gameId: string): string[] {
  const dbRef = getInstance();
  const rows = dbRef
    .prepare('SELECT DISTINCT team_id FROM match_answers WHERE game_id = ? ORDER BY team_id ASC')
    .all(gameId) as Array<{ team_id: string }>;
  return rows.map((r) => r.team_id);
}
