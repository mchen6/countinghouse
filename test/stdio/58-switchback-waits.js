'use strict';
// A failed reload whose switch-back waits for a folder another module's call
// holds (MODULE_START_WAITING) puts the module back on its way, never
// uncertain: the reload answers its own refusal, the supervisor starts the
// old version again from the record that start made, and once the call
// returns the module serves at its old version with no operator action; a
// later reload is not refused for it.
// Spawned, under --moduleSandbox enforce: ch-hold-b's call writes a new file
// in the folder it and ch-step-x 1.0.0 both declare, its write held by the
// test-only broker delay (lib/fs-broker/broker.js testDelayMs), so the call
// holds the folder; the reload switches ch-step-x to a 2.0.0 that fails to
// load, and its switch-back to 1.0.0 walks that folder, its walk's bound made
// short by the test-only walk bound (lib/fs-broker/index.js testWalkBoundMs),
// so the switch-back waits well inside the hold. Under audit the same
// switch-back's walk goes on once the call returns: no start waits.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startStdio, INITIALIZE} = require('../helpers/stdio-client');
const {toolOutput} = require('../helpers/tool-result');
const {forFile} = require('../helpers/test-tmp');

// (the held write's delay and the walk's bound: the switch-back is cut after
// WALK_MS, the call still held for most of HOLD_MS)
const HOLD_MS = 20000;
const WALK_MS = 1000;
// (the runtime's request limit, past the hold: the held call itself answers)
const REQUEST_S = HOLD_MS / 1000 + 20;
const SVC = (s) => `urn:countinghouse-test:serviceID:${s}`;

// a module: its actions' sources by name (none written: one that fails to load)
function writeModule(dir, {name, version = '1.0.0', role, calls, service, actions, shared = null, broken = false}) {
  fs.mkdirSync(path.join(dir, 'handlers', service), {recursive: true});
  const ch = {role};
  if (calls != null) ch.calls = calls;
  if (shared != null) ch.permissions = {fs: [{path: shared, access: 'rw'}]};
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version, countinghouse: ch}));
  const actionList = Object.keys(actions).map((a) => ({name: a, description: `${a} of ${name}`,
    input: {schema: `/${service}/${a}/input`}, output: {schema: `/${service}/${a}/output`}}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name.replace(/^@[^/]+\//, ''), manufacturer: 't', modelDescription: name,
    serviceList: {[SVC(service)]: {actionList}}}}));
  const schemas = {};
  for (const a of Object.keys(actions)) schemas[a] = {input: {type: 'object'}, output: {type: 'object'}};
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({[service]: schemas}));
  if (!broken) for (const [a, src] of Object.entries(actions)) fs.writeFileSync(path.join(dir, 'handlers', service, `${a}.js`), src);
  return dir;
}

describe('stdio 58: a failed reload\'s switch-back that waits for a folder is on its way back, never uncertain', function() {
  this.timeout(180000);
  // (outside the runtime's own tree, whose folders no module may declare,
  // and outside /tmp, a module's virtual one: as module-loading 49; removed
  // when the describe ends, failed or not)
  const tmp = forFile(['.ch-stdio-58-'], {base: os.homedir()});
  const X = '@t/ch-step-x';
  const S = '@t/ch-pack-s';
  const B = '@t/ch-hold-b';
  let io = null;
  let nextId = 100;
  const call = (name) => io.request({jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {name, arguments: {}}}, 60000);
  afterEach(async () => {
    if (io != null && io.child.exitCode == null) { io.child.kill(); await io.exited; }
    io = null;
  });

  for (const mode of ['enforce', 'audit']) {
    it(mode === 'enforce' ? 'enforce: the reload answers its own refusal; meanwhile the part answers MODULE_RESTARTING; once the call returns it serves at its old version by itself, and a later reload runs'
      : 'audit: the switch-back\'s start goes on once the call returns, never waiting: the reload answers its own refusal, and the part serves at its old version', async function() {
      if (process.platform === 'win32') return this.skip();
      const home = tmp.mkdtemp('.ch-stdio-58-');
      const store = path.join(home, 'module-store');
      const shared = path.join(home, 'shared');
      fs.mkdirSync(shared);
      const at = (name, v) => path.join(store, ...name.split('/'), v);
      const RUN = 'module.exports = async () => ({output: {v: \'ch-step-x@1.0.0\'}});\n';
      writeModule(at(X, '1.0.0'), {name: X, role: 'part', service: 'stepService', shared, actions: {ch_step_x_run: RUN}});
      writeModule(at(X, '2.0.0'), {name: X, version: '2.0.0', role: 'part', service: 'stepService', broken: true, actions: {ch_step_x_run: RUN}});
      writeModule(at(S, '1.0.0'), {name: S, role: 'scenario', calls: ['ch-step-x/stepService.ch_step_x_run'], service: 'packService', actions: {t_ch_pack_s:
        `module.exports = async (input, ctx) => {
          try { return {output: {got: (await ctx.call('ch-step-x/stepService.ch_step_x_run', {})).output.v}}; } catch (e) { return {output: {got: 'code:' + e.code}}; }
        };\n`}});
      writeModule(at(B, '1.0.0'), {name: B, role: 'scenario', service: 'holdService', shared, actions: {t_ch_hold_b:
        `module.exports = async () => { require('fs').writeFileSync(${JSON.stringify(path.join(shared, 'held'))}, 'x'); return {output: {written: true}}; };\n`}});
      // (under enforce a declaration is granted only by the operator's policy)
      const policy = path.join(home, 'policy.json');
      fs.writeFileSync(policy, JSON.stringify({modules: {[X]: {approve: 'as-declared'}, [B]: {approve: 'as-declared'}}}));
      io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
        '--moduleDataPath', path.join(home, 'module_data'), '--controlChannel', 'ipc', '--modulesRoot', store, '--requestTimeout', String(REQUEST_S),
        '--moduleSandbox', mode, '--modulePolicy', policy],
      {ipc: true, env: {COUNTINGHOUSE_TEST_BROKER_DELAY_MS: String(HOLD_MS), COUNTINGHOUSE_TEST_WALK_BOUND_MS: String(WALK_MS)}});
      const init = await io.request(INITIALIZE, 30000);
      assert.ok(init.result != null, JSON.stringify(init));
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const tail = () => io.err.split('\n').filter((l) => /ch-step-x|ch-pack-s|"level":(40|50)/.test(l)).slice(-30).join('\n');
      for (const [name, dirs] of [[S, {[S]: at(S, '1.0.0'), [X]: at(X, '1.0.0')}], [B, {[B]: at(B, '1.0.0')}]]) {
        const r = await io.control({type: 'load', name, dirs});
        assert.strictEqual(r.ok, true, `${name}: ${JSON.stringify(r)}\n${tail()}`);
      }
      assert.deepStrictEqual(toolOutput((await call('t_ch_pack_s')).result), {got: 'ch-step-x@1.0.0'});
      // ch-hold-b's call holds the folder: its file is made at once, its write held
      let heldAnswered = false;
      const holding = call('t_ch_hold_b').then((a) => { heldAnswered = true; return a; }, (e) => { heldAnswered = true; return e; });
      const until = async (test, ms, what) => {
        const end = Date.now() + ms;
        while (!(await test())) {
          if (Date.now() > end) assert.fail(`${what}\n${tail()}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      await until(async () => fs.existsSync(path.join(shared, 'held')), 20000, 'ch-hold-b\'s write under way');
      const r = await io.control({type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [X]: at(X, '2.0.0')}});
      if (mode === 'audit') {
        // under audit the switch-back's walk goes on (it waits for the call to
        // return, its bound past the hold): no start waits, nothing is the supervisor's
        assert.strictEqual(r.ok, false, JSON.stringify(r));
        assert.strictEqual(r.code, 'MODULE_HANDLER_MISMATCH', JSON.stringify(r));
        assert.ok(!/could not start yet/.test(io.err), tail());
        assert.ok(!/its start waits for a folder/.test(io.err), tail());
        assert.deepStrictEqual(toolOutput((await call('t_ch_pack_s')).result), {got: 'ch-step-x@1.0.0'});
        const again = await io.control({type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [X]: at(X, '1.0.0')}});
        assert.strictEqual(again.ok, true, `${JSON.stringify(again)}\n${tail()}`);
        const held = await holding;
        assert.ok(held != null && held.result != null && held.result.isError !== true, JSON.stringify(held));
        return;
      }
      // the switch-back waited (the path under test ran), inside the hold
      assert.ok(!heldAnswered, 'the reload answered only after ch-hold-b\'s call returned');
      assert.ok(/module sandbox: @t\/ch-step-x could not start yet; trying again in [0-9]+ ms/.test(io.err), tail());
      // the reload's own refusal (2.0.0's: no handler for its action), never uncertain
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.notStrictEqual(r.code, 'CONTROL_MODULE_UNCERTAIN', JSON.stringify(r));
      assert.strictEqual(r.code, 'MODULE_HANDLER_MISMATCH', JSON.stringify(r));
      assert.ok(/module: @t\/ch-step-x was switched back; its start waits for a folder, and the supervisor starts it again/.test(io.err), tail());
      // meanwhile the part is the supervisor's, on its way: its caller's hop is told so
      assert.deepStrictEqual(toolOutput((await call('t_ch_pack_s')).result), {got: 'code:MODULE_RESTARTING'});
      assert.ok(!heldAnswered, 'ch-hold-b\'s call returned before the waiting answer was read');
      // no operator action: once the call returns, the supervisor's retry starts 1.0.0
      await until(async () => {
        const o = toolOutput((await call('t_ch_pack_s')).result);
        return o != null && o.got === 'ch-step-x@1.0.0';
      }, HOLD_MS + 60000, 'ch-step-x serves at 1.0.0 again');
      assert.ok(heldAnswered);
      // nothing was left uncertain: a later reload of it runs
      const again = await io.control({type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [X]: at(X, '1.0.0')}});
      assert.strictEqual(again.ok, true, `${JSON.stringify(again)}\n${tail()}`);
      const held = await holding;
      assert.ok(held != null && held.result != null && held.result.isError !== true, JSON.stringify(held));
    });
  }
  tmp.hooks();
});
