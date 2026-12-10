'use strict';
// A module whose load throws before it answers is refused, named by
// the error's code or kind, never its message. A throw after its answer is
// not converted. A load whose own step stops before its answer is answered
// once, by its code.
// Server-free: the loads are stubbed, as in module-loading 42.
const assert = require('assert');
const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('module-loading 52: a module whose load throws is refused', function() {
  this.timeout(30000);
  let ModuleManager = null;
  let saved = null;
  let logged = [];
  before(() => {
    saved = {workerThread: options.workerThread, localModulePath: options.localModulePath, E: LOG.E, I: LOG.I};
    LOG.E = (e) => { logged.push(e); };
    LOG.I = () => {};
    ModuleManager = require('../../lib/module-manager');
  });
  after(() => {
    LOG.E = saved.E;
    LOG.I = saved.I;
    options.workerThread = saved.workerThread;
    if (saved.localModulePath === undefined) delete options.localModulePath; else options.localModulePath = saved.localModulePath;
  });
  beforeEach(() => { logged = []; });

  // a manager whose list to load is `names`, one at a time; `load(name, cb)` each one's stubbed load -> {mm, rec, started}
  function start(names, load) {
    options.workerThread = true;
    options.localModulePath = names.map((n) => `/modules/${n}`);
    const mm = new ModuleManager();
    const rec = {discovered: 0, loaded: []};
    mm.on('allmodulediscovered', () => { rec.discovered += 1; });
    mm.getModuleInfoFromPath = () => names.map((n) => ({path: `/modules/${n}`, name: n, version: '1.0.0'}));
    const loaded = (name, cb) => setTimeout(() => {
      mm.emit('moduleload', name, {name}, '1.0.0');
      rec.loaded.push(name);
      cb(null, {});
    }, 5);
    mm.loadModuleFromPath = (p, name, version, cb) => load(name, cb, loaded);
    process.env.COUNTINGHOUSE_TEST_STARTUP_LIMIT = '1';
    let started = null;
    try { mm.loadAllModules(); } catch (e) { started = e; } finally { delete process.env.COUNTINGHOUSE_TEST_STARTUP_LIMIT; }
    return {mm, rec, started};
  }

  it('a load that throws before its answer: that module refused, by kind', async () => {
    const {rec, started} = start(['a', 'b', 'c'], (name, cb, loaded) => {
      if (name === 'b') throw new RangeError('sb52-detail');
      return loaded(name, cb);
    });
    assert.ok(started === null, String(started));
    for (let i = 0; i < 200 && rec.discovered === 0; i++) await tick(10);
    assert.deepStrictEqual(rec.loaded, ['a', 'c']);
    assert.strictEqual(rec.discovered, 1);
    const refused = logged.filter((e) => e != null && e.code === 'LOAD_MODULE_FAIL');
    assert.strictEqual(refused.length, 1);
    assert.ok(refused[0].message.includes('b') && refused[0].message.includes('RangeError') && !refused[0].message.includes('sb52-detail'),
      refused[0].message);
  });

  it('an error with a code is named by its code, never its message', async () => {
    const {rec} = start(['a', 'b', 'c'], (name, cb, loaded) => {
      if (name === 'b') throw Object.assign(new Error('sb52-text'), {code: 'SB52_CODE'});
      return loaded(name, cb);
    });
    for (let i = 0; i < 200 && rec.discovered === 0; i++) await tick(10);
    assert.deepStrictEqual(rec.loaded, ['a', 'c']);
    const refused = logged.filter((e) => e != null && e.code === 'LOAD_MODULE_FAIL');
    assert.strictEqual(refused.length, 1);
    assert.ok(refused[0].message.includes('(SB52_CODE)') && !refused[0].message.includes('sb52-text'), refused[0].message);
  });

  it('a throw after its answer is not converted', () => {
    const {started} = start(['a'], (name, cb) => {
      cb(new Error('its own answer'));
      throw new RangeError('after');
    });
    assert.ok(started instanceof RangeError, String(started));
    assert.ok(!logged.some((e) => e != null && e.code === 'LOAD_MODULE_FAIL' && /RangeError/.test(e.message)), logged.map(String).join('\n'));
  });
});

describe('module-loading 52: a load whose own step stops', function() {
  this.timeout(30000);
  const fs = require('fs');
  const path = require('path');
  const EventEmitter = require('events');
  const MOD = path.join(__dirname, '..', 'fixtures', 'token-callee');
  const trees = require('../helpers/test-tmp').forFile(['ch-ml52-']);
  trees.hooks();
  // (every step of the load's chain that would make or register anything, stubbed: only its answer is asserted)
  const stubs = () => [
    [require('../../lib/module-data'), 'ensureDirs', () => Promise.resolve({root: '/sb52', data: '/sb52/data', tmp: '/sb52/tmp'})],
    [require('../../lib/data-ownership'), 'knownCode', () => []],
    [require('../../lib/data-ownership'), 'adoptWhereFree', () => Promise.resolve({})],
    [require('../../lib/fs-broker/spawn-walk'), 'emptyTmp', () => Promise.resolve()],
    [require('../../lib/single-thread-facade'), 'register', () => {}],
    [require('../../lib/remote'), 'register', () => ({notes: [], problems: [], entries: ['sb52-entry']})],
    [require('../../lib/remote'), 'unregister', (name, entries) => { unregistered.push([name, entries]); }]
  ];
  let unregistered = [];
  let config = null;
  let ModuleManager = null;
  let kept = null;
  let logged = [];
  before(() => {
    ModuleManager = require('../../lib/module-manager');
    kept = {workerThread: options.workerThread, E: LOG.E, I: LOG.I, stubs: stubs().map(([m, k, fn]) => { const was = m[k]; m[k] = fn; return [m, k, was]; })};
    options.workerThread = false;
    LOG.E = (e) => { logged.push(e); };
    LOG.I = () => {};
  });
  after(() => {
    for (const [m, k, was] of kept.stubs) m[k] = was;
    options.workerThread = kept.workerThread;
    LOG.E = kept.E;
    LOG.I = kept.I;
  });
  beforeEach(() => { logged = []; unregistered = []; config = global.DeviceConfig; });
  afterEach(() => { if (config === undefined) delete global.DeviceConfig; else global.DeviceConfig = config; });

  // token-callee loaded by a manager whose loadModuleCode is `step`, `prep(mm, answers)` run first -> the answers it gives
  async function loadWith(step, prep, at = MOD) {
    const mm = new ModuleManager();
    mm.stateRefusal = () => null;
    mm.loadModuleCode = step;
    const answers = [];
    if (prep != null) prep(mm, answers);
    mm.loadModuleFromPath(at, 'token-callee', '1.0.0', (err) => { answers.push(err); });
    for (let i = 0; i < 200 && answers.length === 0; i++) await tick(5);
    await tick(20);
    return answers;
  }

  it('a load whose own step stops before its answer is answered once, by its code', async () => {
    const answers = await loadWith(() => { throw new RangeError('sb52-step'); });
    assert.strictEqual(answers.length, 1);
    assert.ok(answers[0] != null && answers[0].code === 'LOAD_MODULE_FAIL' && answers[0].message.includes('its load stopped (RangeError)') &&
      !answers[0].message.includes('sb52-step'), String(answers[0]));
    assert.deepStrictEqual(unregistered, [['token-callee', ['sb52-entry']]]);
    unregistered = [];
    // (a step that stops once the load has answered: logged by its code, and no second answer; its remote entries are kept)
    const after = await loadWith((p, n, v, cb) => { cb(null, {}); throw new RangeError('sb52-after'); });
    assert.ok(after.length === 1 && after[0] == null, String(after));
    const said = logged.filter((e) => e != null && e.code === 'LOAD_MODULE_FAIL');
    assert.ok(said.length === 1 && said[0].message.includes('its load stopped after its answer (RangeError)') &&
      !said[0].message.includes('sb52-after'), said.map(String).join('\n'));
    assert.deepStrictEqual(unregistered, []);
  });

  const real = function(...a) { return ModuleManager.prototype.loadModuleCode.apply(this, a); };
  const refusedBy = (answers, code, text) => answers.length === 1 && answers[0] != null && answers[0].code === 'LOAD_MODULE_FAIL' &&
    answers[0].message.includes(`its load stopped (${code})`) && !answers[0].message.includes(text);

  it('a module\'s own error stops its load named by its code or kind, never its text', async () => {
    const own = require.resolve('../../lib/countinghouse-error');
    for (const [head, code] of [
      ['throw new Error(\'sb52-own-text\');', 'Error'],
      [`throw new (require(${JSON.stringify(own)}).CountinghouseError)('LOAD_MODULE_FAIL', 'sb52', 'sb52-own-text');`, 'LOAD_MODULE_FAIL']]) {
      const dir = path.join(trees.mkdtemp('ch-ml52-'), 'token-callee');
      fs.cpSync(MOD, dir, {recursive: true});
      const file = path.join(dir, 'handlers', 'tokenCallee', 'bump.js');
      fs.writeFileSync(file, `${head}\n${fs.readFileSync(file, 'utf8')}`);
      const answers = await loadWith(real, null, dir);
      assert.ok(refusedBy(answers, code, 'sb52-own-text'), `${code}: ${answers.map(String).join('\n')}`);
    }
  });

  // Under --debug with --no-workerThread, a module's own load error is
  // logged with its message: only a string data property of a real Error,
  // read without calling a getter, cut and cleaned, never its stack; the
  // answer names its code or kind alone. Otherwise its code alone.
  describe('under --debug', () => {
    let keptDebug = null;
    let keptI = null;
    let info = [];
    before(() => { keptDebug = options.debug; keptI = LOG.I; options.debug = true; LOG.I = (l) => { info.push(String(l)); }; });
    after(() => { if (keptDebug === undefined) delete options.debug; else options.debug = keptDebug; LOG.I = keptI; delete globalThis.__sb52Getter; });
    beforeEach(() => { info = []; });
    const SAID = 'module: token-callee: its load\'s error said: ';
    const saidLines = () => info.filter((l) => l.startsWith(SAID));
    const loadHead = async (head) => {
      const dir = path.join(trees.mkdtemp('ch-ml52-'), 'token-callee');
      fs.cpSync(MOD, dir, {recursive: true});
      const file = path.join(dir, 'handlers', 'tokenCallee', 'bump.js');
      fs.writeFileSync(file, `${head}\n${fs.readFileSync(file, 'utf8')}`);
      return loadWith(real, null, dir);
    };
    for (const [what, head, code] of [
      ['null', 'throw null;', 'no error code'],
      ['undefined', 'throw undefined;', 'no error code'],
      ['an Error whose message is a getter', 'throw Object.defineProperty(new Error(), \'message\', {get() { globalThis.__sb52Getter = true; return \'sb52-own-text\'; }});', 'Error'],
      ['an Error whose message is blank', 'throw new Error(\'   \');', 'Error']]) {
      it(`${what}: refused by its code or kind, and no message is logged`, async () => {
        const answers = await loadHead(head);
        assert.ok(refusedBy(answers, code, 'sb52-own-text'), answers.map(String).join('\n'));
        assert.deepStrictEqual(saidLines(), []);
        assert.strictEqual(globalThis.__sb52Getter, undefined, 'the getter is never called');
      });
    }
    it('an Error: its message is logged, cut and cleaned; the answer names its kind alone', async () => {
      // (two characters the log cleans, each a space; then cut at 512)
      const answers = await loadHead(`throw new TypeError('sb52-own-text' + String.fromCharCode(7) + String.fromCharCode(0x202e) + 'x'.repeat(2000));`);
      assert.ok(refusedBy(answers, 'TypeError', 'sb52-own-text'), answers.map(String).join('\n'));
      const said = saidLines();
      assert.strictEqual(said.length, 1, info.join('\n'));
      assert.strictEqual(said[0], `${SAID}sb52-own-text  ${'x'.repeat(512 - 15)} (shown under --debug)`);
    });
    it('in worker mode, no message is logged, whatever thread its load ran in', async () => {
      options.workerThread = true;
      try {
        const dir = path.join(trees.mkdtemp('ch-ml52-'), 'token-callee');
        fs.cpSync(MOD, dir, {recursive: true});
        const file = path.join(dir, 'handlers', 'tokenCallee', 'bump.js');
        fs.writeFileSync(file, `throw new TypeError('sb52-own-text');\n${fs.readFileSync(file, 'utf8')}`);
        const mm = new ModuleManager();
        const answers = [];
        mm.loadModuleCode(dir, 'token-callee', '1.0.0', (err) => { answers.push(err); });
        for (let i = 0; i < 200 && answers.length === 0; i++) await tick(5);
        assert.ok(refusedBy(answers, 'TypeError', 'sb52-own-text'), answers.map(String).join('\n'));
        assert.deepStrictEqual(saidLines(), []);
      } finally { options.workerThread = false; }
    });
    it('without --debug, no message is logged', async () => {
      options.debug = false;
      try {
        const answers = await loadHead('throw new TypeError(\'sb52-own-text\');');
        assert.ok(refusedBy(answers, 'TypeError', 'sb52-own-text'), answers.map(String).join('\n'));
        assert.deepStrictEqual(saidLines(), []);
      } finally { options.debug = true; }
    });
  });

  it('an error while a module\'s handlers are loaded is the module\'s own', async () => {
    const handlerMap = require('../../lib/handler-map');
    const {CountinghouseError} = require('../../lib/countinghouse-error');
    const was = handlerMap.loadConventionHandlers;
    handlerMap.loadConventionHandlers = () => { throw new CountinghouseError('LOAD_MODULE_FAIL', 'sb52', 'sb52-own-text'); };
    try {
      const answers = await loadWith(real);
      assert.ok(refusedBy(answers, 'LOAD_MODULE_FAIL', 'sb52-own-text'), answers.map(String).join('\n'));
    } finally { handlerMap.loadConventionHandlers = was; }
  });

  it('a reload stopped by the module\'s own error is refused by its code or kind, never its text', async () => {
    const dir = path.join(trees.mkdtemp('ch-ml52-'), 'token-callee');
    fs.cpSync(MOD, dir, {recursive: true});
    const file = path.join(dir, 'handlers', 'tokenCallee', 'bump.js');
    fs.writeFileSync(file, `throw new Error('sb52-own-text');\n${fs.readFileSync(file, 'utf8')}`);
    const mm = new ModuleManager();
    const reasons = [];
    mm.unloadModule = (name, reason, cb) => { reasons.push(reason); return cb(); };
    const answers = [];
    mm.reloadModule(dir, (err) => { answers.push(err); });
    for (let i = 0; i < 200 && answers.length === 0; i++) await tick(5);
    assert.ok(refusedBy(answers, 'Error', 'sb52-own-text'), answers.map(String).join('\n'));
    assert.ok(reasons.length === 1 && !reasons[0].includes('sb52-own-text'), reasons.join('\n'));
  });

  it('a load whose device config can\'t be applied is refused, by its code', async () => {
    const conf = trees.mkdtemp('ch-ml52-');
    fs.writeFileSync(path.join(conf, 'token-callee.json'), '{"sb52": 1}');
    const was = options.deviceConfigPath;
    options.deviceConfigPath = conf;
    // (one the device configs before it left that can't be copied; restored after each row)
    global.DeviceConfig = {other: BigInt(1)};
    try {
      const answers = await loadWith(real, (mm) => { mm.instantiateModule = () => ({instance: new EventEmitter()}); });
      assert.ok(refusedBy(answers, 'TypeError', 'BigInt'), answers.map(String).join('\n'));
      assert.ok(!Object.hasOwn(global.DeviceConfig, 'sb52'), 'the refused load\'s config is not kept');
    } finally {
      if (was === undefined) delete options.deviceConfigPath; else options.deviceConfigPath = was;
    }
  });

  it('a load stopped while it is told on is unloaded before its refusal', async () => {
    const EventEmitter = require('events');
    let left = null;
    const answers = await loadWith(function(...a) { return ModuleManager.prototype.loadModuleCode.apply(this, a); }, (mm, said) => {
      mm.instantiateModule = () => ({instance: new EventEmitter()});
      // (registered, then a throw)
      mm.removeAllListeners('moduleload');
      mm.on('moduleload', (name, module) => { mm.modules[name] = module; throw new RangeError('sb52-told'); });
      mm.unloadModule = (name, reason, cb) => { left = said.length; delete mm.modules[name]; return cb(); };
    });
    assert.ok(answers.length === 1 && answers[0] != null && answers[0].code === 'LOAD_MODULE_FAIL' &&
      answers[0].message.includes('its load stopped (RangeError)') && !answers[0].message.includes('sb52-told'), String(answers));
    assert.strictEqual(left, 0, 'unloaded before its refusal');
  });

  it('an unload that stops, and an answer that stops, are each logged by their code', async () => {
    // (registered, then a throw; the unload is the real one)
    const registered = (onPurge) => (mm) => {
      mm.instantiateModule = () => ({instance: new EventEmitter()});
      mm.removeAllListeners('moduleload');
      mm.on('moduleload', (name, module) => { mm.modules[name] = module; throw new RangeError('sb52-told'); });
      mm.on('purgedevice', onPurge);
      held = mm;
    };
    let held = null;
    const said = (text) => logged.filter((e) => e != null && e.code === 'LOAD_MODULE_FAIL' && e.message.includes(text)).length;
    const unload = await loadWith(real, registered(() => { throw new TypeError('sb52-unload'); }));
    assert.ok(refusedBy(unload, 'RangeError', 'sb52-told'), unload.map(String).join('\n'));
    assert.ok(said('its unload stopped (TypeError)') === 1 && said('sb52-unload') === 0, logged.map(String).join('\n'));
    assert.ok(held.modules['token-callee'] === undefined, 'no longer held');
    logged = [];
    const answered = await loadWith(function(p, n, v, cb, ...rest) {
      return real.call(this, p, n, v, (err) => { cb(err); throw new TypeError('sb52-answer'); }, ...rest);
    }, registered((m, reason, cb) => cb()));
    assert.ok(refusedBy(answered, 'RangeError', 'sb52-told'), answered.map(String).join('\n'));
    assert.ok(said('its load stopped after its answer (TypeError)') === 1 && said('its unload stopped') === 0 && said('sb52-answer') === 0,
      logged.map(String).join('\n'));
  });

  it('a load refused while its device is made is not counted again', async () => {
    const instance = new EventEmitter();
    instance.on('discover', () => { throw new RangeError('sb52-made'); });
    const counted = [];
    const answers = await loadWith(real, (mm) => {
      mm.instantiateModule = () => ({instance});
      mm.on('purgedevice', (m, reason, cb) => cb());
      mm.startupDiscovery(['token-callee']);
      mm.moduleDiscovered = (name) => { counted.push(name); };
    });
    assert.ok(refusedBy(answers, 'RangeError', 'sb52-made'), answers.map(String).join('\n'));
    assert.strictEqual(instance.listenerCount('devicereported'), 0, 'no longer waited for');
    instance.emit('devicereported');
    await tick(20);
    assert.deepStrictEqual(counted, []);
  });

  it('a load refused while its device is made after the start ends its discovery', async () => {
    const instance = new EventEmitter();
    instance.on('discover', () => { throw new RangeError('sb52-made'); });
    const counted = [];
    const answers = await loadWith(real, (mm) => {
      mm.instantiateModule = () => ({instance});
      mm.on('purgedevice', (m, reason, cb) => cb());
      mm.moduleDiscovered = (name) => { counted.push(name); };
    });
    assert.ok(refusedBy(answers, 'RangeError', 'sb52-made'), answers.map(String).join('\n'));
    instance.emit('devicereported');
    await tick(20);
    assert.deepStrictEqual(counted, ['token-callee']);
  });

  it('a step of an unload that stops leaves no device of its module listed', async () => {
    const CHUtil = require('../../lib/countinghouse-util');
    const CHDevice = require('../../lib/countinghouse-device');
    const DeviceManager = require('../../lib/device-manager');
    const id = require('../../lib/call-address').deviceIDForName('sb52-listed');
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    let ran = 0;
    const was = CHUtil.deviceLog;
    const reasons = [];
    CHUtil.deviceLog = (device, reason) => { reasons.push(reason); throw new RangeError('sb52-log'); };
    try {
      const answers = await loadWith(real, (mm) => {
        dm.moduleManager = mm;
        mm.instantiateModule = () => ({instance: new EventEmitter()});
        mm.on('purgedevice', dm.onPurgeDevice.bind(dm));
        // (registered, its device listed, then a throw)
        mm.removeAllListeners('moduleload');
        mm.on('moduleload', (name, module) => {
          mm.modules[name] = module;
          dm.deviceMap[id] = Object.assign(Object.create(CHDevice.prototype), {module, modulePath: MOD, online: true,
            deviceControl: (serviceID, actionName, args, cb) => { ran += 1; cb(null, {}); }});
          throw new RangeError('sb52-told');
        });
      });
      assert.ok(refusedBy(answers, 'RangeError', 'sb52-told'), answers.map(String).join('\n'));
      assert.deepStrictEqual(reasons, ['LOAD FAILED'], 'the step that stops ran');
      assert.ok(dm.deviceMap[id] === undefined, 'no longer listed');
      let refused = null;
      dm.invokeDeviceActionNow(id, 'urn:sb52', 'act', {}, (err) => { refused = err; });
      assert.ok(refused != null && refused.code === 'DEVICE_NOT_FOUND' && ran === 0, `${refused} ran ${ran}`);
    } finally { CHUtil.deviceLog = was; }
  });
});

describe('module-loading 52: a spawn whose own step stops', function() {
  this.timeout(30000);
  const path = require('path');
  const MOD = path.join(__dirname, '..', 'fixtures', 'token-callee');
  const remote = require('../../lib/remote');
  let ModuleManager = null;
  let kept = null;
  const unregistered = [];
  before(() => {
    ModuleManager = require('../../lib/module-manager');
    kept = {workerThread: options.workerThread, E: LOG.E, I: LOG.I, W: LOG.W, register: remote.register, unregister: remote.unregister};
    options.workerThread = true;
    LOG.E = () => {};
    LOG.I = () => {};
    LOG.W = () => {};
    remote.register = () => ({notes: [], problems: [], entries: ['sb52-entry']});
    remote.unregister = (name, entries) => { unregistered.push([name, entries]); };
  });
  after(() => {
    Object.assign(remote, {register: kept.register, unregister: kept.unregister});
    options.workerThread = kept.workerThread;
    LOG.E = kept.E;
    LOG.I = kept.I;
    LOG.W = kept.W;
  });

  it('a spawn that stops once its remote entries are registered is refused once, by its code, and they are unregistered', () => {
    const mm = new ModuleManager();
    mm.manifestPins.pin = () => { throw new RangeError('sb52-pin'); };
    const answers = [];
    assert.doesNotThrow(() => mm.spawnModuleWorker(MOD, 'token-callee', '1.0.0', (err) => answers.push(err), () => true, true));
    assert.ok(answers.length === 1 && answers[0] != null && answers[0].code === 'LOAD_MODULE_FAIL' &&
      answers[0].message.includes('its load stopped (RangeError)') && !answers[0].message.includes('sb52-pin'), answers.map(String).join('\n'));
    assert.deepStrictEqual(unregistered, [['token-callee', ['sb52-entry']]]);
  });
});

// A worker's load error, as the main thread answers and logs it: rebuilt
// from the error's code or kind, read by main's own check, and the handler
// file only when the api.json main read declares it;
// nothing else of the reply (CountinghouseError.fromReplyFields revives it
// as the reply came). Server-free.
describe('module-loading 52: a worker\'s load error, as main answers it', function() {
  this.timeout(30000);
  const fs = require('fs');
  const path = require('path');
  const {CountinghouseError} = require('../../lib/countinghouse-error');
  const trees = require('../helpers/test-tmp').forFile(['ch-ml52w-']);
  trees.hooks();
  let ModuleManager = null;
  let dir = null;
  before(() => { ModuleManager = require('../../lib/module-manager'); });
  beforeEach(() => {
    dir = trees.mkdtemp('ch-ml52w-');
    fs.mkdirSync(path.join(dir, 'handlers', 'svc'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'handlers', 'svc', 'a.js'), 'module.exports = async () => ({output: {}});\n');
  });
  const replied = (fields) => CountinghouseError.fromReplyFields(Object.assign({errCode: 'LOAD_MODULE_FAIL'}, fields));
  // (the api.json main read: service svc, action a)
  const SPEC = {device: {friendlyName: 'm', serviceList: {'urn:t:serviceID:svc': {actionList: [{name: 'a'}]}}}};
  const answered = (fields) => ModuleManager.workerLoadError(replied(fields), 'm', SPEC);
  const HEAD = 'Module load failed: m ';
  const odd = () => `ml52-own-text${'Z'.repeat(600)}${String.fromCharCode(10)}${String.fromCharCode(0x202e)}`;

  it('a worker\'s load error is named by its code, its kind or "no error code", and a handler file of main\'s api.json', () => {
    for (const line of ['handlers/svc/a.js: its load stopped (EACCES)', 'handlers/svc/a.js: its load stopped (TypeError)',
      'handlers/svc/a.js: its load stopped (no error code)', 'its load stopped (TypeError)', 'api.json could not be read (SyntaxError)']) {
      const e = answered({errMsg: HEAD + line});
      assert.ok(e instanceof CountinghouseError && e.code === 'LOAD_MODULE_FAIL', String(e));
      assert.strictEqual(e.message, HEAD + line);
    }
  });

  it('a worker\'s load error that says anything else is named by its code alone', () => {
    for (const [fields, line] of [
      [{errMsg: `${HEAD}handlers/svc/a.js: ml52-own-text`}, 'handlers/svc/a.js: its load stopped (no error code)'],
      [{errMsg: `${HEAD}handlers/svc/a.js: its load stopped (${odd()})`}, 'handlers/svc/a.js: its load stopped (no error code)'],
      [{errMsg: `${HEAD}${odd()}`}, 'its load stopped (no error code)'],
      [{errMsg: `${HEAD}handlers/svc/b.js: its load stopped (TypeError)`}, 'its load stopped (TypeError)'],
      [{errMsg: `${HEAD}handlers/../a.js: its load stopped (TypeError)`}, 'its load stopped (TypeError)'],
      [{errMsg: `${HEAD}handlers/svc/a.js/x.js: its load stopped (TypeError)`}, 'its load stopped (TypeError)'],
      [{errMsg: 'ml52-own-text', errCode: 'EACCES'}, 'its load stopped (EACCES)'],
      [{errMsg: 'ml52-own-text', errCode: odd()}, 'its load stopped (no error code)'],
      [{errMsg: 'ml52-own-text', errOrigin: 'module', errCode: 'ML52_OWN'}, 'its load stopped (ML52_OWN)'],
      [{errMsg: 'ml52-own-text', errOrigin: 'module', errCode: 'LOAD_MODULE_FAIL'}, 'its load stopped (MODULE_CODE_RESERVED)']]) {
      const e = answered(fields);
      assert.ok(e instanceof CountinghouseError && e.code === 'LOAD_MODULE_FAIL', String(e));
      assert.strictEqual(e.message, HEAD + line);
    }
  });

  it('a handler file is named only as main\'s api.json declares it, whatever is on disk', () => {
    // (on disk: main reads none of it)
    fs.writeFileSync(path.join(dir, 'handlers', 'svc', 'outside.js'), '');
    assert.strictEqual(answered({errMsg: `${HEAD}handlers/svc/outside.js: its load stopped (TypeError)`}).message, `${HEAD}its load stopped (TypeError)`);
    // (declared, and not on disk: named)
    fs.rmSync(path.join(dir, 'handlers', 'svc', 'a.js'));
    assert.strictEqual(answered({errMsg: `${HEAD}handlers/svc/a.js: its load stopped (TypeError)`}).message, `${HEAD}handlers/svc/a.js: its load stopped (TypeError)`);
  });

  it('a worker\'s handler-mismatch refusal keeps its code, and none of the worker\'s or the disk\'s words', () => {
    const name = (process.platform === 'win32') ? `ml52-own-name${'Z'.repeat(150)}.js`
      : `ml52-own-name${String.fromCharCode(10)}${String.fromCharCode(0x202e)}${'Z'.repeat(200)}.js`;
    fs.writeFileSync(path.join(dir, 'handlers', 'svc', name), '');
    const e = answered({errCode: 'MODULE_HANDLER_MISMATCH', errMsg: 'ml52-own-text'});
    assert.ok(e instanceof CountinghouseError && e.code === 'MODULE_HANDLER_MISMATCH', String(e));
    assert.ok(e.message.endsWith('m handler map (from handlers/ directory) does not match api.json; `countinghouse-validate`, run on the module\'s folder, lists the handler files that don\'t match'), e.message);
    assert.ok(!e.message.includes('ml52-own'), e.message);
  });

  it('a worker\'s module-path refusal is named by its code alone', () => {
    const e = answered({errCode: 'INVALID_MODULE_PATH', errMsg: 'ml52-own-text'});
    assert.ok(e instanceof CountinghouseError && e.code === 'LOAD_MODULE_FAIL', String(e));
    assert.strictEqual(e.message, `${HEAD}its load stopped (INVALID_MODULE_PATH)`);
  });

  it('main\'s own answer to a worker\'s load passes as it is', () => {
    const own = new CountinghouseError('MODULE_LOAD_TIMEOUT', 'm', 'no answer within 1 s');
    assert.ok(ModuleManager.workerLoadError(own, 'm', SPEC) === own);
  });
});
