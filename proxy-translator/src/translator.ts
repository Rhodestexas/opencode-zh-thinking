import type { Config } from './config.js';
import { createTranslationCache, type TranslationCache } from './cache.js';

let cache: TranslationCache | null = null;

// 所有连接共享同一配置实例。先查缓存、合并相同请求，再占用并发名额。
class TranslationQueue {
  private active = 0;
  private waiting = new Set<() => void>();

  async run(config: Config, signal: AbortSignal, request: () => Promise<string>): Promise<string> {
    signal.throwIfAborted();
    if (this.active >= config.translateConcurrency) {
      if (this.waiting.size >= 128) throw new Error('翻译队列已满');
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          this.waiting.delete(start);
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(start);
          reject(signal.reason);
        };
        this.waiting.add(start);
        signal.addEventListener('abort', cancel, { once: true });
      });
    } else {
      this.active++;
    }
    try {
      signal.throwIfAborted();
      return await request();
    } finally {
      // 直接移交名额，避免新任务抢占已唤醒任务的名额。
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.active--;
    }
  }
}

const queues = new WeakMap<Config, TranslationQueue>();

export function initCache(config: Pick<Config, 'maxCacheSize' | 'cacheTtlMs'>): void {
  cache = createTranslationCache(config.maxCacheSize, config.cacheTtlMs);
}

/** 直接调用 Ollama 翻译，无缓存 */
export async function translateText(text: string, config: Config, signal?: AbortSignal): Promise<string> {
  let queue = queues.get(config);
  if (!queue) {
    queue = new TranslationQueue();
    queues.set(config, queue);
  }
  // 超时预算同时覆盖排队和网络请求。
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), config.translateTimeoutMs);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    return await queue.run(config, combined, () => requestTranslation(text, config, combined));
  } finally {
    clearTimeout(timeoutId);
  }
}

async function requestTranslation(text: string, config: Config, signal: AbortSignal): Promise<string> {
    const res = await fetch(`http://${config.ollamaHost}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        messages: [
          {
            role: 'system',
            content:
              'You are a professional translator. Translate the following English text into Simplified Chinese. Return only the translation without any explanation.',
          },
          { role: 'user', content: text },
        ],
        stream: false,
        options: {
          temperature: 0.1,
          num_predict: Math.max(1024, Math.ceil(text.length * 2)),
        },
      }),
      signal,
    });

    if (!res.ok) throw new Error(`Ollama 返回 ${res.status}: ${await res.text()}`);

    const data = (await res.json()) as { message?: { content?: string } };
    const translated = data.message?.content?.trim();
    if (!translated) throw new Error('Ollama 返回空内容');
    return translated;
}

/** 带缓存+回退的翻译接口 */
export async function translateWithFallback(text: string, config: Config, signal?: AbortSignal): Promise<string> {
  try {
    if (!cache) initCache(config);
    const key = JSON.stringify([config.ollamaHost, config.model, text]);
    return await cache!.getOrSet(key, shared => translateText(text, config, shared), signal);
  } catch (err) {
    if (!signal?.aborted) console.warn('[Translator] 翻译失败，回退原文:', (err as Error).message);
    return text;
  }
}

/** 检测 Ollama 是否可用 */
export async function checkOllama(
  config: Config,
): Promise<{ ok: boolean; missingModel?: boolean }> {
  try {
    const res = await fetch(`http://${config.ollamaHost}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as { models?: Array<{ name: string }> };
    const hasModel =
      data.models?.some(
        m => m.name === config.model || m.name.startsWith(config.model + ':'),
      ) ?? false;
    return { ok: true, missingModel: !hasModel };
  } catch {
    return { ok: false };
  }
}
