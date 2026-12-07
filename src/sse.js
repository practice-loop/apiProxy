// Incremental SSE framing with a strict per-frame byte ceiling.
export const MAX_SSE_FRAME_BYTES = 1024 * 1024;
const FRAME_SEPARATOR = /\r\n(?:\r\n|\n|\r(?!\n))|(?:\r(?!\n)|\n)(?:\r\n|\r(?!\n)|\n)/;

export async function* readSseFrameBatches(body, maxBytes = MAX_SSE_FRAME_BYTES) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive integer');
  const decoder = new TextDecoder();
  let pending = '';
  let firstFrame = true;
  const emit = (frame) => {
    let output = frame;
    if (firstFrame) output = output.replace(/^\uFEFF/, '');
    firstFrame = false;
    return output;
  };
  const checkSize = (frame) => {
    if (frame.length > maxBytes || (frame.length > Math.floor(maxBytes / 3) && Buffer.byteLength(frame) > maxBytes)) {
      throw new Error(`Upstream SSE frame exceeded ${maxBytes} bytes`);
    }
  };
  for await (const value of body ?? []) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    pending += decoder.decode(chunk, { stream: true });
    const trailingCr = pending.endsWith('\r');
    const scan = trailingCr ? pending.slice(0, -1) : pending;
    const frames = scan.split(FRAME_SEPARATOR);
    pending = frames.pop() + (trailingCr ? '\r' : '');
    if (frames.length) {
      for (const frame of frames) checkSize(frame);
      yield frames.map(emit);
    }
    checkSize(pending);
  }
  pending += decoder.decode();
  const frames = pending.split(FRAME_SEPARATOR);
  pending = frames.pop();
  if (frames.length) {
    for (const frame of frames) checkSize(frame);
    yield frames.map(emit);
  }
  checkSize(pending);
  if (pending.length) yield [emit(pending)];
}

export async function* readSseFrames(body, maxBytes = MAX_SSE_FRAME_BYTES) {
  for await (const batch of readSseFrameBatches(body, maxBytes)) {
    for (const frame of batch) yield frame;
  }
}

export function decodeSseFrame(frame) {
  const fields = [];
  const lines = frame.split(/\r\n|\n|\r/);
  let event;
  for (const line of lines) {
    if (line === 'data' || line.startsWith('data:')) fields.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
  }
  const data = fields.join('\n');
  let payload;
  if (data && data !== '[DONE]') {
    try { payload = JSON.parse(data); } catch { /* Checked by the protocol reader. */ }
  }
  return { lines, event, data, payload, type: payload?.type ?? event };
}

export function sseTerminal(protocol, { type, payload, data }) {
  if (type === 'error' || type === 'response.failed' || payload?.error) {
    throw new Error(payload?.error?.message ?? payload?.response?.error?.message ?? 'Upstream stream failed');
  }
  if (protocol === 'openai') return data === '[DONE]';
  if (protocol === 'anthropic') return type === 'message_stop';
  if (protocol === 'responses') return type === 'response.completed' || type === 'response.incomplete';
  return false;
}

export async function* readProtocolSseBatches(body, protocol) {
  let terminal = false;
  for await (const frames of readSseFrameBatches(body)) {
    const decodedFrames = [];
    for (const frame of frames) {
      const decoded = decodeSseFrame(frame);
      if (decoded.data && decoded.data !== '[DONE]' && (!decoded.payload || typeof decoded.payload !== 'object' || Array.isArray(decoded.payload))) {
        throw new Error('Upstream SSE frame contains invalid JSON');
      }
      if (sseTerminal(protocol, decoded)) terminal = true;
      decodedFrames.push(decoded);
      if (terminal) break;
    }
    if (decodedFrames.length) yield decodedFrames;
    if (terminal) return;
  }
  if (!terminal) throw new Error(`Upstream ${protocol} stream ended without a terminal event`);
}

export async function* readProtocolSse(body, protocol) {
  for await (const batch of readProtocolSseBatches(body, protocol)) {
    for (const frame of batch) yield frame;
  }
}
