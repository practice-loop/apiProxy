import { chatRequestToResponses, chatRequestToAnthropic, UnsupportedFeatureError, assertReasoningEffort } from './protocol.js';
import { anthropicRequestToChat, responsesRequestToChat } from './translate.js';

// Preserve native schemas; cross-protocol options must match the destination.
const destinationOptions = {
  responses: ['include', 'truncation', 'max_tool_calls', 'background', 'safety_identifier', 'prompt_cache_retention'],
  anthropic: ['top_k', 'output_config', 'context_management', 'container', 'service_tier'],
  openai: ['seed', 'logprobs', 'top_logprobs', 'store', 'metadata', 'service_tier', 'safety_identifier', 'prompt_cache_key', 'prompt_cache_retention']
};

export function adaptRequest(route, input, source = 'openai') {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string') throw new UnsupportedFeatureError('model and object body are required');
  const target = route.protocol ?? 'responses';
  if (input.stream !== undefined && typeof input.stream !== 'boolean') throw new UnsupportedFeatureError('stream must be a boolean');
  if (target !== 'raw' && source !== target) {
    const effort = source === 'anthropic' ? input.output_config?.effort
      : source === 'responses' ? input.reasoning?.effort
        : input.reasoning_effort ?? input.reasoning?.effort;
    assertReasoningEffort(effort, source === 'anthropic' ? 'output_config.effort' : source === 'responses' ? 'reasoning.effort' : 'reasoning_effort');
  }
  if (target === 'raw' || source === target) {
    if (target === 'openai' && !Array.isArray(input.messages)) throw new UnsupportedFeatureError('messages[] is required');
    if (target === 'anthropic' && (!Array.isArray(input.messages) || !Number.isInteger(input.max_tokens) || input.max_tokens < 1)) throw new UnsupportedFeatureError('messages[] and positive max_tokens are required');
    if (target === 'responses' && input.input === undefined && !input.previous_response_id && !input.conversation) throw new UnsupportedFeatureError('input or response context is required');
    return { ...structuredClone(input), model: route.upstream_model ?? input.model };
  }
  if (source === 'responses' && target !== 'responses') {
    const unsupported = ['include', 'max_tool_calls', 'truncation', 'background', 'store', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'service_tier', 'metadata'];
    const field = unsupported.find((name) => input[name] !== undefined && input[name] !== null && input[name] !== false);
    if (field) throw new UnsupportedFeatureError(`Responses option ${field} requires a Responses upstream`);
    if (input.conversation || input.previous_response_id) throw new UnsupportedFeatureError('Responses conversation state requires a Responses upstream');
  }
  if (source === 'responses' && (input.previous_response_id || input.conversation)) throw new UnsupportedFeatureError('Responses conversation state requires a Responses upstream');
  const chat = source === 'anthropic' ? anthropicRequestToChat(input) : source === 'responses' ? responsesRequestToChat(input) : input;
  const payload = target === 'responses' ? chatRequestToResponses(chat) : target === 'anthropic' ? chatRequestToAnthropic(chat) : structuredClone(chat);
  for (const field of destinationOptions[target] ?? []) {
    if (input[field] !== undefined && payload[field] === undefined) payload[field] = structuredClone(input[field]);
  }
  payload.model = route.upstream_model ?? input.model;
  return payload;
}
