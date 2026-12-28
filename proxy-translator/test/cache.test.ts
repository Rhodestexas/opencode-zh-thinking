import { it } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslationCache } from '../src/cache.js';

it('并发请求合并，成功结果可复用，断开单个客户端不影响其他客户端', async t => {
  const cache = createTranslationCache(10, 60000);
  const first = new AbortController();
  const second = new AbortController();
  const translate = t.mock.fn(async (signal: AbortSignal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    return '译文';
  });
  const a = cache.getOrSet('hello', translate, first.signal);
  const b = cache.getOrSet('hello', translate, second.signal);
  first.abort();
  await a;
  assert.equal(await b, '译文');
  assert.equal(await cache.getOrSet('hello', translate), '译文');
  assert.equal(translate.mock.callCount(), 1);
});

it('所有等待者离开后取消请求，同一文本可以重试', async () => {
  const cache = createTranslationCache(10, 60000);
  const user = new AbortController();
  const pending = cache.getOrSet('hello', signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('取消')));
  }), user.signal);
  user.abort();
  assert.equal(await cache.getOrSet('hello', async () => '成功'), '成功');
  await assert.rejects(pending, /取消/);
  assert.equal(cache.size(), 1);
});

it('失败结果不进缓存', async () => {
  const cache = createTranslationCache(10, 60000);
  await assert.rejects(cache.getOrSet('hello', async () => { throw new Error('失败'); }));
  assert.equal(cache.size(), 0);
  assert.equal(await cache.getOrSet('hello', async () => '成功'), '成功');
});
