// POST /reload-auth (and countinghouse_reload_auth) re-reads the auth config
// without a restart: a grant added to the file applies from the next call.
// A file that fails validation leaves the config that was working in place,
// and the answer names what is wrong by entry position, never by key. The
// answer is counts only: {ok, entries, changed}.
const assert  = require('assert');
const {pinRootAuth, ownAuthConfigPath} = require('../helpers/root-auth');
const {deviceIDForName} = require('../../lib/call-address');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');
const request = require('supertest');
const {ROOT, startServer, stopServer} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const PORT      = testPort(9628);
const URL       = `http://127.0.0.1:${PORT}`;
// Random, so a 6-character piece of a key can't be an ordinary word in a
// message or a path.
const ADMIN     = `k${require('crypto').randomBytes(12).toString('hex')}`;
const ALICE     = `k${require('crypto').randomBytes(12).toString('hex')}`;
const DEVICE_ID = deviceIDForName('echo-device');   // echo-device-module (see auth/07)
const SERVICE   = 'urn:countinghouse-com:serviceID:echoService';

const invokeAs = (key) => request(URL).post(`/devices/${DEVICE_ID}/invoke-action`).set('X-CH-Key', key)
  .send({serviceID: SERVICE, actionName: 'echo', input: {foo: [{item1: 'x'}], bar: 'y'}});
const reload = (key) => request(URL).post('/reload-auth').set('X-CH-Key', key).send({});
// a 2026-07-28 listen as key's, its SSE events kept as they come (A13)
const http = require('http');
const listenAs = (key, notifications) => new Promise((resolve, reject) => {
  const V = '2026-07-28';
  const data = JSON.stringify({jsonrpc: '2.0', id: 91, method: 'subscriptions/listen', params: {_meta: {'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {}}, notifications}});
  const req = http.request({host: '127.0.0.1', port: PORT, path: '/mcp', method: 'POST',
    headers: {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data),
      'MCP-Protocol-Version': V, 'Mcp-Method': 'subscriptions/listen', 'X-CH-Key': key}}, (res) => {
    const out = {req, events: [], raw: ''};
    res.setEncoding('utf8');
    res.on('data', (c) => {
      out.raw += c;
      let i;
      while ((i = out.raw.indexOf('\n\n')) >= 0) {
        const line = out.raw.slice(0, i).split('\n').find((l) => l.startsWith('data: '));
        out.raw = out.raw.slice(i + 2);
        if (line != null) out.events.push(JSON.parse(line.slice(6)));
      }
    });
    resolve(out);
  });
  req.on('error', reject);
  req.end(data);
});
const until = async (test, ms = 10000) => { const end = Date.now() + ms; while (!test() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return test(); };
const tool = (key) => request(URL).post('/mcp').set('X-CH-Key', key).set('Accept', 'application/json, text/event-stream')
  .send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'countinghouse_reload_auth', arguments: {}}});
const noKeys = (body) => {
  const text = JSON.stringify(body);
  assert.ok(!text.includes(ADMIN) && !text.includes(ALICE), `a key in the answer: ${text}`);
};
// No 6-character piece of a key either: V8's JSON.parse messages quote the
// input around a syntax error.
const pieces = (key) => Array.from({length: key.length - 5}, (_, i) => key.slice(i, i + 6));
const noKeyPieces = (text, where) => {
  [ADMIN, ALICE].forEach((key) => pieces(key).forEach((p) => {
    assert.ok(!text.includes(p), `${where} contains "${p}", part of a key: ${text.slice(0, 400)}`);
  }));
};

describe('auth 32: reloading the auth config without a restart', function() {
  const rootPin = pinRootAuth();
  this.timeout(60000);
  let base = null;
  let authPath = null;
  let server = null;
  const write = (aliceDevices) => fs.writeFileSync(authPath, JSON.stringify({
    [ADMIN]: {userName: 'admin', devices: ['*'], admin: true},
    [ALICE]: {userName: 'alice', devices: aliceDevices}
  }), {mode: 0o600});

  before(async () => {
    base = fs.mkdtempSync(path.join(os.homedir(), '.ch-reload-auth-'));
    authPath = path.join(base, 'auth.json');
    write([]);
    server = await startServer(PORT, ['--workerThread', '--authoringTools', '--authProvider', 'file', '--authConfigPath', authPath,
      '--loadModule', path.join(ROOT, 'pre-installed-packages', 'echo-device-module')]);
  });
  after(() => {
    stopServer(server);
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
  });

  it('a grant added to the file is refused until the reload, and allowed after', async () => {
    assert.strictEqual((await invokeAs(ALICE)).body.code, 'MODULE_NOT_LISTED');
    write([DEVICE_ID]);
    assert.strictEqual((await invokeAs(ALICE)).body.code, 'MODULE_NOT_LISTED', 'applied without a reload');
    const r = await reload(ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body, {ok: true, entries: 2, changed: 1});
    const after = await invokeAs(ALICE);
    assert.strictEqual(after.status, 200, JSON.stringify(after.body));
  });

  // (the final pass's gateway part, A13) a grant changed by a reload changes
  // the key's tools/list: its listens are told, as a module's change tells them
  it('a grant a reload changes sends the key\'s listens tools/list_changed', async () => {
    write([]);
    assert.strictEqual((await reload(ADMIN)).status, 200);
    const s = await listenAs(ALICE, {toolsListChanged: true});
    try {
      assert.ok(await until(() => s.events.some((m) => m.method === 'notifications/subscriptions/acknowledged')), JSON.stringify(s.events));
      write([DEVICE_ID]);
      assert.strictEqual((await reload(ADMIN)).status, 200);
      assert.ok(await until(() => s.events.some((m) => m.method === 'notifications/tools/list_changed')), JSON.stringify(s.events));
    } finally {
      s.req.destroy();
    }
  });

  // (#531's high, L7) a reload that changes nothing of a key's grants tells
  // its listens nothing: only the later, real change is told
  it('a reload that changes no grant of the key sends its listens nothing', async () => {
    write([]);
    assert.strictEqual((await reload(ADMIN)).status, 200);
    const s = await listenAs(ALICE, {toolsListChanged: true});
    try {
      assert.ok(await until(() => s.events.some((m) => m.method === 'notifications/subscriptions/acknowledged')), JSON.stringify(s.events));
      assert.strictEqual((await reload(ADMIN)).status, 200, 'a no-op reload');
      write([DEVICE_ID]);
      assert.strictEqual((await reload(ADMIN)).status, 200);
      assert.ok(await until(() => s.events.some((m) => m.method === 'notifications/tools/list_changed')), JSON.stringify(s.events));
      assert.strictEqual(s.events.filter((m) => m.method === 'notifications/tools/list_changed').length, 1, JSON.stringify(s.events));
    } finally {
      s.req.destroy();
    }
  });

  it('is admin only', async () => {
    const r = await reload(ALICE);
    assert.notStrictEqual(r.status, 200);
    noKeys(r.body);
  });

  it('a file that is not valid JSON leaves the working config in place', async () => {
    fs.writeFileSync(authPath, '{ not json', {mode: 0o600});
    const r = await reload(ADMIN);
    assert.notStrictEqual(r.status, 200);
    // (the provider's own reload failed: nothing changed, the answer says so)
    assert.strictEqual(r.body.code, 'AUTH_RELOAD_INVALID', JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /not valid JSON/);
    noKeys(r.body);
    assert.strictEqual((await invokeAs(ALICE)).status, 200, 'the old config was dropped');
  });

  it('a syntax error right after a key is located by line and column, with no part of the key anywhere', async () => {
    const mark = server.output.length;
    fs.writeFileSync(authPath, `{\n  "${ADMIN}": {"userName": "admin", "devices": ["*"], "admin": true},\n  "${ALICE}": xyz\n}\n`, {mode: 0o600});
    const r = await reload(ADMIN);
    assert.notStrictEqual(r.status, 200);
    assert.match(JSON.stringify(r.body), /not valid JSON at line 3, column \d+/);
    noKeyPieces(JSON.stringify(r.body), 'the answer');
    await new Promise((ok) => setTimeout(ok, 300));
    noKeyPieces(server.output.slice(mark), 'the server log');
    assert.strictEqual((await invokeAs(ALICE)).status, 200);
  });

  it('an entry that is not an object is named by position, not key, and nothing changes', async () => {
    fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}, [ALICE]: 5}), {mode: 0o600});
    const r = await reload(ADMIN);
    assert.notStrictEqual(r.status, 200);
    assert.match(JSON.stringify(r.body), /entry #2/);
    noKeys(r.body);
    assert.strictEqual((await invokeAs(ALICE)).status, 200);
  });

  it('a missing file leaves the working config in place', async () => {
    fs.rmSync(authPath);
    const r = await reload(ADMIN);
    assert.notStrictEqual(r.status, 200);
    noKeys(r.body);
    assert.strictEqual((await invokeAs(ALICE)).status, 200);
  });

  it('countinghouse_reload_auth does the same, for an admin key', async () => {
    write([]);
    const r = await tool(ADMIN);
    assert.strictEqual(r.body.result.isError, false, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.result.structuredContent, {ok: true, entries: 2, changed: 1});
    assert.strictEqual((await invokeAs(ALICE)).body.code, 'MODULE_NOT_LISTED');
    noKeys(r.body);
  });

  // #458: a reload, by either route, clears the grant sets tools/call is
  // answered by (lib/auth reloadAuth), so a grant it revokes is an unknown
  // tool on the very next call, with no 5 s window
  for (const [label, reloadBy] of [['POST /reload-auth', () => reload(ADMIN)], ['countinghouse_reload_auth', () => tool(ADMIN)]]) {
    it(`after ${label}, a revoked tool is an unknown tool on the next tools/call`, async () => {
      const echo = () => request(URL).post('/mcp').set('X-CH-Key', ALICE).set('Accept', 'application/json, text/event-stream')
        .send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'echo_device_echoservice_echo', arguments: {foo: [{item1: 'x'}], bar: 'y'}}});
      write([DEVICE_ID]);
      assert.strictEqual((await reloadBy()).status, 200);
      const granted = await echo();
      assert.strictEqual(granted.body.error, undefined, JSON.stringify(granted.body));
      write([]);
      assert.strictEqual((await reloadBy()).status, 200);
      const revoked = await echo();
      assert.deepStrictEqual(revoked.body.error, {code: -32602, message: 'unknown tool: echo_device_echoservice_echo; countinghouse_overview shows what is installed here and which tools you can use'});
    });
  }
  rootPin.hooks();
});

describe('auth 32: a syntax error at startup is logged without the file\'s contents', () => {
  const rootPin = pinRootAuth();
  it('names a line and column, and no part of a key', () => {
    const base = fs.mkdtempSync(path.join(os.homedir(), '.ch-reload-auth-start-'));
    try {
      const file = path.join(base, 'auth.json');
      fs.writeFileSync(file, `{"${ALICE}": xyz}`, {mode: 0o600});
      const lib = path.join(ROOT, 'lib');
      const script = `
        require(${JSON.stringify(path.join(lib, 'cli-options'))}).setOptions({workerThread: false});
        const LOG = require(${JSON.stringify(path.join(lib, 'logger'))});
        LOG.createLogger();
        const lines = [];
        LOG.E = (e) => { lines.push(String(e && e.message ? e.message : e)); return e; };
        const P = require(${JSON.stringify(path.join(lib, 'auth', 'file-provider'))});
        new P({configPath: ${JSON.stringify(file)}});
        process.stdout.write('LINES ' + JSON.stringify(lines) + '\\n');
        process.exit(0);`;
      const run = require('child_process').spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000});
      const out = (run.stdout || '').split('\n').find((l) => l.startsWith('LINES '));
      assert.ok(out != null, `no output: ${run.stdout} ${run.stderr}`);
      const lines = JSON.parse(out.slice('LINES '.length));
      assert.ok(lines.some((l) => /not valid JSON at line 1, column \d+/.test(l)), JSON.stringify(lines));
      noKeyPieces(lines.join('\n'), 'the startup log');
    } finally {
      fs.rmSync(base, {recursive: true, force: true});
    }
  });
  rootPin.hooks();
});

// (#531's high, L4) the grants are in force once the provider reloaded: a
// failed identity rebuild after it still tells the listens
describe('auth 32: a reload whose identity rebuild fails still tells the listens', () => {
  const rootPin = pinRootAuth();
  const auth = require('../../lib/auth');
  const identity = require('../../lib/identity');
  let kept;
  let keptRebuild;
  let provider;
  let keptReload;
  before(() => {
    kept = require('../helpers/options-scope').snapshot();
    // (the process's one auth provider, if this file builds it, makes its demo auth.json in the run's own file (root-auth), never the repository root)
    require('../../lib/cli-options').authConfigPath = ownAuthConfigPath();
    keptRebuild = identity.rebuildBounded;
    provider = auth.getAuthProvider();
    keptReload = provider.reload;
  });
  after(() => {
    identity.rebuildBounded = keptRebuild;
    provider.reload = keptReload;
    require('../helpers/options-scope').restore(kept);
  });
  it('the listener runs, and the error is the answer', async () => {
    provider.reload = (cb) => cb(null, {ok: true, entries: 0, changed: 0});
    identity.rebuildBounded = () => Promise.reject(Object.assign(new Error('rebuild failed'), {code: 'X'}));
    let told = 0;
    const off = auth.onReloaded(() => { told += 1; });
    try {
      const [err, , stage] = await new Promise((resolve) => auth.reloadAuth((...a) => resolve(a)));
      assert.ok(err != null && err.message === 'rebuild failed', String(err));
      assert.strictEqual(told, 1);
      // (reloaded, the index not rebuilt: its own answer, never "unchanged")
      assert.strictEqual(stage, 'index');
      assert.strictEqual(auth.reloadRefusal(err, stage).code, 'AUTH_RELOAD_INDEX_FAILED');
    } finally {
      off();
    }
  });
  rootPin.hooks();
});

// A reload's rebuild of the id index has the start's deadline (lib/identity.js
// BUILD_DEADLINE_MS, 90 s, above couchdb's own bound on its list): a provider
// whose list never answers gets the reload its refusal, never an admin's
// request left without an answer. The grants reloaded all the same (#531's
// high, L4). Before, the reload waited forever.
const NEVER_LISTED = 'the auth provider did not list its entries within 90 s';
// (business's words: the configuration and its grants are in force)
const INDEX_FAILED_TEXT = 'The auth configuration was reloaded and its grants are in force, but the key index could not be rebuilt -- it stays as it was until the provider\'s list is read; check the auth provider and reload again';
// (what the process's identity answered before the suite: the next describe
// checks it answers the same after, so the suite's test index never outlives it)
const PROBE = `k${require('crypto').randomBytes(12).toString('hex')}`;
let probedBefore;
describe('auth 32: a reload whose provider never lists its entries is refused at the deadline', function() {
  const rootPin = pinRootAuth();
  this.timeout(60000);
  const auth = require('../../lib/auth');
  const identity = require('../../lib/identity');
  before(() => { probedBefore = identity.idForKey(PROBE); });
  let kept;
  let keptIdentity;
  let provider;
  let keptReload;
  let keptEntries;
  // (registered before useIdentity's, so the state kept is the process's
  // own, not the test's index: whichever after() runs first, the process
  // is left as it was found)
  before(() => {
    kept = require('../helpers/options-scope').snapshot();
    // (the process's one auth provider, if this file builds it, makes its demo auth.json in the run's own file (root-auth), never the repository root)
    require('../../lib/cli-options').authConfigPath = ownAuthConfigPath();
    keptIdentity = identity.stateForTests();
    provider = auth.getAuthProvider();
    keptReload = provider.reload;
    keptEntries = provider.entries;
  });
  after(() => {
    provider.reload = keptReload;
    provider.entries = keptEntries;
    // (the provider's own error opened an outage in lib/auth: closed, so a
    // later file's first failure is said as its own)
    auth.resetOutagesForTests();
    keptIdentity.restore();
    require('../helpers/options-scope').restore(kept);
  });
  // (an index with its secret, as a running server's: ids for keys)
  require('../helpers/identity-scope').useIdentity([]);
  // (the provider's read is not cancelled at the deadline: one that answers
  // later still updates the index, unless a newer read applied first --
  // rebuild's generation check; business's CHANGELOG line says so)
  it('in the process: the reload\'s answer is the deadline\'s reason, the listens are told, and a later answer still updates the index', async () => {
    provider.reload = (cb) => cb(null, {ok: true, entries: 0, changed: 0});
    let answerLate = null;
    provider.entries = (cb) => { answerLate = cb; /* no answer before the deadline */ };
    // (the deadline passes at once: an injected clock; a real Timeout as its handle)
    identity.stateForTests().setClock({now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms === identity.BUILD_DEADLINE_MS ? 0 : ms)});
    let told = 0;
    const off = auth.onReloaded(() => { told += 1; });
    try {
      // (bounded: before, no answer ever came)
      const answer = await Promise.race([new Promise((resolve) => auth.reloadAuth((...a) => resolve(a))),
        new Promise((resolve) => setTimeout(() => resolve(['no answer within 5 s']), 5000))]);
      const got = answer[0];
      assert.ok(got instanceof Error, String(got));
      assert.deepStrictEqual([got.code, got.message, answer[2]], ['IDENTITY_BUILD_TIMEOUT', NEVER_LISTED, 'index']);
      assert.strictEqual(auth.reloadRefusal(got, answer[2]).code, 'AUTH_RELOAD_INDEX_FAILED');
      assert.strictEqual(told, 1);
      // (the answer, after the deadline: the index has its key)
      const LATE = `k${require('crypto').randomBytes(12).toString('hex')}`;
      assert.ok(typeof(answerLate) === 'function', 'the reload read the provider\'s list');
      assert.strictEqual(identity.lookup(identity.idForKey(LATE)), null, 'premise: not indexed before its answer');
      answerLate(null, [{apiKey: LATE, userName: 'late', isAdmin: false}]);
      const late = identity.lookup(identity.idForKey(LATE));
      assert.ok(late != null && late.userName === 'late', 'a later answer updates the index');
    } finally {
      off();
    }
  });

  // (every failure of the rebuild is the index's own answer, each case
  // CHANGELOG names; a provider whose own reload fails changed nothing:
  // AUTH_RELOAD_INVALID. The timeout's case is the one above.)
  it('in the process: a list that is not one, none, an entry that can\'t be read, the provider\'s own error, or two entries for one id is the index\'s failure; a provider\'s own reload failure is not', async () => {
    const DUP = `k${require('crypto').randomBytes(12).toString('hex')}`;
    const later = (list) => (cb) => setImmediate(() => cb(null, list));
    const cases = [
      ['not a list', later({not: 'a list'}), /not with a list of entries/],
      ['no list', (cb) => setImmediate(() => cb(null)), /not with a list of entries/],
      // (an id with no text: String() of it throws, a TypeError)
      ['an entry that can\'t be read', later([{apiKey: DUP, userName: 'a', id: Object.create(null)}]), /Cannot convert object to primitive value/],
      // (lib/auth's guard answers a provider's failure by the catalogue's text,
      // its own words never said: SYSTEM_ERROR_USERDB_NA)
      ['the provider\'s own error', (cb) => setImmediate(() => cb(new Error('the store is down'))), /^User database unavailable$/],
      ['two entries for one id', later([{apiKey: DUP, userName: 'a'}, {apiKey: DUP, userName: 'b'}]), /yield the same id/]];
    // (the real deadline: the case above set it to pass at once, and none of
    // these may meet it -- each answers by its own failure, never the timer's)
    identity.stateForTests().setClock({now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms)});
    provider.reload = (cb) => cb(null, {ok: true, entries: 1, changed: 0});
    for (const [label, entries, why] of cases) {
      provider.entries = entries;
      const [err, , stage] = await new Promise((resolve) => auth.reloadAuth((...a) => resolve(a)));
      assert.ok(err != null && why.test(err.message), `${label}: ${String(err)}`);
      if (label === 'an entry that can\'t be read') assert.ok(err instanceof TypeError, String(err));
      const refused = auth.reloadRefusal(err, stage);
      assert.deepStrictEqual([refused.code, refused.message.includes(INDEX_FAILED_TEXT), refused.message.includes(err.message)], ['AUTH_RELOAD_INDEX_FAILED', true, true], label);
      assert.ok(!refused.message.includes('the store is down'), label);
      // (an operator's to fix: a clash or a non-list fails alike on every retry)
      assert.strictEqual(refused.retryable, false, label);
    }
    provider.reload = (cb) => cb(Object.assign(new Error('the file is not valid JSON'), {code: 'AUTH_RELOAD_INVALID'}));
    const [failed, , failedStage] = await new Promise((resolve) => auth.reloadAuth((...a) => resolve(a)));
    assert.strictEqual(failedStage, undefined);
    const refused = auth.reloadRefusal(failed, failedStage);
    assert.deepStrictEqual([refused.code, /not valid JSON/.test(refused.message)], ['AUTH_RELOAD_INVALID', true]);
  });

  describe('a server', () => {
    const tmp2 = require('../helpers/test-tmp').forFile(['ch-reload-auth-never-']);
    const PORT2 = testPort(9852);
    const URL2 = `http://127.0.0.1:${PORT2}`;
    let base2 = null;
    let file2 = null;
    let server2 = null;
    const write2 = (aliceDevices) => fs.writeFileSync(file2, JSON.stringify({
      [ADMIN]: {userName: 'admin', devices: ['*'], admin: true},
      [ALICE]: {userName: 'alice', devices: aliceDevices}
    }), {mode: 0o600});
    const invokeAs2 = (key) => request(URL2).post(`/devices/${DEVICE_ID}/invoke-action`).set('X-CH-Key', key)
      .send({serviceID: SERVICE, actionName: 'echo', input: {foo: [{item1: 'x'}], bar: 'y'}}).timeout(15000);
    const toolsOf2 = async (key) => {
      const r = await request(URL2).post('/mcp').set('X-CH-Key', key).set('Accept', 'application/json, text/event-stream')
        .send({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}}).timeout(15000);
      assert.ok(r.body.result != null, JSON.stringify(r.body));
      return r.body.result.tools.map((t) => t.name);
    };
    before(async () => {
      base2 = tmp2.mkdtemp('ch-reload-auth-never-');
      file2 = path.join(base2, 'auth.json');
      write2([]);
      server2 = await startServer(PORT2, ['--workerThread', '--moduleSandbox', 'enforce', '--authoringTools', '--authProvider', 'file', '--authConfigPath', file2,
        '--loadModule', path.join(ROOT, 'pre-installed-packages', 'echo-device-module')],
      {env: {NODE_OPTIONS: `--require ${JSON.stringify(path.join(ROOT, 'test', 'fixtures', 'auth-provider-preload.js'))}`, CH_TEST_PROVIDER: 'reloadnever'}});
    });
    after(() => { stopServer(server2); });
    it('POST /reload-auth and countinghouse_reload_auth answer AUTH_RELOAD_INDEX_FAILED with the deadline\'s reason; the reloaded grants are in force', async () => {
      const ECHO = 'echo_device_echoservice_echo';
      assert.strictEqual((await invokeAs2(ALICE)).body.code, 'MODULE_NOT_LISTED', 'premise: no grant before the reload');
      assert.ok(!(await toolsOf2(ALICE)).includes(ECHO), 'premise: not listed before the reload');
      write2([DEVICE_ID]);
      const r = await request(URL2).post('/reload-auth').set('X-CH-Key', ADMIN).send({}).timeout(15000);
      assert.strictEqual(r.body.code, 'AUTH_RELOAD_INDEX_FAILED', JSON.stringify(r.body));
      assert.ok(JSON.stringify(r.body).includes(INDEX_FAILED_TEXT), JSON.stringify(r.body));
      assert.ok(JSON.stringify(r.body).includes(NEVER_LISTED), JSON.stringify(r.body));
      noKeys(r.body);
      // (the grant the file added is in force, the reload refused all the same:
      // a call it allows answers, and the key's tools/list shows the tool)
      const allowed = await invokeAs2(ALICE);
      assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.body));
      assert.ok((await toolsOf2(ALICE)).includes(ECHO), 'the reloaded grant lists the tool');
      const t = await request(URL2).post('/mcp').set('X-CH-Key', ADMIN).set('Accept', 'application/json, text/event-stream')
        .send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'countinghouse_reload_auth', arguments: {}}}).timeout(15000);
      const res = t.body.result;
      assert.ok(res != null && res.isError === true, JSON.stringify(t.body));
      assert.strictEqual(res._meta['countinghouse/code'], 'AUTH_RELOAD_INDEX_FAILED', JSON.stringify(res));
      assert.ok(JSON.stringify(res).includes(INDEX_FAILED_TEXT), JSON.stringify(res));
      assert.ok(JSON.stringify(res).includes(NEVER_LISTED), JSON.stringify(res));
      noKeys(t.body);
    });
    tmp2.hooks();
  });
  rootPin.hooks();
});

describe('auth 32: the deadline\'s suite leaves the identity as it found it', () => {
  const rootPin = pinRootAuth();
  it('a key\'s id is what it was before that suite', () => {
    assert.strictEqual(require('../../lib/identity').idForKey(PROBE), probedBefore);
  });
  rootPin.hooks();
});

describe('auth 32: providers without a file to re-read', () => {
  const rootPin = pinRootAuth();
  it('CouchDB: a reload empties its cache', (done) => {
    let CouchDBAuthProvider = null;
    try { CouchDBAuthProvider = require('../../lib/couchdb-adapter/couchdb-auth-provider'); } catch (e) { return done(); }
    const fake = {_cache: new Map([['some-key', {ok: true}]])};
    CouchDBAuthProvider.prototype.reload.call(fake, (err, result) => {
      try {
        assert.ifError(err);
        assert.strictEqual(fake._cache.size, 0);
        assert.strictEqual(result.ok, true);
        return done();
      } catch (e) { return done(e); }
    });
  });

  it('sqlite: reads its database on every call, so a reload is a no-op that says so', (done) => {
    const SqliteAuthProvider = require('../../lib/auth/sqlite-provider');
    SqliteAuthProvider.prototype.reload.call({}, (err, result) => {
      try {
        assert.ifError(err);
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.changed, 0);
        assert.match(result.note, /reads its database on every call/);
        return done();
      } catch (e) { return done(e); }
    });
  });
  rootPin.hooks();
});
