import { it } from 'node:test';
import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
import { once } from 'node:events';
import { createSSETransform } from '../src/sseParser.js';
import { createReasoningState, handleBusEvent, getEventCategory, translateEvent } from '../src/eventHandler.js';
import { loadConfig, type Config } from '../src/config.js';
import { initCache, translateWithFallback } from '../src/translator.js';

function makeStream(mode: Config['translationMode'] = 'fast') {
  const config = { ...loadConfig(), translationMode: mode };
  initCache(config);
  return createSSETransform(config, createReasoningState(), handleBusEvent, getEventCategory, translateEvent);
}

const frame = (type: string, properties: object) => `data: ${JSON.stringify({ type, properties })}\n\n`;
const start = frame('message.part.updated', { part: { id: 'p', type: 'reasoning' } });
const delta = (value: string) => frame('message.part.delta', { partID: 'p', field: 'text', delta: value });
const finish = (value: string) => frame('message.part.updated', {
  part: { id: 'p', type: 'reasoning', text: value, time: { end: 1 } },
});

for (const scenario of [
  { mode: 'fast', source: 'one\n\ntwo', expected: '译one\n\n译two', calls: ['one', 'two'] },
  { mode: 'fast', source: 'one\n\ntwo\n\ntail', expected: '译one\n\n译two\n\n译tail', calls: ['one', 'two', 'tail'] },
  { mode: 'fast', source: 'edited', expected: '译edited', calls: ['one', 'two', 'edited'] },
  { mode: 'full', source: 'one\n\ntwo', expected: '译one\n\ntwo', calls: ['one\n\ntwo'] },
] as const) {
  it(`${scenario.mode} 模式：${scenario.calls.join('、').replaceAll('\n', ' ')}`, async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_: string, options: RequestInit) => {
      const input = JSON.parse(String(options.body)).messages[1].content;
      calls.push(input);
      return Response.json({ message: { content: '译' + input } });
    });
    const sse = makeStream(scenario.mode);
    const out = text(sse);
    sse.write(start + delta('one\n\n'));
    sse.end(delta('two\n\n') + finish(scenario.source));
    const prefix = scenario.mode === 'fast' ? '译' : '';
    assert.equal(await out, start + delta(prefix + 'one\n\n') + delta(prefix + 'two\n\n') + finish(scenario.expected));
    assert.deepEqual(calls, scenario.calls);
  });
}

it('翻译未返回时先发送心跳和普通消息，游标与会话结束事件等待译文', { timeout: 3000 }, async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async () => {
    await gate;
    return Response.json({ message: { content: '完成' } });
  });
  const sse = makeStream();
  let received = '';
  sse.on('data', chunk => { received += chunk; });
  const heartbeat = frame('server.heartbeat', {});
  const normal = frame('message.part.delta', { partID: 'ordinary', field: 'text', delta: 'ok' });
  const terminal = 'id: 20\n' + frame('session.idle', {});
  sse.write(finish('pending'));
  sse.write(heartbeat + normal + terminal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received, heartbeat + normal);
  release();
  const end = once(sse, 'end');
  sse.end();
  await end;
  assert.equal(received, heartbeat + normal + finish('完成') + terminal);
});

it('并发上限跨连接共享，等待中取消不发起请求，同文本只调用一次', async t => {
  const config = { ...loadConfig(), translateConcurrency: 2 };
  initCache(config);
  let active = 0, peak = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return Response.json({ message: { content: '已翻译' } });
  });
  const client = new AbortController();
  const requests = ['a', 'b', 'c', 'd', 'a'].map(x => translateWithFallback(x, config));
  const cancelled = translateWithFallback('cancel', config, client.signal);
  client.abort();
  assert.equal(await cancelled, 'cancel');
  assert.deepEqual(await Promise.all(requests), Array(5).fill('已翻译'));
  assert.equal(peak, 2);
  assert.equal(fetch.mock.callCount(), 4);
});
