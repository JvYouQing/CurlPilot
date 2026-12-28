'use strict';

const Core = window.CurlPilotCore;
const $ = (id) => document.getElementById(id);

let state = Core.emptyState();
let lastResponse = null;
let responseTab = 'pretty';
let historyItems = [];
let abortController = null;
let abortReason = '';

/* ---------- storage (chrome.storage with localStorage fallback) ---------- */
const store = {
  get(keys) {
    if (window.chrome && chrome.storage && chrome.storage.local) {
      return chrome.storage.local.get(keys);
    }
    const out = {};
    keys.forEach((k) => {
      try { out[k] = JSON.parse(localStorage.getItem('curlpilot:' + k)); } catch (e) { out[k] = null; }
    });
    return Promise.resolve(out);
  },
  set(obj) {
    if (window.chrome && chrome.storage && chrome.storage.local) {
      return chrome.storage.local.set(obj);
    }
    Object.entries(obj).forEach(([k, v]) => localStorage.setItem('curlpilot:' + k, JSON.stringify(v)));
    return Promise.resolve();
  }
};

let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    collectFromUi();
    store.set({ draft: state, withCookies: $('withCookies').checked });
  }, 300);
}

function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms || 2600);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/* ---------- key/value tables ---------- */
const KV_TABLES = {
  params: 'paramsBody',
  headers: 'headersBody',
  urlencodedFields: 'urlencodedBody',
  formFields: 'formdataBody'
};

function ensureTrailingEmpty(list) {
  const last = list[list.length - 1];
  if (!last || last.key !== '' || last.value !== '') {
    list.push({ key: '', value: '', enabled: true });
  }
}

function renderKv(listName) {
  const tbody = $(KV_TABLES[listName]);
  const list = state[listName];
  ensureTrailingEmpty(list);
  tbody.innerHTML = '';
  list.forEach((item, idx) => {
    const tr = document.createElement('tr');
    if (!item.enabled) tr.className = 'disabled';

    const tdCheck = document.createElement('td');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = item.enabled;
    check.addEventListener('change', () => {
      item.enabled = check.checked;
      tr.className = item.enabled ? '' : 'disabled';
      if (listName === 'params') syncUrlFromParams();
      updateCounts();
      saveDraft();
    });
    tdCheck.appendChild(check);

    const tdKey = document.createElement('td');
    const keyInput = document.createElement('input');
    keyInput.type = 'text';
    keyInput.value = item.key;
    keyInput.spellcheck = false;
    keyInput.placeholder = 'Key';
    if (listName === 'headers') keyInput.setAttribute('list', 'headerNames');
    keyInput.addEventListener('input', () => {
      item.key = keyInput.value;
      if (idx === list.length - 1 && item.key !== '') renderKvKeepFocus(listName, idx, 'key');
      if (listName === 'params') syncUrlFromParams();
      updateCounts();
      saveDraft();
    });
    tdKey.appendChild(keyInput);

    const tdValue = document.createElement('td');
    const valueInput = document.createElement('input');
    valueInput.type = 'text';
    valueInput.value = item.value;
    valueInput.spellcheck = false;
    valueInput.placeholder = 'Value';
    valueInput.addEventListener('input', () => {
      item.value = valueInput.value;
      if (idx === list.length - 1 && item.value !== '') renderKvKeepFocus(listName, idx, 'value');
      if (listName === 'params') syncUrlFromParams();
      saveDraft();
    });
    tdValue.appendChild(valueInput);

    const tdDel = document.createElement('td');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'row-del';
    del.textContent = '✕';
    del.title = '删除这一行';
    del.addEventListener('click', () => {
      list.splice(idx, 1);
      renderKv(listName);
      if (listName === 'params') syncUrlFromParams();
      updateCounts();
      saveDraft();
    });
    tdDel.appendChild(del);

    tr.append(tdCheck, tdKey, tdValue, tdDel);
    tbody.appendChild(tr);
  });
  updateCounts();
}

// typing in the last empty row appends a fresh empty row without losing focus
function renderKvKeepFocus(listName, idx, field) {
  const tbody = $(KV_TABLES[listName]);
  const pos = document.activeElement.selectionStart;
  renderKv(listName);
  const input = tbody.rows[idx].querySelectorAll('input[type="text"]')[field === 'key' ? 0 : 1];
  input.focus();
  try { input.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
}

function updateCounts() {
  const count = (list) => list.filter((i) => i.enabled && i.key !== '').length;
  $('paramsCount').textContent = count(state.params) || '';
  $('headersCount').textContent = count(state.headers) || '';
}

/* ---------- URL <-> Params sync ---------- */
function syncUrlFromParams() {
  const raw = $('urlInput').value.trim();
  if (!raw) return;
  const enabled = state.params.filter((p) => p.enabled && p.key !== '');
  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
    const u = new URL(hasScheme ? raw : 'http://' + raw);
    u.search = '';
    enabled.forEach((p) => u.searchParams.append(p.key, p.value));
    let out = u.toString();
    if (!hasScheme) out = out.replace(/^http:\/\//, '');
    $('urlInput').value = out;
    state.url = out;
  } catch (e) { /* URL still being typed */ }
}

function syncParamsFromUrl() {
  const raw = $('urlInput').value.trim();
  state.url = raw;
  const disabled = state.params.filter((p) => !p.enabled && p.key !== '');
  const fromUrl = [];
  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
    const u = new URL(hasScheme ? raw : 'http://' + raw);
    u.searchParams.forEach((value, key) => fromUrl.push({ key, value, enabled: true }));
  } catch (e) { /* keep params as-is while typing an invalid URL */ return; }
  state.params = fromUrl.concat(disabled);
  renderKv('params');
}

/* ---------- collect / apply state ---------- */
function collectFromUi() {
  state.method = $('methodSelect').value;
  state.url = $('urlInput').value.trim();
  state.bodyText = $('bodyText').value;
  state.rawContentType = $('rawContentType').value;
  state.auth.type = $('authType').value;
  state.auth.token = $('authToken').value;
  state.auth.username = $('authUsername').value;
  state.auth.password = $('authPassword').value;
  state.auth.apiKeyName = $('apiKeyName').value;
  state.auth.apiKeyValue = $('apiKeyValue').value;
  state.auth.apiKeyIn = $('apiKeyIn').value;
  return state;
}

function applyState(next) {
  state = Object.assign(Core.emptyState(), next);
  state.auth = Object.assign(Core.emptyState().auth, next.auth || {});
  $('methodSelect').value = state.method || 'GET';
  updateMethodColor();
  $('urlInput').value = state.url || '';
  ['params', 'headers', 'urlencodedFields', 'formFields'].forEach(renderKv);
  document.querySelectorAll('input[name="bodyType"]').forEach((r) => {
    r.checked = r.value === state.bodyType;
  });
  $('bodyText').value = state.bodyText || '';
  $('rawContentType').value = state.rawContentType || 'text/plain';
  updateBodyVisibility();
  validateJson();
  $('authType').value = state.auth.type;
  $('authToken').value = state.auth.token || '';
  $('authUsername').value = state.auth.username || '';
  $('authPassword').value = state.auth.password || '';
  $('apiKeyName').value = state.auth.apiKeyName || 'X-API-Key';
  $('apiKeyValue').value = state.auth.apiKeyValue || '';
  $('apiKeyIn').value = state.auth.apiKeyIn || 'header';
  updateAuthVisibility();
  saveDraft();
}

function updateMethodColor() {
  $('methodSelect').className = 'method-select m-' + $('methodSelect').value.toLowerCase();
}

/* ---------- tabs / body / auth visibility ---------- */
function updateBodyVisibility() {
  const type = state.bodyType;
  $('bodyTextWrap').hidden = !(type === 'json' || type === 'raw');
  $('bodyUrlencodedWrap').hidden = type !== 'urlencoded';
  $('bodyFormdataWrap').hidden = type !== 'formdata';
  $('jsonTools').hidden = type !== 'json';
  $('rawTools').hidden = type !== 'raw';
  $('bodyText').placeholder = type === 'json' ? '{"key": "value"}' : '输入原始请求体';
}

function updateAuthVisibility() {
  const type = $('authType').value;
  $('authBearer').hidden = type !== 'bearer';
  $('authBasic').hidden = type !== 'basic';
  $('authApiKey').hidden = type !== 'apikey';
}

function validateJson() {
  const el = $('jsonStatus');
  const text = $('bodyText').value.trim();
  if (state.bodyType !== 'json' || !text) { el.textContent = ''; el.className = 'json-status'; return; }
  try {
    JSON.parse(text);
    el.textContent = 'JSON 格式正确';
    el.className = 'json-status ok';
  } catch (e) {
    el.textContent = 'JSON 格式错误: ' + e.message;
    el.className = 'json-status bad';
  }
}

/* ---------- cURL import / export ---------- */
function importCurl(text) {
  try {
    const { state: parsed, warnings } = Core.parseCurl(text);
    applyState(parsed);
    toast(warnings.length ? '已导入 cURL。注意: ' + warnings.join('；') : '已导入 cURL，参数已填好', warnings.length ? 5200 : 2600);
    return true;
  } catch (e) {
    toast('导入失败: ' + e.message, 4000);
    return false;
  }
}

function looksLikeCurl(text) {
  return /^\s*[$>]?\s*curl(\.exe)?\s/i.test(text || '');
}

/* ---------- sending ---------- */
const FORBIDDEN_HEADERS = new Set([
  'cookie', 'referer', 'origin', 'user-agent', 'host', 'content-length',
  'connection', 'accept-encoding', 'accept-charset', 'date', 'expect',
  'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'via'
]);

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function sendRequest() {
  if (abortController) { // button acts as cancel while sending
    abortReason = 'cancel';
    abortController.abort();
    return;
  }
  collectFromUi();
  let req;
  try {
    req = Core.buildRequest(state);
  } catch (e) {
    toast(e.message, 4000);
    return;
  }
  if (req.warnings.length) toast(req.warnings.join('；'), 5200);

  const fetchHeaders = new Headers();
  const forbidden = [];
  req.headers.forEach(([k, v]) => {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) forbidden.push([k, v]);
    else fetchHeaders.append(k, v);
  });

  let body;
  if (req.body.kind === 'text') body = req.body.text;
  else if (req.body.kind === 'urlencoded') {
    body = new URLSearchParams(req.body.fields.map((f) => [f.key, f.value]));
  } else if (req.body.kind === 'formdata') {
    body = new FormData();
    req.body.fields.forEach((f) => body.append(f.key, f.value));
  }

  const fetchUrl = req.url.split('#')[0];
  let ruleId = null;
  const canDnr = window.chrome && chrome.declarativeNetRequest &&
    chrome.declarativeNetRequest.updateSessionRules;
  if (forbidden.length && canDnr) {
    ruleId = Math.floor(Math.random() * 1000000000) + 1;
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: forbidden.map(([k, v]) => ({
              header: k.toLowerCase(), operation: 'set', value: v
            }))
          },
          condition: {
            regexFilter: '^' + escapeRegExp(fetchUrl) + '$',
            resourceTypes: ['xmlhttprequest']
          }
        }]
      });
    } catch (e) {
      ruleId = null;
      toast('特殊请求头 (' + forbidden.map(([k]) => k).join(', ') + ') 设置失败: ' + e.message, 5200);
    }
  } else if (forbidden.length) {
    toast('当前环境无法设置特殊请求头: ' + forbidden.map(([k]) => k).join(', '), 5200);
  }

  const btn = $('sendBtn');
  abortController = new AbortController();
  abortReason = '';
  const timeout = setTimeout(() => { abortReason = 'timeout'; abortController.abort(); }, 60000);
  btn.textContent = '取消';
  btn.classList.add('btn-danger');
  setStatus(null, '发送中…');

  const started = performance.now();
  try {
    const resp = await fetch(fetchUrl, {
      method: req.method,
      headers: fetchHeaders,
      body: (req.method === 'GET' || req.method === 'HEAD') ? undefined : body,
      credentials: $('withCookies').checked ? 'include' : 'omit',
      redirect: 'follow',
      cache: 'no-store',
      signal: abortController.signal
    });
    const text = await resp.text();
    const elapsed = Math.round(performance.now() - started);
    const headers = [];
    resp.headers.forEach((v, k) => headers.push([k, v]));
    lastResponse = {
      status: resp.status,
      statusText: resp.statusText,
      text,
      headers,
      contentType: resp.headers.get('content-type') || '',
      elapsed,
      size: new Blob([text]).size,
      finalUrl: resp.url
    };
    renderResponse();
    addHistory(resp.status);
  } catch (e) {
    const elapsed = Math.round(performance.now() - started);
    lastResponse = null;
    let msg;
    if (abortReason === 'cancel') msg = '已取消发送。';
    else if (abortReason === 'timeout') msg = '请求超时（60 秒无响应）。请检查服务是否可达。';
    else {
      msg = '请求失败: ' + e.message + '\n\n常见原因：地址或端口不对、内网/VPN 未连通、HTTPS 证书不受信任（自签名证书需先在浏览器里打开该地址并信任）、服务未启动。';
    }
    setStatus('err', elapsed + ' ms');
    $('responseBody').innerHTML = '<span class="response-error">' + escapeHtml(msg) + '</span>';
    $('copyResponseBtn').disabled = true;
    $('downloadResponseBtn').disabled = true;
    addHistory(0);
  } finally {
    clearTimeout(timeout);
    abortController = null;
    btn.textContent = '发送';
    btn.classList.remove('btn-danger');
    if (ruleId !== null) {
      chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
    }
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

function setStatus(kind, meta) {
  const badge = $('statusBadge');
  if (kind === null) {
    badge.hidden = true;
  } else if (kind === 'err') {
    badge.hidden = false;
    badge.textContent = '失败';
    badge.className = 'status-badge serr';
  } else {
    badge.hidden = false;
    badge.textContent = kind.status + (kind.statusText ? ' ' + kind.statusText : '');
    badge.className = 'status-badge s' + String(kind.status)[0];
  }
  $('responseMeta').textContent = meta || '';
}

function highlightJson(pretty) {
  return escapeHtml(pretty).replace(
    /("(\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(\.\d+)?([eE][+-]?\d+)?/g,
    (m, str, _u, colon, bool) => {
      if (str) return colon ? '<span class="j-key">' + str + '</span>' + colon : '<span class="j-str">' + str + '</span>';
      if (bool) return '<span class="j-bool">' + m + '</span>';
      if (m === 'null') return '<span class="j-null">null</span>';
      return '<span class="j-num">' + m + '</span>';
    }
  );
}

function renderResponse() {
  if (!lastResponse) return;
  setStatus(lastResponse,
    lastResponse.elapsed + ' ms · ' + formatSize(lastResponse.size) +
    (lastResponse.finalUrl && lastResponse.finalUrl !== state.url ? ' · 最终地址 ' + lastResponse.finalUrl : ''));
  $('copyResponseBtn').disabled = false;
  $('downloadResponseBtn').disabled = false;
  const box = $('responseBody');
  if (responseTab === 'headers') {
    box.innerHTML = '<table class="resp-headers">' + lastResponse.headers
      .map(([k, v]) => '<tr><td>' + escapeHtml(k) + '</td><td>' + escapeHtml(v) + '</td></tr>')
      .join('') + '</table>';
  } else if (responseTab === 'raw') {
    box.textContent = lastResponse.text || '(空响应)';
  } else {
    const text = lastResponse.text;
    if (!text) { box.innerHTML = '<span class="response-empty">(空响应)</span>'; return; }
    if (text.length < 2 * 1024 * 1024) {
      try {
        box.innerHTML = highlightJson(JSON.stringify(JSON.parse(text), null, 2));
        return;
      } catch (e) { /* not json */ }
    }
    box.textContent = text;
  }
}

/* ---------- history ---------- */
function addHistory(status) {
  collectFromUi();
  historyItems.unshift({
    time: Date.now(),
    status,
    state: JSON.parse(JSON.stringify(state))
  });
  historyItems = historyItems.slice(0, 50);
  store.set({ history: historyItems });
  renderHistory();
}

function renderHistory() {
  const list = $('historyList');
  list.innerHTML = '';
  if (!historyItems.length) {
    list.innerHTML = '<p class="history-empty">暂无记录，发送一次请求后会出现在这里。</p>';
    return;
  }
  historyItems.forEach((item, idx) => {
    const div = document.createElement('div');
    div.className = 'history-item';
    const time = new Date(item.time).toLocaleString('zh-CN', { hour12: false });
    div.innerHTML =
      '<span class="h-method">' + escapeHtml(item.state.method) + '</span>' +
      '<span class="h-url">' + escapeHtml(item.state.url) + '</span>' +
      '<div class="h-time">' + escapeHtml(time) +
      (item.status ? ' · ' + item.status : ' · 失败') + '</div>';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'h-del';
    del.textContent = '✕';
    del.title = '删除这条记录';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      historyItems.splice(idx, 1);
      store.set({ history: historyItems });
      renderHistory();
    });
    div.appendChild(del);
    div.addEventListener('click', () => {
      applyState(JSON.parse(JSON.stringify(item.state)));
      toast('已恢复这条历史请求');
    });
    list.appendChild(div);
  });
}

/* ---------- wiring ---------- */
function init() {
  if (window.chrome && chrome.runtime && chrome.runtime.getManifest) {
    $('versionBadge').textContent = 'v' + chrome.runtime.getManifest().version;
  }

  $('methodSelect').addEventListener('change', () => { updateMethodColor(); saveDraft(); });
  $('urlInput').addEventListener('input', () => { syncParamsFromUrl(); saveDraft(); });
  $('urlInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendRequest();
  });
  $('urlInput').addEventListener('paste', (e) => {
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (looksLikeCurl(text)) {
      e.preventDefault();
      importCurl(text);
    }
  });
  document.addEventListener('paste', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (looksLikeCurl(text)) importCurl(text);
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') sendRequest();
  });

  $('sendBtn').addEventListener('click', sendRequest);
  $('resetBtn').addEventListener('click', () => {
    collectFromUi();
    const hasContent = state.url || state.bodyText ||
      state.params.some((p) => p.key) || state.headers.some((h) => h.key);
    if (hasContent && !confirm('清空当前请求的所有内容？')) return;
    applyState(Core.emptyState());
    lastResponse = null;
    setStatus(null, '');
    $('responseBody').innerHTML = '<p class="response-empty">发送请求后，响应会显示在这里。</p>';
    $('copyResponseBtn').disabled = true;
    $('downloadResponseBtn').disabled = true;
  });

  document.querySelectorAll('#requestTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#requestTabs .tab').forEach((t) => t.classList.toggle('active', t === tab));
      ['params', 'headers', 'body', 'auth'].forEach((name) => {
        $('panel-' + name).hidden = name !== tab.dataset.tab;
      });
    });
  });
  document.querySelectorAll('#responseTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#responseTabs .tab').forEach((t) => t.classList.toggle('active', t === tab));
      responseTab = tab.dataset.rtab;
      renderResponse();
    });
  });

  document.querySelectorAll('[data-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const listName = btn.dataset.add;
      state[listName].push({ key: '', value: '', enabled: true });
      renderKv(listName);
      const tbody = $(KV_TABLES[listName]);
      const lastRow = tbody.rows[tbody.rows.length - 1];
      lastRow.querySelector('input[type="text"]').focus();
    });
  });

  document.querySelectorAll('input[name="bodyType"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      state.bodyType = radio.value;
      updateBodyVisibility();
      validateJson();
      saveDraft();
    });
  });
  $('bodyText').addEventListener('input', () => { validateJson(); saveDraft(); });
  $('rawContentType').addEventListener('change', saveDraft);
  $('formatJsonBtn').addEventListener('click', () => {
    try {
      $('bodyText').value = JSON.stringify(JSON.parse($('bodyText').value), null, 2);
      validateJson();
      saveDraft();
    } catch (e) {
      toast('格式化失败: ' + e.message, 4000);
    }
  });

  $('authType').addEventListener('change', () => { updateAuthVisibility(); saveDraft(); });
  ['authToken', 'authUsername', 'authPassword', 'apiKeyName', 'apiKeyValue', 'apiKeyIn']
    .forEach((id) => $(id).addEventListener('input', saveDraft));
  $('withCookies').addEventListener('change', saveDraft);

  $('importCurlBtn').addEventListener('click', () => {
    $('importModal').hidden = false;
    $('importError').hidden = true;
    $('importText').focus();
  });
  $('importCancelBtn').addEventListener('click', () => { $('importModal').hidden = true; });
  $('importModal').addEventListener('click', (e) => {
    if (e.target === $('importModal')) $('importModal').hidden = true;
  });
  $('importConfirmBtn').addEventListener('click', () => {
    const text = $('importText').value;
    try {
      const { state: parsed, warnings } = Core.parseCurl(text);
      applyState(parsed);
      $('importModal').hidden = true;
      $('importText').value = '';
      toast(warnings.length ? '已导入 cURL。注意: ' + warnings.join('；') : '已导入 cURL，参数已填好',
        warnings.length ? 5200 : 2600);
    } catch (e) {
      $('importError').textContent = '解析失败: ' + e.message;
      $('importError').hidden = false;
    }
  });

  $('copyCurlBtn').addEventListener('click', async () => {
    collectFromUi();
    try {
      const text = Core.buildCurl(state);
      await navigator.clipboard.writeText(text);
      toast('已复制为 cURL');
    } catch (e) {
      toast('复制失败: ' + e.message, 4000);
    }
  });

  $('copyResponseBtn').addEventListener('click', async () => {
    if (!lastResponse) return;
    try {
      await navigator.clipboard.writeText(lastResponse.text);
      toast('已复制响应内容');
    } catch (e) {
      toast('复制失败: ' + e.message, 4000);
    }
  });
  $('downloadResponseBtn').addEventListener('click', () => {
    if (!lastResponse) return;
    const ext = /json/i.test(lastResponse.contentType) ? 'json'
      : /html/i.test(lastResponse.contentType) ? 'html'
      : /xml/i.test(lastResponse.contentType) ? 'xml' : 'txt';
    const url = URL.createObjectURL(new Blob([lastResponse.text], { type: lastResponse.contentType || 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'response.' + ext;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('historyToggleBtn').addEventListener('click', () => {
    const panel = $('historyPanel');
    panel.hidden = !panel.hidden;
    store.set({ historyOpen: !panel.hidden });
  });
  $('clearHistoryBtn').addEventListener('click', () => {
    if (!historyItems.length || !confirm('清空全部历史记录？')) return;
    historyItems = [];
    store.set({ history: historyItems });
    renderHistory();
  });

  store.get(['draft', 'history', 'withCookies', 'historyOpen']).then((data) => {
    historyItems = Array.isArray(data.history) ? data.history : [];
    renderHistory();
    $('withCookies').checked = !!data.withCookies;
    $('historyPanel').hidden = !data.historyOpen;
    if (data.draft && (data.draft.url || data.draft.bodyText)) applyState(data.draft);
    else applyState(Core.emptyState());
  }).catch(() => applyState(Core.emptyState()));
}

document.addEventListener('DOMContentLoaded', init);
