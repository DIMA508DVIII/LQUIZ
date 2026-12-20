// ===================================================================
//  test_sessions.mjs — история партий (game_sessions / game_answers / session_history)
//  Запуск: npx tsx scripts/test_sessions.mjs             (юнит на временной БД)
//          npx tsx scripts/test_sessions.mjs --http PORT TOKEN (HTTP после смоука)
//  Шаг в scripts/check.sh.
// ===================================================================

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

const DB = `/tmp/lquiz_test_sessions_${process.pid}.db`;
process.env.DB_FILE = DB;

const db = await import('../src/db.js');
const sessions = await import('../src/sessions.js');

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks += 1;
};

const cleanup = () => {
  try {
    db.closeInstance();
  } catch {}
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
};

try {
  const dbRef = db.getInstance();
  ok(Number(dbRef.pragma('user_version', { simple: true })) === 7, 'схема v7');
  const tables = dbRef
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('game_sessions','game_session_questions','game_answers','session_history') ORDER BY name"
    )
    .all()
    .map((r) => r.name);
  ok(tables.length === 4, '4 таблицы истории партий');
  const views = dbRef
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='view' AND name IN ('v_session_history','v_session_leaderboard','v_session_questions') ORDER BY name"
    )
    .all()
    .map((r) => r.name);
  ok(views.length === 3, '3 вьюхи истории партий');

  // --- партия 1: 2 вопроса, 3 команды, опоздавший ответ ---
  const s1 = sessions.createGameSession({
    gameId: 'ROOM1',
    packageId: 'PACK',
    totalQuestions: 2,
    pointsPerCorrect: 10,
    config: { ROUND_TIME_MS: 30000 },
    questions: [
      { slotIndex: 1, text: 'Первый вопрос?', answer: 'Ответ 1', comment: 'к1', packageId: 'PACK' },
      { slotIndex: 2, text: 'Второй вопрос?', answer: 'Ответ 2', comment: 'к2', packageId: 'PACK' },
    ],
  });
  ok(/^ROOM1-\d{8}T\d{6}-[0-9a-f]{4}$/.test(s1), `sessionId формата комнаты: ${s1}`);
  let qs = sessions.getSessionQuestions(s1);
  ok(qs.length === 2 && qs[0].slot_index === 1 && qs[1].slot_index === 2, '2 слота-снимка');
  ok(qs.every((q) => /^q_[0-9a-f]{16}$/.test(q.question_key)), 'ключи вопросов q_<16hex>');
  ok(qs[0].question_text === 'Первый вопрос?' && qs[0].correct_answer === 'Ответ 1', 'снимок текста и ответа');
  ok(qs[0].asked_at === null && qs[0].ended_at === null, 'до показа asked/ended пустые');

  sessions.markSessionAsked(s1, 1);
  sessions.saveSessionAnswer(s1, 1, 'Alpha', 'Ответ 1', true);
  sessions.saveSessionAnswer(s1, 1, 'Beta', 'неверно', true);
  sessions.saveSessionAnswer(s1, 1, 'Gamma', 'поздно', false);
  sessions.updateSessionAnswerCorrectness(s1, 1, 'Alpha', true);
  sessions.updateSessionAnswerCorrectness(s1, 1, 'Beta', false);
  sessions.markSessionEnded(s1, 1);
  qs = sessions.getSessionQuestions(s1);
  ok(Boolean(qs[0].asked_at) && Boolean(qs[0].ended_at), 'asked_at/ended_at проставлены');
  ok(qs[0].answers_count === 3 && qs[0].correct_count === 1, 'счётчики слота 1: 3 ответа / 1 верный');

  // опоздавший ответ не затирает вовремя данный (та же логика, что match_answers)
  sessions.saveSessionAnswer(s1, 1, 'Alpha', 'другой', false);
  const alphaAns = sessions.getSessionAnswers(s1, 1).find((a) => a.team_id === 'Alpha');
  ok(alphaAns && alphaAns.team_answer === 'Ответ 1' && alphaAns.is_on_time === 1, 'опоздавший не затёр вовремя данный');

  sessions.markSessionAsked(s1, 2);
  sessions.saveSessionAnswer(s1, 2, 'Beta', 'Ответ 2', true);
  sessions.markSessionEnded(s1, 2);
  sessions.updateSessionAnswerCorrectness(s1, 2, 'Beta', true);
  sessions.markSessionAsked(s1, 2); // повторный asked не должен терять дату
  qs = sessions.getSessionQuestions(s1);
  ok(qs[1].answers_count === 1 && qs[1].correct_count === 1, 'счётчики слота 2: 1/1');

  ok(sessions.finalizeSession(null) === null, 'null-сессия не падает');
  let h1 = sessions.finalizeSession(s1, 'FINISHED');
  ok(h1 && h1.status === 'FINISHED', 'итог партии 1 записан');
  ok(h1.questions_total === 2 && h1.questions_asked === 2, 'questions_total/asked = 2');
  ok(h1.teams_total === 3 && h1.answers_total === 4, '3 команды, 4 ответа');
  ok(h1.correct_total === 2 && h1.correct_pct === 50, 'верных 2, процент 50');
  ok(h1.top_team === 'Alpha' && h1.top_score === 10, 'топ: Alpha 10 (при равенстве — по алфавиту)');
  ok(h1.package_id === 'PACK' && h1.points_per_correct === 10, 'пакет и цена очка');
  ok(h1.duration_ms >= 0 && Boolean(h1.config_json), 'длительность и снимок конфига');
  const lb1 = sessions.getSessionLeaderboard(s1);
  ok(lb1.length === 3 && lb1[0].team_id === 'Alpha' && lb1[0].score === 10, 'v_session_leaderboard: 3 команды');
  ok(lb1.find((r) => r.team_id === 'Gamma').score === 0, 'Gamma: 0 очков');
  const histAgain = sessions.finalizeSession(s1, 'ABORTED');
  ok(histAgain && histAgain.status === 'FINISHED' && histAgain.correct_total === 2, 'повторная финализация идемпотентна');

  // --- партия 2 в той же комнате: история не затирается ---
  const s2 = sessions.createGameSession({
    gameId: 'ROOM1',
    packageId: 'PACK',
    totalQuestions: 1,
    pointsPerCorrect: 10,
    questions: [{ slotIndex: 1, text: 'Третий вопрос?', answer: 'Ответ 3' }],
  });
  ok(s2 !== s1, 'у второй партии свой sessionId');
  sessions.markSessionAsked(s2, 1);
  sessions.saveSessionAnswer(s2, 1, 'Beta', 'Ответ 3', true);
  sessions.updateSessionAnswerCorrectness(s2, 1, 'Beta', true);
  sessions.markSessionEnded(s2, 1);
  const h2 = sessions.finalizeSession(s2, 'FINISHED');
  ok(h2 && h2.top_team === 'Beta' && h2.top_score === 10 && h2.correct_pct === 100, 'итог партии 2');
  const list = sessions.listSessionHistory(10, 0, 'ROOM1');
  ok(list.length === 2 && sessions.countSessionHistory('ROOM1') === 2, 'обе партии комнаты в истории');
  ok(list.some((r) => r.session_id === s1) && list.some((r) => r.session_id === s2), 'старая партия не потеряна');
  const gs = dbRef.prepare("SELECT status, finished_at FROM game_sessions WHERE game_id='ROOM1' ORDER BY started_at").all();
  ok(gs.length === 2 && gs.every((r) => r.status === 'FINISHED' && Boolean(r.finished_at)), 'game_sessions: 2 FINISHED');

  // --- партия 3: остановка (ABORTED) ---
  const s3 = sessions.createGameSession({
    gameId: 'ROOM1',
    totalQuestions: 2,
    pointsPerCorrect: 10,
    questions: [{ slotIndex: 1, text: 'Четвёртый вопрос?', answer: 'Ответ 4' }],
  });
  sessions.markSessionAsked(s3, 1);
  sessions.saveSessionAnswer(s3, 1, 'Alpha', 'неверно', true);
  sessions.setSessionStatus(s3, 'PAUSED');
  ok(
    dbRef.prepare('SELECT status FROM game_sessions WHERE session_id = ?').get(s3).status === 'PAUSED',
    'статус PAUSED до финализации'
  );
  const h3 = sessions.finalizeSession(s3, 'ABORTED');
  ok(h3 && h3.status === 'ABORTED' && h3.questions_asked === 1 && h3.answers_total === 1, 'ABORTED-партия в истории');
  ok(
    dbRef.prepare('SELECT status FROM game_sessions WHERE session_id = ?').get(s3).status === 'ABORTED',
    'game_sessions.status = ABORTED'
  );
  sessions.setSessionStatus(s3, 'RUNNING');
  ok(
    dbRef.prepare('SELECT status FROM game_sessions WHERE session_id = ?').get(s3).status === 'ABORTED',
    'после финализации статус не перезаписывается'
  );

  ok(sessions.getSessionHistory('nope') === undefined, 'неизвестная сессия → undefined');
  sessions.setSessionStatus(null, 'PAUSED');
  sessions.markSessionAsked(null, 1);
  sessions.markSessionEnded(null, 1);
  sessions.saveSessionAnswer(null, 1, 'X', 'Y', true);
  ok(true, 'null-session хуки безопасны');
} finally {
  cleanup();
}

// --- HTTP: после смоука в общей БД должна быть хотя бы одна FINISHED-партия ---
const args = process.argv.slice(2);
const httpIdx = args.indexOf('--http');
if (httpIdx !== -1) {
  const port = args[httpIdx + 1];
  const token = args[httpIdx + 2];
  assert.ok(port && token, 'нужны PORT и ADMIN_TOKEN');
  const base = `http://127.0.0.1:${port}`;
  const json = (res) => res.json();

  const noAuth = await fetch(`${base}/admin/sessions`);
  ok(noAuth.status === 401, '/admin/sessions без токена → 401');

  const listRes = await fetch(`${base}/admin/sessions?admin_token=${encodeURIComponent(token)}&limit=20`);
  ok(listRes.status === 200, '/admin/sessions → 200');
  const list = await json(listRes);
  ok(Array.isArray(list.sessions) && typeof list.total === 'number', 'список сессий');
  const finished = list.sessions.find(
    (s) => s.status === 'FINISHED' && s.questions_total >= 3 && s.answers_total > 0
  );
  ok(Boolean(finished), `в истории есть FINISHED-партия смоука (всего ${list.total})`);
  ok(finished.game_id && finished.session_id, 'у партии есть комнаты и id');
  ok(finished.questions_asked >= 3, 'отмечены показанные вопросы');
  ok(finished.teams_total >= 2, 'учтены обе команды смоука');
  ok(finished.top_team && finished.top_score === 30, 'топ-команда и счёт 30 (смоук)');

  const oneRes = await fetch(
    `${base}/admin/session/${encodeURIComponent(finished.session_id)}?admin_token=${encodeURIComponent(token)}`
  );
  ok(oneRes.status === 200, '/admin/session/:id → 200');
  const one = await json(oneRes);
  ok(one.session && one.session.session_id === finished.session_id, 'session совпадает');
  ok(Array.isArray(one.questions) && one.questions.length >= 3, 'вопросы партии в снимке');
  ok(one.questions.every((q) => q.question_key && q.question_text), 'в снимке есть ключ и текст');
  ok(Array.isArray(one.answers) && one.answers.length >= 3, 'ответы партии');
  ok(Array.isArray(one.leaderboard) && one.leaderboard[0]?.score === 30, 'лидерборд партии');

  const miss = await fetch(`${base}/admin/session/nope?admin_token=${encodeURIComponent(token)}`);
  ok(miss.status === 404, 'неизвестная сессия → 404');
}

console.log(`✅ история партий: ${checks} проверок${httpIdx !== -1 ? ' (включая HTTP /admin/sessions)' : ''}`);
