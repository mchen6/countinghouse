'use strict';
// A session's worker of a per-session module, its start under way when the
// module is unloaded (made, its device config being read, its module's load
// not yet sent): the module's load never runs, and the unload answers.
// Driven in-process, as sandbox 87 drives a module's own worker: the real
// spawn, held at its device config's read until the test lets it go.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
// (a module whose load writes /data/loaded: copied, and declared per-session)
const MARKER = path.join(ROOT, 'test', 'fixtures', 'load-marker');
// (a bounded wait's answer when what it waits for has not come)
const NOT_YET = Symbol('not yet');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
const tmp = require('../helpers/test-tmp').forFile(['ch-session-90-'], {base: os.tmpdir()});

describe('sandbox 90: a session\'s worker whose module is unloaded while it starts runs no module load', function() {
  this.timeout(60000);
  const validators = require('../../lib/validator-pool');
  const deviceConfig = require('../../lib/device-config');
  const sessions = require('../../lib/sessions');
  let was = null;
  let readDeviceConfig = null;
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      moduleLoadTimeoutMs: options.moduleLoadTimeoutMs, sessionSocket: options.sessionSocket};
    readDeviceConfig = deviceConfig.readDeviceConfig;
  });
  afterEach(() => {
    deviceConfig.readDeviceConfig = readDeviceConfig;
    options.sessionSocket = was.sessionSocket;
    sessions.resetForTests();
  });
  after(() => {
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    options.moduleLoadTimeoutMs = was.moduleLoadTimeoutMs;
    validators.closeShared();
  });

  const within = (p, ms) => {
    let timer = null;
    return Promise.race([p, new Promise((resolve) => { timer = setTimeout(() => resolve(NOT_YET), ms); })])
      .finally(() => clearTimeout(timer));
  };
  // every file named `loaded` under dir (the session's partition is the runtime's to place)
  const markers = (dir) => fs.readdirSync(dir, {recursive: true}).filter((f) => path.basename(String(f)) === 'loaded');

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: an unload while a session's worker is starting runs no module load, and the unload answers`, async() => {
      const home = tmp.mkdtemp('ch-session-90-');
      const store = path.join(home, 'store');
      const dir = path.join(home, 'modules', 'load-marker');
      fs.cpSync(MARKER, dir, {recursive: true});
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(Object.assign(pkg, {countinghouse: {state: 'per-session'}})));
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: store});
      options.moduleLoadTimeoutMs = 20000;
      // the shared profile, where a per-session module keeps a worker per session
      options.sessionSocket = path.join(home, 'session.sock');
      const sid = sessions.openLocal();
      const mm = new (require('../../lib/module-manager'))();
      // (the device manager's part of an unload, which this test has none of: its devices purged)
      mm.on('purgedevice', (m, reason, done) => done());
      const tracked = [];
      const track = mm.lifecycle.track;
      mm.lifecycle.track = function(key, entry) {
        tracked.push(entry);
        return track.apply(this, arguments);
      };
      try {
        const loadErr = await new Promise((resolve) => mm.loadModuleByWorker(dir, 'load-marker', '1.0.0', (e) => resolve(e)));
        assert.ok(loadErr == null, `the module's load failed: ${loadErr && (loadErr.code || loadErr.message)}`);
        assert.strictEqual(tracked.length, 0, 'a per-session module loads with no worker');
        // the session's worker's start, held at its device config's read (after
        // the worker is made, before the module's load is sent to it)
        let open = null;
        const gate = new Promise((resolve) => { open = resolve; });
        let entered = null;
        const atConfig = new Promise((resolve) => { entered = resolve; });
        let resumed = null;
        const readDone = new Promise((resolve) => { resumed = resolve; });
        deviceConfig.readDeviceConfig = function(opts, moduleName, callback) {
          entered();
          gate.then(() => readDeviceConfig.call(this, opts, moduleName, function() {
            try { return callback.apply(this, arguments); } finally { resumed(); }
          }));
        };
        const got = new Promise((resolve) => mm.sessionWorkers.get('load-marker', sid, (e, wm) => resolve({e, wm})));
        try {
          const early = await Promise.race([atConfig.then(() => null), got.then((r) => r)]);
          assert.ok(early == null, `the worker was answered before its start: ${early && early.e && (early.e.code || early.e.message)}`);
          assert.strictEqual(tracked.length, 1, 'the session\'s worker was made');
          // the operator's unload, while the worker's start is held: it has
          // begun (the record closing) before the start is let go
          const rec = mm.modules['load-marker'];
          const unloaded = new Promise((resolve) => mm.unloadModuleExternal('load-marker', (e) => resolve(e), 'unload'));
          assert.ok(rec != null && rec.closing === true, 'the unload had not begun while the start was held');
          assert.ok(markers(home).length === 0, 'the module\'s load ran before the start was let go');
          open();
          // (the start, let go, finishes its device config's read: the point the load is sent from)
          assert.ok(await within(readDone, 10000) !== NOT_YET, 'the start, let go, did not finish its device config\'s read');
          const unloadErr = await within(unloaded, 15000);
          assert.ok(unloadErr !== NOT_YET, 'the unload was not answered');
          assert.ok(unloadErr == null, `the unload answered an error: ${unloadErr && (unloadErr.code || unloadErr.message)}`);
          // (an unload answers once what it ended has ended)
          assert.ok(tracked[0].hasExited === true, 'the unload answered while the session\'s worker it gave up on still ran');
          const r = await within(got, 10000);
          assert.ok(r !== NOT_YET && r.e != null, `the session's worker was not refused: ${r === NOT_YET ? 'no answer' : 'a worker'}`);
          await tracked[0].settled;
          assert.ok(tracked[0].hasExited === true, 'its worker ended');
          assert.deepStrictEqual(markers(home), [], 'the module\'s load ran after its unload');
        } finally {
          open();
        }
        // the control: loaded again, a session's worker with nothing held writes the marker
        deviceConfig.readDeviceConfig = readDeviceConfig;
        const again = await new Promise((resolve) => mm.loadModuleByWorker(dir, 'load-marker', '1.0.0', (e) => resolve(e)));
        assert.ok(again == null, `the control's load failed: ${again && (again.code || again.message)}`);
        const c = await new Promise((resolve) => mm.sessionWorkers.get('load-marker', sid, (e, wm) => resolve({e, wm})));
        assert.ok(c.e == null && c.wm != null, `the control's worker failed: ${c.e && (c.e.code || c.e.message)}`);
        assert.strictEqual(markers(home).length, 1, 'the control\'s load did not write the marker');
      } finally {
        await new Promise((resolve) => mm.sessionWorkers.stopModule('load-marker').then(resolve, resolve));
        for (const entry of tracked) await entry.terminate();
      }
    });
  }

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a module's own worker whose load bound passes while its device config is read is never sent the load`, async() => {
      const home = tmp.mkdtemp('ch-session-90-');
      const dir = path.join(home, 'modules', 'load-marker');
      fs.cpSync(MARKER, dir, {recursive: true});
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(home, 'store')});
      options.moduleLoadTimeoutMs = 1500;
      const mm = new (require('../../lib/module-manager'))();
      const tracked = [];
      const track = mm.lifecycle.track;
      mm.lifecycle.track = function(key, entry) {
        tracked.push(entry);
        return track.apply(this, arguments);
      };
      const WorkerMessage = require('../../lib/worker-message');
      const send = WorkerMessage.prototype.sendLoadModuleMessage;
      let sent = 0;
      let open = null;
      const gate = new Promise((resolve) => { open = resolve; });
      let entered = null;
      const atConfig = new Promise((resolve) => { entered = resolve; });
      let resumed = null;
      const readDone = new Promise((resolve) => { resumed = resolve; });
      deviceConfig.readDeviceConfig = function(opts, moduleName, callback) {
        entered();
        gate.then(() => readDeviceConfig.call(this, opts, moduleName, function() {
          try { return callback.apply(this, arguments); } finally { resumed(); }
        }));
      };
      try {
        const loaded = new Promise((resolve) => mm.loadModuleByWorker(dir, 'load-marker', '1.0.0', (e) => resolve(e)));
        assert.ok(await within(atConfig, 15000) !== NOT_YET, 'the start never reached its device config\'s read');
        const loadErr = await within(loaded, 15000);
        assert.ok(loadErr !== NOT_YET && loadErr != null && loadErr.code === 'MODULE_LOAD_TIMEOUT',
          `the load was not answered by its bound: ${loadErr === NOT_YET ? 'no answer' : loadErr && (loadErr.code || loadErr.message)}`);
        assert.ok(await within(tracked[0].exited, 10000) !== NOT_YET, 'its worker did not end');
        WorkerMessage.prototype.sendLoadModuleMessage = function() {
          sent++;
          return send.apply(this, arguments);
        };
        open();
        assert.ok(await within(readDone, 10000) !== NOT_YET, 'the start, let go, did not finish its device config\'s read');
        assert.strictEqual(sent, 0, 'the load was sent to the worker its bound had ended');
      } finally {
        WorkerMessage.prototype.sendLoadModuleMessage = send;
        open();
        for (const entry of tracked) await entry.terminate();
      }
    });
  }
  tmp.hooks();
});
