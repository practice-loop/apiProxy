// SSE writers: consume a normalized chat-chunk event stream and emit Anthropic or OpenAI Responses events.
import { parseSseFrames, sseFrameData, parseResponsesSse, anthropicChatUsage } from './protocol.js';
import { readProtocolSseBatches } from './sse.js';

export async function writeWithBackpressure(res, chunk) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(chunk)) return true;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    const onDrain = () => { cleanup(); resolve(true); };
    const onClose = () => { cleanup(); resolve(false); };
    const onError = (error) => { cleanup(); reject(error); };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
    if (res.destroyed || res.writableEnded) onClose();
  });
}

export async function writeSse(res, event, payload) {
  const frame = event
    ? `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    : `data: ${JSON.stringify(payload)}\n\n`;
  if (!await writeWithBackpressure(res, frame)) throw Object.assign(new Error('Client disconnected while streaming'), { code: 'CLIENT_DISCONNECTED' });
  return true;
}

export function sseHeaders() {
  return { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' };
}

// Normalize any supported upstream stream into chat-style deltas.
export async function pumpUpstream(upstream, protocol, handlers) {
  if (!upstream.body) return { status: 502, usage: null };
  let buffer = '';
  let usage = null;
  let anthropicUsage = {};
  const functionCallKeys = new Map();
  const emitChatFrame = async (payload) => {
    const choice = payload?.choices?.[0] ?? {};
    const delta = choice.delta ?? {};
    if (payload?.usage) usage = { prompt_tokens: payload.usage.prompt_tokens ?? 0, completion_tokens: payload.usage.completion_tokens ?? 0 };
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) await handlers.onReasoning?.(reasoning);
    await handlers.onDelta?.(delta);
    if (choice.finish_reason) await handlers.onFinishReason?.(choice.finish_reason);
  };
  const consume = async (input) => {
    if (!input) return;
    if (protocol === 'openai') {
      buffer += input;
      const parsed = parseSseFrames(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const data = sseFrameData(frame);
        if (!data || data === '[DONE]') continue;
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        await emitChatFrame(payload);
      }
      return;
    }
    if (protocol === 'responses') {
      buffer += input;
      const parsed = parseResponsesSse(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (event.type === 'malformed_upstream_event') throw new Error('Malformed event in upstream Responses SSE');
        if (event.type === 'response.output_text.delta') await handlers.onDelta?.({ content: event.delta ?? '' });
        else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') await handlers.onReasoning?.(event.delta ?? '');
        else if (event.type === 'response.refusal.delta') await handlers.onDelta?.({ refusal: event.delta ?? '' });
        else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
          functionCallKeys.set(event.item.id, event.item.call_id);
          functionCallKeys.set(event.item.call_id, event.item.call_id);
          await handlers.onToolStart?.(event.item.call_id, event.item.call_id, event.item.name ?? '');
        } else if (event.type === 'response.function_call_arguments.delta') {
          await handlers.onToolArgs?.(functionCallKeys.get(event.item_id) ?? event.item_id, event.delta ?? '');
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          const response = event.response ?? {};
          usage = anthropicChatUsage(response.usage ?? {});
          const calls = (response.output ?? []).filter((item) => item.type === 'function_call');
          const reason = response.status === 'incomplete' ? (response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length') : calls.length ? 'tool_calls' : 'stop';
          for (const call of calls) await handlers.onToolFinal?.(call.call_id, call.name, call.arguments ?? '{}');
          await handlers.onFinishReason?.(reason);
        } else if (event.type === 'response.failed' || event.type === 'error') {
          throw new Error(event.error?.message ?? 'Responses stream failed');
        }
      }
      return;
    }
    buffer += input;
    const parsed = parseSseFrames(buffer);
    buffer = parsed.rest;
    for (const frame of parsed.frames) {
      const data = sseFrameData(frame);
      if (!data) continue;
      let event;
      try { event = JSON.parse(data); } catch { continue; }
      switch (event.type) {
        case 'message_start':
          anthropicUsage = { ...anthropicUsage, ...event.message?.usage };
          usage = anthropicChatUsage(anthropicUsage);
          break;
        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') await handlers.onToolStart?.(event.index ?? 0, event.content_block.id, event.content_block.name);
          break;
        case 'content_block_delta':
          if (event.delta?.type === 'text_delta') await handlers.onDelta?.({ content: event.delta.text ?? '' });
          else if (event.delta?.type === 'thinking_delta') await handlers.onReasoning?.(event.delta.thinking ?? '');
          else if (event.delta?.type === 'input_json_delta') await handlers.onToolArgs?.(event.index ?? 0, event.delta.partial_json ?? '');
          break;
        case 'message_delta': {
          const stop = event.delta?.stop_reason;
          if (stop) await handlers.onFinishReason?.(stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : stop === 'refusal' ? 'content_filter' : 'stop');
          anthropicUsage = { ...anthropicUsage, ...event.usage };
          usage = anthropicChatUsage(anthropicUsage);
          break;
        }
        case 'message_stop':
          await handlers.onDone?.();
          break;
        case 'error':
          throw new Error(event.error?.message ?? 'Anthropic stream failed');
        default:
          break;
      }
    }
  };
  try {
    for await (const frames of readProtocolSseBatches(upstream.body, protocol)) for (const frame of frames) {
      if (protocol === 'openai' && frame.data === '[DONE]') continue;
      await consume(`data: ${frame.data}\n\n`);
    }
    return { status: 200, usage };
  } catch (error) {
    return { status: error?.code === 'CLIENT_DISCONNECTED' ? 499 : 502, usage, error };
  }
}

// Anthropic Messages SSE writer.
export class AnthropicWriter {
  constructor(res, { model, inputTokens, id }) {
    this.res = res;
    this.model = model;
    this.id = id.startsWith('msg_') ? id : `msg_${id.replace(/^chatcmpl-/, '')}`;
    this.inputTokens = inputTokens ?? 0;
    this.blockIndex = 0;
    this.textOpen = false;
    this.thinkingOpen = false;
    this.toolBlocks = new Map();
    this.started = false;
    this.stopped = false;
  }
  async start() {
    if (this.started) return;
    this.started = true;
    await writeSse(this.res, 'message_start', { type: 'message_start', message: { id: this.id, type: 'message', role: 'assistant', content: [], model: this.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: this.inputTokens, output_tokens: 0 } } });
  }
  async thinking(delta) {
    if (!delta) return;
    await this.start();
    await this.closeText();
    if (!this.thinkingOpen) {
      this.thinkingOpen = true;
      await writeSse(this.res, 'content_block_start', { type: 'content_block_start', index: this.blockIndex, content_block: { type: 'thinking', thinking: '', signature: '' } });
      this.blockIndex += 1;
    }
    await writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.blockIndex - 1, delta: { type: 'thinking_delta', thinking: delta } });
  }
  async closeThinking() {
    if (!this.thinkingOpen) return;
    await writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.blockIndex - 1 });
    this.thinkingOpen = false;
  }
  async text(text) {
    if (!text) return;
    await this.start();
    await this.closeThinking();
    if (!this.textOpen) {
      this.textOpen = true;
      await writeSse(this.res, 'content_block_start', { type: 'content_block_start', index: this.blockIndex, content_block: { type: 'text', text: '' } });
      this.blockIndex += 1;
    }
    await writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.blockIndex - 1, delta: { type: 'text_delta', text } });
  }
  async refusal(text) {
    if (!text) return;
    await this.start();
    await this.closeThinking();
    await this.closeText();
    if (!this.refusalOpen) {
      this.refusalOpen = true;
      this.refusalIndex = this.blockIndex++;
      await writeSse(this.res, 'content_block_start', { type: 'content_block_start', index: this.refusalIndex, content_block: { type: 'text', text: '' } });
    }
    await writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.refusalIndex, delta: { type: 'text_delta', text } });
  }
  async toolStart(key, id, name) {
    await this.start();
    await this.closeThinking();
    await this.closeText();
    if (this.refusalOpen) {
      await writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.refusalIndex });
      this.refusalOpen = false;
    }
    const index = this.blockIndex++;
    const entry = { index, id, name, args: '', stopped: false };
    this.toolBlocks.set(key, entry);
    await writeSse(this.res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } });
  }
  async toolFinal(key, id, name, args) {
    let entry = this.toolBlocks.get(key);
    if (!entry) {
      await this.toolStart(key, id, name);
      entry = this.toolBlocks.get(key);
    }
    const final = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    if (!final.startsWith(entry.args)) throw new Error('Final tool arguments differ from emitted deltas');
    await this.toolArgs(key, final.slice(entry.args.length));
  }
  async toolArgs(key, partial) {
    const block = this.toolBlocks.get(key);
    if (!block || !partial || block.stopped) return;
    block.args += partial;
    await writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: partial } });
  }
  async closeText() {
    if (!this.textOpen) return;
    await writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.blockIndex - 1 });
    this.textOpen = false;
  }
  async finish(reason, outputTokens) {
    if (this.stopped) return;
    await this.start();
    await this.closeThinking();
    await this.closeText();
    if (this.refusalOpen) {
      await writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.refusalIndex });
      this.refusalOpen = false;
    }
    const blocks = [...this.toolBlocks.values()].sort((a, b) => a.index - b.index);
    for (const block of blocks) {
      if (block.stopped) continue;
      block.stopped = true;
      await writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: block.index });
    }
    const stopReason = reason === 'tool_calls' ? 'tool_use' : reason === 'length' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'end_turn';
    await writeSse(this.res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens ?? 0 } });
    await writeSse(this.res, 'message_stop', { type: 'message_stop' });
    this.stopped = true;
    this.res.end();
  }
  async fail(message, code = 'api_error') {
    if (this.stopped) return;
    await this.start();
    await writeSse(this.res, 'error', { type: 'error', error: { type: code, message } });
    this.stopped = true;
    this.res.end();
  }
}

// OpenAI Responses SSE writer.
export class ResponsesWriter {
  constructor(res, { model, id, createdAt }) {
    this.res = res;
    this.model = model;
    this.id = id.startsWith('resp_') ? id : `resp_${id.replace(/^chatcmpl-/, '').replace(/^msg_/, '')}`;
    this.createdAt = createdAt ?? Math.floor(Date.now() / 1000);
    this.sequence = 0;
    this.itemIndex = 0;
    this.textItem = null;
    this.textBuffer = '';
    this.reasoningItem = null;
    this.reasoningBuffer = '';
    this.tools = new Map();
    this.started = false;
    this.done = false;
  }
  async emit(event, payload) {
    await writeSse(this.res, event.type, { ...payload, type: event.type, sequence_number: this.sequence++ });
  }
  async start() {
    if (this.started) return;
    this.started = true;
    await this.emit({ type: 'response.created' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'in_progress', model: this.model, output: [], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } });
    await this.emit({ type: 'response.in_progress' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'in_progress', model: this.model, output: [], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } });
  }
  async reasoning(delta) {
    if (!delta) return;
    await this.start();
    if (!this.reasoningItem) {
      this.reasoningItem = { index: this.itemIndex, id: `rs_${this.id.slice(5)}_${this.itemIndex}`, summary: [{ type: 'summary_text', text: '' }] };
      this.itemIndex += 1;
      await this.emit({ type: 'response.output_item.added' }, { output_index: this.reasoningItem.index, item: { id: this.reasoningItem.id, type: 'reasoning', summary: [] } });
      await this.emit({ type: 'response.reasoning_summary_part.added' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
    }
    this.reasoningBuffer += delta;
    await this.emit({ type: 'response.reasoning_summary_text.delta' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, delta });
  }
  async text(value) { await this.textDelta(value); }
  async textDelta(delta) {
    if (!delta) return;
    await this.start();
    await this.flushReasoning();
    await this.flushRefusal();
    if (!this.textItem) {
      this.textItem = { index: this.itemIndex, id: `msg_${this.id.slice(5)}_${this.itemIndex}`, text: '' };
      this.itemIndex += 1;
      const item = { id: this.textItem.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
      await this.emit({ type: 'response.output_item.added' }, { output_index: this.textItem.index, item });
      await this.emit({ type: 'response.content_part.added' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    }
    this.textBuffer += delta;
    await this.emit({ type: 'response.output_text.delta' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, delta, logprobs: [] });
  }
  async refusal(text) {
    if (!text) return;
    await this.start();
    await this.flushReasoning();
    await this.flushText();
    if (!this.refusalItem) {
      this.refusalItem = { index: this.itemIndex++, id: `refusal_${this.id.slice(5)}_${this.itemIndex}` };
      await this.emit({ type: 'response.output_item.added' }, { output_index: this.refusalItem.index, item: { id: this.refusalItem.id, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
      await this.emit({ type: 'response.content_part.added' }, { item_id: this.refusalItem.id, output_index: this.refusalItem.index, content_index: 0, part: { type: 'refusal', refusal: '' } });
    }
    this.hasRefusal = true;
    this.refusalText = (this.refusalText ?? '') + text;
    await this.emit({ type: 'response.refusal.delta' }, { item_id: this.refusalItem.id, output_index: this.refusalItem.index, content_index: 0, delta: text });
  }
  async flushText() {
    if (!this.textItem) return;
    const itemId = this.textItem.id;
    const index = this.textItem.index;
    const part = { type: 'output_text', text: this.textBuffer, annotations: [] };
    await this.emit({ type: 'response.output_text.done' }, { item_id: itemId, output_index: index, content_index: 0, text: this.textBuffer, logprobs: [] });
    await this.emit({ type: 'response.content_part.done' }, { item_id: itemId, output_index: index, content_index: 0, part });
    const item = { id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [part] };
    await this.emit({ type: 'response.output_item.done' }, { output_index: index, item });
    (this.closedOutput ??= [])[index] = item;
    this.textItem = null;
    this.textBuffer = '';
  }
  async flushRefusal() {
    if (!this.refusalItem) return;
    const itemId = this.refusalItem.id;
    const index = this.refusalItem.index;
    const part = { type: 'refusal', refusal: this.refusalText };
    await this.emit({ type: 'response.refusal.done' }, { item_id: itemId, output_index: index, content_index: 0, refusal: this.refusalText });
    await this.emit({ type: 'response.content_part.done' }, { item_id: itemId, output_index: index, content_index: 0, part });
    const item = { id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [part] };
    await this.emit({ type: 'response.output_item.done' }, { output_index: index, item });
    (this.closedOutput ??= [])[index] = item;
    this.refusalItem = null;
    this.refusalText = '';
  }
  async toolStart(key, callId, name) {
    await this.start();
    await this.flushReasoning();
    await this.flushText();
    await this.flushRefusal();
    const index = this.itemIndex;
    this.itemIndex += 1;
    this.tools.set(key, { index, id: `fc_${callId}`, call_id: callId, name, args: '' });
    await this.emit({ type: 'response.output_item.added' }, { output_index: index, item: { id: `fc_${callId}`, type: 'function_call', status: 'in_progress', call_id: callId, name, arguments: '' } });
  }
  async toolArgs(key, partial) {
    const tool = this.tools.get(key);
    if (!tool || !partial) return;
    tool.args += partial;
    await this.emit({ type: 'response.function_call_arguments.delta' }, { item_id: tool.id, output_index: tool.index, delta: partial });
  }
  async toolFinal(callId, name, args) {
    let found = [...this.tools.entries()].find(([, entry]) => entry.call_id === callId);
    if (!found) {
      await this.toolStart(callId, callId, name);
      found = [callId, this.tools.get(callId)];
    }
    const [key, tool] = found;
    const final = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    if (!final.startsWith(tool.args)) throw new Error('Final tool arguments differ from emitted deltas');
    await this.toolArgs(key, final.slice(tool.args.length));
  }
  async flushReasoning() {
    if (!this.reasoningItem || this.reasoningDone) return;
    this.reasoningDone = true;
    const part = { type: 'summary_text', text: this.reasoningBuffer };
    await this.emit({ type: 'response.reasoning_summary_text.done' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, text: this.reasoningBuffer });
    await this.emit({ type: 'response.reasoning_summary_part.done' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, part });
    await this.emit({ type: 'response.output_item.done' }, { output_index: this.reasoningItem.index, item: { id: this.reasoningItem.id, type: 'reasoning', summary: [part], status: 'completed' } });
  }
  async finish(reason, outputTokens, promptTokens) {
    if (this.done) return;
    await this.start();
    await this.flushReasoning();
    await this.flushRefusal();
    const output = this.closedOutput ?? [];
    if (this.reasoningItem) output[this.reasoningItem.index] = { id: this.reasoningItem.id, type: 'reasoning', summary: [{ type: 'summary_text', text: this.reasoningBuffer }], status: 'completed' };
    if (this.textItem) {
      const part = { type: 'output_text', text: this.textBuffer, annotations: [] };
      await this.emit({ type: 'response.output_text.done' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, text: this.textBuffer, logprobs: [] });
      await this.emit({ type: 'response.content_part.done' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, part });
      const item = { id: this.textItem.id, type: 'message', status: 'completed', role: 'assistant', content: [part] };
      output[this.textItem.index] = item;
      await this.emit({ type: 'response.output_item.done' }, { output_index: this.textItem.index, item });
      this.textItem = null;
      this.textBuffer = '';
    }
    for (const tool of [...this.tools.values()].sort((a, b) => a.index - b.index)) {
      await this.emit({ type: 'response.function_call_arguments.done' }, { item_id: tool.id, output_index: tool.index, arguments: tool.args || '{}' });
      const item = { id: tool.id, type: 'function_call', status: 'completed', call_id: tool.call_id, name: tool.name, arguments: tool.args || '{}' };
      output[tool.index] = item;
      await this.emit({ type: 'response.output_item.done' }, { output_index: tool.index, item });
    }
    const incompleteReason = reason === 'length' ? 'max_output_tokens' : reason === 'content_filter' && !this.hasRefusal ? 'content_filter' : null;
    const status = incompleteReason ? 'incomplete' : 'completed';
    await this.emit({ type: `response.${status}` }, {
      response: {
        id: this.id, object: 'response', created_at: this.createdAt, status, model: this.model, output: output.filter(Boolean),
        parallel_tool_calls: true, tool_choice: 'auto', tools: [],
        incomplete_details: incompleteReason ? { reason: incompleteReason } : null,
        usage: { input_tokens: promptTokens ?? 0, output_tokens: outputTokens ?? 0, total_tokens: (promptTokens ?? 0) + (outputTokens ?? 0) }
      }
    });
    this.done = true;
    this.res.end();
  }
  async fail(message, code = 'upstream_error') {
    if (this.done) return;
    await this.start();
    await this.emit({ type: 'response.failed' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'failed', model: this.model, output: [], error: { code, message } } });
    this.done = true;
    this.res.end();
  }
}
