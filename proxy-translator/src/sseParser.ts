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
  const jobs = new Map<string, Promise<string>>();
  let ordered = Promise.resolve();
  let count = 0;
  let queuedChars = 0;

  function emit(value: string) {
    if (value && !stream.destroyed) stream.push(value);
  }

  async function dispatch(raw: string, end: string) {
    const frame = parseFrame(raw);
    const event = frame?.event;
    const part = event?.properties.part as { id?: string; type?: string } | undefined;
    const id = part?.id ?? event?.properties.partID;
    const complete = event && getEventCategory(event) === 'reasoning-complete';
    const tracked = typeof id === 'string' && (jobs.has(id) || state.reasoningBuffers.has(id));
    // 带 SSE 游标的事件、会话结束和删除通知不能越过之前的译文。
    const barrier = /^id:/m.test(raw) || /^(session\.|message\.(removed|part\.removed))/.test(event?.type ?? '');
    if (barrier) await ordered;
    if (!frame || !event || (!tracked && !complete && part?.type !== 'reasoning')) {
      emit(raw + end);
      return;
    }
    const key = typeof id === 'string' ? id : '';
    const previous = jobs.get(key);
    const run = async () => {
      if (state.controller.signal.aborted) return '';
      if (complete) {
        const result = await translateEvent(event, config, state);
        return frame.serialize(result ?? event) + end;
      }
      const output = await handleBusEvent(event, config, state);
      return output.map(item => frame.serialize(item) + end).join('');
    };
    // 相同 part 串行更新，独立 part 可并行翻译，译文按输入顺序写回。
    const task = (previous ? previous.then(run) : run()).catch(() => raw + end);
    jobs.set(key, task);
    count++;
    queuedChars += raw.length;
    ordered = ordered.then(async () => {
      emit(await task);
      if (jobs.get(key) === task) jobs.delete(key);
      count--;
      queuedChars -= raw.length;
    });
    // 有界积压；下游变慢时让 Transform 的写入回调施加背压。
    if (barrier || count >= 128 || queuedChars >= 4 * MAX_FRAME_CHARS) await ordered;
  }

  async function processChunk(chunk: Buffer) {
    buffer += decoder.write(chunk);
    const delimiter = /\r?\n\r?\n/g;
    let start = 0;
    for (const match of buffer.matchAll(delimiter)) {
      if (state.controller.signal.aborted) return;
      const raw = buffer.slice(start, match.index);
      const end = match[0];
      start = match.index + end.length;
      if (passingThrough || raw.length > MAX_FRAME_CHARS) {
        await ordered;
        emit(raw + end);
        passingThrough = false;
        continue;
      }
      await dispatch(raw, end);
    }
    buffer = buffer.slice(start);
    // 超长或缺少分隔符的帧直接透传，只保留可能跨块的分隔符前缀。
    if (buffer.length > MAX_FRAME_CHARS || passingThrough) {
      passingThrough = true;
      const tail = buffer.match(/(?:\r?\n)?\r?$/)![0];
      await ordered;
      emit(buffer.slice(0, buffer.length - tail.length));
      buffer = tail;
    }
  }

  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      processChunk(chunk).then(() => callback(), callback);
    },
    flush(callback) {
      ordered.then(() => callback(null, buffer + decoder.end()), callback);
    },
    destroy(error, callback) {
      state.controller.abort();
      state.reasoningBuffers.clear();
      jobs.clear();
      buffer = '';
      callback(error);
    },
  });
  return stream;
}
