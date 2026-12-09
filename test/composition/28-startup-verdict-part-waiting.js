'use strict';
// The startup verdict of a device whose only failure is parts not loaded
// that are on their way (the supervisor starting one again after a start
// that waited for a folder, lib/module-manager.js startWaiting, or a crash;
// one started and not yet registered; a load of one under way): listed,
// unbound, as a module loaded after the start whose part is not there yet --
// never dropped for a part on its way. Whether a part is on its way is
// main's own records, never anything a worker said; one with no record,
// suspended, or a mix with a module never loaded: dropped as before. A part
// no longer on its way (given up on, unloaded by the operator, a load of it
// failed: 'partended'; or so at a later verdict) drops the device then, as
// its verdict would have (DeviceManager dropWaitingOn).
// Server-free: worker proxies, the pass's own helpers stubbed (verification,
// the relay into the worker), the real ModuleSupervisor on a fake clock.
const assert = require('assert');
const LOG = require('../../lib/logger');
const DeviceManager = require('../../lib/device-manager');
const WorkerMessage = require('../../lib/worker-message');
const ModuleSupervisor = require('../../lib/module-supervisor');
const ModuleManager = require('../../lib/module-manager');
const callAddress = require('../../lib/call-address');

describe('composition 28: a startup verdict waiting on a part the supervisor is starting again', () => {
  // a worker proxy for module `name`, hosting the device named `name`, that declares `calls`
  const proxy = (name, calls = []) => {
    const wm = Object.create(WorkerMessage.prototype);
    const deviceID = callAddress.deviceIDForName(name);
    Object.assign(wm, {hostModuleName: name, deviceList: {[deviceID]: {device: {friendlyName: name}}},
      packageInfo: {name, countinghouse: {calls}}, modulePath: `/m/${name}`});
    return {wm, deviceID};
  };
  // a not-loaded target's error, as verifyComposition gives it: every missing module named, each with its own error
  const notThere = (m) => new Error(`declares "${m}/svc.act" in /m/c/package.json, but module "${m}" is not loaded`);
  const notLoaded = (missing) => {
    const errors = missing.map(notThere);
    const err = errors.length > 0 ? errors[0] : notThere('none');
    Object.defineProperty(err, 'targetNotFound', {value: true, enumerable: false});
    Object.defineProperty(err, 'missingModules', {value: missing, enumerable: false});
    Object.defineProperty(err, 'missingErrors', {value: errors, enumerable: false});
    return err;
  };

  // modules: {name: calls}; missing: {name: [modules not loaded]}; supervisor: what it records
  function manager({modules, missing, supervisor}) {
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.notifyDeviceLoad = {};
    dm.purgedAtVerdict = new Map();
    dm.waitingOnPart = new Map();
    dm.moduleManager = {supervisor};
    dm.moduleOfDevice = (id) => Object.keys(modules).find((n) => callAddress.deviceIDForName(n) === id);
    const rec = {relayed: [], cleared: [], discovered: 0, toolsets: 0};
    const wms = {};
    for (const [name, calls] of Object.entries(modules)) {
      const {wm, deviceID} = proxy(name, calls);
      dm.deviceMap[deviceID] = wm;
      wms[name] = wm;
    }
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) =>
      (missing[moduleName] != null ? cb(notLoaded(missing[moduleName])) : cb(null, {identity: 'key', allowed: {}, targets: []}));
    dm.relayComposition = (wm, msg, cb) => {
      rec.relayed.push([wm.hostModuleName, msg.release === true ? 'released' : (msg.identity != null ? 'bound' : 'unbound')]);
      cb(null);
    };
    dm.clearBinding = (wm) => { rec.cleared.push(wm.hostModuleName); };
    dm.forgetDecision = () => {};
    dm.toolsetChanged = () => { rec.toolsets += 1; };
    dm.announceReady = () => {};
    dm.announceDiscovered = () => { rec.discovered += 1; };
    return {dm, rec, wms};
  }
  const listed = (dm, name) => Object.hasOwn(dm.deviceMap, callAddress.deviceIDForName(name));
  // the real supervisor, on a fake clock: `waiting` started again after a wait, `suspended` given up on
  function supervisor({waiting = [], suspended = []} = {}) {
    const s = new ModuleSupervisor({now: () => 0, setTimer: () => ({}), clearTimer: () => {}, restart: () => {}});
    for (const n of waiting.concat(suspended)) s.waiting(n, 'a folder held', {}, {modulePath: `/m/${n}`, version: '1.0.0'});
    for (const n of suspended) s.suspend(n, 'given up');
    return s;
  }

  // the supervisor gives up on `name`: its record suspended, then the part's end told
  const giveUp = (dm, name) => {
    if (dm.moduleManager.supervisor != null) dm.moduleManager.supervisor.suspend(name, 'given up');
    dm.dropWaitingOn(name);
  };

  let errorLevel;
  let logged = [];
  before(() => { LOG.createLogger(); errorLevel = LOG.E; LOG.E = (e) => { logged.push(e != null ? e.message : e); }; });
  beforeEach(() => { logged = []; });
  after(() => { LOG.E = errorLevel; });

  it('its part on its way: listed, unbound, and the start still discovered', () => {
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    assert.ok(listed(dm, 'c'));
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound']]);
    assert.deepStrictEqual(rec.cleared, ['c']);
    assert.strictEqual(rec.discovered, 1);
    assert.ok(dm.waitingOnPart.has(callAddress.deviceIDForName('c')));
    assert.ok(!dm.purgedAtVerdict.has(callAddress.deviceIDForName('c')));
  });

  it('dropped as before: a part with no record of the supervisor\'s, one suspended, a mix with a module never loaded, no supervisor', () => {
    const cases = [
      {missing: ['p'], supervisor: supervisor()},
      {missing: ['p'], supervisor: supervisor({suspended: ['p']})},
      {missing: ['p', 'q'], supervisor: supervisor({waiting: ['p']})},
      {missing: ['p'], supervisor: null},
      {missing: [], supervisor: supervisor({waiting: ['p']})},
    ];
    for (const k of cases) {
      const {dm, rec} = manager({modules: {c: ['p/svc.act', 'q/svc.act']}, missing: {c: k.missing}, supervisor: k.supervisor});
      dm.verificationPass(null);
      const label = JSON.stringify(k.missing) + (k.supervisor == null ? ' (no supervisor)' : '');
      assert.ok(!listed(dm, 'c'), label);
      assert.ok(dm.purgedAtVerdict.has(callAddress.deviceIDForName('c')), label);
      assert.strictEqual(dm.waitingOnPart.size, 0, label);
      assert.deepStrictEqual(rec.relayed, [['c', 'released']], label);
      assert.strictEqual(rec.discovered, 1, label);
    }
  });

  it('a re-verification is unchanged: unbound on a failure, never dropped, and no wait recorded', () => {
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor()});
    dm._compositionStartupDone = true;
    dm.verificationPass(null);
    assert.ok(listed(dm, 'c'));
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound']]);
    assert.strictEqual(dm.waitingOnPart.size, 0);
  });

  it('bound once the part loads (the full pass its load runs): no longer waiting', () => {
    const missing = {c: ['p']};
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    delete missing.c;
    dm.verificationPass(null);
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound'], ['c', 'bound']]);
    assert.strictEqual(dm.waitingOnPart.size, 0);
    giveUp(dm, 'p');
    assert.ok(listed(dm, 'c'), 'a bound device is not dropped when the part is given up on later');
  });

  it('the part loads but the device fails otherwise (unbound, as any re-verification): no longer waiting, so a later give-up leaves it', () => {
    const missing = {c: ['p']};
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    const revoked = new Error('c: its grant is gone');
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => cb(revoked);
    dm.verificationPass(null);
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound'], ['c', 'unbound']]);
    assert.strictEqual(dm.waitingOnPart.size, 0);
    giveUp(dm, 'p');
    assert.ok(listed(dm, 'c'));
  });

  it('re-verified while its parts are still on their way: still waiting, on the parts missing now', () => {
    const missing = {c: ['p', 'r']};
    const {dm} = manager({modules: {c: ['p/svc.act', 'r/svc.act']}, missing, supervisor: supervisor({waiting: ['p', 'r']})});
    dm.verificationPass(null);
    missing.c = ['r'];
    dm.verificationPass(null);
    giveUp(dm, 'p');
    assert.ok(listed(dm, 'c'), 'p is there now: its give-up is not this device\'s');
    logged = [];
    giveUp(dm, 'r');
    assert.ok(!listed(dm, 'c'));
    assert.deepStrictEqual(logged, ['declares "r/svc.act" in /m/c/package.json, but module "r" is not loaded']);
  });

  it('the supervisor gives up on the part: dropped then, as its verdict would have; only the devices waiting on that part', () => {
    const {dm, rec} = manager({modules: {c: ['p/svc.act'], d: ['r/svc.act']}, missing: {c: ['p'], d: ['r']}, supervisor: supervisor({waiting: ['p', 'r']})});
    dm.verificationPass(null);
    const before = rec.toolsets;
    dm.dropWaitingOn('other');
    assert.ok(listed(dm, 'c') && listed(dm, 'd'));
    logged = [];
    giveUp(dm, 'p');
    assert.ok(!listed(dm, 'c'));
    assert.deepStrictEqual(logged, ['declares "p/svc.act" in /m/c/package.json, but module "p" is not loaded'], 'the verdict\'s own line for that part');
    assert.ok(dm.purgedAtVerdict.get(callAddress.deviceIDForName('c')) === 'c');
    assert.ok(listed(dm, 'd'));
    assert.strictEqual(rec.toolsets, before + 1);
    assert.ok(!dm.waitingOnPart.has(callAddress.deviceIDForName('c')));
  });

  it('given up on after the device was replaced under its ID (a restart of its own): the new one is not dropped', () => {
    const {dm} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    const id = callAddress.deviceIDForName('c');
    const replaced = proxy('c', ['p/svc.act']).wm;
    dm.deviceMap[id] = replaced;
    giveUp(dm, 'p');
    assert.ok(dm.deviceMap[id] === replaced);
    assert.strictEqual(dm.waitingOnPart.size, 0);
  });

  it('a part named at two addresses: its give-up logs the line the verdict logged, its first', () => {
    const {dm} = manager({modules: {c: ['p/svc.a', 'p/svc.b']}, missing: {}, supervisor: supervisor({waiting: ['p']})});
    const errors = ['p/svc.a', 'p/svc.b'].map((a) => new Error(`declares "${a}" in /m/c/package.json, but module "p" is not loaded`));
    Object.defineProperty(errors[0], 'targetNotFound', {value: true, enumerable: false});
    Object.defineProperty(errors[0], 'missingModules', {value: ['p', 'p'], enumerable: false});
    Object.defineProperty(errors[0], 'missingErrors', {value: errors, enumerable: false});
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => cb(errors[0]);
    dm.verificationPass(null);
    logged = [];
    giveUp(dm, 'p');
    assert.ok(!listed(dm, 'c'));
    assert.deepStrictEqual(logged, ['declares "p/svc.a" in /m/c/package.json, but module "p" is not loaded']);
  });

  it('a throw while one waiting device is dropped is logged: the others still go, and the give-up goes on', () => {
    const {dm} = manager({modules: {c: ['p/svc.act'], d: ['p/svc.act']}, missing: {c: ['p'], d: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    let throws = 1;
    dm.toolsetChanged = () => { if (throws-- > 0) throw new Error('the toolset could not be told'); };
    logged = [];
    giveUp(dm, 'p');
    assert.ok(!listed(dm, 'c') && !listed(dm, 'd'));
    assert.ok(logged.includes('the toolset could not be told'), logged.join('\n'));
    assert.strictEqual(dm.waitingOnPart.size, 0);
  });

  it('a part no longer on its way at a later verdict (suspended before its give-up is told): dropped then, as at the start', () => {
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    dm.moduleManager.supervisor.suspend('p', 'given up');
    const before = rec.toolsets;
    dm.verificationPass(null);
    assert.ok(!listed(dm, 'c'));
    assert.ok(dm.purgedAtVerdict.get(callAddress.deviceIDForName('c')) === 'c');
    assert.strictEqual(dm.waitingOnPart.size, 0);
    assert.strictEqual(rec.toolsets, before + 1);
  });

  it('a part started and not yet registered (running), or a load of it under way, is on its way: the wait stays', () => {
    const {dm} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    dm.moduleManager.supervisor.track('p', {modulePath: '/m/p', version: '1.0.0'});
    dm.verificationPass(null);
    assert.ok(listed(dm, 'c') && dm.waitingOnPart.has(callAddress.deviceIDForName('c')), 'running, its devices not yet registered');
    dm.moduleManager.supervisor.clear('p');
    let pending = true;
    dm.moduleManager.loadPending = (n) => n === 'p' && pending;
    dm.verificationPass(null);
    assert.ok(listed(dm, 'c') && dm.waitingOnPart.has(callAddress.deviceIDForName('c')), 'a load under way');
    pending = false;
    dm.dropWaitingOn('p');
    assert.ok(!listed(dm, 'c'), 'the load ended without it: no longer on its way');
  });

  it('the part registers and the pass binds the device: the wait ends, nothing left to drop later', () => {
    const missing = {c: ['p']};
    const {dm, rec} = manager({modules: {c: ['p/svc.act']}, missing, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    dm.moduleManager.supervisor.track('p', {modulePath: '/m/p', version: '1.0.0'});
    delete missing.c;
    dm.verificationPass(null);
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound'], ['c', 'bound']]);
    assert.strictEqual(dm.waitingOnPart.size, 0);
    giveUp(dm, 'p');
    assert.ok(listed(dm, 'c'));
  });

  it('a part ended while it is still on its way (a load of it waited again) keeps the wait', () => {
    const {dm} = manager({modules: {c: ['p/svc.act']}, missing: {c: ['p']}, supervisor: supervisor({waiting: ['p']})});
    dm.verificationPass(null);
    dm.dropWaitingOn('p');
    assert.ok(listed(dm, 'c') && dm.waitingOnPart.has(callAddress.deviceIDForName('c')));
  });

  describe('the part\'s end, told by the module manager (partended)', () => {
    // a module manager by hand: the real prototype, a real supervisor on a fake clock, no workers
    const mmWith = () => {
      const sup = new ModuleSupervisor({now: () => 0, setTimer: () => ({}), clearTimer: () => {}, restart: () => {}});
      const mm = Object.assign(Object.create(ModuleManager.prototype), {modules: {}, generations: {}, spawnsPending: {}, supervisor: sup,
        endedDevices: {}, lifecycle: {live: () => null}});
      const told = [];
      mm.on('partended', (n) => told.push(n));
      return {mm, sup, told};
    };

    it('the supervisor gives up: told once its record holds the code it gave up with', () => {
      const {mm, sup} = mmWith();
      sup.waiting('p', 'held', {}, {modulePath: '/m/p', version: '1.0.0'});
      sup.suspend('p', 'given up');
      const seen = [];
      mm.on('partended', (n) => seen.push(sup.records[n].givenUpCode));
      mm.givenUp('p', 'MODULE_SANDBOX_REFUSED');
      assert.deepStrictEqual(seen, ['MODULE_SANDBOX_REFUSED']);
    });

    it('an operator unload of a waiting part: told, and the part no longer on its way; a reload\'s own unload is not', (done) => {
      const {mm, sup, told} = mmWith();
      sup.waiting('p', 'held', {}, {modulePath: '/m/p', version: '1.0.0'});
      mm.unloadModuleExternal('p', () => {
        assert.deepStrictEqual(told, ['p']);
        assert.ok(sup.status('p') == null && mm.loadPending('p') !== true);
        sup.waiting('p', 'held', {}, {modulePath: '/m/p', version: '1.0.0'});
        mm.unloadModuleExternal('p', () => {
          assert.deepStrictEqual(told, ['p'], 'a reload\'s unload: the load that follows decides');
          done();
        }, 'reload');
      });
    });

    it('a load of the part: under way while its spawn runs; one that fails is told, one that waits or is superseded is not', () => {
      const {mm, told} = mmWith();
      mm.keepRetainedForReload = () => {};
      const answers = [];
      const pendingSeen = [];
      mm.spawnModuleWorker = (p, n, v, cb) => { pendingSeen.push(mm.loadPending(n)); answers.shift()(cb); };
      const failed = Object.assign(new Error('broken'), {code: 'LOAD_MODULE_FAIL'});
      answers.push((cb) => cb(failed));
      mm.loadModuleByWorker('/m/p', 'p', '1.0.0', () => {});
      assert.deepStrictEqual(pendingSeen, [true]);
      assert.deepStrictEqual(told, ['p'], 'a load that failed');
      assert.ok(mm.loadPending('p') !== true);
      mm.startWaiting = () => {};
      answers.push((cb) => cb(Object.assign(new Error('held'), {code: 'MODULE_START_WAITING'})));
      mm.loadModuleByWorker('/m/p', 'p', '1.0.0', () => {});
      assert.deepStrictEqual(told, ['p'], 'a load that waits: on its way again');
      answers.push((cb) => { mm.nextGeneration('p'); assert.ok(mm.loadPending('p') !== true, 'superseded: not under way'); cb(failed); });
      mm.loadModuleByWorker('/m/p', 'p', '1.0.0', () => {});
      assert.deepStrictEqual(told, ['p'], 'a superseded load: the action that superseded it decides');
    });

    it('a load of the part whose spawn throws before it answers: refused by the error\'s kind, and told', () => {
      const {mm, told} = mmWith();
      mm.keepRetainedForReload = () => {};
      mm.spawnModuleWorker = () => { throw new RangeError('sb28-detail'); };
      const answers = [];
      assert.doesNotThrow(() => mm.loadModuleByWorker('/m/p', 'p', '1.0.0', (err) => answers.push(err)));
      assert.strictEqual(answers.length, 1);
      assert.ok(answers[0] != null && answers[0].code === 'LOAD_MODULE_FAIL' && answers[0].message.includes('RangeError') &&
        !answers[0].message.includes('sb28-detail'), String(answers[0]));
      assert.deepStrictEqual(told, ['p']);
      assert.ok(mm.loadPending('p') !== true && mm.spawnsPending.p === 0, JSON.stringify(mm.spawnsPending));
    });

    it('a spawn that throws once its own answer is under way: answered once', async () => {
      const {mm, told} = mmWith();
      mm.keepRetainedForReload = () => {};
      mm.spawnModuleWorker = (p, name, version, cb) => { setImmediate(() => cb(null, {})); throw new RangeError('sb28-under-way'); };
      const answers = [];
      assert.doesNotThrow(() => mm.loadModuleByWorker('/m/p', 'p', '1.0.0', (err) => answers.push(err)));
      await new Promise((r) => setImmediate(() => setImmediate(r)));
      assert.strictEqual(answers.length, 1, answers.map(String).join('\n'));
      assert.deepStrictEqual(told, ['p']);
      assert.ok(mm.spawnsPending.p === 0, JSON.stringify(mm.spawnsPending));
    });
  });
});
