'use strict';

const Core = window.CurlPilotCore;
const $ = (id) => document.getElementById(id);

let state = Core.emptyState();
let lastResponse = null;
let responseTab = 'pretty';
let historyItems = [];
let savedItems = [];
let saveModalContext = null; // { mode: 'save'|'rename', snapshot, id }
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
    // Never throw / reject into callers: a quota failure while saving
    // history must not turn a successful send into a reported failure,
    // and a rejected chrome.storage promise must not go unhandled.
    // Tell the user instead (throttled: draft saves fire while typing).
    let result;
    try {
      if (window.chrome && chrome.storage && chrome.storage.local) {
        result = chrome.storage.local.set(obj);
      } else {
        Object.entries(obj).forEach(([k, v]) => localStorage.setItem('curlpilot:' + k, JSON.stringify(v)));
        result = Promise.resolve();
      }
    } catch (e) {
      result = Promise.reject(e);
    }
    return Promise.resolve(result).catch((e) => {
      const now = Date.now();
      if (now - (store._lastErrorToast || 0) > 10000) {
        store._lastErrorToast = now;
        toast('本地保存失败（历史/已保存/草稿可能没存上）: ' + e.message, 5200);
      }
    });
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
    list.push({ key: '', value: '', enabled: false });
  }
}

function kvRowClass(item) {
  // an empty row is unchecked but not greyed out like a disabled filled row
  return (!item.enabled && (item.key !== '' || item.value !== '')) ? 'disabled' : '';
}

function renderKv(listName) {
  const tbody = $(KV_TABLES[listName]);
  const list = state[listName];
  ensureTrailingEmpty(list);
  tbody.innerHTML = '';
  list.forEach((item, idx) => {
    if (item.key === '' && item.value === '') item.enabled = false;
    const tr = document.createElement('tr');
    tr.className = kvRowClass(item);

    const tdCheck = document.createElement('td');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = item.enabled;
    check.addEventListener('change', () => {
      if (item.key === '' && item.value === '') check.checked = false;
      item.enabled = check.checked;
      tr.className = kvRowClass(item);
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
      const prevKey = item.key;
      item.key = keyInput.value;
      // filling a name auto-enables the row; clearing it auto-disables.
      // Editing an existing name leaves a manual uncheck untouched.
      if (prevKey === '' && item.key !== '') item.enabled = true;
      if (item.key === '') item.enabled = false;
      check.checked = item.enabled;
      tr.className = kvRowClass(item);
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
  const params = count(state.params);
  const headers = count(state.headers);
  $('paramsCount').textContent = params;
  $('paramsCount').hidden = params === 0;
  $('headersCount').textContent = headers;
  $('headersCount').hidden = headers === 0;
  // Hoppscotch-style green dot on Body/Auth tabs when they hold a value
  // dot means "will actually be sent": a field with only a value and no key is dropped by buildRequest
  const fieldHas = (list) => list.some((i) => i.enabled && i.key !== '');
  let bodyHas = false;
  if (state.bodyType === 'json' || state.bodyType === 'raw') bodyHas = $('bodyText').value !== '';
  else if (state.bodyType === 'urlencoded') bodyHas = fieldHas(state.urlencodedFields);
  else if (state.bodyType === 'formdata') bodyHas = fieldHas(state.formFields);
  $('bodyDot').hidden = !bodyHas;
  const authType = $('authType').value;
  let authHas = false;
  if (authType === 'bearer') authHas = $('authToken').value.trim() !== '';
  else if (authType === 'basic') authHas = $('authUsername').value !== '' || $('authPassword').value !== '';
  else if (authType === 'apikey') authHas = $('apiKeyName').value.trim() !== '' && $('apiKeyValue').value.trim() !== '';
  $('authDot').hidden = !authHas;
}

/* ---------- URL <-> Params sync ---------- */
function syncUrlFromParams() {
  const raw = $('urlInput').value.trim();
  if (!raw) return;
  const enabled = state.params.filter((p) => p.enabled && p.key !== '');
  try {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw);
    const u = new URL(hasScheme ? raw : 'http://' + raw);
    // Bare query segments the Params table cannot represent (from
    // -G --data-urlencode 'hello world') survive a param edit too,
    // matching buildRequest instead of vanishing from the URL box.
    const bareSegments = Core.namelessQuerySegments(u.search, state.params);
    u.search = '';
    enabled.forEach((p) => u.searchParams.append(p.key, p.value));
    if (bareSegments.length) {
      const qs = u.searchParams.toString();
      u.search = qs ? qs + '&' + bareSegments.join('&') : bareSegments.join('&');
    }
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
  state = Core.normalizeState(next);
  const methodSelect = $('methodSelect');
  const method = (state.method || 'GET').toUpperCase();
  if (![...methodSelect.options].some((o) => o.value === method)) {
    // custom methods from cURL (e.g. PURGE) need an option, otherwise
    // setting .value silently clears the select and sends GET instead
    const opt = document.createElement('option');
    opt.textContent = method;
    methodSelect.appendChild(opt);
  }
  methodSelect.value = method;
  updateMethodColor();
  $('urlInput').value = state.url || '';
  ['params', 'headers', 'urlencodedFields', 'formFields'].forEach(renderKv);
  document.querySelectorAll('input[name="bodyType"]').forEach((r) => {
    r.checked = r.value === state.bodyType;
  });
  $('bodyText').value = state.bodyText || '';
  const rawSelect = $('rawContentType');
  if (![...rawSelect.options].some((o) => o.value === state.rawContentType)) {
    // imported/restored Raw types (text/csv, application/vnd.* ...) are
    // not in the fixed list; without an option the select silently
    // clears and the next collect/send downgrades it to text/plain
    const opt = document.createElement('option');
    opt.textContent = state.rawContentType;
    rawSelect.appendChild(opt);
  }
  rawSelect.value = state.rawContentType;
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
  updateCounts();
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

// Pasting a cURL asks first instead of silently overwriting the current
// request; the bottom toast alone was too easy to miss.
let pendingPaste = null;
function confirmPasteCurl(text) {
  let parsed;
  try {
    parsed = Core.parseCurl(text);
  } catch (e) {
    toast('导入失败: ' + e.message, 4000);
    return;
  }
  pendingPaste = parsed;
  $('pastePreview').textContent =
    (parsed.state.method || 'GET') + ' ' + (parsed.state.url || '(无 URL)');
  const warn = $('pasteWarnings');
  warn.textContent = parsed.warnings.length ? '注意: ' + parsed.warnings.join('；') : '';
  warn.hidden = !parsed.warnings.length;
  $('pasteConfirmModal').hidden = false;
  $('pasteConfirmBtn').focus();
}

function closePasteConfirm() {
  pendingPaste = null;
  $('pasteConfirmModal').hidden = true;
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
  // Ctrl+Enter / Enter must not fire a request from behind an open
  // modal (paste-confirm, import, save) the user is still deciding on.
  if (!abortController &&
      ['pasteConfirmModal', 'importModal', 'saveModal'].some((id) => !$(id).hidden)) return;
  if (abortController) { // button acts as cancel while sending
    abortReason = 'cancel';
    abortController.abort();
    return;
  }
  collectFromUi();
  // Snapshot now: history must record what was sent, not whatever
  // the user edits in the form while the request is in flight.
  const sentSnapshot = JSON.parse(JSON.stringify(state));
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
  try {
    req.headers.forEach(([k, v]) => {
      if (FORBIDDEN_HEADERS.has(k.toLowerCase())) forbidden.push([k, v]);
      else fetchHeaders.append(k, v);
    });
  } catch (e) {
    // buildRequest validates headers, but never let a Headers throw
    // escape as an unhandled rejection ("send does nothing").
    toast('请求头无法发送: ' + e.message, 5200);
    return;
  }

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
    // Keep the original bytes: resp.text() forces UTF-8 (GBK
    // responses turn to mojibake) and downloading decoded text
    // corrupts binary responses. Decode for display per charset,
    // download the bytes as received.
    const bytes = new Uint8Array(await resp.arrayBuffer());
    const elapsed = Math.round(performance.now() - started);
    const headers = [];
    resp.headers.forEach((v, k) => headers.push([k, v]));
    const contentType = resp.headers.get('content-type') || '';
    const decoded = Core.decodeResponseText(bytes, contentType);
    lastResponse = {
      status: resp.status,
      statusText: resp.statusText,
      text: decoded.text,
      bytes,
      charset: decoded.charset,
      binary: Core.isBinaryContentType(contentType),
      headers,
      contentType,
      contentDisposition: resp.headers.get('content-disposition') || '',
      elapsed,
      size: bytes.length,
      requestUrl: fetchUrl,
      finalUrl: resp.url
    };
    renderResponse();
    addHistory(resp.status, sentSnapshot);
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
    $('expandAllBtn').hidden = true;
    $('collapseAllBtn').hidden = true;
    $('downloadResponseBtn').disabled = true;
    // A user-cancelled send is not a failed request; recording it
    // as one buries real failures in the history list.
    if (abortReason !== 'cancel') addHistory(0, sentSnapshot);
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

/* foldable JSON tree for the response body */
function renderJsonNode(value, comma, label) {
  comma = comma || '';
  label = label || '';
  if (value === null) return label + '<span class="j-null">null</span>' + comma;
  if (typeof value === 'string') return label + '<span class="j-str">' + escapeHtml(JSON.stringify(value)) + '</span>' + comma;
  if (typeof value === 'number') return label + '<span class="j-num">' + value + '</span>' + comma;
  if (typeof value === 'boolean') return label + '<span class="j-bool">' + value + '</span>' + comma;
  const isArray = Array.isArray(value);
  const keys = isArray ? value.map((_, i) => i) : Object.keys(value);
  const open = isArray ? '[' : '{';
  const close = isArray ? ']' : '}';
  if (!keys.length) return label + open + close + comma;
  const countText = isArray ? keys.length + ' 项' : keys.length + ' 个字段';
  const entries = keys.map((key, i) => {
    const childComma = i < keys.length - 1 ? ',' : '';
    const childLabel = isArray ? '' : '<span class="j-key">' + escapeHtml(JSON.stringify(key)) + '</span>: ';
    return '<div class="jt-entry">' + renderJsonNode(value[key], childComma, childLabel) + '</div>';
  }).join('');
  return '<span class="jt-node">' +
    '<span class="jt-toggle" title="折叠/展开">▼</span>' + label + open +
    '<span class="jt-summary" hidden> … ' + close + comma +
    ' <span class="jt-count">' + countText + '</span></span>' +
    '<div class="jt-children">' + entries + '</div>' +
    '<div class="jt-close">' + close + comma + '</div>' +
    '</span>';
}

function setNodeCollapsed(node, collapsed) {
  node.classList.toggle('collapsed', collapsed);
  const toggle = node.querySelector(':scope > .jt-toggle');
  const summary = node.querySelector(':scope > .jt-summary');
  if (toggle) toggle.textContent = collapsed ? '▶' : '▼';
  if (summary) summary.hidden = !collapsed;
}

function setAllJsonCollapsed(collapsed) {
  document.querySelectorAll('#responseBody .jt-node')
    .forEach((node) => setNodeCollapsed(node, collapsed));
}

function renderResponse() {
  if (!lastResponse) return;
  setStatus(lastResponse,
    lastResponse.elapsed + ' ms · ' + formatSize(lastResponse.size) +
    (lastResponse.charset && lastResponse.charset !== 'utf-8'
      ? ' · 已按 ' + lastResponse.charset.toUpperCase() + ' 解码' : '') +
    // Compare against the URL actually fetched, not the typed text:
    // 'localhost:8080/api' vs 'http://localhost:8080/api' used to
    // report a redirect that never happened.
    (lastResponse.finalUrl && lastResponse.finalUrl !== lastResponse.requestUrl
      ? ' · 最终地址 ' + lastResponse.finalUrl : ''));
  $('copyResponseBtn').disabled = false;
  $('downloadResponseBtn').disabled = false;
  const box = $('responseBody');
  $('expandAllBtn').hidden = true;
  $('collapseAllBtn').hidden = true;
  if (responseTab !== 'headers' && lastResponse.binary) {
    box.innerHTML = '<span class="response-empty">(二进制响应，共 ' +
      formatSize(lastResponse.size) + '，点「下载」保存原始内容)</span>';
  } else if (responseTab === 'headers') {
    box.innerHTML = '<table class="resp-headers">' + lastResponse.headers
      .map(([k, v]) => '<tr><td>' + escapeHtml(k) + '</td><td>' + escapeHtml(v) + '</td></tr>')
      .join('') + '</table>';
  } else if (responseTab === 'raw') {
    box.textContent = lastResponse.text || '(空响应)';
  } else {
    const text = lastResponse.text;
    if (!text) { box.innerHTML = '<span class="response-empty">(空响应)</span>'; return; }
    if (text.length < 1024 * 1024 && !Core.hasLossyJsonNumber(text) &&
        !Core.hasDuplicateJsonKeys(text)) {
      try {
        box.innerHTML = renderJsonNode(JSON.parse(text), '');
        $('expandAllBtn').hidden = false;
        $('collapseAllBtn').hidden = false;
        return;
      } catch (e) {
        // Not JSON, or nested too deeply for the recursive tree
        // renderer (RangeError): fall through to the raw text instead
        // of letting renderResponse throw into sendRequest's catch,
        // which would report a successful response as a failure.
      }
    } else if (text.length < 1024 * 1024 &&
        (Core.hasLossyJsonNumber(text) || Core.hasDuplicateJsonKeys(text))) {
      // e.g. a snowflake ID (JSON.parse would round it in the tree)
      // or a repeated key (the tree would keep only the last value).
      // Show the exact original text; copying already used it as-is.
      try {
        JSON.parse(text);
        $('responseMeta').textContent += Core.hasDuplicateJsonKeys(text)
          ? ' · 含重复字段名，已显示原文避免字段被吞'
          : ' · 含超出 JS 安全整数的数字，已显示原文避免精度丢失';
      } catch (e) { /* not json, plain text below */ }
    }
    box.textContent = text;
  }
}

/* ---------- history ---------- */
function addHistory(status, snapshot) {
  if (!snapshot) { collectFromUi(); snapshot = JSON.parse(JSON.stringify(state)); }
  historyItems.unshift({
    time: Date.now(),
    status,
    state: snapshot
  });
  historyItems = historyItems.slice(0, 50);
  store.set({ history: historyItems });
  renderHistory();
}

function statusClass(status) {
  if (!status) return 'st-fail';
  if (status >= 200 && status < 300) return 'st-2xx';
  if (status >= 300 && status < 400) return 'st-3xx';
  if (status >= 400 && status < 500) return 'st-4xx';
  return 'st-5xx';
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
      '<div class="h-row"><span class="h-method">' + escapeHtml(item.state.method) + '</span>' +
      '<span class="h-url" title="' + escapeHtml(item.state.url) + '">' + escapeHtml(item.state.url) + '</span></div>' +
      '<div class="h-time">' + escapeHtml(time) + ' · ' +
      '<span class="h-status ' + statusClass(item.status) + '">' +
      (item.status ? item.status : '失败') + '</span></div>';
    const actions = document.createElement('span');
    actions.className = 'h-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'h-act';
    save.textContent = '保存';
    save.title = '保存为常用请求';
    save.addEventListener('click', (e) => {
      e.stopPropagation();
      openSaveModal(JSON.parse(JSON.stringify(item.state)));
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'h-act h-act-del';
    del.textContent = '✕';
    del.title = '删除这条记录';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      historyItems.splice(idx, 1);
      store.set({ history: historyItems });
      renderHistory();
    });
    actions.append(save, del);
    div.appendChild(actions);
    div.addEventListener('click', () => {
      applyState(JSON.parse(JSON.stringify(item.state)));
      toast('已恢复这条历史请求');
    });
    list.appendChild(div);
  });
}

/* ---------- saved requests ---------- */
function defaultSaveName(snapshot) {
  let path = snapshot.url || '';
  try {
    const u = new URL(snapshot.url);
    path = u.pathname && u.pathname !== '/' ? u.pathname : u.host;
  } catch (e) { /* keep raw url */ }
  return ((snapshot.method || 'GET') + ' ' + path).trim();
}

function openSaveModal(snapshot) {
  saveModalContext = { mode: 'save', snapshot };
  $('saveModalTitle').textContent = '保存请求';
  $('saveNameInput').value = defaultSaveName(snapshot);
  $('saveError').hidden = true;
  $('saveModal').hidden = false;
  $('saveNameInput').focus();
  $('saveNameInput').select();
}

function openRenameModal(item) {
  saveModalContext = { mode: 'rename', id: item.id };
  $('saveModalTitle').textContent = '重命名';
  $('saveNameInput').value = item.name;
  $('saveError').hidden = true;
  $('saveModal').hidden = false;
  $('saveNameInput').focus();
  $('saveNameInput').select();
}

function confirmSaveModal() {
  if (!saveModalContext) return;
  const name = $('saveNameInput').value.trim();
  if (!name) {
    $('saveError').textContent = '名字不能为空';
    $('saveError').hidden = false;
    return;
  }
  if (saveModalContext.mode === 'rename') {
    const dup = savedItems.some((i) => i.name === name && i.id !== saveModalContext.id);
    if (dup) {
      $('saveError').textContent = '已存在同名的保存请求';
      $('saveError').hidden = false;
      return;
    }
    const item = savedItems.find((i) => i.id === saveModalContext.id);
    if (item) item.name = name;
    store.set({ savedRequests: savedItems });
    renderSaved();
    $('saveModal').hidden = true;
    toast('已重命名为「' + name + '」');
    return;
  }
  const existing = savedItems.find((i) => i.name === name);
  if (existing && !confirm('已存在同名的保存请求「' + name + '」，覆盖它吗？')) return;
  if (existing) {
    existing.state = saveModalContext.snapshot;
    existing.time = Date.now();
    savedItems = [existing].concat(savedItems.filter((i) => i !== existing));
  } else {
    savedItems.unshift({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      name,
      time: Date.now(),
      state: saveModalContext.snapshot
    });
  }
  store.set({ savedRequests: savedItems });
  renderSaved();
  $('saveModal').hidden = true;
  $('historyPanel').classList.remove('collapsed');
  setSideTab('saved');
  toast('已保存「' + name + '」');
}

function renderSaved() {
  $('savedCount').textContent = savedItems.length;
  $('savedCount').hidden = savedItems.length === 0;
  const list = $('savedList');
  const keyword = ($('savedSearch').value || '').trim().toLowerCase();
  const items = keyword
    ? savedItems.filter((i) =>
        i.name.toLowerCase().includes(keyword) ||
        (i.state.url || '').toLowerCase().includes(keyword))
    : savedItems;
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = '<p class="history-empty">' +
      (keyword ? '没有匹配的保存请求。' : '暂无保存的请求，点顶部「保存请求」把当前请求存下来。') + '</p>';
    return;
  }
  items.forEach((item) => {
    const div = document.createElement('div');
    div.className = 'history-item';
    div.innerHTML =
      '<div class="h-name">' + escapeHtml(item.name) + '</div>' +
      '<div class="h-row"><span class="h-method">' + escapeHtml(item.state.method) + '</span>' +
      '<span class="h-url" title="' + escapeHtml(item.state.url) + '">' + escapeHtml(item.state.url) + '</span></div>';
    const actions = document.createElement('span');
    actions.className = 'h-actions';
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'h-act';
    rename.textContent = '✎';
    rename.title = '重命名';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      openRenameModal(item);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'h-act h-act-del';
    del.textContent = '✕';
    del.title = '删除这个保存请求';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!confirm('删除保存请求「' + item.name + '」？')) return;
      savedItems = savedItems.filter((i) => i.id !== item.id);
      store.set({ savedRequests: savedItems });
      renderSaved();
    });
    actions.append(rename, del);
    div.appendChild(actions);
    div.addEventListener('click', () => {
      applyState(JSON.parse(JSON.stringify(item.state)));
      toast('已恢复「' + item.name + '」');
    });
    list.appendChild(div);
  });
}

function setSideTab(name) {
  document.querySelectorAll('#sideTabs .side-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.side === name);
  });
  $('savedPanel').hidden = name !== 'saved';
  $('historyInner').hidden = name !== 'history';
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
      confirmPasteCurl(text);
    }
  });
  document.addEventListener('paste', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (looksLikeCurl(text)) confirmPasteCurl(text);
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') sendRequest();
  });

  $('sendBtn').addEventListener('click', sendRequest);
  $('resetBtn').addEventListener('click', () => {
    collectFromUi();
    const kvAny = (list) => list.some((i) => i.key || i.value);
    const hasContent = state.url || state.bodyText ||
      kvAny(state.params) || kvAny(state.headers) ||
      kvAny(state.urlencodedFields) || kvAny(state.formFields) ||
      state.auth.token || state.auth.username || state.auth.password ||
      state.auth.apiKeyValue;
    if (hasContent && !confirm('清空当前请求的所有内容？')) return;
    applyState(Core.emptyState());
    lastResponse = null;
    setStatus(null, '');
    $('responseBody').innerHTML = '<p class="response-empty">发送请求后，响应会显示在这里。</p>';
    $('copyResponseBtn').disabled = true;
    $('expandAllBtn').hidden = true;
    $('collapseAllBtn').hidden = true;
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
      state[listName].push({ key: '', value: '', enabled: false });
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
      updateCounts();
      saveDraft();
    });
  });
  $('bodyText').addEventListener('input', () => { validateJson(); updateCounts(); saveDraft(); });
  $('rawContentType').addEventListener('change', saveDraft);
  $('formatJsonBtn').addEventListener('click', () => {
    // JSON.parse/stringify would silently round a snowflake ID
    // (9007199254740993 -> ...992) or turn 1e400 into null; keep
    // the original text instead of formatting it into wrong data.
    if (Core.hasLossyJsonNumber($('bodyText').value)) {
      toast('含超出 JS 安全整数的数字（如雪花 ID），格式化会改掉数值，已保持原文', 5200);
      return;
    }
    if (Core.hasDuplicateJsonKeys($('bodyText').value)) {
      toast('含重复字段名，格式化只会保留最后一个、其余会被吞，已保持原文', 5200);
      return;
    }
    try {
      $('bodyText').value = JSON.stringify(JSON.parse($('bodyText').value), null, 2);
      validateJson();
      saveDraft();
    } catch (e) {
      toast('格式化失败: ' + e.message, 4000);
    }
  });

  $('authType').addEventListener('change', () => { updateAuthVisibility(); updateCounts(); saveDraft(); });
  ['authToken', 'authUsername', 'authPassword', 'apiKeyName', 'apiKeyValue', 'apiKeyIn']
    .forEach((id) => $(id).addEventListener('input', () => { updateCounts(); saveDraft(); }));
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

  $('pasteConfirmBtn').addEventListener('click', () => {
    if (!pendingPaste) { closePasteConfirm(); return; }
    const { state: parsed } = pendingPaste;
    closePasteConfirm();
    applyState(parsed);
    toast('已导入 cURL，参数已填好');
  });
  $('pasteCancelBtn').addEventListener('click', closePasteConfirm);
  $('pasteDismissBtn').addEventListener('click', closePasteConfirm);
  $('pasteConfirmModal').addEventListener('click', (e) => {
    if (e.target === $('pasteConfirmModal')) closePasteConfirm();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('pasteConfirmModal').hidden) closePasteConfirm();
  });

  $('copyCurlBtn').addEventListener('click', async () => {
    collectFromUi();
    try {
      const warnings = Core.buildRequest(state).warnings;
      const text = Core.buildCurl(state);
      await navigator.clipboard.writeText(text);
      // e.g. GET with a Body: the exported cURL drops it (as the
      // browser send would) — say so instead of copying silently
      toast(warnings.length ? '已复制为 cURL。注意: ' + warnings.join('；') : '已复制为 cURL',
        warnings.length ? 5200 : 2600);
    } catch (e) {
      toast('复制失败: ' + e.message, 4000);
    }
  });

  $('copyResponseBtn').addEventListener('click', async () => {
    if (!lastResponse) return;
    if (lastResponse.binary) {
      toast('二进制响应复制出来会损坏，请用「下载」保存原始内容', 4000);
      return;
    }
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
      : /xml/i.test(lastResponse.contentType) ? 'xml'
      : /pdf/i.test(lastResponse.contentType) ? 'pdf'
      : /zip/i.test(lastResponse.contentType) ? 'zip'
      : /png/i.test(lastResponse.contentType) ? 'png'
      : /jpe?g/i.test(lastResponse.contentType) ? 'jpg'
      : /gif/i.test(lastResponse.contentType) ? 'gif'
      : lastResponse.binary ? 'bin' : 'txt';
    const url = URL.createObjectURL(new Blob(
      [lastResponse.bytes || lastResponse.text],
      { type: lastResponse.contentType || 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = Core.parseContentDispositionFilename(lastResponse.contentDisposition) || ('response.' + ext);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('sidebarCollapseBtn').addEventListener('click', () => {
    $('historyPanel').classList.add('collapsed');
  });
  $('sidebarExpandBtn').addEventListener('click', () => {
    $('historyPanel').classList.remove('collapsed');
  });
  document.querySelectorAll('[data-strip]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('historyPanel').classList.remove('collapsed');
      setSideTab(btn.dataset.strip);
    });
  });
  document.querySelectorAll('#sideTabs .side-tab').forEach((tab) => {
    tab.addEventListener('click', () => setSideTab(tab.dataset.side));
  });
  $('savedSearch').addEventListener('input', renderSaved);

  $('saveRequestBtn').addEventListener('click', () => {
    collectFromUi();
    if (!state.url) { toast('请先填写 URL 再保存', 4000); return; }
    openSaveModal(JSON.parse(JSON.stringify(state)));
  });
  $('saveCancelBtn').addEventListener('click', () => { $('saveModal').hidden = true; });
  $('saveModal').addEventListener('click', (e) => {
    if (e.target === $('saveModal')) $('saveModal').hidden = true;
  });
  $('saveConfirmBtn').addEventListener('click', confirmSaveModal);
  $('saveNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmSaveModal();
  });

  $('expandAllBtn').addEventListener('click', () => setAllJsonCollapsed(false));
  $('collapseAllBtn').addEventListener('click', () => setAllJsonCollapsed(true));
  $('responseBody').addEventListener('click', (e) => {
    const toggle = e.target.closest('.jt-toggle');
    if (!toggle) return;
    const node = toggle.closest('.jt-node');
    if (node) setNodeCollapsed(node, !node.classList.contains('collapsed'));
  });
  $('clearHistoryBtn').addEventListener('click', () => {
    if (!historyItems.length || !confirm('清空全部历史记录？')) return;
    historyItems = [];
    store.set({ history: historyItems });
    renderHistory();
  });

  store.get(['draft', 'history', 'savedRequests', 'withCookies']).then((data) => {
    // Drop entries whose shape is broken (older version / corrupted
    // storage) instead of letting renderHistory/renderSaved throw and
    // take the whole init down; enforce the 50 cap on load too.
    const validEntry = (i) => i && typeof i === 'object' && i.state && typeof i.state === 'object';
    historyItems = (Array.isArray(data.history) ? data.history : [])
      .filter(validEntry).slice(0, 50);
    savedItems = (Array.isArray(data.savedRequests) ? data.savedRequests : [])
      .filter((i) => validEntry(i) && typeof i.name === 'string');
    renderHistory();
    renderSaved();
    $('withCookies').checked = !!data.withCookies;
    $('historyPanel').hidden = false; // sidebar shown by default, on the history tab
    setSideTab('history');
    const draft = Core.normalizeState(data.draft);
    const kvHas = (list) => list.some((i) => i.key !== '' || i.value !== '');
    const draftHasContent = draft.url || draft.bodyText || draft.method !== 'GET' ||
      draft.bodyType !== 'none' || kvHas(draft.params) || kvHas(draft.headers) ||
      kvHas(draft.urlencodedFields) || kvHas(draft.formFields) ||
      draft.auth.type !== 'none' || draft.auth.token || draft.auth.username || draft.auth.password ||
      draft.auth.apiKeyValue;
    // A draft holding only headers/fields/auth (URL not typed yet) is
    // still the user's work; the old url/bodyText-only check dropped it.
    applyState(draftHasContent ? draft : Core.emptyState());
  }).catch(() => applyState(Core.emptyState()));
}

document.addEventListener('DOMContentLoaded', init);
