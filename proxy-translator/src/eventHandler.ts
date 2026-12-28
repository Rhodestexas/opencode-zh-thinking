import type { BusEvent } from './sseParser.js';
import type { Config } from './config.js';
import { translateWithFallback } from './translator.js';

// 防止缺少结束事件或段落分隔符的长连接无限积累状态。
const MAX_ACTIVE_PARTS = 256;
const MAX_BUFFER_CHARS = 64 * 1024;

export interface ReasoningState {
  reasoningBuffers: Map<string, string>;
  controller: AbortController;
}

export function createReasoningState(): ReasoningState {
  return { reasoningBuffers: new Map(), controller: new AbortController() };
}

interface Part {
  id?: string;
  type?: string;
  text?: string;
  time?: { end?: number };
}

export function isReasoningComplete(event: BusEvent): boolean {
  const part = event.properties?.part as Part | undefined;
  return event.type === 'message.part.updated' && part?.type === 'reasoning' &&
    part.time?.end != null && typeof part.text === 'string' && part.text.length > 0;
}

export function getEventCategory(event: BusEvent): 'reasoning-complete' | 'other' {
  return isReasoningComplete(event) ? 'reasoning-complete' : 'other';
}

export async function translateEvent(
  event: BusEvent, config: Config, state: ReasoningState,
): Promise<BusEvent | null> {
  const part = event.properties.part as Part;
  if (!part?.id) return null;
  state.reasoningBuffers.delete(part.id);
  if (!part.text) return null;
  const text = await translateWithFallback(part.text, config, state.controller.signal);
  if (text === part.text) return event;
  return { ...event, properties: { ...event.properties, part: { ...part, text } } };
}

export async function handleBusEvent(
  event: BusEvent, config: Config, state: ReasoningState,
): Promise<BusEvent[]> {
  const { reasoningBuffers: buffers, controller } = state;
  const { partID, delta, field } = event.properties;
  if (event.type === 'message.part.updated') {
    const part = event.properties.part as Part | undefined;
    if (part?.id) {
      if (part.type !== 'reasoning' || part.time?.end != null) {
        buffers.delete(part.id);
      } else if (!buffers.has(part.id) && buffers.size < MAX_ACTIVE_PARTS) {
        buffers.set(part.id, '');
      }
    }
  }
  if (event.type === 'message.part.removed' && typeof partID === 'string') buffers.delete(partID);
  if (event.type !== 'message.part.delta' || typeof partID !== 'string' ||
      field !== 'text' || typeof delta !== 'string' || !buffers.has(partID)) return [event];

  const accumulated = buffers.get(partID)! + delta;
  const withDelta = (text: string) => ({ ...event, properties: { ...event.properties, delta: text } });
  if (accumulated.length > MAX_BUFFER_CHARS) {
    buffers.delete(partID);
    return [withDelta(accumulated)];
  }

  // 保留原段落分隔符；先更新缓冲，避免断开后异步任务重新创建状态。
  const paragraphs = accumulated.split(/(\r?\n\r?\n)/);
  buffers.set(partID, paragraphs.pop()!);
  const output: BusEvent[] = [];
  for (let i = 0; i < paragraphs.length; i += 2) {
    if (controller.signal.aborted) break;
    const text = paragraphs[i];
    const translated = text.trim() ? await translateWithFallback(text, config, controller.signal) : text;
    output.push(withDelta(translated + paragraphs[i + 1]));
  }
  return output;
}
