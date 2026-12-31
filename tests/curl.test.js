'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Core = require('../assets/curl.js');

test('bash: Chrome Copy as cURL with JSON body', () => {
  const { state } = Core.parseCurl(
    "curl 'https://api.example.com/users?page=2&size=20' \\\n" +
    "  -H 'accept: application/json' \\\n" +
    "  -H 'authorization: Bearer abc123' \\\n" +
    "  -H 'content-type: application/json' \\\n" +
    "  --data-raw '{\"name\":\"张三\",\"age\":30}'"
  );
  assert.strictEqual(state.method, 'POST');
  assert.deepStrictEqual(state.params, [
    { key: 'page', value: '2', enabled: true },
    { key: 'size', value: '20', enabled: true }
  ]);
  assert.strictEqual(state.auth.type, 'bearer');
  assert.strictEqual(state.auth.token, 'abc123');
  assert.strictEqual(state.bodyType, 'json');
  assert.strictEqual(JSON.parse(state.bodyText).name, '张三');
  assert.ok(!state.headers.some((h) => h.key.toLowerCase() === 'authorization'));
});

test('cmd: Copy as cURL (cmd) format', () => {
  const { state } = Core.parseCurl(
    'curl ^"https://api.example.com/search?q=a^&b=1^" ^\n' +
    '  -H ^"accept: application/json^" ^\n' +
    '  --data-raw ^"{\\"keyword\\":\\"test\\"}^"'
  );
  assert.strictEqual(state.method, 'POST');
  assert.strictEqual(state.params[0].value, 'a');
  assert.strictEqual(state.params[1].key, 'b');
  assert.strictEqual(state.bodyType, 'json');
  assert.strictEqual(JSON.parse(state.bodyText).keyword, 'test');
});

test('manual GET with params round-trips through buildRequest/buildCurl', () => {
  const s = Core.emptyState();
  s.method = 'GET';
  s.url = 'http://localhost:8080/api/list?old=1';
  s.params = [
    { key: 'page', value: '1', enabled: true },
    { key: 'debug', value: 'true', enabled: false }
  ];
  const req = Core.buildRequest(s);
  assert.strictEqual(req.url, 'http://localhost:8080/api/list?page=1');
  const curl = Core.buildCurl(s);
  const { state } = Core.parseCurl(curl);
  assert.strictEqual(state.method, 'GET');
  assert.deepStrictEqual(state.params, [{ key: 'page', value: '1', enabled: true }]);
});

test('form-urlencoded data and -u basic auth', () => {
  const { state } = Core.parseCurl(
    "curl -u admin:secret -d 'a=1&b=hello+world' https://example.com/login"
  );
  assert.strictEqual(state.method, 'POST');
  assert.strictEqual(state.auth.type, 'basic');
  assert.strictEqual(state.auth.username, 'admin');
  assert.strictEqual(state.bodyType, 'urlencoded');
  assert.deepStrictEqual(state.urlencodedFields[1], { key: 'b', value: 'hello world', enabled: true });
  const req = Core.buildRequest(state);
  const auth = req.headers.find(([k]) => k === 'Authorization');
  assert.strictEqual(auth[1], 'Basic ' + Buffer.from('admin:secret').toString('base64'));
});

test('-F form-data and cookie header', () => {
  const { state, warnings } = Core.parseCurl(
    "curl -b 'session=xyz' -F 'title=hi' -F 'file=@a.png' https://example.com/upload"
  );
  assert.strictEqual(state.bodyType, 'formdata');
  assert.strictEqual(state.formFields[0].value, 'hi');
  assert.ok(state.headers.some((h) => h.key === 'Cookie' && h.value === 'session=xyz'));
  assert.ok(warnings.some((w) => w.includes('文件上传')));
});

test('-G moves data into query string', () => {
  const { state } = Core.parseCurl("curl -G -d 'q=vue' -d 'page=3' https://example.com/search");
  assert.strictEqual(state.method, 'GET');
  assert.strictEqual(state.bodyType, 'none');
  assert.deepStrictEqual(state.params.map((p) => p.key), ['q', 'page']);
});

test('explicit method, custom header, raw body', () => {
  const { state } = Core.parseCurl(
    "curl -X PUT https://example.com/items/1 -H 'X-Trace: abc' -H 'Content-Type: text/plain' --data-raw 'hello'"
  );
  assert.strictEqual(state.method, 'PUT');
  assert.strictEqual(state.bodyType, 'raw');
  assert.strictEqual(state.bodyText, 'hello');
  assert.ok(state.headers.some((h) => h.key === 'X-Trace'));
});

test('buildCurl output parses back to the same request', () => {
  const s = Core.emptyState();
  s.method = 'POST';
  s.url = 'https://api.example.com/order';
  s.headers = [{ key: 'X-Env', value: 'fat', enabled: true }];
  s.bodyType = 'json';
  s.bodyText = '{"id":1,"note":"it\'s ok"}';
  s.auth.type = 'bearer';
  s.auth.token = 'tok-1';
  const { state } = Core.parseCurl(Core.buildCurl(s));
  assert.strictEqual(state.method, 'POST');
  assert.strictEqual(state.auth.token, 'tok-1');
  assert.strictEqual(JSON.parse(state.bodyText).note, "it's ok");
  assert.ok(state.headers.some((h) => h.key === 'X-Env' && h.value === 'fat'));
});

test('GET with body warns and drops body', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com/';
  s.bodyType = 'json';
  s.bodyText = '{"a":1}';
  const req = Core.buildRequest(s);
  assert.strictEqual(req.body.kind, 'none');
  assert.ok(req.warnings.length > 0);
});

test('rejects non-curl input', () => {
  assert.throws(() => Core.parseCurl('wget https://example.com'), /curl/);
  assert.throws(() => Core.parseCurl('curl -H "a: b"'), /URL/);
});

test('attached short option values (-XPUT, -H..., -d...)', () => {
  const { state, warnings } = Core.parseCurl(
    "curl -XPUT http://localhost:8080/api -H'Content-Type: application/json' -d'{\"a\":1}'"
  );
  assert.strictEqual(state.method, 'PUT');
  assert.strictEqual(state.bodyType, 'json');
  assert.strictEqual(state.bodyText, '{"a":1}');
  assert.ok(state.headers.some((h) => h.key === 'Content-Type'));
  assert.deepStrictEqual(warnings, []);
});

test('--data-urlencode content may contain & and =', () => {
  const { state } = Core.parseCurl(
    "curl http://x.test/s --data-urlencode 'q=a&b=c' --data-urlencode 'name=张 三'"
  );
  assert.deepStrictEqual(state.urlencodedFields, [
    { key: 'q', value: 'a&b=c', enabled: true },
    { key: 'name', value: '张 三', enabled: true }
  ]);
  const get = Core.parseCurl("curl -G http://x.test/s --data-urlencode 'q=a&b'");
  assert.deepStrictEqual(get.state.params, [{ key: 'q', value: 'a&b', enabled: true }]);
  assert.ok(get.state.url.includes('q=a%26b'));
});

test('-d @file warns instead of silently sending the literal text', () => {
  const { warnings } = Core.parseCurl('curl http://x.test -d @data.json');
  assert.ok(warnings.some((w) => w.includes('文件引用')));
  const raw = Core.parseCurl("curl http://x.test --data-raw '@notfile'");
  assert.deepStrictEqual(raw.warnings, []);
});

test("-H 'Accept:' removes the header, -H 'X-Empty;' sends it empty", () => {
  const { state } = Core.parseCurl("curl http://x.test -H 'Accept:' -H 'X-Empty;'");
  const req = Core.buildRequest(state);
  assert.ok(!req.headers.some(([k]) => k === 'Accept'));
  assert.ok(req.headers.some(([k, v]) => k === 'X-Empty' && v === ''));
});

test('--oauth2-bearer fills the Bearer auth tab', () => {
  const { state, warnings } = Core.parseCurl('curl https://example.com --oauth2-bearer tok-9');
  assert.strictEqual(state.auth.type, 'bearer');
  assert.strictEqual(state.auth.token, 'tok-9');
  assert.deepStrictEqual(warnings, []);
  const eq = Core.parseCurl('curl https://example.com --oauth2-bearer=tok-10');
  assert.strictEqual(eq.state.auth.token, 'tok-10');
});

test('--digest warns instead of silently sending Basic', () => {
  const { state, warnings } = Core.parseCurl('curl --digest -u admin:secret https://example.com');
  assert.strictEqual(state.auth.type, 'basic');
  assert.ok(warnings.some((w) => w.includes('--digest')));
});

test('empty API key value / whitespace bearer token send no auth header', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.auth = { type: 'apikey', apiKeyName: 'X-API-Key', apiKeyValue: '', apiKeyIn: 'header' };
  assert.ok(!Core.buildRequest(s).headers.some(([k]) => k === 'X-API-Key'));
  s.auth.apiKeyIn = 'query';
  assert.ok(!Core.buildRequest(s).url.includes('X-API-Key'));
  s.auth = { type: 'bearer', token: '   ' };
  assert.ok(!Core.buildRequest(s).headers.some(([k]) => k === 'Authorization'));
  s.auth = { type: 'apikey', apiKeyName: '', apiKeyValue: 'secret', apiKeyIn: 'header' };
  assert.deepStrictEqual(Core.buildRequest(s).headers, []);
});

test('invalid header name is a clear error, not a silent no-op', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.headers = [{ key: 'Bad Header', value: 'x', enabled: true }];
  assert.throws(() => Core.buildRequest(s), /请求头名称不合法/);
  s.headers = [{ key: 'X-Ok', value: 'a\r\nInjected: 1', enabled: true }];
  assert.throws(() => Core.buildRequest(s), /换行/);
});

test("bash $'...' unicode escapes decode to characters (Firefox copy as cURL)", () => {
  const cmd = "curl 'http://example.com/api' -X POST -H 'Content-Type: application/json' " +
    "--data-raw $'{\"accountName\":\"\\u5927\\u9ea6\\u7535\\u5b50\",\"emoji\":\"\\U0001F600\"}'";
  const { state } = Core.parseCurl(cmd);
  assert.strictEqual(JSON.parse(state.bodyText).accountName, '大麦电子');
  assert.strictEqual(JSON.parse(state.bodyText).emoji, '\u{1F600}');
  // plain single-quoted JSON keeps its \u escape for JSON.parse to handle
  const plain = Core.parseCurl("curl 'http://example.com' --data-raw '{\"n\":\"\\u5927\"}'");
  assert.strictEqual(JSON.parse(plain.state.bodyText).n, '大');
});

/* ---- v1.1.6: copy-as-cURL roundtrip / persistence / response audit ---- */

test('roundtrip: empty header value survives export -> import', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.headers = [{ key: 'X-Empty', value: '', enabled: true }];
  const curl = Core.buildCurl(s);
  assert.ok(curl.includes("'X-Empty;'"));
  const { state } = Core.parseCurl(curl);
  assert.deepStrictEqual(state.headers, [{ key: 'X-Empty', value: '', enabled: true }]);
  assert.ok(Core.buildRequest(state).headers.some(([k, v]) => k === 'X-Empty' && v === ''));
});

test('roundtrip: urlencoded Chinese/special field names stay fields', () => {
  const s = Core.emptyState();
  s.method = 'POST';
  s.url = 'https://example.com/submit';
  s.bodyType = 'urlencoded';
  s.urlencodedFields = [
    { key: '姓名', value: '张 三', enabled: true },
    { key: 'a b', value: 'x&y=z', enabled: true },
    { key: 'plus', value: 'a+b', enabled: true }
  ];
  const req = Core.buildRequest(s);
  assert.ok(req.headers.some(([k, v]) => k === 'Content-Type' && v === 'application/x-www-form-urlencoded'));
  const { state } = Core.parseCurl(Core.buildCurl(s));
  assert.strictEqual(state.bodyType, 'urlencoded');
  assert.deepStrictEqual(state.urlencodedFields, s.urlencodedFields);
});

test('roundtrip: form-data values with @ and ;type= are literal', () => {
  const s = Core.emptyState();
  s.method = 'POST';
  s.url = 'https://example.com/upload';
  s.bodyType = 'formdata';
  s.formFields = [
    { key: 'note', value: '@home', enabled: true },
    { key: 'desc', value: 'a;type=text/plain', enabled: true },
    { key: 'f', value: 'x;filename=y.txt', enabled: true }
  ];
  const curl = Core.buildCurl(s);
  assert.ok(curl.includes('--form-string'));
  const { state, warnings } = Core.parseCurl(curl);
  assert.deepStrictEqual(state.formFields, s.formFields);
  assert.deepStrictEqual(warnings, []);
  // plain -F keeps curl semantics: @ is a file, ;type= is metadata
  const plain = Core.parseCurl("curl https://example.com -F 'desc=a;type=text/plain'");
  assert.strictEqual(plain.state.formFields[0].value, 'a');
});

test('export: form field name containing = is a clear error, not mangled', () => {
  const s = Core.emptyState();
  s.method = 'POST';
  s.url = 'https://example.com';
  s.bodyType = 'formdata';
  s.formFields = [{ key: 'a=b', value: 'v', enabled: true }];
  assert.throws(() => Core.buildCurl(s), /含 =/);
});

test('import: explicit non-JSON Content-Type beats body shape guessing', () => {
  const raw = Core.parseCurl(
    "curl https://example.com -H 'Content-Type: text/plain' --data-raw 'a=1&b=2'").state;
  assert.strictEqual(raw.bodyType, 'raw');
  assert.strictEqual(raw.bodyText, 'a=1&b=2');
  assert.strictEqual(raw.rawContentType, 'text/plain');
  const csv = Core.parseCurl(
    "curl https://example.com -H 'Content-Type: text/csv' --data-raw 'a=1'").state;
  assert.strictEqual(csv.bodyType, 'raw');
  assert.strictEqual(csv.rawContentType, 'text/csv');
  const jsonLike = Core.parseCurl(
    "curl https://example.com -H 'Content-Type: text/plain' --data-raw '{\"a\":1}'").state;
  assert.strictEqual(jsonLike.bodyType, 'raw');
  // no Content-Type: shape guessing still applies
  assert.strictEqual(Core.parseCurl("curl https://example.com -d 'a=1'").state.bodyType, 'urlencoded');
  assert.strictEqual(Core.parseCurl("curl https://example.com --data-raw '{\"a\":1}'").state.bodyType, 'json');
});

test('roundtrip: raw body a=1&b=2 as text/plain stays raw', () => {
  const s = Core.emptyState();
  s.method = 'POST';
  s.url = 'https://example.com';
  s.bodyType = 'raw';
  s.rawContentType = 'text/plain';
  s.bodyText = 'a=1&b=2';
  const { state } = Core.parseCurl(Core.buildCurl(s));
  assert.strictEqual(state.bodyType, 'raw');
  assert.strictEqual(state.bodyText, 'a=1&b=2');
});

test('import: nameless query param warns instead of vanishing silently', () => {
  const { warnings } = Core.parseCurl("curl 'https://example.com/?=v&a=1'");
  assert.ok(warnings.some((w) => w.includes('无名字的参数')));
});

test('normalizeState: corrupted stored state coerces to a usable shape', () => {
  const s = Core.normalizeState({
    method: 'purge', url: 123, params: 'oops',
    headers: [{ key: 'X-A', value: 1 }, null, { key: 'X-Off', value: '2', enabled: false }],
    bodyType: 'bogus', bodyText: null, rawContentType: '',
    auth: 'nope'
  });
  assert.strictEqual(s.method, 'PURGE');
  assert.strictEqual(s.url, '123');
  assert.deepStrictEqual(s.params, []);
  assert.deepStrictEqual(s.headers, [
    { key: 'X-A', value: '1', enabled: true },
    { key: 'X-Off', value: '2', enabled: false }
  ]);
  assert.strictEqual(s.bodyType, 'none');
  assert.strictEqual(s.rawContentType, 'text/plain');
  assert.strictEqual(s.auth.type, 'none');
  assert.deepStrictEqual(Core.normalizeState(null), Core.emptyState());
  const kept = Core.normalizeState({
    method: 'POST', bodyType: 'formdata',
    formFields: [{ key: 'f', value: 'v', enabled: false }],
    auth: { type: 'apikey', apiKeyName: 'X-K', apiKeyValue: 'v', apiKeyIn: 'query' }
  });
  assert.strictEqual(kept.bodyType, 'formdata');
  assert.deepStrictEqual(kept.formFields, [{ key: 'f', value: 'v', enabled: false }]);
  assert.strictEqual(kept.auth.apiKeyIn, 'query');
});

test('hasLossyJsonNumber: snowflake/overflow flagged, strings and normal numbers not', () => {
  assert.strictEqual(Core.hasLossyJsonNumber('{"id":9007199254740993}'), true);
  assert.strictEqual(Core.hasLossyJsonNumber('{"id":1234567890123456789}'), true);
  assert.strictEqual(Core.hasLossyJsonNumber('{"big":1e400}'), true);
  assert.strictEqual(Core.hasLossyJsonNumber('{"small":1e-400}'), true);
  assert.strictEqual(Core.hasLossyJsonNumber('{"id":"9007199254740993"}'), false);
  assert.strictEqual(Core.hasLossyJsonNumber('{"a":1,"b":1.5,"c":1e10,"d":-0,"e":9007199254740991}'), false);
  assert.strictEqual(Core.hasLossyJsonNumber('{"s":"a\\"9007199254740993","n":2}'), false);
  assert.strictEqual(Core.hasLossyJsonNumber('not json 123'), false);
});

/* ---- v1.1.7: URL/auth conflicts, import combos, response decoding ---- */

test('import: URL userinfo becomes Basic auth instead of a fetch() refusal', () => {
  const { state, warnings } = Core.parseCurl("curl 'http://admin:p%40ss@127.0.0.1:8080/api?x=1'");
  assert.strictEqual(state.url, 'http://127.0.0.1:8080/api?x=1');
  assert.strictEqual(state.auth.type, 'basic');
  assert.strictEqual(state.auth.username, 'admin');
  assert.strictEqual(state.auth.password, 'p@ss');
  assert.deepStrictEqual(warnings, []);
  const req = Core.buildRequest(state);
  assert.ok(!req.url.includes('@'));
  assert.ok(req.headers.some(([k, v]) =>
    k === 'Authorization' && v === 'Basic ' + Buffer.from('admin:p@ss').toString('base64')));
  // manually typed userinfo is converted at build time too
  const s = Core.emptyState();
  s.url = 'http://admin:secret@example.com/api';
  const req2 = Core.buildRequest(s);
  assert.strictEqual(req2.url, 'http://example.com/api');
  assert.ok(req2.headers.some(([k]) => k === 'Authorization'));
  // existing auth wins, userinfo ignored with a warning
  s.auth.type = 'bearer'; s.auth.token = 'tok';
  const req3 = Core.buildRequest(s);
  assert.ok(req3.headers.some(([k, v]) => k === 'Authorization' && v === 'Bearer tok'));
  assert.ok(req3.warnings.some((w) => w.includes('URL 里带了账号密码')));
});

test('build: Chinese header value / newline in token is a clear error, not a dead send button', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.headers = [{ key: 'X-Name', value: '张三', enabled: true }];
  assert.throws(() => Core.buildRequest(s), /无法发送的字符/);
  const s2 = Core.emptyState();
  s2.url = 'https://example.com';
  s2.auth.type = 'bearer'; s2.auth.token = 'abc\ndef';
  assert.throws(() => Core.buildRequest(s2), /换行/);
  const s3 = Core.emptyState();
  s3.url = 'https://example.com';
  s3.auth.type = 'apikey'; s3.auth.apiKeyName = 'X-Key'; s3.auth.apiKeyValue = '值';
  assert.throws(() => Core.buildRequest(s3), /无法发送的字符/);
  const s4 = Core.emptyState();
  s4.url = 'https://example.com'; s4.method = 'GE T';
  assert.throws(() => Core.buildRequest(s4), /请求方法不合法/);
});

test('build: Auth tab overriding a manual header warns instead of silently winning', () => {
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.headers = [{ key: 'Authorization', value: 'Token manual', enabled: true }];
  s.auth.type = 'bearer'; s.auth.token = 'tab';
  const req = Core.buildRequest(s);
  assert.deepStrictEqual(req.headers, [['Authorization', 'Bearer tab']]);
  assert.ok(req.warnings.some((w) => w.includes('手动填写的 Authorization')));
  // same value: no warning noise
  s.headers = [{ key: 'Authorization', value: 'Bearer tab', enabled: true }];
  assert.deepStrictEqual(Core.buildRequest(s).warnings, []);
  // API key query replacing existing same-name params warns; name/value trimmed
  const s2 = Core.emptyState();
  s2.url = 'https://example.com/?api_key=old&x=1';
  s2.params = [
    { key: 'api_key', value: 'old', enabled: true },
    { key: 'x', value: '1', enabled: true }
  ];
  s2.auth.type = 'apikey'; s2.auth.apiKeyName = ' api_key ';
  s2.auth.apiKeyValue = ' new '; s2.auth.apiKeyIn = 'query';
  const req2 = Core.buildRequest(s2);
  assert.strictEqual(req2.url, 'https://example.com/?api_key=new&x=1');
  assert.ok(req2.warnings.some((w) => w.includes('同名参数 api_key')));
});

test('build: duplicate Cookie headers merge with "; ", other duplicates warn', () => {
  const { state } = Core.parseCurl("curl https://example.com -b 'a=1' -H 'Cookie: b=2'");
  const req = Core.buildRequest(state);
  assert.deepStrictEqual(req.headers.filter(([k]) => k === 'Cookie'), [['Cookie', 'a=1; b=2']]);
  assert.ok(req.warnings.some((w) => w.includes('Cookie 请求头已合并')));
  const s = Core.emptyState();
  s.url = 'https://example.com';
  s.headers = [
    { key: 'X-A', value: '1', enabled: true },
    { key: 'x-a', value: '2', enabled: true }
  ];
  assert.ok(Core.buildRequest(s).warnings.some((w) => w.includes('重复填写')));
});

test('restore: query only in URL survives (params recovered, trailing row keeps query)', () => {
  const s = Core.normalizeState({ url: 'https://example.com/list?page=2&size=20', params: [] });
  assert.deepStrictEqual(s.params, [
    { key: 'page', value: '2', enabled: true },
    { key: 'size', value: '20', enabled: true }
  ]);
  // even without recovery, a lone trailing empty row must not wipe the query
  const s2 = Core.emptyState();
  s2.url = 'https://example.com/list?page=2';
  s2.params = [{ key: '', value: '', enabled: true }];
  assert.strictEqual(Core.buildRequest(s2).url, 'https://example.com/list?page=2');
});

test('import: -G with -F stays POST multipart; -G moves -d to query and keeps -F body', () => {
  const only = Core.parseCurl("curl -G -F 'a=1' https://example.com/up").state;
  assert.strictEqual(only.method, 'POST');
  assert.strictEqual(only.bodyType, 'formdata');
  const both = Core.parseCurl("curl -G -d 'q=1' -F 'a=2' https://example.com/up");
  assert.strictEqual(both.state.method, 'POST');
  assert.strictEqual(both.state.bodyType, 'formdata');
  assert.deepStrictEqual(both.state.params, [{ key: 'q', value: '1', enabled: true }]);
  assert.ok(both.state.url.includes('q=1'));
  assert.deepStrictEqual(both.warnings, []);
  // without -G the -d content cannot coexist with -F: warn, do not drop silently
  const clash = Core.parseCurl("curl -d 'q=1' -F 'a=2' https://example.com/up");
  assert.strictEqual(clash.state.bodyType, 'formdata');
  assert.ok(clash.warnings.some((w) => w.includes('-d 内容已丢弃')));
});

test('import: -T / -K / proxy / client-cert warn instead of silently sending something else', () => {
  assert.ok(Core.parseCurl('curl -T data.json https://example.com/up')
    .warnings.some((w) => w.includes('文件上传已忽略')));
  assert.ok(Core.parseCurl('curl -K cfg.txt https://example.com/')
    .warnings.some((w) => w.includes('配置文件已忽略')));
  assert.ok(Core.parseCurl('curl -x http://127.0.0.1:7890 https://example.com/')
    .warnings.some((w) => w.includes('代理参数已忽略')));
  assert.ok(Core.parseCurl('curl --cert client.pem https://example.com/')
    .warnings.some((w) => w.includes('客户端证书参数已忽略')));
});

test('import: unexpanded $VAR / %VAR% warns; OData $filter and $schema stay quiet', () => {
  const a = Core.parseCurl('curl https://example.com -H "Authorization: Bearer $TOKEN"');
  assert.ok(a.warnings.some((w) => w.includes('环境变量 $TOKEN')));
  const b = Core.parseCurl('curl "https://example.com/${ID}/x" -H "Authorization: Bearer %TOKEN%"');
  assert.ok(b.warnings.some((w) => w.includes('${ID}') && w.includes('%TOKEN%')));
  const c = Core.parseCurl("curl 'https://example.com/odata?$filter=name eq 1&$top=5'");
  assert.deepStrictEqual(c.warnings, []);
  const d = Core.parseCurl(
    "curl https://example.com -H 'Content-Type: application/json' --data-raw '{\"$schema\":\"x\"}'");
  assert.deepStrictEqual(d.warnings, []);
});

test('response: charset honoured (GBK), unknown charset falls back, binary types detected', () => {
  const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]); // 中文
  const decoded = Core.decodeResponseText(gbk, 'application/json; charset=gbk');
  assert.strictEqual(decoded.text, '中文');
  assert.strictEqual(decoded.charset, 'gbk');
  assert.strictEqual(Core.decodeResponseText(gbk, 'text/plain; charset=bogus-xyz').charset, 'utf-8');
  assert.strictEqual(Core.decodeResponseText(new TextEncoder().encode('hi'), '').text, 'hi');
  assert.strictEqual(Core.isBinaryContentType('image/png'), true);
  assert.strictEqual(Core.isBinaryContentType('application/octet-stream'), true);
  assert.strictEqual(Core.isBinaryContentType('application/pdf'), true);
  assert.strictEqual(Core.isBinaryContentType('application/json; charset=utf-8'), false);
  assert.strictEqual(Core.isBinaryContentType('application/vnd.api+json'), false);
  assert.strictEqual(Core.isBinaryContentType('text/html'), false);
  assert.strictEqual(Core.isBinaryContentType(''), false);
});

test('formdata: any manual Content-Type is removed so boundary survives', () => {
  const s = Core.emptyState();
  s.method = 'POST'; s.url = 'http://localhost:8080/upload';
  s.bodyType = 'formdata';
  s.formFields = [{ key: 'name', value: '张三', enabled: true }];
  s.headers = [{ key: 'Content-Type', value: 'application/json', enabled: true }];
  const req = Core.buildRequest(s);
  assert.ok(!req.headers.some(([k]) => k.toLowerCase() === 'content-type'));
  assert.ok(req.warnings.some((w) => w.includes('boundary')));
});

test('content-disposition filename: RFC 5987 Chinese name', () => {
  assert.strictEqual(
    Core.parseContentDispositionFilename(
      "attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.xlsx"),
    '报表.xlsx');
  assert.strictEqual(
    Core.parseContentDispositionFilename('attachment; filename="a/b\\\\c.pdf"'),
    'abc.pdf');
  assert.strictEqual(Core.parseContentDispositionFilename(''), '');
  assert.strictEqual(Core.parseContentDispositionFilename('inline'), '');
});

test('duplicate JSON keys: detected incl. escaped/nested, format/tree must not swallow', () => {
  assert.strictEqual(Core.hasDuplicateJsonKeys('{"id":1,"id":2}'), true);
  assert.strictEqual(Core.hasDuplicateJsonKeys('{"a":1,"\\u0061":2}'), true);
  assert.strictEqual(Core.hasDuplicateJsonKeys('{"a":{"b":1,"b":2}}'), true);
  assert.strictEqual(Core.hasDuplicateJsonKeys('[{"a":1},{"a":2}]'), false);
  assert.strictEqual(Core.hasDuplicateJsonKeys('{"a":"\\"id\\":1,\\"id\\":2"}'), false);
  assert.strictEqual(Core.hasDuplicateJsonKeys('not json'), false);
});

test('build: value-only rows warn instead of vanishing; empty JSON body still sends', () => {
  const s = Core.emptyState();
  s.method = 'POST'; s.url = 'http://x.test/api';
  s.params = [{ key: '', value: 'orphan', enabled: true }];
  s.bodyType = 'json'; s.bodyText = '';
  const req = Core.buildRequest(s);
  assert.ok(req.warnings.some((w) => w.includes('orphan')));
  assert.deepStrictEqual(req.body, { kind: 'text', text: '' });
  assert.ok(req.headers.some(([k, v]) => k === 'Content-Type' && v === 'application/json'));
  const get = Core.buildRequest({ ...s, method: 'GET', params: [] });
  assert.strictEqual(get.body.kind, 'none');
  assert.ok(!get.warnings.some((w) => w.includes('不能带 Body')));
});

test('import: -F file field arrives unchecked; -d empty keeps curl default content type', () => {
  const { state, warnings } = Core.parseCurl(
    'curl http://x.test/up -F "file=@a.png;type=image/png" -F "name=test"');
  assert.strictEqual(state.formFields[0].enabled, false);
  assert.strictEqual(state.formFields[1].enabled, true);
  assert.ok(warnings.some((w) => w.includes('文件上传')));
  const empty = Core.parseCurl("curl -X POST http://x.test/api -d ''");
  const req = Core.buildRequest(empty.state);
  assert.deepStrictEqual(req.body, { kind: 'text', text: '' });
  assert.ok(req.headers.some(([k, v]) =>
    k === 'Content-Type' && v === 'application/x-www-form-urlencoded'));
});

/* ---- v1.2.2: short clusters / value flags stealing the URL ---- */

test('import: short clusters ending in a value flag (-sH/-su/-sX/-sd) keep the real URL', () => {
  const h = Core.parseCurl("curl -sH 'X-Token: abc' https://example.com/api");
  assert.strictEqual(h.state.url, 'https://example.com/api');
  assert.deepStrictEqual(h.state.headers, [{ key: 'X-Token', value: 'abc', enabled: true }]);
  assert.deepStrictEqual(h.warnings, []);
  const u = Core.parseCurl('curl -su admin:secret https://example.com/api');
  assert.strictEqual(u.state.url, 'https://example.com/api');
  assert.strictEqual(u.state.auth.username, 'admin');
  assert.strictEqual(u.state.auth.password, 'secret');
  const x = Core.parseCurl('curl -sX DELETE https://example.com/api/1');
  assert.strictEqual(x.state.method, 'DELETE');
  assert.strictEqual(x.state.url, 'https://example.com/api/1');
  const d = Core.parseCurl("curl -sd 'a=1' https://example.com/api");
  assert.strictEqual(d.state.method, 'POST');
  assert.strictEqual(d.state.url, 'https://example.com/api');
  assert.deepStrictEqual(d.state.urlencodedFields, [{ key: 'a', value: '1', enabled: true }]);
});

test('import: -sG stays GET with query, -sI/-skI stay HEAD, -4 is quiet', () => {
  const g = Core.parseCurl("curl -sG -d 'q=vue' https://example.com/search");
  assert.strictEqual(g.state.method, 'GET');
  assert.strictEqual(g.state.bodyType, 'none');
  assert.deepStrictEqual(g.state.params, [{ key: 'q', value: 'vue', enabled: true }]);
  assert.deepStrictEqual(g.warnings, []);
  assert.strictEqual(Core.parseCurl('curl -sI https://example.com/api').state.method, 'HEAD');
  const ski = Core.parseCurl('curl -skI https://example.com/api');
  assert.strictEqual(ski.state.method, 'HEAD');
  assert.ok(ski.warnings.some((w) => w.includes('证书校验')));
  assert.deepStrictEqual(Core.parseCurl('curl -4 https://example.com/api').warnings, []);
});

test('import: attached ignored value flags (-m5/-oout/-xproxy/-Tfile) keep URL and warnings', () => {
  const m = Core.parseCurl('curl -m5 -oout.json https://example.com/api');
  assert.strictEqual(m.state.url, 'https://example.com/api');
  assert.deepStrictEqual(m.warnings, []);
  const x = Core.parseCurl('curl -xhttp://127.0.0.1:7890 https://example.com/api');
  assert.strictEqual(x.state.url, 'https://example.com/api');
  assert.ok(x.warnings.some((w) => w.includes('代理参数已忽略')));
  const t = Core.parseCurl('curl -Tdata.json https://example.com/up');
  assert.strictEqual(t.state.url, 'https://example.com/up');
  assert.ok(t.warnings.some((w) => w.includes('文件上传已忽略')));
});

test('import: value flags do not steal the URL (--max-redirs/--noproxy/--socks5-hostname/-U/--unix-socket)', () => {
  for (const cmd of [
    'curl --max-redirs 5 https://example.com/api',
    'curl --noproxy localhost https://example.com/api',
    'curl --trace trace.txt https://example.com/api',
    'curl --netrc-file ~/.netrc https://example.com/api'
  ]) {
    assert.strictEqual(Core.parseCurl(cmd).state.url, 'https://example.com/api', cmd);
  }
  const socks = Core.parseCurl('curl --socks5-hostname 127.0.0.1:1080 https://example.com/api');
  assert.strictEqual(socks.state.url, 'https://example.com/api');
  assert.ok(socks.warnings.some((w) => w.includes('代理参数已忽略')));
  const proxyUser = Core.parseCurl('curl -U proxyuser:proxypass https://example.com/api');
  assert.strictEqual(proxyUser.state.url, 'https://example.com/api');
  assert.ok(proxyUser.warnings.some((w) => w.includes('代理账号参数已忽略')));
  const sock = Core.parseCurl('curl --unix-socket /var/run/docker.sock http://localhost/containers/json');
  assert.strictEqual(sock.state.url, 'http://localhost/containers/json');
  assert.ok(sock.warnings.some((w) => w.includes('Unix socket')));
  const sig = Core.parseCurl("curl --aws-sigv4 'aws:amz:us-east-1:s3' https://example.com/api");
  assert.strictEqual(sig.state.url, 'https://example.com/api');
  assert.ok(sig.warnings.some((w) => w.includes('AWS 签名')));
});

test('import: bool flags do not eat the URL (--http2-prior-knowledge/--tlsv1.2)', () => {
  const h2 = Core.parseCurl('curl --http2-prior-knowledge http://localhost:8080/api');
  assert.strictEqual(h2.state.url, 'http://localhost:8080/api');
  assert.deepStrictEqual(h2.warnings, []);
  assert.deepStrictEqual(
    Core.parseCurl('curl --tlsv1.2 --compressed https://example.com/api').warnings, []);
});

test('import: -k warns instead of silently dropping the cert bypass', () => {
  const { warnings } = Core.parseCurl('curl -k https://self-signed.example.com/api');
  assert.ok(warnings.some((w) => w.includes('证书校验')));
});

test('-G nameless --data-urlencode survives send/copy next to other params', () => {
  const { state, warnings } = Core.parseCurl(
    "curl -G 'https://example.com/s?a=1' --data-urlencode 'hello world'");
  assert.deepStrictEqual(warnings, []);
  assert.strictEqual(Core.buildRequest(state).url,
    'https://example.com/s?a=1&hello+world');
  assert.ok(Core.buildCurl(state).includes('hello+world'));
  // a bare segment represented by a param row is not duplicated
  const s = Core.emptyState();
  s.url = 'https://example.com/?flag&a=1';
  s.params = [
    { key: 'flag', value: '', enabled: true },
    { key: 'a', value: '1', enabled: true }
  ];
  assert.strictEqual(Core.buildRequest(s).url, 'https://example.com/?flag=&a=1');
});

test('import: --json adds Content-Type/Accept independently of user headers', () => {
  const a = Core.parseCurl(
    "curl https://example.com --json '{\"a\":1}' -H 'Accept: text/plain'").state;
  assert.deepStrictEqual(a.headers.filter((h) => h.key === 'Accept'),
    [{ key: 'Accept', value: 'text/plain', enabled: true }]);
  assert.ok(a.headers.some((h) => h.key === 'Content-Type' && h.value === 'application/json'));
  const b = Core.parseCurl(
    "curl https://example.com --json '{\"a\":1}' -H 'Content-Type: application/vnd.api+json'").state;
  assert.ok(b.headers.some((h) => h.key === 'Accept' && h.value === 'application/json'));
  assert.strictEqual(b.headers.filter((h) => h.key === 'Content-Type').length, 1);
});

test('import: -u without password and nameless header warn; ftp scheme warns', () => {
  const u = Core.parseCurl('curl -u admin https://example.com/api');
  assert.strictEqual(u.state.auth.username, 'admin');
  assert.ok(u.warnings.some((w) => w.includes('交互输入密码')));
  assert.deepStrictEqual(
    Core.parseCurl('curl -u admin: https://example.com/api').warnings, []);
  const h = Core.parseCurl("curl https://example.com -H ': orphan'");
  assert.ok(h.warnings.some((w) => w.includes('无法解析的请求头')));
  const ftp = Core.parseCurl('curl ftp://example.com/file.txt');
  assert.ok(ftp.warnings.some((w) => w.includes('ftp://')));
  assert.ok(Core.buildRequest(ftp.state).warnings.some((w) => w.includes('http/https')));
});

test('export: custom method with shell-active characters is quoted and round-trips', () => {
  const { state } = Core.parseCurl('curl -X "A\'B" https://example.com/api');
  const back = Core.parseCurl(Core.buildCurl(state));
  assert.strictEqual(back.state.method, "A'B");
  assert.strictEqual(back.state.url, 'https://example.com/api');
  const s = Core.emptyState();
  s.method = 'POST'; s.url = 'https://example.com';
  assert.ok(Core.buildCurl(s).includes('-X \\\n  POST'));
});

test('import: shell plumbing and PowerShell continuation do not warn or eat args', () => {
  const pipe = Core.parseCurl('curl -s https://example.com/api | jq .');
  assert.strictEqual(pipe.state.url, 'https://example.com/api');
  assert.deepStrictEqual(pipe.warnings, []);
  const redir = Core.parseCurl('curl https://example.com/api > out.json');
  assert.deepStrictEqual(redir.warnings, []);
  const ps = Core.parseCurl(
    'curl.exe https://example.com/api `\n  -H "X-Token: abc" `\n  -d \'{"a":1}\'');
  assert.strictEqual(ps.state.method, 'POST');
  assert.deepStrictEqual(ps.warnings, []);
  const dd = Core.parseCurl('curl -- https://example.com/api');
  assert.strictEqual(dd.state.url, 'https://example.com/api');
  assert.deepStrictEqual(dd.warnings, []);
});
