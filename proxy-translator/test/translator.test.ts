import { describe, it } from 'node:test';
import assert from 'node:assert';
import { initCache, translateWithFallback } from '../src/translator.js';
import { loadConfig } from '../src/config.js';

describe('翻译降级', () => {
  it('超时应回退原文', { timeout: 5000 }, async t => {
    let aborted = false;
    t.mock.method(globalThis, 'fetch', (_url: string, opts: RequestInit) => new Promise((_, reject) => {
      opts.signal!.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('模拟超时'));
      });
    }));
    const config = loadConfig();
    config.translateTimeoutMs = 1; // 1ms 必然超时
    initCache(config);

    const text = 'This should timeout and fallback to original';
    const result = await translateWithFallback(text, config);
    assert.ok(aborted);
    assert.strictEqual(result, text, '超时应回退原文');
  });

  it('连接失败应回退原文', { timeout: 5000 }, async t => {
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('模拟连接失败'); });
    const config = loadConfig();
    initCache(config);

    const text = 'This should fail and fallback';
    const result = await translateWithFallback(text, config);
    assert.strictEqual(result, text, '连接失败时应回退原文');
  });
});
