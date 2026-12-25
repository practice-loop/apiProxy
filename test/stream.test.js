import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AnthropicWriter, ResponsesWriter, pumpUpstream, writeSse } from '../src/stream.js';

class FakeResponse extends EventEmitter {
  constructor() { super(); this.frames = []; this.ended = false; this.destroyed = false; }
  write(value) { this.frames.push(value); return true; }
  end(value = '') { if (value) this.frames.push(value); this.ended = true; }
}

function eventsFor(res) {
  return res.frames.flatMap((frame) => frame.trim().split('\n\n')).filter(Boolean).map((frame) => {
    const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
    return data ? JSON.parse(data) : null;
  }).filter(Boolean);
}

test('Responses pump backfills final-only tool arguments and preserves incomplete terminals', async () => {
  const payload = { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'function_call', call_id: 'call_final', name: 'weather', arguments: '{"city":"Paris"}' }], usage: { input_tokens: 4, output_tokens: 2 } } };
  const body = { async *[Symbol.asyncIterator]() { yield Buffer.from(`event: response.incomplete
data: ${JSON.stringify(payload)}

`); } };
  const calls = [];
  const result = await pumpUpstream({ body }, 'responses', {
    onToolFinal: (...args) => calls.push(args),
    onFinishReason: (reason) => calls.push(['finish', reason])
  });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, [['call_final', 'weather', '{"city":"Paris"}'], ['finish', 'length']]);
});

test('final-only Responses tool call produces Anthropic tool_use termination with complete JSON', async () => {
  const payload = { type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', call_id: 'call_done', name: 'weather', arguments: '{"city":"Paris"}' }], usage: { input_tokens: 4, output_tokens: 2 } } };
  const body = { async *[Symbol.asyncIterator]() { yield Buffer.from(`event: response.completed\ndata: ${JSON.stringify(payload)}\n\n`); } };
  const res = new FakeResponse();
  const writer = new AnthropicWriter(res, { model: 'public', id: 'msg_final_tool' });
  let reason = 'stop';
  const result = await pumpUpstream({ body }, 'responses', {
    onToolFinal: async (id, name, args) => writer.toolFinal(id, id, name, args),
    onFinishReason: (value) => { reason = value; }
  });
  assert.equal(result.status, 200);
  assert.equal(reason, 'tool_calls');
  await writer.finish(reason, 2);
  const events = eventsFor(res);
  assert.equal(events.find((event) => event.type === 'message_delta').delta.stop_reason, 'tool_use');
  assert.equal(events.find((event) => event.type === 'content_block_delta').delta.partial_json, '{"city":"Paris"}');
});
test('Responses pump marks EOF without a terminal event as upstream failure', async () => {
  const payload = { type: 'response.output_text.delta', delta: 'partial' };
  const body = { async *[Symbol.asyncIterator]() { yield Buffer.from(`event: response.output_text.delta
data: ${JSON.stringify(payload)}

`); } };
  const result = await pumpUpstream({ body }, 'responses', { onDelta: () => {} });
  assert.equal(result.status, 502);
  assert.match(result.error.message, /without a terminal event/);
});

test('SSE backpressure pauses upstream reads until the client drains', async () => {
  const res = new FakeResponse();
  let reads = 0;
  res.write = (value) => { res.frames.push(value); return false; };
  const body = {
    async *[Symbol.asyncIterator]() {
      reads += 1;
      yield Buffer.from('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
      reads += 1;
      yield Buffer.from('data: [DONE]\n\n');
    }
  };
  const pending = pumpUpstream({ body }, 'openai', { async onDelta(delta) { await writeSse(res, null, delta); } });
  while (!res.frames.length) await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1, 'origin iterator is paused while the response is backpressured');
  res.emit('drain');
  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(reads, 2);
});

test('SSE backpressure releases promptly when the client disconnects', async () => {
  const res = new FakeResponse();
  res.write = (value) => { res.frames.push(value); return false; };
  let reads = 0;
  const body = { async *[Symbol.asyncIterator]() { reads += 1; yield Buffer.from('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'); reads += 1; } };
  const pending = pumpUpstream({ body }, 'openai', { async onDelta(delta) { await writeSse(res, null, delta); } });
  while (!res.frames.length) await new Promise((resolve) => setTimeout(resolve, 0));
  res.destroyed = true;
  res.emit('close');
  const result = await pending;
  assert.equal(result.status, 499);
  assert.equal(reads, 1);
});

test('Anthropic writer closes refusal blocks and Responses writer emits native refusal events', async () => {
  const anthropic = new FakeResponse();
  const anthropicWriter = new AnthropicWriter(anthropic, { model: 'm', id: 'msg_refusal' });
  await anthropicWriter.refusal('Declined');
  await anthropicWriter.finish('content_filter', 2);
  const anthropicEvents = eventsFor(anthropic);
  const start = anthropicEvents.find((event) => event.type === 'content_block_start');
  const stop = anthropicEvents.find((event) => event.type === 'content_block_stop');
  assert.equal(start.index, stop.index);
  assert.equal(anthropicEvents.find((event) => event.type === 'message_delta').delta.stop_reason, 'refusal');

  const responses = new FakeResponse();
  const responsesWriter = new ResponsesWriter(responses, { model: 'm', id: 'resp_refusal' });
  await responsesWriter.refusal('Declined');
  await responsesWriter.finish('content_filter', 2, 1);
  const responseEvents = eventsFor(responses);
  assert.equal(responseEvents.some((event) => event.type === 'response.refusal.delta' && event.delta === 'Declined'), true);
  assert.equal(responseEvents.some((event) => event.type === 'response.refusal.done' && event.refusal === 'Declined'), true);
});
test('Responses writer preserves output indexes, reconciles final tool arguments, and emits incomplete terminal type', async () => {
  const res = new FakeResponse();
  const writer = new ResponsesWriter(res, { model: 'public', id: 'resp_order' });
  await writer.toolStart('call', 'call_1', 'weather');
  await writer.toolArgs('call', '{"city":');
  await writer.text('after tool');
  await writer.toolFinal('call_1', 'weather', '{"city":"Paris"}');
  await writer.finish('length', 9, 7);
  const events = eventsFor(res);
  const terminal = events.find((event) => event.type === 'response.incomplete');
  assert.ok(terminal);
  assert.deepEqual(terminal.response.output.map((item) => item.type), ['function_call', 'message']);
  assert.equal(terminal.response.output[0].arguments, '{"city":"Paris"}');
  assert.equal(events.some((event) => event.type === 'response.completed'), false);
});
test('Anthropic writer assigns unique monotonic indices to multiple tool blocks and following text', async () => {
  const res = new FakeResponse();
  const writer = new AnthropicWriter(res, { model: 'm', id: 'msg_test' });
  await writer.toolStart('first', 'call_1', 'one');
  await writer.toolArgs('first', '{"x":1}');
  await writer.toolStart('second', 'call_2', 'two');
  await writer.toolArgs('second', '{"y":2}');
  await writer.text('after tools');
  await writer.finish('tool_calls', 4, 3);

  const events = eventsFor(res);
  const toolAndTextStarts = events.filter((event) => event.type === 'content_block_start' && ['tool_use', 'text'].includes(event.content_block.type));
  const stops = events.filter((event) => event.type === 'content_block_stop').map((event) => event.index).sort((a, b) => a - b);
  assert.deepEqual(toolAndTextStarts.map((event) => event.index), [0, 1, 2]);
  assert.deepEqual(stops, [0, 1, 2]);
  assert.deepEqual(toolAndTextStarts.map((event) => event.content_block.type), ['tool_use', 'tool_use', 'text']);
  assert.equal(events.at(-2).type, 'message_delta');
  assert.equal(events.at(-1).type, 'message_stop');
  assert.equal(res.ended, true);
});

test('Anthropic writer assigns a fresh index when text precedes a tool call', async () => {
  const res = new FakeResponse();
  const writer = new AnthropicWriter(res, { model: 'm', id: 'msg_test' });
  await writer.text('before');
  await writer.toolStart('tool', 'call_1', 'one');
  await writer.finish('tool_calls', 1, 1);
  const starts = eventsFor(res).filter((event) => event.type === 'content_block_start');
  assert.deepEqual(starts.map((event) => event.index), [0, 1]);
});

test('multiline final-only text and tool arguments survive split UTF-8 and emit one first output', async () => {
  const terminal = { type: 'response.completed', response: { status: 'completed', output: [
    { type: 'message', content: [{ type: 'output_text', text: '北京' }] },
    { type: 'function_call', call_id: 'c1', name: 'test', arguments: '{"city":"北京"}' }
  ] } };
  const buffer = Buffer.from(JSON.stringify(terminal, null, 2).split('\n').map(line => `data: ${line}`).join('\n') + '\n\n');
  const events = [];
  const body = [Buffer.from('data: {"type":"response.reasoning_text.delta","delta":"plan"}\n\n'), ...Array.from(buffer, byte => Buffer.from([byte]))];
  const result = await pumpUpstream({ body, onFirstOutput: () => events.push('first') }, 'responses', {
    onReasoning: () => events.push('thinking'), onToolFinal: (...args) => events.push(args), onDelta: delta => events.push(delta.content)
  });
  assert.equal(result.status, 200);
  assert.deepEqual(events, ['thinking', 'first', '北京', ['c1', 'test', '{"city":"北京"}']]);
});

test('empty, malformed and inconsistent Responses terminal frames are not successes', async () => {
  for (const data of ['', '{', '{"response":{"status":"failed"}}', '{}']) {
    const body = [Buffer.from(`event: response.completed\ndata: ${data}\n\n`)];
    const result = await pumpUpstream({ body }, 'responses', {});
    assert.equal(result.status, 502);
  }
});

test('a later error in the same SSE packet keeps preceding content and usage', async () => {
  const body = [Buffer.from('data: {"choices":[{"delta":{"content":"before"}}],"usage":{"prompt_tokens":4}}\n\ndata: {"error":{"message":"failed"}}\n\n')];
  const events = [];
  const result = await pumpUpstream({ body }, 'openai', { onDelta: delta => events.push(delta.content) });
  assert.deepEqual(events, ['before']);
  assert.equal(result.usage.prompt_tokens, 4);
  assert.equal(result.status, 502);
});
