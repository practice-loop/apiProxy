const state = { token: sessionStorage.getItem('relayAdminToken') || '', page: 'overview', overview: null, upstreams: [], routes: [], keys: [] };
const content = document.querySelector('#content');
const authBackdrop = document.querySelector('#auth-backdrop');
const modalBackdrop = document.querySelector('#modal-backdrop');
const modalBody = document.querySelector('#modal-body');
const toastStack = document.querySelector('#toast-stack');
const titles = { overview: '总览', upstreams: '上游渠道', routes: '模型路由', keys: '访问密钥' };
const FINGERPRINT_LABELS = {
  auto: '自动（透传客户端 UA，缺失用 Codex）', passthrough: '原样透传客户端请求头', codex: 'Codex CLI',
  'claude-code': 'Claude Code', opencode: 'OpenCode', zcode: 'ZCode', deepseek: 'DeepSeek Harness',
  hermes: 'Hermes Agent', minis: 'MiniS', workbuddy: 'WorkBuddy', cursor: 'Cursor', pi: 'pi / omp',
  qoder: 'Qoder', kilo: 'Kilo Code', cline: 'Cline', roo: 'Roo Code', trae: 'Trae',
  copilot: 'GitHub Copilot', grok: 'Grok CLI', chrome: 'Chrome 131（浏览器）', node: 'Node 默认'
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function fmtNumber(value) { return new Intl.NumberFormat('zh-CN').format(Number(value ?? 0)); }
function fmtDate(value) { return value ? new Date(Number(value)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'; }
function toast(message, type = 'success') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  toastStack.append(item);
  setTimeout(() => item.remove(), 3300);
}
function setAuthVisible(visible) {
  authBackdrop.classList.toggle('hidden', !visible);
  if (visible) setTimeout(() => document.querySelector('#admin-token').focus(), 20);
}
async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set('authorization', `Bearer ${state.token}`);
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(`/admin/api${path}`, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    state.token = '';
    sessionStorage.removeItem('relayAdminToken');
    setAuthVisible(true);
  }
  if (!response.ok) throw new Error(data.error?.message || `请求失败 (${response.status})`);
  return data;
}
async function refreshData() {
  const [overview, upstreams, routes, keys] = await Promise.all([
    api('/overview'), api('/upstreams'), api('/routes'), api('/keys')
  ]);
  state.overview = overview;
  state.upstreams = upstreams.data;
  state.routes = routes.data;
  state.keys = keys.data;
  document.querySelector('#nav-upstreams').textContent = state.upstreams.length;
  document.querySelector('#nav-routes').textContent = state.routes.filter((route) => route.effective_enabled).length;
  document.querySelector('#nav-keys').textContent = state.keys.filter((key) => key.enabled).length;
  renderPage();
}
function heading(title, subtitle, action = '') {
  return `<div class="page-heading"><div><div class="eyebrow">CONTROL PLANE / ${esc(title).toUpperCase()}</div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div>${action ? `<div class="heading-actions">${action}</div>` : ''}</div>`;
}
function badge(enabled, yes = '启用', no = '已停用') {
  return `<span class="badge ${enabled ? 'badge-on' : 'badge-off'}">${enabled ? yes : no}</span>`;
}
function emptyState(icon, title, detail, button = '') {
  return `<div class="empty-state"><div class="empty-icon">${icon}</div><strong>${esc(title)}</strong><p>${esc(detail)}</p>${button}</div>`;
}
function renderOverview() {
  const overview = state.overview || {};
  const upstreams = state.upstreams.slice(0, 5);
  const recent = overview.recent || [];
  const inputTokens = Number(overview.input_tokens_24h || 0);
  const outputTokens = Number(overview.output_tokens_24h || 0);
  const tokenTotal = inputTokens + outputTokens;
  const inputShare = tokenTotal ? Math.round(inputTokens / tokenTotal * 100) : 50;
  return `${heading('总览', '查看渠道状态、模型覆盖与最近的网关请求。', '<button class="button button-secondary" data-page="routes">查看模型路由 <span>→</span></button>')}
    <section class="stats-grid">
      <article class="stat-card"><div class="stat-head"><span>已启用上游</span><span class="stat-icon">⇄</span></div><div class="stat-value">${fmtNumber(overview.upstreams_enabled)}</div><div class="stat-foot">共配置 ${fmtNumber(overview.upstreams_total)} 个渠道</div></article>
      <article class="stat-card"><div class="stat-head"><span>启用模型路由</span><span class="stat-icon">⌘</span></div><div class="stat-value">${fmtNumber(overview.routes_enabled)}</div><div class="stat-foot">覆盖 ${fmtNumber(overview.models_total)} 个模型别名</div></article>
      <article class="stat-card"><div class="stat-head"><span>控制台客户端密钥</span><span class="stat-icon">⌑</span></div><div class="stat-value">${fmtNumber(overview.keys_enabled)}</div><div class="stat-foot">不含环境变量配置的 bootstrap key</div></article>
      <article class="stat-card"><div class="stat-head"><span>近 24 小时请求</span><span class="stat-icon">↗</span></div><div class="stat-value">${fmtNumber(overview.requests_24h)}</div><div class="stat-foot">输入 ${fmtNumber(overview.input_tokens_24h)} · 输出 ${fmtNumber(overview.output_tokens_24h)} tokens</div></article>
    </section>
    <section class="overview-grid">
      <article class="panel"><div class="panel-header"><div><div class="panel-title">上游渠道</div><div class="panel-subtitle">已登记渠道及其启用状态</div></div><button class="text-link" data-page="upstreams">管理渠道 →</button></div>
        ${upstreams.length ? `<div class="status-list">${upstreams.map((item) => `<div class="status-row"><div class="provider"><span class="provider-mark">${esc(item.name.slice(0, 1).toUpperCase())}</span><div class="provider-copy"><strong>${esc(item.name)}</strong><small>${esc(item.base_url)}</small></div></div><span class="route-count">${state.routes.filter((route) => route.upstream_id === item.id && route.effective_enabled).length} routes</span>${badge(item.enabled)}</div>`).join('')}</div>` : emptyState('⇄', '还没有上游渠道', '添加渠道后即可配置模型别名与分发权重。', '<button class="button button-primary button-small" data-action="add-upstream">添加上游</button>')}
      </article>
      <article class="panel"><div class="panel-header"><div><div class="panel-title">请求用量</div><div class="panel-subtitle">最近 24 小时记录的请求量</div></div><span class="badge badge-on">本地统计</span></div>
        <div class="traffic-card"><div class="traffic-total">${fmtNumber(overview.requests_24h)}</div><div class="traffic-caption">次请求 · ${fmtNumber(tokenTotal)} tokens</div><div class="usage-legend"><span>输入 ${fmtNumber(inputTokens)}</span><span>输出 ${fmtNumber(outputTokens)}</span></div><div class="usage-track" aria-label="输入 token 占比 ${inputShare}%"><span style="width:${inputShare}%"></span></div></div>
      </article>
    </section>
    <section class="table-card"><div class="table-toolbar"><div><h2>最近请求</h2><p>记录不包含提示词、请求正文或密钥内容</p></div><button class="text-link" data-page="routes">路由设置 →</button></div>
      ${recent.length ? `<div class="table-wrap"><table><thead><tr><th>请求 ID</th><th>模型别名</th><th>上游</th><th>状态</th><th>耗时</th><th>时间</th></tr></thead><tbody>${recent.map((item) => `<tr><td class="cell-mono">${esc(item.request_id.slice(0, 14))}…</td><td class="cell-primary">${esc(item.public_model || '—')}</td><td>${esc(item.upstream_name || '—')}</td><td>${badge(Number(item.status) < 400, String(item.status), String(item.status))}</td><td class="cell-mono">${fmtNumber(item.duration_ms)} ms</td><td>${fmtDate(item.created_at)}</td></tr>`).join('')}</tbody></table></div>` : emptyState('↗', '暂无请求记录', 'API 请求经过路由后会出现在这里。')}
    </section>`;
}
function renderUpstreams() {
  const action = '<button class="button button-primary" data-action="add-upstream"><span>＋</span> 添加上游</button>';
  const rows = state.upstreams.map((item) => {
    const routed = state.routes.filter((route) => route.upstream_id === item.id).length;
    return `<tr><td><div class="provider-copy"><strong>${esc(item.name)}</strong><small>${esc(item.protocol.toUpperCase())} · ${esc(item.fingerprint ?? 'auto')} · ${esc(item.base_url)}${item.request_passthrough?.length ? ` · 透传: ${esc(item.request_passthrough.join(','))}` : ''}${item.privacy_config ? ` · 脱敏:${esc(item.privacy_config.action ?? 'mask')}` : ''}</small></div></td><td>${badge(item.enabled)}</td><td>${item.auto_route ? '<span class="badge badge-on">自动路由</span>' : '<span class="badge badge-off">仅显式路由</span>'}</td><td>${item.has_api_key ? '<span class="badge badge-on">已加密保存</span>' : '<span class="badge badge-warn">缺少凭据</span>'}</td><td><span class="key-prefix">${fmtNumber(item.model_count ?? 0)} 个模型</span> <span class="muted">/ ${fmtNumber(routed)} 条路由</span></td><td>${fmtDate(item.updated_at)}</td><td><div class="row-actions"><button class="action-button" data-action="discover-models" data-id="${esc(item.id)}">拉取模型</button><button class="action-button" data-action="select-import-models" data-id="${esc(item.id)}">选择导入</button><button class="action-button" data-action="edit-upstream" data-id="${esc(item.id)}">编辑</button><button class="action-button danger" data-action="delete-upstream" data-id="${esc(item.id)}">删除</button></div></td></tr>`;
  }).join('');
  return `${heading('上游渠道', '维护上游地址、凭据与渠道开关；模型列表从上游自动拉取，可一键导入为路由。', action)}
    <div class="table-card"><div class="table-toolbar"><div><h2>渠道列表 <span class="muted">(${state.upstreams.length})</span></h2><p>凭据使用 AES-256-GCM 加密后保存在本地 SQLite 数据库中。</p></div><label class="search-box"><span>⌕</span><input id="table-search" placeholder="搜索名称或地址" aria-label="搜索上游"></label></div>
      ${rows ? `<div class="table-wrap"><table><thead><tr><th>渠道</th><th>状态</th><th>未映射模型</th><th>凭据</th><th>模型</th><th>最近更新</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState('⇄', '添加你的第一个上游', '保存后会向上游 /models 自动拉取模型列表，再点“导入全部”即可生成路由，无需逐个手填。', '<button class="button button-primary button-small" data-action="add-upstream">配置上游渠道</button>')}
    </div>
    <div class="panel" style="margin-top:15px"><div class="panel-title">分发方式</div><div class="panel-subtitle">同一公开模型绑定多个启用路由后，网关按权重执行平滑加权轮询。修改渠道或路由开关后即时生效，不需重启。</div></div>`;
}
function renderRoutes() {
  const action = '<button class="button button-primary" data-action="add-route"><span>＋</span> 添加模型路由</button>';
  const rows = state.routes.map((route) => `<tr><td class="cell-primary">${esc(route.public_model)}</td><td><div class="provider-copy"><strong>${esc(route.upstream_name)}</strong><small>${esc(route.upstream_model)}</small></div></td><td><span class="key-prefix">${fmtNumber(route.weight)}</span></td><td>${badge(route.effective_enabled)}</td><td>${fmtDate(route.updated_at)}</td><td><div class="row-actions"><button class="action-button" data-action="edit-route" data-id="${esc(route.id)}">编辑</button><button class="action-button danger" data-action="delete-route" data-id="${esc(route.id)}">删除</button></div></td></tr>`).join('');
  return `${heading('模型路由', '模型路由是可选的：未映射模型会按渠道的“自动路由”设置直接透传。这里只用于改别名或指定权重。', action)}
    <div class="table-card"><div class="table-toolbar"><div><h2>显式路由 <span class="muted">(${state.routes.length})</span></h2><p>权重越高，平滑轮询中分配到的请求比例越大。</p></div><label class="search-box"><span>⌕</span><input id="table-search" placeholder="搜索模型、渠道" aria-label="搜索路由"></label></div>
      ${rows ? `<div class="table-wrap"><table><thead><tr><th>客户端模型别名</th><th>上游映射</th><th>权重</th><th>状态</th><th>最近更新</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState('⌘', '还没有模型路由', '渠道开启“自动路由”后无需在此配置：客户端直接使用上游模型名即可。', state.upstreams.length ? '<button class="button button-primary button-small" data-action="add-route">添加模型路由</button>' : '<button class="button button-secondary button-small" data-page="upstreams">先添加上游渠道</button>')}
    </div><div class="panel" style="margin-top:15px"><div class="panel-title">路由示例</div><div class="panel-subtitle"><span class="code-inline">public-model → channel/model-id</span>。多个渠道可共用一个公开别名，例如 <span class="code-inline">fast-model → Provider A/model-x</span> 与 <span class="code-inline">fast-model → Provider B/model-y</span>，然后按权重分发。</div></div>`;
}
function renderKeys() {
  const action = '<button class="button button-secondary" data-action="bulk-revoke-keys">批量吊销</button><button class="button button-primary" data-action="add-key"><span>＋</span> 批量创建密钥</button>';
  const rows = state.keys.map((key) => `<tr><td>${key.enabled ? `<input type="checkbox" data-key-select value="${esc(key.id)}" aria-label="选择密钥 ${esc(key.name)}">` : ''}</td><td><div class="cell-primary">${esc(key.name)}</div><small class="muted">创建于 ${fmtDate(key.created_at)}</small></td><td><code class="key-prefix">gw_${esc(key.prefix)}.…</code></td><td class="access-models">${key.allowed_models?.length ? key.allowed_models.map((model) => `<span class="key-prefix">${esc(model)}</span> `).join('') : '<span class="muted">无模型权限</span>'}</td><td>${badge(key.enabled, '有效', '已吊销')}</td><td>${fmtDate(key.last_used_at)}</td><td><div class="row-actions">${key.enabled ? `${key.has_secret ? `<button class="action-button" data-action="copy-key" data-id="${esc(key.id)}">复制</button>` : '<span class="muted">旧密钥</span>'}<button class="action-button danger" data-action="revoke-key" data-id="${esc(key.id)}">吊销</button>` : '<span class="muted">—</span>'}</div></td></tr>`).join('');
  return `${heading('访问密钥', '创建独立客户端密钥，可限制可调用的公开模型。', action)}
    <div class="table-card"><div class="table-toolbar"><div><h2>客户端密钥 <span class="muted">(${state.keys.length})</span></h2><p>密钥仅能调用已启用路由模型；新密钥只在创建时展示。</p></div><label class="search-box"><span>⌕</span><input id="table-search" placeholder="搜索名称或前缀" aria-label="搜索密钥"></label></div>
      ${rows ? `<div class="table-wrap"><table><thead><tr><th>选择</th><th>名称</th><th>前缀</th><th>模型权限</th><th>状态</th><th>最近使用</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState('⌑', '还没有客户端密钥', '创建密钥后，客户端即可通过 Authorization: Bearer 调用网关。', '<button class="button button-primary button-small" data-action="add-key">创建访问密钥</button>')}
    </div><div class="panel" style="margin-top:15px"><div class="panel-title">客户端 Base URL</div><div class="panel-subtitle"><span class="code-inline">http://你的网关地址/v1</span> · 端点：<span class="code-inline">/chat/completions</span> 和 <span class="code-inline">/models</span></div></div>`;
}
function renderPage() {
  document.querySelector('#crumb-title').textContent = titles[state.page];
  const renderers = { overview: renderOverview, upstreams: renderUpstreams, routes: renderRoutes, keys: renderKeys };
  content.innerHTML = renderers[state.page]();
  document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.page === state.page));
}
function openModal(title, eyebrow, body, onSubmit) {
  document.querySelector('#modal-title').textContent = title;
  document.querySelector('#modal-eyebrow').textContent = eyebrow;
  modalBody.innerHTML = body;
  modalBackdrop.classList.remove('hidden');
  const form = modalBody.querySelector('form');
  if (form && onSubmit) form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    const error = form.querySelector('.form-error');
    button.disabled = true;
    error.textContent = '';
    try { await onSubmit(new FormData(form)); }
    catch (err) { error.textContent = err.message; button.disabled = false; }
  });
  modalBody.querySelector('[autofocus]')?.focus();
}
function closeModal() { modalBackdrop.classList.add('hidden'); modalBody.innerHTML = ''; }
function upstreamForm(item = null) {
  const editing = Boolean(item);
  openModal(editing ? '编辑上游渠道' : '添加上游渠道', 'UPSTREAM PROVIDER', `<form class="form-grid">
    <label class="field"><span class="field-label">渠道名称</span><input name="name" required maxlength="120" value="${esc(item?.name)}" placeholder="例如：Provider A" autofocus></label>
    <label class="field"><span class="field-label">渠道协议</span><select name="protocol"><option value="responses" ${(item?.protocol ?? 'responses') === 'responses' ? 'selected' : ''}>OpenAI Responses API</option><option value="openai" ${item?.protocol === 'openai' ? 'selected' : ''}>OpenAI Chat Completions API</option><option value="anthropic" ${item?.protocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages API</option><option value="raw" ${item?.protocol === 'raw' ? 'selected' : ''}>Raw 透传（任意 OpenAI 兼容上游）</option></select><span class="field-hint">Responses 发送到 /responses；OpenAI 发送到 /chat/completions；Anthropic 发送到 /v1/messages；Raw 按客户端原始路径透传，请求体除 model 外一字不改，新上游零适配。</span></label>
    <label class="field"><span class="field-label">API Base URL</span><input name="base_url" type="url" required value="${esc(item?.base_url)}" placeholder="https://api.example.com/v1"><span class="field-hint">OpenAI/Responses 填入带 /v1 的 API base URL；Anthropic 可填 https://api.anthropic.com 或 https://api.anthropic.com/v1。仅支持 HTTPS；本地回环地址可用 HTTP。</span></label>
    <label class="field"><span class="field-label">模型列表（可选，逗号或换行分隔）</span><textarea name="models" placeholder="留空则保存后自动请求上游 /models">${esc(item?.models_hint ?? '')}</textarea><span class="field-hint">上游没有 /models 时，把模型 ID 粘进来，保存后会直接批量生成路由。</span></label>
    <label class="field"><span class="field-label">上游 API Key ${editing ? '（留空保持不变）' : ''}</span><input name="api_key" type="password" autocomplete="new-password" ${editing ? '' : 'required'} placeholder="${editing ? '••••••••••••••（已加密保存）' : 'sk-…'}"><span class="field-hint">凭据加密保存，不会在列表或编辑表单中回显。</span></label>
    <label class="check-row"><input type="checkbox" name="enabled" ${item?.enabled !== false ? 'checked' : ''}> 启用此上游参与路由</label>
    <label class="check-row"><input type="checkbox" name="auto_route" ${item?.auto_route !== false ? 'checked' : ''}> 自动路由未映射模型（免配置，直接把客户端模型名透传给上游）</label>
    <label class="field"><span class="field-label">客户端指纹伪装</span>
      <select name="fingerprint">${['auto','passthrough','codex','claude-code','opencode','zcode','deepseek','hermes','minis','workbuddy','cursor','pi','qoder','kilo','cline','roo','trae','copilot','grok','chrome','node'].map((name) => `<option value="${name}" ${(item?.fingerprint ?? 'auto') === name ? 'selected' : ''}>${FINGERPRINT_LABELS[name] ?? name}</option>`).join('')}</select>
      <span class="field-hint">按选定客户端伪装 User-Agent、originator、anthropic-beta 等请求头与 TLS/HTTP2 握手特征。auto 透传当前客户端的 UA。</span>
    </label>
    <label class="field"><span class="field-label">附加请求头（JSON，可选）</span><textarea name="extra_headers" placeholder='{"x-custom":"1"}'>${item?.extra_headers ? esc(JSON.stringify(item.extra_headers)) : ''}</textarea><span class="field-hint">最后覆盖写入，用于补充上游要求的特定头。</span></label>
    <label class="field"><span class="field-label">透传请求字段（可选，逗号分隔）</span><input name="request_passthrough" value="${esc((item?.request_passthrough ?? []).join(','))}" placeholder="reasoning,thinking,enable_thinking,top_k"><span class="field-hint">把这些客户端请求体顶层字段原样透传给上游（思考链开关、私有参数等）。以后上游出新参数，在这里加字段名即可，无需改代码。</span></label>
    <label class="field"><span class="field-label">出站脱敏（JSON，可选，公益站/不受信上游建议开启）</span><textarea name="privacy_config" placeholder='{"enabled":true,"action":"mask","literals":["王小明","PROJ-3021"],"patterns":["PROJ-\\\\d{4}"],"block_classes":["api_key","private_key"],"allowlist":["gateway.example.com"]}'>${item?.privacy_config ? esc(JSON.stringify(item.privacy_config)) : ''}</textarea><span class="field-hint">请求发给上游前脱敏。action：mask 掩码 / hash 固定假名（同值全程一致）/ redact 占位符；literals 字面量逐条替换；patterns 自定义正则；block_classes 命中直接 400 拒发（内容零出站），可选 private_key/api_key/jwt/id_card/phone/email/bank_card/ipv4/password_field；allowlist 原样豁免。内置规则默认含私钥/密钥/JWT/身份证/手机号/邮箱/银行卡/IP/密码字段，builtin:false 可关。</span></label>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit">${editing ? '保存修改' : '添加渠道'}</button></div>
  </form>`, async (formData) => {
    const extraRaw = String(formData.get('extra_headers') ?? '').trim();
    let extraHeaders = null;
    if (extraRaw) {
      try { extraHeaders = JSON.parse(extraRaw); }
      catch { throw new Error('附加请求头必须是合法 JSON 对象'); }
      if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) throw new Error('附加请求头必须是 JSON 对象');
    }
    const passthroughRaw = String(formData.get('request_passthrough') ?? '').trim();
    const privacyRaw = String(formData.get('privacy_config') ?? '').trim();
    let privacyConfig = null;
    if (privacyRaw) {
      try { privacyConfig = JSON.parse(privacyRaw); }
      catch { throw new Error('出站脱敏必须是合法 JSON 对象'); }
      if (!privacyConfig || typeof privacyConfig !== 'object' || Array.isArray(privacyConfig)) throw new Error('出站脱敏必须是 JSON 对象');
    }
    const body = { name: formData.get('name'), protocol: formData.get('protocol'), base_url: formData.get('base_url'), api_key: formData.get('api_key'), enabled: formData.has('enabled'), auto_route: formData.has('auto_route'), fingerprint: formData.get('fingerprint'), extra_headers: extraHeaders, request_passthrough: passthroughRaw || null, privacy_config: privacyConfig };
    const manual = String(formData.get('models') ?? '').split(/[,\n\r]/).map((value) => value.trim()).filter(Boolean);
    const saved = await api(editing ? `/upstreams/${encodeURIComponent(item.id)}` : '/upstreams', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
    closeModal();
    try {
      await refreshData();
      if (manual.length) {
        const imported = await api(`/upstreams/${encodeURIComponent(saved.id)}/import`, { method: 'POST', body: JSON.stringify({ models: manual }) });
        await refreshData();
        toast(`${editing ? '上游渠道已更新' : '上游渠道已添加'}，已按清单创建 ${imported.created} 条路由`);
        return;
      }
      toast(`${editing ? '上游渠道已更新' : '上游渠道已添加'}，后台正在拉取模型；刷新列表后可查看结果`);
    } catch (error) {
      toast(`上游已保存，但刷新失败：${error.message}`, 'error');
    }
  });
}
function routeForm(route = null) {
  if (!state.upstreams.length) { toast('请先添加至少一个上游渠道', 'error'); state.page = 'upstreams'; renderPage(); return; }
  const editing = Boolean(route);
  const options = state.upstreams.map((item) => `<option value="${esc(item.id)}" ${route?.upstream_id === item.id ? 'selected' : ''}>${esc(item.name)}${item.enabled ? '' : '（已停用）'}</option>`).join('');
  openModal(editing ? '编辑模型路由' : '添加模型路由', 'MODEL ROUTING', `<form class="form-grid">
    <label class="field"><span class="field-label">上游渠道</span><select name="upstream_id" required>${options}</select><span class="field-hint" id="model-source-hint">选择渠道后会载入已发现的模型。</span></label>
    <div class="form-row"><label class="field"><span class="field-label">客户端模型别名</span><input name="public_model" required maxlength="160" value="${esc(route?.public_model)}" placeholder="例如：fast-model" autofocus></label><label class="field"><span class="field-label">上游模型 ID</span><input name="upstream_model" required maxlength="160" list="upstream-model-options" value="${esc(route?.upstream_model)}" placeholder="选择或输入模型 ID"><datalist id="upstream-model-options"></datalist></label></div>
    <label class="field"><span class="field-label">分发权重</span><input name="weight" type="number" min="1" max="1000" value="${esc(route?.weight ?? 1)}" required><span class="field-hint">同一公开模型的多个启用路由按权重平滑轮询。范围 1–1000。</span></label>
    <label class="check-row"><input type="checkbox" name="enabled" ${route?.enabled !== false ? 'checked' : ''}> 启用此模型映射</label>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit">${editing ? '保存路由' : '添加路由'}</button></div>
  </form>`, async (formData) => {
    const body = { public_model: formData.get('public_model'), upstream_model: formData.get('upstream_model'), upstream_id: formData.get('upstream_id'), weight: Number(formData.get('weight')), enabled: formData.has('enabled') };
    await api(editing ? `/routes/${encodeURIComponent(route.id)}` : '/routes', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
    closeModal(); await refreshData(); toast(editing ? '模型路由已更新' : '模型路由已添加');
  });
  const select = modalBody.querySelector('[name="upstream_id"]');
  const list = modalBody.querySelector('#upstream-model-options');
  const hint = modalBody.querySelector('#model-source-hint');
  const loadModels = async () => {
    const channel = state.upstreams.find((item) => item.id === select.value);
    if (!channel) return;
    if (!channel.model_count) { hint.textContent = '该渠道尚未拉取模型，可在“上游渠道”点“拉取模型”。仍可手动输入模型 ID。'; return; }
    try {
      const result = await api(`/upstreams/${encodeURIComponent(channel.id)}/models`);
      list.innerHTML = result.data.map((row) => `<option value="${esc(row.model_id)}">${esc(row.display_name ?? row.model_id)}</option>`).join('');
      hint.textContent = `已载入 ${result.data.length} 个模型，可直接选择。`;
    } catch (error) { hint.textContent = `载入模型失败：${error.message}`; }
  };
  select.addEventListener('change', loadModels);
  loadModels();
}
function keyForm() {
  const routedModels = [...new Set(state.routes.filter((route) => route.effective_enabled).map((route) => route.public_model))].sort();
  const modelOptions = routedModels.map((model) => `<label class="check-row"><input type="checkbox" name="models" value="${esc(model)}" checked> ${esc(model)}</label>`).join('');
  openModal('创建访问密钥', 'CLIENT ACCESS', `<form class="form-grid">
    <label class="field"><span class="field-label">密钥名称（每行一个）</span><textarea name="names" required placeholder="production-app\nstaging-app" autofocus></textarea><span class="field-hint">可一次创建多把密钥，最多 100 把。完整密钥只展示一次。</span></label>
    <fieldset class="field"><legend class="field-label">可调用模型</legend>${modelOptions || '<span class="muted">当前没有已启用的显式模型路由；自动发现模型不会授权给客户端密钥。</span>'}</fieldset>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit">批量生成</button></div>
  </form>`, async (formData) => {
    const names = String(formData.get('names') ?? '').split(/[\n\r,]/).map((name) => name.trim()).filter(Boolean);
    if (!names.length || names.length > 100) throw new Error('密钥名称数量需为 1–100');
    const models = [...new Set(formData.getAll('models').flatMap((value) => String(value).split(',').map((model) => model.trim()).filter(Boolean)))];
    const created = await api('/keys/bulk', { method: 'POST', body: JSON.stringify({ keys: names.map((name) => ({ name, models })) }) });
    closeModal(); await refreshData(); showCreatedKeys(created.data); toast(`已创建 ${created.data.length} 把访问密钥`);
  });
}
async function importSelectedModels(upstream) {
  const result = await api(`/upstreams/${encodeURIComponent(upstream.id)}/models`);
  const rows = result.data ?? [];
  const imported = new Set(state.routes.filter((route) => route.upstream_id === upstream.id).map((route) => route.upstream_model));
  const options = rows.map((row) => {
    const exists = imported.has(row.model_id);
    return `<label class="check-row"><input type="checkbox" name="models" value="${esc(row.model_id)}" ${exists ? 'disabled' : 'checked'}> <span>${esc(row.display_name ?? row.model_id)}</span>${exists ? '<span class="muted">已导入</span>' : ''}</label>`;
  }).join('');
  openModal(`选择导入模型 · ${upstream.name}`, 'SELECT MODELS', `<form class="form-grid">
    <label class="field"><span class="field-label">公开模型名前缀（可选）</span><input name="prefix" maxlength="40" placeholder="例如：team-"></label>
    <label class="field"><span class="field-label">路由权重</span><input name="weight" type="number" min="1" max="1000" value="1" required></label>
    <div class="model-select-list">${options || '<span class="muted">没有已发现模型，请先拉取模型列表。</span>'}</div>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit" ${rows.every((row) => imported.has(row.model_id)) ? 'disabled' : ''}>导入所选模型</button></div>
  </form>`, async (formData) => {
    const models = [...new Set(formData.getAll('models').flatMap((value) => String(value).split(',').map((model) => model.trim()).filter(Boolean)))];
    if (!models.length) throw new Error('至少选择一个尚未导入的模型');
    const weight = Number(formData.get('weight'));
    const prefix = String(formData.get('prefix') ?? '').trim();
    const added = await api(`/upstreams/${encodeURIComponent(upstream.id)}/import`, { method: 'POST', body: JSON.stringify({ models, weight, prefix }) });
    closeModal(); await refreshData(); toast(`已导入 ${added.created} 个模型，跳过 ${added.skipped} 个`);
  });
}
function showCreatedKeys(keys) {
  const text = keys.map((key) => `${key.name}\t${key.token}`).join('\n');
  openModal('密钥已生成', 'COPY NOW', `<div class="secret-box"><strong>请立即复制并妥善保存</strong><textarea class="secret-value" id="created-token" readonly rows="${Math.min(keys.length, 12)}">${esc(text)}</textarea><div class="secret-note">共 ${keys.length} 把。完整值只显示本次；关闭窗口后数据库只保留摘要。</div></div><div class="form-actions" style="margin-top:15px"><button type="button" class="button button-secondary" data-close>关闭</button><button type="button" class="button button-primary" id="copy-token">复制全部</button></div>`, null);
  document.querySelector('#copy-token')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); toast('已复制全部密钥'); }
    catch { toast('剪贴板权限不可用，请手动选择并复制', 'error'); }
  });
}
function showCreatedKey(token) {
  openModal('密钥已生成', 'COPY NOW', `<div class="secret-box"><strong>请立即复制并妥善保存</strong><code class="secret-value" id="created-token">${esc(token)}</code><div class="secret-note">完整值只显示本次。关闭窗口后，网关只保留密钥摘要；遗失时请吊销并重新生成。</div></div><div class="form-actions" style="margin-top:15px"><button type="button" class="button button-secondary" data-close>关闭</button><button type="button" class="button button-primary" id="copy-token">复制密钥</button></div>`, null);
  document.querySelector('#copy-token')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(token); toast('已复制到剪贴板'); }
    catch { toast('剪贴板权限不可用，请手动选择并复制', 'error'); }
  });
}
async function removeItem(path, label, successMessage) {
  if (!window.confirm(`确定${label}？此操作会立即影响后续请求。`)) return;
  await api(path, { method: 'DELETE' });
  await refreshData(); toast(successMessage);
}
function showLoginError(message) { document.querySelector('#auth-error').textContent = message; }

document.querySelectorAll('.nav-item').forEach((item) => item.addEventListener('click', () => { state.page = item.dataset.page; renderPage(); document.querySelector('#sidebar').classList.remove('open'); document.querySelector('.mobile-overlay')?.classList.remove('open'); }));
document.querySelector('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  state.token = document.querySelector('#admin-token').value.trim();
  sessionStorage.setItem('relayAdminToken', state.token);
  showLoginError('');
  try { await refreshData(); setAuthVisible(false); }
  catch (error) { state.token = ''; sessionStorage.removeItem('relayAdminToken'); showLoginError(error.message); }
});
document.querySelector('#refresh-btn').addEventListener('click', async () => { try { await refreshData(); toast('数据已刷新'); } catch (error) { toast(error.message, 'error'); } });
document.querySelector('#modal-close').addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (event) => { if (event.target === modalBackdrop || event.target.closest('[data-close]')) closeModal(); });
document.querySelector('#mobile-menu').addEventListener('click', () => {
  document.querySelector('#sidebar').classList.toggle('open');
  document.querySelector('.mobile-overlay').classList.toggle('open');
});
document.querySelector('.mobile-overlay').addEventListener('click', () => { document.querySelector('#sidebar').classList.remove('open'); document.querySelector('.mobile-overlay').classList.remove('open'); });
document.querySelector('#content').addEventListener('click', async (event) => {
  const pageButton = event.target.closest('[data-page]');
  if (pageButton) { state.page = pageButton.dataset.page; renderPage(); return; }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id } = button.dataset;
  const upstream = state.upstreams.find((item) => item.id === id);
  const route = state.routes.find((item) => item.id === id);
  const key = state.keys.find((item) => item.id === id);
  try {
    if (action === 'add-upstream') upstreamForm();
    if (action === 'discover-models' && upstream) {
      const result = await api(`/upstreams/${encodeURIComponent(id)}/discover`, { method: 'POST' });
      await refreshData(); toast(`已拉取 ${result.count} 个模型`);
    }
    if (action === 'import-models' && upstream) {
      if (!window.confirm(`为“${upstream.name}”导入全部已发现模型并生成路由？已存在的路由会自动跳过。`)) return;
      const result = await api(`/upstreams/${encodeURIComponent(id)}/import`, { method: 'POST', body: '{}' });
      await refreshData(); toast(`已创建 ${result.created} 条路由，跳过 ${result.skipped} 条`);
    }
    if (action === 'select-import-models' && upstream) await importSelectedModels(upstream);
    if (action === 'edit-upstream' && upstream) upstreamForm(upstream);
    if (action === 'delete-upstream' && upstream) await removeItem(`/upstreams/${encodeURIComponent(id)}`, `删除“${upstream.name}”并一并删除它的模型路由`, '上游渠道已删除');
    if (action === 'add-route') routeForm();
    if (action === 'edit-route' && route) routeForm(route);
    if (action === 'delete-route' && route) await removeItem(`/routes/${encodeURIComponent(id)}`, `删除模型路由“${route.public_model}”`, '模型路由已删除');
    if (action === 'add-key') keyForm();
    if (action === 'revoke-key' && key) await removeItem(`/keys/${encodeURIComponent(id)}`, `吊销密钥“${key.name}”`, '访问密钥已吊销');
    if (action === 'copy-key' && key) {
      const result = await api(`/keys/${encodeURIComponent(id)}/copy`, { method: 'POST' });
      try { await navigator.clipboard.writeText(result.token); toast(`已复制密钥“${key.name}”`); }
      catch { showCreatedKeys([{ name: key.name, token: result.token }]); }
    }
    if (action === 'bulk-revoke-keys') {
      const ids = [...document.querySelectorAll('[data-key-select]:checked')].map((input) => input.value);
      if (!ids.length) { toast('先勾选要吊销的密钥', 'error'); return; }
      if (!window.confirm(`确定批量吊销 ${ids.length} 把密钥？`)) return;
      const result = await api('/keys/bulk/revoke', { method: 'POST', body: JSON.stringify({ ids }) });
      await refreshData(); toast(`已吊销 ${result.revoked} 把密钥`);
    }
  } catch (error) { toast(error.message, 'error'); }
});
document.querySelector('#content').addEventListener('input', (event) => {
  if (event.target.id !== 'table-search') return;
  const needle = event.target.value.toLowerCase();
  document.querySelectorAll('tbody tr').forEach((row) => { row.hidden = !row.textContent.toLowerCase().includes(needle); });
});
window.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

if (state.token) {
  refreshData().then(() => setAuthVisible(false)).catch((error) => { state.token = ''; sessionStorage.removeItem('relayAdminToken'); setAuthVisible(true); showLoginError(error.message); });
} else {
  setAuthVisible(true);
  renderPage();
}
