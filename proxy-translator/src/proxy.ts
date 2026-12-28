import http from 'node:http';
import { pipeline } from 'node:stream';
import type { Config } from './config.js';
import { createSSETransform } from './sseParser.js';
import { createReasoningState, handleBusEvent, getEventCategory, translateEvent } from './eventHandler.js';

export function createProxy(config: Config): http.Server {
  return http.createServer((req, res) => {
    const proxyReq = http.request({
      hostname: config.serverHost,
      port: config.serverPort,
      path: req.url ?? '/',
      method: req.method,
      headers: {
        ...req.headers,
        host: `${config.serverHost}:${config.serverPort}`,
        'accept-encoding': 'identity',
      },
    }, proxyRes => {
      if (res.destroyed) {
        proxyRes.destroy();
        return;
      }
      const headers = { ...proxyRes.headers };
      const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
      const transform = type === 'text/event-stream' &&
        (!headers['content-encoding'] || headers['content-encoding'] === 'identity');
      if (transform) delete headers['content-length'];
      res.writeHead(proxyRes.statusCode ?? 200, headers);
      const finished = (err: NodeJS.ErrnoException | null) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          console.warn('[代理] 响应流中断:', err.code);
        }
      };
      if (transform) {
        res.flushHeaders();
        const sse = createSSETransform(config, createReasoningState(), handleBusEvent, getEventCategory, translateEvent);
        pipeline(proxyRes, sse, res, finished);
      } else {
        pipeline(proxyRes, res, finished);
      }
    });

    // 下游可能在上游返回响应头之前就断开，此时还没有启动 pipeline。
    res.on('close', () => {
      if (!res.writableFinished) proxyReq.destroy();
    });
    req.on('error', () => proxyReq.destroy());
    proxyReq.on('error', () => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { 'Content-Type': 'text/plain' }).end();
    });
    req.pipe(proxyReq);
  });
}
