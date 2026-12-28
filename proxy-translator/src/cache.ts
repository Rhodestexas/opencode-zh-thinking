import { createHash } from 'node:crypto';
import { LRUCache } from 'lru-cache';

type TranslateFn = (signal: AbortSignal) => Promise<string>;

interface Pending {
  controller: AbortController;
  result: Promise<string>;
  users: number;
}

/** 翻译缓存：LRU + TTL + single-flight */
export function createTranslationCache(max: number, ttlMs: number) {
  const cache = new LRUCache<string, string>({ max, ttl: ttlMs });
  const inFlight = new Map<string, Pending>();

  return {
    key(text: string): string {
      return createHash('sha256').update(text).digest('hex');
    },

    async getOrSet(text: string, translate: TranslateFn, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted();
      const k = this.key(text);
      const cached = cache.get(k);
      if (cached) return cached;

      let pending = inFlight.get(k);
      if (!pending) {
        const controller = new AbortController();
        const result = translate(controller.signal).then(value => {
          if (!controller.signal.aborted) cache.set(k, value);
          return value;
        }).finally(() => {
          if (inFlight.get(k)?.controller === controller) inFlight.delete(k);
        });
        pending = { controller, result, users: 0 };
        inFlight.set(k, pending);
      }
      const task = pending;
      task.users++;
      // 多条 SSE 连接可能复用同一个请求，只有最后一位等待者离开才取消。
      const release = () => {
        if (--task.users === 0 && inFlight.get(k) === task) {
          inFlight.delete(k);
          task.controller.abort();
        }
      };
      signal?.addEventListener('abort', release, { once: true });
      try {
        return await task.result;
      } finally {
        signal?.removeEventListener('abort', release);
        if (!signal?.aborted) release();
      }
    },

    size(): number {
      return cache.size;
    },
  };
}

export type TranslationCache = ReturnType<typeof createTranslationCache>;
