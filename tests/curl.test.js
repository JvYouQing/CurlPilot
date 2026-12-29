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
