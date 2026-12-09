'use strict';
// A scenario whose part could not start yet at the server's start
// (MODULE_START_WAITING: another start held a folder they share past the
// walk's bound) is not dropped by the startup verdict: it is listed, unbound,
// as a scenario loaded after the start whose part is not there yet, and
// bound once the supervisor's retry starts the part.
// In a running server (PORT), under enforce, startup list [wait-b, wait-c,
// wait-p] loaded two at a time: wait-b's walk holds the folder it shares
// with wait-p (the test-only walk hold, lib/fs-broker/index.js
// testWalkHold), so wait-p's walk is cut at WALK_MS (testWalkBoundMs) and
// its start waits; wait-c calls wait-p's ping. The test ends wait-b's hold
// once it reads that wait-p's start waited, and the supervisor's retries of
// wait-p hold their walk until the test lets them go: at the startup
// verdict wait-p is on its way, whatever the timing.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const request = require('supertest');
const {forFile} = require('../helpers/test-tmp');
const {pinRootAuth} = require('../helpers/root-auth');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const PORT = testPort(9867);
// (the walk's bound: wait-p's start is refused after WALK_MS; the holds'
// cap, never reached: each ends on the test's own release file)
const HOLD_MS = 120000;
const WALK_MS = 200;
const SVC = 'waitService';

// A module `name` under `dir`: declaring `shared` writable, or calling
// `calls`; one action, ping (answers pong) or via (calls wait-p's ping)
function writeModule(dir, name, {shared, calls}) {
  fs.mkdirSync(path.join(dir, 'handlers', SVC), {recursive: true});
  const ch = shared != null ? {permissions: {fs: [{path: shared, access: 'rw'}]}} : {calls};
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version: '1.0.0', countinghouse: ch}));
  const a = calls != null ? 'via' : 'ping';
  const action = {name: a, description: `${a} (module-loading 50)`, input: {schema: `/${SVC}/${a}/input`}, output: {schema: `/${SVC}/${a}/output`}};
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name, manufacturer: 'countinghouse-test',
    modelDescription: `${name}: module-loading 50`, serviceList: {[`urn:countinghouse-test:serviceID:${SVC}`]: {actionList: [action]}}}}));
  const out = {type: 'object', properties: {text: {type: 'string'}}, required: ['text']};
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    [SVC]: {[a]: {input: {type: 'object'}, output: out}}}));
  fs.writeFileSync(path.join(dir, 'handlers', SVC, `${a}.js`), calls != null
    ? `module.exports = async (input, ctx) => { const r = await ctx.call(${JSON.stringify(calls[0])}, {}); return {output: {text: r.output.text}}; };\n`
    : "module.exports = async () => ({output: {text: 'pong'}});\n");
  return dir;
}

describe('module-loading 50: a scenario whose part waits at the start is listed, and bound once the part starts', function() {
  const rootPin = pinRootAuth();
  this.timeout(240000);
  const {startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
  const KEY = ['module', 'loading', '50'].join('-');
  // (outside the runtime's own tree and outside /tmp, as module-loading 49)
  const tmp = forFile(['.ch-ml50-'], {base: os.homedir()});
  let server = null;
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  it('the walk hold is never read without the test suite\'s own variable, takes only a whole number of ms, holds only the modules named, each until its own release file', () => {
    const {testWalkHold} = require('../../lib/fs-broker');
    const MARK = {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1'};
    const rel = path.join(os.homedir(), 'release');
    const HOLD = {COUNTINGHOUSE_TEST_WALK_HOLD_MS: '1000', COUNTINGHOUSE_TEST_WALK_HOLD_MODULE: 'wait-b,wait-p', COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE: rel};
    // (without the flag: the hold's variables are not even read)
    const read = [];
    const env = new Proxy(Object.assign({}, HOLD), {get: (t, k) => { read.push(k); return t[k]; }});
    assert.strictEqual(testWalkHold(env, 'wait-b'), null);
    assert.ok(!read.some((k) => /WALK_HOLD/.test(String(k))), read.join(' '));
    assert.deepStrictEqual(testWalkHold(Object.assign({}, HOLD, MARK), 'wait-b'), {ms: 1000, release: path.join(rel, 'wait-b')});
    assert.deepStrictEqual(testWalkHold(Object.assign({}, HOLD, MARK), 'wait-p'), {ms: 1000, release: path.join(rel, 'wait-p')});
    assert.strictEqual(testWalkHold(Object.assign({}, HOLD, MARK), 'wait'), null);
    assert.strictEqual(testWalkHold(Object.assign({}, HOLD, MARK), 'wait-c'), null);
    assert.strictEqual(testWalkHold(Object.assign({}, HOLD, MARK), undefined), null);
    assert.strictEqual(testWalkHold(Object.assign({}, HOLD, {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: 'yes'}), 'wait-b'), null);
    for (const v of ['', 'x', '-1', '0', '1.5', 'Infinity']) {
      assert.strictEqual(testWalkHold(Object.assign({}, HOLD, MARK, {COUNTINGHOUSE_TEST_WALK_HOLD_MS: v}), 'wait-b'), null, v);
    }
    // (no release directory, or one not absolute: held the cap, as before)
    for (const r of [undefined, 'release']) {
      assert.deepStrictEqual(testWalkHold(Object.assign({}, HOLD, MARK, {COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE: r}), 'wait-b'), {ms: 1000, release: null}, String(r));
    }
  });

  // A start with wait-b holding the folder wait-p shares, and `scenarios`
  // ({name: [addresses]}) loaded between them (so wait-p's walk starts once
  // a load has finished, wait-b's walk under way). wait-b's hold ends once
  // the server says wait-p's start waited; the retries of wait-p hold until
  // release(). Read from the server's own lines: the hold ran, and wait-p's
  // start waited before the server was ready.
  // -> {home, p (wait-p's folder), release}; `server` set
  async function startHeld(scenarios) {
    const home = tmp.mkdtemp('.ch-ml50-');
    const shared = path.join(home, 'shared');
    fs.mkdirSync(shared);
    const rel = path.join(home, 'release');
    fs.mkdirSync(rel);
    const m = (n, o) => writeModule(path.join(home, 'modules', n), n, o);
    const dirs = [m('wait-b', {shared})].concat(Object.keys(scenarios).map((n) => m(n, {calls: scenarios[n]})), [m('wait-p', {shared})]);
    // (under enforce a declaration is granted only by the operator's policy)
    const policy = path.join(home, 'policy.json');
    const names = ['wait-b', 'wait-p', 'wait-d'].concat(Object.keys(scenarios));
    fs.writeFileSync(policy, JSON.stringify({modules: Object.fromEntries(names.map((n) => [n, {approve: 'as-declared'}]))}));
    let waited = false;
    const onOutput = (s) => {
      if (waited || !/module sandbox: wait-p could not start yet/.test(s.output)) return;
      waited = true;
      fs.writeFileSync(path.join(rel, 'wait-b'), '');
    };
    server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', 'enforce', '--modulePolicy', policy,
      '--moduleDataPath', path.join(home, 'store')].concat(...dirs.map((d) => ['--loadModule', d])),
    {onOutput, cwd: home, env: {COUNTINGHOUSE_TEST_STARTUP_LIMIT: '2', COUNTINGHOUSE_TEST_WALK_BOUND_MS: String(WALK_MS),
      COUNTINGHOUSE_TEST_WALK_HOLD_MS: String(HOLD_MS), COUNTINGHOUSE_TEST_WALK_HOLD_MODULE: 'wait-b,wait-p', COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE: rel}});
    const before = server.output.slice(0, server.output.indexOf('countinghouse ready'));
    assert.ok(/test hook: wait-b's walk holds its folders until/.test(before), `the hold ran\n${before.slice(-3000)}`);
    assert.ok(/module sandbox: wait-p could not start yet/.test(before), `wait-p's start waited\n${before.slice(-3000)}`);
    return {home, p: dirs[dirs.length - 1], release: () => fs.writeFileSync(path.join(rel, 'wait-p'), '')};
  }
  const state = () => server.output.split('\n').filter((l) => /"level":(40|50)|wait-/.test(l)).slice(-30).join('\n');
  const toolNames = () => new Promise((resolve, reject) => request(`http://127.0.0.1:${PORT}`).post('/mcp').set('X-CH-Key', KEY)
    .set('Accept', 'application/json, text/event-stream').send({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}})
    .end((err, res) => (err ? reject(err) : resolve(res.body.result.tools.map((t) => t.name)))));
  const pong = (a) => a != null && a.isError === false && toolOutput(a).text === 'pong';

  it('a scenario whose part waits: listed, its hop refused as a scenario loaded later whose part is not there; bound once the part starts', async function() {
    if (process.platform === 'win32') return this.skip();
    const {home, release} = await startHeld({'wait-c': [`wait-p/${SVC}.ping`]});
    assert.ok((await toolNames()).includes('wait_c_waitservice_via'), `wait-c listed while wait-p waits\n${state()}`);
    // the refusal is the one a scenario loaded after the start gets for a part not there: wait-d, by the same address
    const d = writeModule(path.join(home, 'modules', 'wait-d'), 'wait-d', {calls: [`wait-p/${SVC}.ping`]});
    const loaded = await post(PORT, KEY, '/load-module', {path: d});
    assert.strictEqual(loaded.status, 200, JSON.stringify(loaded.body));
    const c = await mcpCall(PORT, KEY, 'wait_c_waitservice_via', {});
    const dd = await mcpCall(PORT, KEY, 'wait_d_waitservice_via', {});
    assert.ok(c != null && c.isError === true, JSON.stringify(c));
    const as = (a, name) => JSON.stringify(a).split(name).join('<module>');
    assert.strictEqual(as(c, 'wait-c'), as(dd, 'wait-d'));
    // no operator action: let go, the supervisor's retry starts wait-p, and wait-c's hop answers
    release();
    await waitFor(async () => pong(await mcpCall(PORT, KEY, 'wait_p_waitservice_ping', {}, {allowUnknownTool: true})), 60000, 'wait-p\'s tool answers', state);
    let last = null;
    await waitFor(async () => pong(last = await mcpCall(PORT, KEY, 'wait_c_waitservice_via', {}, {allowUnknownTool: true})), 20000,
      'wait-c\'s hop answers', async () => `${JSON.stringify(last)}\n${state()}`);
  });

  it('a scenario that also calls a module never loaded: dropped at the start, as before, and not back once the part starts', async function() {
    if (process.platform === 'win32') return this.skip();
    const {release} = await startHeld({'wait-e': [`wait-p/${SVC}.ping`, `wait-q/${SVC}.ping`]});
    assert.ok(!(await toolNames()).includes('wait_e_waitservice_via'), `wait-e not listed\n${state()}`);
    release();
    await waitFor(async () => pong(await mcpCall(PORT, KEY, 'wait_p_waitservice_ping', {}, {allowUnknownTool: true})), 60000, 'wait-p\'s tool answers', state);
    assert.ok(!(await toolNames()).includes('wait_e_waitservice_via'), `wait-e still not listed\n${state()}`);
  });

  it('a scenario whose part the supervisor gives up on: listed while it waits, then dropped', async function() {
    if (process.platform === 'win32') return this.skip();
    const {p, release} = await startHeld({'wait-c': [`wait-p/${SVC}.ping`]});
    assert.ok((await toolNames()).includes('wait_c_waitservice_via'), `wait-c listed while wait-p waits\n${state()}`);
    // wait-p can no longer start: each retry fails, and the supervisor suspends it after repeated exits; then wait-c's
    // verdict line for wait-p is logged again, as at the start: one line for one cause, no new text
    const verdictLine = /declares \\?"wait-p\/waitService\.ping\\?" in .*package\.json, but module \\?"wait-p\\?" is not loaded/;
    assert.ok(verdictLine.test(server.output), `the start's verdict line\n${state()}`);
    fs.writeFileSync(path.join(p, 'api.json'), '{');
    release();
    await waitFor(async () => /module sandbox: wait-p suspended/.test(server.output), 90000, 'wait-p suspended', state);
    await waitFor(async () => !(await toolNames()).includes('wait_c_waitservice_via'), 20000, 'wait-c dropped', state);
    const after = server.output.slice(server.output.search(/module sandbox: wait-p suspended/));
    assert.ok(verdictLine.test(after), `the verdict's line for wait-p, after it was given up on\n${state()}`);
    // (wait-c gone is what proves the drop ran: after the start no pass drops a device, a re-verification keeps it listed)
    const c = await mcpCall(PORT, KEY, 'wait_c_waitservice_via', {}, {allowUnknownTool: true});
    assert.ok(/unknown tool/.test(JSON.stringify(c)), JSON.stringify(c));
  });

  it('a scenario whose part the operator unloads while it waits: dropped then', async function() {
    if (process.platform === 'win32') return this.skip();
    await startHeld({'wait-c': [`wait-p/${SVC}.ping`]});
    assert.ok((await toolNames()).includes('wait_c_waitservice_via'), `wait-c listed while wait-p waits\n${state()}`);
    const unloaded = await post(PORT, KEY, '/unload-module', {name: 'wait-p'});
    assert.strictEqual(unloaded.status, 200, JSON.stringify(unloaded.body));
    assert.ok(!(await toolNames()).includes('wait_c_waitservice_via'), `wait-c dropped\n${state()}`);
    const c = await mcpCall(PORT, KEY, 'wait_c_waitservice_via', {}, {allowUnknownTool: true});
    assert.ok(/unknown tool/.test(JSON.stringify(c)), JSON.stringify(c));
  });
  tmp.hooks();
  rootPin.hooks();
});
