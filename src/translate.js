// Protocol translation for inbound OpenAI Chat, OpenAI Responses and Anthropic Messages.
// Chat Completions is the internal pivot format.
import { UnsupportedFeatureError, assertReasoningEffort } from './protocol.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function textOfBlocks(blocks, label) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) throw new UnsupportedFeatureError(`${label} format`);
  const texts = [];
  for (const block of blocks) {
    if (block?.type !== 'text') throw new UnsupportedFeatureError(`${label} block ${block?.type}`);
    texts.push(block.text ?? '');
  }
  return texts.join('\n');
}

function imageUrl(source) {
  if (!isObject(source)) throw new UnsupportedFeatureError('image source');
  if (source.type === 'base64') {
    if (typeof source.media_type !== 'string' || typeof source.data !== 'string') throw new UnsupportedFeatureError('base64 image fields');
    return `data:${source.media_type};base64,${source.data}`;
  }
  if (source.type === 'url' && typeof source.url === 'string') return source.url;
  throw new UnsupportedFeatureError(`image source ${source.type}`);
}

function toolResultText(content) {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block?.type !== 'text') throw new UnsupportedFeatureError(`tool_result block ${block?.type}`);
      parts.push(block.text ?? '');
    }
    return parts.join('\n');
  }
  return JSON.stringify(content);
}

// ---------- Anthropic Messages request -> Chat Completions request ----------
export function anthropicRequestToChat(body) {
  if (!isObject(body)) throw new UnsupportedFeatureError('request body format');
  if (typeof body.model !== 'string' || !body.model) throw new UnsupportedFeatureError('model is required');
  if (!Array.isArray(body.messages)) throw new UnsupportedFeatureError('messages[] is required');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new UnsupportedFeatureError('stream must be a boolean');

  const messages = [];
  if (body.system !== undefined && body.system !== null) {
    const system = textOfBlocks(body.system, 'system');
    if (system) messages.push({ role: 'system', content: system });
  }

  for (const message of body.messages) {
    if (!isObject(message) || !['user', 'assistant'].includes(message.role)) throw new UnsupportedFeatureError('message role');
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) throw new UnsupportedFeatureError('message content format');

    if (message.role === 'assistant') {
      const texts = [];
      const toolCalls = [];
      const thinking = [];
      for (const block of message.content) {
        if (block?.type === 'text') texts.push(block.text ?? '');
        else if (block?.type === 'tool_use') {
          if (!block.id || !block.name) throw new UnsupportedFeatureError('tool_use format');
          toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } });
        } else if (block?.type === 'thinking') thinking.push(block.thinking ?? '');
        else if (block?.type === 'redacted_thinking') thinking.push('');
        else throw new UnsupportedFeatureError(`assistant content block ${block?.type}`);
      }
      const entry = { role: 'assistant', content: texts.length ? texts.join('') : null };
      if (thinking.length) entry.reasoning_content = thinking.join('');
      if (toolCalls.length) entry.tool_calls = toolCalls;
      if (entry.content !== null || entry.tool_calls || entry.reasoning_content) messages.push(entry);
      continue;
    }

    const parts = [];
    for (const block of message.content) {
      if (block?.type === 'text') parts.push({ type: 'text', text: block.text ?? '' });
      else if (block?.type === 'image') parts.push({ type: 'image_url', image_url: { url: imageUrl(block.source) } });
      else if (block?.type === 'tool_result') {
        if (!block.tool_use_id) throw new UnsupportedFeatureError('tool_result without tool_use_id');
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolResultText(block.content) });
      } else if (block?.type === 'document') throw new UnsupportedFeatureError('document content block');
      else throw new UnsupportedFeatureError(`user content block ${block?.type}`);
    }
    if (parts.length) {
      const onlyText = parts.length === 1 && parts[0].type === 'text';
      messages.push({ role: 'user', content: onlyText ? parts[0].text : parts });
    }
  }

  const chat = { model: body.model, messages, max_tokens: body.max_tokens ?? 1024 };
  if (body.temperature !== undefined) chat.temperature = body.temperature;
  if (body.top_p !== undefined) chat.top_p = body.top_p;
  if (body.stop_sequences !== undefined) chat.stop = body.stop_sequences;
  if (body.thinking && typeof body.thinking === 'object') {
    const budget = Number.isInteger(body.thinking.budget_tokens) ? body.thinking.budget_tokens : null;
    if (budget) chat.reasoning_effort = budget >= 16384 ? 'high' : budget >= 4096 ? 'medium' : 'low';
    chat.thinking = body.thinking;
  }
  if (body.output_config?.effort !== undefined) {
    assertReasoningEffort(body.output_config.effort, 'Anthropic output_config.effort');
    chat.reasoning_effort = body.output_config.effort;
  }
  if (body.stream !== undefined) chat.stream = body.stream;
  if (body.metadata?.user_id) chat.user = body.metadata.user_id;
  if (Array.isArray(body.tools) && body.tools.length) {
    chat.tools = body.tools.map((tool) => {
      if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name) throw new UnsupportedFeatureError('tool format');
      return { type: 'function', function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.input_schema ?? { type: 'object', properties: {} } } };
    });
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (choice?.type === 'auto') chat.tool_choice = 'auto';
    else if (choice?.type === 'any') chat.tool_choice = 'required';
    else if (choice?.type === 'none') chat.tool_choice = 'none';
    else if (choice?.type === 'tool' && choice.name) chat.tool_choice = { type: 'function', function: { name: choice.name } };
    else throw new UnsupportedFeatureError('tool_choice format');
  }
  return chat;
}

// ---------- OpenAI Responses request -> Chat Completions request ----------
function responsesContentToChat(content, role) {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return null;
  if (!Array.isArray(content)) throw new UnsupportedFeatureError('input content format');
  const parts = [];
  for (const part of content) {
    if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') parts.push({ type: 'text', text: part.text ?? '' });
    else if (part?.type === 'input_image') {
      if (role !== 'user') throw new UnsupportedFeatureError('image in non-user input');
      const url = part.image_url ?? part.url;
      if (!url) throw new UnsupportedFeatureError('input_image without image_url');
      parts.push({ type: 'image_url', image_url: { url } });
    } else throw new UnsupportedFeatureError(`input content part ${part?.type}`);
  }
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts.length ? parts : null;
}

export function responsesRequestToChat(body) {
  if (!isObject(body)) throw new UnsupportedFeatureError('request body format');
  if (typeof body.model !== 'string' || !body.model) throw new UnsupportedFeatureError('model is required');
  if (body.input === undefined) throw new UnsupportedFeatureError('input is required');

  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions) messages.push({ role: 'system', content: body.instructions });

  const pushInputMessage = (role, content) => {
    if (content === null || content === undefined) return;
    messages.push({ role: role === 'developer' ? 'system' : role, content });
  };

  if (typeof body.input === 'string') pushInputMessage('user', body.input);
  else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isObject(item)) throw new UnsupportedFeatureError('input item format');
      if (item.type === 'function_call') {
        if (!item.call_id || !item.name) throw new UnsupportedFeatureError('function_call format');
        const last = messages[messages.length - 1];
        const call = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '{}' } };
        if (last?.role === 'assistant') (last.tool_calls ??= []).push(call);
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      } else if (item.type === 'function_call_output') {
        if (!item.call_id) throw new UnsupportedFeatureError('function_call_output without call_id');
        messages.push({ role: 'tool', tool_call_id: item.call_id, content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '') });
      } else if (item.type === 'reasoning') {
        const text = (item.summary ?? []).map((part) => part.text ?? '').join('');
        if (text) {
          const last = messages[messages.length - 1];
          if (last?.role === 'assistant') last.reasoning_content = `${last.reasoning_content ?? ''}${text}`;
          else messages.push({ role: 'assistant', content: null, reasoning_content: text });
        }
      } else if (item.role) {
        pushInputMessage(item.role, responsesContentToChat(item.content, item.role));
      } else throw new UnsupportedFeatureError(`input item ${item.type}`);
    }
  } else throw new UnsupportedFeatureError('input format');

  const chat = { model: body.model, messages };
  if (body.max_output_tokens !== undefined) chat.max_tokens = body.max_output_tokens;
  for (const key of ['temperature', 'top_p', 'user', 'parallel_tool_calls']) if (body[key] !== undefined) chat[key] = body[key];
  if (body.stream !== undefined) chat.stream = Boolean(body.stream);
  if (body.reasoning?.effort !== undefined) {
    assertReasoningEffort(body.reasoning.effort, 'Responses reasoning.effort');
    chat.reasoning_effort = body.reasoning.effort;
  }
  if (body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)) chat.reasoning = { ...body.reasoning };
  if (Array.isArray(body.tools) && body.tools.length) {
    chat.tools = body.tools.map((tool) => {
      if (tool?.type !== 'function' || typeof tool.name !== 'string' || !tool.name) throw new UnsupportedFeatureError('tool format');
      return { type: 'function', function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.parameters ?? { type: 'object', properties: {} } } };
    });
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (typeof choice === 'string') chat.tool_choice = choice;
    else if (choice?.type === 'function' && choice.name) chat.tool_choice = { type: 'function', function: { name: choice.name } };
    else throw new UnsupportedFeatureError('tool_choice format');
  }
  const format = body.text?.format;
  if (format?.type === 'json_object') chat.response_format = { type: 'json_object' };
  else if (format?.type === 'json_schema') chat.response_format = { type: 'json_schema', json_schema: { ...(format.name ? { name: format.name } : {}), ...(format.schema ? { schema: format.schema } : {}), ...(format.strict === undefined ? {} : { strict: format.strict }) } };
  else if (format && format.type !== 'text') throw new UnsupportedFeatureError(`text.format ${format.type}`);
  return chat;
}

// ---------- Chat Completions -> Anthropic Messages ----------
export function chatToAnthropicMessage(completion, model) {
  const choice = completion?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const content = [];
  const thinking = message.reasoning_content ?? message.reasoning;
  if (typeof thinking === 'string' && thinking) content.push({ type: 'thinking', thinking, signature: message.thinking_signature ?? '' });
  if (typeof message.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
  else if (Array.isArray(message.content)) {
    for (const part of message.content) if (part?.type === 'text' && part.text) content.push({ type: 'text', text: part.text });
  }
  const refusal = typeof message.refusal === 'string' ? message.refusal : '';
  if (refusal) content.push({ type: 'text', text: refusal });
  for (const call of message.tool_calls ?? []) {
    try { input = JSON.parse(call.function?.arguments ?? '{}'); } catch { input = { raw: call.function?.arguments ?? '' }; }
    content.push({ type: 'tool_use', id: call.id, name: call.function?.name ?? 'tool', input });
  }
  const finish = choice.finish_reason;
  const stopReason = message.tool_calls?.length ? 'tool_use' : refusal ? 'refusal' : finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : 'end_turn';
  const usage = completion?.usage ?? {};
  return {
    id: String(completion?.id ?? 'msg_gateway').startsWith('msg_') ? completion.id : `msg_${String(completion?.id ?? 'gateway').replace(/^chatcmpl-/, '')}`,
    type: 'message', role: 'assistant', model: model ?? completion?.model ?? 'unknown',
    content: content.length ? content : [{ type: 'text', text: '' }],
    stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0 }
  };
}

// ---------- Chat Completions -> OpenAI Responses object ----------
export function chatToResponsesObject(completion, model) {
  const choice = completion?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const id = `resp_${String(completion?.id ?? 'gateway').replace(/^chatcmpl-/, '')}`;
  const created = completion?.created ?? Math.floor(Date.now() / 1000);
  const output = [];
  const reasoning = message.reasoning_content ?? message.reasoning;
  if (typeof reasoning === 'string' && reasoning) output.push({ type: 'reasoning', id: `rs_${id.slice(5)}`, status: 'completed', summary: [{ type: 'summary_text', text: reasoning }] });
  let text = '';
  if (typeof message.content === 'string') text = message.content;
  else if (Array.isArray(message.content)) text = message.content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('');
  if (text) output.push({ type: 'message', id: `msg_${id.slice(5)}`, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
  const refusal = typeof message.refusal === 'string' ? message.refusal : '';
  if (refusal) output.push({ type: 'message', id: `msg_${id.slice(5)}_refusal`, status: 'completed', role: 'assistant', content: [{ type: 'refusal', refusal }] });
  for (const call of message.tool_calls ?? []) {
    output.push({ type: 'function_call', id: `fc_${call.id}`, call_id: call.id, name: call.function?.name ?? 'tool', arguments: call.function?.arguments ?? '{}', status: 'completed' });
  }
  const usage = completion?.usage ?? {};
  const status = choice.finish_reason === 'length' ? 'incomplete' : 'completed';
  return {
    id, object: 'response', created_at: created, status, model: model ?? completion?.model ?? 'unknown',
    output, parallel_tool_calls: true, tool_choice: 'auto', tools: [],
    ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : { incomplete_details: null }),
    usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0, total_tokens: usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)) }
  };
}
