'use strict';
// M4a, the multi-name reload's review (the Reviewer, after #423's high
// review), items 1, 2, 6 and 7, server-free:
// 1. while a unit is in progress, a full pass (some other load's) verifies
//    neither its modules nor the modules outside it that call one of them;
// 2. at the unit's end its callers outside it are re-verified fail closed,
//    except that a target not loaded (and nothing else wrong) keeps their
//    binding: their call to it answers DEVICE_NOT_FOUND, as after an
//    unload; verifyComposition says not-loaded only once every other
//    address has checked out, so a revoked grant is never hidden behind it;
// 6. a module the reload dropped is not in the unit: its callers are not
//    re-verified;
// 7. the unit's pass sets no allDevicesLoaded and drains no
//    notifyDeviceLoad: another load's window stays its own.
const assert = require('assert');
const LOG = require('../../lib/logger');
LOG.createLogger();
const DeviceManager = require('../../lib/device-manager');
const WorkerMessage = require('../../lib/worker-message');
const callAddress = require('../../lib/call-address');

describe('composition 24: a reload unit\'s pass (M4a items 1, 2, 6, 7)', () => {
  const proxy = (name, calls = []) => {
    const wm = Object.create(WorkerMessage.prototype);
    const deviceID = callAddress.deviceIDForName(name);
    Object.assign(wm, {hostModuleName: name, deviceList: {[deviceID]: {device: {friendlyName: name}}},
      packageInfo: {name, countinghouse: {calls}}, modulePath: `/m/${name}`, bindings: {[deviceID]: {identity: 'before', module: name, targets: new Set(['kept'])}}});
    return {wm, deviceID};
  };
  const notLoaded = (msg) => Object.defineProperty(new Error(msg), 'targetNotFound', {value: true});

  function manager({modules, held = [], outcomes = {}, offMap = {}}) {
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.notifyDeviceLoad = {};
    dm.allDevicesLoaded = true;
    dm._compositionStartupDone = true;
    dm.moduleManager = {isHeld: (n) => held.includes(n), units: new Set(held.length > 0 ? [{names: new Set(held)}] : [])};
    // a device out of the map (mid-switch) still says its module
    dm.moduleOfDevice = (id) => {
      for (const [n] of Object.entries(Object.assign({}, modules, offMap))) if (callAddress.deviceIDForName(n) === id) return n;
      return null;
    };
    const rec = {verified: [], relayed: [], cleared: []};
    for (const [name, calls] of Object.entries(modules)) {
      const {wm, deviceID} = proxy(name, calls);
      dm.deviceMap[deviceID] = wm;
    }
    dm.verifyComposition = (deviceID, spec, packageInfo, modulePath, moduleName, cb) => {
      rec.verified.push(moduleName);
      const o = outcomes[moduleName];
      if (o === 'not-loaded') return cb(notLoaded(`${moduleName}: a target is not loaded`));
      if (o === 'revoked') return cb(new Error(`${moduleName}: no grant`));
      return cb(null, {identity: 'key', allowed: {}, targets: []});
    };
    dm.relayComposition = (wm, msg, cb) => { rec.relayed.push([wm.hostModuleName, msg.identity != null ? 'bound' : 'unbound']); cb(null); };
    dm.clearBinding = (wm) => { rec.cleared.push(wm.hostModuleName); };
    dm.announceReady = () => {};
    dm.announceDiscovered = () => {};
    return {dm, rec};
  }

  it('1: a full pass while a unit is in progress leaves its modules, and the modules outside it that call them, alone', () => {
    // m is mid-switch: out of the map, held; c calls it; o calls nothing held
    const {dm, rec} = manager({modules: {'c': ['m/svc.act'], 'o': ['x/svc.act'], 'x': []}, held: ['m'], offMap: {m: []}});
    dm.verificationPass(null);
    assert.deepStrictEqual(rec.verified.sort(), ['o', 'x']);
    assert.deepStrictEqual(rec.cleared, []);
  });

  it('2: at the unit\'s end, a caller outside it whose only failure is a target not loaded keeps its binding; one with any other failure is unbound', () => {
    const {dm, rec} = manager({modules: {'m': [], 'c-gone': ['m/svc.act'], 'c-revoked': ['m/svc.act'], 'c-ok': ['m/svc.act']},
      outcomes: {'c-gone': 'not-loaded', 'c-revoked': 'revoked'}});
    dm.verifyModules(['m']);
    assert.deepStrictEqual(rec.verified.sort(), ['c-gone', 'c-ok', 'c-revoked', 'm']);
    assert.deepStrictEqual(rec.cleared, ['c-revoked'], 'kept on not-loaded, cleared on a revoked grant');
    assert.ok(!rec.relayed.some(([n]) => n === 'c-gone'), 'its binding untouched');
  });

  it('2: a module of the unit itself that fails is unbound, a target not loaded included (fail closed)', () => {
    const {dm, rec} = manager({modules: {'m': ['gone/svc.act']}, outcomes: {m: 'not-loaded'}});
    dm.verifyModules(['m']);
    assert.deepStrictEqual(rec.cleared, ['m']);
  });

  it('6: a module the reload dropped is not in the unit: its callers are not re-verified', () => {
    // d was dropped (out of the map, not in the unit); c calls d; the unit is m
    const {dm, rec} = manager({modules: {'m': [], 'c': ['d/svc.act']}, offMap: {d: []}});
    dm.verifyModules(['m']);
    assert.deepStrictEqual(rec.verified, ['m']);
  });

  // the medium review of M4a, finding 4: a caller a full pass skipped (it
  // calls a held module) is in the unit's pass even when the unit rolled
  // back and its target is out of the map; never verified before, it gets a
  // verdict (unbound: fail closed), not none
  it('a caller skipped while the unit was held gets a verdict at the unit\'s end, though the unit rolled back', () => {
    const {dm, rec} = manager({modules: {'c': ['h/svc.act']}, offMap: {h: []}, outcomes: {c: 'not-loaded'}});
    // c was never verified: no binding
    const cid = Object.keys(dm.deviceMap)[0];
    delete dm.deviceMap[cid].bindings;
    dm.verifyModules(['h']);
    assert.deepStrictEqual(rec.verified, ['c']);
    assert.deepStrictEqual(rec.relayed, [['c', 'unbound']], 'a verdict, unbound');
  });

  // #427's high review, 9: with no unit in progress a full pass looks at no
  // caller's targets
  it('high 9: with no unit held, a full pass does not look up callers\' targets', () => {
    const {dm} = manager({modules: {'c': ['m/svc.act'], 'm': []}});
    dm.moduleManager = {units: new Set(), isHeld: () => false};
    let lookups = 0;
    dm.moduleOfDevice = () => { lookups++; return null; };
    dm.verificationPass(null);
    assert.strictEqual(lookups, 0);
  });

  it('7: the unit\'s pass leaves another load\'s window as it is', () => {
    const {dm} = manager({modules: {'m': []}});
    dm.allDevicesLoaded = false;
    const waiting = [{wm: {}, msgID: 1}];
    dm.notifyDeviceLoad = {'some-device': waiting};
    dm.verifyModules(['m']);
    assert.strictEqual(dm.allDevicesLoaded, false);
    assert.strictEqual(dm.notifyDeviceLoad['some-device'], waiting);
  });

  // #427's high review, 6, and the medium review of its fixes, 4: a hop to
  // a module being replaced waits only once its own checks have passed, and
  // a callee still being replaced is answered MODULE_RELOADING through the
  // missing-device path (after the access check), never CALL_TOKEN_INVALID
  it('high 6: a hop with no verdict is answered at once, not after waiting a replacement out', (done) => {
    const callTokens = require('../../lib/call-tokens');
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.moduleManager = {};
    dm.replacingInPlace = () => true;
    const token = callTokens.issue({billingKey: 'k', workerId: 4271, deviceID: 'd', ttlMs: 60000});
    const started = Date.now();
    const callerWM = {workerId: 4271, sendActionInvokeReplyToChild: (reply) => {
      callTokens.drop(token);
      try {
        assert.strictEqual(reply.errCode, 'CTX_CALL_NOT_READY', JSON.stringify(reply));
        assert.ok(Date.now() - started < 1000, 'no wait');
        done();
      } catch (e) { done(e); }
    }};
    dm.sendInvokeActionMessageToWorker('k', 'k', 'dev', 'svc', 'act', {}, 1, callerWM, token);
  });

  it('high 6: a callee still being replaced is MODULE_RELOADING on the missing-device path', () => {
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.moduleManager = {};
    dm.replacingInPlace = () => true;
    assert.strictEqual(dm.missingDeviceErrorForHop('dev').code, 'MODULE_RELOADING');
    dm.replacingInPlace = () => false;
    dm.missingDeviceError = () => ({code: 'DEVICE_NOT_FOUND'});
    assert.strictEqual(dm.missingDeviceErrorForHop('dev').code, 'DEVICE_NOT_FOUND');
  });

  it('high 6: the wait ends by its bound', (done) => {
    const dm = Object.create(DeviceManager.prototype);
    dm.replacingInPlace = () => true;
    const until = Date.now() + 200;
    dm.whileReplacing('dev', until, () => {
      try { assert.ok(Date.now() >= until && Date.now() < until + 500); done(); } catch (e) { done(e); }
    });
  });

  describe('2: verifyComposition says a target is not loaded only when nothing else is wrong', () => {
    const verify = (declared, {missing = [], denied = []}) => new Promise((resolve) => {
      const dm = Object.create(DeviceManager.prototype);
      dm.deviceMap = {};
      dm.moduleManager = {};
      dm.emit = (event, id, cb) => {
        const name = declared.map((a) => callAddress.parseAddress(a).device).find((n) => callAddress.deviceIDForName(n) === id);
        if (missing.includes(name)) return cb(new Error('not found'));
        cb(null, {spec: {device: {serviceList: {'urn:t:serviceID:svc': {actionList: [{name: 'act'}]}}}}});
      };
      const auth = require('../../lib/auth');
      const real = auth.getAuthProvider;
      auth.getAuthProvider = () => ({authenticate: (key, id, svc, act, cb) => cb(null, {ok: !denied.some((n) => callAddress.deviceIDForName(n) === id)}),
        identityForModule: (name, cb) => cb(null, {apiKey: 'k'})});
      const restore = () => { auth.getAuthProvider = real; };
      try {
        dm.verifyComposition('dev', {device: {friendlyName: 'caller'}}, {name: 'caller', countinghouse: {calls: declared}}, '/m/caller', 'caller', (err, comp) => { restore(); resolve({err, comp}); });
      } catch (e) { restore(); resolve({err: e}); }
    });

    it('one target not loaded, the rest fine: targetNotFound', async () => {
      const {err} = await verify(['a/svc.act', 'b/svc.act'], {missing: ['a']});
      assert.ok(err != null && err.targetNotFound === true, String(err && err.message));
    });

    it('one target not loaded and another\'s grant revoked: the revoked grant is the answer, never hidden', async () => {
      const {err} = await verify(['a/svc.act', 'b/svc.act'], {missing: ['a'], denied: ['b']});
      assert.ok(err != null && err.targetNotFound !== true, String(err && err.message));
      assert.match(err.message, /no grant/);
    });
  });
});

// The suite's composition hook (COUNTINGHOUSE_TEST_COMPOSITION_DELAY_MS, with
// ..._LATER=1 on a later pass, under the suite's own marker) delays a
// verdict's delivery, never a tightening: in single-thread mode a failed
// re-verification's clear of the device's composition is made at once, as
// the worker path's clearBinding on main is, and only the verdict's delivery
// (READY_LINE's count) waits for the hook; a bind the hook delays never
// lands over a later verdict. An environment variable may only add refusals
// (CLAUDE.md).
describe('composition 24: a failed re-verification in single-thread mode, under the test hook\'s delay', () => {
  const handlerCtx = require('../../lib/handler-ctx');
  const DELAY_MS = 400;
  const VARS = {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1', COUNTINGHOUSE_TEST_COMPOSITION_DELAY_MS: String(DELAY_MS), COUNTINGHOUSE_TEST_COMPOSITION_DELAY_LATER: '1'};
  const saved = {};
  let savedE = null;
  let savedI = null;
  before(() => {
    for (const [k, v] of Object.entries(VARS)) { saved[k] = process.env[k]; process.env[k] = v; }
    savedE = LOG.E; LOG.E = () => {};
    savedI = LOG.I; LOG.I = () => {};
  });
  after(() => {
    for (const k of Object.keys(VARS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    LOG.E = savedE; LOG.I = savedI;
  });
  // a single-thread device, bound, on a device manager whose verification answers `verdicts` in turn
  const setUp = (verdicts) => {
    const name = 'st';
    const deviceID = callAddress.deviceIDForName(name);
    const dev = {moduleName: name, spec: {}, packageInfo: {name, countinghouse: {calls: ['x/svc.act']}}, modulePath: `/m/${name}`};
    handlerCtx.setComposition(dev, {identity: 'key', allowed: {}, targets: []});
    const dm = Object.create(DeviceManager.prototype);
    Object.assign(dm, {deviceMap: {[deviceID]: dev}, notifyDeviceLoad: {}, allDevicesLoaded: true, _compositionStartupDone: true, moduleManager: null});
    dm.verifyComposition = (id, spec, packageInfo, modulePath, moduleName, cb) => {
      const v = verdicts.shift();
      return v === 'fail' ? cb(new Error(`${moduleName}: no grant`)) : cb(null, {identity: 'key', allowed: {}, targets: []});
    };
    const ready = {n: 0};
    dm.announceReady = () => { ready.n++; };
    dm.announceDiscovered = () => {};
    return {dev, dm, ready};
  };
  // (every delivery the hook holds, let go: bounded, on every path)
  const settled = async (ready, n) => {
    const end = Date.now() + 5000;
    while (ready.n < n && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  };

  it('its composition is cleared at once, whatever the delay; only the verdict\'s delivery waits for the hook', async () => {
    const {dev, dm, ready} = setUp(['fail']);
    try {
      dm.verificationPass(null);
      assert.strictEqual(dev._composition, null, 'the composition a failed re-verification clears was still held');
      assert.strictEqual(ready.n, 0, 'the verdict was delivered at once: the hook did not run');
    } finally {
      await settled(ready, 1);
    }
    assert.strictEqual(ready.n, 1, 'the verdict was never delivered');
  });

  it('a bind the hook delays never lands over a later failed verdict: the device stays unbound after both deliveries', async () => {
    const {dev, dm, ready} = setUp(['bound', 'fail']);
    try {
      dm.verificationPass(null);
      // (the second pass within the first's delay: its clear at once)
      await new Promise((r) => setTimeout(r, DELAY_MS / 4));
      dm.verificationPass(null);
      assert.strictEqual(dev._composition, null);
    } finally {
      await settled(ready, 2);
    }
    assert.strictEqual(ready.n, 2, 'both verdicts delivered');
    assert.strictEqual(dev._composition, null, 'the first pass\'s delayed bind landed over the later failed verdict');
  });
});

// The composition pass and an auth provider whose build throws (one the start
// did not build: framework.js startAuthProvider stops the start on its
// own): the declaring module is refused as unbound, by the auth store and
// the error's code, never its text, and nothing throws out of the pass.
describe('composition 24: an auth provider that throws when built', () => {
  const auth = require('../../lib/auth');
  const options = require('../../lib/cli-options');
  const OPTIONS = ['debug', 'authConfigPath', 'authProvider', 'singleIdentity'];
  let saved = null;
  let real = null;
  let thrown = null;
  before(() => {
    // (outside --debug, so the pass builds the provider: the stub's throw)
    saved = OPTIONS.map((k) => [k, options[k]]);
    options.debug = false;
    options.authConfigPath = undefined;
    options.authProvider = 'file';
    options.singleIdentity = false;
    real = auth.getAuthProvider;
    auth.getAuthProvider = () => { throw thrown; };
  });
  after(() => {
    auth.getAuthProvider = real;
    for (const [k, v] of saved) options[k] = v;
  });
  const verify = () => new Promise((resolve, reject) => {
    const dm = Object.create(DeviceManager.prototype);
    dm.deviceMap = {};
    dm.moduleManager = {};
    try {
      dm.verifyComposition('dev', {device: {friendlyName: 'caller'}}, {name: 'caller', countinghouse: {calls: ['a/svc.act']}}, '/m/caller', 'caller',
        (err) => resolve(err));
    } catch (e) {
      reject(e);
    }
  });

  it('refuses the declaring module, MODULE_COMPOSITION_INVALID, by the store and the code', async () => {
    thrown = Object.assign(new Error('text of the failure-sb95'), {code: 'ERR_ACCESS_DENIED'});
    const err = await verify();
    assert.ok(err != null && err.code === 'MODULE_COMPOSITION_INVALID', String(err && err.message));
    assert.match(err.message, /could not be read \(ERR_ACCESS_DENIED\)/);
    assert.ok(!err.message.includes('text of the failure-sb95'), err.message);
  });

  it('a code that is not a short upper-case name is not printed: "no error code"', async () => {
    for (const code of ['not a code; text-c24', 42, null]) {
      thrown = Object.assign(new Error('text of the failure-c24'), {code});
      const err = await verify();
      assert.ok(err != null && err.code === 'MODULE_COMPOSITION_INVALID', String(err && err.message));
      assert.match(err.message, /could not be read \(no error code\)/, String(code));
      assert.ok(!err.message.includes('text-c24') && !err.message.includes('text of the failure-c24'), err.message);
    }
  });
});
