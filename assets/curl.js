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
    if (!state.params.length && state.url) {
      // Older saved states may carry the query only in the URL. Without
      // this the Params tab shows empty while the URL shows a query,
      // and the first param edit (or the trailing empty row the UI
      // adds) silently wipes that query on send.
      try {
        new URL(state.url).searchParams.forEach((value, key) => {
          state.params.push({ key, value, enabled: true });
        });
      } catch (e) { /* url as typed, nothing to recover */ }
    }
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


  /* True when JSON text repeats a key inside one object, e.g.
   * {"id":1,"id":2}. JSON.parse keeps only the last value, so
   * formatting such a body (or rendering a response as a tree)
   * silently drops the earlier field. Keys are compared after
   * decoding, so "a" and "\u0061" count as the same key.
   * Invalid JSON returns false; the caller's parse reports it. */
  function hasDuplicateJsonKeys(text) {
    const s = String(text || '');
    let i = 0;
    let dup = false;
    const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
    const parseString = () => {
      const start = i;
      i++; // opening quote
      while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; i++; }
      i++; // closing quote
      try { return JSON.parse(s.slice(start, i)); } catch (e) { return s.slice(start, i); }
    };
    const parseValue = () => {
      ws();
      const ch = s[i];
      if (ch === '{') {
        i++;
        const seen = new Set();
        ws();
        if (s[i] === '}') { i++; return; }
        while (i < s.length) {
          ws();
          if (s[i] !== '"') return;
          const key = parseString();
          if (seen.has(key)) dup = true;
          seen.add(key);
          ws();
          if (s[i] === ':') i++;
          parseValue();
          ws();
          if (s[i] === ',') { i++; continue; }
          if (s[i] === '}') i++;
          return;
        }
        return;
      }
      if (ch === '[') {
        i++;
        ws();
        if (s[i] === ']') { i++; return; }
        while (i < s.length) {
          parseValue();
          ws();
          if (s[i] === ',') { i++; continue; }
          if (s[i] === ']') i++;
          return;
        }
        return;
      }
      if (ch === '"') { parseString(); return; }
      while (i < s.length && !',}] \t\n\r'.includes(s[i])) i++;
    };
    try { parseValue(); } catch (e) { return false; }
    return dup;
  }

  /* Decode a response body honouring the charset in Content-Type.
   * resp.text() always decodes as UTF-8, which turns a GBK-encoded
   * intranet response into mojibake (and copying/downloading that
   * text corrupts it further). Unknown charset labels fall back to
   * UTF-8 instead of throwing. */
  function decodeResponseText(bytes, contentType) {
    const m = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType || '');
    if (m) {
      try {
        const decoder = new TextDecoder(m[1]);
        return { text: decoder.decode(bytes), charset: decoder.encoding };
      } catch (e) { /* unknown label: fall through to UTF-8 */ }
    }
    return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8' };
  }

  /* Content types whose body is not displayable text. Showing the
   * UTF-8-decoded bytes is garbage, and downloading that text instead
   * of the original bytes corrupts the file. */
  function isBinaryContentType(contentType) {
    const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (!ct) return false;
    if (/^text\//.test(ct) || /\+(json|xml)$/.test(ct) ||
        /^application\/(json|xml|javascript|x-www-form-urlencoded)$/.test(ct)) {
      return false;
    }
    return /^(image\/|audio\/|video\/|font\/)/.test(ct) ||
      /^application\/(octet-stream|pdf|zip|x-zip-compressed|gzip|x-gzip|wasm|msword|vnd\.|x-msdownload)/.test(ct);
  }


  /* Filename from a Content-Disposition header, e.g.
   * attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.xlsx
   * Returns '' when the header carries no usable filename. Path
   * separators are stripped so a server-supplied name cannot turn
   * into a path. */
  function parseContentDispositionFilename(headerValue) {
    const value = String(headerValue || '');
    let name = '';
    const star = /filename\*\s*=\s*([^;]+)/i.exec(value);
    if (star) {
      const raw = star[1].trim().replace(/^"|"$/g, '');
      const m = /^[^']*'[^']*'([\s\S]*)$/.exec(raw); // charset'lang'encoded
      try { name = decodeURIComponent(m ? m[1] : raw); } catch (e) { name = m ? m[1] : raw; }
    } else {
      const plain = /filename\s*=\s*("(?:\\.|[^"\\])*"|[^;]*)/i.exec(value);
      if (plain) {
        name = plain[1].trim();
        if (name.startsWith('"')) {
          try { name = JSON.parse(name); } catch (e) { name = name.replace(/^"|"$/g, ''); }
        }
      }
    }
    return name.replace(/[\\/\0-\x1f]/g, '').trim();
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

  /* Flags that take a value but do not change the request the browser
   * sends. They must be listed (or in CONSEQUENTIAL_FLAGS): an unknown
   * value flag leaves its value behind as a positional token, which
   * then becomes the URL and pushes the real URL out as "extra"
   * (curl --max-redirs 5 https://... used to import https://5). */
  const VALUE_FLAGS_IGNORED = new Set([
    '--connect-timeout', '--max-time', '-m', '--retry', '--retry-delay',
    '--retry-max-time', '--retry-after', '--cacert', '--cert', '-E', '--key',
    '--proxy', '-x', '--interface', '--limit-rate', '--output',
    '-o', '--dump-header', '-D', '--cookie-jar', '-c', '--write-out', '-w',
    '--config', '-K', '--upload-file', '-T', '--range', '-r', '--referer',
    '--ciphers', '--tls-max', '--max-redirs', '--noproxy', '--proxy-header',
    '--proxy-cacert', '--proxy-cert', '--proxy-key', '--proxy-ciphers',
    '--proxy-tls-max', '--trace', '--trace-ascii', '--stderr', '--libcurl',
    '--keepalive-time', '--keepalive-cnt', '--max-filesize', '--max-connects',
    '--local-port', '--dns-servers', '--dns-interface', '--dns-ipv4-addr',
    '--dns-ipv6-addr', '--etag-save', '--etag-compare', '--alt-svc', '--hsts',
    '--output-dir', '--request-target', '--happy-eyeballs-timeout-ms',
    '--parallel-max', '--rate', '--cert-type', '--key-type', '--pass',
    '--pinnedpubkey', '--crlfile', '--capath', '--doh-url',
    '--expect100-timeout', '--create-file-mode', '--continue-at', '-C',
    '--ftp-port', '-P', '--ftp-account', '--ftp-method', '--quote', '-Q',
    '--telnet-option', '-t', '--speed-limit', '-Y', '--speed-time', '-y',
    '--time-cond', '-z', '--engine', '--curves', '--sigalgs',
    '--tls13-ciphers', '--hostpubmd5', '--hostpubsha256', '--krb',
    '--service-name', '--delegation', '--mail-from', '--mail-rcpt',
    '--mail-auth', '--login-options', '--sasl-authzid', '--tlsauthtype',
    '--tlsuser', '--tlspassword', '--random-file', '--egd-file',
    '--variable', '--expand-header', '--expand-data', '--expand-url',
    '--expand-user'
  ]);
  const BOOL_FLAGS_IGNORED = new Set([
    '-s', '--silent', '-S', '--show-error', '-i',
    '--include', '-v', '--verbose', '--compressed', '-L', '--location',
    '-f', '--fail', '--fail-with-body', '-#',
    '--progress-bar', '--http1.1', '--http2', '--http3', '-g', '--globoff',
    '--no-buffer', '-N', '--raw', '--path-as-is', '-q', '--disable',
    '--remote-name', '-O', '--create-dirs', '--anyauth', '--basic',
    '-0', '--http1.0', '--http0.9', '--http2-prior-knowledge',
    '-a', '--append', '-B', '--use-ascii', '-h', '--help', '-j',
    '--junk-session-cookies', '-J', '--remote-header-name', '-l',
    '--list-only', '-M', '--manual', '-p', '--proxytunnel', '-R',
    '--remote-time', '-V', '--version', '-Z', '--parallel',
    '--parallel-immediate', '-1', '-2', '-3', '-4', '-6', '--ipv4',
    '--ipv6', '--tlsv1', '--tlsv1.0', '--tlsv1.1', '--tlsv1.2',
    '--tlsv1.3', '--sslv2', '--sslv3', '--ssl-reqd', '--no-keepalive',
    '--tcp-nodelay', '--tcp-fastopen', '--no-alpn', '--no-npn',
    '--cert-status', '--doh-cert-status', '--proxy-anyauth',
    '--proxy-basic', '--proxy-digest', '--proxy-ntlm', '--proxy-negotiate',
    '--netrc-optional', '--fail-early', '--retry-all-errors',
    '--retry-connrefused', '--form-escape', '--trace-time', '--trace-ids',
    '--remove-on-error', '--skip-existing', '--disable-epsv',
    '--disable-eprt', '--ftp-skip-pasv-ip', '--ftp-ssl-ccc',
    '--ssl-allow-beast', '--no-sessionid', '--sessionid', '--certinfo'
  ]);

  /* Short-option clusters: curl packs bool letters and one trailing
   * value letter into a single token (-sH 'X: y', -su user:pass,
   * -sG -d q=1, -sI, -skd'...', -m5, -xproxy). Without expanding
   * them the whole cluster is "unrecognized" and its value becomes
   * the URL. BOOL_SHORT includes G/I (handled in the switch);
   * VALUE_SHORT's value is the rest of the token or the next token. */
  const BOOL_SHORT = new Set('aBfgGhiIjJklLMnNOpqRsSvVZ012346#');
  const VALUE_SHORT = new Set('AbcCdDeEFHKmoPQrtTuUwxXyYz');

  /* Ignored flags that change where/what is sent. Silently dropping
   * them sends a different request than the pasted command (direct
   * instead of via proxy, GET with no body instead of a file upload,
   * none of the config file's parameters), so warn instead. */
  const CONSEQUENTIAL_FLAGS = {
    '-T': '-T 文件上传已忽略：浏览器里读不到该文件，方法也不会自动变成 PUT，请手动改方法并把文件内容粘贴到 Body',
    '--upload-file': '--upload-file 文件上传已忽略：浏览器里读不到该文件，方法也不会自动变成 PUT，请手动改方法并把文件内容粘贴到 Body',
    '-K': '--config 配置文件已忽略：里面的参数没有导入，请把配置内容展开成 cURL 参数再导入',
    '--config': '--config 配置文件已忽略：里面的参数没有导入，请把配置内容展开成 cURL 参数再导入',
    '-x': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--proxy': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--socks5': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--socks5-hostname': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--socks4': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--socks4a': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '--preproxy': '代理参数已忽略：浏览器插件无法走这个代理，请求会直连',
    '-U': '代理账号参数已忽略：浏览器插件无法走代理，请求会直连',
    '--proxy-user': '代理账号参数已忽略：浏览器插件无法走代理，请求会直连',
    '--unix-socket': '--unix-socket 已忽略：浏览器里无法走 Unix socket，请求会按 URL 的主机端口直连',
    '--abstract-unix-socket': '--abstract-unix-socket 已忽略：浏览器里无法走 Unix socket，请求会按 URL 的主机端口直连',
    '--aws-sigv4': '--aws-sigv4 签名已忽略：请求不会带 AWS 签名发送，服务端多半会拒绝',
    '--netrc-file': '--netrc-file 已忽略：文件里的账号密码没有导入，请在 Auth 页手动填写',
    '--resolve': '--resolve 已忽略：请求会按正常 DNS 解析，不会连到指定的 IP',
    '--connect-to': '--connect-to 已忽略：请求会按 URL 的主机端口直连，不会连到指定的地址',
    '-E': '客户端证书参数已忽略：浏览器里无法使用该证书文件，请求会不带客户端证书发送',
    '--cert': '客户端证书参数已忽略：浏览器里无法使用该证书文件，请求会不带客户端证书发送',
    '--key': '客户端证书参数已忽略：浏览器里无法使用该证书文件，请求会不带客户端证书发送',
    '--cacert': 'CA 证书参数已忽略：HTTPS 校验按浏览器自己的证书信任走'
  };
  /* Same idea for bool flags (no value to consume). */
  const CONSEQUENTIAL_BOOL_FLAGS = {
    '-k': '-k/--insecure 已忽略：浏览器无法跳过 HTTPS 证书校验，自签名证书需先在浏览器里打开该地址并信任',
    '--insecure': '-k/--insecure 已忽略：浏览器无法跳过 HTTPS 证书校验，自签名证书需先在浏览器里打开该地址并信任',
    '--netrc': '--netrc 已忽略：~/.netrc 里的账号密码没有导入，请在 Auth 页手动填写',
    '--location-trusted': '--location-trusted 已忽略：重定向到其他域名时浏览器不会把 Authorization 带过去'
  };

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

    // $TOKEN / ${TOKEN} / %TOKEN% from docs and scripts: the browser
    // expands nothing, so the literal text would be sent as the token.
    // Uppercase-only keeps OData $filter/$top and JSON $schema quiet.
    const envVars = new Set();
    tokens.slice(1).forEach((tok) => {
      (tok.match(/\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Z_][A-Z0-9_]*)/g) || [])
        .forEach((m) => envVars.add(m));
      (tok.match(/%[A-Z_][A-Z0-9_]*%/g) || []).forEach((m) => envVars.add(m));
    });
    if (envVars.size) {
      warnings.push('检测到未展开的环境变量 ' + [...envVars].join('、') +
        '，浏览器里不会自动替换，请手动改成真实值再发送');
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
        const key = raw.endsWith(';') ? raw.slice(0, -1).trim() : '';
        if (key) {
          state.headers.push({ key, value: '', enabled: true });
        } else if (raw.trim()) {
          warnings.push('无法解析的请求头: ' + raw);
        }
        return;
      }
      const key = raw.slice(0, idx).trim();
      const value = raw.slice(idx + 1).trim();
      // curl: -H 'Accept:' removes the header, -H 'Accept;' sends it empty
      if (key) state.headers.push({ key, value, enabled: value !== '' });
      else if (raw.trim()) warnings.push('无法解析的请求头: ' + raw);
    }

    let endOfOptions = false;
    for (let i = 1; i < tokens.length; i++) {
      let tok = tokens[i];
      let inlineValue = null;
      if (!endOfOptions) {
        if (tok === '--') { endOfOptions = true; continue; }
        // PowerShell line continuation is a standalone backtick token
        if (tok === '`') continue;
        // Shell plumbing after the command (curl ... | jq ., > out.json,
        // && echo) is not curl arguments; stop instead of warning on
        // every token. Quoted '|' etc. as a flag value never reach here:
        // takeValue consumes them directly.
        if (['|', '||', '>', '>>', '&&', '&', ';', '2>&1'].includes(tok) ||
            /^\d+>>?$/.test(tok)) break;
        const eq = tok.indexOf('=');
        if (tok.startsWith('--') && eq > 2) {
          inlineValue = tok.slice(eq + 1);
          tok = tok.slice(0, eq);
        } else if (/^-[A-Za-z0-9#]/.test(tok)) {
          // Expand a short-option cluster into single flags, splicing
          // an attached value (-XPUT, -H'Accept: x', -d'{"a":1}',
          // -m5, -xproxy) in as the next token for takeValue.
          const letters = tok.slice(1);
          const expanded = [];
          let known = true;
          for (let j = 0; j < letters.length; j++) {
            const ch = letters[j];
            if (BOOL_SHORT.has(ch)) { expanded.push('-' + ch); continue; }
            if (VALUE_SHORT.has(ch)) {
              expanded.push('-' + ch);
              const rest = letters.slice(j + 1).replace(/^=/, '');
              if (rest) expanded.push(rest);
              break;
            }
            known = false;
            break;
          }
          if (known && (expanded.length > 1 || expanded[0] !== tok)) {
            tokens.splice(i, 1, ...expanded);
            tok = tokens[i];
          }
        }
      }
      const takeValue = () => {
        if (inlineValue !== null) return inlineValue;
        if (i + 1 < tokens.length) return tokens[++i];
        warnings.push('参数 ' + tok + ' 缺少值');
        return '';
      };

      if (endOfOptions) {
        if (!url) url = tok;
        else warnings.push('忽略多余的参数: ' + tok);
        continue;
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
            warnings.push('表单字段 ' + key + ' 是文件上传 (' + value + ')，浏览器里选不了文件，已默认不勾选该字段，避免把 @文件名 当文本发出去；需要时手动勾选或改成文本值');
            formFields.push({ key, value, enabled: false });
            break;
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
          if (c === -1) {
            // curl -u admin prompts for the password interactively;
            // without this the empty password goes out silently.
            warnings.push('-u 只给了用户名，curl 原本会交互输入密码，插件里已按空密码填入，请在 Auth 页补上密码');
          }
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
          if (tok in CONSEQUENTIAL_BOOL_FLAGS) {
            warnings.push(CONSEQUENTIAL_BOOL_FLAGS[tok]);
            break;
          }
          if (BOOL_FLAGS_IGNORED.has(tok)) break;
          if (tok in CONSEQUENTIAL_FLAGS) {
            takeValue();
            warnings.push(CONSEQUENTIAL_FLAGS[tok]);
            break;
          }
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
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(url);
    if (scheme && !/^https?$/i.test(scheme[1])) {
      warnings.push('URL 是 ' + scheme[1].toLowerCase() +
        ':// 协议，浏览器插件只能发送 http/https 请求，发送会失败');
    }
    state.url = url;

    // http://user:pass@host/ — curl turns this into Basic auth, but
    // fetch() refuses URLs with credentials outright, so move it to
    // the Auth tab and strip it from the URL.
    try {
      const u = new URL(state.url);
      if (u.username || u.password) {
        const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
        if (state.auth.type === 'none' &&
            !state.headers.some((h) => h.key.toLowerCase() === 'authorization')) {
          state.auth.type = 'basic';
          state.auth.username = dec(u.username);
          state.auth.password = dec(u.password);
        } else {
          warnings.push('URL 里带了账号密码，但已有 -u/Authorization，已忽略 URL 里的账号密码');
        }
        u.username = '';
        u.password = '';
        state.url = u.toString();
      }
    } catch (e) { /* keep url as typed */ }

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

    if (formFields.length && dataParts.length && !forceGet) {
      // One Body slot in the UI: without -G (which moves -d into the
      // query) one of the two has to go — say which instead of
      // dropping the -d content silently.
      warnings.push('同时有 -d 数据和 -F 表单字段，Body 只能保留一种，已保留表单字段，-d 内容已丢弃');
    }
    if (formFields.length && !(forceGet && dataParts.length)) {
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
        // -G only moves -d data into the query; -F fields still form
        // a multipart body (and still imply POST, see method below).
        if (formFields.length) {
          state.bodyType = 'formdata';
          state.formFields = formFields;
        }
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
        if (jsonFlag) {
          // curl --json adds both headers, each only when the user
          // did not set that one themselves: a custom Content-Type
          // still gets Accept, a custom Accept must not be duplicated.
          if (!contentType) {
            state.headers.push({ key: 'Content-Type', value: 'application/json', enabled: true });
          }
          if (!state.headers.some((h) => h.enabled && h.key.toLowerCase() === 'accept')) {
            state.headers.push({ key: 'Accept', value: 'application/json', enabled: true });
          }
        }
      } else if (/^[\w.\-[\]]+=[^&]*(&[\w.\-[\]]+=[^&]*)*$/.test(joined)) {
        state.bodyType = 'urlencoded';
        new URLSearchParams(joined).forEach((value, key) => {
          state.urlencodedFields.push({ key, value, enabled: true });
        });
      } else {
        state.bodyType = 'raw';
        state.bodyText = joined;
        // curl -d '' still sends an (empty) body with this default
        // Content-Type; keep it instead of guessing text/plain.
        state.rawContentType = contentType
          ? contentType.split(';')[0].trim()
          : 'application/x-www-form-urlencoded';
      }
    }

    // -F implies POST even with -G; -G alone (or with only -d) is GET.
    state.method = method ||
      (formFields.length ? 'POST' : (forceGet ? 'GET' : (dataParts.length ? 'POST' : 'GET')));
    return { state, warnings };
  }

  /* ---------------- request building ---------------- */

  /* Bare query segments (no '=') that the Params table does not
   * represent, e.g. the 'hello+world' from
   * curl -G 'https://x/s?a=1' --data-urlencode 'hello world'.
   * Rebuilding the query from param rows alone silently dropped
   * them on send/copy; callers re-append them verbatim. A segment
   * whose decoded text is a param key (?flag with a flag row) is
   * represented by the table and not returned. */
  function namelessQuerySegments(search, params) {
    const raw = String(search || '').replace(/^\?/, '');
    if (!raw) return [];
    const represented = new Set(
      (params || []).filter((p) => p.key !== '').map((p) => p.key));
    return raw.split('&').filter((seg) => {
      if (!seg || seg.includes('=')) return false;
      let decoded = seg;
      try { decoded = decodeURIComponent(seg.replace(/\+/g, ' ')); } catch (e) { /* keep raw */ }
      return !represented.has(decoded);
    });
  }

  function buildRequest(state) {
    const warnings = [];
    const method = (state.method || 'GET').toUpperCase();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
      throw new Error('请求方法不合法: ' + method + '（方法名里不能有空格）');
    }
    let url = String(state.url || '').trim();
    if (!url) throw new Error('请先填写 URL');
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
      const isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url);
      url = (isLocal ? 'http://' : 'https://') + url;
    }

    const enabledParams = (state.params || []).filter((p) => p.enabled && p.key !== '');
    const auth = state.auth || { type: 'none' };
    const apiKeyName = String(auth.apiKeyName || '').trim();
    const apiKeyValue = String(auth.apiKeyValue || '').trim();
    let urlUserinfo = null;
    try {
      const u = new URL(url);
      if (!/^https?:$/i.test(u.protocol)) {
        warnings.push('URL 是 ' + u.protocol +
          '// 协议，浏览器插件只能发送 http/https 请求，发送会失败');
      }
      if (u.username || u.password) {
        // fetch() refuses credential URLs; handled as Basic below.
        const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
        urlUserinfo = { username: dec(u.username), password: dec(u.password) };
        u.username = '';
        u.password = '';
      }
      // Only rebuild the query when a param row actually has a key:
      // the UI always leaves a trailing empty row, and clearing the
      // search for that row alone wiped a query that only existed in
      // the URL (restored older states).
      const bareSegments = namelessQuerySegments(u.search, state.params);
      let rebuiltQuery = false;
      if ((state.params || []).some((p) => p.key !== '')) {
        rebuiltQuery = true;
        u.search = '';
        enabledParams.forEach((p) => u.searchParams.append(p.key, p.value));
      }
      if (auth.type === 'apikey' && auth.apiKeyIn === 'query' && apiKeyName && apiKeyValue !== '') {
        const existing = u.searchParams.getAll(apiKeyName);
        if (existing.some((v) => v !== apiKeyValue)) {
          warnings.push('Params/URL 里已有的同名参数 ' + apiKeyName +
            ' 已被 Auth 页的 API Key 覆盖（发送的是 Auth 页的值）');
        }
        u.searchParams.set(apiKeyName, apiKeyValue);
      }
      if (rebuiltQuery && bareSegments.length) {
        const qs = u.searchParams.toString();
        u.search = qs ? qs + '&' + bareSegments.join('&') : bareSegments.join('&');
      }
      url = u.toString();
    } catch (e) {
      throw new Error('URL 格式不正确: ' + url);
    }

    let headers = (state.headers || [])
      .filter((h) => h.enabled && h.key.trim() !== '')
      .map((h) => [h.key.trim(), h.value]);

    const setHeader = (key, value, source) => {
      // A manual header silently replaced by the Auth tab reads as
      // "my header was ignored"; say so when the values differ.
      if (source && headers.some(([k, v]) =>
          k.toLowerCase() === key.toLowerCase() && v !== value)) {
        warnings.push('Headers 里手动填写的 ' + key + ' 已被' + source +
          '覆盖（发送的是' + source + '的值）');
      }
      headers = headers.filter(([k]) => k.toLowerCase() !== key.toLowerCase());
      headers.push([key, value]);
    };
    const hasHeader = (key) => headers.some(([k]) => k.toLowerCase() === key.toLowerCase());

    if (auth.type === 'bearer' && String(auth.token || '').trim() !== '') {
      setHeader('Authorization', 'Bearer ' + auth.token.trim(), 'Auth 页');
    } else if (auth.type === 'basic' && (auth.username || auth.password)) {
      const raw = (auth.username || '') + ':' + (auth.password || '');
      setHeader('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(raw))), 'Auth 页');
    } else if (auth.type === 'apikey' && auth.apiKeyIn !== 'query' && apiKeyName && apiKeyValue !== '') {
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(apiKeyName)) {
        throw new Error('API Key 名称不合法: ' + auth.apiKeyName + '（名称里不能有空格或冒号）');
      }
      setHeader(apiKeyName, apiKeyValue, 'Auth 页');
    }

    if (urlUserinfo) {
      if (hasHeader('Authorization')) {
        warnings.push('URL 里带了账号密码，但已有 Authorization/Auth 设置，已忽略 URL 里的账号密码');
      } else {
        const raw = urlUserinfo.username + ':' + urlUserinfo.password;
        setHeader('Authorization', 'Basic ' + btoa(unescape(encodeURIComponent(raw))));
      }
    }

    // Rows with a value but no name are dropped from the request;
    // say so instead of letting them vanish (a forgotten key name
    // otherwise looks exactly like the server ignoring the field).
    const type = state.bodyType || 'none';
    [['Params', state.params], ['Headers', state.headers],
     ...(type === 'urlencoded' ? [['表单', state.urlencodedFields]] : []),
     ...(type === 'formdata' ? [['表单', state.formFields]] : [])
    ].forEach(([label, list]) => {
      (list || []).forEach((row) => {
        if (row.enabled && row.key === '' && row.value !== '') {
          warnings.push(label + ' 里有一行只填了值「' + row.value + '」没填名字，发送时会被丢弃');
        }
      });
    });

    let body = { kind: 'none' };
    if (type === 'json' || type === 'raw') {
      // An explicitly chosen JSON/Raw body sends even when empty
      // (curl -d '' sends Content-Length: 0 with a Content-Type;
      // some APIs reject a POST with no body at all differently).
      const text = state.bodyText || '';
      body = { kind: 'text', text };
      if (!hasHeader('Content-Type')) {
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
      // The browser must generate the multipart boundary itself. ANY
      // manual Content-Type (not just multipart/*) overrides the
      // FormData header in fetch(), so the body goes out without a
      // boundary and the server cannot parse the form at all.
      if (hasHeader('Content-Type')) {
        headers = headers.filter(([k]) => k.toLowerCase() !== 'content-type');
        warnings.push('已移除手动填写的 Content-Type：form-data 需由浏览器自动生成 boundary，手动填写会让服务端解析不了表单');
      }
    }

    // Duplicate header names: fetch() comma-joins them, which is
    // wrong for Cookie (needs '; ') and ambiguous for the DNR rules
    // used for forbidden headers. Merge Cookie properly, warn on
    // the rest instead of letting them combine silently.
    {
      const firstIndex = new Map();
      const merged = [];
      const dupWarned = new Set();
      let cookieMerged = false;
      headers.forEach(([k, v]) => {
        const lk = k.toLowerCase();
        if (lk === 'cookie' && firstIndex.has(lk)) {
          const idx = firstIndex.get(lk);
          if (v !== '') merged[idx][1] = merged[idx][1] ? merged[idx][1] + '; ' + v : v;
          cookieMerged = true;
          return;
        }
        if (firstIndex.has(lk) && !dupWarned.has(lk)) {
          dupWarned.add(lk);
          warnings.push('请求头 ' + k + ' 重复填写，浏览器发送时会合并成一行（逗号分隔）');
        }
        if (!firstIndex.has(lk)) firstIndex.set(lk, merged.length);
        merged.push([k, v]);
      });
      if (cookieMerged) warnings.push('多个 Cookie 请求头已合并为一个（分号分隔）发送');
      headers = merged;
    }

    // Validate every header that will be sent, including Auth-tab
    // generated ones: a Chinese header value or a newline inside a
    // pasted token makes Headers.append throw in the UI, where it
    // used to surface as "clicking send does nothing".
    headers.forEach(([k, v]) => {
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) {
        throw new Error('请求头名称不合法: ' + k + '（名称里不能有空格或冒号）');
      }
      const value = String(v);
      if (/[\r\n\0]/.test(value)) {
        throw new Error('请求头 ' + k + ' 的值里不能有换行');
      }
      const bad = [...value].find((ch) => ch.codePointAt(0) > 255);
      if (bad) {
        throw new Error('请求头 ' + k + ' 的值含有浏览器无法发送的字符「' + bad +
          '」（请求头只能是 Latin-1 字符，中文等请先 URL 编码或 Base64）');
      }
    });

    if ((method === 'GET' || method === 'HEAD') && body.kind !== 'none') {
      const emptyText = body.kind === 'text' && body.text === '';
      if (!emptyText) {
        warnings.push(method + ' 请求不能带 Body，浏览器会丢弃 Body；如需发送请改用 POST/PUT');
      }
      body = { kind: 'none' };
      if (emptyText) {
        headers = headers.filter(([k]) => k.toLowerCase() !== 'content-type' ||
          (state.headers || []).some((h) => h.enabled && h.key.trim().toLowerCase() === 'content-type'));
      }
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
    if (req.method !== 'GET') {
      // A custom method may contain shell-active characters the
      // method validator allows (', $, `); unquoted they break the
      // exported command or expand in the terminal.
      parts.push('-X', /^[A-Za-z][A-Za-z0-9_-]*$/.test(req.method)
        ? req.method : shellQuote(req.method));
    }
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
    emptyState, normalizeState, hasLossyJsonNumber, hasDuplicateJsonKeys,
    decodeResponseText, isBinaryContentType, parseContentDispositionFilename,
    tokenize, parseCurl, buildRequest, buildCurl, looksLikeJson,
    namelessQuerySegments
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.CurlPilotCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
