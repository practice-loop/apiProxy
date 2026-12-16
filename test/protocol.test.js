import test from 'node:test';
import assert from 'node:assert/strict';
import { chatRequestToResponses, chatRequestToAnthropic, anthropicToChatCompletion, responsesToChatCompletion, parseResponsesSse } from '../src/protocol.js';
import { adaptRequest } from '../src/adapt.js';

test('all five reasoning effort levels stay intact across OpenAI, Responses and Anthropic adapters', () => {
  const budgets = { low: 1024, medium: 4096, high: 8192 };
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const responses = adaptRequest({ protocol: 'responses', upstream_model: 'provider-model' }, {
      model: 'public-model', messages: [{ role: 'user', content: 'think' }], reasoning_effort: effort
    }, 'openai');
    assert.equal(responses.reasoning.effort, effort);

    const anthropicFromChat = adaptRequest({ protocol: 'anthropic', upstream_model: 'provider-model' }, {
      model: 'public-model', messages: [{ role: 'user', content: 'think' }], max_tokens: 20000, reasoning_effort: effort
    }, 'openai');
    if (budgets[effort]) assert.equal(anthropicFromChat.thinking.budget_tokens, budgets[effort]);
    else assert.equal(anthropicFromChat.output_config.effort, effort);

    const anthropic = adaptRequest({ protocol: 'anthropic', upstream_model: 'provider-model' }, {
      model: 'public-model', input: 'think', max_output_tokens: 20000, reasoning: { effort }
    }, 'responses');
    if (budgets[effort]) assert.equal(anthropic.thinking.budget_tokens, budgets[effort]);
    else assert.equal(anthropic.output_config.effort, effort);

    const chat = adaptRequest({ protocol: 'openai', upstream_model: 'provider-model' }, {
      model: 'public-model', input: 'think', reasoning: { effort }
    }, 'responses');
    assert.equal(chat.reasoning_effort, effort);
    assert.equal(chat.reasoning.effort, effort);

    const fromAnthropic = adaptRequest({ protocol: 'responses', upstream_model: 'provider-model' }, {
      model: 'public-model', max_tokens: 20000, output_config: { effort }, messages: [{ role: 'user', content: 'think' }]
    }, 'anthropic');
    assert.equal(fromAnthropic.reasoning.effort, effort);
  }
});

test('cross-protocol conversion rejects unknown reasoning effort before sending upstream', () => {
  assert.throws(() => adaptRequest({ protocol: 'openai' }, {
    model: 'm', input: 'think', reasoning: { effort: 'none' }
  }, 'responses'), /reasoning\.effort does not support 'none'/);
  assert.throws(() => adaptRequest({ protocol: 'responses' }, {
    model: 'm', messages: [{ role: 'user', content: 'think' }], reasoning_effort: 'ultra'
  }, 'openai'), /reasoning_effort does not support 'ultra'/);
});

test('Responses-only behavior flags reject cross-protocol conversion explicitly', () => {
  for (const field of ['include', 'max_tool_calls', 'truncation', 'background', 'store', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'service_tier', 'metadata']) {
    assert.throws(() => adaptRequest({ protocol: 'openai', upstream_model: 'm' }, { model: 'm', input: 'hello', [field]: field === 'include' ? ['reasoning.encrypted_content'] : true }, 'responses'), new RegExp(`Responses option ${field}`));
  }
});
test('maps chat messages and scalar options to a Responses request', () => {
  const result = chatRequestToResponses({
    model: 'example-model',
    messages: [{ role: 'system', content: 'Be concise' }, { role: 'user', content: 'Hello' }],
    max_completion_tokens: 32,
    temperature: 0.2,
    reasoning_effort: 'low'
  });
  assert.equal(result.model, 'example-model');
  assert.equal(result.input[0].role, 'system');
  assert.equal(result.input[1].content, 'Hello');
  assert.equal(result.max_output_tokens, 32);
  assert.equal(result.temperature, 0.2);
  assert.deepEqual(result.reasoning, { effort: 'low', summary: 'auto' });
  assert.equal(result.store, false);
});

test('maps Chat JSON-object mode to Anthropic structured output', () => {
  const request = chatRequestToAnthropic({ model: 'm', messages: [{ role: 'user', content: 'json' }], max_tokens: 256, response_format: { type: 'json_object' } });
  assert.deepEqual(request.output_config.format, { type: 'json_schema', schema: { type: 'object' } });
});

test('keeps reasoning-only Anthropic assistant history', async () => {
  const { anthropicRequestToChat } = await import('../src/translate.js');
  const result = anthropicRequestToChat({ model: 'm', max_tokens: 64, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning', signature: 'sig' }] }, { role: 'user', content: 'continue' }] });
  assert.equal(result.messages[0].reasoning_content, 'private reasoning');
  assert.equal(result.messages.length, 2);
});

test('Anthropic cached input is included in Chat token totals', () => {
  const completion = anthropicToChatCompletion({ id: 'msg_cache', model: 'm', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 500, output_tokens: 20 } });
  assert.equal(completion.usage.prompt_tokens, 1510);
  assert.equal(completion.usage.total_tokens, 1530);
  assert.equal(completion.usage.prompt_tokens_details.cached_tokens, 1000);
});
test('maps function tools and tool-call history to Responses items', () => {
  const result = chatRequestToResponses({
    model: 'example-model',
    messages: [
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Shanghai"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' }
    ],
    tools: [{ type: 'function', function: { name: 'weather', description: 'Get weather', parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'weather' } }
  });
  assert.deepEqual(result.input.map((item) => item.type), ['function_call', 'function_call_output']);
  assert.equal(result.input[0].call_id, 'call_1');
  assert.equal(result.input[1].output, 'sunny');
  assert.equal(result.tools[0].name, 'weather');
  assert.deepEqual(result.tool_choice, { type: 'function', name: 'weather' });
});

test('maps multimodal image and JSON format fields', () => {
  const result = chatRequestToResponses({
    model: 'example-model',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image_url', image_url: { url: 'https://example.test/image.png', detail: 'low' } }] }],
    response_format: { type: 'json_object' }
  });
  assert.deepEqual(result.input[0].content[1], { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' });
  assert.deepEqual(result.text, { format: { type: 'json_object' } });
});

test('rejects unsupported choices rather than silently losing them', () => {
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [], n: 2 }), /n other than 1/);
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [{ role: 'user', content: 'hi' }], logprobs: true }), /logprobs/);
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [{ role: 'alien', content: 'hi' }] }), /message role/);
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [{ role: 'function', name: 'legacy', content: 'x' }] }), /legacy function-role/);
  assert.throws(() => chatRequestToResponses({ model: 'x', messages: [], response_format: { type: 'xml' } }), /response_format type/);
});

test('maps Responses output, tool calls and usage to Chat Completions', () => {
  const result = responsesToChatCompletion({
    id: 'resp_123', created_at: 10, model: 'example-model', status: 'completed',
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'Hello' }] },
      { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Shanghai"}' }
    ],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } }
  });
  assert.equal(result.id, 'chatcmpl-123');
  assert.equal(result.choices[0].message.content, 'Hello');
  assert.equal(result.choices[0].message.tool_calls[0].function.name, 'weather');
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.usage.prompt_tokens, 10);
  assert.equal(result.usage.prompt_tokens_details.cached_tokens, 2);
});

test('maps JSON schema response format and keeps Chat-only stream options out of upstream payload', () => {
  const result = chatRequestToResponses({
    model: 'example-model', messages: [{ role: 'user', content: 'json please' }], stream: true,
    stream_options: { include_usage: true },
    response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: { type: 'object' } } }
  });
  assert.deepEqual(result.text.format, { type: 'json_schema', name: 'answer', strict: true, schema: { type: 'object' } });
  assert.equal('stream_options' in result, false);
});

test('rejects Chat fields that have no Responses equivalent instead of dropping them', () => {
  for (const field of ['stop', 'seed', 'frequency_penalty', 'presence_penalty', 'logit_bias']) {
    assert.throws(() => chatRequestToResponses({ model: 'x', messages: [], [field]: field === 'stop' ? ['END'] : 0 }), new RegExp(field));
  }
});

test('maps refusal and incomplete content-filter response states', () => {
  const result = responsesToChatCompletion({
    id: 'resp_filter', status: 'incomplete', incomplete_details: { reason: 'content_filter' },
    output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }]
  });
  assert.equal(result.choices[0].message.refusal, 'No.');
  assert.equal(result.choices[0].finish_reason, 'content_filter');
});

test('converts Chat Completions requests and Anthropic Messages responses', () => {
  const request = chatRequestToAnthropic({
    model: 'claude-sonnet', max_tokens: 90,
    messages: [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' }
    ],
    tools: [{ type: 'function', function: { name: 'weather', description: 'Lookup weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
    tool_choice: { type: 'function', function: { name: 'weather' } }
  });
  assert.equal(request.system, 'System prompt');
  assert.equal(request.max_tokens, 90);
  assert.deepEqual(request.messages[1].content[0], { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } });
  assert.deepEqual(request.messages[2].content[0], { type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' });
  assert.equal(request.tools[0].input_schema.type, 'object');
  assert.deepEqual(request.tool_choice, { type: 'tool', name: 'weather' });
  const completion = anthropicToChatCompletion({
    id: 'msg_123', model: 'claude-sonnet', stop_reason: 'tool_use',
    content: [{ type: 'text', text: 'Calling tool' }, { type: 'tool_use', id: 'call_2', name: 'weather', input: { city: 'Paris' } }],
    usage: { input_tokens: 11, output_tokens: 5 }
  }, 'public-model');
  assert.equal(completion.model, 'claude-sonnet');
  assert.equal(completion.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(completion.choices[0].message.tool_calls[0].function, { name: 'weather', arguments: '{"city":"Paris"}' });
  assert.equal(completion.usage.total_tokens, 16);
});

test('forwards xhigh and max reasoning effort to Anthropic output_config', () => {
  for (const effort of ['xhigh', 'max']) {
    const result = chatRequestToAnthropic({
      model: 'claude-opus',
      messages: [{ role: 'user', content: 'Think carefully' }],
      max_tokens: 2048,
      reasoning_effort: effort,
      output_config: { effort: 'high', format: { type: 'json_schema' } }
    });
    assert.deepEqual(result.output_config, { effort, format: { type: 'json_schema' } });
    assert.equal(result.thinking, undefined);
  }
});

test('rejects unsupported Anthropic reasoning effort rather than silently dropping it', () => {
  assert.throws(() => chatRequestToAnthropic({
    model: 'claude', messages: [], reasoning_effort: 'none'
  }), /does not support 'none'/);
});

test('parses complete SSE frames and retains partial frame', () => {
  const result = parseResponsesSse('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi"}\n\npartial');
  assert.equal(result.events[0].delta, 'Hi');
  assert.equal(result.rest, 'partial');
});
