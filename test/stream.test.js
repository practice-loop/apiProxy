import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AnthropicWriter } from '../src/stream.js';

class FakeResponse extends EventEmitter {
  constructor() { super(); this.frames = []; this.ended = false; }
  write(value) { this.frames.push(value); return true; }
  end(value = '') { if (value) this.frames.push(value); this.ended = true; }
}

function eventsFor(res) {
  return res.frames.flatMap((frame) => frame.trim().split('\n\n')).filter(Boolean).map((frame) => {
    const data = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
    return data ? JSON.parse(data) : null;
  }).filter(Boolean);
}

test('Anthropic writer assigns unique monotonic indices to multiple tool blocks and following text', () => {
  const res = new FakeResponse();
  const writer = new AnthropicWriter(res, { model: 'm', id: 'msg_test' });
  writer.toolStart('first', 'call_1', 'one');
  writer.toolArgs('first', '{"x":1}');
  writer.toolStart('second', 'call_2', 'two');
  writer.toolArgs('second', '{"y":2}');
  writer.text('after tools');
  writer.finish('tool_calls', 4, 3);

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

test('Anthropic writer assigns a fresh index when text precedes a tool call', () => {
  const res = new FakeResponse();
  const writer = new AnthropicWriter(res, { model: 'm', id: 'msg_test' });
  writer.text('before');
  writer.toolStart('tool', 'call_1', 'one');
  writer.finish('tool_calls', 1, 1);
  const starts = eventsFor(res).filter((event) => event.type === 'content_block_start');
  assert.deepEqual(starts.map((event) => event.index), [0, 1]);
});
