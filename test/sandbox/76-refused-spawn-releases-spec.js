'use strict';
// A module's spawn builds its spec and hands it to the validators
// (lib/module-spec.js build, then its checks) before the worker's file broker
// is made. A spawn refused after that -- its broker refused, the previous
// broker of the name never settling, a supervisor's restart finding a live
// worker, or its worker refusing to start -- releases the spec there too, as a spawn whose own checks refuse
// it does: no validator keeps a spec no worker will use. Driven in-process,
// as sandbox 22 drives a validation; the broker's builder or the lifecycle
// stubbed so that no worker runs.
const assert = require('assert');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
// (the store outside the runtime's own tree, as a runtime's is)
const tmp = require('../helpers/test-tmp').forFile(['ch-spec-76-'], {base: os.tmpdir()});

describe('sandbox 76: a spawn refused after its spec is built releases it', function() {
  this.timeout(60000);
  const fsBroker = require('../../lib/fs-broker');
  const specs = require('../../lib/module-spec');
  const validators = require('../../lib/validator-pool');
  const build = specs.build;
  let was = null;
  let createForWorker = null;
  let built = null;
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      E: LOG.E, I: LOG.I};
    LOG.E = (e) => e;
    LOG.I = (m) => m;
    createForWorker = fsBroker.createForWorker;
  });
  beforeEach(() => {
    options.setOptions({workerThread: true, moduleSandbox: 'audit', moduleDataPath: path.join(tmp.mkdtemp('ch-spec-76-'), 'store')});
    built = [];
    specs.build = async function() {
      const spec = await build.apply(this, arguments);
      built.push(spec);
      return spec;
    };
  });
  afterEach(() => {
    specs.build = build;
    fsBroker.createForWorker = createForWorker;
    for (const spec of built) specs.release(spec);
  });
  after(() => {
    LOG.E = was.E;
    LOG.I = was.I;
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    validators.closeShared();
  });

  // (whether the validators hold the spec's key)
  const held = (spec) => validators.started() != null && validators.started().modules.has(spec.key);
  const spawned = (mm, stillWanted) => new Promise((resolve) => {
    mm.spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', (err) => resolve(err), stillWanted);
  });
  const ModuleManager = () => new (require('../../lib/module-manager'))();
  const theSpec = () => {
    assert.strictEqual(built.length, 1, 'one spec built');
    assert.ok(built[0].key != null && built[0].error == null, 'the spec was built');
    return built[0];
  };

  it('its file broker refused', async() => {
    let heldThen = null;
    fsBroker.createForWorker = () => {
      heldThen = held(theSpec());
      return Promise.reject(Object.assign(new Error('test: no broker'), {code: 'TEST_NO_BROKER'}));
    };
    const err = await spawned(ModuleManager());
    assert.ok(err != null, 'the spawn was refused');
    assert.strictEqual(heldThen, true, 'the validators held the spec when the broker was asked for');
    assert.strictEqual(held(theSpec()), false, 'and hold it no longer');
  });
  it('the previous broker of the name never settling', async() => {
    const mm = ModuleManager();
    let heldThen = null;
    mm.lifecycle.settled = () => {
      heldThen = held(theSpec());
      return Promise.reject(new Error('test: never settled'));
    };
    const err = await spawned(mm);
    assert.ok(err != null, 'the spawn was refused');
    assert.strictEqual(heldThen, true, 'the validators held the spec while it waited');
    assert.strictEqual(held(theSpec()), false, 'and hold it no longer');
  });
  it('a supervisor\'s restart finding a live worker of the name', async() => {
    const mm = ModuleManager();
    let heldThen = null;
    mm.lifecycle.live = () => {
      heldThen = held(theSpec());
      return {terminate: async() => {}};
    };
    const err = await spawned(mm, () => true);
    assert.ok(err != null && err.superseded === true, 'the restart gave way');
    assert.strictEqual(heldThen, true, 'the validators held the spec when it looked');
    assert.strictEqual(held(theSpec()), false, 'and hold it no longer');
  });
  it('its worker refusing to start', async() => {
    let heldThen = null;
    // (a broker whose bridge can't be sent to a worker: the worker's
    // constructor throws, inside startWorker)
    fsBroker.createForWorker = async() => {
      heldThen = held(theSpec());
      return {bridge: {transfer: () => {}, transferList: [], close: async() => {}}, moduleRoot: PROBE, installDir: PROBE,
        codeRoots: [], lateRoots: [], installSpellings: []};
    };
    const err = await spawned(ModuleManager());
    assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', 'the start was refused');
    assert.strictEqual(heldThen, true, 'the validators held the spec when the broker was made');
    assert.strictEqual(held(theSpec()), false, 'and hold it no longer');
  });
  tmp.hooks();
});
