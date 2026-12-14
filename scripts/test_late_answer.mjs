// ===================================================================
//  test_late_answer.mjs — опоздавший ответ не затирает вовремя данный
//  Запуск: npx tsx scripts/test_late_answer.mjs   (шаг в scripts/check.sh)
//
//  Зачем: клик, дошедший после конца раунда (state ENDING), раньше
//  заменял верный ответ (INSERT OR REPLACE) на опоздавший с is_on_time=0,
//  и скоринг лишал команду очка. Проверяем на временной БД правила
//  перезаписи: вовремя → опоздавший не пишется; опоздавший → вовремя
//  пишется; вовремя → вовремя (передумал) пишется.
// ===================================================================

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';

const DB = `/tmp/lquiz_test_late_${process.pid}.db`;
process.env.DB_FILE = DB;

const db = await import('../src/db.js');
const dbAnswers = await import('../src/db_answers.js');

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

const save = (team, answer, onTime) =>
  dbAnswers.saveAnswer({
    game_id: 'T',
    question_id: 1,
    team_id: team,
    team_answer: answer,
    is_on_time: onTime,
  });

let failed = 0;
const check = (name, cond) => {
  if (cond) {
    console.log(`  ✅ ${name}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${name}`);
  }
};

try {
  db.getInstance();

  // 1. Вовремя верный → опоздавший неверный: остаётся верный on-time.
  save('A', 'Славянский', true);
  save('A', 'опоздавший неправильный', false);
  let a = dbAnswers.getAnswer('T', 1, 'A');
  check(
    'вовремя данный ответ не затирается опоздавшим',
    a?.team_answer === 'Славянский' && a?.is_on_time === 1 && a?.is_correct === 0
  );

  // 2. Опоздавший первым → вовремя: перезаписывается (опоздавший не связывает).
  save('B', 'опоздавший', false);
  save('B', 'вовремя', true);
  let b = dbAnswers.getAnswer('T', 1, 'B');
  check('опоздавший ответ заменяется вовремя данным', b?.team_answer === 'вовремя' && b?.is_on_time === 1);

  // 3. Вовремя → вовремя (передумал внутри раунда): перезаписывается.
  save('C', 'первый вариант', true);
  save('C', 'второй вариант', true);
  let c = dbAnswers.getAnswer('T', 1, 'C');
  check('передумал внутри раунда — пишется последний вовремя данный', c?.team_answer === 'второй вариант' && c?.is_on_time === 1);

  // 4. Опоздавший → опоздавший: пишется последний (очков всё равно нет).
  save('D', 'опоздал раз', false);
  save('D', 'опоздал два', false);
  let d = dbAnswers.getAnswer('T', 1, 'D');
  check('повторный опоздавший пишется последним', d?.team_answer === 'опоздал два' && d?.is_on_time === 0);

  // 5. Баллы: верный вовремя + опоздавший неверный = 1 правильный ответ.
  dbAnswers.updateAnswerCorrectness('T', 1, 'A', true);
  save('A', 'опоздавший неправильный', false);
  const lb = dbAnswers.recomputeLeaderboard('T', 10);
  check('очко сохранено после опоздавшего ответа', lb.find((r) => r.team_id === 'A')?.score === 10);
} finally {
  cleanup();
}

if (failed > 0) {
  console.error(`\n❌ опоздавший ответ: провалено ${failed}`);
  process.exit(1);
}
console.log('\n✅ опоздавший ответ не затирает вовремя данный: 5 проверок');
