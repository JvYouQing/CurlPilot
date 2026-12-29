/*
 * CurlPilot core: cURL parsing / generation and request building.
 * Pure functions with no DOM dependency so they can be unit tested in Node.
 */
(function (global) {
  'use strict';

  function emptyState() {
    return {
      method: 'GET',
      url: '',
      params: [],
      headers: [],
      bodyType: 'none',
      bodyText: '',
      rawContentType: 'text/plain',
      urlencodedFields: [],
      formFields: [],
      auth: {
        type: 'none',
        token: '',
        username: '',
        password: '',
        apiKeyName: 'X-API-Key',
        apiKeyValue: '',
        apiKeyIn: 'header'
      }
    };
  }

  /* Coerce a persisted/restored state (draft, history, saved) into the
   * shape the UI expects. Stored data may come from an older version or
   * be corrupted; without this a single bad field (e.g. params not an
   * array) breaks rendering on every load. Unknown values fall back to
   * defaults, valid values (incl. disabled rows and custom methods) are
   * preserved. */
  function normalizeState(input) {
    const state = emptyState();
    if (!input || typeof input !== 'object') return state;
    const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
    const kvList = (v) => (Array.isArray(v) ? v : [])
      .filter((i) => i && typeof i === 'object')
      .map((i) => ({ key: str(i.key), value: str(i.value), enabled: i.enabled !== false }));
    state.method = str(input.method).trim().toUpperCase() || 'GET';
    state.url = str(input.url);
    state.params = kvList(input.params);
    state.headers = kvList(input.headers);
    state.urlencodedFields = kvList(input.urlencodedFields);
    state.formFields = kvList(input.formFields);
    if (['none', 'json', 'urlencoded', 'formdata', 'raw'].includes(input.bodyType)) {
      state.bodyType = input.bodyType;
    }
    state.bodyText = str(input.bodyText);
    state.rawContentType = str(input.rawContentType) || 'text/plain';
    const auth = (input.auth && typeof input.auth === 'object') ? input.auth : {};
    if (['none', 'bearer', 'basic', 'apikey'].includes(auth.type)) state.auth.type = auth.type;
    state.auth.token = str(auth.token);
    state.auth.username = str(auth.username);
    state.auth.password = str(auth.password);
    state.auth.apiKeyName = str(auth.apiKeyName) || 'X-API-Key';
    state.auth.apiKeyValue = str(auth.apiKeyValue);
    state.auth.apiKeyIn = auth.apiKeyIn === 'query' ? 'query' : 'header';
    return state;
  }

  /* True when JSON text contains a number that JSON.parse would display
   * wrongly: integers beyond Number.MAX_SAFE_INTEGER (e.g. snowflake
   * IDs), overflow to Infinity, or underflow to 0. Numbers inside
   * strings do not count. The response viewer falls back to the raw
   * text for such payloads instead of showing a mangled tree. */
  function hasLossyJsonNumber(text) {
    const s = String(text || '');
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"') {
        i++;
        while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; i++; }
        i++;
        continue;
      }
      if (ch === '-' || (ch >= '0' && ch <= '9')) {
        const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
        if (m) {
          const token = m[0];
          const value = Number(token);
          if (!Number.isFinite(value)) return true;
          if (/^-?\d+$/.test(token) && !Number.isSafeInteger(value)) return true;
          if (value === 0 && /[1-9]/.test(token)) return true; // underflow, e.g. 1e-400
          i += token.length;
          continue;
        }
      }
      i++;
    }
    return false;
  }

  /* ---------------- shell tokeniser ---------------- */

  function tokenize(input) {
    const text = String(input || '').replace(/\r\n/g, '\n');
    const cmdStyle = /\^["\n&|<>]/.test(text);
    const tokens = [];
    let cur = '';
    let has = false;
    let quote = null; // null | "'" | '"' | "$'"
    let i = 0;

    function push() {
      if (has) tokens.push(cur);
      cur = '';
      has = false;
    }

    while (i < text.length) {
      const ch = text[i];
      const next = text[i + 1];

      if (quote === "'") {
        if (ch === "'") {
          // '\''  -> literal quote inside single-quoted string
          if (text[i + 1] === '\\' && text[i + 2] === "'" && text[i + 3] === "'") {
            cur += "'";
            i += 4;
            continue;
          }
          quote = null;
          i++;
          continue;
        }
        cur += ch;
        i++;
        continue;
      }

      if (quote === "$'") {
        if (ch === "'") { quote = null; i++; continue; }
        if (ch === '\\' && next !== undefined) {
          const map = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v', '0': '\0' };
          if (next === 'x' && /^[0-9a-fA-F]{2}/.test(text.slice(i + 2, i + 4))) {
            cur += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16));
            i += 4;
            continue;
          }
          // bash $'...' unicode escapes, e.g. Firefox copy-as-cURL: \u5927 -> 大
          if ((next === 'u' || next === 'U')) {
            const digits = next === 'u' ? 4 : 8;
            const hex = text.slice(i + 2, i + 2 + digits);
            if (new RegExp('^[0-9a-fA-F]{' + digits + '}$').test(hex)) {
              cur += String.fromCodePoint(parseInt(hex, 16));
              i += 2 + digits;
              continue;
            }
            cur += '\\' + next;
            i += 2;
            continue;
          }
          cur += (next in map) ? map[next] : next;
          i += 2;
          continue;
        }
        cur += ch;
        i++;
        continue;
      }

      if (quote === '"') {
        if (cmdStyle && ch === '^' && next === '"') { quote = null; i += 2; continue; }
        if (cmdStyle && ch === '^' && next !== undefined && '&|<>^'.includes(next)) {
          cur += next; i += 2; continue;
        }
        if (ch === '"') { quote = null; i++; continue; }
        if (ch === '\\' && next !== undefined && '"\\$`\n'.includes(next)) {
          if (next !== '\n') cur += next;
          i += 2;
          continue;
        }
        cur += ch;
        i++;
        continue;
      }

      // unquoted
      if (ch === ' ' || ch === '\t' || ch === '\n') { push(); i++; continue; }
      if (ch === '\\' && next === '\n') { i += 2; continue; } // line continuation
      if (cmdStyle && ch === '^' && next === '\n') { i += 2; continue; }
      if (cmdStyle && ch === '^' && next === '"') { quote = '"'; has = true; i += 2; continue; }
      if (cmdStyle && ch === '^' && next !== undefined) { cur += next; has = true; i += 2; continue; }
      if (ch === '$' && next === "'") { quote = "$'"; has = true; i += 2; continue; }
      if (ch === "'") { quote = "'"; has = true; i++; continue; }
      if (ch === '"') { quote = '"'; has = true; i++; continue; }
      if (ch === '\\' && next !== undefined) { cur += next; has = true; i += 2; continue; }
      cur += ch;
      has = true;
      i++;
    }
    push();
    return tokens;
  }

  /* ---------------- cURL parsing ---------------- */

  const VALUE_FLAGS_IGNORED = new Set([
    '--connect-timeout', '--max-time', '-m', '--retry', '--retry-delay',
    '--retry-max-time', '--cacert', '--cert', '-E', '--key', '--proxy', '-x',
    '--proxy-user', '--resolve', '--interface', '--limit-rate', '--output',
    '-o', '--dump-header', '-D', '--cookie-jar', '-c', '--write-out', '-w',
    '--config', '-K', '--upload-file', '-T', '--range', '-r', '--referer',
    '--ciphers', '--tls-max', '--http2-prior-knowledge'
  ]);
  const BOOL_FLAGS_IGNORED = new Set([
    '-k', '--insecure', '-s', '--silent', '-S', '--show-error', '-i',
    '--include', '-v', '--verbose', '--compressed', '-L', '--location',
    '--location-trusted', '-f', '--fail', '--fail-with-body', '-#',
    '--progress-bar', '--http1.1', '--http2', '--http3', '-g', '--globoff',
    '--no-buffer', '-N', '--raw', '--path-as-is', '-q', '--disable',
    '--remote-name', '-O', '--create-dirs', '--anyauth', '--basic',
    '-0', '--http1.0'
  ]);

  function looksLikeJson(s) {
    const t = String(s || '').trim();
    return (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
  }

  function parseCurl(input) {
    const warnings = [];
    const state = emptyState();
    let text = String(input || '').trim();
    if (!text) throw new Error('cURL 内容为空');
    // strip a leading prompt / variable assignment noise is not attempted;
    // just require the command to start with curl (after optional $ / >).
    text = text.replace(/^[$>]\s*/, '');
    const tokens = tokenize(text);
    if (!tokens.length || !/(^|\/)curl(\.exe)?$/i.test(tokens[0])) {
      throw new Error('不是以 curl 开头的命令');
    }

    let method = '';
    let url = '';
    const dataParts = [];
    let forceGet = false;
    let jsonFlag = false;
    const formFields = [];

    function addHeader(raw) {
      const idx = raw.indexOf(':');
      if (idx === -1) {
        if (raw.endsWith(';')) {
          state.headers.push({ key: raw.slice(0, -1).trim(), value: '', enabled: true });
        } else if (raw.trim()) {
          warnings.push('无法解析的请求头: ' + raw);
        }
        return;
      }
      const key = raw.slice(0, idx).trim();
      const value = raw.slice(idx + 1).trim();
      // curl: -H 'Accept:' removes the header, -H 'Accept;' sends it empty
      if (key) state.headers.push({ key, value, enabled: value !== '' });
    }

    for (let i = 1; i < tokens.length; i++) {
      let tok = tokens[i];
      let inlineValue = null;
      const eq = tok.indexOf('=');
      if (tok.startsWith('--') && eq > 2) {
        inlineValue = tok.slice(eq + 1);
        tok = tok.slice(0, eq);
      }
      const takeValue = () => {
        if (inlineValue !== null) return inlineValue;
        if (i + 1 < tokens.length) return tokens[++i];
        warnings.push('参数 ' + tok + ' 缺少值');
        return '';
      };

      // attached short option values, e.g. -XPUT, -H'Accept: x', -d'{"a":1}', -skd'...'
      const attached = /^-([ksSivLfNqOg]*)([XHdFubAe])([\s\S]+)$/.exec(tok);
      if (attached && attached[1].split('').every((c) => BOOL_FLAGS_IGNORED.has('-' + c))) {
        inlineValue = attached[3].replace(/^=/, '');
        tok = '-' + attached[2];
      }

      // combined short flags, e.g. -skL
      if (/^-[a-zA-Z]{2,}$/.test(tok) && !tok.startsWith('--')) {
        const letters = tok.slice(1).split('');
        if (letters.every((c) => BOOL_FLAGS_IGNORED.has('-' + c))) continue;
      }

      switch (tok) {
        case '-X': case '--request':
          method = takeValue().toUpperCase();
          break;
        case '--url':
          url = takeValue();
          break;
        case '-H': case '--header':
          addHeader(takeValue());
          break;
        case '-d': case '--data': case '--data-raw': case '--data-binary':
        case '--data-ascii': case '--json': {
          if (tok === '--json') jsonFlag = true;
          const value = takeValue();
          if (tok !== '--data-raw' && value.startsWith('@')) {
            warnings.push(tok + ' ' + value + ' 是文件引用，浏览器里读不到该文件，已按字面文本保留，请手动粘贴文件内容');
          }
          dataParts.push({ value, urlencode: false });
          break;
        }
        case '--data-urlencode':
          dataParts.push({ value: takeValue(), urlencode: true });
          break;
        case '-F': case '--form': case '--form-string': {
          const raw = takeValue();
          const eqIdx = raw.indexOf('=');
          if (eqIdx === -1) { warnings.push('无法解析的表单字段: ' + raw); break; }
          const key = raw.slice(0, eqIdx);
          let value = raw.slice(eqIdx + 1);
          // --form-string takes the value literally: a leading @ and
          // ';type=' have no special meaning (buildCurl exports it).
          if (tok === '--form-string') {
            formFields.push({ key, value, enabled: true });
            break;
          }
          const semi = value.indexOf(';');
          if (value.startsWith('@')) {
            warnings.push('表单字段 ' + key + ' 是文件上传 (' + value + ')，浏览器里需要重新选择文件，第一版先按文本发送');
          } else if (semi !== -1 && /;\s*(type|filename)=/.test(value)) {
            value = value.slice(0, semi);
          }
          formFields.push({ key, value, enabled: true });
          break;
        }
        case '-u': case '--user': {
          const raw = takeValue();
          const c = raw.indexOf(':');
          state.auth.type = 'basic';
          state.auth.username = c === -1 ? raw : raw.slice(0, c);
          state.auth.password = c === -1 ? '' : raw.slice(c + 1);
          break;
        }
        case '--oauth2-bearer':
          state.auth.type = 'bearer';
          state.auth.token = takeValue().trim();
          break;
        case '--digest': case '--ntlm': case '--negotiate':
          warnings.push(tok + ' 认证浏览器里不支持，-u 账号密码会按 Basic 发送，服务端可能拒绝');
          break;
        case '-b': case '--cookie': {
          const raw = takeValue();
          if (raw && !raw.includes('=') && !raw.includes(';')) {
            warnings.push('--cookie 指向文件 ' + raw + '，已忽略，请手动填写 Cookie');
          } else if (raw) {
            state.headers.push({ key: 'Cookie', value: raw, enabled: true });
          }
          break;
        }
        case '-A': case '--user-agent':
          state.headers.push({ key: 'User-Agent', value: takeValue(), enabled: true });
          break;
        case '-e': case '--referer':
          state.headers.push({ key: 'Referer', value: takeValue(), enabled: true });
          break;
        case '-G': case '--get':
          forceGet = true;
          break;
        case '-I': case '--head':
          method = 'HEAD';
          break;
        default:
          if (BOOL_FLAGS_IGNORED.has(tok)) break;
          if (VALUE_FLAGS_IGNORED.has(tok)) { takeValue(); break; }
          if (tok.startsWith('-') && tok !== '-') {
            warnings.push('忽略未识别的参数: ' + tok);
            break;
          }
          if (!url) url = tok;
          else warnings.push('忽略多余的参数: ' + tok);
      }
    }

    if (!url) throw new Error('cURL 里没有找到 URL');
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
      const isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url);
      url = (isLocal ? 'http://' : 'https://') + url;
      warnings.push('URL 没有协议，已补 ' + (isLocal ? 'http://' : 'https://'));
    }
    state.url = url;

    // query params from URL
    try {
      const u = new URL(url);
      u.searchParams.forEach((value, key) => {
        state.params.push({ key, value, enabled: true });
        if (key === '') warnings.push('URL 里有无名字的参数 (=' + value + ')，发送时会被丢弃');
      });
    } catch (e) { /* keep url as typed */ }

    // Authorization header -> Auth tab
    const authIdx = state.headers.findIndex((h) => h.key.toLowerCase() === 'authorization');
    if (authIdx !== -1 && state.auth.type === 'none') {
      const value = state.headers[authIdx].value;
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      const basic = /^Basic\s+(.+)$/i.exec(value);
      if (bearer) {
        state.auth.type = 'bearer';
        state.auth.token = bearer[1].trim();
        state.headers.splice(authIdx, 1);
      } else if (basic) {
        try {
          const decoded = decodeURIComponent(escape(atob(basic[1].trim())));
          const c = decoded.indexOf(':');
          state.auth.type = 'basic';
          state.auth.username = c === -1 ? decoded : decoded.slice(0, c);
          state.auth.password = c === -1 ? '' : decoded.slice(c + 1);
          state.headers.splice(authIdx, 1);
        } catch (e) { /* leave as header */ }
      }
    }

    const contentType = (state.headers.find((h) => h.key.toLowerCase() === 'content-type') || {}).value || '';

    if (formFields.length) {
      state.bodyType = 'formdata';
      state.formFields = formFields;
    } else if (dataParts.length) {
      // --data-urlencode parts are literal name=content: the content may
      // itself contain & or =, which must be encoded, not split.
      const urlencodeFields = [];
      let urlencodeRaw = null;
      const plainParts = [];
      dataParts.forEach((part) => {
        if (!part.urlencode) { plainParts.push(part.value); return; }
        const eqIdx = part.value.indexOf('=');
        const atIdx = part.value.indexOf('@');
        if (atIdx !== -1 && (eqIdx === -1 || atIdx < eqIdx)) {
          const name = part.value.slice(0, atIdx);
          warnings.push('--data-urlencode ' + part.value + ' 是文件引用，浏览器里读不到该文件' +
            (name ? '，已保留字段 ' + name + '，请手动填写内容' : '，已忽略'));
          if (name) urlencodeFields.push({ key: name, value: '', enabled: true });
          return;
        }
        if (eqIdx > 0) {
          urlencodeFields.push({
            key: part.value.slice(0, eqIdx),
            value: part.value.slice(eqIdx + 1),
            enabled: true
          });
        } else {
          const content = eqIdx === 0 ? part.value.slice(1) : part.value;
          urlencodeRaw = (urlencodeRaw === null ? '' : urlencodeRaw + '&') +
            encodeURIComponent(content).replace(/%20/g, '+');
        }
      });
      const joined = plainParts.join('&');
      if (forceGet) {
        // -G: data becomes query string
        const extra = new URLSearchParams(joined);
        extra.forEach((value, key) => state.params.push({ key, value, enabled: true }));
        urlencodeFields.forEach((f) => state.params.push({ key: f.key, value: f.value, enabled: true }));
        try {
          const u = new URL(state.url);
          extra.forEach((value, key) => u.searchParams.append(key, value));
          urlencodeFields.forEach((f) => u.searchParams.append(f.key, f.value));
          state.url = u.toString();
          if (urlencodeRaw) {
            state.url += (state.url.includes('?') ? '&' : '?') + urlencodeRaw;
          }
        } catch (e) { /* ignore */ }
      } else if (urlencodeFields.length || urlencodeRaw !== null ||
          /application\/x-www-form-urlencoded/i.test(contentType)) {
        const fields = urlencodeFields.slice();
        if (joined) {
          new URLSearchParams(joined.replace(/^=/, '')).forEach((value, key) => {
            fields.push({ key, value, enabled: true });
          });
        }
        if (urlencodeRaw !== null && !fields.length) {
          state.bodyType = 'raw';
          state.bodyText = urlencodeRaw;
          state.rawContentType = 'application/x-www-form-urlencoded';
        } else {
          if (urlencodeRaw !== null) {
            warnings.push('--data-urlencode 的无名字内容已作为字段值保留，发送时形式与 curl 略有不同');
            fields.push({ key: '', value: decodeURIComponent(urlencodeRaw.replace(/\+/g, ' ')), enabled: true });
          }
          state.bodyType = 'urlencoded';
          state.urlencodedFields = fields;
          if (!fields.length && joined) {
            state.bodyType = 'raw';
            state.bodyText = joined;
          }
        }
      } else if (contentType && !jsonFlag && !/application\/json|\+json/i.test(contentType)) {
        // An explicit non-JSON Content-Type wins over shape guessing:
        // raw text 'a=1&b=2' sent as text/plain (or text/csv etc.) must
        // not come back as form fields, nor '{"a":1}' as a JSON body.
        state.bodyType = 'raw';
        state.bodyText = joined;
        state.rawContentType = contentType.split(';')[0].trim();
      } else if (jsonFlag || /application\/json|\+json/i.test(contentType) || looksLikeJson(joined)) {
        state.bodyType = 'json';
        state.bodyText = joined;
        if (jsonFlag && !contentType) {
          state.headers.push({ key: 'Content-Type', value: 'application/json', enabled: true });
          state.headers.push({ key: 'Accept', value: 'application/json', enabled: true });
        }
      } else if (/^[\w.\-[\]]+=[^&]*(&[\w.\-[\]]+=[^&]*)*$/.test(joined)) {
        state.bodyType = 'urlencoded';
        new URLSearchParams(joined).forEach((value, key) => {
          state.urlencodedFields.push({ key, value, enabled: true });
        });
      } else {
        state.bodyType = 'raw';
        state.bodyText = joined;
        if (contentType) state.rawContentType = contentType.split(';')[0].trim();
      }
    }

    state.method = method || (forceGet ? 'GET' : (dataParts.length || formFields.length ? 'POST' : 'GET'));
    return { state, warnings };
  }

  /* ---------------- request building ---------------- */

  function buildRequest(state) {
    const warnings = [];
    const method = (state.method || 'GET').toUpperCase();
    let url = String(state.url || '').trim();
    if (!url) throw new Error('请先填写 URL');
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
      const isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url);
      url = (isLocal ? 'http://' : 'https://') + url;
    }

    const enabledParams = (state.params || []).filter((p) => p.enabled && p.key !== '');
    const auth = state.auth || { type: 'none' };
    try {
      const u = new URL(url);
      if ((state.params || []).length) {
        u.search = '';
        enabledParams.forEach((p) => u.searchParams.append(p.key, p.value));
      }
      if (auth.type === 'apikey' && auth.apiKeyIn === 'query' && auth.apiKeyName && String(auth.apiKeyValue || '').trim() !== '') {
        u.searchParams.set(auth.apiKeyName, auth.apiKeyValue || '');
      }
      url = u.toString();
    } catch (e) {
      throw new Error('URL 格式不正确: ' + url);
    }

    let headers = (state.headers || [])
      .filter((h) => h.enabled && h.key.trim() !== '')
      .map((h) => [h.key.trim(), h.value]);

    headers.forEach(([k, v]) => {
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) {
        throw new Error('请求头名称不合法: ' + k + '（名称里不能有空格或冒号）');
      }
      if (/[\r\n\0]/.test(String(v))) {
        throw new Error('请求头 ' + k + ' 的值里不能有换行');
      }
    });

    const setHeader = (key, value) => {
      headers = headers.filter(([k]) => k.toLowerCase() !== key.toLowerCase());
      headers.push([key, value]);
    };
    const hasHeader = (key) => headers.some(([k]) => k.toLowerCase() === key.toLowerCase());

    if (auth.type === 'bearer' && String(auth.token || '').trim() !== '') {
      setHeader('Authorization', 'Bearer ' + auth.token.trim());
    } else if (auth.type === 'basic' && (auth.username || auth.password)) {
      const raw = (auth.username || '') + ':' + (auth.password || '');
      setHeader('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(raw))));
    } else if (auth.type === 'apikey' && auth.apiKeyIn !== 'query' && auth.apiKeyName && String(auth.apiKeyValue || '').trim() !== '') {
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(auth.apiKeyName.trim())) {
        throw new Error('API Key 名称不合法: ' + auth.apiKeyName + '（名称里不能有空格或冒号）');
      }
      setHeader(auth.apiKeyName.trim(), auth.apiKeyValue || '');
    }

    let body = { kind: 'none' };
    const type = state.bodyType || 'none';
    if (type === 'json' || type === 'raw') {
      const text = state.bodyText || '';
      if (text !== '') body = { kind: 'text', text };
      if (!hasHeader('Content-Type') && text !== '') {
        setHeader('Content-Type', type === 'json' ? 'application/json' : (state.rawContentType || 'text/plain'));
      }
    } else if (type === 'urlencoded') {
      const fields = (state.urlencodedFields || []).filter((f) => f.enabled && f.key !== '');
      if (fields.length) {
        body = { kind: 'urlencoded', fields };
        // fetch(URLSearchParams) and curl --data-raw both send this
        // Content-Type by default; stating it explicitly keeps the
        // exported cURL re-importable as fields (a Chinese field name
        // percent-encodes to %E5... which otherwise looks like raw text).
        if (!hasHeader('Content-Type')) setHeader('Content-Type', 'application/x-www-form-urlencoded');
      }
    } else if (type === 'formdata') {
      const fields = (state.formFields || []).filter((f) => f.enabled && f.key !== '');
      if (fields.length) body = { kind: 'formdata', fields };
      // browser sets multipart boundary itself; a manual Content-Type would break it
      if (hasHeader('Content-Type')) {
        const ct = headers.find(([k]) => k.toLowerCase() === 'content-type')[1];
        if (/multipart\/form-data/i.test(ct)) {
          headers = headers.filter(([k]) => k.toLowerCase() !== 'content-type');
          warnings.push('已移除手动填写的 multipart Content-Type，由浏览器自动生成 boundary');
        }
      }
    }

    if ((method === 'GET' || method === 'HEAD') && body.kind !== 'none') {
      warnings.push(method + ' 请求不能带 Body，浏览器会丢弃 Body；如需发送请改用 POST/PUT');
      body = { kind: 'none' };
    }

    return { method, url, headers, body, warnings };
  }

  /* ---------------- cURL generation ---------------- */

  function shellQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  function buildCurl(state) {
    const req = buildRequest(state);
    const parts = ['curl'];
    if (req.method !== 'GET') parts.push('-X', req.method);
    parts.push(shellQuote(req.url));
    req.headers.forEach(([k, v]) => {
      // curl: -H 'X-Empty;' sends an empty header, -H 'X-Empty: ' removes it
      parts.push('-H', shellQuote(v === '' ? k + ';' : k + ': ' + v));
    });
    if (req.body.kind === 'text') {
      parts.push('--data-raw', shellQuote(req.body.text));
    } else if (req.body.kind === 'urlencoded') {
      const text = req.body.fields
        .map((f) => encodeURIComponent(f.key) + '=' + encodeURIComponent(f.value))
        .join('&');
      parts.push('--data-raw', shellQuote(text));
    } else if (req.body.kind === 'formdata') {
      req.body.fields.forEach((f) => {
        if (f.key.includes('=')) {
          throw new Error('表单字段名「' + f.key + '」含 =，cURL 的 --form-string 无法表达这个字段名，请改名后再复制');
        }
        // --form-string: value is literal, so '@...' is not a file and
        // ';type=...' inside the value is not truncated by curl.
        parts.push('--form-string', shellQuote(f.key + '=' + f.value));
      });
    }
    return parts.join(' \\\n  ');
  }

  const api = {
    emptyState, normalizeState, hasLossyJsonNumber,
    tokenize, parseCurl, buildRequest, buildCurl, looksLikeJson
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.CurlPilotCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
