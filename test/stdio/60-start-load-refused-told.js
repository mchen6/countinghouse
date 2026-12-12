'use strict';
// A module of the start's own list whose load fails for good is told to
// ch-local as module-stopped, when 'start', with the load's code, once
// nothing of it is left: no unit record, no supervisor's record, no listed
// tool, so a load of its name is taken. It ends as a load of the same unit
// over the control channel does: the whole unit goes, a part another unit
// holds stays. `reason` is the runtime's own sentence for the failed load
// (the declared handler file and a code of at most 40 letters, digits and _,
// which the module's error may have set), given only where the sentence has
// that shape, never the module's error message.
// A start that waits (MODULE_START_WAITING, MODULE_POLICY_UNUSABLE) is the
// supervisor's to try again, and is not told.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {startStdio, INITIALIZE} = require('../helpers/stdio-client');
const {toolOutput} = require('../helpers/tool-result');
const {forFile} = require('../helpers/test-tmp');

const SVC = (s) => `urn:countinghouse-test:serviceID:${s}`;
function writeModule(dir, {name, version = '1.0.0', role = 'scenario', calls, service = 'svc', actions}) {
  fs.mkdirSync(path.join(dir, 'handlers', service), {recursive: true});
  const ch = {role};
  if (calls != null) ch.calls = calls;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version, countinghouse: ch}));
  const actionList = Object.keys(actions).map((a) => ({name: a, description: `${a} of ${name}`,
    input: {schema: `/${service}/${a}/input`}, output: {schema: `/${service}/${a}/output`}}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name.replace(/^@[^/]+\//, ''), manufacturer: 't', modelDescription: name,
    serviceList: {[SVC(service)]: {actionList}}}}));
  const schemas = {};
  for (const a of Object.keys(actions)) schemas[a] = {input: {type: 'object'}, output: {type: 'object'}};
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({[service]: schemas}));
  for (const [a, src] of Object.entries(actions)) fs.writeFileSync(path.join(dir, 'handlers', service, `${a}.js`), src);
  return dir;
}
const PONG = 'module.exports = async () => ({output: {pong: true}});\n';
// (the thrown text is the module's own: told to nobody)
const OWN_TEXT = 'text only this module wrote';
const CAUSES = {
  'a throw': {src: `throw new Error(${JSON.stringify(OWN_TEXT)});\n`, code: 'Error'},
  'a syntax error': {src: 'module.exports = async () => {{;\n', code: 'SyntaxError'},
  'a missing file': {src: `require('./not-there');\n${PONG}`, code: 'MODULE_NOT_FOUND'},
  'a refused builtin': {src: `require('domain');\n${PONG}`, code: 'ERR_ACCESS_DENIED'}
};

describe('stdio 60: a start-list module whose load fails for good is told stopped, with nothing of it left', function() {
  this.timeout(180000);
  const tmp = forFile(['ch-stdio-60-']);
  const started = [];
  let nextId = 100;
  const listed = async (io) => (await io.request({jsonrpc: '2.0', id: nextId++, method: 'tools/list'}, 60000)).result.tools.map((t) => t.name).filter((n) => n.startsWith('t_')).sort();
  const call = async (io, name) => toolOutput((await io.request({jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {name, arguments: {}}}, 60000)).result);
  const until = async (test, ms = 20000) => {
    const end = Date.now() + ms;
    while (!(await test()) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    return test();
  };
  const stopped = (io) => io.told.filter((m) => m.type === 'module-stopped');
  const at = (store, name) => path.join(store, ...name.split('/'), '1.0.0');
  // during: what happens while the start still loads its list
  async function start(home, mode, args, {env = {}, during = null} = {}) {
    const io = startStdio(['--workerThread', '--moduleSandbox', mode, '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
      '--moduleDataPath', path.join(home, 'module_data'), '--controlChannel', 'ipc', '--modulesRoot', path.join(home, 'module-store'), '--requestTimeout', '4'].concat(args), {ipc: true, env});
    started.push(io);
    if (during != null) await during(io);
    const init = await io.request(INITIALIZE, 30000);
    assert.ok(init.result != null, `${JSON.stringify(init)}\n${io.err.slice(-1500)}`);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    return io;
  }
  afterEach(async () => {
    for (const io of started.splice(0)) if (io.child.exitCode == null) { io.child.kill(); await io.exited; }
  });

  for (const mode of ['audit', 'enforce']) {
    describe(mode, () => {
      before(function() { if (mode === 'enforce' && process.platform === 'win32') this.skip(); });

      it('a throw, a syntax error, a missing file and a refused builtin: each told once with the runtime\'s own sentence; the module beside them serves; each, mended, is loaded under its name', async () => {
        const home = tmp.mkdtemp('ch-stdio-60-');
        const store = path.join(home, 'module-store');
        const names = Object.keys(CAUSES).map((c) => ({name: `@t/ch-pack-${c.split(' ').pop()}`, tool: `t_${c.split(' ').pop()}`, ...CAUSES[c]}));
        const dirs = names.map((n) => writeModule(at(store, n.name), {name: n.name, actions: {[n.tool]: n.src}}));
        const good = writeModule(at(store, '@t/ch-pack-good'), {name: '@t/ch-pack-good', actions: {t_good: PONG}});
        const io = await start(home, mode, [...dirs, good].flatMap((d) => ['--loadModule', d]));
        assert.ok(await until(() => stopped(io).length >= names.length), `${JSON.stringify(io.told)}\n${io.err.slice(-3000)}`);
        assert.deepStrictEqual(stopped(io), names.map((n) => ({type: 'module-stopped', name: n.name, code: 'LOAD_MODULE_FAIL', when: 'start',
          reason: `Module load failed: ${n.name} handlers/svc/${n.tool}.js: its load stopped (${n.code})`})));
        assert.ok(!JSON.stringify(io.told).includes(OWN_TEXT));
        assert.deepStrictEqual(await listed(io), ['t_good']);
        assert.deepStrictEqual(await call(io, 't_good'), {pong: true});
        // told means gone: the name is free, and the mended module loads under it
        for (const [i, n] of names.entries()) {
          fs.writeFileSync(path.join(dirs[i], 'handlers', 'svc', `${n.tool}.js`), PONG);
          const r = await io.control({type: 'load', name: n.name, dirs: {[n.name]: dirs[i]}});
          assert.strictEqual(r.ok, true, JSON.stringify(r));
          assert.deepStrictEqual(await call(io, n.tool), {pong: true});
        }
        assert.strictEqual(stopped(io).length, names.length, 'each told once');
      });

      it('a part that fails takes out each unit that holds it, as a load over the channel does; a part another unit holds stays', async () => {
        const home = tmp.mkdtemp('ch-stdio-60-');
        const store = path.join(home, 'module-store');
        const bad = writeModule(at(store, '@t/ch-step-bad'), {name: '@t/ch-step-bad', role: 'part', actions: {run: 'throw new Error();\n'}});
        const ok = writeModule(at(store, '@t/ch-step-ok'), {name: '@t/ch-step-ok', role: 'part', actions: {run: PONG}});
        const caller = (n, parts) => writeModule(at(store, `@t/ch-pack-${n}`), {name: `@t/ch-pack-${n}`, calls: parts.map((p) => `${p}/svc.run`),
          actions: {[`t_${n}`]: "module.exports = async (input, ctx) => ({output: (await ctx.call('ch-step-ok/svc.run', {})).output});\n"}});
        const broken = caller('broken', ['ch-step-ok', 'ch-step-bad']);
        const whole = caller('whole', ['ch-step-ok']);
        const io = await start(home, mode, ['--loadModule', broken, '--loadModule', whole, '--partDir', ok, '--partDir', bad]);
        assert.ok(await until(() => stopped(io).length > 0), `${JSON.stringify(io.told)}\n${io.err.slice(-3000)}`);
        assert.deepStrictEqual(stopped(io), [{type: 'module-stopped', name: '@t/ch-pack-broken', code: 'LOAD_MODULE_FAIL', when: 'start',
          reason: 'Module load failed: @t/ch-step-bad handlers/svc/run.js: its load stopped (Error)'}]);
        assert.deepStrictEqual(await listed(io), ['t_whole']);
        assert.deepStrictEqual(await call(io, 't_whole'), {pong: true});
        // the same unit over the channel: refused, and the same is left
        const dirs = {'@t/ch-pack-broken': broken, '@t/ch-step-ok': ok, '@t/ch-step-bad': bad};
        const refused = await io.control({type: 'load', name: '@t/ch-pack-broken', dirs});
        assert.strictEqual(refused.ok, false, JSON.stringify(refused));
        assert.strictEqual(refused.code, 'LOAD_MODULE_FAIL', JSON.stringify(refused));
        assert.deepStrictEqual(await listed(io), ['t_whole']);
        assert.deepStrictEqual(await call(io, 't_whole'), {pong: true});
        // and mended, it loads
        fs.writeFileSync(path.join(bad, 'handlers', 'svc', 'run.js'), PONG);
        const r = await io.control({type: 'load', name: '@t/ch-pack-broken', dirs});
        assert.strictEqual(r.ok, true, JSON.stringify(r));
        assert.deepStrictEqual(await call(io, 't_broken'), {pong: true});
        assert.strictEqual(stopped(io).length, 1, 'told once');
      });
    });
  }

  it('a module whose start waits for a --modulePolicy that can\'t be used is not told; once the file can be used, it serves', async function() {
    if (process.platform === 'win32') return this.skip();
    const home = tmp.mkdtemp('ch-stdio-60-');
    const store = path.join(home, 'module-store');
    // one load at a time: the first's walk holds the list (testWalkHold) until
    // the file, read whole before the start, is spoilt; the second's start
    // then can't use it
    const first = writeModule(at(store, '@t/ch-pack-first'), {name: '@t/ch-pack-first', actions: {t_first: PONG}});
    const later = writeModule(at(store, '@t/ch-pack-later'), {name: '@t/ch-pack-later', actions: {t_later: PONG}});
    const rel = path.join(home, 'rel');
    fs.mkdirSync(path.join(rel, '@t'), {recursive: true});
    const policy = path.join(home, 'policy.json');
    const good = JSON.stringify({modules: {}});
    fs.writeFileSync(policy, good, {mode: 0o600});
    const io = await start(home, 'enforce', ['--modulePolicy', policy, '--loadModule', first, '--loadModule', later], {
      env: {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1', COUNTINGHOUSE_TEST_STARTUP_LIMIT: '1',
        COUNTINGHOUSE_TEST_WALK_HOLD_MS: '60000', COUNTINGHOUSE_TEST_WALK_HOLD_MODULE: '@t/ch-pack-first', COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE: rel},
      during: async (x) => {
        assert.ok(await until(() => x.err.includes('@t/ch-pack-first\'s walk holds its folders until')), x.err.slice(-3000));
        fs.writeFileSync(policy, '{not json', {mode: 0o600});
        fs.writeFileSync(path.join(rel, '@t', 'ch-pack-first'), '');
      }});
    assert.ok(await until(() => io.err.includes('@t/ch-pack-later could not start yet')), io.err.slice(-3000));
    assert.ok(await until(async () => (await listed(io)).includes('t_first')), io.err.slice(-3000));
    fs.writeFileSync(policy, good, {mode: 0o600});
    assert.ok(await until(async () => (await listed(io)).includes('t_later'), 60000), io.err.slice(-3000));
    assert.deepStrictEqual(await call(io, 't_later'), {pong: true});
    assert.deepStrictEqual(stopped(io), []);
  });
  tmp.hooks();
});
