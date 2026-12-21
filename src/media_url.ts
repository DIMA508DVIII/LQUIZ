// ===================================================================
//  media_url.ts — картинка вопроса: путь → URL и разбор тега <img>
// ===================================================================
//
// Картинка приходит из двух мест:
//   * media_path банка — OCR-корпус, путь вида 'qsns_pics/<файл>' → /media;
//   * тег внутри текста вопроса — '<img src="/images/<файл>">' (старые
//     пакеты) → /images.
// Обе папки раздаются статикой (src/server.ts), а имена файлов содержат
// пробелы, скобки и кириллицу, поэтому сегмент прогоняем через
// encodeURIComponent.

const IMAGES_DIR_RE = /(^|[\\/])images[\\/]/i;

export function mediaUrlFor(mediaPath: string | null | undefined): string {
  const raw = String(mediaPath ?? '').trim();
  if (!raw) return '';
  // путь с хвостовым слэшем — это папка, файла в нём нет
  if (/[\\/]$/.test(raw)) return '';
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? '';
  if (!base) return '';
  // префикс папки решает, каким роутом отдавать
  const prefix = IMAGES_DIR_RE.test(raw) ? '/images' : '/media';
  return `${prefix}/${encodeSegment(base)}`;
}

// @fastify/static декодирует путь через decodeURI, а он НЕ раскодирует
// зарезервированные символы. Поэтому имена с '@' или ',' в percent-кодировке
// отдают 404: `photo_32%40…jpg` → 404, `photo_32@…jpg` → 200. Возвращаем
// такие символы в исходный вид (в пути они допустимы), остальное оставляем
// закодированным — '#' и '?' сырыми в пути отправить нельзя.
const RESERVED_LEFT_ENCODED = /%(3A|3B|40|26|3D|2B|24|2C)/gi;

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(RESERVED_LEFT_ENCODED, (m) => decodeURIComponent(m));
}

const IMG_SRC_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

// Некоторые старые пакеты держат раздатку прямо в тексте:
//   «…Что Павел скрыл на картинке?<br><img src="/images/photo_17@….jpg" alt="Вопрос 3">»
// Показывать такой тег нельзя: клиент рендерит текст через textContent (защита
// от XSS), и игрок видит кусок HTML вместо картинки. Вынимаем тег в media_path,
// разметку из текста убираем.
export function extractInlineMedia(rawText: unknown): { text: string; media: string | null } {
  const source = String(rawText ?? '');
  let media: string | null = null;

  for (const tag of source.match(/<img\b[^>]*>/gi) ?? []) {
    const match = IMG_SRC_RE.exec(tag);
    const src = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
    if (!src) continue;
    // '/media/x.jpg' → 'qsns_pics/x.jpg' — так же, как путь пишет OCR-импорт
    let path = src.replace(/^\/+/, '');
    if (path.startsWith('media/')) path = `qsns_pics/${path.slice('media/'.length)}`;
    if (!path) continue;
    if (!media) media = path;
  }

  const text = source
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return { text, media };
}
