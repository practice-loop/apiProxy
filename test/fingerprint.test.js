import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUpstreamHeaders, PROFILES, PROFILE_NAMES } from '../src/fingerprint.js';

test('codex profile sends Rust CLI identity headers', () => {
  const { headers, profileName } = buildUpstreamHeaders({ fingerprint: 'codex', protocol: 'responses', apiKey: 'sk-up' });
  assert.equal(profileName, 'codex');
  assert.match(headers['user-agent'], /^codex_cli_rs\//);
  assert.equal(headers.originator, 'codex_cli_rs');
  assert.equal(headers.version, '0.50.0');
  assert.equal(headers.authorization, 'Bearer sk-up');
  assert.equal(headers['x-api-key'], undefined);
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
    assert.equal(typeof headers['user-agent'], 'string', name);
    assert.equal(headers.authorization, 'Bearer k', name);
    assert.ok(PROFILES[name].label, name);
  }
});

test('unknown fingerprint falls back to auto', () => {
  const { profileName } = buildUpstreamHeaders({ fingerprint: 'no-such-client', protocol: 'responses', apiKey: 'k' });
  assert.equal(profileName, 'auto');
});