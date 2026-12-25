const numberFormatter = new Intl.NumberFormat('zh-CN');
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const timeFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const REFRESH_INTERVAL_MS = 15000;
let refreshSequence = 0;
let activeRefreshController = null;
let lastSuccessfulRefresh = 0;
let refreshInterval = null;
let fingerprintPoll = null;
const refreshStatus = document.querySelector('#refresh-status');
sessionStorage.removeItem('relayAdminToken'); // Discard legacy password storage without reading it.
const emptyStateData = () => ({ page: 'overview', overview: null, upstreams: [], routes: [], keys: [], loaded: false, listResults: {}, requests: { data: [], total: 0, page: 1, page_size: 10 }, pageNo: {}, queries: {}, logFilters: {}, fingerprints: null });
const state = { ...emptyStateData(), token: sessionStorage.getItem('relaySession') || '' };
let sessionTimer;
const content = document.querySelector('#content');
const authBackdrop = document.querySelector('#auth-backdrop');
const modalBackdrop = document.querySelector('#modal-backdrop');
const modalBody = document.querySelector('#modal-body');
const toastStack = document.querySelector('#toast-stack');
const titles = { overview: '总览', upstreams: '上游渠道', routes: '模型路由', keys: '访问密钥', requests: '请求记录', settings: '管理设置' };
const FINGERPRINT_LABELS = {
  auto: '自动（透传客户端 UA，缺失用 Codex）', passthrough: '原样透传客户端请求头', codex: 'Codex CLI',
  'claude-code': 'Claude Code', opencode: 'OpenCode', zcode: 'ZCode', deepseek: 'DeepSeek Harness',
  hermes: 'Hermes Agent', minis: 'MiniS', workbuddy: 'WorkBuddy', cursor: 'Cursor', pi: 'pi / omp',
  qoder: 'Qoder', kilo: 'Kilo Code', cline: 'Cline', roo: 'Roo Code', trae: 'Trae',
  copilot: 'GitHub Copilot', grok: 'Grok CLI', chrome: 'Chrome（浏览器）', node: 'Node 默认'
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function fmtNumber(value) { return numberFormatter.format(Number(value ?? 0)); }
function serverPager(key, result) {
  const pages = Math.max(1, Math.ceil(result.total / result.page_size));
  return `<nav class="pagination" aria-label="${esc(titles[key] ?? '列表')}分页"><span>共 ${fmtNumber(result.total)} 项</span><button class="button button-secondary button-small" data-page-step="-1" data-page-key="${key}" ${result.page === 1 ? 'disabled' : ''}>上一页</button><span>第 ${result.page} / ${pages} 页</span><button class="button button-secondary button-small" data-page-step="1" data-page-key="${key}" ${result.page === pages ? 'disabled' : ''}>下一页</button></nav>`;
}
function fmtDate(value) { return value ? dateFormatter.format(Number(value)) : '—'; }
function toast(message, type = 'success') {
  const item = document.createElement('div');
  item.className = `toast ${type}`;
  item.textContent = message;
  toastStack.append(item);
  setTimeout(() => item.remove(), 3300);
}
function setAuthVisible(visible) {
  document.querySelector('.shell').inert = visible;
  authBackdrop.classList.toggle('hidden', !visible);
  if (visible) {
    const username = document.querySelector('#admin-username');
    const field = username.value.trim() ? document.querySelector('#admin-token') : username;
    field.focus();
  }
}
function lockConsole(message = '') {
  clearInterval(refreshInterval);
  clearTimeout(sessionTimer);
  clearTimeout(fingerprintPoll);
  clearTimeout(state.searchTimer);
  refreshSequence++;
  activeRefreshController?.abort();
  sessionStorage.removeItem('relaySession');
  sessionStorage.removeItem('relayExpires');
  Object.assign(state, emptyStateData(), { token: '' });
  closeModal();
  toastStack.replaceChildren();
  content.replaceChildren();
  document.querySelector('#auth-form').reset();
  for (const counter of document.querySelectorAll('.nav-count')) counter.textContent = '0';
  setRefreshStatus('等待登录');
  setAuthVisible(true);
  showLoginError(message);
}
function scheduleLock(expires) {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => lockConsole('登录已过期，请重新登录'), Math.max(0, expires - Date.now()));
}
async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = state.token;
  if (token) headers.set('authorization', `Session ${token}`);
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(`/admin/api${path}`, { ...options, headers, cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (token !== state.token) throw new DOMException('登录状态已变化', 'AbortError');
  if (response.status === 401 && token) lockConsole(data.error?.message);
  if (!response.ok) {
    const error = new Error(data.error?.message || `请求失败 (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}
function setRefreshStatus(text) { if (refreshStatus) refreshStatus.textContent = text; }
function renderInitialLoading() {
  content.innerHTML = '<section class="panel" aria-live="polite"><div class="panel-title">正在读取控制台数据</div><p class="panel-subtitle">首次加载完成后会自动定时同步。</p><div class="skeleton-line"></div><div class="skeleton-line"></div></section>';
}
function renderInitialLoadError(message) {
  content.innerHTML = `<section class="panel"><div class="panel-title">控制台数据加载失败</div><p class="panel-subtitle">${esc(message)}</p><button class="button button-primary button-small" data-action="retry-load">重新加载</button></section>`;
}
async function refreshData({ render = true } = {}) {
  const sequence = ++refreshSequence;
  activeRefreshController?.abort();
  const controller = new AbortController();
  activeRefreshController = controller;
  setRefreshStatus('正在同步');
  const page = state.page;
  const listPage = ['upstreams', 'routes', 'keys'].includes(page);
  const signal = controller.signal;
  const query = state.queries[page] ?? '';
  const pageNo = state.pageNo[page] ?? 1;
  const path = page === 'overview' ? 'requests' : page;
  const filters = page === 'requests' ? Object.entries(state.logFilters).filter(([, value]) => value)
    .map(([name, value]) => `&${name}=${encodeURIComponent(value)}`).join('') : '';
  const loadPage = number => api(`/${path}?page=${number}&page_size=10&q=${encodeURIComponent(query)}${filters}`, { signal });
  try {
    const [overview, result, fingerprints] = await Promise.all([
      api(page === 'overview' ? '/overview?recent=0' : '/counts', { signal }),
      listPage || path === 'requests' ? loadPage(pageNo) : null,
      page === 'settings' ? api('/fingerprints', { signal }) : null
    ]);
    const last = result ? Math.max(1, Math.ceil(result.total / result.page_size)) : 1;
    const rows = result && pageNo > last ? await loadPage(last) : result;
    if (signal.aborted || sequence !== refreshSequence || state.page !== page || query !== (state.queries[page] ?? '')) return false;
    if (rows) state.pageNo[page] = rows.page;
    if (fingerprints) state.fingerprints = fingerprints;
    state.overview = overview;
    if (listPage) {
      state[page] = rows.data;
      state.listResults[page] = rows;
    } else if (rows) state.requests = rows;
    state.loaded = true;
    lastSuccessfulRefresh = Date.now();
    setRefreshStatus(`更新于 ${timeFormatter.format(new Date(lastSuccessfulRefresh))}`);
    document.querySelector('#nav-upstreams').textContent = overview.upstreams_total ?? 0;
    document.querySelector('#nav-routes').textContent = overview.routes_enabled ?? 0;
    document.querySelector('#nav-keys').textContent = overview.keys_enabled ?? 0;
    if (render) renderPage();
    return true;
  } catch (error) {
    if (sequence === refreshSequence && error.name !== 'AbortError') {
      setRefreshStatus('同步失败');
      if (!state.loaded) renderInitialLoadError(error.message);
    }
    throw error;
  } finally {
    if (activeRefreshController === controller) activeRefreshController = null;
  }
}
async function navigatePage(page) {
  clearTimeout(state.searchTimer);
  state.page = page;
  state.queries[page] ??= '';
  document.querySelector('#sidebar').classList.remove('open');
  document.querySelector('.mobile-overlay')?.classList.remove('open');
  if (!state.token) { renderPage(); return; }
  try { await refreshData(); }
  catch (error) { if (error.name !== 'AbortError' && state.loaded) toast(error.message, 'error'); }
}
function autoRefreshIfStale(force = false) {
  const editing = modalBackdrop && !modalBackdrop.classList.contains('hidden')
    || content.contains(document.activeElement) && document.activeElement.matches('input, textarea, select, button, a');
  if (!document.hidden && state.token && !activeRefreshController && !editing && (force || Date.now() - lastSuccessfulRefresh >= REFRESH_INTERVAL_MS)) {
    refreshData().catch(() => {});
  }
}
function startAutoRefresh() {
  clearInterval(refreshInterval);
  if (!state.token) return;
  refreshInterval = setInterval(() => autoRefreshIfStale(true), REFRESH_INTERVAL_MS);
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
  const upstreams = overview.upstreams_preview ?? state.upstreams.slice(0, 5);
  const recent = state.requests?.data || [];
  const recentPage = state.requests;
  const inputTokens = Number(overview.input_tokens_24h || 0);
  const outputTokens = Number(overview.output_tokens_24h || 0);
  const tokenTotal = inputTokens + outputTokens;
  const inputShare = tokenTotal ? Math.round(inputTokens / tokenTotal * 100) : 0;
  const status = { success: 0, client_error: 0, upstream_error: 0, ...Object.fromEntries((overview.by_status ?? []).map((item) => [item.category, Number(item.requests)])) };
  const totalStatus = Object.values(status).reduce((sum, value) => sum + value, 0);
  const statsBars = (items, metric, label) => {
    if (!items?.length) return '<div class="muted">近 24 小时暂无数据</div>';
    const maximum = Math.max(...items.map((entry) => Number(entry[metric] ?? 0)), 1);
    return items.map((item) => {
      const amount = Number(item[metric] ?? 0);
      return `<div class="metric-row"><div><span title="${esc(item.name)}">${esc(item.name)}</span><strong>${fmtNumber(amount)} ${esc(label)}</strong></div><div class="metric-track"><i style="width:${Math.round(amount / maximum * 100)}%"></i></div><small class="metric-detail">输入 ${fmtNumber(item.input_tokens)} · 输出 ${fmtNumber(item.output_tokens)} tokens</small></div>`;
    }).join('');
  };
  const hourly = overview.hourly ?? [];
  const peak = Math.max(1, ...hourly.map((item) => Number(item.requests)));
  const trend = hourly.map((item) => `<div class="hour-bar" title="${esc(timeFormatter.format(new Date(item.hour)))} · ${item.requests} 次 · ${item.errors} 次失败"><i style="height:${item.requests / peak * 100}%"></i></div>`).join('');
  return `${heading('总览', '查看渠道状态、模型覆盖与最近的网关请求。', '<button class="button button-secondary" data-page="routes">查看模型路由 <span>→</span></button>')}
    <section class="stats-grid">
      <article class="stat-card"><div class="stat-head"><span>已启用上游</span><span class="stat-icon">⇄</span></div><div class="stat-value">${fmtNumber(overview.upstreams_enabled)}</div><div class="stat-foot">共配置 ${fmtNumber(overview.upstreams_total)} 个渠道</div></article>
      <article class="stat-card"><div class="stat-head"><span>启用模型路由</span><span class="stat-icon">⌘</span></div><div class="stat-value">${fmtNumber(overview.routes_enabled)}</div><div class="stat-foot">覆盖 ${fmtNumber(overview.models_total)} 个模型别名</div></article>
      <article class="stat-card"><div class="stat-head"><span>控制台客户端密钥</span><span class="stat-icon">⌑</span></div><div class="stat-value">${fmtNumber(overview.keys_enabled)}</div><div class="stat-foot">不含环境变量配置的 bootstrap key</div></article>
      <article class="stat-card"><div class="stat-head"><span>近 24 小时请求</span><span class="stat-icon">↗</span></div><div class="stat-value">${fmtNumber(overview.requests_24h)}</div><div class="stat-foot">输入 ${fmtNumber(overview.input_tokens_24h)} · 输出 ${fmtNumber(overview.output_tokens_24h)} tokens</div></article>
    </section>
    <section class="panel trend-panel"><div class="panel-header"><div><div class="panel-title">24 小时请求趋势</div><div class="panel-subtitle">每小时调用次数 · 本地时间</div></div><div class="trend-kpis"><span>成功率 <strong>${totalStatus ? (status.success / totalStatus * 100).toFixed(1) : '—'}${totalStatus ? '%' : ''}</strong></span><span>平均耗时 <strong>${fmtNumber(overview.average_ms)} ms</strong></span></div></div><div class="hour-chart" role="img" aria-label="最近24小时每小时请求量，峰值 ${peak} 次">${trend}</div><div class="hour-labels"><span>24 小时前</span><span>12 小时前</span><span>现在</span></div></section>
    <section class="overview-grid">
      <article class="panel"><div class="panel-header"><div><div class="panel-title">上游渠道</div><div class="panel-subtitle">已登记渠道及其启用状态</div></div><button class="text-link" data-page="upstreams">管理渠道 →</button></div>
        ${upstreams.length ? `<div class="status-list">${upstreams.map((item) => `<div class="status-row"><div class="provider"><span class="provider-mark">${esc(item.name.slice(0, 1).toUpperCase())}</span><div class="provider-copy"><strong>${esc(item.name)}</strong><small>${esc(item.base_url)}</small></div></div><span class="route-count">${item.effective_routes ?? state.routes.filter((route) => route.upstream_id === item.id && route.effective_enabled).length} routes</span>${badge(item.enabled)}</div>`).join('')}</div>` : emptyState('⇄', '还没有上游渠道', '添加渠道后即可配置模型别名与分发权重。', '<button class="button button-primary button-small" data-action="add-upstream">添加上游</button>')}
      </article>
      <article class="panel"><div class="panel-header"><div><div class="panel-title">请求用量</div><div class="panel-subtitle">最近 24 小时记录的请求量</div></div><span class="badge badge-on">本地统计</span></div>
        <div class="traffic-card"><div class="traffic-total">${fmtNumber(overview.requests_24h)}</div><div class="traffic-caption">次请求 · ${fmtNumber(tokenTotal)} tokens</div><div class="usage-legend"><span>输入 ${fmtNumber(inputTokens)}</span><span>输出 ${fmtNumber(outputTokens)}</span></div><div class="usage-track" aria-label="输入 token 占比 ${inputShare}%"><span style="width:${inputShare}%"></span></div></div>
      </article>
    </section>
    <section class="analytics-grid"><article class="panel"><div class="panel-header"><div><div class="panel-title">请求结果分类</div><div class="panel-subtitle">按 HTTP 状态段统计，近 24 小时</div></div></div><div class="status-breakdown"><div><i class="success-dot"></i><span>成功</span><strong>${fmtNumber(status.success ?? 0)}</strong></div><div><i class="client-dot"></i><span>客户端错误</span><strong>${fmtNumber(status.client_error ?? 0)}</strong></div><div><i class="upstream-dot"></i><span>上游错误</span><strong>${fmtNumber(status.upstream_error ?? 0)}</strong></div></div><div class="stacked-track" role="img" aria-label="成功 ${status.success ?? 0}，客户端错误 ${status.client_error ?? 0}，上游错误 ${status.upstream_error ?? 0}"><i class="success-fill" style="width:${totalStatus ? status.success * 100 / totalStatus : 0}%"></i><i class="client-fill" style="width:${totalStatus ? status.client_error * 100 / totalStatus : 0}%"></i><i class="upstream-fill" style="width:${totalStatus ? status.upstream_error * 100 / totalStatus : 0}%"></i></div></article>
      <article class="panel"><div class="panel-header"><div><div class="panel-title">渠道请求量</div><div class="panel-subtitle">上游请求与 token 分类</div></div></div>${statsBars(overview.by_provider, 'requests', '次')}</article>
      <article class="panel"><div class="panel-header"><div><div class="panel-title">模型请求量</div><div class="panel-subtitle">客户端公开模型别名</div></div></div>${statsBars(overview.by_model, 'requests', '次')}</article></section>
    <section class="table-card"><div class="table-toolbar"><div><h2>最近请求</h2><p>记录不包含提示词、请求正文或密钥内容</p></div><button class="text-link" data-page="routes">路由设置 →</button></div>
        ${recentPage.total ? `<div class="table-wrap"><table><thead><tr><th>请求 ID</th><th>模型别名</th><th>上游</th><th>状态</th><th>耗时</th><th>时间</th></tr></thead><tbody>${recent.map((item) => `<tr><td class="cell-mono">${esc(item.request_id.slice(0, 14))}…</td><td class="cell-primary">${esc(item.public_model || '—')}</td><td>${esc(item.upstream_name || '—')}</td><td>${badge(Number(item.status) < 400, String(item.status), String(item.status))}</td><td class="cell-mono">${fmtNumber(item.duration_ms)} ms</td><td>${fmtDate(item.created_at)}</td></tr>`).join('')}</tbody></table></div>${serverPager('requests', recentPage)}` : emptyState('↗', '暂无请求记录', 'API 请求经过路由后会出现在这里。')}
    </section>`;
}
function renderUpstreams() {
  const action = '<button class="button button-primary" data-action="add-upstream"><span>＋</span> 添加上游</button>';
  const items = state.upstreams;
  const result = state.listResults.upstreams ?? { total: 0, page: 1, page_size: 10 };
  const rows = items.map((item) => {
    const routed = item.route_count ?? 0;
    return `<tr><td><div class="provider-copy"><strong>${esc(item.name)}</strong><small>${esc(item.protocol.toUpperCase())} · ${esc(item.fingerprint ?? 'auto')} · ${esc(item.base_url)} · ${item.privacy_config?.enabled ? '自动脱敏开启' : '自动脱敏关闭'}</small></div></td><td>${badge(item.enabled)}</td><td><button class="action-button" data-action="toggle-upstream" data-id="${esc(item.id)}" data-enabled="${!item.enabled}">${item.enabled ? '停用渠道' : '启用渠道'}</button></td><td>${item.has_api_key ? '<span class="badge badge-on">已加密保存</span>' : '<span class="badge badge-warn">缺少凭据</span>'}</td><td><span class="key-prefix">${fmtNumber(item.model_count ?? 0)} 个候选模型</span> <span class="muted">/ ${fmtNumber(routed)} 条路由</span></td><td>${fmtDate(item.updated_at)}</td><td><div class="row-actions"><button class="action-button" data-action="discover-models" data-id="${esc(item.id)}">拉取模型</button><button class="action-button" data-action="select-import-models" data-id="${esc(item.id)}">选择导入</button><button class="action-button" data-action="edit-upstream" data-id="${esc(item.id)}">编辑</button><button class="action-button danger" data-action="delete-upstream" data-id="${esc(item.id)}">删除</button></div></td></tr>`;
  }).join('');
  return `${heading('上游渠道', '维护上游地址、凭据与渠道开关；模型列表从上游自动拉取，可一键导入为路由。', action)}
      <div class="table-card"><div class="table-toolbar"><div><h2>渠道列表 <span class="muted">(${fmtNumber(result.total)})</span></h2><p>凭据使用 AES-256-GCM 加密后保存在本地 SQLite 数据库中。</p></div><label class="search-box"><span>⌕</span><input id="table-search" value="${esc(state.queries.upstreams ?? '')}" placeholder="搜索名称或地址" aria-label="搜索上游"></label></div>
        ${result.total ? `<div class="table-wrap"><table><thead><tr><th>渠道</th><th>状态</th><th>渠道开关</th><th>凭据</th><th>模型</th><th>最近更新</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7">没有匹配的渠道</td></tr>'}</tbody></table></div>${serverPager('upstreams', result)}` : emptyState('⇄', '添加你的第一个上游', '保存后会向上游 /models 自动拉取模型列表，再点“导入所选”生成路由。', '<button class="button button-primary button-small" data-action="add-upstream">配置上游渠道</button>')}
    </div>
    <div class="panel" style="margin-top:15px"><div class="panel-title">分发方式</div><div class="panel-subtitle">同一公开模型绑定多个启用路由后，网关按权重执行平滑加权轮询。修改渠道或路由开关后即时生效，不需重启。</div></div>`;
}
function renderRoutes() {
  const action = '<button class="button button-primary" data-action="add-route"><span>＋</span> 添加模型路由</button>';
  const items = state.routes;
  const result = state.listResults.routes ?? { total: 0, page: 1, page_size: 10 };
  const rows = items.map((route) => `<tr><td><input type="checkbox" data-route-select value="${esc(route.id)}" aria-label="选择路由 ${esc(route.public_model)}"></td><td class="cell-primary">${esc(route.public_model)}</td><td><div class="provider-copy"><strong>${esc(route.upstream_name)}</strong><small>${esc(route.upstream_model)}</small></div></td><td><span class="key-prefix">${fmtNumber(route.weight)}</span></td><td>${badge(route.effective_enabled)}</td><td>${fmtDate(route.updated_at)}</td><td><div class="row-actions"><button class="action-button" data-action="edit-route" data-id="${esc(route.id)}">编辑</button><button class="action-button danger" data-action="delete-route" data-id="${esc(route.id)}">删除</button></div></td></tr>`).join('');
  const bulk = '<div class="bulk-actions"><label><input type="checkbox" data-select-page="routes"> 选择本页</label><button class="button button-secondary button-small" data-action="bulk-routes" data-bulk-action="enable">批量启用</button><button class="button button-secondary button-small" data-action="bulk-routes" data-bulk-action="disable">批量停用</button><button class="button button-danger button-small" data-action="bulk-routes" data-bulk-action="delete">批量删除</button></div>';
  return `${heading('模型路由', '配置客户端可见的模型别名、上游映射和分发权重。', action)}
     <div class="table-card"><div class="table-toolbar"><div><h2>显式路由 <span class="muted">(${fmtNumber(result.total)})</span></h2><p>权重越高，平滑轮询中分配到的请求比例越大。</p></div><label class="search-box"><span>⌕</span><input id="table-search" value="${esc(state.queries.routes ?? '')}" placeholder="搜索模型、渠道" aria-label="搜索路由"></label></div>
        ${result.total ? `${bulk}<div class="table-wrap"><table><thead><tr><th>选</th><th>客户端模型别名</th><th>上游映射</th><th>权重</th><th>状态</th><th>最近更新</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7">没有匹配的路由</td></tr>'}</tbody></table></div>${serverPager('routes', result)}` : emptyState('⌘', '还没有模型路由', '先从渠道勾选导入模型，或手动添加模型路由。', state.overview?.upstreams_total ? '<button class="button button-primary button-small" data-action="add-route">添加模型路由</button>' : '<button class="button button-secondary button-small" data-page="upstreams">先添加上游渠道</button>')}
    </div><div class="panel" style="margin-top:15px"><div class="panel-title">路由示例</div><div class="panel-subtitle"><span class="code-inline">public-model → channel/model-id</span>。多个渠道可共用一个公开别名，例如 <span class="code-inline">fast-model → Provider A/model-x</span> 与 <span class="code-inline">fast-model → Provider B/model-y</span>，然后按权重分发。</div></div>`;
}
function renderKeys() {
  const action = '<button class="button button-secondary" data-action="bulk-delete-keys">批量删除</button><button class="button button-primary" data-action="add-key"><span>＋</span> 批量创建密钥</button>';
  const items = state.keys;
  const result = state.listResults.keys ?? { total: 0, page: 1, page_size: 10 };
  const rows = items.map((key) => `<tr><td><input type="checkbox" data-key-select value="${esc(key.id)}" aria-label="选择密钥 ${esc(key.name)}"></td><td><div class="cell-primary">${esc(key.name)}</div><small class="muted">创建于 ${fmtDate(key.created_at)}</small></td><td><code class="key-prefix">gw_${esc(key.prefix)}.…</code></td><td class="access-models"><span class="muted">全部已启用路由模型</span></td><td>${badge(true, '有效', '已删除')}</td><td>${fmtDate(key.last_used_at)}</td><td><div class="row-actions"><button class="action-button" data-action="copy-key" data-id="${esc(key.id)}">复制</button><button class="action-button danger" data-action="delete-key" data-id="${esc(key.id)}">删除</button></div></td></tr>`).join('');
  return `${heading('访问密钥', '密钥自动覆盖全部已启用的模型路由；支持重复复制和直接删除。', action)}
    <div class="table-card"><div class="table-toolbar"><div><h2>客户端密钥 <span class="muted">(${fmtNumber(result.total)})</span></h2><p>所有密钥可访问全部已启用路由；新增路由即时生效。删除后密钥立即失效并从列表移除。</p></div><label class="search-box"><span>⌕</span><input id="table-search" value="${esc(state.queries.keys ?? '')}" placeholder="搜索名称或前缀" aria-label="搜索密钥"></label></div>
        ${result.total ? `<div class="table-wrap"><table><thead><tr><th>选择</th><th>名称</th><th>前缀</th><th>模型权限</th><th>状态</th><th>最近使用</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="7">没有匹配的密钥</td></tr>'}</tbody></table></div>${serverPager('keys', result)}` : emptyState('⌑', '还没有客户端密钥', '创建密钥后，客户端即可通过 Authorization: Bearer 调用网关。', '<button class="button button-primary button-small" data-action="add-key">创建访问密钥</button>')}
    </div><div class="panel" style="margin-top:15px"><div class="panel-title">客户端 Base URL</div><div class="panel-subtitle"><span class="code-inline">http://你的网关地址/v1</span> · 端点：<span class="code-inline">/chat/completions</span> 和 <span class="code-inline">/models</span></div></div>`;
}
const protocolNames = { openai: 'Chat', responses: 'Responses', anthropic: 'Messages', raw: 'Raw' };
const requestTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
function latency(ms) {
  if (ms == null) return '—';
  return ms < 1000 ? `${fmtNumber(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}
function rate(item) {
  return item.output_tokens_per_second == null ? '—' : `${fmtNumber(item.output_tokens_per_second)} tok/s`;
}
function requestMode(item) {
  return item.streaming == null ? '—' : item.streaming ? '流式' : '非流式';
}
function requestFilter(key, label, options) {
  return `<select data-log-filter="${key}" aria-label="${label}"><option value="">全部${label}</option>${Object.entries(options).map(([value, text]) =>
    `<option value="${value}" ${state.logFilters[key] === value ? 'selected' : ''}>${text}</option>`).join('')}</select>`;
}
function requestRow(item) {
  const status = Number(item.status);
  const ip = esc(item.client_ip || '—');
  const model = esc(item.public_model || '—');
  const provider = esc(item.upstream_name || '—');
  const time = new Date(item.created_at);
  const stamp = `${time.getMonth() + 1}/${time.getDate()} ${requestTime.format(time)}`;
  return `<tr>
    <td class="log-source"><time>${stamp}</time><small title="${ip}">${ip}</small></td>
    <td class="log-model"><strong title="${model}">${model}</strong><small title="${provider}">${provider}</small></td>
    <td class="log-status"><span class="badge ${status < 400 ? 'badge-on' : status < 500 ? 'badge-warn' : 'log-failed'}">${status}</span><small>${requestMode(item)}</small></td>
    <td data-label="首包耗时">${latency(item.first_byte_ms)}</td>
    <td data-label="完整耗时">${latency(item.duration_ms)}</td>
    <td data-label="输出速率" class="log-rate">${rate(item)}</td>
    <td data-label="输入 / 输出">${fmtNumber(item.input_tokens)} / ${fmtNumber(item.output_tokens)}</td>
    <td class="log-open"><button class="action-button" data-action="request-detail" data-id="${esc(item.request_id)}" aria-label="查看 ${model} ${stamp} 的请求详情">详情</button></td>
  </tr>`;
}
function renderRequests() {
  const query = state.queries.requests ?? '';
  const result = state.requests;
  const filtered = query || state.logFilters.status || state.logFilters.protocol;
  return `${heading('请求记录', '首包计到上游返回第一个响应体字节，输出速率按完整耗时计算。')}
    <div class="table-card request-log"><div class="table-toolbar"><h2>请求明细 <span class="muted">(${fmtNumber(result.total)})</span></h2>
      <div class="log-filters">
        ${requestFilter('status', '状态', { success: '成功', error: '失败', '4xx': '4xx', '5xx': '5xx' })}
        ${requestFilter('protocol', '入站协议', { openai: 'Chat', responses: 'Responses', anthropic: 'Messages' })}
        <label class="search-box"><span aria-hidden="true">⌕</span><input id="request-search" value="${esc(query)}" placeholder="模型、渠道、IP、请求 ID、错误码" aria-label="搜索请求记录" maxlength="160"></label>
      </div></div>
    ${result.data.length ? `<div class="table-wrap"><table aria-label="请求性能明细"><thead><tr><th>时间 / 来源 IP</th><th>模型 / 渠道</th><th>状态</th><th>首包耗时</th><th>完整耗时</th><th>输出速率</th><th>输入 / 输出 tokens</th><th>操作</th></tr></thead><tbody>${result.data.map(requestRow).join('')}</tbody></table></div>${serverPager('requests', result)}` : filtered ? emptyState('↗', '没有匹配的请求', '调整状态、协议或搜索词。', '<button class="button button-secondary" data-action="clear-log-filters">清空筛选</button>') : emptyState('↗', '暂无请求记录', '网关处理完推理请求后会显示在这里。')}</div>`;
}
function requestDetail(item, trigger) {
  const ms = value => value == null ? '—' : `${fmtNumber(value)} ms`;
  const bytes = value => value == null ? '—' : `${fmtNumber(value)} B`;
  const field = (name, value, wide = false) => `<div${wide ? ' class="log-wide"' : ''}><dt>${name}</dt><dd>${esc(value ?? '—')}</dd></div>`;
  const protocol = key => protocolNames[key] ?? '—';
  openModal('请求详情', 'REQUEST / ' + item.status, `<dl class="log-details">
    ${field('请求 ID', item.request_id, true)}
    ${field('完成时间', new Date(item.created_at).toLocaleString('zh-CN', { hour12: false }))}${field('来源 IP', item.client_ip)}
    ${field('模型别名', item.public_model)}${field('上游渠道', item.upstream_name)}
    ${field('入站 → 上游', `${protocol(item.protocol)} → ${protocol(item.upstream_protocol)}`)}${field('响应模式', requestMode(item))}
    ${field('首包耗时', ms(item.first_byte_ms))}${field('首段输出', ms(item.first_output_ms))}
    ${field('完整耗时', ms(item.duration_ms))}${field('平均输出速率', rate(item))}
    ${field('输入 / 输出 tokens', `${fmtNumber(item.input_tokens)} / ${fmtNumber(item.output_tokens)}`)}${field('请求 / 响应体积', `${bytes(item.request_bytes)} / ${bytes(item.response_bytes)}`)}
    ${field('密钥前缀', item.key_prefix)}${field('错误分类', item.error_code)}
    </dl><p class="field-hint">首段输出只计流式正文或工具事件，不含心跳和思考。速率为输出 token 数除以完整秒数，缺少统计时显示“—”。</p>
    <div class="form-actions"><button class="button button-secondary" data-close>关闭</button><button class="button button-primary" id="copy-request-id" autofocus>复制请求 ID</button></div>`, null);
  detailTrigger = trigger;
  modalBody.querySelector('#copy-request-id').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(item.request_id); toast('已复制请求 ID'); }
    catch { toast('复制失败，请手动选取请求 ID', 'error'); }
  });
}
function renderFingerprintSettings() {
  const data = state.fingerprints;
  if (!data) return '<section class="panel" id="fingerprint-panel"><div class="panel-title">客户端版本同步</div><p>登录后读取版本状态。</p></section>';
  const last = data.last;
  const result = last ? ({ updated: '已更新并热加载', unchanged: '版本已是最新', partial: '部分来源查询失败', failed: '同步失败，保留旧版本' }[last.status] ?? last.status) : '尚未检查';
  const failures = Object.entries(last?.errors ?? {});
  const changes = Object.entries(last?.changes ?? {});
  return `<section class="panel" id="fingerprint-panel" style="margin-top:18px"><div class="panel-header"><div><div class="panel-title">客户端版本同步</div><p class="panel-subtitle">手动检查官方稳定版。通过版本校验后热加载，新请求立即采用，无需重启。</p></div></div>
    <div class="form-actions"><button class="button button-primary" data-action="fingerprint-sync" ${data.running ? 'disabled' : ''}>${data.running ? `正在检查 ${data.progress}/${data.total}` : '立即检查并同步'}</button></div>
    <p role="status" class="field-hint">同步方式：手动 · 最近检查：${esc(fmtDate(last?.checked_at))} · ${esc(data.running ? '检查中' : result)}</p>
    ${data.startup_error || last?.error ? `<p class="form-error">${esc(data.startup_error || last.error)}</p>` : ''}
    ${changes.length ? `<p class="field-hint">${last.status === 'failed' ? '未应用的候选版本' : '最近版本变化'}：${changes.map(([name, item]) => `${esc(name)} ${esc(item.old)} → ${esc(item.new)}`).join('；')}</p>` : ''}
    ${failures.length ? `<p class="form-error">${failures.map(([name, error]) => `${esc(name)}：${esc(error)}`).join('；')}</p>` : ''}
    <div class="table-wrap"><table><thead><tr><th>客户端</th><th>当前生效版本</th><th>发行来源</th><th>维护方式</th></tr></thead><tbody>${data.profiles.map((item) => `<tr><td>${esc(item.label)}</td><td class="cell-mono">${esc(item.effective_version)}</td><td>${esc(item.source ? item.source.package || item.source.repo || (item.source.publisher ? item.source.publisher + '.' + item.source.extension : 'Chrome Stable') : '来源待核实')}</td><td>${item.automatic ? '可手动同步' : '手动维护'}</td></tr>`).join('')}</tbody></table></div>
    <p class="field-hint">这里只同步版本标识，TLS 与 HTTP/2 配置保持现有实现；无法确认来源的客户端不自动改号。</p></section>`;
}
function pollFingerprintSync() {
  clearTimeout(fingerprintPoll);
  if (!state.fingerprints?.running || state.page !== 'settings' || !state.token || document.hidden) return;
  fingerprintPoll = setTimeout(async () => {
    try {
      if (state.page !== 'settings' || !state.token || document.hidden) return;
      const data = await api('/fingerprints');
      if (state.page !== 'settings' || !state.token) return;
      state.fingerprints = data;
      const panel = document.querySelector('#fingerprint-panel');
      if (panel) panel.outerHTML = renderFingerprintSettings();
      pollFingerprintSync();
    } catch (error) { toast(error.message, 'error'); }
  }, 2000);
}

function renderSettings() {
  return `${heading('管理设置', '更改控制台访问密码，或导入导出渠道与模型路由配置。')}
    <section class="settings-grid"><article class="panel settings-card"><div class="panel-title">管理员访问密码</div><p class="panel-subtitle">密码长度至少 6 个非空白字符，使用独立随机盐和 scrypt 哈希保存。</p><form id="password-form" class="form-grid"><label class="field"><span class="field-label">当前密码</span><input name="current_password" type="password" autocomplete="current-password" required></label><label class="field"><span class="field-label">新密码</span><input name="new_password" type="password" autocomplete="new-password" minlength="6" required></label><label class="field"><span class="field-label">确认新密码</span><input name="confirm_password" type="password" autocomplete="new-password" minlength="6" required></label><div class="form-error" id="password-error"></div><button class="button button-primary" type="submit">保存新密码</button></form></article>
      <article class="panel settings-card"><div class="panel-title">渠道与路由配置</div><p class="panel-subtitle">导出上游渠道与模型路由别名的 JSON 文件；API Key 不会写入导出文件。导入会合并配置，匹配现有渠道时保留本地凭据，新渠道请在 JSON 的对应渠道中填写 api_key。</p><div class="form-actions"><button class="button button-secondary" data-action="export-config">导出配置 JSON</button><button class="button button-primary" data-action="import-config">导入配置 JSON</button><input id="config-import-file" type="file" accept="application/json,.json" hidden></div><p class="field-hint">导入会新增或更新文件中的渠道与路由，不会删除当前配置或客户端访问密钥。</p></article></section>${renderFingerprintSettings()}`;
}
function renderPage({ animate = true } = {}) {
  content.classList.toggle('is-updating', !animate);
  document.querySelector('#crumb-title').textContent = titles[state.page];
  const renderers = { overview: renderOverview, upstreams: renderUpstreams, routes: renderRoutes, keys: renderKeys, requests: renderRequests, settings: renderSettings };
  content.innerHTML = renderers[state.page]();
  if (state.page === 'settings') pollFingerprintSync();
  const search = document.querySelector('#table-search');
  if (search) search.value = state.queries[state.page] ?? '';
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
let detailTrigger;
function closeModal() {
  modalBackdrop.classList.add('hidden');
  modalBody.innerHTML = '';
  detailTrigger?.focus();
  detailTrigger = null;
}
function withApiVersion(value, protocol = 'responses') {
  const base = String(value).replace(/\/+$/, '');
  if (protocol === 'raw' || !base) return base;
  return /\/v1$/i.test(base) ? `${base.slice(0, -2)}v1` : `${base}/v1`;
}
function upstreamForm(item = null) {
  const editing = Boolean(item);
  openModal(editing ? '编辑上游渠道' : '添加上游渠道', 'UPSTREAM PROVIDER', `<form class="form-grid">
    <label class="field"><span class="field-label">渠道名称</span><input name="name" required maxlength="120" value="${esc(item?.name)}" placeholder="例如：Provider A" autofocus></label>
    <label class="field"><span class="field-label">渠道协议</span><select name="protocol"><option value="responses" ${(item?.protocol ?? 'responses') === 'responses' ? 'selected' : ''}>OpenAI Responses API</option><option value="openai" ${item?.protocol === 'openai' ? 'selected' : ''}>OpenAI Chat Completions API</option><option value="anthropic" ${item?.protocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages API</option><option value="raw" ${item?.protocol === 'raw' ? 'selected' : ''}>Raw 透传（任意 OpenAI 兼容上游）</option></select><span class="field-hint">Responses 发送到 /responses；OpenAI 发送到 /chat/completions；Anthropic 发送到 /v1/messages；Raw 按客户端原始路径透传，请求体除 model 外一字不改，新上游零适配。</span></label>
    <label class="field"><span class="field-label">API Base URL</span><input name="base_url" type="url" required value="${esc(item?.base_url)}" placeholder="https://api.example.com/v1"><span class="field-hint" id="base-url-hint">非 Raw 协议会自动识别并补齐末尾 /v1；已有 /v1 保持不变。Anthropic 的 /v1/messages 由网关自动拼接。</span></label>
    <label class="field"><span class="field-label">模型列表（可选，逗号或换行分隔）</span><textarea name="models" placeholder="留空则保存后自动请求上游 /models">${esc(item?.models_hint ?? '')}</textarea><span class="field-hint">上游没有 /models 时，把模型 ID 粘进来，保存后会直接批量生成路由。</span></label>
    <label class="field"><span class="field-label">上游 API Key ${editing ? '（留空保持不变）' : ''}</span><input name="api_key" type="password" autocomplete="new-password" ${editing ? '' : 'required'} placeholder="${editing ? '••••••••••••••（已加密保存）' : 'sk-…'}"><span class="field-hint">凭据加密保存，不会在列表或编辑表单中回显。</span></label>
    <label class="check-row"><input type="checkbox" name="enabled" ${item?.enabled !== false ? 'checked' : ''}> 启用此上游参与路由</label>
    <label class="field"><span class="field-label">客户端指纹伪装</span>
      <select name="fingerprint">${['auto','passthrough','codex','claude-code','opencode','zcode','deepseek','hermes','minis','workbuddy','cursor','pi','qoder','kilo','cline','roo','trae','copilot','grok','chrome','node'].map((name) => `<option value="${name}" ${(item?.fingerprint ?? 'auto') === name ? 'selected' : ''}>${FINGERPRINT_LABELS[name] ?? name}</option>`).join('')}</select>
      <span class="field-hint">档位设置出站请求头和部分连接参数。auto 转发入站 User-Agent；Node 默认不添加 User-Agent，除非在附加请求头中指定。</span>
    </label>
    <label class="field"><span class="field-label">附加请求头（JSON，可选）</span><textarea name="extra_headers" placeholder='{"x-custom":"1"}'>${item?.extra_headers ? esc(JSON.stringify(item.extra_headers)) : ''}</textarea><span class="field-hint">最后覆盖写入，用于补充上游要求的特定头。</span></label>
    <label class="check-row"><input type="checkbox" name="privacy_enabled" ${item ? (item.privacy_config?.enabled ? 'checked' : '') : 'checked'}> 出站内容自动脱敏（内置识别，协议元数据与签名字段保持原样）</label>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit">${editing ? '保存修改' : '添加渠道'}</button></div>
  </form>`, async (formData) => {
    const extraRaw = String(formData.get('extra_headers') ?? '').trim();
    let extraHeaders = null;
    if (extraRaw) {
      try { extraHeaders = JSON.parse(extraRaw); }
      catch { throw new Error('附加请求头必须是合法 JSON 对象'); }
      if (!extraHeaders || typeof extraHeaders !== 'object' || Array.isArray(extraHeaders)) throw new Error('附加请求头必须是 JSON 对象');
    }
    const body = { name: formData.get('name'), protocol: formData.get('protocol'), base_url: formData.get('base_url'), api_key: formData.get('api_key'), enabled: formData.has('enabled'), fingerprint: formData.get('fingerprint'), extra_headers: extraHeaders, privacy_enabled: formData.has('privacy_enabled') };
    const manual = String(formData.get('models') ?? '').split(/[,\n\r]/).map((value) => value.trim()).filter(Boolean);
    const saved = await api(editing ? `/upstreams/${encodeURIComponent(item.id)}` : '/upstreams', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(body) });
    closeModal();
    try {
      if (manual.length) {
        const imported = await api(`/upstreams/${encodeURIComponent(saved.id)}/import`, { method: 'POST', body: JSON.stringify({ models: manual }) });
        await refreshData();
        toast(`${editing ? '上游渠道已更新' : '上游渠道已添加'}，已按清单创建 ${imported.created} 条路由`);
        return;
      }
      await refreshData();
      toast(`${editing ? '上游渠道已更新' : '上游渠道已添加'}，后台正在拉取模型；刷新列表后可查看结果`);
    } catch (error) {
      toast(`上游已保存，但刷新失败：${error.message}`, 'error');
    }
  });
  const baseUrlInput = modalBody.querySelector('[name="base_url"]');
  const protocolInput = modalBody.querySelector('[name="protocol"]');
  const baseUrlHint = modalBody.querySelector('#base-url-hint');
  const updateBaseUrlHint = () => {
    try {
      const parsed = new URL(baseUrlInput.value.trim());
      const normalized = withApiVersion(parsed.toString(), protocolInput.value).replace(/\/$/, '');
      baseUrlHint.textContent = protocolInput.value === 'raw'
        ? `Raw 保留输入路径，不自动添加 /v1。当前 Base URL：${normalized}`
        : `保存时自动识别 /v1：${normalized}（已有 /v1 不会重复添加）`;
    } catch {
      baseUrlHint.textContent = protocolInput.value === 'raw' ? 'Raw 保留输入路径，不自动添加 /v1。' : '非 Raw 协议会自动识别并补齐末尾 /v1。';
    }
  };
  baseUrlInput.addEventListener('input', updateBaseUrlHint);
  protocolInput.addEventListener('change', updateBaseUrlHint);
  updateBaseUrlHint();
}
async function routeForm(route = null) {
  const { data: channels } = await api('/upstreams');
  if (state.page !== 'routes') return;
  if (!channels.length) { toast('请先添加至少一个上游渠道', 'error'); return navigatePage('upstreams'); }
  const editing = Boolean(route);
  const options = channels.map((item) => `<option value="${esc(item.id)}" ${route?.upstream_id === item.id ? 'selected' : ''}>${esc(item.name)}${item.enabled ? '' : '（已停用）'}</option>`).join('');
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
    list.innerHTML = '';
    const channel = channels.find((item) => item.id === select.value);
    if (!channel) return;
    if (!channel.model_count) { hint.textContent = '该渠道尚未拉取模型，可在“上游渠道”点“拉取模型”。仍可手动输入模型 ID。'; return; }
    try {
      const result = await api(`/upstreams/${encodeURIComponent(channel.id)}/models`);
      if (select.value !== channel.id) return;
      list.innerHTML = result.data.map((row) => `<option value="${esc(row.model_id)}">${esc(row.display_name ?? row.model_id)}</option>`).join('');
      hint.textContent = `已载入 ${result.data.length} 个模型，可直接选择。`;
    } catch (error) { if (select.value === channel.id) hint.textContent = `载入模型失败：${error.message}`; }
  };
  select.addEventListener('change', loadModels);
  loadModels();
}
function keyForm() {
  openModal('创建访问密钥', 'CLIENT ACCESS', `<form class="form-grid">
    <label class="field"><span class="field-label">密钥名称（每行一个）</span><textarea name="names" required placeholder="production-app\nstaging-app" autofocus></textarea><span class="field-hint">可一次创建多把密钥，最多 100 把。创建后可在列表中重复复制。</span></label>
    <div class="field"><span class="field-label">可调用模型</span><span class="field-hint">默认拥有全部模型权限：密钥自动跟随所有已启用路由，之后新增的路由同样立即可用，无需重新生成。</span></div>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit">批量生成</button></div>
  </form>`, async (formData) => {
    const names = String(formData.get('names') ?? '').split(/[\n\r,]/).map((name) => name.trim()).filter(Boolean);
    if (!names.length || names.length > 100) throw new Error('密钥名称数量需为 1–100');
    const created = await api('/keys/bulk', { method: 'POST', body: JSON.stringify({ keys: names.map((name) => ({ name })) }) });
    closeModal(); await refreshData(); showCreatedKeys(created.data); toast(`已创建 ${created.data.length} 把访问密钥`);
  });
}
async function importSelectedModels(upstream) {
  const result = await api(`/upstreams/${encodeURIComponent(upstream.id)}/models`);
  if (state.page !== 'upstreams') return;
  if (state.page !== 'upstreams') return;
  const rows = result.data ?? [];
  const options = rows.map((row) => {
    const exists = Boolean(row.routed);
    return `<label class="check-row"><input type="checkbox" name="models" value="${esc(row.model_id)}" ${exists ? 'disabled' : 'checked'}> <span>${esc(row.display_name ?? row.model_id)}</span>${exists ? '<span class="muted">已导入</span>' : ''}</label>`;
  }).join('');
  openModal(`选择导入模型 · ${upstream.name}`, 'SELECT MODELS', `<form class="form-grid">
    <label class="field"><span class="field-label">公开模型名前缀（可选）</span><input name="prefix" maxlength="40" placeholder="例如：team-"></label>
    <label class="field"><span class="field-label">路由权重</span><input name="weight" type="number" min="1" max="1000" value="1" required></label>
    <div class="model-select-list">${options || '<span class="muted">没有已发现模型，请先拉取模型列表。</span>'}</div>
    <div class="form-error"></div><div class="form-actions"><button type="button" class="button button-secondary" data-close>取消</button><button class="button button-primary" type="submit" ${rows.every((row) => Boolean(row.routed)) ? 'disabled' : ''}>导入所选模型</button></div>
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
  openModal('密钥已生成', 'COPY NOW', `<div class="secret-box"><strong>完整密钥可在列表中重复复制</strong><textarea class="secret-value" id="created-token" readonly rows="${Math.min(keys.length, 12)}">${esc(text)}</textarea><div class="secret-note">共 ${keys.length} 把。可随时从访问密钥列表重复复制。</div></div><div class="form-actions" style="margin-top:15px"><button type="button" class="button button-secondary" data-close>关闭</button><button type="button" class="button button-primary" id="copy-token">复制全部</button></div>`, null);
  document.querySelector('#copy-token')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(text); toast('已复制全部密钥'); }
    catch { toast('剪贴板权限不可用，请手动选择并复制', 'error'); }
  });
}
function showCreatedKey(token) {
  openModal('密钥已生成', 'COPY NOW', `<div class="secret-box"><strong>完整密钥可在列表中重复复制</strong><code class="secret-value" id="created-token">${esc(token)}</code><div class="secret-note">创建后可在访问密钥列表重复复制；删除密钥会立即使其失效。</div></div><div class="form-actions" style="margin-top:15px"><button type="button" class="button button-secondary" data-close>关闭</button><button type="button" class="button button-primary" id="copy-token">复制密钥</button></div>`, null);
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

document.querySelectorAll('.nav-item').forEach((item) => item.addEventListener('click', () => { void navigatePage(item.dataset.page); }));
document.querySelector('#auth-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = document.querySelector('#admin-username').value.trim();
  const password = document.querySelector('#admin-token').value;
  showLoginError('');
  try {
    const session = await api('/login', { method: 'POST', body: JSON.stringify({ username, password, session: true }) });
    if (!session.token || !Number.isFinite(session.expires_at)) throw new Error('服务端未返回有效会话');
    state.token = session.token;
    sessionStorage.setItem('relaySession', session.token);
    sessionStorage.setItem('relayExpires', session.expires_at);
    scheduleLock(session.expires_at);
    document.querySelector('#admin-token').value = '';
    setAuthVisible(false);
    renderInitialLoading();
    try { await refreshData(); startAutoRefresh(); }
    catch (error) {
      if (!state.token) return;
      setAuthVisible(false);
      if (!state.loaded) renderInitialLoadError(error.message);
      startAutoRefresh();
    }
  }
  catch (error) { if (error.name !== 'AbortError') showLoginError(error.message); }
});
document.querySelector('#logout-btn').addEventListener('click', async () => {
  const token = state.token;
  lockConsole();
  try {
    const response = await fetch('/admin/api/logout', { method: 'POST', headers: { authorization: `Session ${token}` }, cache: 'no-store' });
    if (!response.ok && response.status !== 401) throw new Error();
  } catch {
    if (!state.token) showLoginError('本页已退出，服务端未确认会话撤销。');
  }
});
document.querySelector('#refresh-btn').addEventListener('click', async () => {
  const button = document.querySelector('#refresh-btn');
  button.disabled = true;
  try { await refreshData(); toast('数据已刷新'); }
  catch (error) { if (error.name !== 'AbortError') toast(error.message, 'error'); }
  finally { button.disabled = false; }
});
document.querySelector('#modal-close').addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (event) => { if (event.target === modalBackdrop || event.target.closest('[data-close]')) closeModal(); });
document.querySelector('#mobile-menu').addEventListener('click', () => {
  document.querySelector('#sidebar').classList.toggle('open');
  document.querySelector('.mobile-overlay').classList.toggle('open');
});
document.querySelector('.mobile-overlay').addEventListener('click', () => { document.querySelector('#sidebar').classList.remove('open'); document.querySelector('.mobile-overlay').classList.remove('open'); });
document.querySelector('#content').addEventListener('click', async (event) => {
  const pageButton = event.target.closest('[data-page-step]');
  if (pageButton) {
    activeRefreshController?.abort();
    const key = state.page === 'overview' ? 'overview' : pageButton.dataset.pageKey;
    state.pageNo[key] = Math.max(1, (state.pageNo[key] ?? 1) + Number(pageButton.dataset.pageStep));
    try { await refreshData(); } catch (error) { if (error.name !== 'AbortError') toast(error.message, 'error'); }
    return;
  }
  const navButton = event.target.closest('[data-page]');
  if (navButton) { void navigatePage(navButton.dataset.page); return; }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === 'request-detail') {
    const item = state.requests.data.find(row => row.request_id === id);
    if (item) requestDetail(item, button);
    return;
  }
  if (action === 'clear-log-filters') {
    state.queries.requests = '';
    state.logFilters = {};
    return reloadLogs();
  }
  if (action === 'retry-load') { try { await refreshData(); } catch (error) { toast(error.message, 'error'); } return; }
  if (action === 'fingerprint-sync') {
    button.disabled = true;
    try {
      state.fingerprints = await api('/fingerprints/sync', { method: 'POST' });
      const panel = document.querySelector('#fingerprint-panel');
      if (panel && state.page === 'settings') panel.outerHTML = renderFingerprintSettings();
      pollFingerprintSync();
      toast('已开始检查官方发行版本');
    } catch (error) { toast(error.message, 'error'); button.disabled = false; }
    return;
  }
  if (action === 'export-config') {
    try {
      const config = await api('/settings/config');
      const blob = new Blob([`${JSON.stringify(config, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = `relay-config-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(href);
      toast(`已导出 ${config.upstreams.length} 个渠道和 ${config.routes.length} 条路由`);
    } catch (error) { toast(error.message, 'error'); }
    return;
  }
  if (action === 'import-config') { document.querySelector('#config-import-file')?.click(); return; }
  const upstream = state.upstreams.find((item) => item.id === id);
  const route = state.routes.find((item) => item.id === id);
  const key = state.keys.find((item) => item.id === id);
  try {
    if (action === 'add-upstream') upstreamForm();
    if (action === 'discover-models' && upstream) {
      const result = await api(`/upstreams/${encodeURIComponent(id)}/discover`, { method: 'POST' });
      await refreshData(); toast(`已拉取 ${result.count} 个候选模型，导入为路由后客户端才可见`);
    }
    if (action === 'import-models' && upstream) {
      if (!window.confirm(`为“${upstream.name}”导入全部已发现模型并生成路由？已存在的路由会自动跳过。`)) return;
      const result = await api(`/upstreams/${encodeURIComponent(id)}/import`, { method: 'POST', body: '{}' });
      await refreshData(); toast(`已创建 ${result.created} 条路由，跳过 ${result.skipped} 条`);
    }
    if (action === 'select-import-models' && upstream) await importSelectedModels(upstream);
    if (action === 'edit-upstream' && upstream) upstreamForm(upstream);
    if (action === 'toggle-upstream' && upstream) {
      await api(`/upstreams/${encodeURIComponent(id)}/enabled`, { method: 'PATCH', body: JSON.stringify({ enabled: button.dataset.enabled === 'true' }) });
      await refreshData(); toast(`渠道“${upstream.name}”已${button.dataset.enabled === 'true' ? '启用' : '停用'}`);
    }
    if (action === 'delete-upstream' && upstream) await removeItem(`/upstreams/${encodeURIComponent(id)}`, `删除“${upstream.name}”并一并删除它的模型路由`, '上游渠道已删除');
    if (action === 'add-route') await routeForm();
    if (action === 'edit-route' && route) await routeForm(route);
    if (action === 'delete-route' && route) await removeItem(`/routes/${encodeURIComponent(id)}`, `删除模型路由“${route.public_model}”`, '模型路由已删除');
    if (action === 'add-key') keyForm();
    if (action === 'delete-key' && key) await removeItem(`/keys/${encodeURIComponent(id)}`, `删除密钥“${key.name}”`, '访问密钥已删除');
    if (action === 'copy-key' && key) {
      const result = await api(`/keys/${encodeURIComponent(id)}/copy`, { method: 'POST' });
      try { await navigator.clipboard.writeText(result.token); toast(result.rotated ? `已为旧密钥“${key.name}”生成新 token 并复制，原 token 已失效` : `已复制密钥“${key.name}”`); }
      catch { showCreatedKeys([{ name: key.name, token: result.token }]); }
    }
    if (action === 'bulk-delete-keys') {
      const ids = [...document.querySelectorAll('[data-key-select]:checked')].map((input) => input.value);
      if (!ids.length) { toast('先勾选要删除的密钥', 'error'); return; }
      if (!window.confirm(`确定直接删除 ${ids.length} 把密钥？删除后密钥立即失效且无法恢复。`)) return;
      const result = await api('/keys/bulk/delete', { method: 'POST', body: JSON.stringify({ ids }) });
      await refreshData(); toast(`已删除 ${result.deleted} 把密钥`);
    }
    if (action === 'bulk-routes') {
      const ids = [...document.querySelectorAll('[data-route-select]:checked')].map((input) => input.value);
      if (!ids.length) { toast('先勾选要处理的路由', 'error'); return; }
      const bulkAction = button.dataset.bulkAction;
      if (bulkAction === 'delete' && !window.confirm(`确定删除本页选中的 ${ids.length} 条路由？`)) return;
      const result = await api('/routes/bulk', { method: 'POST', body: JSON.stringify({ ids, action: bulkAction }) });
      await refreshData(); toast(`已处理 ${result.changed} 条路由`);
    }
  } catch (error) { toast(error.message, 'error'); }
});
async function reloadLogs(focus) {
  clearTimeout(state.searchTimer);
  state.pageNo.requests = 1;
  try {
    if (await refreshData() && focus) document.querySelector(`[data-log-filter="${focus}"]`)?.focus();
  } catch (error) { if (error.name !== 'AbortError') toast(error.message, 'error'); }
}
document.querySelector('#content').addEventListener('change', async (event) => {
  const filter = event.target.dataset.logFilter;
  if (filter) {
    state.logFilters[filter] = event.target.value;
    return reloadLogs(filter);
  }
  if (event.target.matches('[data-select-page="routes"]')) document.querySelectorAll('[data-route-select]').forEach((input) => { input.checked = event.target.checked; });
  if (event.target.id === 'config-import-file' && event.target.files?.[0]) {
    const file = event.target.files[0];
    try {
      const config = JSON.parse(await file.text());
      if (!window.confirm(`导入 ${config.upstreams?.length ?? 0} 个渠道和 ${config.routes?.length ?? 0} 条路由？匹配的现有渠道会保留本地 API Key，新渠道须在 JSON 中填写 api_key。此操作合并配置，不删除现有数据。`)) return;
      const result = await api('/settings/config/import', { method: 'POST', body: JSON.stringify(config) });
      await refreshData();
      toast(`配置导入完成：${result.upstreams} 个渠道，${result.routes} 条路由`);
    } catch (error) { toast(`导入失败：${error.message}`, 'error'); }
    finally { event.target.value = ''; }
  }
});
document.querySelector('#content').addEventListener('submit', async (event) => {
  if (event.target.id !== 'password-form') return;
  event.preventDefault();
  const form = new FormData(event.target);
  const error = document.querySelector('#password-error');
  error.textContent = '';
  if (form.get('new_password') !== form.get('confirm_password')) { error.textContent = '两次输入的新密码不一致'; return; }
  try {
    await api('/settings/admin-password', { method: 'PUT', body: JSON.stringify({ current_password: form.get('current_password'), new_password: form.get('new_password') }) });
    lockConsole('密码已更新，请使用新密码登录');
  } catch (err) { error.textContent = err.message; }
});
document.querySelector('#content').addEventListener('input', (event) => {
  const { id, value } = event.target;
  if (!['request-search', 'table-search'].includes(id)) return;
  const page = state.page;
  state.queries[page] = value;
  state.pageNo[page] = 1;
  clearTimeout(state.searchTimer);
  activeRefreshController?.abort();
  state.searchTimer = setTimeout(async () => {
    if (!state.token || state.page !== page) return;
    try {
      if (!await refreshData({ render: false })) return;
      const previous = document.querySelector(`#${id}`);
      const focused = previous && document.activeElement === previous;
      renderPage({ animate: false });
      if (focused) {
        const search = document.querySelector(`#${id}`);
        search?.focus();
        search?.setSelectionRange(previous.selectionStart, previous.selectionEnd);
      }
    } catch (error) { if (error.name !== 'AbortError') toast(error.message, 'error'); }
  }, 220);
});
window.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });
document.addEventListener('visibilitychange', () => { autoRefreshIfStale(true); pollFingerprintSync(); });
window.addEventListener('focus', autoRefreshIfStale);

if (state.token) {
  scheduleLock(Number(sessionStorage.getItem('relayExpires')));
  renderInitialLoading();
  refreshData().then(() => { if (state.token) { setAuthVisible(false); startAutoRefresh(); } }).catch((error) => {
    if (!state.token) return;
    setAuthVisible(false);
    if (!state.loaded) renderInitialLoadError(error.message);
    startAutoRefresh();
  });
} else {
  setAuthVisible(true);
}
