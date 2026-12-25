export class UnsupportedFeatureError extends Error {
  constructor(feature) { super(`Unsupported feature: ${feature}`); this.name = 'UnsupportedFeatureError'; this.feature = feature; }
}
// One table for both directions: a gateway-generated budget must round-trip.
const thinkingBudgets = Object.freeze({ low: 1024, medium: 4096, high: 8192 });
export function effortForBudget(tokens) {
  if (!Number.isInteger(tokens) || tokens < 1) throw new UnsupportedFeatureError('thinking.budget_tokens must be a positive integer');
  return tokens >= thinkingBudgets.high ? 'high' : tokens >= thinkingBudgets.medium ? 'medium' : 'low';
}

function mapContent(content, role) {
  if (typeof content === 'string' || content == null) return content ?? '';
  if (!Array.isArray(content)) throw new UnsupportedFeatureError('message content format');
  return content.map((part) => {
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text ?? '' };
    if (part.type === 'image_url' || part.type === 'input_image') {
      if (role !== 'user') throw new UnsupportedFeatureError('images in non-user messages');
      const url = part.image_url?.url ?? part.image_url;
      if (!url) throw new UnsupportedFeatureError('image_url without a URL');
      return { type: 'input_image', image_url: url, ...(part.image_url?.detail ? { detail: part.image_url.detail } : {}) };
    }
    throw new UnsupportedFeatureError(`message content part ${part.type}`);
  });
}
function mapTools(tools) {
  if (!tools) return undefined;
  if (!Array.isArray(tools)) throw new UnsupportedFeatureError('tools format');
  return tools.map((tool) => {
    if (tool.type === 'function' && tool.function) {
      const fn = tool.function;
      return { type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters ?? { type: 'object', properties: {} }, ...(fn.strict === undefined ? {} : { strict: fn.strict }) };
    }
    if (tool.type === 'function' && tool.name) return tool;
    throw new UnsupportedFeatureError(`tool type ${tool.type}`);
  });
}
function mapToolChoice(choice) {
  if (choice === undefined || typeof choice === 'string') return choice;
  const name = choice.function?.name ?? choice.name;
  if (!name) throw new UnsupportedFeatureError('tool_choice format');
  return { type: 'function', name };
}
export function chatRequestToResponses(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnsupportedFeatureError('request body format');
  if (!body.model || typeof body.model !== 'string' || !Array.isArray(body.messages)) throw new UnsupportedFeatureError('model and messages[] are required');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new UnsupportedFeatureError('stream must be a boolean');
  if (body.n !== undefined && body.n !== 1) throw new UnsupportedFeatureError('n other than 1');
  if (body.functions !== undefined || body.function_call !== undefined) throw new UnsupportedFeatureError('legacy functions/function_call');
  const unsupported = ['logprobs', 'top_logprobs', 'logit_bias', 'stop', 'seed', 'frequency_penalty', 'presence_penalty'];
  const unsupportedField = unsupported.find((key) => body[key] !== undefined && body[key] !== false);
  if (unsupportedField) throw new UnsupportedFeatureError(unsupportedField);
  if (body.stream_options !== undefined && (typeof body.stream_options !== 'object' || body.stream_options === null || Array.isArray(body.stream_options) || (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean'))) throw new UnsupportedFeatureError('stream_options format');
  const input = [];
  for (const message of body.messages) {
    if (!message || typeof message.role !== 'string') throw new UnsupportedFeatureError('message role');
    if (message.role === 'function') throw new UnsupportedFeatureError('legacy function-role messages');
    if (message.role === 'tool') {
      if (!message.tool_call_id) throw new UnsupportedFeatureError('tool message without tool_call_id');
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '') });
      continue;
    }
    if (!['system', 'developer', 'user', 'assistant'].includes(message.role)) throw new UnsupportedFeatureError(`message role ${message.role}`);
    if (message.function_call !== undefined) throw new UnsupportedFeatureError('legacy function_call message');
    if (message.content !== null && message.content !== undefined) input.push({ type: 'message', role: message.role, content: mapContent(message.content, message.role) });
    for (const call of message.tool_calls ?? []) {
      if (call.type !== 'function' || !call.id || !call.function?.name) throw new UnsupportedFeatureError('tool_call format');
      input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments ?? '{}' });
    }
  }
  const request = { model: body.model, input, stream: Boolean(body.stream), store: false };
  for (const key of ['temperature', 'top_p', 'user', 'metadata', 'service_tier', 'prompt_cache_key']) if (body[key] !== undefined) request[key] = body[key];
  if (body.max_completion_tokens !== undefined) request.max_output_tokens = body.max_completion_tokens;
  else if (body.max_tokens !== undefined) request.max_output_tokens = body.max_tokens;
  const wantsReasoning = body.reasoning_effort !== undefined || (typeof body.reasoning === 'object' && body.reasoning !== null && !Array.isArray(body.reasoning));
  if (body.reasoning_effort !== undefined) request.reasoning = { ...(typeof body.reasoning === 'object' && body.reasoning ? body.reasoning : {}), effort: body.reasoning_effort };
  else if (typeof body.reasoning === 'object' && body.reasoning !== null && !Array.isArray(body.reasoning)) request.reasoning = { ...body.reasoning };
  // Ask for a summary only when reasoning is active and the caller did not specify one.
  if (wantsReasoning && request.reasoning.effort !== 'none' && request.reasoning.summary === undefined) request.reasoning.summary = 'auto';
  const tools = mapTools(body.tools); if (tools) request.tools = tools;
  if (body.tool_choice !== undefined) request.tool_choice = mapToolChoice(body.tool_choice);
  if (body.parallel_tool_calls !== undefined) request.parallel_tool_calls = body.parallel_tool_calls;
  if (body.response_format !== undefined && !['text', 'json_object', 'json_schema'].includes(body.response_format?.type)) throw new UnsupportedFeatureError('response_format type');
  if (body.response_format?.type === 'json_object') request.text = { format: { type: 'json_object' } };
  if (body.response_format?.type === 'json_schema') request.text = { format: { type: 'json_schema', ...(body.response_format.json_schema ?? {}) } };
  return request;
}
export function anthropicChatUsage(usage = {}) {
  const promptTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const completionTokens = usage.output_tokens ?? 0;
  const details = {};
  if (usage.cache_read_input_tokens) details.cached_tokens = usage.cache_read_input_tokens;
  if (usage.cache_creation_input_tokens) details.cache_creation_tokens = usage.cache_creation_input_tokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(Object.keys(details).length ? { prompt_tokens_details: details } : {})
  };
}
function mapUsage(usage = {}) {
  return { prompt_tokens: usage.input_tokens ?? 0, completion_tokens: usage.output_tokens ?? 0, total_tokens: usage.total_tokens ?? ((usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)), ...(usage.input_tokens_details ? { prompt_tokens_details: { cached_tokens: usage.input_tokens_details.cached_tokens ?? 0 } } : {}), ...(usage.output_tokens_details ? { completion_tokens_details: { reasoning_tokens: usage.output_tokens_details.reasoning_tokens ?? 0 } } : {}) };
}
export function responsesToChatCompletion(response, fallbackModel = 'unknown') {
  const output = response.output ?? [];
  const reasoning = output.filter((item) => item.type === 'reasoning').map((item) => (item.summary ?? []).map((part) => part.text ?? '').join('') || (item.content ?? []).map((part) => part.text ?? '').join('')).join('');
  const parts = output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []);
  const text = parts.filter((part) => part.type === 'output_text').map((part) => part.text ?? '').join('');
  const refusal = parts.find((part) => part.type === 'refusal')?.refusal;
  const toolCalls = output.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments ?? '{}' } }));
  const id = response.id ?? 'unknown';
  const reason = toolCalls.length ? 'tool_calls' : response.status === 'incomplete' ? (response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length') : 'stop';
  return { id: id.startsWith('chatcmpl-') ? id : `chatcmpl-${id.replace(/^resp_/, '')}`, object: 'chat.completion', created: response.created_at ?? Math.floor(Date.now() / 1000), model: response.model ?? fallbackModel, choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(refusal ? { refusal } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: reason }], usage: mapUsage(response.usage) };
}
export function parseResponsesSse(buffer) {
  const frames = buffer.split(/\r?\n\r?\n/); const rest = frames.pop(); const events = [];
  for (const frame of frames) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    if (!data || data === '[DONE]') continue;
    try { events.push(JSON.parse(data)); } catch { events.push({ type: 'malformed_upstream_event' }); }
  }
  return { events, rest };
}
function anthropicContent(content, role) {
  if (content == null) return [];
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) throw new UnsupportedFeatureError('Anthropic message content format');
  return content.map((part) => {
    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return { type: 'text', text: part.text ?? '' };
    if (part.type === 'image_url' || part.type === 'input_image') {
      if (role !== 'user') throw new UnsupportedFeatureError('images in non-user Anthropic messages');
      const url = part.image_url?.url ?? part.image_url;
      if (!url) throw new UnsupportedFeatureError('image_url without a URL');
      if (url.startsWith('data:')) {
        const match = url.match(/^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) throw new UnsupportedFeatureError('Anthropic base64 image data URL');
        return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
      }
      return { type: 'image', source: { type: 'url', url } };
    }
    throw new UnsupportedFeatureError(`Anthropic content part ${part.type}`);
  });
}
function anthropicTools(tools) {
  if (!tools) return undefined;
  if (!Array.isArray(tools)) throw new UnsupportedFeatureError('tools format');
  return tools.map((tool) => {
    if (tool.type !== 'function' || !tool.function?.name) throw new UnsupportedFeatureError(`Anthropic tool type ${tool.type}`);
    return { name: tool.function.name, ...(tool.function.description ? { description: tool.function.description } : {}), input_schema: tool.function.parameters ?? { type: 'object', properties: {} } };
  });
}
export function chatRequestToAnthropic(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UnsupportedFeatureError('request body format');
  if (!body.model || typeof body.model !== 'string' || !Array.isArray(body.messages)) throw new UnsupportedFeatureError('model and messages[] are required');
  if (body.n !== undefined && body.n !== 1) throw new UnsupportedFeatureError('n other than 1');
  if (body.logprobs || body.top_logprobs !== undefined || body.logit_bias || body.seed !== undefined || body.frequency_penalty !== undefined || body.presence_penalty !== undefined) throw new UnsupportedFeatureError('Chat-only generation options');
  if (body.response_format?.type === 'json_schema') throw new UnsupportedFeatureError('Anthropic JSON Schema response_format');
  if (body.response_format?.type && !['text', 'json_object'].includes(body.response_format.type)) throw new UnsupportedFeatureError('response_format type');
  const system = []; const messages = [];
  for (const message of body.messages) {
    if (!message || typeof message.role !== 'string') throw new UnsupportedFeatureError('message role');
    if (message.role === 'system' || message.role === 'developer') { const parts = anthropicContent(message.content, 'user').filter((part) => part.type === 'text').map((part) => part.text); if (parts.length) system.push(parts.join('')); continue; }
    if (message.role === 'tool') {
      if (!message.tool_call_id) throw new UnsupportedFeatureError('tool message without tool_call_id');
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '') }] }); continue;
    }
    if (!['user', 'assistant'].includes(message.role)) throw new UnsupportedFeatureError(`message role ${message.role}`);
    const content = anthropicContent(message.content, message.role);
    const thinking = message.reasoning_content ?? message.reasoning;
    if (message.role === 'assistant' && typeof thinking === 'string' && thinking) content.unshift({ type: 'thinking', thinking, signature: message.thinking_signature ?? '' });
    if (message.function_call !== undefined) throw new UnsupportedFeatureError('legacy function_call message');
    for (const call of message.tool_calls ?? []) {
      if (call.type !== 'function' || !call.id || !call.function?.name) throw new UnsupportedFeatureError('tool_call format');
      let input; try { input = JSON.parse(call.function.arguments ?? '{}'); } catch { throw new UnsupportedFeatureError('tool call arguments must be valid JSON for Anthropic'); }
      content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
    }
    if (content.length) messages.push({ role: message.role, content });
  }
  const requestedMaxTokens = body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens;
  let maxTokens = requestedMaxTokens ?? 1024;
  if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new UnsupportedFeatureError('max_tokens must be a positive integer');
  const reasoningEffort = body.reasoning_effort ?? body.reasoning?.effort;
  const mode = typeof body.thinking === 'string' ? body.thinking : body.thinking?.type;
  const adaptive = mode === 'adaptive';
  const disabled = mode === 'disabled';
  const explicitBudget = body.thinking?.budget_tokens;
  if (mode !== undefined && !['enabled', 'adaptive', 'disabled'].includes(mode)) throw new UnsupportedFeatureError('thinking.type');
  if ((adaptive || disabled) && explicitBudget !== undefined) throw new UnsupportedFeatureError(`thinking.type=${mode} conflicts with budget_tokens`);
  if (disabled && reasoningEffort !== undefined && reasoningEffort !== 'none') throw new UnsupportedFeatureError('thinking.type=disabled conflicts with reasoning effort');
  if (!disabled && reasoningEffort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(reasoningEffort)) throw new UnsupportedFeatureError(`Anthropic output_config.effort does not support '${reasoningEffort}'`);
  let budget;
  if (!adaptive && !disabled) {
    if (explicitBudget !== undefined && (!Number.isInteger(explicitBudget) || explicitBudget < thinkingBudgets.low)) throw new UnsupportedFeatureError('thinking.budget_tokens must be an integer of at least 1024');
    budget = explicitBudget ?? thinkingBudgets[reasoningEffort] ?? (mode === 'enabled' ? thinkingBudgets.medium : undefined);
  }
  if (budget && requestedMaxTokens !== undefined && budget >= maxTokens) throw new UnsupportedFeatureError('reasoning budget must be smaller than the explicit max_tokens limit');
  if (budget && requestedMaxTokens === undefined) maxTokens = Math.max(maxTokens, budget + 1);
  const request = { model: body.model, max_tokens: maxTokens, messages, stream: Boolean(body.stream) };
  if (disabled) request.thinking = { type: 'disabled' };
  else if (adaptive || budget) {
    request.thinking = adaptive ? { type: 'adaptive' } : { type: 'enabled', budget_tokens: budget };
    if (body.thinking?.display !== undefined) request.thinking.display = body.thinking.display;
  }
  const outputConfig = body.output_config && typeof body.output_config === 'object' && !Array.isArray(body.output_config) ? structuredClone(body.output_config) : {};
  if (body.response_format?.type === 'json_object' && outputConfig.format !== undefined) throw new UnsupportedFeatureError('Conflicting Anthropic output_config.format and Chat response_format');
  if (body.response_format?.type === 'json_object') outputConfig.format = { type: 'json_schema', schema: { type: 'object' } };
  if (!disabled && reasoningEffort !== undefined && (adaptive || outputConfig.effort !== undefined || reasoningEffort === 'xhigh' || reasoningEffort === 'max')) outputConfig.effort = reasoningEffort;
  if (Object.keys(outputConfig).length) request.output_config = outputConfig;
  if (system.length) request.system = system.join('\n\n');
  if (body.temperature !== undefined) request.temperature = body.temperature;
  if (body.top_p !== undefined) request.top_p = body.top_p;
  if (body.stop !== undefined) request.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  const tools = anthropicTools(body.tools); if (tools) request.tools = tools;
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (choice === 'auto') request.tool_choice = { type: 'auto' };
    else if (choice === 'none') request.tools = [];
    else if (choice === 'required') request.tool_choice = { type: 'any' };
    else { const name = choice?.function?.name ?? choice?.name; if (!name) throw new UnsupportedFeatureError('tool_choice format'); request.tool_choice = { type: 'tool', name }; }
  }
  if (body.metadata?.user_id || body.user) request.metadata = { user_id: body.metadata?.user_id ?? body.user };
  return request;
}
export function anthropicToChatCompletion(response, fallbackModel = 'unknown') {
  const blocks = response.content ?? [];
  const reasoning = blocks.filter((block) => block.type === 'thinking' || block.type === 'redacted_thinking').map((block) => block.thinking ?? '').join('');
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('');
  const toolCalls = blocks.filter((block) => block.type === 'tool_use').map((block) => ({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } }));
  const usage = anthropicChatUsage(response.usage);
  const prompt = usage.prompt_tokens; const completion = usage.completion_tokens;
  const finish = toolCalls.length ? 'tool_calls' : response.stop_reason === 'max_tokens' ? 'length' : response.stop_reason === 'refusal' ? 'content_filter' : 'stop';
  const isRefusal = finish === 'content_filter';
  return { id: response.id?.startsWith('chatcmpl-') ? response.id : `chatcmpl-${(response.id ?? 'unknown').replace(/^msg_/, '')}`, object: 'chat.completion', created: response.created_at ? Math.floor(new Date(response.created_at).getTime() / 1000) : Math.floor(Date.now() / 1000), model: response.model ?? fallbackModel, choices: [{ index: 0, message: { role: 'assistant', content: isRefusal ? null : text || null, ...(isRefusal && text ? { refusal: text } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: finish }], usage: { ...usage, total_tokens: response.usage?.total_tokens ? usage.prompt_tokens + usage.completion_tokens : usage.total_tokens } };
}
export function parseSseFrames(buffer) { const frames = buffer.split(/\r?\n\r?\n/); const rest = frames.pop(); return { frames, rest }; }
export function sseFrameData(frame) { return frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n'); }
