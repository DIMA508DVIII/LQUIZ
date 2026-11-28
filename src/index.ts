// ===================================================================
//  index.ts — точка входа
// ===================================================================

import { config } from './config.js';
import { bootstrap } from './server.js';

console.log('⚙️  Game configuration:');
console.log(config);
console.log(
  config.QUESTIONS_FILE
    ? `📂 Questions file: ${config.QUESTIONS_FILE}`
    : '📚 Questions source: банк question_bank (только вопросы с заполненным ответом)'
);
console.log(`🔑 ADMIN_TOKEN: [ ${config.ADMIN_TOKEN} ]`);

await bootstrap(config);
