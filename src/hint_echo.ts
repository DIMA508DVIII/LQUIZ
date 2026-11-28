// ===================================================================
//  hint_echo.ts — почему подсказку модели не стоит сверять вручную
// ===================================================================
//
// Модель часто не отвечает, а «переписывает» слово из вопроса: маску
// (АЛЬФА, ИКС, ОНО), имя героя (Гамлет, Шопенгауэр, Хильда) или термин,
// который уже есть в тексте. На выборке из 25 подсказок «высокой»
// уверенности так выглядели 9 из 15 промахов. Такие строки дешевле
// отсеять кодом, чем глазами: они всё равно почти никогда не верны.
//
// Функции чистые (никакой БД), чтобы классификатор можно было прогнать
// и из миграции, и из скриптов.

// Маски, которыми в вопросах ЧГК заменяют ключевое слово.
const MASK_WORDS = new Set([
  'альфа', 'альфу', 'альфы', 'альфе', 'альфой',
  'икс', 'икса', 'иксу', 'иксом', 'иксе', 'иксы', 'иксов',
  'она', 'он', 'оно', 'они', 'их', 'его', 'ее', 'им', 'имя',
  'вв', 'пропуск', 'пропуски', 'пропусков',
  'третья', 'третий', 'второй', 'вторая', 'первый', 'первая',
  'икс-икс', 'икс-игрек',
]);

// Окончания для грубого стемминга: ЧГК-ответы и текст почти всегда
// расходятся падежом («телефонные справочники» ↔ «телефонных справочников»).
const ENDINGS = [
  'ыми', 'ими', 'ами', 'ями', 'ого', 'его', 'ому', 'ему',
  'ею', 'ою', 'ах', 'ях', 'ам', 'ям', 'ов', 'ев', 'ей', 'ой', 'ый', 'ий',
  'ая', 'ое', 'ые', 'ие', 'ия', 'ии', 'ию', 'ом', 'ем', 'ых', 'их', 'ую', 'юю',
  'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'ь',
];

export function normalizeForMatch(value: unknown): string {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/ё/g, 'е')
    .replace(/Ё/g, 'Е')
    .replace(/[«»„“”"'`]/g, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stem(word: string): string {
  for (const ending of ENDINGS) {
    if (word.length - ending.length >= 4 && word.endsWith(ending)) {
      return word.slice(0, -ending.length);
    }
  }
  return word;
}

function stems(value: string): Set<string> {
  const out = new Set<string>();
  for (const word of normalizeForMatch(value).split(' ')) {
    if (word.length >= 3) out.add(stem(word));
  }
  return out;
}

export type HintEchoReason = '' | 'mask' | 'short' | 'echo';

/**
 * '' — подсказку есть смысл сверять; 'mask' — модель вернула маску из вопроса;
 * 'short' — огрызок в 1–2 символа; 'echo' — слово (в любой форме) уже есть
 * в тексте вопроса.
 */
export function classifyHintEcho(hint: unknown, questionText: unknown): HintEchoReason {
  const answer = normalizeForMatch(hint);
  if (!answer) return 'short';
  if (answer.length < 3) return 'short';
  if (MASK_WORDS.has(answer)) return 'mask';

  const question = normalizeForMatch(questionText);
  if (!question) return '';

  if (question.includes(answer)) return 'echo';

  const questionStems = stems(question);
  for (const stemWord of stems(answer)) {
    if (stemWord.length >= 4 && questionStems.has(stemWord)) return 'echo';
  }
  return '';
}

export const HINT_ECHO_LABELS: Record<string, string> = {
  mask: 'маска из вопроса',
  short: 'обрывок',
  echo: 'слово из вопроса',
};
