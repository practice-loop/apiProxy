// 出站隐私防护：请求发给上游前，把敏感信息脱敏/哈希/占位或硬拦截。
// 配置挂在每个 upstream 上（privacy_config），公益站/不受信上游必须开。
import { createHmac } from 'node:crypto';

export const PRIVACY_ACTIONS = ['mask', 'hash', 'redact'];

// Only user-authored content is scrubbed. Protocol identifiers, schemas, signed
// thinking blocks and media sources must remain byte-stable.
export function redactRequest(payload, config = { enabled: true, action: 'mask', builtin: true }, masterKey = 'relay-privacy') {
  const engine = getEngine(config, masterKey);
  const blocked = new Set();
  let changes = 0;
  const scrub = (value) => {
    const result = scrubValue(value, engine);
    for (const id of result.blocked) blocked.add(id);
    changes += result.changes;
    return result.value;
  };
  const walk = (node, content = false) => {
    if (typeof node === 'string') {
      if (!content) return node;
      // Only a JSON container can carry nested structured fields.
      if (/^[\x20\t\r\n]*[\[{]/.test(node)) {
        let parsed;
        try { parsed = JSON.parse(node); } catch { /* Ordinary text starting with [ or {. */ }
        if (parsed) return JSON.stringify(scrub(parsed));
      }
      return scrub(node);
    }
    if (Array.isArray(node)) return node.map((item) => walk(item, content));
    if (!node || typeof node !== 'object') return node;
    if (['thinking', 'redacted_thinking', 'reasoning', 'image', 'input_image', 'image_url', 'input_audio', 'file', 'input_file'].includes(node.type)) return structuredClone(node);
    const copy = {};
    for (const [key, value] of Object.entries(node)) {
      if (['signature', 'encrypted_content', 'parameters', 'input_schema', 'schema', 'response_format', 'output_config', 'source', 'image_url', 'tools'].includes(key)) copy[key] = structuredClone(value);
      else if (['arguments', 'output'].includes(key) && typeof value === 'string') copy[key] = walk(value, true);
      else if (key === 'input' && node.type === 'tool_use') copy[key] = scrub(value);
      else if (['text', 'content', 'system', 'instructions', 'input', 'output', 'messages', 'metadata'].includes(key)) copy[key] = walk(value, true);
      else copy[key] = walk(value, content && key !== 'type' && key !== 'role' && key !== 'id' && key !== 'name' && key !== 'call_id' && key !== 'tool_use_id' && key !== 'model');
    }
    return copy;
  };
  return { value: walk(payload), changes, blocked: [...blocked] };
}
export const PRIVACY_RULE_IDS = ['private_key', 'api_key', 'jwt', 'id_card', 'phone', 'email', 'bank_card', 'ipv4', 'password_field'];

const BUILTIN_RULES = [
  { id: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: 'api_key', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}/g },
  { id: 'id_card', re: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])\d{3}[\dXx]\b/g },
  { id: 'phone', re: /\b1[3-9]\d{9}\b/g },
  { id: 'email', re: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}(?![A-Za-z0-9.-])/g },
  { id: 'bank_card', re: /\b\d{15,19}\b/g, luhn: true },
  { id: 'ipv4', re: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g },
  { id: 'password_field', re: /"(?:password|passwd|secret|api_?key|access_?token|private_?key)"\s*:\s*"(?:[^"\\]|\\.){4,}"/gi }
];

function parseBoolean(value, fallback) {
  if (value === undefined) return fallback;
  if (value === true || value === false) return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function luhnValid(digits) {
  let sum = 0; let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) { digit *= 2; if (digit > 9) digit -= 9; }
    sum += digit; double = !double;
  }
  return sum % 10 === 0;
}

function maskGeneric(value) {
  if (value.length <= 2) return '*'.repeat(value.length);
  if (value.length <= 6) return `${value[0]}***${value.slice(-1)}`;
  return `${value.slice(0, 2)}****${value.slice(-2)}`;
}

function maskValue(id, value) {
  if (id === 'private_key') return '[已脱敏:private_key]';
  if (id === 'api_key') return value.length > 12 ? `${value.slice(0, 4)}****${value.slice(-4)}` : '****';
  if (id === 'jwt') return `${value.slice(0, 12)}***`;
  if (id === 'id_card') return `${value.slice(0, 4)}**********${value.slice(-2)}`;
  if (id === 'phone') return `${value.slice(0, 3)}****${value.slice(-4)}`;
  if (id === 'email') { const at = value.indexOf('@'); return `${value[0]}***@${value.slice(at + 1)}`; }
  if (id === 'bank_card') return `${value.slice(0, 4)}********${value.slice(-4)}`;
  if (id === 'ipv4') { const parts = value.split('.'); return `${parts[0]}.${parts[1]}.*.*`; }
  if (id === 'password_field') return value.replace(/:\s*"[\s\S]*"$/, ': "****"');
  if (id === 'literal') return maskGeneric(value);
  return maskGeneric(value);
}

function escapeLiteral(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function normalizePrivacyConfig(raw) {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'privacy_config 必须是 JSON 对象' };
  if (raw.patterns !== undefined || raw.literals !== undefined || raw.allowlist !== undefined || raw.block_classes !== undefined) {
    const size = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    if (size > 65536) return { error: 'privacy_config 最大长度为 65536 字节' };
  }
  const enabled = parseBoolean(raw.enabled, true);
  if (enabled === null) return { error: 'privacy_config.enabled 必须是 boolean' };
  const action = raw.action ?? 'mask';
  if (!PRIVACY_ACTIONS.includes(action)) return { error: `privacy_config.action 必须是 ${PRIVACY_ACTIONS.join('/')}` };
  const builtin = parseBoolean(raw.builtin, true);
  if (builtin === null) return { error: 'privacy_config.builtin 必须是 boolean' };
  let patterns = [];
  if (raw.patterns !== undefined && raw.patterns !== null) {
    if (!Array.isArray(raw.patterns) && typeof raw.patterns !== 'string') return { error: 'privacy_config.patterns 必须是字符串数组' };
    const list = Array.isArray(raw.patterns) ? raw.patterns : String(raw.patterns).split(/\r?\n/);
    patterns = list.map((item) => String(item).trim()).filter(Boolean);
    if (patterns.length > 20) return { error: 'privacy_config.patterns 最多 20 条' };
    for (const source of patterns) {
      if (source.length > 200) return { error: 'privacy_config.patterns 单条长度需 ≤200' };
      if (/[()|*+?]/.test(source) || /\\\\[1-9]/.test(source)) return { error: 'privacy_config.patterns 不接受分组、选择、反向引用或无限重复；限定重复次数不得超过 200' };
      const quantifiers = [...source.matchAll(/\{(\d+)(?:,(\d*))?\}/g)];
      if (quantifiers.some((match) => (match[0].includes(',') && !match[2]) || Number(match[1]) > 200 || (match[2] && Number(match[2]) > 200))) return { error: 'privacy_config.patterns 重复次数必须有上限且不得超过 200' };
      const quantifiedAtomCount = [...source.matchAll(/(?:\\\\[dDsSwW]|\\\\.|\[[^\]]+\]|.)\{\d+(?:,\d*)?\}/g)].length;
      const repeatCount = [...source.matchAll(/\{\d+(?:,\d*)?\}/g)].length;
      if (repeatCount && !quantifiedAtomCount) return { error: 'privacy_config.patterns 量词必须直接修饰一个字符或字符类' };
      const withoutQuantifiers = source.replace(/\{\d+(?:,\d*)?\}/g, '');
      if (/[{}]/.test(withoutQuantifiers)) return { error: 'privacy_config.patterns 含无效重复语法' };
      try { new RegExp(source, 'g'); } catch { return { error: `privacy_config.patterns 含非法正则：${source}` }; }
    }
  }
  let literals = [];
  if (raw.literals !== undefined && raw.literals !== null) {
    if (!Array.isArray(raw.literals) && typeof raw.literals !== 'string') return { error: 'privacy_config.literals 必须是字符串数组' };
    const list = Array.isArray(raw.literals) ? raw.literals : String(raw.literals).split(/\r?\n|,/);
    literals = list.map((item) => String(item).trim()).filter(Boolean);
    if (literals.length > 100) return { error: 'privacy_config.literals 最多 100 条' };
    for (const item of literals) if (item.length > 200) return { error: 'privacy_config.literals 单条长度需 ≤200' };
  }
  let blockClasses = [];
  if (raw.block_classes !== undefined && raw.block_classes !== null) {
    if (!Array.isArray(raw.block_classes) && typeof raw.block_classes !== 'string') return { error: 'privacy_config.block_classes 必须是类别数组' };
    const list = Array.isArray(raw.block_classes) ? raw.block_classes : String(raw.block_classes).split(',');
    blockClasses = list.map((item) => String(item).trim()).filter(Boolean);
    for (const item of blockClasses) if (!PRIVACY_RULE_IDS.includes(item)) return { error: `privacy_config.block_classes 含未知类别：${item}` };
  }
  let allowlist = [];
  if (raw.allowlist !== undefined && raw.allowlist !== null) {
    if (!Array.isArray(raw.allowlist) && typeof raw.allowlist !== 'string') return { error: 'privacy_config.allowlist 必须是字符串数组' };
    const list = Array.isArray(raw.allowlist) ? raw.allowlist : String(raw.allowlist).split(/\r?\n|,/);
    allowlist = list.map((item) => String(item).trim()).filter(Boolean);
    if (allowlist.length > 100) return { error: 'privacy_config.allowlist 最多 100 条' };
  }
  return { value: { enabled, action, builtin, patterns, literals, block_classes: blockClasses, allowlist } };
}

const engineCache = new Map();

function getEngine(config, masterKey) {
  const cacheKey = JSON.stringify(config) + '|' + masterKey;
  let scrub = engineCache.get(cacheKey);
  if (!scrub) {
    if (engineCache.size > 64) engineCache.clear();
    const allowItems = (config.allowlist ?? []).filter(Boolean).map(item => new RegExp(escapeLiteral(item), 'gi'));
    const literalRules = (config.literals ?? []).map((text) => ({ id: 'literal', re: new RegExp(escapeLiteral(text), 'gi') }));
    const patternRules = (config.patterns ?? []).map((source) => ({ id: 'custom', re: new RegExp(source, 'g') }));
    const builtinRules = config.builtin === false ? [] : BUILTIN_RULES;
    const rules = [...builtinRules, ...patternRules];
    const hardBlock = new Set(config.block_classes ?? []);
    const hmac = (text) => createHmac('sha256', masterKey).update(text).digest('hex').slice(0, 12);
    const action = config.action ?? 'mask';
    scrub = (text, state) => {
      if (!text) return text;
      // 白名单子串先挖洞保护，脱敏后原样还原
      let out = text;
      const holes = [];
      for (const item of allowItems) {
        out = out.replace(item, (match) => { holes.push(match); return `\u0000A${holes.length - 1}\u0000`; });
      }
      const restore = (value) => holes.length ? value.replace(/\u0000A(\d+)\u0000/g, (_, index) => holes[Number(index)]) : value;
      const isUrl = /^(?:https?:)?\/\//i.test(text.trim());
      const apply = (id, re, matcher) => {
        out = out.replace(re, (match) => {
          if (matcher?.(match) === false) return match;
          state.changes += 1;
          if (hardBlock.has(id)) { state.blocked.add(id); return match; }
          state.counters.set(id, (state.counters.get(id) ?? 0) + 1);
          if (action === 'hash') return `[HASH:${hmac(match)}]`;
          if (action === 'redact') return `[已脱敏:${id}#${state.counters.get(id)}]`;
          return maskValue(id, match);
        });
      };
      for (const rule of literalRules) apply('literal', rule.re);
      for (const rule of rules) {
        if (isUrl && !['private_key', 'api_key', 'jwt', 'password_field', 'email'].includes(rule.id)) continue;
        if (rule.id === 'email' && !out.includes('@')) continue;
        if (rule.id === 'private_key' && !out.includes('-----BEGIN ')) continue;
        if (rule.id === 'jwt' && !out.includes('eyJ')) continue;
        if (rule.id === 'password_field' && !out.includes('"')) continue;
        apply(rule.id, rule.re, rule.luhn ? luhnValid : null);
      }
      return restore(out);
    };
    engineCache.set(cacheKey, scrub);
  }
  return scrub;
}

export function redactDeep(value, config, masterKey = 'relay-privacy') {
  return scrubValue(value, getEngine(config, masterKey));
}

function scrubValue(value, scrub) {
  const state = { changes: 0, counters: new Map(), blocked: new Set() };
  const walk = (node) => {
    if (typeof node === 'string') return scrub(node, state);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const copy = {};
      const sensitiveKey = /^(?:password|passwd|secret|api_?key|access_?token|private_?key)$/i;
      for (const [key, item] of Object.entries(node)) {
        if (sensitiveKey.test(key) && typeof item === 'string') {
          const pair = JSON.stringify({ [key]: item });
          try { copy[key] = JSON.parse(scrub(pair, state))[key]; }
          catch { copy[key] = walk(item); }
        } else copy[key] = walk(item);
      }
      return copy;
    }
    return node;
  };
  const output = walk(value);
  return { value: output, changes: state.changes, blocked: [...state.blocked] };
}
