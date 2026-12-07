'use strict';
// A first load refused under enforce because its walk could not take a
// shared folder in time (MODULE_START_WAITING: another module's call still
// running there) comes back by itself once that call returns: the
// supervisor tries it again, the module starts, and its tool answers --
// so its device resolves to it again after the wait took it out of the
// device index (lib/module-manager.js startWaiting).
// In a running server (PORT): module hold-z's tool writes a new file in
// the folder both modules declare, its write held by the test-only broker
// delay (lib/fs-broker/broker.js testDelayMs), so the call holds the
// folder; hold-x is loaded meanwhile, its walk's bound made short by the
// test-only walk bound (lib/fs-broker/index.js testWalkBoundMs), so the
// load is refused well inside the hold, never on a margin.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {forFile} = require('../helpers/test-tmp');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const PORT = testPort(9866);
// (the held write's delay and the walk's bound: the load is cut after
// WALK_MS, its call still held for most of HOLD_MS)
const HOLD_MS = 20000;
const WALK_MS = 1000;

// A module `name` under `dir` declaring `shared` writable, with one action:
// hold (writes a new file in shared, held by the broker delay) or ping
function writeModule(dir, name, shared) {
  const svc = 'holdService';
  fs.mkdirSync(path.join(dir, 'handlers', svc), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version: '1.0.0',
    countinghouse: {permissions: {fs: [{path: shared, access: 'rw'}]}}}));
  const action = (a) => ({name: a, description: `${a} (module-loading 49)`, input: {schema: `/${svc}/${a}/input`}, output: {schema: `/${svc}/${a}/output`}});
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name, manufacturer: 'countinghouse-test',
    modelDescription: `${name}: module-loading 49`, serviceList: {[`urn:countinghouse-test:serviceID:${svc}`]: {actionList: [action('hold'), action('ping')]}}}}));
  const out = {type: 'object', properties: {text: {type: 'string'}}, required: ['text']};
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    [svc]: {hold: {input: {type: 'object'}, output: out}, ping: {input: {type: 'object'}, output: out}}}));
  fs.writeFileSync(path.join(dir, 'handlers', svc, 'hold.js'),
    `module.exports = async () => { require('fs').writeFileSync(${JSON.stringify(path.join(shared, 'held'))}, 'x'); return {output: {text: 'written'}}; };\n`);
  fs.writeFileSync(path.join(dir, 'handlers', svc, 'ping.js'), "module.exports = async () => ({output: {text: 'pong'}});\n");
  return dir;
}

describe('module-loading 49: a first load refused while a shared folder is held comes back by itself once the call returns', function() {
  this.timeout(180000);
  const {startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
  const KEY = ['module', 'loading', '49'].join('-');
  // (outside the runtime's own tree, whose folders no module may declare,
  // and outside /tmp, a module's virtual one: as fs-broker 09's outside path;
  // removed when the describe ends, failed or not)
  const tmp = forFile(['.ch-ml49-'], {base: os.homedir()});
  let server = null;
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  it('the walk bound hook is ignored without the test suite\'s own variable, and takes only a whole number of ms', () => {
    const {testWalkBoundMs} = require('../../lib/fs-broker');
    const MARK = {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1'};
    assert.strictEqual(testWalkBoundMs({COUNTINGHOUSE_TEST_WALK_BOUND_MS: '1000'}), null);
    assert.strictEqual(testWalkBoundMs(Object.assign({COUNTINGHOUSE_TEST_WALK_BOUND_MS: '1000'}, MARK)), 1000);
    for (const v of ['', 'x', '-1', '1.5', 'Infinity']) assert.strictEqual(testWalkBoundMs(Object.assign({COUNTINGHOUSE_TEST_WALK_BOUND_MS: v}, MARK)), null, v);
    assert.strictEqual(testWalkBoundMs(MARK), null);
    // (never past the stuck-host rule's own bound: the variable can only cut a walk sooner)
    const {IDLE_BOUND_MS} = require('../../lib/module-lifecycle');
    assert.strictEqual(testWalkBoundMs(Object.assign({COUNTINGHOUSE_TEST_WALK_BOUND_MS: String(IDLE_BOUND_MS * 10)}, MARK)), IDLE_BOUND_MS);
  });

  it('refused with MODULE_START_WAITING first; then, with no operator action, its tool answers', async function() {
    if (process.platform === 'win32') return this.skip();
    const home = tmp.mkdtemp('.ch-ml49-');
    const shared = path.join(home, 'shared');
    fs.mkdirSync(shared);
    const z = writeModule(path.join(home, 'modules', 'hold-z'), 'hold-z', shared);
    const x = writeModule(path.join(home, 'modules', 'hold-x'), 'hold-x', shared);
    // (under enforce a declaration is granted only by the operator's policy)
    const policy = path.join(home, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({modules: {'hold-z': {approve: 'as-declared'}, 'hold-x': {approve: 'as-declared'}}}));
    server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', 'enforce', '--modulePolicy', policy,
      '--moduleDataPath', path.join(home, 'store'), '--loadModule', z],
    {env: {COUNTINGHOUSE_TEST_BROKER_DELAY_MS: String(HOLD_MS), COUNTINGHOUSE_TEST_WALK_BOUND_MS: String(WALK_MS)}});
    // hold-z's call holds the folder: its file is made at once, its write held
    let heldAnswered = false;
    const holding = mcpCall(PORT, KEY, 'hold_z_holdservice_hold', {}).catch((e) => e).then((a) => { heldAnswered = true; return a; });
    // (on a timeout: hold-z's answer, if any, and the server's last lines)
    const state = async () => `${JSON.stringify(await Promise.race([holding, new Promise((r) => setTimeout(() => r('no answer yet'), 10))]))}\n${server.output.split('\n').filter((l) => /"level":(40|50)|hold-/.test(l)).slice(-30).join('\n')}`;
    await waitFor(async () => fs.existsSync(path.join(shared, 'held')), 20000, 'hold-z\'s write under way', state);
    const r = await post(PORT, KEY, '/load-module', {path: x});
    // the refusal happened (the path under test ran), inside the hold: hold-z's call still running
    assert.ok(!heldAnswered, 'the load answered only after hold-z\'s call returned');
    assert.ok(JSON.stringify(r.body).includes('MODULE_START_WAITING'), `${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(/module sandbox: hold-x could not start yet; trying again in [0-9]+ ms/.test(server.output), 'the supervisor took the retry');
    // while it waits, answered as a module never hosted: its tool as an
    // unknown tool (by the name of one that never existed), and REST as a
    // device never hosted (a name no module declares), byte for byte. Read
    // between the supervisor's retries: a retry's spawn holds the module's
    // device ID while it walks (as any spawn does), so the answers are taken
    // with no retry under way, by the server's own lines (one "restarting
    // after" per retry started, one "could not start yet" for the load and
    // for each retry refused), and taken again if one started meanwhile.
    const unknownAs = (a, name) => JSON.stringify(a).split(name).join('<tool>');
    const {deviceIDForName} = require('../../lib/call-address');
    const invoke = {serviceID: 'urn:countinghouse-test:serviceID:holdService', actionName: 'ping', input: {}};
    const lines = (re) => server.output.split('\n').filter((l) => re.test(l)).length;
    const retries = () => ({started: lines(/module sandbox: hold-x restarting after/), refused: lines(/module sandbox: hold-x could not start yet/) - 1});
    let read = null;
    await waitFor(async () => {
      const before = retries();
      if (before.started !== before.refused) return false;
      const answers = {
        waitingTool: await mcpCall(PORT, KEY, 'hold_x_holdservice_ping', {}, {allowUnknownTool: true}),
        neverTool: await mcpCall(PORT, KEY, 'hold_never_holdservice_ping', {}, {allowUnknownTool: true}),
        waitingRest: await post(PORT, KEY, `/devices/${deviceIDForName('hold-x')}/invoke-action`, invoke),
        neverRest: await post(PORT, KEY, `/devices/${deviceIDForName('hold-never')}/invoke-action`, invoke)
      };
      const after = retries();
      if (after.started !== before.started || after.refused !== before.refused) return false;
      read = answers;
      return true;
    }, HOLD_MS, 'the waiting answers read with no retry under way', state);
    assert.ok(/unknown tool/.test(JSON.stringify(read.neverTool)), JSON.stringify(read.neverTool));
    assert.strictEqual(unknownAs(read.waitingTool, 'hold_x_holdservice_ping'), unknownAs(read.neverTool, 'hold_never_holdservice_ping'));
    assert.strictEqual(read.neverRest.status, 404, JSON.stringify(read.neverRest));
    assert.deepStrictEqual(read.waitingRest, read.neverRest);
    // (all inside the hold: hold-z's call still running, so no retry has started it)
    assert.ok(!heldAnswered, 'hold-z\'s call returned before the waiting answers were read');
    // no operator action: once hold-z's call returns, the retry starts it and its tool answers
    await waitFor(async () => {
      // (unknown until it starts: listed for nothing while a first load waits)
      const a = await mcpCall(PORT, KEY, 'hold_x_holdservice_ping', {}, {allowUnknownTool: true});
      return a != null && a.isError === false && toolOutput(a).text === 'pong';
    }, HOLD_MS + 60000, 'hold-x\'s tool answers');
    const held = await holding;
    assert.ok(held != null && held.isError === false && toolOutput(held).text === 'written', JSON.stringify(held));
  });
  tmp.hooks();
});
