'use strict';
// A load refused under enforce because its walk could not take its folders
// in time (MODULE_START_WAITING: a call still running holds one) is the
// supervisor's to try again, as a restart refused for it is: an operator's
// reload, and a module of the startup list, come back once the call ends,
// with no operator action, and the waits never count toward a suspension.
// Server-free: the spawn is stubbed at the module manager's own seam
// (spawnModuleWorker), which answers a refused start as the real one does;
// the supervisor's restart is the module manager's own (supervisedRestart).
const assert = require('assert');
const events = require('events');
require('../../lib/logger').createLogger();

describe('sandbox 84: a load refused for a walk still waiting is tried again by the supervisor, never counted toward a suspension', function() {
  // (a row loads the gateway and the device manager cold in its body)
  this.timeout(30000);
  const cli = require('../../lib/cli-options');
  const ModuleManager = require('../../lib/module-manager');
  const ModuleSupervisor = require('../../lib/module-supervisor');
  const CountinghouseError = require('../../lib/countinghouse-error').CountinghouseError;
  const {snapshot, restore} = require('../helpers/options-scope');
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-84-']);
  let keptOptions;
  before(() => {
    keptOptions = snapshot();
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce'});
  });
  after(() => restore(keptOptions));
  // a row's stubs and options put back, if its own callback did not
  let undo = null;
  afterEach(() => {
    if (undo != null) undo();
    undo = null;
  });

  const {deviceIDForName} = require('../../lib/call-address');
  const NAME = 'ch-wait-x';
  const SPEC = {deviceID: 'D-w', friendlyName: NAME};
  const PKG = {name: NAME, version: '2.0.0'};
  // a module manager with a fake clock: each start answers from `answers`
  // ('wait' refused for the walk, 'refused' by the sandbox, 'failed' as a
  // worker that died loading, 'ok' started), recording what it was asked to
  // start (pins: the spawn pins the module's device IDs before its walk, by
  // the real spawn's rule: pinnedDeviceIDs, then the back map,
  // pinnedDevicePackages, by ModuleManager.repinAtSpawn)
  function runtime(answers, {pins = false} = {}) {
    let now = 0;
    const timers = [];
    const mm = Object.create(ModuleManager.prototype);
    events.EventEmitter.call(mm);
    Object.assign(mm, {modules: {}, unlisted: new Set(), endedDevices: {}, generations: {}, spawnsPending: {}, startupOrder: null, units: null,
      startScenarios: [], startPlan: null, pinnedDeviceIDs: {}, pinnedFriendlyNames: {}, pinnedDevicePackages: new Map()});
    mm.supervisor = new ModuleSupervisor({now: () => now, setTimer: (fn, ms) => { timers.push({fn, at: now + ms}); return timers.length; },
      clearTimer: () => {}, restart: (name, record) => ModuleManager.supervisedRestart(mm, name, record)});
    const starts = [];
    mm.spawnModuleWorker = (modulePath, name, version, cb, stillWanted, operator) => {
      starts.push({modulePath, version, operator: operator === true, wanted: stillWanted == null || stillWanted()});
      if (pins) {
        mm.pinnedFriendlyNames[name] = name;
        mm.pinnedDeviceIDs[name] = new Set([deviceIDForName(name)]);
        ModuleManager.repinAtSpawn(mm, name, operator === true);
      }
      const a = answers.shift();
      if (a === 'wait') return cb(new CountinghouseError('MODULE_START_WAITING'));
      if (a === 'refused') return cb(new CountinghouseError('MODULE_SANDBOX_REFUSED'));
      if (a === 'failed') return cb(new CountinghouseError('LOAD_MODULE_FAIL'));
      mm.supervisor.track(name, {modulePath, version});
      return cb(null, {hostModuleName: name});
    };
    // the next timer due, run at its time
    const fire = () => {
      const t = timers.shift();
      assert.ok(t != null, 'a retry was scheduled');
      now = t.at;
      t.fn();
      return t.at;
    };
    return {mm, starts, fire, pending: () => timers.length, clock: () => now};
  }
  const load = (mm) => new Promise((resolve) => mm.loadModuleByWorker('/m/v2', NAME, '2.0.0', (err) => resolve(err)));
  const quiet = async (fn) => {
    const LOG = require('../../lib/logger');
    const kept = {E: LOG.E, I: LOG.I};
    const lines = [];
    LOG.E = (e) => { lines.push(e instanceof Error ? e.message : String(e)); return e; };
    LOG.I = (line) => { lines.push(String(line)); };
    try { await fn(); } finally { LOG.E = kept.E; LOG.I = kept.I; }
    return lines;
  };

  it('a reload refused comes back with no operator action; meanwhile its devices answer MODULE_RESTARTING, with when', async () => {
    const {mm, starts, fire, pending, clock} = runtime(['wait', 'wait', 'wait', 'ok']);
    const lines = await quiet(async () => {
      // a reload, its old worker unloaded: its device kept listed as reloading
      mm.markEndedDevices(['D-w'], NAME, 'MODULE_RELOADING', {specs: {'D-w': SPEC}, packageInfo: PKG});
      // and one of its old worker's devices with nothing kept: not coming back as such
      mm.markEndedDevices(['D-gone'], NAME, 'MODULE_RELOADING');
      const err = await load(mm);
      assert.ok(err != null && err.code === 'MODULE_START_WAITING', String(err && err.code));
      assert.strictEqual(err.retryable, true);
      // settled, as a failed reload's are: never "reloading" for as long as the wait lasts
      assert.strictEqual(mm.endedDevices['D-gone'].code, 'MODULE_UNLOADED');
      // still listed, now the supervisor's: restarting, with when
      assert.strictEqual(mm.endedDevices['D-w'].code, 'MODULE_RESTARTING');
      const st = mm.supervisor.status(NAME);
      assert.strictEqual(st.state, 'restarting');
      assert.strictEqual(st.nextRestartAt, clock() + 1000);
      assert.ok(Object.hasOwn(mm.supervisor.retainedSpecs(), 'D-w'), 'its tool stays listed');
      assert.strictEqual(mm.supervisor.packageInfoOf(NAME), PKG);
      // the retries start what the load named, until one starts
      fire();
      fire();
      fire();
      assert.strictEqual(pending(), 0);
      assert.strictEqual(mm.supervisor.status(NAME).state, 'running');
    });
    assert.deepStrictEqual(starts.map((s) => `${s.modulePath} ${s.version} ${s.operator} ${s.wanted}`),
      ['/m/v2 2.0.0 true true', '/m/v2 2.0.0 false true', '/m/v2 2.0.0 false true', '/m/v2 2.0.0 false true']);
    assert.strictEqual(lines.filter((l) => /^module sandbox: ch-wait-x could not start yet; trying again in [0-9]+ ms$/.test(l)).length, 3, JSON.stringify(lines));
  });

  it('a load refused for its walk hands its caller the supervisor\'s record of it, the current one, as a third argument (a reload\'s rollback tells it from a later action\'s)', async () => {
    const {mm} = runtime(['wait']);
    await quiet(async () => {
      const [err, data, waiting] = await new Promise((resolve) => mm.loadModuleByWorker('/m/v2', NAME, '2.0.0', (...a) => resolve(a)));
      assert.ok(err != null && err.code === 'MODULE_START_WAITING', String(err && err.code));
      assert.strictEqual(data, undefined);
      assert.ok(waiting != null && mm.supervisor.isCurrent(NAME, waiting), 'the supervisor\'s current record');
      assert.strictEqual(waiting.modulePath, '/m/v2');
      // a later action's clear makes it stale
      mm.supervisor.clear(NAME);
      assert.ok(!mm.supervisor.isCurrent(NAME, waiting));
    });
  });

  it('a module of the startup list refused comes back the same way; nothing is listed for it meanwhile', async () => {
    const {mm, starts, fire} = runtime(['wait', 'ok']);
    await quiet(async () => {
      const err = await load(mm);
      assert.ok(err != null && err.code === 'MODULE_START_WAITING', String(err && err.code));
      assert.deepStrictEqual(mm.supervisor.retainedSpecs(), {});
      assert.strictEqual(mm.supervisor.status(NAME).state, 'restarting');
      fire();
      assert.strictEqual(mm.supervisor.status(NAME).state, 'running');
    });
    assert.strictEqual(starts.length, 2);
  });

  it('never counted toward a suspension: eight waits in a row, then a start, then a crash is the first exit', async () => {
    const {mm, fire} = runtime(['wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'ok']);
    const delays = [];
    await quiet(async () => {
      await load(mm);
      let at = 0;
      for (let i = 0; i < 8; i++) {
        const st = mm.supervisor.status(NAME);
        assert.strictEqual(st.state, 'restarting');
        assert.strictEqual(st.exits.length, 0);
        delays.push(st.nextRestartAt - at);
        at = fire();
      }
      assert.strictEqual(mm.supervisor.status(NAME).state, 'running');
      // (a start forgets the waits: the next crash is the first exit, 1 s)
      assert.strictEqual(mm.supervisor.exited(NAME, 'crash', {}).delayMs, 1000);
    });
    assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  });

  it('a tools/call for a tool of a module whose first load was refused is answered as one for a name that never existed', async () => {
    const gateway = require('../../lib/mcp/gateway');
    const DeviceManager = require('../../lib/device-manager');
    const kept = snapshot();
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce', redisUrl: 'redis://127.0.0.1:1'});
    cli.debug = true;   // every device granted: what is listed is what this row looks at
    try {
      const call = (mm, name) => new Promise((resolve) => gateway.handle({jsonrpc: '2.0', id: 7, method: 'tools/call', params: {name, arguments: {}}},
        {deviceManager: new DeviceManager(mm)}, null, (err, r) => resolve(err != null ? {err: err.message} : r)));
      const refused = runtime(['wait', 'wait'], {pins: true});
      await quiet(async () => {
        const err = await load(refused.mm);
        assert.ok(err != null && err.code === 'MODULE_START_WAITING');
      });
      assert.strictEqual(refused.mm.supervisor.status(NAME).state, 'restarting');
      // its pinned device ID resolves to no module while it waits (every reader of moduleOfDevice)
      assert.ok(refused.mm.pinnedDeviceIDs[NAME].has(deviceIDForName(NAME)), 'the spawn pinned it');
      assert.strictEqual(new DeviceManager(refused.mm).moduleOfDevice(deviceIDForName(NAME)), null);
      // nor after the supervisor's retry is refused in turn (its spawn pinned it again)
      await quiet(async () => { refused.fire(); });
      assert.strictEqual(refused.starts.length, 2, 'the retry ran');
      assert.strictEqual(refused.mm.supervisor.status(NAME).state, 'restarting');
      assert.strictEqual(new DeviceManager(refused.mm).moduleOfDevice(deviceIDForName(NAME)), null, 'after a refused retry');
      const never = runtime([]);
      // REST, the route its pin decides: the same answer as for a device
      // never hosted, byte for byte
      const restA = await rest(refused.mm, deviceIDForName(NAME));
      const restB = await rest(never.mm, deviceIDForName(NAME));
      assert.strictEqual(restB.status, 404, JSON.stringify(restB));
      assert.deepStrictEqual(restA, restB);
      for (const tool of ['ch_wait_x_svc_run', 'ch-wait-x', NAME]) {
        const a = await call(refused.mm, tool);
        const b = await call(never.mm, tool);
        // (the answer for a name never hosted, never a failure of the path itself)
        assert.ok(b.err == null && !/internal error/.test(JSON.stringify(b)), `${tool}: ${JSON.stringify(b)}`);
        // (small answers: compared whole)
        assert.deepStrictEqual(a, b, `${tool}: ${JSON.stringify(a)}`);
        assert.ok(!JSON.stringify(a).includes('RESTARTING') && !JSON.stringify(a).includes('START_WAITING'), JSON.stringify(a));
      }
    } finally {
      restore(kept);
    }
  });

  // POST /devices/<id>/invoke-action, by the real route, its key granted
  // every device (userAuth passed): {status, body}. A call the route lets
  // through is answered as the dispatch answers a device out of the map,
  // DEVICE_NOT_FOUND (lib/device-manager.js workerFor's caller).
  const rest = (mm, deviceID) => {
    const express = require('express');
    const request = require('supertest');
    const Session = require('../../lib/session');
    const DeviceManager = require('../../lib/device-manager');
    const cdif = {deviceManager: new DeviceManager(mm),
      invokeDeviceAction: (id, svc, act, args, session) => session.callbackWithoutTimer(new CountinghouseError('DEVICE_NOT_FOUND', id)),
      rateLimit: (key, cb) => cb(null, {limited: false})};
    const app = express();
    app.use(express.json());
    app.use('/devices/:deviceID', (req, res, next) => { req.session = new Session(req, res, 'u', 'k', 0, req.params.deviceID, null, null); next(); },
      express.Router({mergeParams: true}).use('/invoke-action', require('../../lib/routes/invoke-action')(null, cdif)));
    return request(app).post(`/devices/${deviceID}/invoke-action`).send({serviceID: 'urn:x:svc', actionName: 'run', input: {}})
      .then((r) => ({status: r.status, body: r.body}));
  };

  // (every refusal of a retry, not only one for a walk: the spawn pinned the
  // module's IDs again, and a module whose first load never started is
  // answered as one never hosted, retried or suspended)
  [['refused', 'suspended'], ['failed', 'restarting']].forEach(([answer, state]) => {
    it(`a first load refused for its walk, then a retry ${answer === 'refused' ? 'the sandbox refuses' : 'whose worker died loading'}: its device ID resolves to no module, by REST too`, async () => {
      const kept = snapshot();
      cli.setOptions({workerThread: true, moduleSandbox: 'enforce', redisUrl: 'redis://127.0.0.1:1'});
      cli.debug = true;
      try {
        const r = runtime(['wait', answer], {pins: true});
        await quiet(async () => {
          await load(r.mm);
          r.fire();
        });
        assert.strictEqual(r.starts.length, 2, 'the retry ran');
        assert.strictEqual(r.mm.supervisor.status(NAME).state, state);
        const DeviceManager = require('../../lib/device-manager');
        assert.strictEqual(new DeviceManager(r.mm).moduleOfDevice(deviceIDForName(NAME)), null);
        assert.deepStrictEqual(await rest(r.mm, deviceIDForName(NAME)), await rest(runtime([]).mm, deviceIDForName(NAME)));
      } finally {
        restore(kept);
      }
    });
  });

  // (only a module waiting to start: one that ran keeps its pin, as before,
  // even with nothing kept listed -- a crash before its devices registered)
  it('a module that ran, crashed with nothing kept, and whose restart dies loading keeps its device ID', async () => {
    const r = runtime(['ok', 'failed'], {pins: true});
    await quiet(async () => {
      assert.strictEqual(await load(r.mm), null);
      r.mm.supervisor.exited(NAME, 'crash', {});
      r.fire();
    });
    assert.strictEqual(r.starts.length, 2, 'the restart ran');
    assert.strictEqual(r.mm.supervisor.status(NAME).state, 'restarting');
    assert.strictEqual(r.mm.pinnedDevicePackages.get(deviceIDForName(NAME)), NAME);
  });

  it('a retry\'s spawn never takes back an ID another module pinned meanwhile; an operator\'s load does', async () => {
    const r = runtime(['wait', 'wait', 'ok'], {pins: true});
    const id = deviceIDForName(NAME);
    await quiet(async () => {
      await load(r.mm);
      // another module pins the same ID while this one waits
      r.mm.pinnedDevicePackages.set(id, 'ch-other');
      r.fire();
    });
    assert.strictEqual(r.starts.length, 2, 'the retry ran');
    assert.strictEqual(r.mm.pinnedDevicePackages.get(id), 'ch-other', 'the retry left it');
    // the operator's load takes it back
    await quiet(async () => {
      r.mm.supervisor.clear(NAME);
      const err = await load(r.mm);
      assert.strictEqual(err, null);
    });
    assert.strictEqual(r.starts[2].operator, true);
    assert.strictEqual(r.mm.pinnedDevicePackages.get(id), NAME);
  });

  it('a validate whose walk is cut answers MODULE_START_WAITING, retryable: no verdict on the module', function(done) {
    this.timeout(30000);
    const path = require('path');
    const base = trees.mkdtemp('ch-sandbox-84-');
    const kept = snapshot();
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce', moduleDataPath: path.join(base, 'store')});
    const mm = new ModuleManager();
    const fsBroker = require('../../lib/fs-broker');
    const original = fsBroker.createForWorker;
    // (the walk cut, as createForWorker refuses it under enforce)
    fsBroker.createForWorker = () => Promise.reject(Object.assign(new Error('The module could not start yet; retry shortly.'), {code: 'MODULE_START_WAITING'}));
    // (put back on every path, a row that times out or throws included:
    // afterEach runs it if the callback never did)
    let undone = false;
    undo = () => {
      if (undone) return;
      undone = true;
      fsBroker.createForWorker = original;
      restore(kept);
      trees.remove(base);
    };
    const finish = (e) => {
      undo();
      done(e);
    };
    mm.validateModuleSandboxed(path.join(__dirname, '..', 'fixtures', 'validate-probe'), 20000, (err, result) => {
      try {
        assert.ok(err != null && err.code === 'MODULE_START_WAITING', `${err && err.code} ${JSON.stringify(result)}`);
        assert.strictEqual(err.retryable, true);
        assert.strictEqual(result, undefined);
      } catch (e) { return finish(e); }
      return finish();
    });
  });

  it('an operator action meanwhile takes over: the waiting retry stands down', async () => {
    const {mm, starts} = runtime(['wait', 'ok']);
    await quiet(async () => {
      await load(mm);
      const record = mm.supervisor.records[NAME];
      mm.supervisor.clear(NAME);
      assert.strictEqual(mm.supervisor.isCurrent(NAME, record), false);
      // (cleared: its timer would find no current record; run as if it fired)
      ModuleManager.supervisedRestart(mm, NAME, record);
    });
    assert.strictEqual(starts[1].wanted, false, 'the retry spawn is not wanted once the record is gone');
  });

  trees.hooks();
});
