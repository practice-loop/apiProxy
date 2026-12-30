import { readFileSync } from 'node:fs';
import * as os from 'node:os';

const CODEX_CONTEXT_HEADERS = [
  'chatgpt-account-id', 'conversation_id', 'conversation-id', 'session_id', 'session-id', 'thread_id', 'thread-id',
  'x-client-request-id', 'x-codex-window-id', 'x-codex-turn-metadata',
  'x-codex-beta-features', 'x-openai-internal-codex-responses-lite',
  'x-openai-internal-codex-residency'
];
const PASSTHROUGH_HEADERS = [
  'user-agent', 'accept', 'accept-language',
  'originator', 'version', 'session_id', 'x-client-name', 'x-client-version',
  'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch',
  'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-retry-count',
  'anthropic-beta', 'anthropic-version', 'anthropic-dangerous-direct-browser-access', 'x-app',
  'openai-beta', 'x-title', 'x-opencode-client',
  ...CODEX_CONTEXT_HEADERS
];

const RUSTLS_TLS = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
  ciphers: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305'].join(':'),
  ecdhCurve: 'X25519:P-256:P-384:P-521',
  honorCipherOrder: true,
  ALPNProtocols: ['h2', 'http/1.1']
};

const ACTIVE_CLIENTS = ['codex', 'claude-code', 'opencode'];
const CONTROL_PROFILES = ['auto', 'passthrough', 'node'];
const supportedVersions = (versions) => Object.fromEntries(
  ACTIVE_CLIENTS
    .map((name) => [name, versions?.[name]])
    .filter(([, version]) => typeof version === 'string')
);

const VERSION_MANIFEST = JSON.parse(readFileSync(new URL('./fingerprint-versions.json', import.meta.url), 'utf8'));
let CLIENT_VERSIONS = Object.freeze(supportedVersions(VERSION_MANIFEST.versions));
if (process.env.FINGERPRINT_VERSIONS_FILE) {
  const saved = JSON.parse(readFileSync(process.env.FINGERPRINT_VERSIONS_FILE, 'utf8'));
  CLIENT_VERSIONS = Object.freeze({ ...CLIENT_VERSIONS, ...supportedVersions(saved.versions) });
}

function clientVersion(name, fallback = CLIENT_VERSIONS[name]) {
  const envName = `FINGERPRINT_${String(name).replace(/[^a-z0-9]+/gi, '_').toUpperCase()}_VERSION`;
  const override = process.env[envName];
  const version = override && /^[0-9][0-9A-Za-z.+-]{0,39}$/.test(override) ? override : fallback;
  return version || CLIENT_VERSIONS.codex;
}

function codexOsType() {
  if (process.platform === 'win32') return 'Windows';
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'linux') return 'Linux';
  return process.platform;
}

function codexArchitecture() {
  if (process.arch === 'x64') return 'x86_64';
  if (process.arch === 'arm64') return 'aarch64';
  if (process.arch === 'arm') return 'arm';
  if (process.arch === 'ia32') return 'x86';
  return process.arch;
}

function codexTerminalUserAgent() {
  const configured = String(process.env.CODEX_FINGERPRINT_TERMINAL ?? '').trim();
  if (configured && /^[ -~]{1,96}$/.test(configured)) return configured;
  const program = String(process.env.TERM_PROGRAM ?? '').trim();
  const version = String(process.env.TERM_PROGRAM_VERSION ?? '').trim();
  if (program && version && /^[ -~]{1,48}$/.test(program) && /^[ -~]{1,40}$/.test(version)) return `${program}/${version}`;
  if (program && /^[ -~]{1,96}$/.test(program)) return program;
  return 'unknown';
}

function codexUserAgent() {
  return `codex_cli_rs/${clientVersion('codex')} (${codexOsType()} ${os.release()}; ${codexArchitecture()}) ${codexTerminalUserAgent()}`;
}
const PASSTHROUGH_H2 = { headerTableSize: 65536, enablePush: false, initialWindowSize: 6291456, maxHeaderListSize: 262144, maxConcurrentStreams: 1000 };
const CLI_H2 = { headerTableSize: 4096, enablePush: false, initialWindowSize: 65535, maxFrameSize: 16384, maxHeaderListSize: 65535 };
const CODEX_H2 = CLI_H2;

function createProfiles() { return {
  auto: { label: '自动（透传客户端 UA，缺失时用 Codex）', passthrough: true, fallback: 'codex', tls: RUSTLS_TLS, h2: CODEX_H2 },
  passthrough: { label: '原样透传客户端请求头', passthrough: true, tls: RUSTLS_TLS, h2: PASSTHROUGH_H2 },
  codex: {
    label: 'Codex CLI',
    headers: {
      'user-agent': codexUserAgent(),
      originator: 'codex_cli_rs', version: clientVersion('codex'),
      accept: 'text/event-stream', 'openai-beta': 'responses=experimental'
    },
    contextHeaders: CODEX_CONTEXT_HEADERS,
    tls: RUSTLS_TLS, h2: CODEX_H2
  },
  'claude-code': {
    label: 'Claude Code',
    headers: {
      'user-agent': `claude-cli/${clientVersion('claude-code')} (external, cli)`, 'x-app': 'cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    contextHeaders: ['x-client-name', 'x-client-version', 'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch', 'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-retry-count'],
    tls: RUSTLS_TLS, h2: CLI_H2
  },
  opencode: {
    label: 'OpenCode',
    headers: { 'user-agent': `opencode/${clientVersion('opencode')} (linux x64)`, 'x-opencode-client': 'cli' },
    contextHeaders: ['x-client-name', 'x-client-version'],
    tls: RUSTLS_TLS, h2: CLI_H2
  },
  node: { label: 'Node 默认', headers: {}, tls: undefined, h2: undefined }
};
}
export let PROFILES = createProfiles();
export const PROFILE_NAMES = Object.keys(PROFILES);
export { ACTIVE_CLIENTS, CONTROL_PROFILES };
export let CLIENT_VERSION_TABLE = CLIENT_VERSIONS;
export { clientVersion };

export function applyClientVersions(versions) {
  const next = { ...CLIENT_VERSIONS };
  for (const [name, version] of Object.entries(versions)) {
    if (!Object.hasOwn(next, name) || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) throw new Error('Invalid client version: ' + name);
    next[name] = version;
  }
  const previous = CLIENT_VERSIONS;
  CLIENT_VERSIONS = Object.freeze(next);
  try {
    const profiles = createProfiles();
    for (const [name, profile] of Object.entries(profiles)) {
      if (profile.headers?.['user-agent'] && /[\r\n]/.test(profile.headers['user-agent'])) throw new Error('Invalid User-Agent: ' + name);
    }
    PROFILES = profiles;
    CLIENT_VERSION_TABLE = CLIENT_VERSIONS;
  } catch (error) { CLIENT_VERSIONS = previous; throw error; }
}


export function resolveProfile(name) {
  const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return { name: PROFILES[key] ? key : 'auto', profile: PROFILES[key] ?? PROFILES.auto };
}

function pickInboundHeaders(inbound, names = PASSTHROUGH_HEADERS) {
  const picked = {};
  if (!inbound) return picked;
  for (const name of names) {
    const value = inbound[name];
    if (typeof value === 'string' && value) picked[name] = value;
  }
  return picked;
}

function pickCodexClientIdentity(inbound) {
  const picked = {};
  if (!inbound) return picked;
  const userAgent = inbound['user-agent'];
  if (typeof userAgent === 'string' && /^(?:codex_cli_rs|codex-tui|codex_vscode)\/\d+\.\d+\.\d+\s/.test(userAgent)) picked['user-agent'] = userAgent;
  const originator = inbound.originator;
  if (typeof originator === 'string' && /^(?:codex_cli_rs|codex-tui|codex_vscode|Codex )/.test(originator)) picked.originator = originator;
  if (!picked.originator && typeof userAgent === 'string') {
    const uaOriginator = /^(codex-tui|codex_vscode)\//.exec(userAgent)?.[1];
    if (uaOriginator) picked.originator = uaOriginator;
  }
  const version = inbound.version;
  if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) picked.version = version;
  return picked;
}

function pickClaudeClientIdentity(inbound) {
  const picked = {};
  if (!inbound) return picked;
  const userAgent = inbound['user-agent'];
  if (typeof userAgent === 'string' && /^claude-cli\/\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)? \(external, cli\)$/.test(userAgent)) {
    picked['user-agent'] = userAgent;
  }
  if (inbound['x-app'] === 'cli') picked['x-app'] = 'cli';
  return picked;
}

function pickOpenCodeClientIdentity(inbound) {
  const picked = {};
  if (!inbound) return picked;
  const userAgent = inbound['user-agent'];
  if (typeof userAgent === 'string' && /^opencode\/\d+\.\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)? \((?:linux|darwin|win32) (?:x64|arm64|x86|aarch64)\)$/.test(userAgent)) {
    picked['user-agent'] = userAgent;
  }
  if (inbound['x-opencode-client'] === 'cli') picked['x-opencode-client'] = 'cli';
  return picked;
}
export function upstreamTransport(fingerprint) {
  const { profile } = resolveProfile(fingerprint);
  return { tls: profile.tls, h2: profile.h2 };
}
export function buildUpstreamHeaders({ fingerprint, protocol, apiKey, inbound, accept, extraHeaders }) {
  const { name, profile } = resolveProfile(fingerprint);
  const wireProtocol = protocol === 'raw' ? 'openai' : protocol;
  const base = { 'content-type': 'application/json', accept: accept ?? 'application/json' };
  if (wireProtocol === 'anthropic') {
    base['x-api-key'] = apiKey;
    base['anthropic-version'] = '2023-06-01';
  } else {
    base.authorization = `Bearer ${apiKey}`;
  }

  let identity = {};
  if (profile.passthrough) {
    identity = pickInboundHeaders(inbound);
    if (!identity['user-agent'] && profile.fallback) identity = { ...PROFILES[profile.fallback].headers };
  } else if (profile.headers) {
    identity = { ...profile.headers };
    if (profile.contextHeaders) Object.assign(identity, pickInboundHeaders(inbound, profile.contextHeaders));
    if (name === 'codex') Object.assign(identity, pickCodexClientIdentity(inbound));
    if (name === 'claude-code') Object.assign(identity, pickClaudeClientIdentity(inbound));
    if (name === 'opencode') Object.assign(identity, pickOpenCodeClientIdentity(inbound));
  }

  delete identity.accept;
  delete identity['accept-encoding'];
  const merged = { ...base, ...identity };
  if (accept && (!merged.accept || !/text\/event-stream|json/i.test(String(merged.accept)))) merged.accept = accept;
  if (wireProtocol === 'anthropic') merged['anthropic-version'] = merged['anthropic-version'] || '2023-06-01';
  if (profile.fallback && !merged['user-agent']) merged['user-agent'] = PROFILES[profile.fallback].headers['user-agent'];
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [rawName, rawValue] of Object.entries(extraHeaders)) {
      const headerName = String(rawName).trim().toLowerCase();
      if (!headerName || /[\s:]/.test(headerName)) continue;
      if (['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'authorization', 'proxy-authorization', 'x-api-key', 'cookie', 'set-cookie'].includes(headerName)) continue;
      if (rawValue === null || rawValue === undefined || rawValue === '') continue;
      merged[headerName] = String(rawValue);
    }
  }
  for (const headerName of Object.keys(merged)) {
    if (headerName === 'authorization' || headerName === 'x-api-key') continue;
    if (!merged[headerName]) delete merged[headerName];
  }
  return { headers: merged, profileName: name, tls: profile.tls, h2: profile.h2 };
}
