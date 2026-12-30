import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CLIENT_VERSION_TABLE, PROFILES, applyClientVersions, clientVersion } from './fingerprint.js';

const exec = promisify(execFile);
const manifest = JSON.parse(readFileSync(new URL('./fingerprint-versions.json', import.meta.url), 'utf8'));
const STABLE = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
function versionParts(value) {
  if (typeof value !== 'string' || value.length > 64 || !STABLE.test(value)) throw new Error('Invalid stable release version');
  return value.split('.').map(Number);
}
export function compareVersions(a, b) {
  const aa = versionParts(a), bb = versionParts(b);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if ((aa[i] ?? 0) !== (bb[i] ?? 0)) return (aa[i] ?? 0) > (bb[i] ?? 0) ? 1 : -1;
  }
  return 0;
}
async function metadata(url, body) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20000), redirect: 'error',
    headers: { 'user-agent': 'Relay-release-sync/1.0', accept: body ? 'application/json;api-version=7.2-preview.1' : 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Official source returned HTTP ${response.status}`); }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error('Release metadata exceeds 4 MiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export async function releaseVersion(source, request = metadata) {
  let version;
  if (source.type === 'npm') {
    const data = await request(`https://registry.npmjs.org/${encodeURIComponent(source.package)}/latest`);
    if (data.name !== source.package) throw new Error('npm package identity mismatch');
    version = data.version;
  } else if (source.type === 'github') {
    const data = await request(`https://api.github.com/repos/${source.repo}/releases/latest`);
    if (data.draft || data.prerelease) throw new Error('GitHub release is not stable');
    version = String(data.tag_name).replace(/^v/, '');
  } else if (source.type === 'vscode') {
    const name = `${source.publisher}.${source.extension}`;
    const data = await request('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
      filters: [{ criteria: [{ filterType: 7, value: name }], pageNumber: 1, pageSize: 1 }], flags: 17
    });
    const extension = data.results[0].extensions[0];
    if (`${extension.publisher.publisherName}.${extension.extensionName}`.toLowerCase() !== name.toLowerCase()) throw new Error('Extension identity mismatch');
    const versions = extension.versions.filter((entry) => STABLE.test(entry.version) && !entry.properties?.some((p) => p.key === 'Microsoft.VisualStudio.Code.PreRelease' && String(p.value).toLowerCase() === 'true'));
    version = versions.map((entry) => entry.version).sort(compareVersions).at(-1);
  } else if (source.type === 'chrome') {
    const data = await request(`https://versionhistory.googleapis.com/v1/chrome/platforms/${source.platform}/channels/${source.channel}/versions?pageSize=10`);
    version = data.versions.map((entry) => entry.version).sort(compareVersions).at(-1);
  } else throw new Error('Unsupported release source');
  versionParts(version);
  return version;
}
export async function validateVersions(versions) {
  const folder = mkdtempSync(join(tmpdir(), 'relay-version-check-'));
  try {
    const file = join(folder, 'versions.json');
    writeFileSync(file, JSON.stringify({ versions }));
    // Validate candidate defaults independently of per-client pins or server credentials.
    const env = { FINGERPRINT_VERSIONS_FILE: file };
    for (const name of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[name]) env[name] = process.env[name];
    }
    await exec(process.execPath, ['--test', 'test/fingerprint.test.js'], {
      cwd: new URL('..', import.meta.url), timeout: 60000, maxBuffer: 1024 * 1024,
      env
    });
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
function persist(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = file + '.tmp';
  try { writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); renameSync(temporary, file); }
  finally { rmSync(temporary, { force: true }); }
}
export function createFingerprintSync({ file, validate = validateVersions, apply = applyClientVersions, request = metadata, now = Date.now } = {}) {
  let state = { versions: { ...CLIENT_VERSION_TABLE }, last: null };
  let startupError = null;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (!saved.versions || typeof saved.versions !== 'object' || Array.isArray(saved.versions)) throw new Error('Invalid saved client versions');
    const versions = { ...state.versions };
    for (const [name, version] of Object.entries(saved.versions)) {
      if (!Object.hasOwn(manifest.versions, name) || !Object.hasOwn(versions, name)) continue;
      if (compareVersions(version, versions[name]) >= 0) versions[name] = version;
    }
    apply(versions);
    state = { versions, last: saved.last ?? null };
  } catch (error) { if (error.code !== 'ENOENT') startupError = 'Saved version state was not loaded: ' + error.message; }
  let running = null;
  let progress = 0;
  function save(value) { persist(file, value); state = value; startupError = null; }
  function status() {
    return {
      mode: 'manual', running: Boolean(running), progress,
      total: Object.keys(manifest.sources).length, last: state.last, startup_error: startupError,
      profiles: Object.entries(state.versions).map(([name, version]) => ({
        name, label: PROFILES[name]?.label ?? name, version,
        effective_version: clientVersion(name, version),
        source: manifest.sources[name] ?? null, automatic: Boolean(manifest.sources[name])
      }))
    };
  }
  async function synchronize() {
    const report = { checked_at: now(), status: 'unchanged', changes: {}, errors: {}, verified: {} };
    const candidate = { ...state.versions };
    const entries = Object.entries(manifest.sources);
    let cursor = 0;
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (cursor < entries.length) {
        const [name, source] = entries[cursor++];
        try {
          const version = await releaseVersion(source, request);
          if (compareVersions(version, candidate[name]) < 0) throw new Error('Automatic downgrade blocked');
          report.verified[name] = version;
          if (version !== candidate[name]) {
            report.changes[name] = { old: candidate[name], new: version };
            candidate[name] = version;
          }
        } catch (error) { report.errors[name] = String(error.message).slice(0, 240); }
        progress++;
      }
    }));
    if (Object.keys(report.changes).length) {
      try {
        await validate(candidate);
        report.status = 'updated';
        // Both steps are synchronous. Restore the active profiles if the atomic rename fails.
        apply(candidate);
        try { save({ versions: candidate, last: report }); }
        catch (error) { apply(state.versions); throw error; }
        return report;
      } catch (error) { report.status = 'failed'; report.error = 'Version validation/apply failed: ' + String(error.message).slice(0, 300); }
    }
    if (Object.keys(report.errors).length && report.status === 'unchanged') report.status = 'partial';
    save({ ...state, last: report });
    return report;
  }
  function start() {
    if (running) return running;
    progress = 0;
    running = synchronize().catch((error) => {
      const report = { checked_at: now(), status: 'failed', error: String(error.message).slice(0, 300), changes: {}, errors: {} };
      state = { ...state, last: report };
      console.warn('Client version sync:', report.error);
      return report;
    }).finally(() => { running = null; });
    return running;
  }
  return { status, start };
}
