import { test } from 'node:test';
import { adaptRequest } from '../src/adapt.js';
import assert from 'node:assert/strict';
import { chatRequestToResponses, responsesToChatCompletion, chatRequestToAnthropic, anthropicToChatCompletion } from '../src/protocol.js';
import { chatToAnthropicMessage, chatToResponsesObject, anthropicRequestToChat, responsesRequestToChat } from '../src/translate.js';

test('chat->responses 注入 reasoning.summary=auto（上游只回加密思考时也能拿到可读摘要）', () => {
  const r = chatRequestToResponses({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low' });
  assert.deepEqual(r.reasoning, { effort: 'low', summary: 'auto' });
});

test('chat->responses 保留客户端显式 summary', () => {
  const r = chatRequestToResponses({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning: { effort: 'high', summary: 'detailed' } });
  assert.deepEqual(r.reasoning, { effort: 'high', summary: 'detailed' });
});

test('未请求 reasoning 时不注入', () => {
  const r = chatRequestToResponses({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.reasoning, undefined);
});

test('responses 非流式 output.reasoning -> message.reasoning_content', () => {
  const c = responsesToChatCompletion({ id: 'resp_1', created_at: 1, model: 'm', output: [
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think A' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ans' }] }
  ], usage: {} });
  assert.equal(c.choices[0].message.reasoning_content, 'think A');
  assert.equal(c.choices[0].message.content, 'ans');
});

test('anthropic thinking 块 -> chat reasoning_content', () => {
  const c = anthropicToChatCompletion({ id: 'msg_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'why' }, { type: 'text', text: 'ans' }], usage: {} });
  assert.equal(c.choices[0].message.reasoning_content, 'why');
});

test('chat->anthropic 输出 thinking 块（置顶）', () => {
  const m = chatToAnthropicMessage({ id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: 'ans', reasoning_content: 'why' }, finish_reason: 'stop' }], usage: {} }, 'm');
  assert.equal(m.content[0].type, 'thinking');
  assert.equal(m.content[0].thinking, 'why');
  assert.equal(m.content[1].type, 'text');
});

test('chat->responses 输出 reasoning item', () => {
  const o = chatToResponsesObject({ id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: 'ans', reasoning_content: 'why' }, finish_reason: 'stop' }], usage: {} }, 'm');
  const item = o.output.find((i) => i.type === 'reasoning');
  assert.equal(item.summary[0].text, 'why');
});

test('anthropic 入站 assistant thinking 块保留为 reasoning_content', () => {
  const c = anthropicRequestToChat({ model: 'm', max_tokens: 100, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'kept' }, { type: 'text', text: 'ans' }] }] });
  assert.equal(c.messages[0].reasoning_content, 'kept');
});

test('responses 入站 input reasoning item 保留', () => {
  const c = responsesRequestToChat({ model: 'm', input: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'hist' }] }, { role: 'user', content: 'hi' }] });
  assert.equal(c.messages[0].reasoning_content, 'hist');
});

test('Chat-to-Anthropic refuses reasoning budgets above an explicit token cap', () => {
  assert.throws(() => chatRequestToAnthropic({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, reasoning_effort: 'high' }), /reasoning budget must be smaller/);
  const automatic = chatRequestToAnthropic({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' });
  assert.equal(automatic.thinking.budget_tokens, 8192);
  assert.equal(automatic.max_tokens, 8193);
});

test('Anthropic xhigh/max effort maps to OpenAI reasoning_effort without downgrading', () => {
  for (const effort of ['xhigh', 'max']) {
    const chat = anthropicRequestToChat({
      model: 'claude-opus', max_tokens: 2048,
      output_config: { effort },
      messages: [{ role: 'user', content: 'think' }]
    });
    assert.equal(chat.reasoning_effort, effort);
    const responses = chatRequestToResponses(chat);
    assert.equal(responses.reasoning.effort, effort);
  }
});

const messages = [{ role: 'user', content: 'hello' }];
const convert = (source, protocol, params) => adaptRequest({ protocol, upstream_model: 'native' }, {
  model: 'alias', ...(source === 'responses' ? { input: 'hello' } : { messages }), ...params
}, source);

test('budget thresholds match both directions; explicit Anthropic effort wins', () => {
  for (const [budget_tokens, effort] of [[1024, 'low'], [4095, 'low'], [4096, 'medium'], [8191, 'medium'], [8192, 'high'], [16384, 'high']]) {
    const settings = { max_tokens: 20000, thinking: { type: 'enabled', budget_tokens } };
    assert.equal(convert('anthropic', 'openai', settings).reasoning_effort, effort, String(budget_tokens));
    assert.equal(convert('anthropic', 'responses', settings).reasoning.effort, effort);
    assert.equal(convert('anthropic', 'openai', { ...settings, output_config: { effort: 'max' } }).reasoning_effort, 'max');
  }
});

test('all existing effort levels survive Chat and Responses conversion via Anthropic', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    for (const stream of [false, true]) {
      const chat = convert('openai', 'anthropic', { reasoning_effort: effort, stream });
      const responses = convert('responses', 'anthropic', { reasoning: { effort }, stream });
      assert.deepEqual(responses, chat);
      const back = convert('anthropic', 'openai', chat);
      assert.equal(back.reasoning_effort, effort);
      assert.equal(back.stream, stream);
      assert.equal('thinking' in back, false);
      assert.equal('output_config' in back, false);
      assert.equal(convert('anthropic', 'responses', chat).reasoning.effort, effort);
    }
  }
});

test('a Chat destination receives one effort field, not a Responses options object', () => {
  const reasoning = { effort: 'xhigh', summary: 'auto' };
  const result = convert('responses', 'openai', { reasoning });
  assert.equal(result.reasoning_effort, 'xhigh');
  assert.equal('reasoning' in result, false);
  for (const protocol of ['raw', 'responses']) assert.deepEqual(convert('responses', protocol, { reasoning }).reasoning, reasoning);
});

test('disabled reasoning does not silently enable a budget or request a summary', () => {
  const thinking = { type: 'disabled' };
  assert.equal(convert('anthropic', 'openai', { thinking }).reasoning_effort, 'none');
  assert.deepEqual(convert('anthropic', 'responses', { thinking }).reasoning, { effort: 'none' });
  assert.deepEqual(convert('openai', 'responses', { reasoning_effort: 'none' }).reasoning, { effort: 'none' });
  assert.deepEqual(convert('openai', 'anthropic', { thinking }).thinking, thinking);
  assert.throws(() => convert('openai', 'anthropic', { thinking, reasoning_effort: 'high' }), /disabled/);
});

test('explicit adaptive thinking uses output_config, preserves format, and never invents a budget', () => {
  const thinking = { type: 'adaptive', display: 'summarized' };
  const format = { type: 'json_schema', schema: { type: 'object' } };
  const request = convert('openai', 'anthropic', { thinking, max_tokens: 2048, reasoning_effort: 'high', output_config: { format } });
  assert.deepEqual(request.thinking, thinking);
  assert.deepEqual(request.output_config, { format, effort: 'high' });
  assert.deepEqual(convert('openai', 'anthropic', { thinking }).thinking, thinking);
  assert.equal(convert('anthropic', 'openai', { thinking, output_config: { effort: 'low' } }).reasoning_effort, 'low');
});

test('catalog accepts only explicitly advertised effort values and supported defaults', async () => {
  const { readModelEfforts } = await import('../src/model-catalog.js');
  assert.deepEqual(readModelEfforts({ supported_reasoning_efforts: ['max', 'high', 'xhigh', 'max', 'unknown'], default_reasoning_effort: 'max' }), {
    levels: ['high', 'xhigh', 'max'], preferred: 'max'
  });
  assert.deepEqual(readModelEfforts({ thinkingLevelMap: { high: 'high', xhigh: null, max: 'max' }, default_reasoning_level: 'xhigh' }), {
    levels: ['high', 'max'], preferred: null
  });
  assert.equal(readModelEfforts({ reasoning: true }), null);
  assert.equal(readModelEfforts({ reasoning: false, supported_reasoning_efforts: ['max'] }), null);
  assert.equal(readModelEfforts({ capabilities: { effort: { supported: false, max: { supported: true } } } }), null);
});
