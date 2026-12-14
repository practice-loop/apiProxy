import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFingerprintSync, compareVersions, releaseVersion, validateVersions } from '../src/fingerprint-sync.js';
import { CLIENT_VERSION_TABLE, PROFILES, applyClientVersions, buildUpstreamHeaders } from '../src/fingerprint.js';
const manifest = JSON.parse(readFileSync(new URL('../src/fingerprint-versions.json', import.meta.url)));
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-sync-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
}
function mockReleases({ codex = manifest.versions.codex, fail = '' } = {}) {
  return async (url, body) => {
    const sourceEntry = Object.entries(manifest.sources).find(([name, source]) => {
      if (source.type === 'npm') return url.includes(encodeURIComponent(source.package));
      if (source.type === 'github') return url.includes(source.repo);
      if (source.type === 'chrome') return url.includes('versionhistory');
      return body?.filters[0].criteria[0].value === `${source.publisher}.${source.extension}`;
    });
    assert.ok(sourceEntry, 'unexpected source: ' + url);
    const [name, source] = sourceEntry;
    if (name === fail) throw new Error('source offline');
    const version = name === 'codex' ? codex : manifest.versions[name];
    if (source.type === 'npm') return { name: source.package, version };
    if (source.type === 'github') return { tag_name: 'v' + version, prerelease: false, draft: false };
    if (source.type === 'chrome') return { versions: [{ version }] };
    return { results: [{ extensions: [{ publisher: { publisherName: source.publisher }, extensionName: source.extension, versions: [{ version }] }] }] };
  };
}
test('stable version comparisons reject prereleases and header injection', () => {
  assert.equal(compareVersions('2.10.0', '2.9.9'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3.0'), 0);
  assert.throws(() => compareVersions('1.2.3-alpha', '1.0.0'));
  assert.throws(() => compareVersions('1.0.0\r\nx: y', '1.0.0'));
});
test('all official adapters reject mismatched identity and prereleases', async () => {
  await assert.rejects(releaseVersion({ type: 'npm', package: 'expected' }, async () => ({ name: 'wrong', version: '2.0.0' })));
  await assert.rejects(releaseVersion({ type: 'github', repo: 'owner/project' }, async () => ({ tag_name: 'v2.0.0', prerelease: true })));
  const source = { type: 'vscode', publisher: 'owner', extension: 'project' };
  const ext = { publisher: { publisherName: 'owner' }, extensionName: 'project', versions: [
    { version: '99.0.0', properties: [{ key: 'Microsoft.VisualStudio.Code.PreRelease', value: 'true' }] }, { version: '2.0.0' }
  ] };
  assert.equal(await releaseVersion(source, async () => ({ results: [{ extensions: [ext] }] })), '2.0.0');
  assert.equal(await releaseVersion({ type: 'chrome', platform: 'win64', channel: 'stable' }, async () => ({ versions: [{ version: '160.0.1.1' }, { version: '159.0.2.1' }] })), '160.0.1.1');
});
test('unchanged releases do not invoke validation or hot reload', async (t) => {
  const m = createFingerprintSync({ file: folder(t), request: mockReleases(), apply: () => assert.fail('unexpected apply'), validate: () => assert.fail('unexpected test') });
  const result = await m.start();
  assert.equal(result.status, 'unchanged');
  assert.equal(Object.keys(result.verified).length, 11);
  assert.equal(m.status().progress, 11);
  assert.equal(m.status().running, false);
});
test('changed releases validate, persist, and hot reload; state survives process restart', async (t) => {
  const file = folder(t); const applied = [];
  let validated = false;
  const m = createFingerprintSync({ file, request: mockReleases({ codex: '99.0.0' }), validate: async (versions) => { assert.equal(versions.codex, '99.0.0'); validated = true; }, apply: (versions) => { assert.ok(validated); applied.push(versions); } });
  const report = await m.start();
  assert.equal(report.status, 'updated');
  assert.equal(applied[0].codex, '99.0.0');
  assert.equal(m.status().profiles.find((x) => x.name === 'codex').version, '99.0.0');
  const restored = [];
  const m2 = createFingerprintSync({ file, apply: (versions) => restored.push(versions) });
  assert.equal(m2.status().mode, 'manual');
  assert.equal(restored[0].codex, '99.0.0');
  assert.equal(m2.status().last.status, 'updated');
});
test('candidate validation failure keeps active and saved versions unchanged', async (t) => {
  const file = folder(t);
  const m = createFingerprintSync({ file, request: mockReleases({ codex: '99.0.0' }), validate: async () => { throw new Error('test failed'); }, apply: () => assert.fail('must not apply') });
  assert.equal((await m.start()).status, 'failed');
  assert.equal(JSON.parse(readFileSync(file)).versions.codex, manifest.versions.codex);
});
test('partial source failure preserves that version while healthy sources can update', async (t) => {
  const m = createFingerprintSync({ file: folder(t), request: mockReleases({ codex: '99.0.0', fail: 'hermes' }), validate: async () => {}, apply: () => {} });
  const report = await m.start();
  assert.equal(report.status, 'updated');
  assert.equal(report.errors.hermes, 'source offline');
  assert.equal(m.status().profiles.find((x) => x.name === 'hermes').version, manifest.versions.hermes);
  assert.equal(m.status().profiles.filter((x) => !x.automatic).length, 7);
});
test('concurrent synchronization is deduplicated and downgrades are rejected', async (t) => {
  const m = createFingerprintSync({ file: folder(t), request: mockReleases({ codex: '0.0.1' }), apply: () => {} });
  const first = m.start();
  assert.equal(first, m.start());
  const report = await first;
  assert.equal(report.status, 'partial');
  assert.match(report.errors.codex, /downgrade/);
});
test('sync is manual-only and service initialization does not start network requests', async (t) => {
  let calls = 0;
  const m = createFingerprintSync({ file: folder(t), request: async (...args) => { calls++; return mockReleases()(...args); }, apply: () => {} });
  assert.equal(m.status().mode, 'manual');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls, 0);
  assert.equal(m.status().last, null);
  assert.equal(typeof m.begin, 'undefined');
  assert.equal(typeof m.setEnabled, 'undefined');
});
test('hot reload updates actual Codex and Chrome headers without restarting', () => {
  const previous = { ...CLIENT_VERSION_TABLE };
  try {
    applyClientVersions({ codex: '99.1.2', chrome: '170.0.1.2' });
    const headers = buildUpstreamHeaders({ fingerprint: 'codex', protocol: 'responses', apiKey: 'fixture' }).headers;
    assert.match(headers['user-agent'], /codex_cli_rs\/99\.1\.2/);
    assert.equal(headers.version, '99.1.2');
    assert.match(PROFILES.chrome.headers['sec-ch-ua'], /v="170"/);
    assert.throws(() => applyClientVersions({ codex: 'bad\r\nheader' }));
    assert.equal(CLIENT_VERSION_TABLE.codex, '99.1.2');
  } finally { applyClientVersions(previous); }
});
test('real candidate validator ignores server pins and runs from a portable path', async (t) => {
  const previous = process.env.FINGERPRINT_CODEX_VERSION;
  t.after(() => {
    if (previous === undefined) delete process.env.FINGERPRINT_CODEX_VERSION;
    else process.env.FINGERPRINT_CODEX_VERSION = previous;
  });
  process.env.FINGERPRINT_CODEX_VERSION = '8.8.8';
  const sync = createFingerprintSync({ file: folder(t) });
  assert.equal(sync.status().profiles.find((item) => item.name === 'codex').effective_version, '8.8.8');
  await validateVersions({ ...CLIENT_VERSION_TABLE, codex: '99.0.0' });
  assert.equal(CLIENT_VERSION_TABLE.codex, manifest.versions.codex);
  process.env.FINGERPRINT_CODEX_VERSION = 'invalid';
  assert.equal(sync.status().profiles.find((item) => item.name === 'codex').effective_version, manifest.versions.codex);
});
test('older saved state preserves new profiles and cannot downgrade bundled versions', (t) => {
  const file = folder(t);
  writeFileSync(file, JSON.stringify({ versions: { codex: '0.0.1', cline: '99.1.2' } }));
  let active;
  const sync = createFingerprintSync({ file, apply: (versions) => { active = versions; } });
  assert.deepEqual(active, { ...manifest.versions, cline: '99.1.2' });
  assert.equal(sync.status().profiles.length, Object.keys(manifest.versions).length);
});
test('invalid saved state falls back to defaults and recovers after a successful check', async (t) => {
  const file = folder(t);
  writeFileSync(file, JSON.stringify({ versions: { codex: ['99.1.2'] } }));
  const sync = createFingerprintSync({ file, request: mockReleases(), apply: () => assert.fail('invalid saved state applied') });
  assert.match(sync.status().startup_error, /not loaded/);
  assert.equal((await sync.start()).status, 'unchanged');
  assert.equal(sync.status().startup_error, null);
  assert.deepEqual(JSON.parse(readFileSync(file)).versions, manifest.versions);
});
test('failed hot reload leaves disk and active profiles unchanged', async (t) => {
  const file = folder(t);
  const sync = createFingerprintSync({ file, request: mockReleases({ codex: '99.0.0' }), validate: async () => {}, apply: () => { throw new Error('reload failed'); } });
  const report = await sync.start();
  assert.equal(report.status, 'failed');
  assert.match(report.error, /reload failed/);
  assert.deepEqual(JSON.parse(readFileSync(file)).versions, manifest.versions);
  assert.deepEqual(CLIENT_VERSION_TABLE, manifest.versions);
});
