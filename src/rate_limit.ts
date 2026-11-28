// ===================================================================
//  rate_limit.ts — ограничитель частоты запросов без внешних зависимостей
// ===================================================================
//
// Зачем свой, а не @fastify/rate-limit: установка пакетов в WSL на /mnt/c
// падает (npm не может переименовать @esbuild/linux-x64), а лимит нужен был
// именно на админку. Сервер один и живёт в одном процессе, поэтому обычного
// счётчика в памяти достаточно — без Redis и без плагина.
//
// Схема: фиксированное окно на ключ (по умолчанию IP). Запросы внутри окна
// считаются; когда окно истекло, счётчик начинается заново. Протухшие ключи
// выметаются не по таймеру, а пачкой при накоплении — таймер держал бы процесс
// живым после fastify.close().

export interface RateLimitRule {
  /** Сколько запросов разрешено за окно */
  max: number;
  /** Длина окна в миллисекундах */
  windowMs: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  /** Сколько секунд ждать до следующей попытки (для заголовка Retry-After) */
  retryAfterSec: number;
  /** Сколько запросов осталось в текущем окне */
  remaining: number;
}

interface Counter {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly hits = new Map<string, Counter>();
  private sweeps = 0;

  constructor(private readonly rule: RateLimitRule) {
    if (rule.max <= 0 || rule.windowMs <= 0) {
      throw new Error('RateLimiter: max и windowMs должны быть больше нуля');
    }
  }

  /** Учитывает попытку по ключу. now — для тестов. */
  take(key: string, now: number = Date.now()): RateLimitVerdict {
    const current = this.hits.get(key);

    if (!current || now >= current.resetAt) {
      this.hits.set(key, { count: 1, resetAt: now + this.rule.windowMs });
      this.maybeSweep(now);
      return { allowed: true, retryAfterSec: 0, remaining: this.rule.max - 1 };
    }

    if (current.count >= this.rule.max) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
        remaining: 0,
      };
    }

    current.count += 1;
    return { allowed: true, retryAfterSec: 0, remaining: this.rule.max - current.count };
  }

  /** Сбрасывает счётчик ключа (например, после успешного входа). */
  reset(key: string): void {
    this.hits.delete(key);
  }

  /** Сколько ключей сейчас в памяти — для диагностики. */
  get size(): number {
    return this.hits.size;
  }

  // Выметаем протухшие ключи раз в 1000 обращений: иначе Map растёт от
  // случайных IP и ничего никогда не освобождает.
  private maybeSweep(now: number): void {
    this.sweeps += 1;
    if (this.sweeps < 1000) return;
    this.sweeps = 0;
    for (const [key, counter] of this.hits) {
      if (now >= counter.resetAt) this.hits.delete(key);
    }
  }
}

/**
 * Ключ лимита: адрес клиента. За прокси-балансировщиком здесь окажется адрес
 * прокси, но lquiz слушает напрямую — этого достаточно.
 */
export function rateLimitKey(ip: string | undefined, group: string): string {
  return `${group}:${ip || 'unknown'}`;
}
