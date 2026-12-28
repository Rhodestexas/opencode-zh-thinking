import http from 'node:http';
import { once } from 'node:events';
import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { text } from 'node:stream/consumers';
import { createProxy } from '../src/proxy.js';
import { loadConfig } from '../src/config.js';

async function listen(t: TestContext, server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function connect(t: TestContext, handler: http.RequestListener, translate: http.RequestListener) {
  const serverPort = await listen(t, http.createServer(handler));
  const ollamaPort = await listen(t, http.createServer(translate));
  const port = await listen(t, createProxy({ ...loadConfig(), serverHost: '127.0.0.1', serverPort,
    ollamaHost: `127.0.0.1:${ollamaPort}`, translateTimeoutMs: 30000 }));
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/event`, resolve).on('error', reject);
  });
}

function frame(value: string) {
  const part = { id: 'r', type: 'reasoning', text: value, time: { end: 1 } };
  return `data: ${JSON.stringify({ type: 'message.part.updated', properties: { part } })}\n\n`;
}

it('通过本地 HTTP 代理翻译完整事件，移除失效的原始长度', { timeout: 5000 }, async t => {
  const response = await connect(t, (_req, res) => {
    const data = frame('translate me');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  }, (_req, res) => res.end(JSON.stringify({ message: { content: '翻译测试成功' } })));
  assert.equal(response.headers['content-length'], undefined);
  assert.equal(await text(response), frame('翻译测试成功'));
});

it('客户端断开时同时关闭上游 SSE 连接与尚未完成的翻译请求', { timeout: 5000 }, async t => {
  let started!: () => void;
  const translating = new Promise<void>(resolve => { started = resolve; });
  let upstreamClosed!: Promise<unknown>;
  let translationClosed!: Promise<unknown>;
  const response = await connect(t, (_req, res) => {
    upstreamClosed = once(res, 'close');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(frame('cancel me'));
  }, (_req, res) => {
    translationClosed = once(res, 'close');
    started();
  });
  await translating;
  response.destroy();
  await Promise.all([upstreamClosed, translationClosed]);
});
