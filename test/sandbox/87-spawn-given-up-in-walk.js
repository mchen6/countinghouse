'use strict';
// A spawn given up on while its walk waits (its supervisor record cleared by
// an unload, so the retry is no longer wanted) starts no worker. The walk's
// wait is the file broker's (createForWorker: its folders' preparation and
// walk, and the shared folders' locks, which a sharer's call can hold); the
// spawn checks again, once it returns, that it is still wanted, as a
// session's worker's spawn does (lib/module-manager.js startSessionWorker),
// closes the broker it made, and answers superseded.
// Driven in-process, as sandbox 77 drives a spawn: the real createForWorker,
// held at a gate until the spawn is no longer wanted.
const assert = require('assert');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');
// (a module that loads: the reload's row needs a first load that succeeds)
const PLAIN = path.join(ROOT, 'test', 'fixtures', 'handler-map-module');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
// (the store outside the runtime's own tree, as a runtime's is)
const tmp = require('../helpers/test-tmp').forFile(['ch-spawn-87-'], {base: os.tmpdir()});

describe('sandbox 87: a spawn given up on during its walk starts no worker', function() {
  this.timeout(60000);
  const validators = require('../../lib/validator-pool');
  const fsBroker = require('../../lib/fs-broker');
  let was = null;
  let createForWorker = null;
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      moduleLoadTimeoutMs: options.moduleLoadTimeoutMs};
    createForWorker = fsBroker.createForWorker;
  });
  afterEach(() => {
    fsBroker.createForWorker = createForWorker;
  });
  after(() => {
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    options.moduleLoadTimeoutMs = was.moduleLoadTimeoutMs;
    validators.closeShared();
  });

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: no worker, the broker it made closed, and the spawn answered superseded`, async() => {
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(tmp.mkdtemp('ch-spawn-87-'), 'store')});
      options.moduleLoadTimeoutMs = 20000;
      // the walk, held until the test opens it; the broker it made, and whether it was closed
      let open = null;
      const gate = new Promise((resolve) => { open = resolve; });
      let entered = null;
      const inWalk = new Promise((resolve) => { entered = resolve; });
      const made = [];
      const closed = [];
      fsBroker.createForWorker = async function() {
        entered();
        await gate;
        const fsb = await createForWorker.apply(this, arguments);
        made.push(fsb);
        const close = fsb.bridge.close;
        fsb.bridge.close = function() {
          closed.push(fsb);
          return close.apply(this, arguments);
        };
        return fsb;
      };
      const mm = new (require('../../lib/module-manager'))();
      const tracked = [];
      const track = mm.lifecycle.track;
      mm.lifecycle.track = function(key, entry) {
        tracked.push(entry);
        return track.apply(this, arguments);
      };
      // a supervisor's retry (not the operator's): wanted until the unload
      let wanted = true;
      const answered = new Promise((resolve) => {
        mm.spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', (err) => resolve(err), () => wanted, false);
      });
      try {
        // (a spawn refused before its walk answers first: failed with its answer, not left to the timeout)
        const early = await Promise.race([inWalk.then(() => null), answered.then((e) => ({e}))]);
        assert.ok(early == null, `the spawn answered before its walk: ${early && early.e && (early.e.code || early.e.message)}`);
        wanted = false;
        open();
        const err = await answered;
        assert.strictEqual(tracked.length, 0, 'no worker was made for a spawn no longer wanted');
        assert.ok(err != null && err.superseded === true, `answered superseded: ${err && (err.code || err.message)}`);
        assert.strictEqual(made.length, 1, 'the walk made its broker');
        assert.ok(closed.length === 1 && closed[0] === made[0], 'the broker it made is closed');
      } finally {
        open();
        for (const entry of tracked) await entry.terminate();
      }
    });

    it(`${mode}: an operator's reload whose place a later unload took during its walk starts no worker, and answers superseded`, async() => {
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(tmp.mkdtemp('ch-spawn-87-'), 'store')});
      options.moduleLoadTimeoutMs = 20000;
      // the first load walks freely; the reload's walk is held until the test opens it
      let holding = false;
      let open = null;
      const gate = new Promise((resolve) => { open = resolve; });
      let entered = null;
      const inWalk = new Promise((resolve) => { entered = resolve; });
      const made = [];
      const closed = [];
      fsBroker.createForWorker = async function() {
        if (!holding) return createForWorker.apply(this, arguments);
        entered();
        await gate;
        const fsb = await createForWorker.apply(this, arguments);
        made.push(fsb);
        const close = fsb.bridge.close;
        fsb.bridge.close = function() {
          closed.push(fsb);
          return close.apply(this, arguments);
        };
        return fsb;
      };
      const mm = new (require('../../lib/module-manager'))();
      const tracked = [];
      const track = mm.lifecycle.track;
      mm.lifecycle.track = function(key, entry) {
        tracked.push(entry);
        return track.apply(this, arguments);
      };
      // (the device manager's part of an unload, which isn't here: the module's
      // devices purged. Without an answer to 'purgedevice' the reload's unload
      // of the first worker never calls back, and the reload never spawns)
      mm.on('purgedevice', (m, reason, done) => done());
      const load = () => new Promise((resolve) => {
        mm.loadModuleByWorker(PLAIN, 'handler-map-module', '1.0.0', (err) => resolve(err));
      });
      try {
        const first = await load();
        assert.ok(first == null, `the first load: ${first && (first.code || first.message)}`);
        assert.strictEqual(tracked.length, 1, 'the first load made its worker');
        holding = true;
        const answered = load();
        // (a reload refused before its walk answers first: failed with its answer, not left to the timeout)
        const early = await Promise.race([inWalk.then(() => null), answered.then((e) => ({e}))]);
        assert.ok(early == null, `the reload answered before its walk: ${early && early.e && (early.e.code || early.e.message)}`);
        // the operator's unload, while the reload's walk is held
        const unloadErr = await new Promise((resolve) => mm.unloadModuleExternal('handler-map-module', (e) => resolve(e), 'unload'));
        assert.ok(unloadErr == null, `the unload answered an error: ${unloadErr && (unloadErr.code || unloadErr.message)}`);
        open();
        const err = await answered;
        assert.strictEqual(tracked.length, 1, 'no worker was made for the reload whose place the unload took');
        assert.ok(err != null && err.code === 'MODULE_LOAD_SUPERSEDED', `answered superseded: ${err && (err.code || err.message)}`);
        assert.strictEqual(made.length, 1, 'the reload\'s walk made its broker');
        assert.ok(closed.length === 1 && closed[0] === made[0], 'the broker it made is closed');
      } finally {
        open();
        for (const entry of tracked) await entry.terminate();
      }
    });
  }
  tmp.hooks();
});
