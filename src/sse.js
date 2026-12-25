// Incremental SSE framing with a strict per-frame byte ceiling.
export const MAX_SSE_FRAME_BYTES = 1024 * 1024;

export async function* readSseFrameBatches(body, maxBytes = MAX_SSE_FRAME_BYTES) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive integer');
  const decoder = new TextDecoder();
  const newline = /[\r\n]/g;
  let pending = '';
  let bytes = 0;
  let breakText = '';
  let afterCr = false;
  const append = (text) => {
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new Error(`Upstream SSE frame exceeded ${maxBytes} bytes`);
    pending += text;
  };
  // Scan only fresh text. Hold a single line ending until it becomes either
  // part of the frame or the first half of its delimiter. CR alone ends a line.
  for await (const value of body ?? []) {
    const text = decoder.decode(value, { stream: true });
    if (!text) continue;
    const frames = [];
    let start = 0;
    newline.lastIndex = 0;
    for (let match; (match = newline.exec(text));) {
      const pos = match.index;
      if (pos > start) {
        append(breakText + text.slice(start, pos));
        breakText = '';
        afterCr = false;
      }
      const ch = match[0];
      if (afterCr && ch === '\n') {
        if (breakText) breakText = '\r\n';
      } else if (breakText) {
        frames.push(pending);
        pending = ''; bytes = 0; breakText = '';
      } else {
        breakText = ch;
      }
      afterCr = ch === '\r';
      start = pos + 1;
    }
    if (start < text.length) {
      append(breakText + text.slice(start));
      breakText = ''; afterCr = false;
    }
    if (frames.length) yield frames;
  }
  append(breakText + decoder.decode());
  if (pending) yield [pending];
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

// Count the first meaningful upstream event, not headers, role, usage or thinking.
function hasOutput(protocol, { type, payload }) {
  if (!payload) return false;
  if (protocol === 'openai') return Array.isArray(payload.choices) && payload.choices.some(choice => {
    const delta = choice?.delta;
    return delta?.content || delta?.refusal || (Array.isArray(delta?.tool_calls) && delta.tool_calls.some(call => call?.function?.name || call?.function?.arguments));
  });
  if (protocol === 'anthropic') return (type === 'content_block_start' && (payload.content_block?.type === 'tool_use' || payload.content_block?.text)) ||
    (type === 'content_block_delta' && (payload.delta?.text || payload.delta?.partial_json));
  if (type === 'response.output_item.added') return payload.item?.type === 'function_call';
  if (type === 'response.completed' || type === 'response.incomplete') return Array.isArray(payload.response?.output) && payload.response.output.some(item =>
    item?.type === 'function_call' || (Array.isArray(item?.content) && item.content.some(part =>
      (part?.type === 'output_text' && part.text) || (part?.type === 'refusal' && part.refusal))));
  return ['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta'].includes(type) && payload.delta;
}

export async function* readProtocolSseBatches(body, protocol, onFirstOutput) {
  let terminal = false;
  for await (const frames of readSseFrameBatches(body)) {
    const decodedFrames = [];
    for (const frame of frames) {
      const decoded = decodeSseFrame(frame);
      try {
        if (decoded.data && decoded.data !== '[DONE]' && (!decoded.payload || typeof decoded.payload !== 'object' || Array.isArray(decoded.payload))) {
          throw new Error('Upstream SSE frame contains invalid JSON');
        }
        terminal = sseTerminal(protocol, decoded);
        if (terminal && protocol !== 'openai' && !decoded.payload) throw new Error('Upstream terminal event has no JSON payload');
        if (terminal && protocol === 'responses' && decoded.type !== `response.${decoded.payload.response?.status}`) {
          throw new Error('Upstream Responses terminal status is missing or inconsistent');
        }
      } catch (error) {
        // A later error in the same socket read must not discard valid deltas.
        if (decodedFrames.length) yield decodedFrames;
        throw error;
      }
      if (onFirstOutput && hasOutput(protocol, decoded)) {
        onFirstOutput();
        onFirstOutput = null;
      }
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
