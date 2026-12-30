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
  'openai-beta', 'x-title', 'x-opencode-client', 'x-zcode-client', 'x-cursor-client-version', 'x-cursor-client-type',
  ...CODEX_CONTEXT_HEADERS
];

const CHROME_TLS = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
  ciphers: [
    'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
    'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305',
    'ECDHE-RSA-AES128-SHA', 'ECDHE-RSA-AES256-SHA',
    'AES128-GCM-SHA256', 'AES256-GCM-SHA384', 'AES128-SHA', 'AES256-SHA'
  ].join(':'),
  ecdhCurve: 'X25519:P-256:P-384',
  sigalgs: [
    'ecdsa_secp256r1_sha256', 'rsa_pss_rsae_sha256', 'rsa_pkcs1_sha256',
    'ecdsa_secp384r1_sha384', 'rsa_pss_rsae_sha384', 'rsa_pkcs1_sha384',
    'rsa_pss_rsae_sha512', 'rsa_pkcs1_sha512'
  ].join(':'),
  honorCipherOrder: true,
  ALPNProtocols: ['h2', 'http/1.1']
};

const RUSTLS_TLS = {
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
  ciphers: ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305'].join(':'),
  ecdhCurve: 'X25519:P-256:P-384:P-521',
  honorCipherOrder: true,
  ALPNProtocols: ['h2', 'http/1.1']
};

const VERSION_MANIFEST = JSON.parse(readFileSync(new URL('./fingerprint-versions.json', import.meta.url), 'utf8'));
let CLIENT_VERSIONS = Object.freeze({ ...VERSION_MANIFEST.versions });
if (process.env.FINGERPRINT_VERSIONS_FILE) {
  const saved = JSON.parse(readFileSync(process.env.FINGERPRINT_VERSIONS_FILE, 'utf8'));
  CLIENT_VERSIONS = Object.freeze({ ...CLIENT_VERSIONS, ...saved.versions });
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
function chromeMajor() {
  return String(clientVersion('chrome')).split('.')[0] || '160';
}

const CHROME_H2 = { headerTableSize: 65536, enablePush: false, initialWindowSize: 6291456, maxHeaderListSize: 262144, maxConcurrentStreams: 1000 };
const CODEX_H2 = { headerTableSize: 4096, enablePush: false, initialWindowSize: 65535, maxFrameSize: 16384, maxHeaderListSize: 65535 };
const browserHeaders = () => ({
  'accept-language': 'en-US,en;q=0.9',
  'sec-ch-ua': `"Chromium";v="${chromeMajor()}", "Not_A Brand";v="24", "Google Chrome";v="${chromeMajor()}"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"'
});

function createProfiles() { return {
  auto: { label: '自动（透传客户端 UA，缺失时用 Codex）', passthrough: true, fallback: 'codex', tls: RUSTLS_TLS, h2: CODEX_H2 },
  passthrough: { label: '原样透传客户端请求头', passthrough: true, tls: RUSTLS_TLS, h2: CHROME_H2 },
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
    tls: RUSTLS_TLS, h2: CHROME_H2
  },
  opencode: { label: 'OpenCode', headers: { 'user-agent': `opencode/${clientVersion('opencode')} (linux x64)`, 'x-opencode-client': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  zcode: { label: 'ZCode', headers: { 'user-agent': `ZCode/${clientVersion('zcode')} (darwin arm64)`, 'x-zcode-client': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  deepseek: { label: 'DeepSeek Harness', headers: { 'user-agent': `DeepSeek-Harness/${clientVersion('deepseek')}`, 'x-client-name': 'deepseek-harness' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  hermes: { label: 'Hermes Agent', headers: { 'user-agent': `HermesAgent/${clientVersion('hermes')}`, 'x-client-name': 'hermes' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  minis: { label: 'MiniS', headers: { 'user-agent': `MiniS/${clientVersion('minis')}`, 'x-client-name': 'minis' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  workbuddy: { label: 'WorkBuddy', headers: { 'user-agent': `WorkBuddy/${clientVersion('workbuddy')}`, 'x-client-name': 'workbuddy' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  cursor: { label: 'Cursor', headers: { 'user-agent': `Cursor/${clientVersion('cursor')} (darwin arm64)`, 'x-cursor-client-version': clientVersion('cursor'), 'x-cursor-client-type': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  pi: { label: 'pi / omp', headers: { 'user-agent': `pi/${clientVersion('pi')} (omp)`, 'x-client-name': 'pi' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  qoder: { label: 'Qoder', headers: { 'user-agent': `Qoder/${clientVersion('qoder')}`, 'x-client-name': 'qoder' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  kilo: { label: 'Kilo Code', headers: { 'user-agent': `Kilo-Code/${clientVersion('kilo')}`, 'x-client-name': 'kilo' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  cline: { label: 'Cline', headers: { 'user-agent': `Cline/${clientVersion('cline')}`, 'x-client-name': 'cline' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  roo: { label: 'Roo Code', headers: { 'user-agent': `Roo-Code/${clientVersion('roo')}`, 'x-client-name': 'roo' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  trae: { label: 'Trae', headers: { 'user-agent': `Trae/${clientVersion('trae')}`, 'x-client-name': 'trae' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  copilot: { label: 'GitHub Copilot', headers: { 'user-agent': `GitHubCopilot/${clientVersion('copilot')} (darwin arm64)`, 'x-client-name': 'copilot' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  grok: { label: 'Grok CLI', headers: { 'user-agent': `grok-cli/${clientVersion('grok')}`, 'x-client-name': 'grok' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  chrome: {
    label: `Chrome ${chromeMajor()}（浏览器）`,
    headers: {
      'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${clientVersion('chrome')} Safari/537.36`,
      accept: 'application/json', ...browserHeaders(),
      'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-site',
      'accept-encoding': 'gzip, deflate, br, zstd'
    },
    tls: CHROME_TLS, h2: CHROME_H2
  },
  node: { label: 'Node 默认', headers: {}, tls: undefined, h2: undefined }
};

}
export let PROFILES = createProfiles();
export const PROFILE_NAMES = Object.keys(PROFILES);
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