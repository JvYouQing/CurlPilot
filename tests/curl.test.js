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
