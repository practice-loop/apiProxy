import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUpstreamHeaders, PROFILES, PROFILE_NAMES, CLIENT_VERSION_TABLE } from '../src/fingerprint.js';

test('codex profile sends Rust CLI identity headers', () => {
  const { headers, profileName } = buildUpstreamHeaders({ fingerprint: 'codex', protocol: 'responses', apiKey: 'sk-up' });
  assert.equal(profileName, 'codex');
  assert.match(headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(headers.originator, 'codex_cli_rs');
  assert.equal(headers.version, CLIENT_VERSION_TABLE.codex);
  assert.equal(headers.authorization, 'Bearer sk-up');
  assert.equal(headers['x-api-key'], undefined);
});

test('codex profile uses the Rust CLI UA shape and preserves request context', () => {
  const { headers, h2 } = buildUpstreamHeaders({
    fingerprint: 'codex',
    protocol: 'responses',
    apiKey: 'k',
    inbound: {
      'user-agent': 'codex_cli_rs/0.177.4 (Windows 10.0.26100; x86_64) unknown',
      originator: 'codex_cli_rs',
      version: '0.177.4',
      'chatgpt-account-id': 'acct_123',
      conversation_id: 'conv_123',
      'x-client-request-id': 'req_123',
      'x-codex-window-id': 'window_123',
      'x-codex-turn-metadata': '{"session_id":"session_123"}',
      authorization: 'Bearer client-secret'
    }
  });
  assert.equal(headers['user-agent'], 'codex_cli_rs/0.177.4 (Windows 10.0.26100; x86_64) unknown');
  assert.doesNotMatch(headers['user-agent'], /codex-cli\//);
  assert.equal(headers.originator, 'codex_cli_rs');
  assert.equal(headers.version, '0.177.4');
  assert.equal(headers['chatgpt-account-id'], 'acct_123');
  assert.equal(headers.conversation_id, 'conv_123');
  assert.equal(headers['x-client-request-id'], 'req_123');
  assert.equal(headers['x-codex-window-id'], 'window_123');
  assert.equal(headers['x-codex-turn-metadata'], '{"session_id":"session_123"}');
  assert.equal(headers.authorization, 'Bearer k');
  assert.equal(h2.headerTableSize, 4096);
  assert.equal(h2.initialWindowSize, 65535);
  assert.equal(h2.maxFrameSize, 16384);
  const tuiUserAgent = 'codex-tui/0.177.4 (Windows 10.0.26100; x86_64) unknown (codex-tui; 0.177.4)';
  const tui = buildUpstreamHeaders({ fingerprint: 'codex', protocol: 'responses', apiKey: 'k', inbound: { 'user-agent': tuiUserAgent } });
  assert.equal(tui.headers['user-agent'], tuiUserAgent);
  assert.equal(tui.headers.originator, 'codex-tui');
});

test('claude-code profile sends Anthropic CLI headers and x-api-key auth', () => {
  const { headers } = buildUpstreamHeaders({ fingerprint: 'claude-code', protocol: 'anthropic', apiKey: 'sk-ant' });
  assert.match(headers['user-agent'], /^claude-cli\//);
  assert.equal(headers['x-app'], 'cli');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.match(headers['anthropic-beta'], /claude-code/);
  assert.equal(headers['x-api-key'], 'sk-ant');
  assert.equal(headers.authorization, undefined);
});

test('auto profile forwards the inbound client identity and never its credentials', () => {
  const { headers } = buildUpstreamHeaders({
    fingerprint: 'auto', protocol: 'openai', apiKey: 'upstream-key',
    inbound: {
      'user-agent': 'pi/0.9.4 (omp)', 'x-client-name': 'pi', originator: 'pi',
      authorization: 'Bearer client-secret', cookie: 'session=abc', 'x-stainless-lang': 'js'
    }
  });
  assert.equal(headers['user-agent'], 'pi/0.9.4 (omp)');
  assert.equal(headers['x-client-name'], 'pi');
  assert.equal(headers.originator, 'pi');
  assert.equal(headers['x-stainless-lang'], 'js');
  assert.equal(headers.authorization, 'Bearer upstream-key');
  assert.equal(headers.cookie, undefined);
});

test('auto profile falls back to Codex identity when the client sends no User-Agent', () => {
  const { headers } = buildUpstreamHeaders({ fingerprint: 'auto', protocol: 'responses', apiKey: 'k' });
  assert.match(headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(headers.originator, 'codex_cli_rs');
});

test('accept is never downgraded to a wildcard so SSE keeps working', () => {
  const { headers } = buildUpstreamHeaders({
    fingerprint: 'auto', protocol: 'responses', apiKey: 'k', accept: 'text/event-stream',
    inbound: { accept: '*/*' }
  });
  assert.equal(headers.accept, 'text/event-stream');
  const passthrough = buildUpstreamHeaders({ fingerprint: 'auto', protocol: 'responses', apiKey: 'k', accept: 'application/json', inbound: { accept: '*/*' } });
  assert.equal(passthrough.headers.accept, 'application/json');
});

test('extra headers override profile values but cannot rewrite transport headers', () => {
  const { headers } = buildUpstreamHeaders({
    fingerprint: 'codex', protocol: 'responses', apiKey: 'k',
    extraHeaders: { 'X-Custom': '1', 'user-agent': 'custom-agent/1.0', host: 'evil.test', 'content-length': '999', 'transfer-encoding': 'chunked' }
  });
  assert.equal(headers['x-custom'], '1');
  assert.equal(headers['user-agent'], 'custom-agent/1.0');
  assert.equal(headers.host, undefined);
  assert.equal(headers['content-length'], undefined);
  assert.equal(headers['transfer-encoding'], undefined);
});

test('every advertised profile builds a usable header set', () => {
  for (const name of PROFILE_NAMES) {
    const { headers } = buildUpstreamHeaders({ fingerprint: name, protocol: 'responses', apiKey: 'k' });
    if (name === 'node' || name === 'passthrough') assert.equal(headers['user-agent'], undefined);
    else assert.equal(typeof headers['user-agent'], 'string', name);
    assert.equal(headers.authorization, 'Bearer k', name);
    assert.ok(PROFILES[name].label, name);
  }
});

test('node profile leaves User-Agent unset unless an explicit channel header is configured', () => {
  const options = { fingerprint: 'node', protocol: 'openai', apiKey: 'k', inbound: { 'user-agent': 'inbound-agent' } };
  const { headers, tls, h2 } = buildUpstreamHeaders(options);
  assert.equal(headers['user-agent'], undefined);
  assert.equal(headers.originator, undefined);
  assert.equal(tls, undefined);
  assert.equal(h2, undefined);
  assert.equal(buildUpstreamHeaders({ ...options, extraHeaders: { 'User-Agent': 'local-relay/1.0' } }).headers['user-agent'], 'local-relay/1.0');
});

test('passthrough profile preserves a missing client User-Agent', () => {
  const { headers, profileName } = buildUpstreamHeaders({
    fingerprint: 'passthrough',
    protocol: 'responses',
    apiKey: 'k',
    inbound: { accept: 'application/json' }
  });
  assert.equal(profileName, 'passthrough');
  assert.equal(headers['user-agent'], undefined);
  assert.equal(headers.originator, undefined);
});
test('unknown fingerprint falls back to auto', () => {
  const { profileName } = buildUpstreamHeaders({ fingerprint: 'no-such-client', protocol: 'responses', apiKey: 'k' });
  assert.equal(profileName, 'auto');
});

test('fixed CLI profiles keep their identity against arbitrary inbound headers', () => {
  const claude = buildUpstreamHeaders({
    fingerprint: 'claude-code', protocol: 'anthropic', apiKey: 'k',
    inbound: { 'user-agent': 'curl/8.0', 'x-app': 'browser' }
  }).headers;
  assert.match(claude['user-agent'], /^claude-cli\/.* \(external, cli\)$/);
  assert.equal(claude['x-app'], 'cli');

  const opencode = buildUpstreamHeaders({
    fingerprint: 'opencode', protocol: 'openai', apiKey: 'k',
    inbound: { 'user-agent': 'Mozilla/5.0', 'x-opencode-client': 'browser' }
  }).headers;
  assert.match(opencode['user-agent'], /^opencode\/.* \(linux x64\)$/);
  assert.equal(opencode['x-opencode-client'], 'cli');

  const valid = buildUpstreamHeaders({
    fingerprint: 'claude-code', protocol: 'anthropic', apiKey: 'k',
    inbound: { 'user-agent': 'claude-cli/2.1.346 (external, cli)', 'x-app': 'cli' }
  }).headers;
  assert.equal(valid['user-agent'], 'claude-cli/2.1.346 (external, cli)');
});

test('every retained client profile exposes a current-format version', async () => {
  const { PROFILES, CLIENT_VERSION_TABLE, clientVersion } = await import('../src/fingerprint.js');
  assert.deepEqual(PROFILE_NAMES, ['auto', 'passthrough', 'codex', 'claude-code', 'opencode', 'node']);
  const semver = /^\d+\.\d+\.\d+/;
  for (const [name, expected] of Object.entries(CLIENT_VERSION_TABLE)) {
    const profile = PROFILES[name];
    assert.ok(profile, `profile ${name} exists`);
    assert.match(clientVersion(name), semver, `${name} has semver`);
    assert.equal(clientVersion(name), expected);
    const ua = profile.headers['user-agent'];
    assert.ok(ua.includes(expected), `${name} UA carries ${expected}: ${ua}`);
  }
});

test('version can be overridden per client by environment variable without code edits', async () => {
  process.env.FINGERPRINT_CODEX_VERSION = '9.9.9';
  const mod = await import(`../src/fingerprint.js?v=${Date.now()}`);
  assert.equal(mod.clientVersion('codex'), '9.9.9');
  assert.match(mod.PROFILES.codex.headers['user-agent'], /codex_cli_rs\/9\.9\.9/);
  assert.equal(mod.PROFILES.codex.headers.version, '9.9.9');
  delete process.env.FINGERPRINT_CODEX_VERSION;
});

test('malformed version override falls back to the built-in table', async () => {
  process.env.FINGERPRINT_CODEX_VERSION = 'not a version';
  const mod = await import(`../src/fingerprint.js?v=${Date.now()}x`);
  assert.equal(mod.clientVersion('codex'), mod.CLIENT_VERSION_TABLE.codex);
  delete process.env.FINGERPRINT_CODEX_VERSION;
});
