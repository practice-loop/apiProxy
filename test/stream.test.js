import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AnthropicWriter, pumpUpstream, writeSse } from '../src/stream.js';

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
