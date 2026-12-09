'use strict';
// A composition check that throws: the module it checks is refused.
// The pass gives each device one verdict; a throw before it is
// that device's refusal, named by the error's code or kind, never its
// message; a throw while it is given leaves that device unbound, and one
// after it leaves it standing, each logged by its kind. verifyComposition's later
// steps (each answer it waits for) are held to the same rule. A calls entry
// that is not a string is refused by its position.
// Server-free: worker proxies and the pass's own helpers stubbed, as in
// composition 28.
const assert = require('assert');
const LOG = require('../../lib/logger');
const DeviceManager = require('../../lib/device-manager');
const WorkerMessage = require('../../lib/worker-message');
const callAddress = require('../../lib/call-address');

describe('composition 29: a composition check that throws refuses its module', () => {
  let logged = [];
  let realE = null;
  let realI = null;
  before(() => {
    realE = LOG.E;
    realI = LOG.I;
    LOG.E = (e) => { logged.push(e); };
    LOG.I = () => {};
  });
  after(() => { LOG.E = realE; LOG.I = realI; });
  beforeEach(() => { logged = []; });

  const proxy = (name, calls = []) => {
    const wm = Object.create(WorkerMessage.prototype);
    const deviceID = callAddress.deviceIDForName(name);
    Object.assign(wm, {hostModuleName: name, deviceList: {[deviceID]: {device: {friendlyName: name}}},
      packageInfo: {name, countinghouse: {calls}}, modulePath: `/m/${name}`});
    return {wm, deviceID};
  };
  // modules: {name: check}, check(cb) the stubbed verifyComposition's body
  function manager(modules) {
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.notifyDeviceLoad = {};
    dm.purgedAtVerdict = new Map();
    dm.waitingOnPart = new Map();
    dm.moduleManager = {};
    dm.moduleOfDevice = (id) => Object.keys(modules).find((n) => callAddress.deviceIDForName(n) === id);
    const rec = {relayed: [], discovered: 0, ready: 0};
    for (const name of Object.keys(modules)) {
      const {wm, deviceID} = proxy(name);
      dm.deviceMap[deviceID] = wm;
    }
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => modules[moduleName](cb);
    dm.relayComposition = (wm, msg, cb) => {
      rec.relayed.push([wm.hostModuleName, msg.release === true ? 'released' : (msg.identity != null ? 'bound' : 'unbound')]);
      cb(null);
    };
    dm.clearBinding = () => {};
    dm.forgetDecision = () => {};
    dm.toolsetChanged = () => {};
    dm.announceReady = () => { rec.ready += 1; };
    dm.announceDiscovered = () => { rec.discovered += 1; };
    return {dm, rec};
  }
  const listed = (dm, name) => Object.hasOwn(dm.deviceMap, callAddress.deviceIDForName(name));
  const bound = () => (cb) => cb(null, {identity: 'key', allowed: {}, targets: []});

  it('the pass: a check that throws before its verdict refuses that module, named by the error\'s kind', () => {
    const {dm, rec} = manager({thrower: () => { throw new TypeError('sb29-detail'); }, other: bound()});
    dm.verificationPass(null);
    assert.ok(!listed(dm, 'thrower') && listed(dm, 'other'), Object.keys(dm.deviceMap).join(','));
    assert.deepStrictEqual(rec.relayed, [['thrower', 'released'], ['other', 'bound']]);
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.strictEqual(logged.length, 1);
    assert.ok(logged[0].code === 'MODULE_COMPOSITION_INVALID' && logged[0].message.includes('thrower') &&
      logged[0].message.includes('TypeError') && !logged[0].message.includes('sb29-detail'), logged[0].message);
  });

  it('a check that throws after its verdict: the verdict stands, the throw is logged by its kind', () => {
    const {dm, rec} = manager({late: (cb) => { cb(null, {identity: 'key', allowed: {}, targets: []}); throw new RangeError('sb29-after'); }, other: bound()});
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.deepStrictEqual(rec.relayed, [['late', 'bound'], ['other', 'bound']]);
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.strictEqual(logged.length, 1);
    assert.ok(logged[0].code === 'MODULE_COMPOSITION_INVALID' && logged[0].message.includes('late') &&
      logged[0].message.includes('RangeError') && !logged[0].message.includes('sb29-after'), logged[0].message);
  });

  it('a verdict that throws while it is given: that device left unbound, logged by the kind', () => {
    const {dm, rec} = manager({faulty: bound(), other: bound()});
    const relay = dm.relayComposition;
    // (its bind posted to its worker, then a throw: an unbind follows it there)
    let posted = false;
    dm.relayComposition = (wm, msg, cb) => {
      if (wm.hostModuleName === 'faulty' && posted === false) {
        posted = true;
        rec.relayed.push(['faulty', msg.identity != null ? 'bound' : 'unbound']);
        throw new RangeError('sb29-relay');
      }
      return relay(wm, msg, cb);
    };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.deepStrictEqual(rec.relayed, [['faulty', 'bound'], ['faulty', 'unbound'], ['other', 'bound']]);
    const faulty = dm.deviceMap[callAddress.deviceIDForName('faulty')];
    assert.ok(faulty.bindings[callAddress.deviceIDForName('faulty')].identity == null, 'unbound');
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.strictEqual(logged.length, 1);
    assert.ok(logged[0].code === 'MODULE_COMPOSITION_INVALID' && logged[0].message.includes('faulty') &&
      logged[0].message.includes('RangeError') && !logged[0].message.includes('sb29-relay'), logged[0].message);
  });

  it('a refusal that stops before its purge still purges its device', () => {
    const {dm, rec} = manager({refused: (cb) => cb(new Error('a target not declared')), other: bound()});
    const refusedID = callAddress.deviceIDForName('refused');
    const owner = dm.moduleOfDevice;
    dm.moduleOfDevice = (id) => { if (id === refusedID) throw new RangeError('sb29-owner'); return owner(id); };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.ok(!listed(dm, 'refused') && listed(dm, 'other'), Object.keys(dm.deviceMap).join(','));
    assert.deepStrictEqual(rec.relayed, [['refused', 'released'], ['other', 'bound']]);
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.ok(logged.some((e) => e.message.includes('its verdict stopped on an error (RangeError)')), logged.map(String).join('\n'));
  });

  it('a fault in one line of a pass with no devices is logged as the pass\'s, and its other line follows', () => {
    const {dm, rec} = manager({});
    dm.announceReady = () => { rec.ready += 1; throw new RangeError('sb29-empty'); };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.ok(rec.ready === 1 && rec.discovered === 1, JSON.stringify(rec));
    assert.ok(logged.length === 1 && logged[0].message.includes('RangeError') && !logged[0].message.includes('sb29-empty'), logged.map(String).join('\n'));
  });

  it('a fault in the pass\'s own lines is logged as the pass\'s, and its devices keep their verdicts', () => {
    const {dm, rec} = manager({first: bound(), last: bound()});
    dm.announceDiscovered = () => { rec.discovered += 1; throw new RangeError('sb29-line'); };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.deepStrictEqual(rec.relayed, [['first', 'bound'], ['last', 'bound']]);
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.strictEqual(logged.length, 1);
    assert.ok(!logged[0].message.includes('last') && !logged[0].message.includes('first') && logged[0].message.includes('RangeError') &&
      !logged[0].message.includes('sb29-line'), logged[0].message);
  });

  it('a verdict that throws while it is given leaves its device unbound', () => {
    const {dm, rec} = manager({other: bound()});
    const name = 'here';
    const id = callAddress.deviceIDForName(name);
    const device = {moduleName: name, spec: {device: {friendlyName: name}}, packageInfo: {name, countinghouse: {calls: []}}, modulePath: `/m/${name}`};
    dm.deviceMap[id] = device;
    const checks = dm.verifyComposition;
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => (deviceID === id ? bound()(cb) : checks(deviceID, spec, packageInfo, modulePath, moduleName, cb));
    dm.waitingOnPart = new (class extends Map { delete(k) { if (k === id) throw new RangeError('sb29-here'); return super.delete(k); } })();
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.ok(device._compositionSettled === true && device._composition === null, 'unbound');
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
    assert.strictEqual(logged.length, 1);
    assert.ok(logged[0].message.includes('RangeError') && !logged[0].message.includes('sb29-here'), logged[0].message);
  });

  it('a verdict that throws once its device has left the list leaves it unbound too', () => {
    // in a worker: its binding on main, and in its worker
    const {dm, rec} = manager({gone: bound()});
    dm._compositionStartupDone = true;
    const id = callAddress.deviceIDForName('gone');
    const wm = dm.deviceMap[id];
    const relay = dm.relayComposition;
    let posted = false;
    dm.relayComposition = (w, msg, cb) => {
      if (posted === true) return relay(w, msg, cb);
      posted = true;
      delete dm.deviceMap[id];
      throw new RangeError('sb29-gone');
    };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.ok(wm.bindings[id].identity === null && wm.bindings[id].targets.size === 0, 'unbound on main');
    assert.deepStrictEqual(rec.relayed, [['gone', 'unbound']]);
    // otherwise: the composition it held
    const here = manager({});
    here.dm._compositionStartupDone = true;
    const device = {moduleName: 'gone', spec: {device: {friendlyName: 'gone'}}, packageInfo: {name: 'gone', countinghouse: {calls: []}}, modulePath: '/m/gone',
      _composition: {identity: 'key'}, _compositionSettled: true};
    here.dm.deviceMap[id] = device;
    here.dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => bound()(cb);
    here.dm.waitingOnPart = new (class extends Map { delete() { delete here.dm.deviceMap[id]; throw new RangeError('sb29-gone'); } })();
    assert.doesNotThrow(() => here.dm.verificationPass(null));
    assert.ok(device._compositionSettled === true && device._composition === null, 'unbound');
  });

  it('a verdict that throws for a device waiting on a part keeps it listed, unbound', () => {
    const missing = Object.assign(new Error('a part not loaded'), {targetNotFound: true, missingModules: ['part']});
    const {dm, rec} = manager({waits: (cb) => cb(missing), other: bound()});
    dm.partsOnTheirWay = () => true;
    const relay = dm.relayComposition;
    let posted = false;
    dm.relayComposition = (w, msg, cb) => {
      if (w.hostModuleName !== 'waits' || posted === true) return relay(w, msg, cb);
      posted = true;
      throw new RangeError('sb29-waits');
    };
    assert.doesNotThrow(() => dm.verificationPass(null));
    const id = callAddress.deviceIDForName('waits');
    assert.ok(listed(dm, 'waits') && dm.waitingOnPart.has(id) && !dm.purgedAtVerdict.has(id), 'listed, and waiting on its part');
    assert.ok(dm.deviceMap[id].bindings[id].identity === null, 'unbound');
    assert.deepStrictEqual(rec.relayed, [['waits', 'unbound'], ['other', 'bound']]);
    assert.ok(rec.discovered === 1 && rec.ready === 1, JSON.stringify(rec));
  });

  it('a purge that stops partway is finished', () => {
    const {dm, rec} = manager({refused: (cb) => cb(new Error('a target not declared')), other: bound()});
    const id = callAddress.deviceIDForName('refused');
    const wm = dm.deviceMap[id];
    let changed = 0;
    dm.forgetDecision = () => { throw new RangeError('sb29-partway'); };
    dm.toolsetChanged = () => { changed += 1; };
    assert.doesNotThrow(() => dm.verificationPass(null));
    assert.ok(!listed(dm, 'refused') && !Object.hasOwn(wm.deviceList, id), 'gone from both lists');
    assert.ok(changed >= 1, 'the tool list is marked changed');
    assert.deepStrictEqual(rec.relayed, [['refused', 'released'], ['other', 'bound']]);
  });

  describe('verifyComposition\'s own steps', () => {
    const options = require('../../lib/cli-options');
    const {snapshot: optionsNow, restore: restoreOptions} = require('../helpers/options-scope');
    let kept = null;
    let envKey;
    let realResolve = null;
    before(() => {
      kept = optionsNow();
      options.debug = true;
      options.debugKey = null;
      options.authConfigPath = null;
      options.singleIdentity = false;
      options.authProvider = 'file';
      envKey = process.env.COUNTINGHOUSE_API_KEY;
      delete process.env.COUNTINGHOUSE_API_KEY;
      realResolve = callAddress.resolveAddress;
    });
    after(() => {
      callAddress.resolveAddress = realResolve;
      if (envKey !== undefined) process.env.COUNTINGHOUSE_API_KEY = envKey;
      restoreOptions(kept);
    });
    afterEach(() => { callAddress.resolveAddress = realResolve; });

    // the caller's check, its targets answered by a stubbed device query; every answer it gives,
    // waited for by turns of the event loop (bounded), then a few more for a second one
    const turn = () => new Promise((r) => setImmediate(r));
    const check = async (calls) => {
      const dm = Object.create(DeviceManager.prototype);
      dm.deviceMap = {};
      dm.emit = (ev, id, cb) => cb(null, {spec: {device: {friendlyName: 'target', serviceList: {'urn:x:serviceID:svc': {actionList: [{name: 'act'}, {name: 'act2'}]}}}}});
      const answers = [];
      dm.verifyComposition(callAddress.deviceIDForName('caller'), {device: {friendlyName: 'caller'}},
        {name: 'caller', countinghouse: {calls}}, '/m/caller', 'caller', (err, composition) => { answers.push({err, composition}); });
      for (let i = 0; i < 1000 && answers.length === 0; i++) await turn();
      for (let i = 0; i < 20; i++) await turn();
      return answers;
    };

    it('a later step that throws answers once: the module refused, named by the error\'s kind, never its message', async () => {
      callAddress.resolveAddress = () => { throw new RangeError('sb29-detail'); };
      const answers = await check(['target/svc.act']);
      assert.strictEqual(answers.length, 1);
      const {err} = answers[0];
      assert.ok(err != null && err.code === 'MODULE_COMPOSITION_INVALID' && err.message.includes('RangeError') &&
        !err.message.includes('sb29-detail'), String(err));
    });

    it('two targets whose steps both throw: one answer, and the second throw goes no further', async () => {
      callAddress.resolveAddress = () => { throw new RangeError('sb29-detail'); };
      const answers = await check(['target/svc.act', 'target/svc.act2']);
      assert.strictEqual(answers.length, 1);
      const {err} = answers[0];
      assert.ok(err != null && err.code === 'MODULE_COMPOSITION_INVALID' && err.message.includes('RangeError') &&
        !err.message.includes('sb29-detail'), String(err));
    });

    it('an entry that is not a string is refused by its position', async () => {
      const answers = await check(['target/svc.act', 42]);
      assert.strictEqual(answers.length, 1);
      const {err} = answers[0];
      assert.ok(err != null && err.code === 'MODULE_COMPOSITION_INVALID' && err.message.includes('countinghouse.calls[1]') &&
        /is not a string/.test(err.message), String(err));
    });

    it('a check with nothing wrong binds, once', async () => {
      const answers = await check(['target/svc.act']);
      assert.strictEqual(answers.length, 1);
      assert.ok(answers[0].err == null && answers[0].composition != null && answers[0].composition.allowed['target/svc.act'] === true,
        JSON.stringify(answers));
    });
  });
});
