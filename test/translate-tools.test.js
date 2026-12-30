import test from 'node:test';
import assert from 'node:assert/strict';
import { chatToAnthropicMessage } from '../src/translate.js';

test('Chat tool calls convert to Anthropic tool_use blocks', () => {
  const result = chatToAnthropicMessage({
    choices: [{
      message: {
        tool_calls: [
          { id: 'call_valid', function: { name: 'lookup', arguments: '{"city":"Tokyo"}' } },
          { id: 'call_raw', function: { name: 'lookup', arguments: '{invalid' } }
        ]
      },
      finish_reason: 'tool_calls'
    }]
  }, 'm');

  assert.deepEqual(result.content, [
    { type: 'tool_use', id: 'call_valid', name: 'lookup', input: { city: 'Tokyo' } },
    { type: 'tool_use', id: 'call_raw', name: 'lookup', input: { raw: '{invalid' } }
  ]);
  assert.equal(result.stop_reason, 'tool_use');
});