const PASSTHROUGH_HEADERS = [
  'user-agent', 'accept', 'accept-language',
  'originator', 'version', 'session_id', 'x-client-name', 'x-client-version',
  'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os', 'x-stainless-arch',
  'x-stainless-runtime', 'x-stainless-runtime-version', 'x-stainless-retry-count',
  'anthropic-beta', 'anthropic-version', 'anthropic-dangerous-direct-browser-access', 'x-app',
  'openai-beta', 'x-title', 'x-opencode-client', 'x-zcode-client', 'x-cursor-client-version', 'x-cursor-client-type'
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

const CHROME_H2 = { headerTableSize: 65536, enablePush: false, initialWindowSize: 6291456, maxHeaderListSize: 262144, maxConcurrentStreams: 1000 };
const BROWSER_HEADERS = {
  'accept-language': 'en-US,en;q=0.9',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"'
};

export const PROFILES = {
  auto: { label: '自动（透传客户端 UA，缺失时用 Codex）', passthrough: true, fallback: 'codex', tls: RUSTLS_TLS, h2: CHROME_H2 },
  passthrough: { label: '原样透传客户端请求头', passthrough: true, tls: RUSTLS_TLS, h2: CHROME_H2 },
  codex: {
    label: 'Codex CLI',
    headers: {
      'user-agent': 'codex_cli_rs/0.50.0 (Windows 11; x86_64) codex-cli/0.50.0',
      originator: 'codex_cli_rs', version: '0.50.0',
      accept: 'text/event-stream', 'openai-beta': 'responses=experimental'
    },
    tls: RUSTLS_TLS, h2: CHROME_H2
  },
  'claude-code': {
    label: 'Claude Code',
    headers: {
      'user-agent': 'claude-cli/1.0.71 (external, cli)', 'x-app': 'cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    tls: RUSTLS_TLS, h2: CHROME_H2
  },
  opencode: { label: 'OpenCode', headers: { 'user-agent': 'opencode/0.6.3 (linux x64)', 'x-opencode-client': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  zcode: { label: 'ZCode', headers: { 'user-agent': 'ZCode/1.2.0 (darwin arm64)', 'x-zcode-client': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  deepseek: { label: 'DeepSeek Harness', headers: { 'user-agent': 'DeepSeek-Harness/1.0.4', 'x-client-name': 'deepseek-harness' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  hermes: { label: 'Hermes Agent', headers: { 'user-agent': 'HermesAgent/0.9.2', 'x-client-name': 'hermes' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  minis: { label: 'MiniS', headers: { 'user-agent': 'MiniS/1.0.3', 'x-client-name': 'minis' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  workbuddy: { label: 'WorkBuddy', headers: { 'user-agent': 'WorkBuddy/2.1.0', 'x-client-name': 'workbuddy' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  cursor: { label: 'Cursor', headers: { 'user-agent': 'Cursor/0.48.5 (darwin arm64)', 'x-cursor-client-version': '0.48.5', 'x-cursor-client-type': 'cli' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  pi: { label: 'pi / omp', headers: { 'user-agent': 'pi/0.9.4 (omp)', 'x-client-name': 'pi' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  qoder: { label: 'Qoder', headers: { 'user-agent': 'Qoder/0.9.1', 'x-client-name': 'qoder' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  kilo: { label: 'Kilo Code', headers: { 'user-agent': 'Kilo-Code/1.4.2', 'x-client-name': 'kilo' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  cline: { label: 'Cline', headers: { 'user-agent': 'Cline/3.4.1', 'x-client-name': 'cline' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  roo: { label: 'Roo Code', headers: { 'user-agent': 'Roo-Code/3.24.0', 'x-client-name': 'roo' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  trae: { label: 'Trae', headers: { 'user-agent': 'Trae/1.3.0', 'x-client-name': 'trae' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  copilot: { label: 'GitHub Copilot', headers: { 'user-agent': 'GitHubCopilot/1.250.0 (darwin arm64)', 'x-client-name': 'copilot' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  grok: { label: 'Grok CLI', headers: { 'user-agent': 'grok-cli/0.1.6', 'x-client-name': 'grok' }, tls: RUSTLS_TLS, h2: CHROME_H2 },
  chrome: {
    label: 'Chrome 131（浏览器）',
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      accept: 'application/json', ...BROWSER_HEADERS,
      'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-site',
      'accept-encoding': 'gzip, deflate, br, zstd'
    },
    tls: CHROME_TLS, h2: CHROME_H2
  },
  node: { label: 'Node 默认', headers: {}, tls: undefined, h2: undefined }
};

export const PROFILE_NAMES = Object.keys(PROFILES);

export function resolveProfile(name) {
  const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
  return { name: PROFILES[key] ? key : 'auto', profile: PROFILES[key] ?? PROFILES.auto };
}

function pickInboundHeaders(inbound) {
  const picked = {};
  if (!inbound) return picked;
  for (const name of PASSTHROUGH_HEADERS) {
    const value = inbound[name];
    if (typeof value === 'string' && value) picked[name] = value;
  }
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
  }

  delete identity.accept;
  delete identity['accept-encoding'];
  const merged = { ...base, ...identity };
  if (accept && (!merged.accept || !/text\/event-stream|json/i.test(String(merged.accept)))) merged.accept = accept;
  if (wireProtocol === 'anthropic') merged['anthropic-version'] = merged['anthropic-version'] || '2023-06-01';
  if (!merged['user-agent']) merged['user-agent'] = PROFILES.codex.headers['user-agent'];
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