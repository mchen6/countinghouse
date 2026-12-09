'use strict';
// Worker mode: a load ends the discovery it opened, whether its module is
// still there at its registration turn or was taken off before it (an
// unload, its worker's end): one of the start's list, or one after the
// start. A supervised restart's load takes the same path. A load not on the
// start's list does not end the start's discovery. Server-free: the start's
// loads are stubbed, as in module-loading 42.
const assert = require('assert');
const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const LIMIT = 'COUNTINGHOUSE_TEST_STARTUP_LIMIT';

describe('module-loading 53: a load ends the discovery it opened', function() {
  this.timeout(30000);
  let ModuleManager = null;
  let saved = null;
  before(() => {
    saved = {workerThread: options.workerThread, localModulePath: options.localModulePath, E: LOG.E, I: LOG.I, limit: process.env[LIMIT]};
    LOG.E = () => {};
    LOG.I = () => {};
    options.workerThread = true;
    options.localModulePath = ['/modules/a'];
    // one load at a time: no startup order, as for a start of one module
    process.env[LIMIT] = '1';
    ModuleManager = require('../../lib/module-manager');
  });
  after(() => {
    LOG.E = saved.E;
    LOG.I = saved.I;
    options.workerThread = saved.workerThread;
    if (saved.localModulePath === undefined) delete options.localModulePath; else options.localModulePath = saved.localModulePath;
    if (saved.limit === undefined) delete process.env[LIMIT]; else process.env[LIMIT] = saved.limit;
  });

  // a worker-mode manager whose start loads `names`; load(name, cb, loaded)
  // each one's stubbed load -> {mm, rec}: rec.open, whether a discovery is
  // open ('modulediscovering' without its 'allmodulediscovered' since)
  function start(names, load) {
    const mm = new ModuleManager();
    const rec = {open: false, discovered: 0};
    mm.on('modulediscovering', () => { rec.open = true; });
    mm.on('allmodulediscovered', () => { rec.open = false; rec.discovered += 1; });
    // what an unload's purge answers when it is done (DeviceManager's onPurgeDevice)
    mm.on('purgedevice', (m, reason, cb) => cb());
    mm.getModuleInfoFromPath = () => names.map((n) => ({path: `/modules/${n}`, name: n, version: '1.0.0'}));
    const loaded = (name, cb) => setTimeout(() => {
      mm.emit('moduleload', name, {name}, '1.0.0');
      cb(null, {});
    }, 5);
    mm.loadModuleFromPath = (p, name, version, cb) => (load || loaded)(name, cb, loaded);
    mm.loadAllModules();
    return {mm, rec};
  }
  const until = async (rec, done) => { for (let i = 0; i < 200 && !done(rec); i++) await tick(10); };

  async function started() {
    const {mm, rec} = start(['a']);
    await until(rec, (r) => r.discovered > 0);
    assert.ok(rec.discovered === 1 && rec.open === false, `the start's discovery: ${JSON.stringify(rec)}`);
    return {mm, rec};
  }

  it('a load after the start whose module is still there at its turn ends it', async () => {
    const {mm, rec} = await started();
    mm.emit('moduleload', 'late', {name: 'late'}, '1.0.0');
    assert.ok(rec.open === true, 'the load opened no discovery');
    await until(rec, (r) => !r.open);
    assert.ok(rec.open === false && rec.discovered === 2, JSON.stringify(rec));
  });

  it('a load after the start whose module is taken off before its turn ends it', async () => {
    const {mm, rec} = await started();
    mm.emit('moduleload', 'late', {name: 'late'}, '1.0.0');
    assert.ok(rec.open === true, 'the load opened no discovery');
    // taken off in the same turn, before its registration's turn
    mm.unloadModule('late', 'its worker ended', () => {});
    assert.ok(mm.modules.late == null, 'the module is still listed');
    await until(rec, (r) => !r.open);
    assert.ok(rec.open === false && rec.discovered === 2, JSON.stringify(rec));
  });

  it('a module of the start\'s list taken off before its turn is counted, and the start\'s discovery ends', async () => {
    // (its stubbed load answers a few ms on, once `begun` is set)
    const begun = start(['a'], (name, cb) => setTimeout(() => {
      begun.mm.emit('moduleload', name, {name}, '1.0.0');
      // taken off in the same turn, before its registration's turn
      begun.mm.unloadModule(name, 'its worker ended', () => {});
      cb(null, {});
    }, 5));
    const rec = begun.rec;
    await until(rec, (r) => r.discovered > 0);
    assert.ok(rec.discovered === 1 && rec.open === false, JSON.stringify(rec));
  });

  it('a load not on the start\'s list taken off during the start does not end the start\'s discovery', async () => {
    let release = null;
    const {mm, rec} = start(['a', 'b'], (name, cb, loaded) => {
      if (name !== 'a') return loaded(name, cb);
      // 'a' answers only when released; meanwhile another module loads and is taken off
      release = () => loaded(name, cb);
    });
    await until(rec, () => release != null);
    mm.emit('moduleload', 'late', {name: 'late'}, '1.0.0');
    mm.unloadModule('late', 'its worker ended', () => {});
    // its registration's turn has run (set before this one)
    await new Promise((r) => setImmediate(r));
    assert.ok(rec.discovered === 0, `the start's discovery ended before its modules: ${JSON.stringify(rec)}`);
    release();
    await until(rec, (r) => r.discovered > 0);
    assert.ok(rec.discovered === 1 && rec.open === false, JSON.stringify(rec));
  });
});
