// SSE writers: consume a normalized chat-chunk event stream and emit Anthropic or OpenAI Responses events.
import { parseSseFrames, sseFrameData, parseResponsesSse } from './protocol.js';

export function writeSse(res, event, payload) {
  if (event) res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  else res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export function sseHeaders() {
  return { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' };
}

// Normalize any supported upstream stream into chat-style deltas.
export async function pumpUpstream(upstream, protocol, handlers) {
  if (!upstream.body) return { status: 502, usage: null };
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  const functionCallKeys = new Map();
  const emitChatFrame = (payload) => {
    const choice = payload?.choices?.[0] ?? {};
    const delta = choice.delta ?? {};
    if (payload?.usage) usage = { prompt_tokens: payload.usage.prompt_tokens ?? 0, completion_tokens: payload.usage.completion_tokens ?? 0 };
    handlers.onDelta?.(delta);
    if (choice.finish_reason) handlers.onFinishReason?.(choice.finish_reason);
  };
  const consume = (input) => {
    if (!input) return;
    if (protocol === 'openai') {
      buffer += input;
      const parsed = parseSseFrames(buffer);
      buffer = parsed.rest;
      for (const frame of parsed.frames) {
        const data = sseFrameData(frame);
        if (!data || data === '[DONE]') continue;
        try { emitChatFrame(JSON.parse(data)); } catch { /* ignore malformed frame */ }
      }
      return;
    }
    if (protocol === 'responses') {
      buffer += input;
      const parsed = parseResponsesSse(buffer);
      buffer = parsed.rest;
      for (const event of parsed.events) {
        if (event.type === 'malformed_upstream_event') continue;
        if (event.type === 'response.output_text.delta') handlers.onDelta?.({ content: event.delta ?? '' });
        else if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') handlers.onReasoning?.(event.delta ?? '');
        else if (event.type === 'response.refusal.delta') handlers.onDelta?.({ refusal: event.delta ?? '' });
        else if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') {
          functionCallKeys.set(event.item.id, event.item.call_id);
          handlers.onToolStart?.(event.item.call_id, event.item.call_id, event.item.name ?? '');
        } else if (event.type === 'response.function_call_arguments.delta') {
          handlers.onToolArgs?.(functionCallKeys.get(event.item_id) ?? event.item_id, event.delta ?? '');
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          const response = event.response ?? {};
          const u = response.usage ?? {};
          usage = { prompt_tokens: u.input_tokens ?? 0, completion_tokens: u.output_tokens ?? 0 };
          const reason = response.status === 'incomplete' ? (response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length') : 'stop';
          handlers.onFinishReason?.(reason);
          const calls = (response.output ?? []).filter((item) => item.type === 'function_call');
          for (const call of calls) handlers.onToolFinal?.(call.call_id, call.name, call.arguments ?? '{}');
        } else if (event.type === 'response.failed' || event.type === 'error') {
          throw new Error(event.error?.message ?? 'Responses stream failed');
        }
      }
      return;
    }
    // anthropic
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
          usage = { prompt_tokens: event.message?.usage?.input_tokens ?? 0, completion_tokens: 0 };
          break;
        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') handlers.onToolStart?.(event.index ?? 0, event.content_block.id, event.content_block.name);
          break;
        case 'content_block_delta':
          if (event.delta?.type === 'text_delta') handlers.onDelta?.({ content: event.delta.text ?? '' });
          else if (event.delta?.type === 'thinking_delta') handlers.onReasoning?.(event.delta.thinking ?? '');
          else if (event.delta?.type === 'input_json_delta') handlers.onToolArgs?.(event.index ?? 0, event.delta.partial_json ?? '');
          break;
        case 'message_delta': {
          const stop = event.delta?.stop_reason;
          handlers.onFinishReason?.(stop === 'tool_use' ? 'tool_calls' : stop === 'max_tokens' ? 'length' : stop === 'refusal' ? 'content_filter' : 'stop');
          if (usage) usage.completion_tokens = event.usage?.output_tokens ?? usage.completion_tokens;
          break;
        }
        case 'message_stop':
          handlers.onDone?.();
          break;
        case 'error':
          throw new Error(event.error?.message ?? 'Anthropic stream failed');
        default:
          break;
      }
    }
  };
  try {
    for await (const chunk of upstream.body) consume(decoder.decode(chunk, { stream: true }));
    consume(decoder.decode());
    if (buffer.trim()) consume(`${buffer}\n\n`);
    return { status: 200, usage };
  } catch (error) {
    return { status: 502, usage, error };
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
  start() {
    if (this.started) return;
    this.started = true;
    writeSse(this.res, 'message_start', { type: 'message_start', message: { id: this.id, type: 'message', role: 'assistant', content: [], model: this.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: this.inputTokens, output_tokens: 0 } } });
  }
  thinking(delta) {
    if (!delta) return;
    this.start();
    this.closeText();
    if (!this.thinkingOpen) {
      this.thinkingOpen = true;
      writeSse(this.res, 'content_block_start', { type: 'content_block_start', index: this.blockIndex, content_block: { type: 'thinking', thinking: '', signature: '' } });
      this.blockIndex += 1;
    }
    writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.blockIndex - 1, delta: { type: 'thinking_delta', thinking: delta } });
  }
  closeThinking() {
    if (!this.thinkingOpen) return;
    writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.blockIndex - 1 });
    this.thinkingOpen = false;
  }
  text(text) {
    if (!text) return;
    this.start();
    this.closeThinking();
    if (!this.textOpen) {
      this.textOpen = true;
      writeSse(this.res, 'content_block_start', { type: 'content_block_start', index: this.blockIndex, content_block: { type: 'text', text: '' } });
      this.blockIndex += 1;
    }
    writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: this.blockIndex - 1, delta: { type: 'text_delta', text } });
  }
  toolStart(key, id, name) {
    this.start();
    this.closeThinking();
    this.closeText();
    const index = this.blockIndex++;
    const entry = { index, id, name, args: '', stopped: false };
    this.toolBlocks.set(key, entry);
    writeSse(this.res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } });
  }
  toolArgs(key, partial) {
    const block = this.toolBlocks.get(key);
    if (!block || !partial || block.stopped) return;
    block.args += partial;
    writeSse(this.res, 'content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: partial } });
  }
  closeText() {
    if (!this.textOpen) return;
    writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: this.blockIndex - 1 });
    this.textOpen = false;
  }
  finish(reason, outputTokens) {
    if (this.stopped) return;
    this.start();
    this.closeThinking();
    this.closeText();
    const blocks = [...this.toolBlocks.values()].sort((a, b) => a.index - b.index);
    for (const block of blocks) {
      if (block.stopped) continue;
      block.stopped = true;
      writeSse(this.res, 'content_block_stop', { type: 'content_block_stop', index: block.index });
    }
    const stopReason = reason === 'tool_calls' ? 'tool_use' : reason === 'length' ? 'max_tokens' : reason === 'content_filter' ? 'refusal' : 'end_turn';
    writeSse(this.res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens ?? 0 } });
    writeSse(this.res, 'message_stop', { type: 'message_stop' });
    this.stopped = true;
    this.res.end();
  }
  fail(message) {
    if (this.stopped) return;
    this.start();
    writeSse(this.res, 'error', { type: 'error', error: { type: 'api_error', message } });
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
  emit(event, payload) {
    writeSse(this.res, event.type, { ...payload, type: event.type, sequence_number: this.sequence++ });
  }
  start() {
    if (this.started) return;
    this.started = true;
    this.emit({ type: 'response.created' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'in_progress', model: this.model, output: [], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } });
    this.emit({ type: 'response.in_progress' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'in_progress', model: this.model, output: [], parallel_tool_calls: true, tool_choice: 'auto', tools: [] } });
  }
  reasoning(delta) {
    if (!delta) return;
    this.start();
    if (!this.reasoningItem) {
      this.reasoningItem = { index: this.itemIndex, id: `rs_${this.id.slice(5)}_${this.itemIndex}`, summary: [{ type: 'summary_text', text: '' }] };
      this.itemIndex += 1;
      this.emit({ type: 'response.output_item.added' }, { output_index: this.reasoningItem.index, item: { id: this.reasoningItem.id, type: 'reasoning', summary: [] } });
      this.emit({ type: 'response.reasoning_summary_part.added' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, part: { type: 'summary_text', text: '' } });
    }
    this.reasoningBuffer += delta;
    this.emit({ type: 'response.reasoning_summary_text.delta' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, delta });
  }
  text(value) { this.textDelta(value); }
  textDelta(delta) {
    if (!delta) return;
    this.start();
    this.flushReasoning();
    if (!this.textItem) {
      this.textItem = { index: this.itemIndex, id: `msg_${this.id.slice(5)}_${this.itemIndex}`, text: '' };
      this.itemIndex += 1;
      const item = { id: this.textItem.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
      this.emit({ type: 'response.output_item.added' }, { output_index: this.textItem.index, item });
      this.emit({ type: 'response.content_part.added' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    }
    this.textBuffer += delta;
    this.emit({ type: 'response.output_text.delta' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, delta, logprobs: [] });
  }
  toolStart(key, callId, name) {
    this.start();
    this.flushReasoning();
    const index = this.itemIndex;
    this.itemIndex += 1;
    this.tools.set(key, { index, id: `fc_${callId}`, call_id: callId, name, args: '' });
    this.emit({ type: 'response.output_item.added' }, { output_index: index, item: { id: `fc_${callId}`, type: 'function_call', status: 'in_progress', call_id: callId, name, arguments: '' } });
  }
  toolArgs(key, partial) {
    const tool = this.tools.get(key);
    if (!tool || !partial) return;
    tool.args += partial;
    this.emit({ type: 'response.function_call_arguments.delta' }, { item_id: tool.id, output_index: tool.index, delta: partial });
  }
  toolFinal(callId, name, args) {
    // Anthropic upstream reports final tool JSON; synthesize a tool item when deltas were absent.
    for (const tool of this.tools.values()) if (tool.call_id === callId) return;
    this.toolStart(callId, callId, name);
    const tool = this.tools.get(callId);
    if (tool) {
      tool.args = args;
      this.emit({ type: 'response.function_call_arguments.delta' }, { item_id: tool.id, output_index: tool.index, delta: args });
    }
  }
  flushReasoning() {
    if (!this.reasoningItem || this.reasoningDone) return;
    this.reasoningDone = true;
    const part = { type: 'summary_text', text: this.reasoningBuffer };
    this.emit({ type: 'response.reasoning_summary_text.done' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, text: this.reasoningBuffer });
    this.emit({ type: 'response.reasoning_summary_part.done' }, { item_id: this.reasoningItem.id, output_index: this.reasoningItem.index, summary_index: 0, part });
    this.emit({ type: 'response.output_item.done' }, { output_index: this.reasoningItem.index, item: { id: this.reasoningItem.id, type: 'reasoning', summary: [part], status: 'completed' } });
  }
  finish(reason, outputTokens, promptTokens) {
    if (this.done) return;
    this.start();
    this.flushReasoning();
    const output = [];
    if (this.reasoningItem) output.push({ id: this.reasoningItem.id, type: 'reasoning', summary: [{ type: 'summary_text', text: this.reasoningBuffer }], status: 'completed' });
    if (this.textItem) {
      const part = { type: 'output_text', text: this.textBuffer, annotations: [] };
      this.emit({ type: 'response.output_text.done' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, text: this.textBuffer, logprobs: [] });
      this.emit({ type: 'response.content_part.done' }, { item_id: this.textItem.id, output_index: this.textItem.index, content_index: 0, part });
      output.push({ id: this.textItem.id, type: 'message', status: 'completed', role: 'assistant', content: [part] });
      this.emit({ type: 'response.output_item.done' }, { output_index: this.textItem.index, item: output[output.length - 1] });
    }
    for (const tool of [...this.tools.values()].sort((a, b) => a.index - b.index)) {
      this.emit({ type: 'response.function_call_arguments.done' }, { item_id: tool.id, output_index: tool.index, arguments: tool.args || '{}' });
      const item = { id: tool.id, type: 'function_call', status: 'completed', call_id: tool.call_id, name: tool.name, arguments: tool.args || '{}' };
      output.push(item);
      this.emit({ type: 'response.output_item.done' }, { output_index: tool.index, item });
    }
    const status = reason === 'length' ? 'incomplete' : 'completed';
    this.emit({ type: 'response.completed' }, {
      response: {
        id: this.id, object: 'response', created_at: this.createdAt, status, model: this.model, output,
        parallel_tool_calls: true, tool_choice: 'auto', tools: [],
        ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : { incomplete_details: null }),
        usage: { input_tokens: promptTokens ?? 0, output_tokens: outputTokens ?? 0, total_tokens: (promptTokens ?? 0) + (outputTokens ?? 0) }
      }
    });
    this.done = true;
    this.res.end();
  }
  fail(message) {
    if (this.done) return;
    this.start();
    this.emit({ type: 'response.failed' }, { response: { id: this.id, object: 'response', created_at: this.createdAt, status: 'failed', model: this.model, output: [], error: { code: 'upstream_error', message } } });
    this.done = true;
    this.res.end();
  }
}
