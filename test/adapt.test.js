import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptRequest } from '../src/adapt.js';

test('same-protocol requests preserve provider options and nested metadata', () => {
  const input = { model: 'public', input: [{ role: 'user', content: 'hi' }], previous_response_id: 'resp_prev', store: true, metadata: { trace: 'x' }, service_tier: 'priority' };
  const result = adaptRequest({ protocol: 'responses', upstream_model: 'provider-model' }, input, 'responses');
  assert.deepEqual(result, { ...input, model: 'provider-model' });
});

test('same-protocol Anthropic keeps thinking signatures and cache directives intact', () => {
  const input = { model: 'public', max_tokens: 50, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'reason', signature: 'sig' }, { type: 'text', text: 'answer', cache_control: { type: 'ephemeral' } }] }], top_k: 4, metadata: { user_id: 'u' } };
  const result = adaptRequest({ protocol: 'anthropic', upstream_model: 'claude' }, input, 'anthropic');
  assert.deepEqual(result.messages[0].content[0], input.messages[0].content[0]);
  assert.deepEqual(result.messages[0].content[1], input.messages[0].content[1]);
  assert.equal(result.top_k, 4);
  assert.deepEqual(result.metadata, input.metadata);
});

test('cross-protocol Chat to Anthropic maps xhigh and max to output_config.effort', () => {
  for (const effort of ['xhigh', 'max']) {
    const result = adaptRequest(
      { protocol: 'anthropic', upstream_model: 'claude-opus' },
      { model: 'public', messages: [{ role: 'user', content: 'hello' }], reasoning_effort: effort },
      'openai'
    );
    assert.equal(result.model, 'claude-opus');
    assert.deepEqual(result.output_config, { effort });
  }
});

test('cross-protocol Responses conversation state is explicitly rejected', () => {
  assert.throws(() => adaptRequest({ protocol: 'openai', upstream_model: 'model' }, { model: 'public', previous_response_id: 'resp_1' }, 'responses'), /conversation state/);
});
