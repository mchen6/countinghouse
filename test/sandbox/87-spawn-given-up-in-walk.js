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
// And an unload while the worker is starting (made, its device config being
// read, its module's load not yet sent): the worker is ended, and the
// module's load never runs (its fixture writes a file when it does).
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');
// (a module that loads: the reload's row needs a first load that succeeds)
const PLAIN = path.join(ROOT, 'test', 'fixtures', 'handler-map-module');
// (a module whose load writes /data/loaded)
const MARKER = path.join(ROOT, 'test', 'fixtures', 'load-marker');
// (a bounded wait's answer when what it waits for has not come)
const NOT_YET = Symbol('not yet');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
const {dirsFor} = require('../../lib/module-data');
// (the store outside the runtime's own tree, as a runtime's is)
const tmp = require('../helpers/test-tmp').forFile(['ch-spawn-87-'], {base: os.tmpdir()});

describe('sandbox 87: a spawn given up on during its walk starts no worker', function() {
  this.timeout(60000);
  const validators = require('../../lib/validator-pool');
  const fsBroker = require('../../lib/fs-broker');
  const deviceConfig = require('../../lib/device-config');
  let was = null;
  let createForWorker = null;
  let readDeviceConfig = null;
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      moduleLoadTimeoutMs: options.moduleLoadTimeoutMs};
    createForWorker = fsBroker.createForWorker;
    readDeviceConfig = deviceConfig.readDeviceConfig;
  });
  afterEach(() => {
    fsBroker.createForWorker = createForWorker;
    deviceConfig.readDeviceConfig = readDeviceConfig;
  });
  after(() => {
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    options.moduleLoadTimeoutMs = was.moduleLoadTimeoutMs;
    validators.closeShared();
  });

  // A supervisor's retry, its walk held until it is no longer wanted, then
  // let go: what it answered, and what it left
  async function givenUpInWalk(mode, check) {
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
      await check({mm, err, tracked, made, closed});
    } finally {
      open();
      for (const entry of tracked) await entry.terminate();
    }
  }

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: no worker, the broker it made closed, and the spawn answered superseded`, async() => {
      await givenUpInWalk(mode, ({err, tracked, made, closed}) => {
        assert.strictEqual(tracked.length, 0, 'no worker was made for a spawn no longer wanted');
        assert.ok(err != null && err.superseded === true, `answered superseded: ${err && (err.code || err.message)}`);
        assert.strictEqual(made.length, 1, 'the walk made its broker');
        assert.ok(closed.length === 1 && closed[0] === made[0], 'the broker it made is closed');
      });
    });

    it(`${mode}: and nothing of it is left counted as writable for the starts after it`, async() => {
      await givenUpInWalk(mode, ({mm, err}) => {
        assert.ok(err != null && err.superseded === true, `answered superseded: ${err && (err.code || err.message)}`);
        const left = mm.declaredWritable instanceof Map ? mm.declaredWritable.get('validate-probe') : undefined;
        assert.deepStrictEqual({left: left == null ? 0 : left.size, known: mm.knownModuleRoots().filter((k) => k.name === 'validate-probe')}, {left: 0, known: []});
      });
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

    it(`${mode}: an unload while the worker is starting runs no module load, and the load answers`, async() => {
      const store = path.join(tmp.mkdtemp('ch-spawn-87-'), 'store');
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: store});
      options.moduleLoadTimeoutMs = 20000;
      // the worker's start, held at its device config's read (after the worker
      // is made, before the module's load is sent to it) until the test opens it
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
      const within = (p, ms) => {
        let timer = null;
        return Promise.race([p, new Promise((resolve) => { timer = setTimeout(() => resolve(NOT_YET), ms); })])
          .finally(() => clearTimeout(timer));
      };
      const loaded = path.join(dirsFor(store, 'load-marker').data, 'loaded');
      const mm = new (require('../../lib/module-manager'))();
      const tracked = [];
      const track = mm.lifecycle.track;
      mm.lifecycle.track = function(key, entry) {
        tracked.push(entry);
        return track.apply(this, arguments);
      };
      const answered = new Promise((resolve) => {
        mm.loadModuleByWorker(MARKER, 'load-marker', '1.0.0', (err) => resolve(err));
      });
      try {
        // (a load refused before its worker's start answers first: failed with its answer, not left to the timeout)
        const early = await Promise.race([atConfig.then(() => null), answered.then((e) => ({e}))]);
        assert.ok(early == null, `the load answered before its worker started: ${early && early.e && (early.e.code || early.e.message)}`);
        assert.strictEqual(tracked.length, 1, 'the load made its worker');
        // the operator's unload, while the worker's start is held
        const unloadErr = await new Promise((resolve) => mm.unloadModuleExternal('load-marker', (e) => resolve(e), 'unload'));
        assert.ok(unloadErr == null, `the unload answered an error: ${unloadErr && (unloadErr.code || unloadErr.message)}`);
        // (its worker's end answers the load, superseded by the unload, while the start
        // is still held; a worker never ended would leave it to the load's timeout, so the wait is bounded)
        const err = await within(answered, 10000);
        assert.ok(err !== NOT_YET, 'the load was not answered while its worker\'s start was held');
        assert.ok(err != null && err.code === 'MODULE_LOAD_SUPERSEDED',
          `the load was not answered superseded: ${err && (err.code || err.message)}`);
        await tracked[0].settled;
        assert.ok(tracked[0].hasExited === true, 'its worker ended');
        // (the start, let go, finishes its device config's read)
        open();
        assert.ok(await within(readDone, 10000) !== NOT_YET, 'the start, let go, did not finish its device config\'s read');
        assert.ok(mm.modules['load-marker'] == null, 'the module is not loaded');
        assert.ok(!fs.existsSync(loaded), 'the module\'s load never ran');
        // the control: the same module, loaded with nothing held, writes the marker
        deviceConfig.readDeviceConfig = readDeviceConfig;
        const controlErr = await new Promise((resolve) => mm.loadModuleByWorker(MARKER, 'load-marker', '1.0.0', (e) => resolve(e)));
        assert.ok(controlErr == null, `the control's load failed: ${controlErr && (controlErr.code || controlErr.message)}`);
        assert.ok(fs.existsSync(loaded), 'the control\'s load did not write the marker');
      } finally {
        open();
        for (const entry of tracked) await entry.terminate();
      }
    });
  }
  tmp.hooks();
});
