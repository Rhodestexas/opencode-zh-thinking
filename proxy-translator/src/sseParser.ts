import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { Config } from './config.js';
import type { ReasoningState } from './eventHandler.js';

const MAX_FRAME_CHARS = 1024 * 1024;

export interface BusEvent {
  id?: string;
  type: string;
  properties: Record<string, unknown>;
}

function isEvent(value: unknown): value is BusEvent {
  return typeof value === 'object' && value !== null && 'type' in value &&
    typeof value.type === 'string' && 'properties' in value &&
    typeof value.properties === 'object' && value.properties !== null;
}

/** 每帧单独识别包裹格式。心跳、未知协议和无需修改的消息原样透传。 */
function parseFrame(raw: string) {
  const lines = raw.split(/\r?\n/);
  const data = lines.filter(line => line.startsWith('data:'));
  if (!data.length) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.map(line => line.replace(/^data: ?/, '')).join('\n'));
  } catch {
    return;
  }
  const wrapper = parsed && typeof parsed === 'object' && 'payload' in parsed && isEvent(parsed.payload)
    ? parsed : undefined;
  const event = wrapper ? wrapper.payload : parsed;
  if (!isEvent(event)) return;

  function serialize(output: BusEvent): string {
    if (output === event) return raw;
    const json = JSON.stringify(wrapper ? { ...wrapper, payload: output } : output);
    // 只替换 data 行，保留 id、event、retry 和注释等字段。
    const first = lines.indexOf(data[0]);
    return lines.filter((line, i) => i === first || !line.startsWith('data:'))
      .map((line, i) => i === first ? `data: ${json}` : line)
      .join(raw.includes('\r\n') ? '\r\n' : '\n');
  }
  return { event, serialize };
}

export function createSSETransform(
  config: Config,
  state: ReasoningState,
  handleBusEvent: (event: BusEvent, config: Config, state: ReasoningState) => Promise<BusEvent[]>,
  getEventCategory: (event: BusEvent) => 'reasoning-complete' | 'other',
  translateEvent: (event: BusEvent, config: Config, state: ReasoningState) => Promise<BusEvent | null>,
): Transform {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let passingThrough = false;

  async function processChunk(chunk: Buffer): Promise<string> {
    buffer += decoder.write(chunk);
    const results: Array<string | Promise<string>> = [];
    const delimiter = /\r?\n\r?\n/g;
    let start = 0;
    for (const match of buffer.matchAll(delimiter)) {
      if (state.controller.signal.aborted) return '';
      const raw = buffer.slice(start, match.index);
      const end = match[0];
      start = match.index + end.length;
      if (passingThrough || raw.length > MAX_FRAME_CHARS) {
        results.push(raw + end);
        passingThrough = false;
        continue;
      }
      const frame = parseFrame(raw);
      if (!frame) {
        results.push(raw + end);
        continue;
      }
      const { event, serialize } = frame;
      try {
        if (getEventCategory(event) === 'reasoning-complete') {
          // 每个完成事件占一个位置，单独回退，输出顺序与请求完成顺序无关。
          results.push(translateEvent(event, config, state)
            .then(output => serialize(output ?? event) + end)
            .catch(() => raw + end));
        } else {
          // 同一消息的增量依赖上一帧写入的缓冲区，必须依次处理。
          const output = await handleBusEvent(event, config, state);
          results.push(...output.map(item => serialize(item) + end));
        }
      } catch {
        results.push(raw + end);
      }
    }
    buffer = buffer.slice(start);
    // 超长或缺少分隔符的帧直接透传，只保留可能跨块的分隔符前缀。
    if (buffer.length > MAX_FRAME_CHARS || passingThrough) {
      passingThrough = true;
      const tail = buffer.match(/(?:\r?\n)?\r?$/)![0];
      results.push(buffer.slice(0, buffer.length - tail.length));
      buffer = tail;
    }
    return (await Promise.all(results)).join('');
  }

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      processChunk(chunk).then(text => callback(null, text), callback);
    },
    flush(callback) {
      callback(null, buffer + decoder.end());
    },
    destroy(error, callback) {
      state.controller.abort();
      state.reasoningBuffers.clear();
      buffer = '';
      callback(error);
    },
  });
}
