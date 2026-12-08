'use strict';
// A module's sandbox is built from the operator's --modulePolicy as it reads
// at that moment, under audit and enforce. A configured policy that can't be
// used (it can't be read, is not JSON, or the loader refuses what it holds)
// refuses the spawn: a load or restart is answered MODULE_POLICY_UNUSABLE and
// the module waits, as a supervised restart refused for it does, tried again
// on the backoff and never suspended for it, until the file can be used; the
// validate tool says why. Under off nothing reads it.
const assert = require('assert');
const events = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startServer, stopServer, mcpCall, post} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const MODES = ['audit', 'enforce'];
const NAME = 'needs-things';
const TOOL = 'needs_things_packservice_noop';
const EXIT = 'needs_things_packservice_exit';
const SVC = 'urn:countinghouse-test:serviceID:packService';
const KEY = 'k';
const PORTS = {off: 9900, audit: 9901, enforce: 9902, setting: 9903};
const POLICY = {limits: {heapMb: 64}, modules: {[NAME]: {fs: [{path: '/var/log/myapp/one', access: 'r'}]}}};
const DECLARED = {fs: [{path: '/var/log/myapp', access: 'r'}], limits: {heapMb: 512}};
// (a value in the file that no answer may quote)
const MARKER = 'Zsb92-marker';
const NOT_JSON = `{\n  "modules": ${MARKER}\n}`;
const NOT_JSON_COLUMN = NOT_JSON.split('\n')[1].indexOf(MARKER) + 1;
const UNKNOWN_LIMIT = JSON.stringify({limits: {sb92Limit: 1}});

// each way a file can't be used: [what, how to make it so, why the server says it can't be used]
function causes(file) {
  return [
    ['no file', () => fs.rmSync(file, {force: true}), 'can\'t be read (ENOENT)'],
    ['not JSON', () => fs.writeFileSync(file, NOT_JSON), `is not valid JSON at line 2, column ${NOT_JSON_COLUMN}`],
    ['an unknown limit', () => fs.writeFileSync(file, UNKNOWN_LIMIT), 'is not valid: limits.sb92Limit is not a known limit ('],
  ];
}
const reasonOf = (file, why) => `the --modulePolicy file ${file} ${why}`;

// a module with two tools (one answers, one ends its worker after
// answering), declaring a folder and a heap the policy narrows
function writeModule(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: NAME, version: '1.0.0', license: 'Apache-2.0', countinghouse: {permissions: DECLARED}}));
  const action = (name) => ({name, description: 'answers', input: {schema: `/packService/${name}/input`}, output: {schema: `/packService/${name}/output`}});
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: NAME, manufacturer: 'countinghouse-test', modelDescription: NAME,
    serviceList: {[SVC]: {actionList: [action('noop'), action('exit')]}}}}));
  const io = {input: {type: 'object'}, output: {type: 'object'}};
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    packService: {noop: io, exit: io}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'noop.js'), 'module.exports = async () => ({output: {answered: true}});\n');
  fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'exit.js'),
    'module.exports = async () => {\n  setTimeout(() => process.exit(3), 50);\n  return {output: {answered: true}};\n};\n');
}

describe('sandbox 92: a module\'s sandbox comes only from a --modulePolicy that can be used', () => {
  const sandboxConfig = require('../../lib/module-sandbox-config');
  const trees = require('../helpers/test-tmp').forFile(['ch-sb92-']);
  let dir = null;
  let policy = null;
  const build = (mode) => sandboxConfig.build(dir, NAME, {mode, modulePolicy: policy, serverEnv: {}});
  beforeEach(() => {
    sandboxConfig.resetForTests();
    dir = trees.mkdtemp('ch-sb92-');
    writeModule(dir);
    policy = path.join(dir, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify(POLICY));
  });
  afterEach(() => sandboxConfig.resetForTests());

  for (const mode of MODES) {
    it(`${mode}: a policy that can be used narrows the grant and holds the ceiling`, () => {
      const s = build(mode);
      assert.deepStrictEqual(s.fs, [{path: '/var/log/myapp/one', access: 'r'}]);
      assert.strictEqual(s.limits.heapMb, 64);
    });

    it(`${mode}: the build is refused while the policy can't be used, saying why and never what the file holds`, () => {
      for (const [what, unusable, why] of causes(policy)) {
        unusable();
        let thrown = null;
        try { build(mode); } catch (e) { thrown = e; }
        assert.ok(thrown != null, `${what}: refused`);
        assert.strictEqual(thrown.code, 'MODULE_POLICY_UNUSABLE', what);
        assert.ok(thrown.message.startsWith(reasonOf(policy, why)), `${what}: ${thrown.message}`);
        assert.ok(!thrown.message.includes(MARKER), `${what}: ${thrown.message}`);
      }
      fs.writeFileSync(policy, JSON.stringify(POLICY));
      assert.strictEqual(build(mode).limits.heapMb, 64, 'read again');
    });
  }

  trees.hooks();
});

describe('sandbox 92: a supervised restart refused for the --modulePolicy waits, never suspended', () => {
  const cli = require('../../lib/cli-options');
  const ModuleManager = require('../../lib/module-manager');
  const ModuleSupervisor = require('../../lib/module-supervisor');
  const {CountinghouseError} = require('../../lib/countinghouse-error');
  const {snapshot, restore} = require('../helpers/options-scope');
  const LOG = require('../../lib/logger');
  let kept = null;
  before(() => {
    LOG.createLogger();
    kept = snapshot();
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce'});
  });
  after(() => restore(kept));

  const REASON = reasonOf('/conf/policy.json', 'can\'t be read (ENOENT)');
  // a module manager on a fake clock whose spawns answer from `answers`
  // ('unusable': refused for the policy; 'ok': started)
  function runtime(answers) {
    let now = 0;
    const timers = [];
    const mm = Object.create(ModuleManager.prototype);
    events.EventEmitter.call(mm);
    Object.assign(mm, {modules: {}, unlisted: new Set(), endedDevices: {}, generations: {}, spawnsPending: {}, startupOrder: null, units: null,
      startScenarios: [], startPlan: null, pinnedDeviceIDs: {}, pinnedFriendlyNames: {}, pinnedDevicePackages: new Map()});
    mm.supervisor = new ModuleSupervisor({now: () => now, setTimer: (fn, ms) => { timers.push({fn, at: now + ms}); return timers.length; },
      clearTimer: () => {}, restart: (name, record) => ModuleManager.supervisedRestart(mm, name, record)});
    mm.spawnModuleWorker = (modulePath, name, version, cb) => {
      if (answers.shift() === 'unusable') return cb(CountinghouseError.withFields('MODULE_POLICY_UNUSABLE', {module: name, reason: REASON}));
      mm.supervisor.track(name, {modulePath, version});
      return cb(null, {hostModuleName: name});
    };
    const fire = () => {
      const t = timers.shift();
      assert.ok(t != null, 'a retry was scheduled');
      now = t.at;
      t.fn();
      return t.at;
    };
    return {mm, fire};
  }
  const quiet = (fn) => {
    const lines = [];
    const was = {E: LOG.E, I: LOG.I};
    LOG.E = (e) => { lines.push(e instanceof Error ? e.message : String(e)); return e; };
    LOG.I = (line) => { lines.push(String(line)); };
    try { fn(); } finally { LOG.E = was.E; LOG.I = was.I; }
    return lines;
  };

  it('eight refusals in a row after a crash, then a start: tried again on the backoff, never suspended', () => {
    const answers = [];
    for (let i = 0; i < 8; i++) answers.push('unusable');
    answers.push('ok');
    const {mm, fire} = runtime(answers);
    const lines = quiet(() => {
      mm.supervisor.track(NAME, {modulePath: '/m/x', version: '1.0.0'});
      mm.supervisor.exited(NAME, 'crash', {});
      for (let i = 0; i < 8; i++) {
        fire();
        const st = mm.supervisor.status(NAME);
        assert.strictEqual(st.state, 'restarting', `refusal ${i + 1}`);
        assert.strictEqual(st.exits.length, 1, 'the crash, and no refusal, counted as an exit');
        assert.strictEqual(st.lastReason, 'restart refused', 'what a caller is told: no file, no why');
      }
      fire();
      assert.strictEqual(mm.supervisor.status(NAME).state, 'running');
    });
    const said = `module sandbox: ${NAME} restart failed: Module load failed: ${NAME} ${REASON}; the module starts once the file can be used`;
    assert.strictEqual(lines.filter((l) => l === said).length, 8, JSON.stringify(lines));
    assert.strictEqual(lines.filter((l) => /^module sandbox: needs-things could not start yet; trying again in [0-9]+ ms$/.test(l)).length, 8, JSON.stringify(lines));
    assert.ok(!lines.some((l) => /suspended/.test(l)), JSON.stringify(lines));
  });
});

describe('sandbox 92: a module stays down while its --modulePolicy can\'t be used, and starts once it can', function() {
  this.timeout(240000);
  const trees = require('../helpers/test-tmp').forFile(['.ch-sb92-'], {base: os.homedir()});
  let server = null;
  afterEach(() => { stopServer(server); server = null; });

  function world(mode) {
    const base = trees.mkdtemp(`.ch-sb92-${mode}-`);
    const mods = path.join(base, 'mods');
    writeModule(path.join(mods, NAME));
    fs.mkdirSync(path.join(base, 'conf'));
    fs.mkdirSync(path.join(base, 'data'));
    const file = path.join(base, 'conf', 'policy.json');
    fs.writeFileSync(file, JSON.stringify(POLICY));
    return {base, mods, file, module: path.join(mods, NAME)};
  }
  const start = (mode, w, more = []) => startServer(testPort(PORTS[mode]), ['--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', KEY,
    ...more, '--store', 'local', '--storePath', path.join(w.base, 'store'), '--modulePath', w.mods, '--moduleDataPath', path.join(w.base, 'data'),
    '--modulePolicy', w.file, '--loadModule', w.module]);
  const answered = async (port) => {
    const r = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
    const out = (r != null && r.structuredContent != null) ? r.structuredContent : r;
    return out != null && out.answered === true;
  };
  // true once fn() is, polled every 250 ms for at most ms
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await fn()) return;
      assert.ok(Date.now() < end, `${what}: not within ${ms} ms`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  // the heap of the last spawn's effective permissions, as the log says it
  const lastHeap = (output) => {
    const lines = output.split('\n').filter((l) => l.includes(`module sandbox: ${NAME} effective permissions `));
    if (lines.length === 0) return null;
    const msg = JSON.parse(lines[lines.length - 1]).msg;
    return JSON.parse(msg.slice(msg.indexOf('permissions ') + 'permissions '.length)).limits.heapMb;
  };

  it('off: a restart doesn\'t read the policy, and goes ahead while it can\'t be used', async () => {
    const w = world('off');
    const port = testPort(PORTS.off);
    server = await start('off', w);
    assert.ok(await answered(port), 'serving at the start');
    fs.unlinkSync(w.file);
    const r = await post(port, KEY, '/restart-module', {name: NAME});
    assert.strictEqual(r.status, 200, JSON.stringify(r));
    assert.ok(await answered(port), 'serving after the restart');
  });

  // a module whose required setting names a host only the policy grants:
  // under enforce, while the policy can't be used, that host is not granted
  const HOST_NAME = 'needs-host';
  const HOST_TOOL = 'needs_host_packservice_noop';
  const HOST = 'api.sb92.invalid';
  it('enforce: a module whose setting needs a host the policy grants, restarted while the policy can\'t be used, is refused for the policy, not for its setting, and starts once the file can be used', async () => {
    const w = world('enforce');
    const dir = path.join(w.mods, HOST_NAME);
    fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: HOST_NAME, version: '1.0.0', license: 'Apache-2.0',
      countinghouse: {permissions: {net: [{host: HOST}]}, settings: {api: {type: 'string', format: 'hostname', required: true}}}}));
    const action = {name: 'noop', description: 'answers', input: {schema: '/packService/noop/input'}, output: {schema: '/packService/noop/output'}};
    fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: HOST_NAME, manufacturer: 'countinghouse-test', modelDescription: HOST_NAME,
      serviceList: {[SVC]: {actionList: [action]}}}}));
    fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
      packService: {noop: {input: {type: 'object'}, output: {type: 'object'}}}}));
    fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'noop.js'), 'module.exports = async () => ({output: {answered: true}});\n');
    const policy = JSON.stringify({modules: {[HOST_NAME]: {approve: 'as-declared'}}});
    fs.writeFileSync(w.file, policy);
    const settings = path.join(w.base, 'conf', 'module-settings.json');
    fs.writeFileSync(settings, JSON.stringify({[HOST_NAME]: {api: HOST}}));
    const port = testPort(PORTS.setting);
    server = await startServer(port, ['--workerThread', '--moduleSandbox', 'enforce', '--debug', '--debugKey', KEY,
      '--store', 'local', '--storePath', path.join(w.base, 'store'), '--modulePath', w.mods, '--moduleDataPath', path.join(w.base, 'data'),
      '--modulePolicy', w.file, '--moduleSettings', settings, '--loadModule', dir]);
    const serving = async () => {
      const r = await mcpCall(port, KEY, HOST_TOOL, {}, {allowUnknownTool: true});
      const out = (r != null && r.structuredContent != null) ? r.structuredContent : r;
      return out != null && out.answered === true;
    };
    assert.ok(await serving(), 'serving at the start');
    fs.unlinkSync(w.file);
    const r = await post(port, KEY, '/restart-module', {name: HOST_NAME});
    assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', JSON.stringify(r));
    assert.ok(r.body.message.startsWith(`Module load failed: ${HOST_NAME} ${reasonOf(w.file, 'can\'t be read (ENOENT)')}`), r.body.message);
    assert.ok(!(await serving()), 'down while the file can\'t be used');
    fs.writeFileSync(w.file, policy);
    await until(serving, 90000, 'serving once the file can be used');
  });

  for (const mode of MODES) {
    it(`${mode}: a restart while the policy can't be used is refused and the module waits, its tools answering as a down module's; it starts once the file can be used, with no other restart`, async () => {
      const w = world(mode);
      const port = testPort(PORTS[mode]);
      server = await start(mode, w, ['--authoringTools']);
      assert.ok(await answered(port), 'serving at the start');
      for (const [what, unusable, why] of causes(w.file)) {
        unusable();
        const r = await post(port, KEY, '/restart-module', {name: NAME});
        assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', `${what}: ${JSON.stringify(r)}`);
        const said = `Module load failed: ${NAME} ${reasonOf(w.file, why)}`;
        assert.ok(r.body.message.startsWith(said) && r.body.message.endsWith('; the module starts once the file can be used'), `${what}: ${r.body.message}`);
        assert.ok(!r.body.message.includes(MARKER), `${what}: ${r.body.message}`);
        assert.ok(server.output.includes(said), `${what}: logged`);
        // a caller of its tools: what any down module answers, never the file or why
        const down = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
        const text = JSON.stringify(down);
        assert.ok(!(down != null && down.structuredContent != null && down.structuredContent.answered === true), `${what}: down: ${text}`);
        assert.ok(!text.includes(w.file) && !text.includes('modulePolicy') && !text.includes(MARKER), `${what}: ${text}`);
        // the validate tool says why
        const v = await mcpCall(port, KEY, 'countinghouse_validate_module', {path: w.module});
        const out = v.structuredContent != null ? v.structuredContent : v;
        assert.strictEqual(out.ok, false, `${what}: ${JSON.stringify(out)}`);
        const problem = out.problems.find((p) => p.stage === 'validateModuleSandbox');
        assert.ok(problem != null && problem.message.startsWith(reasonOf(w.file, why)) &&
          problem.message.endsWith(', so the module can\'t be validated; fix the file and validate again'), `${what}: ${JSON.stringify(out)}`);
      }
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      await until(() => answered(port), 90000, 'serving once the file can be used');
      assert.strictEqual(lastHeap(server.output), 64);
    });

    it(`${mode}: a worker that ends while the policy can't be used is tried again, never suspended, and starts once the file can be used, with no restart call`, async () => {
      const w = world(mode);
      const port = testPort(PORTS[mode]);
      server = await start(mode, w);
      assert.ok(await answered(port), 'serving at the start');
      fs.unlinkSync(w.file);
      await mcpCall(port, KEY, EXIT, {});
      const said = `module sandbox: ${NAME} restart failed: Module load failed: ${NAME} ${reasonOf(w.file, 'can\'t be read (ENOENT)')}; the module starts once the file can be used`;
      await until(() => server.output.includes(said), 30000, 'the refused restart logged');
      await until(() => server.output.includes(`module sandbox: ${NAME} could not start yet; trying again in `), 30000, 'tried again');
      const down = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
      const text = JSON.stringify(down);
      assert.ok(!(down != null && down.structuredContent != null && down.structuredContent.answered === true), `down meanwhile: ${text}`);
      assert.ok(!text.includes(w.file) && !text.includes('modulePolicy'), `a caller is told neither the file nor why: ${text}`);
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      await until(() => answered(port), 90000, 'serving once the file can be used');
      assert.ok(!/suspended/.test(server.output), 'never suspended');
      assert.strictEqual(lastHeap(server.output), 64);
    });
  }

  trees.hooks();
});
