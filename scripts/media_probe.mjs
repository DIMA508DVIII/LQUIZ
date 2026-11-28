// Проверка медиа-цепочки: событие NEW_QUESTION → mediaUrl → GET /media → 200 и картинка.
// Транспорт — длинный опрос (имя файла и поля вывода оставлены прежними).
import { PollClient } from './lib/poll_client.mjs';

const port = process.argv[2] || '3101';
const gameId = process.argv[3] || 'MEDIATEST';
const token = process.argv[4] || 'MEDIATEST';

const BASE = `http://127.0.0.1:${port}`;
const seen = [];
let lateState = null;
let late = null;

const teamA = new PollClient({
  baseUrl: BASE,
  gameId,
  team: 'TeamA',
  pollTimeoutMs: 3000,
  onEvent: async (msg) => {
    if (msg.type !== 'NEW_QUESTION') return;

    seen.push(msg);
    // Поздний зритель: подключается посреди раунда и должен получить статус
    // с текущим вопросом и mediaUrl (синтезируется из первого /poll).
    if (!late) {
      late = new PollClient({
        baseUrl: BASE,
        gameId,
        team: 'LateTeam',
        pollTimeoutMs: 3000,
        onEvent: (m) => {
          if (m.type === 'GAME_STATE') lateState = m;
        },
      });
      late.start();
    }
    maybeFinish();
  },
});

teamA.start();
await teamA.send({ type: 'READY' });
setTimeout(() => {
  teamA.send({ type: 'START_GAME', token }).catch(() => {});
}, 500);

let done = false;
const deadline = setTimeout(() => finish('timeout'), 40000);

function maybeFinish() {
  if (seen.length >= 3 && lateState) finish('ok');
}

async function finish(reason) {
  if (done) return;
  done = true;
  clearTimeout(deadline);
  const out = { reason, questions: [], lateState: null };
  for (const q of seen) {
    let status = null, type = null, bytes = 0;
    if (q.mediaUrl) {
      const res = await fetch(`${BASE}${q.mediaUrl}`);
      status = res.status;
      type = res.headers.get('content-type');
      bytes = Buffer.from(await res.arrayBuffer()).length;
    }
    out.questions.push({
      questionId: q.questionId,
      text: String(q.questionText || '').slice(0, 40),
      mediaUrl: q.mediaUrl,
      mediaDesc: String(q.mediaDesc || '').slice(0, 30),
      httpStatus: status,
      contentType: type,
      bytes,
    });
  }
  out.lateState = lateState && {
    state: lateState.state,
    questionId: lateState.questionId,
    mediaUrl: lateState.mediaUrl,
    text: String(lateState.questionText || '').slice(0, 30),
    mediaDesc: String(lateState.mediaDesc || '').slice(0, 30),
  };
  console.log(JSON.stringify(out, null, 2));
  process.exit(reason === 'ok' ? 0 : 1);
}
