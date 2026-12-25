import test from 'node:test';
import assert from 'node:assert/strict';
import { readSseFrames, readSseFrameBatches, readProtocolSse, decodeSseFrame } from '../src/sse.js';

async function* chunks(values) { for (const value of values) yield Buffer.from(value); }

test('SSE framing handles delimiters split across chunks and rejects an oversized pending frame', async () => {
  const output = [];
  for await (const frame of readSseFrames(chunks(['data: {"x":', '1}\r', '\n\r', '\ndata: [DONE]\n\n']))) if (frame.trim()) output.push(frame);
  assert.deepEqual(output, ['data: {"x":1}', 'data: [DONE]']);
  await assert.rejects(async () => {
    for await (const _frame of readSseFrames(chunks(['data: ', 'x'.repeat(128)]), 64)) { /* consume */ }
  }, /exceeded 64 bytes/);
});

test('production frame batches preserve frames while yielding once per upstream chunk', async () => {
  const payload = Buffer.from(Array.from({ length: 500 }, (_, index) => `data: ${JSON.stringify({ index })}\n\n`).join(''));
  const batches = [];
  for await (const batch of readSseFrameBatches(chunks([payload]))) batches.push(batch);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 500);
  assert.equal(JSON.parse(decodeSseFrame(batches[0][499]).data).index, 499);
});

test('SSE reader handles multiline data, split CRLF boundaries, and long valid sequences', async () => {
  const frames = [];
  const first = 'event: message_start\r\ndata: {"type":"message_start",\r\ndata: "ok"}\r\n\r';
  async function* body() {
    yield Buffer.from(first);
    yield Buffer.from('\n');
    for (let i = 0; i < 1000; i += 1) yield Buffer.from(`data: ${i}\n\n`);
  }
  for await (const frame of readSseFrames(body())) frames.push(frame);
  assert.equal(decodeSseFrame(frames[0]).event, 'message_start');
  assert.equal(decodeSseFrame(frames[0]).data, '{"type":"message_start",\n"ok"}');
  assert.equal(frames.length, 1001);
  assert.equal(frames.at(-1), 'data: 999');
});

test('protocol SSE readers require terminal events and surface in-band errors', async () => {
  await assert.rejects(async () => {
    for await (const _frame of readProtocolSse(chunks(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']), 'openai')) { /* consume */ }
  }, /without a terminal event/);
  await assert.rejects(async () => {
    for await (const _frame of readProtocolSse(chunks(['data: {"error":{"message":"bad"}}\n\n']), 'openai')) { /* consume */ }
  }, /bad/);
});

test('frame limit counts UTF-8 content but not a split delimiter, including bare CR', async () => {
  for (const separator of ['\r\n\r\n', '\n\n', '\r\r', '\r\n\n', '\n\r\n']) {
    const input = Buffer.from(`中文${separator}✅${separator}`);
    const output = [];
    for await (const frame of readSseFrames(Array.from(input, b => Buffer.from([b])), 6)) output.push(frame);
    assert.deepEqual(output, ['中文', '✅']);
  }
  await assert.rejects(async () => {
    for await (const frame of readSseFrames(chunks(['中文', 'a\n\n']), 6)) assert.fail(frame);
  }, /exceeded 6 bytes/);
});
