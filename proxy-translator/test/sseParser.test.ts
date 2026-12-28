import { it } from 'node:test';
import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
import { createSSETransform, type BusEvent } from '../src/sseParser.js';
import { createReasoningState, handleBusEvent, getEventCategory } from '../src/eventHandler.js';
import { loadConfig } from '../src/config.js';

const complete = (id: string) => ({
  type: 'message.part.updated',
  properties: { part: { id, type: 'reasoning', text: id, time: { end: 1 } } },
});
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const translated = (id: string) => {
  const event = complete(id);
  event.properties.part.text = `译文${id}`;
  return event;
};

async function run(chunks: (string | Buffer)[], translate = async (event: BusEvent) => event) {
  const sse = createSSETransform(loadConfig(), createReasoningState(), handleBusEvent, getEventCategory, translate);
  const output = text(sse);
  for (const chunk of chunks) sse.write(chunk);
  sse.end();
  return output;
}

it('同一批完成事件逆序返回且一条失败时，逐条回退并保序', async () => {
  const heartbeat = ': ping\n\n';
  const input = frame(complete('A')) + heartbeat + frame(complete('B')) + frame(complete('C'));
  const output = await run([input], async event => {
    const { id } = event.properties.part as { id: string };
    if (id === 'A') await new Promise(resolve => setImmediate(resolve));
    if (id === 'B') throw new Error('模拟翻译错误');
    return translated(id);
  });
  assert.equal(output, heartbeat + frame(translated('A')) + frame(complete('B')) + frame(translated('C')));
});

it('逐字节分包保留中文、表情、混合换行、非对象和未结束的尾帧', async () => {
  const input = ': 中文🙂\r\n\r\ndata: 42\n\ndata: [DONE]\n\n' + frame({ type: 'test', properties: { text: '你好' } }) + 'data: 尾帧';
  assert.equal(await run(Array.from(Buffer.from(input), b => Buffer.from([b]))), input);
});

it('超长未结束帧透传后，跨块分隔符后的事件仍能翻译', async () => {
  const large = 'data: ' + 'a'.repeat(1024 * 1024) + '\r\n\r';
  const result = await run([large, '\n' + frame(complete('A'))], async () => translated('A'));
  assert.equal(result, large + '\n' + frame(translated('A')));
});

it('心跳后混合包裹和普通事件，保留多行数据中的外层字段及 SSE 元数据', async () => {
  const prefix = ': ping\n\nid: 5\r\nevent: update\r\nretry: 2500\r\n';
  const input = prefix + 'data: {"directory":"/project",\r\ndata: "payload":' + JSON.stringify(complete('A')) + '}\r\n\r\n' + frame(complete('A'));
  const result = await run([input], async () => translated('A'));
  assert.equal(result, prefix + 'data: ' + JSON.stringify({ directory: '/project', payload: translated('A') }) + '\r\n\r\n' + frame(translated('A')));
});
