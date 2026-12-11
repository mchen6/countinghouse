'use strict';
// A module's sandbox is built from the operator's --modulePolicy as it reads
// at that moment, under audit and enforce. A configured policy that can't be
// used (it can't be read, is not JSON, or the loader refuses what it holds)
// refuses the spawn: a load or restart is answered MODULE_POLICY_UNUSABLE and
// the module waits, as a supervised restart refused for it does, tried again
// on the backoff and never suspended for it, until the file can be used; the
// validate tool says why. Its callers get a crashed module's answer,
// MODULE_RESTARTING, with its own reason, never the file or why.
// A refused load, reload or restart, a failed reload's switch-back included,
// first pins what it names, so the retry starts with those calls; it leaves
// the retry no earlier settings state, and keeps the copy read before a
// validation for the next operator action until a start goes ahead. A
// per-session module the retry loads is running. A module's spawn doesn't
// read it under off.
const assert = require('assert');
const events = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startServer, stopServer, mcpCall, post} = require('../helpers/sandbox-server');
const {startStdio, INITIALIZE} = require('../helpers/stdio-client');
const {testPort} = require('../helpers/test-env');
const {pinRootAuth} = require('../helpers/root-auth');
const {toolOutput, toolErrorCode} = require('../helpers/tool-result');

const ROOT = path.join(__dirname, '..', '..');
const MODES = ['audit', 'enforce'];
const NAME = 'needs-things';
const TOOL = 'needs_things_packservice_noop';
const EXIT = 'needs_things_packservice_exit';
const SVC = 'urn:countinghouse-test:serviceID:packService';
const KEY = 'k';
const PORTS = {off: testPort(9900), audit: testPort(9901), enforce: testPort(9902), setting: testPort(9903)};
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
function writeModule(dir, settings) {
  fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
  const countinghouse = Object.assign({permissions: DECLARED}, (settings != null) ? {settings} : {});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: NAME, version: '1.0.0', license: 'Apache-2.0', countinghouse}));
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
  const rootPin = pinRootAuth();
  this.timeout(240000);
  const trees = require('../helpers/test-tmp').forFile(['.ch-sb92-'], {base: os.homedir()});
  let server = null;
  afterEach(() => { stopServer(server); server = null; });

  function world(mode, settings) {
    const base = trees.mkdtemp(`.ch-sb92-${mode}-`);
    const mods = path.join(base, 'mods');
    writeModule(path.join(mods, NAME), settings);
    fs.mkdirSync(path.join(base, 'conf'));
    fs.mkdirSync(path.join(base, 'data'));
    const file = path.join(base, 'conf', 'policy.json');
    fs.writeFileSync(file, JSON.stringify(POLICY));
    return {base, mods, file, module: path.join(mods, NAME)};
  }
  // (the server works in the test's own tree: no file it makes lands at the repository root)
  const start = (mode, w, more = []) => startServer(PORTS[mode], ['--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', KEY,
    ...more, '--store', 'local', '--storePath', path.join(w.base, 'store'), '--modulePath', w.mods, '--moduleDataPath', path.join(w.base, 'data'),
    '--modulePolicy', w.file, '--loadModule', w.module], {cwd: w.base});
  const answered = async (port) => {
    const r = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
    const out = (r != null && r.structuredContent != null) ? r.structuredContent : r;
    return out != null && out.answered === true;
  };
  // true once fn() is, polled every 250 ms for at most ms
  const until = async (fn, ms, what, step = 250) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await fn()) return;
      assert.ok(Date.now() < end, `${what}: not within ${ms} ms`);
      await new Promise((resolve) => setTimeout(resolve, step));
    }
  };
  // the heap of the last spawn's effective permissions, as the log says it
  const lastHeap = (output) => {
    const lines = output.split('\n').filter((l) => l.includes(`module sandbox: ${NAME} effective permissions `));
    if (lines.length === 0) return null;
    const msg = JSON.parse(lines[lines.length - 1]).msg;
    return JSON.parse(msg.slice(msg.indexOf('permissions ') + 'permissions '.length)).limits.heapMb;
  };

  // (the supervisor's answer, its reason and time: the first one, before it records the crash, has neither)
  const supervisorAnswer = async (port, reason, ms, what) => {
    let got = null;
    let last = null;
    try {
      await until(async () => {
        const r = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
        last = r;
        const text = (Array.isArray(r.content) && r.content[0] != null) ? String(r.content[0].text) : '';
        const at = text.indexOf(`${reason}, retry after `);
        if (toolErrorCode(r) === 'MODULE_RESTARTING' && at >= 0 && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(text.slice(at + reason.length + ', retry after '.length))) got = r;
        return got != null;
      }, ms, what, 50);
    } catch (e) {
      e.message += ` (last answer: ${JSON.stringify(last)})`;
      throw e;
    }
    return got;
  };
  // what a caller of a crashed module's tool is answered while its restart
  // waits on the backoff (as sandbox 07 catches it), once it serves again
  const crashedAnswer = async (port) => {
    await mcpCall(port, KEY, EXIT, {});
    const got = await supervisorAnswer(port, CRASH, 10000, 'a crashed module\'s answer');
    await until(() => answered(port), 30000, 'serving after the crash');
    return got;
  };
  // an answer with its reason and its retry time taken out
  const shapeOf = (answer, reason) => JSON.stringify(answer).split(reason).join('<reason>').replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z/g, '<at>');
  const CRASH = 'exit code 3';

  // compose-caller beside compose-callee: which of its calls the main thread
  // enforces once it starts (CTX_CALL_UNDECLARED: one its pin doesn't declare)
  const CALLEE = path.join(ROOT, 'test', 'fixtures', 'compose-callee');
  const VIA = 'compose_caller_callerservice_viacall';
  const DOUBLE = 'compose-callee/calleeService.double';
  const BOOM = 'compose-callee/calleeService.boom';
  const declare = (dir, calls, version) => {
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(file, 'utf8')), {version, countinghouse: {calls}})));
  };
  const callerCopy = (w, at, calls, version = '1.0.0') => {
    const dir = path.join(w.base, at, 'compose-caller');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'compose-caller'), dir, {recursive: true});
    declare(dir, calls, version);
    return dir;
  };
  // its call of compose-callee's double, once compose-caller is up: 'answered',
  // or the refusal's code; null while it isn't up
  const viaCall = async (port) => {
    const r = await mcpCall(port, KEY, VIA, {n: 2}, {allowUnknownTool: true});
    if (toolErrorCode(r) === 'CTX_CALL_UNDECLARED') return 'CTX_CALL_UNDECLARED';
    const out = toolOutput(r);
    return (out != null && out.n === 4) ? 'answered' : null;
  };

  it('off: a restart doesn\'t read the policy, and goes ahead while it can\'t be used', async () => {
    const w = world('off');
    const port = PORTS.off;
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
    const port = PORTS.setting;
    server = await startServer(port, ['--workerThread', '--moduleSandbox', 'enforce', '--debug', '--debugKey', KEY,
      '--store', 'local', '--storePath', path.join(w.base, 'store'), '--modulePath', w.mods, '--moduleDataPath', path.join(w.base, 'data'),
      '--modulePolicy', w.file, '--moduleSettings', settings, '--loadModule', dir], {cwd: w.base});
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
      const port = PORTS[mode];
      server = await start(mode, w, ['--authoringTools']);
      assert.ok(await answered(port), 'serving at the start');
      const crashed = await crashedAnswer(port);
      for (const [what, unusable, why] of causes(w.file)) {
        unusable();
        const r = await post(port, KEY, '/restart-module', {name: NAME});
        assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', `${what}: ${JSON.stringify(r)}`);
        const said = `Module load failed: ${NAME} ${reasonOf(w.file, why)}`;
        assert.ok(r.body.message.startsWith(said) && r.body.message.endsWith('; the module starts once the file can be used'), `${what}: ${r.body.message}`);
        assert.ok(!r.body.message.includes(MARKER), `${what}: ${r.body.message}`);
        // (its stdout and the answer have no order: the log is waited for, with a bound)
        await until(() => server.output.includes(said), 10000, `${what}: logged`);
        // a caller of its tools: what a crashed module answers, its reason
        // "load refused", never the file or why
        const down = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
        const text = JSON.stringify(down);
        assert.strictEqual(toolErrorCode(down), 'MODULE_RESTARTING', `${what}: ${text}`);
        assert.strictEqual(shapeOf(down, 'load refused'), shapeOf(crashed, CRASH), `${what}: ${text}\n${JSON.stringify(crashed)}`);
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
      const port = PORTS[mode];
      server = await start(mode, w);
      assert.ok(await answered(port), 'serving at the start');
      const crashed = await crashedAnswer(port);
      fs.unlinkSync(w.file);
      await mcpCall(port, KEY, EXIT, {});
      const said = `module sandbox: ${NAME} restart failed: Module load failed: ${NAME} ${reasonOf(w.file, 'can\'t be read (ENOENT)')}; the module starts once the file can be used`;
      await until(() => server.output.includes(said), 30000, 'the refused restart logged');
      await until(() => server.output.includes(`module sandbox: ${NAME} could not start yet; trying again in `), 30000, 'tried again');
      const down = await mcpCall(port, KEY, TOOL, {}, {allowUnknownTool: true});
      const text = JSON.stringify(down);
      assert.strictEqual(toolErrorCode(down), 'MODULE_RESTARTING', `down meanwhile: ${text}`);
      assert.strictEqual(shapeOf(down, 'restart refused'), shapeOf(crashed, CRASH), `as a crashed module's: ${text}\n${JSON.stringify(crashed)}`);
      assert.ok(!text.includes(w.file) && !text.includes('modulePolicy'), `a caller is told neither the file nor why: ${text}`);
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      await until(() => answered(port), 90000, 'serving once the file can be used');
      assert.ok(!/suspended/.test(server.output), 'never suspended');
      assert.strictEqual(lastHeap(server.output), 64);
    });

    it(`${mode}: a restart refused for the policy leaves its retry no earlier settings: a required setting unset since then refuses the start`, async () => {
      const w = world(mode, {api: {type: 'string', required: true}});
      const port = PORTS[mode];
      const settings = path.join(w.base, 'conf', 'module-settings.json');
      fs.writeFileSync(settings, JSON.stringify({[NAME]: {api: 'one'}}));
      server = await start(mode, w, ['--moduleSettings', settings]);
      assert.ok(await answered(port), 'serving at the start');
      fs.unlinkSync(w.file);
      await mcpCall(port, KEY, EXIT, {});
      const refusedNow = `module sandbox: ${NAME} restart failed: Module load failed: ${NAME} ${reasonOf(w.file, 'can\'t be read (ENOENT)')}`;
      await until(() => server.output.includes(refusedNow), 30000, 'the crashed module\'s restart refused');
      fs.writeFileSync(settings, JSON.stringify({[NAME]: {}}));
      const r = await post(port, KEY, '/restart-module', {name: NAME});
      assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', JSON.stringify(r));
      const from = server.output.length;
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      const unset = `restart failed: Module load failed: ${NAME}: its settings: required setting api unset in --moduleSettings`;
      await until(async () => server.output.slice(from).includes(unset) || await answered(port), 90000, 'the retry once the file can be used');
      assert.ok(!(await answered(port)), 'not started on the earlier value');
      assert.ok(server.output.slice(from).includes(unset), 'refused for the setting unset since');
    });

    it(`${mode}: a reload to another version refused for the policy pins that version's calls: once it starts, they are the ones enforced`, async () => {
      const w = world(mode);
      const port = PORTS[mode];
      const v1 = callerCopy(w, 'mods', [DOUBLE, BOOM]);
      const v2 = callerCopy(w, 'v2', [BOOM], '2.0.0');
      server = await start(mode, w, ['--loadModule', CALLEE, '--loadModule', v1]);
      assert.strictEqual(await viaCall(port), 'answered', 'its declared call answers at the start');
      fs.unlinkSync(w.file);
      const r = await post(port, KEY, '/reload-module', {path: v2});
      assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', JSON.stringify(r));
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      let got = null;
      await until(async () => (got = await viaCall(port)) != null, 90000, 'compose-caller up once the file can be used');
      assert.strictEqual(got, 'CTX_CALL_UNDECLARED', 'the call 2.0.0 doesn\'t declare is refused');
    });

    it(`${mode}: a first load refused for the policy pins the copy read before its validation: once it starts, that copy's calls are the ones enforced, and the next restart takes the file`, async () => {
      const w = world(mode);
      const port = PORTS[mode];
      const dir = callerCopy(w, 'mods', [BOOM]);
      server = await start(mode, w, ['--authoringTools', '--loadModule', CALLEE]);
      const v = await mcpCall(port, KEY, 'countinghouse_validate_module', {path: dir});
      const out = v.structuredContent != null ? v.structuredContent : v;
      assert.strictEqual(out.ok, true, JSON.stringify(out));
      // a call added to the file after its validation
      declare(dir, [DOUBLE, BOOM], '1.0.0');
      fs.unlinkSync(w.file);
      const r = await post(port, KEY, '/load-module', {path: dir, name: 'compose-caller'});
      assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', JSON.stringify(r));
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      let got = null;
      await until(async () => (got = await viaCall(port)) != null, 90000, 'compose-caller up once the file can be used');
      assert.strictEqual(got, 'CTX_CALL_UNDECLARED', 'the call added after its validation is refused');
      const rs = await post(port, KEY, '/restart-module', {name: 'compose-caller'});
      assert.strictEqual(rs.status, 200, JSON.stringify(rs));
      assert.strictEqual(await viaCall(port), 'answered', 'the restart takes the file');
    });

    it(`${mode}: a load refused for the policy keeps the copy read before its validation for the next load: a call added since is not adopted`, async () => {
      const w = world(mode);
      const port = PORTS[mode];
      const dir = callerCopy(w, 'mods', [BOOM]);
      server = await start(mode, w, ['--authoringTools', '--loadModule', CALLEE]);
      const v = await mcpCall(port, KEY, 'countinghouse_validate_module', {path: dir});
      const out = v.structuredContent != null ? v.structuredContent : v;
      assert.strictEqual(out.ok, true, JSON.stringify(out));
      declare(dir, [DOUBLE, BOOM], '1.0.0');
      fs.unlinkSync(w.file);
      const r = await post(port, KEY, '/load-module', {path: dir, name: 'compose-caller'});
      assert.strictEqual(r.body && r.body.code, 'MODULE_POLICY_UNUSABLE', JSON.stringify(r));
      const u = await post(port, KEY, '/unload-module', {name: 'compose-caller'});
      assert.ok(u.body != null && u.body.unloaded === true, JSON.stringify(u));
      fs.writeFileSync(w.file, JSON.stringify(POLICY));
      const again = await post(port, KEY, '/load-module', {path: dir, name: 'compose-caller'});
      assert.strictEqual(again.status, 200, JSON.stringify(again));
      let got = null;
      await until(async () => (got = await viaCall(port)) != null, 30000, 'compose-caller up after the load');
      assert.strictEqual(got, 'CTX_CALL_UNDECLARED', 'the call added after its validation is not adopted');
    });
  }

  trees.hooks();
  rootPin.hooks();
});

describe('sandbox 92: a failed reload\'s switch-back refused for the --modulePolicy pins the version it switches back to', function() {
  this.timeout(180000);
  // (outside the runtime's own tree and outside /tmp, as stdio 58)
  const tmp = require('../helpers/test-tmp').forFile(['.ch-sb92-back-'], {base: os.homedir()});
  const X = '@t/sb92-x';
  const Y = '@t/sb92-y';
  const S = '@t/sb92-s';
  const SVC_OF = (s) => `urn:countinghouse-test:serviceID:${s}`;
  let io = null;
  let nextId = 100;
  const call = (name) => io.request({jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: {name, arguments: {}}}, 60000);
  afterEach(async () => {
    if (io != null && io.child.exitCode == null) { io.child.kill(); await io.exited; }
    io = null;
  });

  // a module: its actions' sources by name
  function writeUnit(dir, {name, version = '1.0.0', role, calls, service, actions}) {
    fs.mkdirSync(path.join(dir, 'handlers', service), {recursive: true});
    const ch = {role};
    if (calls != null) ch.calls = calls;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version, countinghouse: ch}));
    const actionList = Object.keys(actions).map((a) => ({name: a, description: `${a} of ${name}`,
      input: {schema: `/${service}/${a}/input`}, output: {schema: `/${service}/${a}/output`}}));
    fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name.replace(/^@[^/]+\//, ''), manufacturer: 't', modelDescription: name,
      serviceList: {[SVC_OF(service)]: {actionList}}}}));
    const schemas = {};
    for (const a of Object.keys(actions)) schemas[a] = {input: {type: 'object'}, output: {type: 'object'}};
    fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({[service]: schemas}));
    for (const [a, src] of Object.entries(actions)) fs.writeFileSync(path.join(dir, 'handlers', service, `${a}.js`), src);
    return dir;
  }

  for (const mode of MODES) {
    it(`${mode}: the switch-back pins the version it switches back to, so once the file can be used that version's calls are the ones enforced`, async () => {
      const home = tmp.mkdtemp('.ch-sb92-back-');
      const store = path.join(home, 'module-store');
      const at = (name, v) => path.join(store, ...name.split('/'), v);
      const policy = path.join(home, 'policy.json');
      fs.writeFileSync(policy, JSON.stringify(POLICY));
      // where 2.0.0's load says it is under way and waits to be let go: its
      // data folder (found by its file)
      const SIG = '/data';
      const RUN = (a) => `module.exports = async (input, ctx) => {
        try { return {output: {v: (await ctx.call('sb92-y/yService.${a}', {})).output.v}}; } catch (e) { return {output: {v: 'code:' + e.code}}; }
      };\n`;
      writeUnit(at(Y, '1.0.0'), {name: Y, role: 'part', service: 'yService', actions: {
        sb92_y_a: 'module.exports = async () => ({output: {v: \'a\'}});\n', sb92_y_b: 'module.exports = async () => ({output: {v: \'b\'}});\n'}});
      writeUnit(at(X, '1.0.0'), {name: X, role: 'part', calls: ['sb92-y/yService.sb92_y_a'], service: 'xService', actions: {sb92_x_run: RUN('sb92_y_a')}});
      // 2.0.0 declares only the other call, and its load fails once let go
      writeUnit(at(X, '2.0.0'), {name: X, version: '2.0.0', role: 'part', calls: ['sb92-y/yService.sb92_y_b'], service: 'xService', actions: {sb92_x_run:
        `const fs = require('fs');
        fs.writeFileSync(${JSON.stringify(`${SIG}/sb92-loading`)}, 'x');
        const end = Date.now() + 60000;
        while (!fs.existsSync(${JSON.stringify(`${SIG}/sb92-go`)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        throw new Error('2.0.0 does not load');\n`}});
      writeUnit(at(S, '1.0.0'), {name: S, role: 'scenario', calls: ['sb92-x/xService.sb92_x_run'], service: 'sService', actions: {t_sb92_s:
        `module.exports = async (input, ctx) => {
          try { return {output: {got: (await ctx.call('sb92-x/xService.sb92_x_run', {})).output.v}}; } catch (e) { return {output: {got: 'code:' + e.code}}; }
        };\n`}});
      io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
        '--moduleDataPath', path.join(home, 'module_data'), '--controlChannel', 'ipc', '--modulesRoot', store,
        '--moduleSandbox', mode, '--modulePolicy', policy], {ipc: true});
      const init = await io.request(INITIALIZE, 30000);
      assert.ok(init.result != null, JSON.stringify(init));
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const tail = () => io.err.split('\n').filter((l) => /sb92|"level":(40|50)/.test(l)).slice(-30).join('\n');
      const got = async () => toolOutput((await call('t_sb92_s')).result).got;
      const loaded = await io.control({type: 'load', name: S, dirs: {[S]: at(S, '1.0.0'), [X]: at(X, '1.0.0'), [Y]: at(Y, '1.0.0')}});
      assert.strictEqual(loaded.ok, true, `${JSON.stringify(loaded)}\n${tail()}`);
      assert.strictEqual(await got(), 'a', tail());
      const reloading = io.control({type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [X]: at(X, '2.0.0'), [Y]: at(Y, '1.0.0')}});
      // 2.0.0 is pinned and loading: the policy can't be used from now on, and 2.0.0's load fails
      let signal = null;
      const end = Date.now() + 60000;
      while (signal == null) {
        signal = fs.readdirSync(home, {recursive: true}).map(String).find((f) => path.basename(f) === 'sb92-loading');
        assert.ok(signal != null || Date.now() < end, `2.0.0's load under way\n${tail()}`);
        if (signal == null) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      fs.unlinkSync(policy);
      fs.writeFileSync(path.join(home, path.dirname(signal), 'sb92-go'), 'x');
      const r = await reloading;
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.ok(/module: @t\/sb92-x was switched back; its start waits until the --modulePolicy file can be used, and the supervisor starts it then/.test(io.err), tail());
      fs.writeFileSync(policy, JSON.stringify(POLICY));
      let last = null;
      const until = Date.now() + 90000;
      while ((last = await got()) === 'code:MODULE_RESTARTING') {
        assert.ok(Date.now() < until, `1.0.0 back once the file can be used\n${tail()}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.strictEqual(last, 'a', `1.0.0's call answers, as 1.0.0 declares it\n${tail()}`);
    });
  }

  tmp.hooks();
});

describe('sandbox 92: a per-session module whose load waited for the --modulePolicy is running once its retry loads it', function() {
  this.timeout(60000);
  const options = require('../../lib/cli-options');
  const LOG = require('../../lib/logger');
  const sessions = require('../../lib/sessions');
  const validators = require('../../lib/validator-pool');
  const ModuleManager = require('../../lib/module-manager');
  const {snapshot, restore} = require('../helpers/options-scope');
  const tmp = require('../helpers/test-tmp').forFile(['ch-sb92-session-'], {base: os.tmpdir()});
  let kept = null;
  before(() => {
    LOG.createLogger();
    kept = snapshot();
  });
  afterEach(() => sessions.resetForTests());
  after(() => {
    restore(kept);
    validators.closeShared();
  });

  for (const mode of MODES) {
    it(`${mode}: its supervisor's record is running once the retry loads it`, async () => {
      const home = tmp.mkdtemp('ch-sb92-session-');
      const dir = path.join(home, 'modules', 'load-marker');
      fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'load-marker'), dir, {recursive: true});
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(Object.assign(pkg, {countinghouse: {state: 'per-session'}})));
      const policy = path.join(home, 'policy.json');
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(home, 'store'), modulePolicy: policy});
      // the shared profile, where a per-session module keeps a worker per session
      options.sessionSocket = path.join(home, 'session.sock');
      const mm = new ModuleManager();
      mm.on('purgedevice', (m, reason, done) => done());
      try {
        const err = await new Promise((resolve) => mm.loadModuleByWorker(dir, 'load-marker', '1.0.0', (e) => resolve(e)));
        assert.strictEqual(err && err.code, 'MODULE_POLICY_UNUSABLE', String(err && err.message));
        assert.strictEqual(mm.supervisor.status('load-marker').state, 'restarting', 'waiting for the file');
        fs.writeFileSync(policy, JSON.stringify({}));
        const end = Date.now() + 30000;
        while (mm.modules['load-marker'] == null) {
          assert.ok(Date.now() < end, 'loaded by the retry once the file can be used');
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.strictEqual(mm.supervisor.status('load-marker').state, 'running');
      } finally {
        await new Promise((resolve) => mm.unloadModuleExternal('load-marker', () => resolve(), 'unload'));
        mm.supervisor.clear('load-marker');
      }
    });
  }

  tmp.hooks();
});
