// Lean worker step 3 (the reviewer, on #184's loadFile finding): the lean
// worker requires a module's handler files through the file broker's /app
// specifier (lib/lean-dispatcher.js), with the lockdown in force, under
// --moduleSandbox enforce. A handler that requires a built-in the lockdown
// refuses, or a file outside its module, is refused, whether it does so
// when called or while its file is required at the load.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {deviceIDForName} = require('../../lib/call-address');

const PORT = testPort(9751);
const KEY = 'sandbox-46-key';
const PROBE = 'lean-lockdown-probe';
const SERVICE = 'urn:countinghouse-test:serviceID:probeService';
const TAG = /\(countinghouse module sandbox\)/;

describe('sandbox 48: a lean worker\'s handlers are under the lockdown (enforce)', function() {
  this.timeout(120000);
  let server = null;
  let base = null;
  // two copies of lean-lockdown-load whose handler file stops its load:
  // [name, the file's head, the load as main names it]; loaded at the start
  // too, where the start's list logs each failure
  const ODD = 'String.fromCharCode(10) + String.fromCharCode(0x202e) + \'Z\'.repeat(600)';
  const STOPPED = [
    ['lean-load-text', `throw new TypeError('sb48-own-text' + ${ODD});`, 'handlers/loadService/ping.js: its load stopped (TypeError)'],
    ['lean-load-code', `RegExp.prototype.test = function() { return true; };\nthrow {code: 'sb48-own-text' + ${ODD}};`, 'handlers/loadService/ping.js: its load stopped (no error code)'],
    ['lean-load-none', 'throw null;', 'handlers/loadService/ping.js: its load stopped (no error code)'],
    ['lean-load-coded', 'throw Object.assign(new Error(\'sb48-own-text\'), {code: \'EACCES\'});', 'handlers/loadService/ping.js: its load stopped (EACCES)']];
  const stoppedModule = (name, head) => {
    const dir = path.join(base, name);
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'lean-lockdown-load'), dir, {recursive: true});
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(Object.assign(pkg, {name})));
    fs.writeFileSync(path.join(dir, 'handlers', 'loadService', 'ping.js'), `${head}\nmodule.exports = async () => ({output: {}});\n`);
    return dir;
  };
  // a copy whose handler files don't match its api.json (one more file)
  const MISMATCHED = 'lean-load-mismatch';
  const HINT = 'handler map (from handlers/ directory) does not match api.json; `countinghouse-validate`, run on the module\'s folder, lists the handler files that don\'t match';
  before(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-lean-46-'));
    const atStart = [];
    for (const [name, head] of STOPPED) atStart.push('--loadModule', stoppedModule(name, head));
    const mismatched = stoppedModule(MISMATCHED, '');
    fs.writeFileSync(path.join(mismatched, 'handlers', 'loadService', 'extra.js'), 'module.exports = async () => ({output: {}});\n');
    atStart.push('--loadModule', mismatched);
    server = await startServer(PORT, ['--debug', '--debugKey', KEY, '--workerThread', '--moduleSandbox', 'enforce',
      '--moduleDataPath', path.join(base, 'store'), ...atStart]);
    const loaded = await post(PORT, KEY, '/load-module', {path: path.join(ROOT, 'test', 'fixtures', PROBE), name: PROBE});
    assert.strictEqual(loaded.status, 200, JSON.stringify(loaded.body));
    const attach = await post(PORT, KEY, '/load-module', {path: path.join(ROOT, 'test', 'fixtures', 'lean-attach-probe'), name: 'lean-attach-probe'});
    assert.strictEqual(attach.status, 200, JSON.stringify(attach.body));
  });
  after(() => {
    stopServer(server);
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
  });

  const call = async (actionName, input) => {
    const r = await post(PORT, KEY, `/devices/${deviceIDForName(PROBE)}/invoke-action`, {serviceID: SERVICE, actionName, input});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body.output;
  };

  it('a built-in the lockdown refuses, required by a handler when called: refused', async () => {
    const out = await call('builtin', {});
    assert.strictEqual(out.outcome, 'error', JSON.stringify(out));
    assert.strictEqual(out.code, 'MODULE_NOT_FOUND', JSON.stringify(out));
    assert.match(out.message, TAG);
  });

  // Refused by whichever layer meets it first: the file broker, which under
  // enforce shows the module nothing outside its grant (Node's own "Cannot
  // find module"), or the lockdown's require boundary (tagged). Under audit
  // the same require loads the file.
  it('a file outside the module, required by a handler when called: refused', async () => {
    const outside = path.join(ROOT, 'lib', 'call-address.js');
    const out = await call('outside', {path: outside});
    assert.strictEqual(out.outcome, 'error', JSON.stringify(out));
    assert.strictEqual(out.code, 'MODULE_NOT_FOUND', JSON.stringify(out));
    assert.ok(TAG.test(out.message) || out.message.startsWith(`Cannot find module '${outside}'`), JSON.stringify(out));
  });

  // The high review of #177: the implementation's own requests go through
  // the module's CHUtil.request as the lockdown wrapped it.
  it('CHUtil.invokeAction to a host with no grant: refused ERR_ACCESS_DENIED, and recorded', async () => {
    const mark = server.output.length;
    const out = await call('invokeaction', {url: 'http://127.0.0.1:9'});
    assert.strictEqual(out.outcome, 'error', JSON.stringify(out));
    assert.strictEqual(out.code, 'ERR_ACCESS_DENIED', JSON.stringify(out));
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    await waitFor(() => /lean-lockdown-probe violation net 127\.0\.0\.1:9/.test(server.output.slice(mark)), 10000, 'the violation line',
      () => server.output.slice(mark).slice(-2000));
  });

  it('CHUtil.recordUsage, its implementation loaded on first use under the lockdown: answers', async () => {
    const out = await call('recordusage', {});
    assert.deepStrictEqual(out, {outcome: 'ok', tool: 'tool'});
  });

  // #177's re-review, item 2, as PR-c leaves it: the facade attaches
  // countinghouse-util at the worker's boot, before any module code, so
  // module code that reaches it through chutil-facade's module object
  // (require.cache: spec section 3's residual) can no longer attach it
  // itself; a request through it goes the runtime's own checked route, and
  // the lockdown refuses it. (That an attach with no route refuses every
  // request is the server-free case below.)
  it('countinghouse-util is out of module code\'s reach: no module object of the runtime\'s in require.cache to attach it through (#194\'s PR 2)', async () => {
    const mark = server.output.length;
    const r = await post(PORT, KEY, `/devices/${deviceIDForName('lean-attach-probe')}/invoke-action`,
      {serviceID: 'urn:countinghouse-test:serviceID:attachService', actionName: 'attach', input: {url: 'http://127.0.0.1:9'}});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const out = r.body.output;
    // (since #194's PR 2 the route itself is gone: the runtime's entries are
    // out of require.cache, so module code never reaches the facade's
    // module object to attach countinghouse-util through)
    assert.strictEqual(out.facadeInCache, false, JSON.stringify(out));
  });

  it('a handler file that requires a refused built-in while it loads: the load fails, naming the file and the error\'s code', async () => {
    const r = await post(PORT, KEY, '/load-module', {path: path.join(ROOT, 'test', 'fixtures', 'lean-lockdown-load'), name: 'lean-lockdown-load'});
    assert.notStrictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.code, 'LOAD_MODULE_FAIL', JSON.stringify(r.body));
    assert.match(r.body.message, /^Module load failed: lean-lockdown-load handlers\/loadService\/ping\.js: its load stopped \([A-Za-z0-9_]{1,40}\)$/);
  });

  // A worker's load error is named by its code, in the start's log and in
  // the answer, under --debug too (that is --no-workerThread's alone), never
  // by a handler file's own text.
  it('a worker\'s load error is named by its code, in the log and the answer', async () => {
    for (const [name, , line] of STOPPED) {
      // (the start's list loads it as the server starts: its line is waited for, with a bound)
      await waitFor(() => server.output.includes(`Module load failed: ${name} `), 10000, `${name}: logged`, () => server.output.slice(-2000));
      // (main's own line; one tagged "module" is the module's worker's own log, which says what its code says)
      const said = server.output.split('\n').filter((l) => l.includes(`Module load failed: ${name} `) && !l.includes('"module":'));
      assert.ok(said.length === 1 && said[0].includes(`"Module load failed: ${name} ${line}"`), said.join('\n'));
      const r = await post(PORT, KEY, '/load-module', {path: path.join(base, name), name});
      assert.strictEqual(r.body.code, 'LOAD_MODULE_FAIL', JSON.stringify(r.body));
      assert.strictEqual(r.body.message, `Module load failed: ${name} ${line}`);
    }
    const mains = server.output.split('\n').filter((l) => !l.includes('"module":'));
    assert.ok(!mains.some((l) => l.includes('sb48-own-text')), mains.slice(-20).join('\n'));
    assert.ok(!server.output.includes('its load\'s error said'), server.output.slice(-3000));
  });

  it('a worker\'s handler-mismatch refusal keeps its code, and points to countinghouse-validate', async () => {
    const line = `Handler map does not match api.json: ${MISMATCHED} ${HINT}`;
    await waitFor(() => server.output.includes(`api.json: ${MISMATCHED} handler map`), 10000, `${MISMATCHED}: logged`, () => server.output.slice(-2000));
    const said = server.output.split('\n').filter((l) => l.includes(`api.json: ${MISMATCHED} handler map`) && !l.includes('"module":'));
    assert.ok(said.length === 1 && said[0].includes(JSON.stringify(line)), said.join('\n'));
    const r = await post(PORT, KEY, '/load-module', {path: path.join(base, MISMATCHED), name: MISMATCHED});
    assert.strictEqual(r.body.code, 'MODULE_HANDLER_MISMATCH', JSON.stringify(r.body));
    assert.strictEqual(r.body.message, line);
  });
});

// The guarantee module code meets if it attaches countinghouse-util before
// any facade has (a worker with no facade, as no lean worker is since PR-c):
// it gets nothing back, and with no route a request is refused, never sent
// unchecked (#177's re-review, item 2). Server-free: a worker thread of its own.
describe('sandbox 48: countinghouse-util attached with no route, in a worker', function() {
  this.timeout(30000);
  it('an attach with outbound null hands back nothing, and every request is refused ERR_ACCESS_DENIED, no checked route', async () => {
    const {Worker} = require('worker_threads');
    const code = `
      const {parentPort, workerData} = require('worker_threads');
      const path = require('path');
      require(path.join(workerData.LIB, 'cli-options')).setOptions({workerThread: false});
      const util = require(path.join(workerData.LIB, 'countinghouse-util'));
      const handed = util.__attach({dm: null, ci: null, redis: null, outbound: null});
      let again = null;
      try { util.__attach({dm: null, ci: null, redis: null, outbound: () => {}}); } catch (e) { again = e.message; }
      util.request({url: 'http://127.0.0.1:9', timeout: 1000}, (err) => parentPort.postMessage({handed: typeof(handed), again,
        code: err != null ? err.code : null, message: err != null ? err.message : null}));
    `;
    const got = await new Promise((resolve, reject) => {
      const w = new Worker(code, {eval: true, workerData: {LIB: path.join(ROOT, 'lib')}});
      w.once('message', (m) => { w.terminate(); resolve(m); });
      w.once('error', reject);
    });
    assert.deepStrictEqual([got.handed, got.code], ['undefined', 'ERR_ACCESS_DENIED'], JSON.stringify(got));
    assert.match(got.message, /no checked route/);
    assert.match(String(got.again), /already attached/, 'a second attach, with a route, is refused');
  });
});
