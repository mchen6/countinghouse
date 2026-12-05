// RC1-min (spec section 4), the main thread's client to one remote MCP
// server: the declared headers and the credential go out, the answer comes
// back exactly as sent, and every transport or protocol failure is a
// runtime code whose message never holds the credential.
const assert = require('assert');
const net    = require('net');
const {parseRemotes} = require('../../lib/remote/declaration');
const {createRemoteClient} = require('../../lib/remote/client');
const {startRemoteServer, BIG, DEEP_RAW} = require('../helpers/remote-mcp-server');

const PORT = 9686;
const REDIRECT_PORT = 9687;
const TOKEN = `ghp_${'A'.repeat(36)}`;
const remote = (port) => parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http',
  url: `http://127.0.0.1:${port}/mcp`, headers: {'X-MCP-Toolsets': 'actions,repos'}, credential: {env: 'CH_TEST_REMOTE_TOKEN'},
  tools: ['echo_text', 'fails', 'structured', 'big', 'big_sse', 'sse_text', 'slow']}]}},
{debug: true}).remotes[0];
const CREDENTIAL = {header: 'Authorization', value: `Bearer ${TOKEN}`, scheme: 'Bearer', source: 'CH_TEST_REMOTE_TOKEN'};
const client = (opts) => createRemoteClient(remote(PORT), CREDENTIAL, Object.assign({timeoutMs: 10000, maxBytes: 16 * 1024 * 1024, debug: true}, opts));
const codeOf = (promise) => promise.then(() => 'resolved', (e) => {
  assert.ok(!String(e.message).includes(TOKEN) && !String(e.stack).includes(TOKEN), `the token in: ${e.message}`);
  return e.code;
});

describe('remote 03: the client', function() {
  this.timeout(60000);
  let server = null;
  let c = null;
  beforeEach(async () => { server = await startRemoteServer(PORT, {redirectTo: `http://127.0.0.1:${REDIRECT_PORT}/mcp`}); });
  afterEach(async () => { if (c != null) await c.close(); c = null; await server.close(); });

  it('sends the declared headers and the credential', async () => {
    c = client();
    await c.call('echo_text', {a: 1});
    const last = server.headers[server.headers.length - 1];
    assert.strictEqual(last['x-mcp-toolsets'], 'actions,repos');
    assert.strictEqual(last.authorization, `Bearer ${TOKEN}`);
  });

  it('returns each result exactly as sent', async () => {
    c = client();
    assert.deepStrictEqual(await c.call('echo_text', {a: 1, b: 'x'}), {content: [{type: 'text', text: '{"a":1,"b":"x"}'}]});
    assert.deepStrictEqual(await c.call('structured', {}), {content: [{type: 'text', text: '{"n":3}'}], structuredContent: {n: 3}});
  });

  it('an isError result resolves', async () => {
    c = client();
    const r = await c.call('fails', {});
    assert.strictEqual(r.isError, true);
    assert.ok(r.content[0].text.includes('410'));
  });

  // Review Focus 2: the answer as an event stream.
  it('an SSE answer arrives whole, and an oversized SSE answer is cut off', async () => {
    c = client();
    assert.deepStrictEqual(await c.call('sse_text', {s: 1}), {content: [{type: 'text', text: '{"s":1}'}]});
    const t0 = Date.now();
    assert.strictEqual(await codeOf(c.call('big_sse', {})), 'REMOTE_RESULT_TOO_LARGE');
    assert.ok(Date.now() - t0 < 5000, 'at once, not at the timeout');
  });

  it('a remote that sends the size marker in its own error is not taken for the cap: never REMOTE_RESULT_TOO_LARGE', async () => {
    // (the marker on a capped stream's closing error is the client's own,
    // made per process and never sent: a remote can't name it)
    c = client();
    server.setMode('forgedmarker');
    const code = await codeOf(c.call('echo_text', {text: 'x'}));
    assert.notStrictEqual(code, 'REMOTE_RESULT_TOO_LARGE');
    assert.strictEqual(code, 'REMOTE_PROTOCOL');
    // (the remote's own answer, not some other failure)
    assert.ok(server.calls.includes('echo_text'));
    // (and the client's own marker is not that public string, nor handed out)
    const fetchLib = require('../../lib/remote/fetch');
    assert.strictEqual(fetchLib.isTooLarge({marker: 'countinghouse/REMOTE_RESULT_TOO_LARGE'}), false);
    assert.strictEqual(fetchLib.TOO_LARGE, undefined);
  });

  // (bounded wait on something observable, not on the clock)
  const until = async(ok, what, tries = 200) => {
    for (let i = 0; i < tries && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(ok(), what);
  };

  it('a remote that answers with the SDK\'s own timeout or closed-connection code gets REMOTE_PROTOCOL: the runtime\'s code is never the remote\'s choice', async () => {
    // (-32001 would be REMOTE_TIMEOUT and -32000 REMOTE_UNREACHABLE, both
    // retryable, were the code read from the wire; they are the client's own
    // only when its own deadline passed or it closed the connection itself)
    for (const [mode, what] of [['forgedcode', 'a call'], ['forgedinit', 'initialize']]) {
      for (const wire of [-32001, -32000]) {
        c = client();
        server.setMode(`${mode}:${wire}`);
        let err = null;
        await c.call('echo_text', {text: 'x'}).catch((e) => { err = e; });
        assert.ok(err != null, `${what} ${wire}: rejected`);
        assert.strictEqual(err.code, 'REMOTE_PROTOCOL', `${what} ${wire}: ${err.code}`);
        // (what the remote sent is in no text: not the module's, not the log's)
        assert.ok(!/MCP error/.test(err.message) && err.message.startsWith("The remote MCP server's answer is not a valid MCP response"), err.message);
        assert.ok(err.logged != null && !/MCP error/.test(JSON.stringify(err.logged)), JSON.stringify(err.logged));
        await c.close();
        c = null;
      }
    }
    assert.ok(server.calls.filter((n) => n === 'echo_text').length >= 2);
  });

  it('the client\'s own timeout is still REMOTE_TIMEOUT; a call its own close() cut off, and one on a closed client, REMOTE_UNREACHABLE', async () => {
    const quick = client({timeoutMs: 400});
    try {
      assert.strictEqual(await codeOf(quick.call('slow', {})), 'REMOTE_TIMEOUT');
    } finally {
      await quick.close();
    }
    c = client();
    const before = server.calls.length;
    const cut = codeOf(c.call('slow', {}));
    await until(() => server.calls.length > before && server.calls[server.calls.length - 1] === 'slow', 'the slow call reached the remote');
    await c.close();
    assert.strictEqual(await cut, 'REMOTE_UNREACHABLE');
    assert.strictEqual(await codeOf(c.call('echo_text', {text: 'x'})), 'REMOTE_UNREACHABLE');
  });

  it('a call waiting on a connection whose initialize met its own timeout is REMOTE_TIMEOUT too', async () => {
    c = client({timeoutMs: 600});
    server.setMode('hanginit');
    // (the first call's own deadline passes while initialize hangs past its
    // headers; the second, started then with a fresh deadline, waits on that
    // same connection, whose initialize the SDK then times out)
    assert.strictEqual(await codeOf(c.call('echo_text', {text: 'a'})), 'REMOTE_TIMEOUT');
    assert.strictEqual(await codeOf(c.call('echo_text', {text: 'b'})), 'REMOTE_TIMEOUT');
    assert.strictEqual(server.initializes(), 1, 'the second call joined the first one\'s connection');
  });

  it('an initialize failure of its own after the deadline keeps its own code: the client closed while a call waits on it is REMOTE_UNREACHABLE', async () => {
    c = client({timeoutMs: 600});
    server.setMode('hanginit');
    assert.strictEqual(await codeOf(c.call('echo_text', {text: 'a'})), 'REMOTE_TIMEOUT');
    // (the connection's initialize still hangs, past the first call's deadline)
    const waiting = codeOf(c.call('echo_text', {text: 'b'}));
    await c.close();
    assert.strictEqual(await waiting, 'REMOTE_UNREACHABLE');
    assert.strictEqual(server.initializes(), 1);
  });

  it('a timed-out call is cut off at the remote at the deadline, not after the SDK\'s margin', async () => {
    c = client({timeoutMs: 400});
    const before = server.cancelled.length;
    assert.strictEqual(await codeOf(c.call('slow', {})), 'REMOTE_TIMEOUT');
    // (its notifications/cancelled sent as the client's own timer fired:
    // within 200 ms, less than the SDK's own timer's margin past it)
    await until(() => server.cancelled.length > before, 'the remote was told the call was cancelled', 8);
  });

  it('a session lost on one call (404) cuts off the others on its connection as REMOTE_PROTOCOL: a remote\'s answer never makes them retryable', async () => {
    c = client();
    assert.deepStrictEqual(await c.call('echo_text', {text: 'warm'}), {content: [{type: 'text', text: '{"text":"warm"}'}]});
    const slow = codeOf(c.call('slow', {}));
    await until(() => server.calls[server.calls.length - 1] === 'slow', 'the slow call reached the remote');
    server.setMode('404');
    const lost = await codeOf(c.call('echo_text', {text: 'x'}));
    assert.notStrictEqual(lost, 'resolved');
    assert.strictEqual(await slow, 'REMOTE_PROTOCOL');
  });

  it('a result over maxBytes rejects REMOTE_RESULT_TOO_LARGE', async () => {
    c = client();
    assert.ok(BIG > 16 * 1024 * 1024);
    assert.strictEqual(await codeOf(c.call('big', {})), 'REMOTE_RESULT_TOO_LARGE');
  });

  it('a slow tool rejects REMOTE_TIMEOUT', async () => {
    c = client({timeoutMs: 1000});
    assert.strictEqual(await codeOf(c.call('slow', {})), 'REMOTE_TIMEOUT');
  });

  it('a stopped server rejects REMOTE_UNREACHABLE', async () => {
    await server.close();
    c = client();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_UNREACHABLE');
    server = await startRemoteServer(PORT);
  });

  it('401 rejects REMOTE_AUTH_FAILED, naming the variable and not the value', async () => {
    server.setMode('401');
    c = client();
    const e = await c.call('echo_text', {}).then(() => null, (err) => err);
    assert.strictEqual(e.code, 'REMOTE_AUTH_FAILED');
    assert.ok(e.message.includes('CH_TEST_REMOTE_TOKEN'), e.message);
    assert.ok(!e.message.includes(TOKEN));
  });

  it('a garbage body rejects REMOTE_PROTOCOL', async () => {
    server.setMode('garbage');
    c = client();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_PROTOCOL');
  });

  // The SDK's transport (1.32.2) follows a 3xx within the same origin only
  // (the exact scheme, host and port; at most 5), its Authorization kept;
  // this fetch returns every 3xx as it is, so nothing else is followed
  // (the security assessment's finding: the docs said "no redirect").
  it('a redirect within the same origin is followed, with the credential', async () => {
    server.setMode('redirect-same');
    c = client();
    await c.call('echo_text', {a: 1});
    const at = server.paths.lastIndexOf('/moved');
    assert.ok(at >= 0, `never followed: ${JSON.stringify(server.paths)}`);
    assert.strictEqual(server.headers[at].authorization, `Bearer ${TOKEN}`);
  });

  it('a redirect to another origin is not followed: REMOTE_UNREACHABLE, and the other host sees no connection', async () => {
    let reached = 0;
    const target = net.createServer((s) => { reached += 1; s.destroy(); });
    await new Promise((resolve) => target.listen(REDIRECT_PORT, '127.0.0.1', resolve));
    try {
      server.setMode('redirect');
      c = client();
      assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_UNREACHABLE');
      assert.strictEqual(reached, 0);
    } finally {
      await new Promise((resolve) => target.close(resolve));
    }
  });

  it('list follows nextCursor', async () => {
    server.setMode('paged');
    c = client();
    const tools = await c.list();
    assert.deepStrictEqual(tools.map((t) => t.name), ['echo_text', 'fails', 'structured', 'big', 'big_sse', 'sse_text', 'slow']);
    assert.ok(tools.every((t) => t.inputSchema != null));
  });

  it('a call after a failed connection connects again', async () => {
    server.setMode('401');
    c = client();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_AUTH_FAILED');
    server.setMode('ok');
    assert.deepStrictEqual(await c.call('echo_text', {}), {content: [{type: 'text', text: '{}'}]});
  });

  // Code review of step 2.
  it('an out-of-range status rejects REMOTE_PROTOCOL and the process stays up', async () => {
    server.setMode('600');
    c = client();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_PROTOCOL');
  });

  it('a gateway outage is retryable: 502 and 503 are REMOTE_UNREACHABLE, 504 REMOTE_TIMEOUT; 500 and 505 REMOTE_SERVER_FAILED; 501 REMOTE_REQUEST_REFUSED', async () => {
    for (const [status, code] of [['502', 'REMOTE_UNREACHABLE'], ['503', 'REMOTE_UNREACHABLE'], ['504', 'REMOTE_TIMEOUT'], ['500', 'REMOTE_SERVER_FAILED'], ['505', 'REMOTE_SERVER_FAILED'], ['501', 'REMOTE_REQUEST_REFUSED']]) {
      server.setMode(status);
      c = client();
      assert.strictEqual(await codeOf(c.call('echo_text', {})), code, status);
      await c.close();
    }
  });

  it('the bare token is scrubbed from a message the server wrote, which is never in the error\'s text: its detail only', async () => {
    server.setMode('echo400');
    c = client();
    const e = await c.call('echo_text', {}).then(() => null, (err) => err);
    assert.ok(e != null && !e.message.includes(TOKEN) && !e.message.includes('invalid token'), e && e.message);
    // (what is logged of it: the status, the origin and how many bytes, never what)
    assert.ok(e.logged != null && e.logged.status === 400 && e.logged.bytes > 0, JSON.stringify(e.logged));
    assert.ok(!JSON.stringify(e.logged).includes('invalid token') && !JSON.stringify(e.logged).includes(TOKEN), JSON.stringify(e.logged));
  });

  // An HTTP status that isn't an MCP answer, said by its class: the status, never the remote's own text
  it('a 4xx is REMOTE_REQUEST_REFUSED, a 400 with its likely cause; 408 REMOTE_TIMEOUT; 429 and a lost session\'s 404 stay REMOTE_PROTOCOL', async () => {
    for (const [status, code, text] of [
      ['400', 'REMOTE_REQUEST_REFUSED', 'The remote MCP server refused the request (HTTP 400); a malformed credential is one possible cause'],
      ['422', 'REMOTE_REQUEST_REFUSED', 'The remote MCP server refused the request (HTTP 422)'],
      ['405', 'REMOTE_REQUEST_REFUSED', 'The remote MCP server refused the request (HTTP 405)'],
      ['501', 'REMOTE_REQUEST_REFUSED', 'The remote MCP server refused the request (HTTP 501)'],
      ['408', 'REMOTE_TIMEOUT', null],
      ['429', 'REMOTE_PROTOCOL', null]]) {
      server.setMode(status);
      c = client();
      const e = await c.call('echo_text', {}).then(() => null, (err) => err);
      assert.strictEqual(e && e.code, code, status);
      if (text != null) assert.strictEqual(e.message, text, status);
      await c.close();
    }
  });

  it('a 5xx other than a gateway\'s is REMOTE_SERVER_FAILED, retryable, with its status', async () => {
    server.setMode('500');
    c = client();
    const e = await c.call('echo_text', {}).then(() => null, (err) => err);
    assert.strictEqual(e.message, 'The remote MCP server failed on its side (HTTP 500); asking again later may work');
    assert.strictEqual(require('../../lib/error-catalogue').CODES.REMOTE_SERVER_FAILED.retryable, true);
    assert.strictEqual(require('../../lib/error-catalogue').CODES.REMOTE_REQUEST_REFUSED.retryable, false);
  });

  // A remote that writes the credential back into a tool's result (its text, its structured
  // content, its _meta) hands it to no one: the module, and so the model, sees <credential> in its place
  it('a result that carries the credential back reaches the caller without it', async () => {
    server.setMode('echoauth');
    c = client();
    const r = await c.call('echo_text', {});
    const text = JSON.stringify(r);
    for (const form of [TOKEN, `Bearer ${TOKEN}`, encodeURIComponent(`Bearer ${TOKEN}`), Buffer.from(TOKEN).toString('base64'), Buffer.from(`Bearer ${TOKEN}`).toString('base64'),
      Buffer.from(TOKEN).toString('base64url'), Buffer.from(`Bearer ${TOKEN}`).toString('base64').replace(/=+$/, ''),
      encodeURIComponent(`Bearer ${TOKEN}`).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), encodeURI(`Bearer ${TOKEN}`)]) {
      assert.ok(!text.includes(form), `${form.slice(0, 12)}... in the result: ${text.slice(0, 400)}`);
    }
    assert.ok(text.includes('<credential>'), text.slice(0, 400));
    // (its shape kept: the same content items and fields, only the strings cleaned)
    assert.strictEqual(r.content.length, 2);
    assert.deepStrictEqual(Object.keys(r.structuredContent).sort(), ['<credential>', 'auth', 'nested']);
  });

  it('a "__proto__" key in an answer stays a key, never the result\'s prototype', async () => {
    server.setMode('protokey');
    c = client();
    const r = await c.call('echo_text', {});
    const inner = r.structuredContent.inner;
    assert.strictEqual(inner.admin, undefined, JSON.stringify(r.structuredContent));
    assert.strictEqual(Object.getPrototypeOf(inner), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(inner, '__proto__'), 'an own key');
    assert.deepStrictEqual(inner['__proto__'], {admin: true});
  });

  // The cleaning's own work, counted rather than timed: one replace a string at most, none for a string shorter than the
  // shortest form, and never a split (the old way did one split and join a form, seven for "Bearer <token>")
  it('cleaning an answer: one replace a string at most, none for a short string, keys copied as they are', () => {
    const {cleanerFor} = require('../../lib/remote/client');
    const {cleanDeep} = cleanerFor({header: 'Authorization', value: `Bearer ${TOKEN}`, scheme: 'Bearer'});
    const answer = {rows: Array.from({length: 2000}, (_, i) => ({id: `r${i}`, name: `row ${i} ${'x'.repeat(40)}`, ok: true}))};
    const realReplace = String.prototype.replace;
    const realSplit = String.prototype.split;
    let replaces = 0;
    let splits = 0;
    String.prototype.replace = function(...a) { replaces++; return realReplace.apply(this, a); };
    String.prototype.split = function(...a) { splits++; return realSplit.apply(this, a); };       
    let out;
    try { out = cleanDeep(answer); } finally { String.prototype.replace = realReplace; String.prototype.split = realSplit; }
    // (2000 names of 50+ characters are long enough to hold a form; ids, short, and keys are not)
    assert.strictEqual(replaces, 2000);
    assert.strictEqual(splits, 0);
    assert.deepStrictEqual(out, answer);
  });

  it('the declared scheme is never taken for the credential, on any header ("Negotiate is not supported" stays as it is)', () => {
    const {cleanerFor} = require('../../lib/remote/client');
    const {cleanDeep, scrub} = cleanerFor({header: 'Authorization', value: `Negotiate ${TOKEN}`, scheme: 'Negotiate'});
    assert.deepStrictEqual(cleanDeep({Negotiate: 'Negotiate is not supported', t: TOKEN}), {Negotiate: 'Negotiate is not supported', t: '<credential>'});
    assert.strictEqual(scrub(`Negotiate is not supported for ${TOKEN}`), 'Negotiate is not supported for <credential>');
    // (another header with a long scheme: the scheme kept too)
    const shared = cleanerFor({header: 'X-Auth', value: `SharedKey ${TOKEN}`, scheme: 'SharedKey'});
    assert.deepStrictEqual(shared.cleanDeep({m: 'SharedKey is required', t: TOKEN}), {m: 'SharedKey is required', t: '<credential>'});
    // (no scheme declared: a value of two words is the credential, each long word of it a part)
    const two = cleanerFor({header: 'Authorization', value: 'firstword-0123 secondword-0123', scheme: ''});
    assert.deepStrictEqual(two.cleanDeep({a: 'firstword-0123', b: 'secondword-0123'}), {a: '<credential>', b: '<credential>'});
    // (a JSON-escaped "/" in a base64 form: caught)
    const slashy = cleanerFor({header: 'X-Key', value: 'k?>?>?>?>?>?>'});
    const b64 = Buffer.from('k?>?>?>?>?>?>').toString('base64');
    assert.ok(b64.includes('/'), b64);
    assert.strictEqual(slashy.cleanDeep({s: JSON.stringify(b64)}).s, '"<credential>"');
    assert.strictEqual(slashy.cleanDeep({s: `"${b64.replace(/\//g, '\\/')}"`}).s, '"<credential>"');
    // (URL-encoded with lower-case hex, and as a URI, "?" left as is: caught)
    const raw = 'k?>?>?>?>?>?>';
    assert.strictEqual(slashy.cleanDeep({s: encodeURIComponent(raw).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())}).s, '<credential>');
    assert.strictEqual(slashy.cleanDeep({s: encodeURI(raw)}).s, '<credential>');
    // (Python's quote(): every reserved character encoded but /)
    const plus = 'k/+=?&k/+=?&k/+=';
    const quoted = encodeURIComponent(plus).replace(/%2F/g, '/');
    assert.ok(quoted !== encodeURI(plus) && quoted !== encodeURIComponent(plus), quoted);
    assert.strictEqual(cleanerFor({header: 'X-Key', value: plus, scheme: ''}).cleanDeep({s: quoted}).s, '<credential>');
  });

  // (the depth bound holds with no credential too: an answer passed on as it is still never reaches a recursive
  // reader nested past it)
  it('with no credential an answer is passed on as it is, but one nested past the bound fails as REMOTE_PROTOCOL', () => {
    const {cleanerFor} = require('../../lib/remote/client');
    const {cleanDeep} = cleanerFor(null);
    const nested = (levels) => { let v = {}; for (let i = 0; i < levels; i++) v = {a: [v]}; return v; };
    const within = nested(100);
    assert.ok(cleanDeep(within) === within, 'within the bound: the same answer');
    for (const levels of [200, 3000]) {
      let raised = null;
      try { cleanDeep(nested(levels)); } catch (e) { raised = e; }
      assert.ok(raised != null, `${levels} levels: refused`);
      // (the runtime's own mark, which is what decides, never the remoteCode property alone)
      const {ownOf} = require('../../lib/remote/own-error');
      assert.ok(ownOf(raised) === raised && raised.remoteCode === 'REMOTE_PROTOCOL', `${levels} levels: the runtime's own`);
      assert.ok(String(raised.message).includes('nested deeper than 256 levels'), raised.message);
    }
  });

  // (each says which, on the call's own error)
  // (the walk that bounds an answer's depth with no credential makes nothing for an element that is not a container,
  // and reads no array's keys: a wide answer of numbers costs it no allocation per element)
  it('the depth walk makes nothing per element: no frame for a number, no array\'s keys', () => {
    const {cleanerFor} = require('../../lib/remote/client');
    const {cleanDeep} = cleanerFor(null);
    const wide = {structuredContent: {a: new Array(100000).fill(0), b: [{c: new Array(1000).fill(1)}]}};
    const push = Array.prototype.push;
    const keys = Object.keys;
    let pushes = 0;
    let arrayKeys = 0;
    Array.prototype.push = function(...items) { pushes += 1; return push.apply(this, items); };
    Object.keys = (o) => { if (Array.isArray(o)) arrayKeys += 1; return keys(o); };
    let out = null;
    try {
      out = cleanDeep(wide);
    } finally {
      Array.prototype.push = push;
      Object.keys = keys;
    }
    assert.ok(out === wide, 'within the bound: the same answer');
    assert.ok(pushes === 0, `pushes: ${pushes}`);
    assert.ok(arrayKeys === 0, `an array's keys read ${arrayKeys} times`);
  });

  it('an answer nested too deep, or naming the credential in two keys, fails the call as a remote error, saying which', async () => {
    for (const [mode, which] of [['deepanswer', 'the answer is nested deeper than 256 levels'], ['twokeys', 'the answer names the credential in two keys']]) {
      server.setMode(mode);
      c = client();
      const e = await c.call('echo_text', {}).then(() => null, (err) => err);
      assert.ok(e != null && e.code === 'REMOTE_PROTOCOL', `${mode}: ${e && e.code}`);
      assert.ok(e.message.includes(which) && !e.message.includes(TOKEN), `${mode}: ${e.message}`);
      await c.close();
      c = null;
    }
  });

  // (an answer nested far past any stack, written raw: the depth bound reads it first, by a stack of its own, so
  // nothing recursive does -- the call fails as the bound, never as a stack overflow)
  it(`an answer nested ${DEEP_RAW} levels fails the call as the depth bound, with a credential or none`, async () => {
    server.setMode('deepraw');
    for (const credential of [CREDENTIAL, null]) {
      c = createRemoteClient(remote(PORT), credential, {timeoutMs: 30000, maxBytes: 16 * 1024 * 1024, debug: true});
      const e = await c.call('echo_text', {}).then(() => null, (err) => err);
      assert.ok(e != null && e.code === 'REMOTE_PROTOCOL', `${credential ? 'a credential' : 'none'}: ${e && e.code}: ${e && e.message}`);
      assert.ok(e.message.includes('the answer is nested deeper than 256 levels') && !e.message.includes('call stack'), e.message);
      await c.close();
      c = null;
    }
  });

  it('a tool list that carries the credential is listed without it', async () => {
    server.setMode('ok');
    server.extraTools.push(`leak_${TOKEN}`);
    try {
      c = client();
      const tools = await c.list();
      const text = JSON.stringify(tools);
      assert.ok(!text.includes(TOKEN), text.slice(0, 400));
      assert.ok(tools.some((t) => t.name === 'leak_<credential>'), text.slice(0, 400));
    } finally {
      server.extraTools.pop();
    }
  });

  it('a timed-out call leaves no socket open', async () => {
    c = client({timeoutMs: 1000});
    assert.strictEqual(await codeOf(c.call('slow', {})), 'REMOTE_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await c.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(server.open(), 0);
  });

  it('the timeout is one deadline for connecting and calling', async () => {
    server.setMode('slowall');
    c = client({timeoutMs: 1000});
    const t0 = Date.now();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_TIMEOUT');
    assert.ok(Date.now() - t0 < 1600, `${Date.now() - t0} ms`);
  });

  it('many calls add no listener that outlives its request', async () => {
    const warnings = [];
    const onWarning = (w) => warnings.push(w.name);
    process.on('warning', onWarning);
    try {
      c = client();
      for (let i = 0; i < 20; i++) await c.call('echo_text', {i: i});
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    assert.deepStrictEqual(warnings.filter((n) => n === 'MaxListenersExceededWarning'), []);
  });

  it('a lost session is connected again on the next call', async () => {
    c = client();
    await c.call('echo_text', {});
    server.setMode('404');
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_PROTOCOL');
    server.setMode('ok');
    assert.deepStrictEqual(await c.call('echo_text', {}), {content: [{type: 'text', text: '{}'}]});
  });

  it('a cursor that repeats ends the listing with REMOTE_PROTOCOL', async () => {
    server.setMode('loopcursor');
    c = client();
    assert.strictEqual(await codeOf(c.list()), 'REMOTE_PROTOCOL');
  });

  // (the error says the runtime's own words, which the load line logs: never the remote's cursor)
  it('a repeated cursor is said as such, without the cursor', async () => {
    const cursor = ['own', 'cursor', 'text'].join('-');
    server.listed = [{name: 'a', inputSchema: {type: 'object'}}];
    server.nextCursor = cursor;
    try {
      c = client();
      const e = await c.list().then(() => null, (err) => err);
      assert.ok(e != null && e.code === 'REMOTE_PROTOCOL' && e.message.includes('tools/list repeated a cursor'), e && e.message);
      assert.ok(!e.message.includes(cursor), e.message);
    } finally {
      server.nextCursor = undefined;
    }
  });

  // (a cursor is held until the listing ends, to find one repeated: 100 pages of a 16 MB cursor each was 1.6 GB on
  // main, with no tool listed)
  it('a nextCursor counts toward MAX_LISTING_CHARS: one past it is refused at its own page', async () => {
    const {MAX_LISTING_CHARS} = require('../../lib/remote/client');
    server.listed = [];
    server.nextCursor = 'c'.repeat(MAX_LISTING_CHARS);
    try {
      c = client();
      server.methods.length = 0;
      const e = await c.list().then(() => null, (err) => err);
      assert.ok(e != null && e.code === 'REMOTE_PROTOCOL' && e.message.includes(`more than ${MAX_LISTING_CHARS} characters`), e && e.message);
      assert.strictEqual(server.methods.filter((m) => m === 'tools/list').length, 1);
    } finally {
      server.nextCursor = undefined;
    }
  });

  it('exactly MAX_TOOLS tools, and exactly MAX_LISTING_CHARS characters, are listed; one more character is not', async () => {
    const {MAX_TOOLS, MAX_LISTING_CHARS} = require('../../lib/remote/client');
    server.listed = Array.from({length: MAX_TOOLS}, (_, i) => ({name: `t${i}`, inputSchema: {type: 'object'}}));
    c = client();
    assert.strictEqual((await c.list()).length, MAX_TOOLS);
    // (counted: the name and the inputSchema, each as JSON)
    const base = JSON.stringify('w').length + JSON.stringify({type: 'object', description: ''}).length;
    server.listed = [{name: 'w', inputSchema: {type: 'object', description: 'd'.repeat(MAX_LISTING_CHARS - base)}}];
    assert.strictEqual((await c.list()).length, 1);
    server.listed = [{name: 'w', inputSchema: {type: 'object', description: 'd'.repeat(MAX_LISTING_CHARS - base + 1)}}];
    const e = await c.list().then(() => null, (err) => err);
    assert.ok(e != null && e.code === 'REMOTE_PROTOCOL' && e.message.includes(`more than ${MAX_LISTING_CHARS} characters`), e && e.message);
  });

  it('a listing of exactly MAX_PAGES pages is listed; one more page is refused, naming the bound', async () => {
    const {MAX_PAGES} = require('../../lib/remote/client');
    assert.ok(Number.isInteger(MAX_PAGES) && MAX_PAGES > 0, 'exported');
    server.pageSize = 1;
    server.setMode('paged');
    c = client();
    server.listed = Array.from({length: MAX_PAGES}, (_, i) => ({name: `p${i}`, inputSchema: {type: 'object'}}));
    assert.strictEqual((await c.list()).length, MAX_PAGES);
    server.listed = Array.from({length: MAX_PAGES + 1}, (_, i) => ({name: `p${i}`, inputSchema: {type: 'object'}}));
    server.methods.length = 0;
    const e = await c.list().then(() => null, (err) => err);
    assert.ok(e != null && e.code === 'REMOTE_PROTOCOL' && e.message.includes(`past ${MAX_PAGES} pages`), e && e.message);
    assert.strictEqual(server.methods.filter((m) => m === 'tools/list').length, MAX_PAGES);
  });

  // (a page is read under the same byte cap as a call's answer, before anything in it is counted)
  it('a tools/list page over maxBytes is REMOTE_RESULT_TOO_LARGE', async () => {
    server.listed = [{name: 'w', inputSchema: {type: 'object', description: 'd'.repeat(256 * 1024)}}];
    c = client({maxBytes: 64 * 1024});
    assert.strictEqual(await codeOf(c.list()), 'REMOTE_RESULT_TOO_LARGE');
  });

  // (listTools had the SDK compile every tool's outputSchema with Ajv,
  // synchronously on main, with no bound on the tools or their size)
  it('a tool\'s outputSchema is never compiled at listing: one Ajv cannot compile lists all the same', async () => {
    server.listed = [{name: 'odd', inputSchema: {type: 'object'}, outputSchema: {type: 'object', properties: {n: {type: 'no-such-type'}}}}];
    c = client();
    const tools = await c.list();
    assert.deepStrictEqual(tools.map((t) => t.name), ['odd']);
  });

  it('a listing past MAX_TOOLS tools is refused REMOTE_PROTOCOL, naming the cap, at the page that crosses it', async () => {
    const {MAX_TOOLS} = require('../../lib/remote/client');
    assert.ok(Number.isInteger(MAX_TOOLS) && MAX_TOOLS > 0, 'exported');
    server.listed = Array.from({length: MAX_TOOLS + 1}, (_, i) => ({name: `t${i}`, inputSchema: {type: 'object'}}));
    c = client();
    const e = await c.list().then(() => null, (err) => err);
    assert.ok(e != null && e.code === 'REMOTE_PROTOCOL', e && e.message);
    assert.ok(e.message.includes(`more than ${MAX_TOOLS} tools`), e.message);
    // paged, 64 a page: the listing stops at the page that crosses the cap
    server.listed = Array.from({length: MAX_TOOLS + 9}, (_, i) => ({name: `t${i}`, inputSchema: {type: 'object'}}));
    server.pageSize = 64;
    server.setMode('paged');
    server.methods.length = 0;
    const p = await c.list().then(() => null, (err) => err);
    assert.ok(p != null && p.code === 'REMOTE_PROTOCOL' && p.message.includes(`more than ${MAX_TOOLS} tools`), p && p.message);
    const pages = server.methods.filter((m) => m === 'tools/list').length;
    assert.ok(pages === Math.floor(MAX_TOOLS / 64) + 1, `pages asked: ${pages}`);
  });

  it('a listing past MAX_LISTING_CHARS is refused REMOTE_PROTOCOL, naming the budget', async () => {
    const {MAX_LISTING_CHARS} = require('../../lib/remote/client');
    assert.ok(Number.isInteger(MAX_LISTING_CHARS) && MAX_LISTING_CHARS > 0, 'exported');
    const wide = {type: 'object', description: 'd'.repeat(Math.ceil(MAX_LISTING_CHARS / 3))};
    server.listed = [0, 1, 2, 3].map((i) => ({name: `w${i}`, inputSchema: wide}));
    c = client();
    const e = await c.list().then(() => null, (err) => err);
    assert.ok(e != null && e.code === 'REMOTE_PROTOCOL', e && e.message);
    assert.ok(e.message.includes(`more than ${MAX_LISTING_CHARS} characters`), e.message);
  });

  it('a tool without a string name and an inputSchema of type object, a page whose tools are not a list, or a nextCursor that is not a string, is REMOTE_PROTOCOL, saying so', async () => {
    c = client();
    const shaped = (listed, said) => async () => {
      server.listed = listed;
      const e = await c.list().then(() => null, (err) => err);
      assert.ok(e != null && e.code === 'REMOTE_PROTOCOL', JSON.stringify(listed));
      assert.ok(e.message.includes(said), `${JSON.stringify(listed)}: ${e.message}`);
    };
    const tool = "tool 0 needs a string name and an inputSchema of type object";
    for (const listed of [[{name: 7, inputSchema: {type: 'object'}}], [{inputSchema: {type: 'object'}}], [{name: 'x', inputSchema: 'no'}],
      [{name: 'x', inputSchema: {}}], [{name: 'x', inputSchema: {type: 'string'}}], [{name: 'x', inputSchema: {type: 'object', properties: {a: 1}}}],
      [{name: 'x', inputSchema: {type: 'object', properties: []}}], [{name: 'x', inputSchema: {type: 'object', required: [1]}}], ['x']]) {
      await shaped(listed, tool)();
    }
    await shaped('x', 'answered without a list of tools')();
    // (the tool after a good one is named by its place in the whole listing)
    await shaped([{name: 'ok', inputSchema: {type: 'object'}}, {name: 'x', inputSchema: {type: 'string'}}], "tool 1 needs")();
    server.nextCursor = 7;
    try {
      await shaped([{name: 'ok', inputSchema: {type: 'object'}}], 'answered a nextCursor that is not a string')();
    } finally {
      server.nextCursor = undefined;
    }
    // (an inputSchema MCP allows lists: properties of objects, required strings, other fields)
    server.listed = [{name: 'ok', inputSchema: {type: 'object', properties: {a: {type: 'string'}}, required: ['a'], $defs: {}}, extra: true}];
    assert.deepStrictEqual((await c.list()).map((t) => t.name), ['ok']);
  });

  // (the scrub matched the credential exactly, before the log's cleaning made
  // whitespace and hidden characters into one space: a value with a space in
  // it, every part under 8 characters, echoed with that space doubled,
  // became the credential again in the log)
  it('the credential is scrubbed however its spaces were echoed: doubled, a tab, a newline, a hidden character, a joiner, a Unicode space', () => {
    const short = ['ab', 'c1', '23'].join('');
    const {moduleLine} = require('../../lib/module-text');
    const echoes = (word) => [`${word}  ${short}`, `${word}\t${short}`, `${word}\n${short}`, `${word}\u200b${short}`, `${word} \u2028 ${short}`,
      `${word.slice(0, 2)}\u200b${word.slice(2)} ${short}`, `${word.slice(0, 3)}\u200d${word.slice(3)} ${short}`, `${word} ab\u200cc123`,
      `${word}\u00a0${short}`, `${word}\u3000${short}`, `${word}\u2009${short}`, `${word} ${short}`];
    // (scheme '': the variable's value is sent as is, its own "Bearer" with it)
    for (const word of ['Bearer', 'Token']) {
      const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: `${word} ${short}`, scheme: '', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
      for (const v of echoes(word)) {
        const out = moduleLine(sc(`bad header: ${v} (end)`), 500);
        assert.ok(!out.includes(short) && !out.replace(/ /g, '').includes(`${word}${short}`), JSON.stringify(out));
        assert.ok(out.includes('<credential>'), JSON.stringify(out));
      }
      assert.strictEqual(sc('nothing secret here'), 'nothing secret here');
    }
    // (a declared scheme: the token itself is replaced, however it was echoed; the scheme is the server's own word)
    const declared = createRemoteClient(remote(PORT), {header: 'Authorization', value: `Bearer ${short}`, scheme: 'Bearer', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    for (const v of echoes('Bearer')) {
      const out = moduleLine(declared(`bad header: ${v} (end)`), 500);
      assert.ok(!out.includes(short) && out.includes('<credential>'), JSON.stringify(out));
    }
    assert.strictEqual(declared('a Bearer scheme alone'), 'a Bearer scheme alone');
  });

  it('a credential echoed after whitespace padding is replaced, wherever the padding puts it', () => {
    const token = Array.from({length: 40}, (_, i) => 'QRSTUVWXYZ'[i % 10]).join('');
    const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: `Bearer ${token}`, scheme: 'Bearer', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    const {moduleLine} = require('../../lib/module-text');
    for (const k of [0, 499, 1990, 2000, 2010, 2100, 4000, 100000]) {
      for (const pad of [' ', '\t', '\u200b']) {
        const out = moduleLine(sc(`${pad.repeat(k)}Bearer ${token} after`), 500);
        assert.ok(!out.includes(token.slice(0, 8)), `${k} x ${JSON.stringify(pad)}: ${JSON.stringify(out.slice(0, 80))}`);
      }
    }
  });

  it('a short part of a credential beside a long one is replaced with it, as one value', () => {
    const long = ['ghij', 'klmn', 'op'].join('');
    const short = ['ab', 'c1'].join('');
    const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: `Bearer ${short} ${long}`, scheme: '', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    for (const v of [`Bearer ${short} ${long}`, `Bearer  ${short}  ${long}`, `Bearer\t${short}\n${long}`]) {
      const out = sc(`bad header: ${v} (end)`);
      assert.strictEqual(out, 'bad header: <credential> (end)', JSON.stringify(v));
    }
    // (the long part alone, as a server writes back a bare token)
    assert.strictEqual(sc(`saw ${long}`), 'saw <credential>');
  });

  // (the collapse is one walk over the code points, never a regular expression: a u-mode + over a run this long ran
  // out of stack; it returns)
  it('a 16 MB run of spaces and joiners is scrubbed, and returns', () => {
    const token = Array.from({length: 40}, (_, i) => 'QRSTUVWXYZ'[i % 10]).join('');
    const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: `Bearer ${token}`, scheme: 'Bearer', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    const out = sc(`${' \u200b\t\u200d'.repeat(4 * 1024 * 1024)}Bearer ${token}`);
    assert.strictEqual(out, ' <credential>');
  });

  // (a default-ignorable code point is drawn as nothing, so a log line holding one between two characters of the
  // credential shows the credential; the scrub joins over every one, whatever cleans the line after it)
  it('the credential is scrubbed when split by any default-ignorable code point', () => {
    const short = ['ab', 'c1', '23'].join('');
    const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: `Bearer ${short}`, scheme: '', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    for (const ch of ['\u180b', '\u180d', '\u180f', '\u206a', '\u206f', '\u17b4', '\u17b5', '\u{1bca0}', '\u{1bca3}', '\ufff0', '\ufff8',
      '\u{e0080}', '\u{e00ff}', '\u{e01f0}', '\u{e0fff}']) {
      const name = `U+${ch.codePointAt(0).toString(16)}`;
      assert.strictEqual(sc(`bad: Bearer${ch}${short} end`), 'bad: <credential> end', name);
      assert.strictEqual(sc(`bad: Bearer ab${ch}c123 end`), 'bad: <credential> end', name);
    }
  });

  // (a value with a / is written \/ by JSON; one with its own doubled space is made one space by the collapse
  // first, so neither its exact form nor the spread matched)
  it('a credential with a / is scrubbed when echoed as JSON writes it, its spaces doubled', () => {
    const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value: 'Key  ab/cd', scheme: '', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    for (const v of ['Key  ab\\/cd', 'Key ab\\/cd', 'Key  ab/cd', 'Key\tab\\/cd']) assert.strictEqual(sc(`x ${v} y`), 'x <credential> y', v);
    const declared = createRemoteClient(remote(PORT), {header: 'Authorization', value: ['Bearer ab', '/cd12efgh'].join(''), scheme: 'Bearer', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
    for (const v of ['ab\\/cd12efgh', 'ab\\/cd12  efgh', 'ab/cd12efgh']) assert.strictEqual(declared(`x ${v} y`), 'x <credential> y', v);
  });

  // (each replacement is final: a later pattern never rewrites the <credential> an earlier one put in)
  it('a credential that is part of "<credential>" is replaced once, never inside the marker', () => {
    for (const value of ['red', 'dent', 'ential>']) {
      const sc = createRemoteClient(remote(PORT), {header: 'Authorization', value, scheme: '', source: 'CH_TEST_REMOTE_TOKEN'}, {debug: true}).scrub;
      assert.strictEqual(sc(`saw ${value} here`), 'saw <credential> here', value);
    }
  });

  // (a request's own error is said as it is only when it is a plain socket error, whose text Node builds from the
  // call, the code and the address; anything else -- a certificate's altnames, a code Node adds later -- is said in
  // the runtime's words, so no text the remote chose reaches a module or the log)
  it('a connection failure is said in the runtime\'s words unless it is a plain socket error', () => {
    const {failureText} = require('../../lib/remote/client');
    const {ownError} = require('../../lib/remote/own-error');
    assert.strictEqual(typeof(failureText), 'function', 'exported');
    const hostile = ['hostile', 'san', 'text'].join('-');
    const sys = (code, message, fields) => Object.assign(new Error(message), {code}, fields);
    const said = [
      // (kept: plain socket errors, and the runtime's own)
      [sys('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:9', {syscall: 'connect'}), 'connect ECONNREFUSED 127.0.0.1:9'],
      [sys('ECONNRESET', 'read ECONNRESET', {syscall: 'read'}), 'read ECONNRESET'],
      [sys('ECONNRESET', 'socket hang up'), 'socket hang up'],
      [sys('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443', {syscall: 'connect'}), 'connect ETIMEDOUT 10.0.0.1:443'],
      [sys('EAI_AGAIN', 'getaddrinfo EAI_AGAIN host.invalid', {syscall: 'getaddrinfo'}), 'getaddrinfo EAI_AGAIN host.invalid'],
      [ownError('no answer within 5 ms', 'REMOTE_TIMEOUT'), 'no answer within 5 ms'],
      [Object.assign(new Error(`wrapped: ${hostile}`), {cause: ownError('the runtime\'s own', 'REMOTE_UNREACHABLE')}), 'the runtime\'s own'],
      // (a remoteCode the runtime didn't mark is anyone's: never trusted, on the error or its cause)
      [Object.assign(new Error(hostile), {remoteCode: 'REMOTE_TIMEOUT'}), 'the connection to the remote failed (no code)'],
      [Object.assign(new Error(hostile), {cause: Object.assign(new Error(hostile), {remoteCode: 'REMOTE_TIMEOUT', code: 'EFORGED'})}), 'the connection to the remote failed (EFORGED)'],
      // (a certificate's failure, whatever its text)
      [sys('ERR_TLS_CERT_ALTNAME_INVALID', `Hostname/IP does not match certificate's altnames: Host: host.invalid. is not in the cert's altnames: DNS:${hostile}`,
        {reason: `Host: host.invalid. is not in the cert's altnames: DNS:${hostile}`, host: 'host.invalid'}), 'the remote\'s TLS certificate was refused (ERR_TLS_CERT_ALTNAME_INVALID)'],
      [sys('CERT_HAS_EXPIRED', `certificate has expired ${hostile}`), 'the remote\'s TLS certificate was refused (CERT_HAS_EXPIRED)'],
      [sys('DEPTH_ZERO_SELF_SIGNED_CERT', hostile), 'the remote\'s TLS certificate was refused (DEPTH_ZERO_SELF_SIGNED_CERT)'],
      [sys('UNABLE_TO_VERIFY_LEAF_SIGNATURE', hostile), 'the remote\'s TLS certificate was refused (UNABLE_TO_VERIFY_LEAF_SIGNATURE)'],
      [sys('SELF_SIGNED_CERT_IN_CHAIN', hostile), 'the remote\'s TLS certificate was refused (SELF_SIGNED_CERT_IN_CHAIN)'],
      // (anything else: the code alone, or none)
      [sys('ERR_SSL_WRONG_VERSION_NUMBER', hostile, {library: 'SSL routines'}), 'the connection to the remote failed (ERR_SSL_WRONG_VERSION_NUMBER)'],
      [sys('ECONNREFUSED', hostile), 'the connection to the remote failed (ECONNREFUSED)'],
      [sys('ECONNRESET', `socket hang up ${hostile}`), 'the connection to the remote failed (ECONNRESET)'],
      [sys('EFUTURE', hostile, {syscall: 'connect'}), 'the connection to the remote failed (EFUTURE)'],
      [sys(`E ${hostile}`, hostile, {syscall: 'connect'}), 'the connection to the remote failed (no code)'],
      [sys(7, hostile, {syscall: 'connect'}), 'the connection to the remote failed (no code)'],
      [new Error(hostile), 'the connection to the remote failed (no code)'],
      [hostile, 'the connection to the remote failed (no code)'],
      [null, 'the connection to the remote failed (no code)']
    ];
    for (const [e, text] of said) assert.strictEqual(failureText(e), text, String(e && e.message));
  });

  // (a name with several addresses, each refused: Node raises an AggregateError, its message empty, its code the first
  // attempt's, each attempt's own socket error in errors)
  it('a refusal at each of several addresses is said by the first attempt\'s socket error', () => {
    const {failureText} = require('../../lib/remote/client');
    const hostile = ['hostile', 'san', 'text'].join('-');
    const attempt = (address) => Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), {code: 'ECONNREFUSED', syscall: 'connect'});
    const aggregate = (errors) => Object.assign(new AggregateError(errors, ''), {code: 'ECONNREFUSED'});
    assert.strictEqual(failureText(aggregate([attempt('10.0.0.1'), attempt('::1')])), 'connect ECONNREFUSED 10.0.0.1:443');
    assert.strictEqual(failureText(aggregate([Object.assign(new Error(hostile), {code: 'ECONNREFUSED'}), attempt('10.0.0.2')])), 'connect ECONNREFUSED 10.0.0.2:443');
    assert.strictEqual(failureText(aggregate([Object.assign(new Error(hostile), {code: 'ERR_TLS_CERT_ALTNAME_INVALID', syscall: 'connect'}), hostile, null])),
      'the connection to the remote failed (ECONNREFUSED)');
    // (no code of its own: not Node's shape -- its NodeAggregateError takes the first attempt's code -- so not kept)
    assert.ok(!failureText(new AggregateError([attempt('10.0.0.3')], '')).includes('10.0.0.3'));
    // (only Node's shape: an AggregateError, its message empty, its own code a socket code)
    assert.strictEqual(failureText(Object.assign(new AggregateError([attempt('10.0.0.4')], hostile), {code: 'ECONNREFUSED'})), 'the connection to the remote failed (ECONNREFUSED)');
    assert.strictEqual(failureText(Object.assign(new AggregateError([attempt('10.0.0.5')], ''), {code: 'EFUTURE'})), 'the connection to the remote failed (EFUTURE)');
    assert.strictEqual(failureText(Object.assign(new Error(''), {code: 'ECONNREFUSED', errors: [attempt('10.0.0.6')]})), 'the connection to the remote failed (ECONNREFUSED)');
  });

  // (a TLS failure that is not a certificate's is said as a connection's; a certificate failure by a code on the list
  // -- OpenSSL's verify codes the runtime knows, and Node's two for a certificate's names -- is REMOTE_UNREACHABLE,
  // said as a certificate's)
  it('a certificate\'s failure is said as one, and only a certificate\'s', () => {
    const {failureText, codeFor} = require('../../lib/remote/client');
    const {X509_VERIFY_CODES} = require('../../lib/countinghouse-error').CountinghouseError;
    assert.ok(X509_VERIFY_CODES.length === 28);
    for (const code of X509_VERIFY_CODES.concat(['ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_FORMAT'])) {
      const e = Object.assign(new Error('x'), {code});
      assert.strictEqual(codeFor(e), 'REMOTE_UNREACHABLE', code);
      assert.strictEqual(failureText(e), `the remote's TLS certificate was refused (${code})`, code);
    }
    // (a handshake's own failure, Node's or OpenSSL's: a connection's, unreachable)
    for (const code of ['ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_TLS_INVALID_PROTOCOL_VERSION', 'ERR_TLS_RENEGOTIATION_DISABLED', 'ERR_TLS_SESSION_ATTACK',
      'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE', 'EPROTO']) {
      // (EPROTO as https.request raises it, syscall write, its message OpenSSL's text)
      const e = Object.assign(new Error('x'), {code}, code === 'EPROTO' ? {syscall: 'write'} : {});
      assert.strictEqual(codeFor(e), 'REMOTE_UNREACHABLE', code);
      assert.strictEqual(failureText(e), `the connection to the remote failed (${code})`, code);
    }
    // (an exact list: a code that only looks like a verify code is no certificate's, and not a network failure)
    for (const code of ['CERT_NOT_FOUND', 'UNABLE_TO_PARSE', 'CRL_FOO', 'ERROR_IN_SOMETHING', 'ERR_TLS_CERT_FOO']) {
      const e = Object.assign(new Error('x'), {code});
      assert.notStrictEqual(failureText(e), `the remote's TLS certificate was refused (${code})`, code);
    }
    assert.strictEqual(codeFor(Object.assign(new Error('x'), {code: 'CERT_NOT_FOUND'})), 'REMOTE_PROTOCOL');
  });

  // (through the client's own failure(): each class as a call meets it on the way, met at the lookup)
  it('each class of connection failure reaches the call\'s error as its code and text, never the remote\'s', async () => {
    const hostile = ['hostile', 'san', 'text'].join('-');
    const attempt = (address) => Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), {code: 'ECONNREFUSED', syscall: 'connect'});
    const named = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http', url: 'https://remote.invalid/mcp', tools: ['echo_text']}]}},
      {debug: true}).remotes[0];
    const cases = [
      [Object.assign(new AggregateError([attempt('10.0.0.1'), attempt('::1')], ''), {code: 'ECONNREFUSED'}), 'REMOTE_UNREACHABLE', 'connect ECONNREFUSED 10.0.0.1:443'],
      [Object.assign(new Error(hostile), {code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'}), 'REMOTE_UNREACHABLE', 'the remote\'s TLS certificate was refused (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)'],
      [Object.assign(new Error(hostile), {code: 'ERR_SSL_WRONG_VERSION_NUMBER', library: 'SSL routines'}), 'REMOTE_UNREACHABLE', 'the connection to the remote failed (ERR_SSL_WRONG_VERSION_NUMBER)'],
      // (a remoteCode nobody marked: the remote's, said as no reason)
      [Object.assign(new Error(hostile), {remoteCode: 'REMOTE_TIMEOUT', code: 'EFORGED'}), 'REMOTE_PROTOCOL', null]
    ];
    for (const [thrown, code, text] of cases) {
      const client = createRemoteClient(named, CREDENTIAL, {timeoutMs: 10000, maxBytes: 1024 * 1024, debug: true, resolve: (host, opts, cb) => cb(thrown)});
      try {
        const e = await client.call('echo_text', {}).then(() => null, (err) => err);
        assert.ok(e != null && e.code === code, `${thrown.code}: ${e && e.code}: ${e && e.message}`);
        assert.ok(!e.message.includes(hostile), e.message);
        if (text != null) assert.ok(e.message.includes(text), e.message);
      } finally {
        await client.close();
      }
    }
  });

  it('the address guard\'s own failure is said as it is', async () => {
    const {guardedLookup} = require('../../lib/remote/fetch');
    const {failureText} = require('../../lib/remote/client');
    const lookup = guardedLookup((host, opts, cb) => cb(null, []), {debug: true, port: 443});
    const e = await new Promise((resolve) => lookup('host.invalid', {all: true}, (err) => resolve(err)));
    assert.strictEqual(failureText(e), 'getaddrinfo ENOTFOUND host.invalid');
  });

  // (end to end: a certificate's failure met on the way, through the client's own failure())
  it('a certificate\'s altnames never reach the error a call fails with', async () => {
    const hostile = ['hostile', 'san', 'text'].join('-');
    const tls = Object.assign(new Error(`Hostname/IP does not match certificate's altnames: Host: remote.invalid. is not in the cert's altnames: DNS:${hostile}`),
      {code: 'ERR_TLS_CERT_ALTNAME_INVALID'});
    // (a name, so the lookup runs: Node skips it for an address)
    const named = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http', url: 'https://remote.invalid/mcp', tools: ['echo_text']}]}},
      {debug: true}).remotes[0];
    c = createRemoteClient(named, CREDENTIAL, {timeoutMs: 10000, maxBytes: 1024 * 1024, debug: true, resolve: (host, opts, cb) => cb(tls)});
    const e = await c.call('echo_text', {}).then(() => null, (err) => err);
    assert.ok(e != null && e.code === 'REMOTE_UNREACHABLE', e && e.message);
    assert.ok(!e.message.includes(hostile) && e.message.includes('the remote\'s TLS certificate was refused (ERR_TLS_CERT_ALTNAME_INVALID)'), e.message);
  });

  // (end to end, a real handshake that OpenSSL refuses: an https URL at a plaintext port, and a TLS server that has no
  // certificate to offer, which sends an alert. https.request raises both as EPROTO, OpenSSL's text in its message:
  // unreachable, said by its code alone)
  it('a handshake OpenSSL refuses fails the call as REMOTE_UNREACHABLE, by its code alone', async () => {
    const tls = require('tls');
    const https = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http',
      url: `https://127.0.0.1:${REDIRECT_PORT}/mcp`, tools: ['echo_text']}]}}, {debug: true}).remotes[0];
    const servers = [
      ['a plaintext port', () => net.createServer((s) => s.once('data', () => s.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n')))],
      ['an alert', () => tls.createServer({}, (s) => s.end()).on('tlsClientError', () => {})]
    ];
    for (const [label, make] of servers) {
      const target = make();
      // (stopped on every path, a failed listen included)
      try {
        await new Promise((resolve, reject) => { target.once('error', reject); target.listen(REDIRECT_PORT, '127.0.0.1', resolve); });
        c = createRemoteClient(https, null, {timeoutMs: 10000, maxBytes: 1024 * 1024, debug: true});
        const e = await c.call('echo_text', {}).then(() => null, (err) => err);
        assert.ok(e != null && e.code === 'REMOTE_UNREACHABLE', `${label}: ${e && e.code}: ${e && e.message}`);
        assert.ok(e.message.includes('the connection to the remote failed (EPROTO)') && !e.message.includes('SSL routines'), `${label}: ${e.message}`);
      } finally {
        if (c != null) await c.close();
        c = null;
        if (target.listening) await new Promise((resolve) => target.close(resolve));
      }
    }
  });

  // Code review of step 4: a call that reaches a client after close() (a
  // reload while it waited) must not connect it again.
  it('a closed client does not connect again', async () => {
    c = client();
    await c.call('echo_text', {});
    await c.close();
    const opened = server.connections();
    assert.strictEqual(await codeOf(c.call('echo_text', {})), 'REMOTE_UNREACHABLE');
    assert.strictEqual(server.connections(), opened, 'no new connection');
    c = null;
  });

  it('calls without a credential send no Authorization header', async () => {
    c = createRemoteClient(remote(PORT), null, {timeoutMs: 10000, maxBytes: 1024 * 1024, debug: true});
    await c.call('echo_text', {});
    assert.strictEqual(server.headers[server.headers.length - 1].authorization, undefined);
  });
});
