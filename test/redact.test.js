import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePrivacyConfig, redactDeep, redactRequest } from '../src/redact.js';

const MASK = { enabled: true, action: 'mask', builtin: true, patterns: [], literals: [], block_classes: [], allowlist: [] };

test('normalize 拒绝非法 action 与非法正则', () => {
  assert.ok(normalizePrivacyConfig({ action: 'boom' }).error);
  assert.ok(normalizePrivacyConfig({ patterns: ['[unclosed'] }).error);
  assert.ok(normalizePrivacyConfig('not-object').error);
  assert.deepEqual(normalizePrivacyConfig(null).value, null);
});

test('mask：手机号/身份证/邮箱/IP/sk-key/JWT/私钥/密码字段', () => {
  const out = redactDeep({ text: '打13812345678，身份证11010119900307775X，邮箱zhangsan@example.com，IP 8.8.4.4，key sk-abcdefghij0123456789，token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456，密码"password":"supersecret123"，密钥-----BEGIN RSA PRIVATE KEY-----MIIabc-----END RSA PRIVATE KEY-----' }, MASK);
  const t = out.value.text;
  assert.ok(!t.includes('13812345678'));
  assert.ok(t.includes('138****5678'));
  assert.ok(!t.includes('11010119900307775X'));
  assert.ok(!t.includes('zhangsan@example.com'));
  assert.ok(t.includes('z***@example.com'));
  assert.ok(!t.includes('8.8.4.4'));
  assert.ok(t.includes('8.8.*.*'));
  assert.ok(!t.includes('sk-abcdefghij0123456789'));
  assert.ok(!t.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!t.includes('supersecret123'));
  assert.ok(t.includes('"password": "****"'));
  assert.ok(!t.includes('MIIabc'));
  assert.ok(out.changes >= 7);
});

test('银行卡：Luhn 通过才脱敏，普通长数字不动', () => {
  const out = redactDeep({ a: '6222020200112233453', b: '1234567890123456789' }, MASK);
  assert.ok(!out.value.a.includes('6222020200112233453'));
  assert.ok(out.value.a.includes('6222********3453'));
  assert.equal(out.value.b, '1234567890123456789');
});

test('literals 与 patterns 生效', () => {
    const cfg = { ...MASK, literals: ['王小明', 'PROJ-3021'], patterns: ['PROJ-8734'] };
  const out = redactDeep({ text: '负责人王小明，项目PROJ-3021与PROJ-8734' }, cfg);
  assert.ok(!out.value.text.includes('王小明'));
  assert.ok(!out.value.text.includes('PROJ-3021'));
  assert.ok(!out.value.text.includes('PROJ-8734'));
});

test('hash 模式同值全程一致', () => {
  const cfg = { ...MASK, action: 'hash' };
  const a = redactDeep({ t: '联系13812345678' }, cfg).value.t;
  const b = redactDeep({ t: '再联系13812345678' }, cfg).value.t;
  const ha = a.match(/\[HASH:[0-9a-f]+\]/)[0];
  assert.ok(b.includes(ha));
});

test('redact 模式占位符带序号', () => {
  const out = redactDeep({ t: '13812345678 和 13987654321' }, { ...MASK, action: 'redact' }).value.t;
  assert.ok(out.includes('#1]') && out.includes('#2]'));
});

test('block_classes 命中进 blocked，原文保留（由调用方拒发）', () => {
  const cfg = { ...MASK, block_classes: ['api_key'] };
  const out = redactDeep({ t: 'key sk-abcdefghij0123456789' }, cfg);
  assert.deepEqual(out.blocked, ['api_key']);
  assert.ok(out.value.t.includes('sk-abcdefghij0123456789'));
});

test('allowlist 原样豁免', () => {
  const cfg = { ...MASK, allowlist: ['13812345678'] };
  const out = redactDeep({ t: '打13812345678' }, cfg).value.t;
  assert.ok(out.includes('13812345678'));
});

test('URL strings still mask sensitive data; literals apply to all strings', () => {
  const cfg = { ...MASK, literals: ['王小明'] };
  const out = redactDeep({ img: 'https://img.example.com/a.jpg?u=zhangsan@example.com', api: 'https://example.com/?key=sk-abcdefghij0123456789', t: '王小明的照片' }, cfg);
  assert.ok(out.value.img.includes('z***@example.com'));
  assert.ok(!out.value.api.includes('sk-abcdefghij0123456789'));
  assert.ok(!out.value.t.includes('王小明'));
});

test('深遍历：嵌套 messages 数组全覆盖', () => {
  const payload = { messages: [{ role: 'user', content: [{ type: 'text', text: '我的手机是13812345678' }] }] };
  const out = redactDeep(payload, MASK);
  assert.ok(JSON.stringify(out.value).includes('138****5678'));
  assert.ok(!JSON.stringify(out.value).includes('13812345678'));
});

test('password-field rule masks structured object values by key', () => {
  const out = redactDeep({ password: 'supersecret123', nested: { access_token: 'token-secret-value' }, normal: 'keep' }, MASK);
  assert.equal(out.value.password, '****');
  assert.equal(out.value.nested.access_token, '****');
  assert.equal(out.value.normal, 'keep');
  assert.ok(out.changes >= 2);
});

test('adaptive redaction changes user text but leaves thinking signatures and tool schemas intact', () => {
  const payload = { model: 'claude', messages: [{ role: 'assistant', content: [
    { type: 'thinking', thinking: 'phone 13812345678', signature: 'sig13812345678' },
    { type: 'text', text: 'phone 13812345678' }
  ] }], tools: [{ name: 'lookup', input_schema: { description: 'contact 13812345678' } }] };
  const out = redactRequest(payload, MASK);
  assert.equal(out.value.messages[0].content[0].thinking, 'phone 13812345678');
  assert.equal(out.value.messages[0].content[0].signature, 'sig13812345678');
  assert.equal(out.value.messages[0].content[1].text, 'phone 138****5678');
  assert.equal(out.value.tools[0].input_schema.description, 'contact 13812345678');
});

test('privacy booleans parse strictly and reject stringified unknown values', () => {
  assert.equal(normalizePrivacyConfig({ enabled: 'false' }).value.enabled, false);
  assert.equal(normalizePrivacyConfig({ builtin: 'false' }).value.builtin, false);
  assert.ok(normalizePrivacyConfig({ enabled: '0' }).error);
  assert.ok(normalizePrivacyConfig({ builtin: 0 }).error);
});

test('bounded custom quantifiers are accepted and catastrophic forms are rejected', () => {
  assert.equal(normalizePrivacyConfig({ patterns: ['PROJ-\\d{4}'] }).value.patterns[0], 'PROJ-\\d{4}');
  assert.ok(normalizePrivacyConfig({ patterns: ['(a+)+$'] }).error);
  assert.ok(normalizePrivacyConfig({ patterns: ['(a|aa)+$'] }).error);
  assert.ok(normalizePrivacyConfig({ patterns: [String.raw`\\1`] }).error);
  assert.ok(normalizePrivacyConfig({ patterns: ['a{1,}'] }).error);
  assert.ok(normalizePrivacyConfig({ patterns: ['a{1000000}'] }).error);
});

test('email rule has bounded work on large plain text and adversarial inputs', () => {
  const address = `${'a'.repeat(64)}@${'d'.repeat(63)}.${'e'.repeat(63)}.com`;
  const masked = redactDeep({ text: `contact ${address}` }, MASK).value.text;
  assert.ok(masked.includes('a***@'));
  assert.ok(!masked.includes(address));

  const large = 'x'.repeat(64 * 1024);
  let started = performance.now();
  const result = redactDeep({ text: large }, MASK);
  let elapsed = performance.now() - started;
  assert.equal(result.value.text, large);
  assert.equal(result.changes, 0);
  assert.ok(elapsed < 1000, `64 KiB no-@ text took ${elapsed.toFixed(1)} ms`);

  const adversarial = [
    ('x'.repeat(80) + '@').repeat(1600),
    `a@${'a.'.repeat(64 * 1024)}`,
    `${'a'.repeat(64)}@example.com`
  ];
  for (const text of adversarial) {
    started = performance.now();
    redactDeep({ text }, MASK);
    elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `bounded candidate took ${elapsed.toFixed(1)} ms`);
  }
});

test('URL query string still masks API keys and JWTs', () => {
  const out = redactDeep({ url: 'https://example.com/?key=sk-abcdefghij0123456789&token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456&mail=person@example.com' }, MASK);
  assert.ok(!out.value.url.includes('sk-abcdefghij0123456789'));
  assert.ok(!out.value.url.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!out.value.url.includes('person@example.com'));
});

test('request scrubber preserves structural fields and collects hard blocks across turns', () => {
  const payload = { model: '13812345678', messages: [
    { role: 'user', content: '13812345678' },
    { role: 'assistant', tool_calls: [{ id: '13812345678', function: { name: 'call', arguments: ' \n {"email":"u@test.com","phones":["13812345678"]}' } }] },
    { role: 'tool', content: '[not JSON] 13812345678' }
  ] };
  const original = structuredClone(payload);
  const result = redactRequest(payload, { ...MASK, block_classes: ['email'] });
  assert.deepEqual(result.blocked, ['email']);
  assert.equal(result.value.model, payload.model);
  assert.equal(result.value.messages[0].content, '138****5678');
  const call = result.value.messages[1].tool_calls[0];
  assert.equal(call.id, '13812345678');
  assert.deepEqual(JSON.parse(call.function.arguments).phones, ['138****5678']);
  assert.equal(result.value.messages[2].content, '[not JSON] 138****5678');
  assert.deepEqual(payload, original);
});
