'use strict';
// Under audit, a volume that gives no file ids has its writes reported once,
// as `unverified` (lib/fs-broker/broker.js, verifyOpened). The runtime logs
// that report as what it is -- the volume's writes can't be verified, and
// later ones there that can't be checked aren't reported again -- not as a
// file violation. Driven
// through the report the runtime itself hands a worker's file broker
// (createForWorker's cfg.report), in-process, as sandbox 22 drives a
// validation; no volume without file ids is needed. The report is
// lib/module-manager.js fileReported. Under
// enforce the broker never reports `unverified` (it refuses such a write,
// as `escape`): the line for any other rule is pinned in both modes. Each
// site that hands out such a report is driven -- a validation's broker, a
// module's own worker's, a session's worker's, and a session's share of its
// module's quota -- and what the module chose is cleaned at each.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
// (the store outside the runtime's own tree, as a runtime's is)
const tmp = require('../helpers/test-tmp').forFile(['ch-unverified-75-'], {base: os.tmpdir()});

describe('sandbox 75: an unverified volume is logged as what it is', function() {
  this.timeout(60000);
  const fsBroker = require('../../lib/fs-broker');
  const specs = require('../../lib/module-spec');
  const build = specs.build;
  let was = null;
  let said = null;
  let createForWorker = null;
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      E: LOG.E, I: LOG.I};
    said = [];
    LOG.E = (e) => { said.push(['E', e.message]); return e; };
    LOG.I = (m) => { said.push(['I', m]); return m; };
    createForWorker = fsBroker.createForWorker;
  });
  after(() => {
    specs.build = build;
    fsBroker.createForWorker = createForWorker;
    LOG.E = was.E;
    LOG.I = was.I;
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
  });

  for (const mode of ['audit', 'enforce']) {
    it(`the report the runtime gives a broker: \`unverified\` says the volume can't be verified; any other rule is a file report (${mode})`, (done) => {
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(tmp.mkdtemp('ch-unverified-75-'), 'store')});
      let report = null;
      fsBroker.createForWorker = function(cfg) {
        report = cfg.report;
        return createForWorker.apply(this, arguments);
      };
      const ModuleManager = require('../../lib/module-manager');
      new ModuleManager().validateModuleSandboxed(PROBE, 20000, (err) => {
        if (err) return done(err);
        try {
          assert.strictEqual(typeof(report), 'function', 'the runtime gave the broker its report');
          said.length = 0;
          report('escape', '/data/g');
          const lines = [['I', 'validate: validate-probe file escape /data/g']];
          if (mode === 'audit') {
            report('unverified', '/data/n0');
            lines.push(['E', "validate: validate-probe can't verify writes on the volume holding /data/n0 (it gives no file ids) -- " +
              "audit lets them through, and later ones there that can't be checked aren't reported again; enforce would refuse them"]);
          }
          assert.deepStrictEqual(said, lines);
          return done();
        } catch (e) { return done(e); }
      });
    });
  }
  // (what the module chose -- its folder's name, the path it wrote --
  // goes to the operator's log cleaned: a bidi override or a C1 control a
  // space, as module-text cleans a line)
  it('a module\'s folder name and path are cleaned on the way to the log (audit)', (done) => {
    options.setOptions({workerThread: true, moduleSandbox: 'audit', moduleDataPath: path.join(tmp.mkdtemp('ch-unverified-75-'), 'store')});
    const odd = path.join(tmp.mkdtemp('ch-unverified-75-'), 'probe\u202e-\u0085x');
    fs.cpSync(PROBE, odd, {recursive: true});
    let report = null;
    fsBroker.createForWorker = function(cfg) {
      report = cfg.report;
      return createForWorker.apply(this, arguments);
    };
    const ModuleManager = require('../../lib/module-manager');
    new ModuleManager().validateModuleSandboxed(odd, 20000, (err) => {
      if (err) return done(err);
      try {
        said.length = 0;
        report('escape', '/data/\u202ed');
        report('unverified', '/data/a\u202eb\u009bc');
        assert.deepStrictEqual(said, [['I', 'validate: probe - x file escape /data/ d'],
          ['E', "validate: probe - x can't verify writes on the volume holding /data/a b c (it gives no file ids) -- " +
            "audit lets them through, and later ones there that can't be checked aren't reported again; enforce would refuse them"]]);
        return done();
      } catch (e) { return done(e); }
    });
  });

  // (the module's own worker and a session's: the report each start hands
  // its broker, taken as the broker is made, then the start refused there,
  // so no worker runs)
  const refusedAfter = (got) => function(cfg) {
    got.report = cfg.report;
    return Promise.reject(Object.assign(new Error('test: no worker'), {code: 'TEST_NO_WORKER'}));
  };
  const linesOf = (report) => {
    said.length = 0;
    report('escape', '/data/\u202eg');
    report('unverified', '/data/n\u009b0');
    return said.slice();
  };
  const sandboxLines = [['I', 'module sandbox: validate-probe file escape /data/ g'],
    ['E', "module sandbox: validate-probe can't verify writes on the volume holding /data/n 0 (it gives no file ids) -- " +
      "audit lets them through, and later ones there that can't be checked aren't reported again; enforce would refuse them"]];
  it('the report a module\'s own worker\'s broker is given (audit)', (done) => {
    options.setOptions({workerThread: true, moduleSandbox: 'audit', moduleDataPath: path.join(tmp.mkdtemp('ch-unverified-75-'), 'store')});
    const got = {};
    fsBroker.createForWorker = refusedAfter(got);
    // (the spec the spawn builds, released here: a spawn whose broker
    // isn't made doesn't release it itself)
    let built = null;
    specs.build = async function() { built = await build.apply(this, arguments); return built; };
    const ModuleManager = require('../../lib/module-manager');
    new ModuleManager().spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', (err) => {
      specs.build = build;
      if (built != null) specs.release(built);
      try {
        assert.ok(err != null, 'the start was refused');
        assert.strictEqual(typeof(got.report), 'function', 'the spawn reached its broker');
        assert.deepStrictEqual(linesOf(got.report), sandboxLines);
        return done();
      } catch (e) { return done(e); }
    });
  });
  it('the report a session\'s worker\'s broker is given (audit)', async() => {
    options.setOptions({workerThread: true, moduleSandbox: 'audit', moduleDataPath: path.join(tmp.mkdtemp('ch-unverified-75-'), 'store')});
    const got = {};
    fsBroker.createForWorker = refusedAfter(got);
    const ModuleManager = require('../../lib/module-manager');
    const sess = {sid: 's1', record: {moduleSpec: null}};
    await assert.rejects(new ModuleManager().startSessionWorker('validate-probe', PROBE, null, sess, {take: () => true}, 'validate-probe\0s1', () => {}, null),
      (e) => e.code === 'TEST_NO_WORKER');
    assert.strictEqual(typeof(got.report), 'function', 'the start reached its broker');
    assert.deepStrictEqual(linesOf(got.report), sandboxLines);
  });
  it('the report a session\'s share of its module\'s quota is given (audit)', (done) => {
    options.setOptions({workerThread: true, moduleSandbox: 'audit', moduleDataPath: path.join(tmp.mkdtemp('ch-unverified-75-'), 'store')});
    const got = {};
    fsBroker.createForWorker = refusedAfter({});
    const ModuleManager = require('../../lib/module-manager');
    const mm = new ModuleManager();
    mm.sessionQuota = (name, limits, report) => {
      got.report = report;
      return {take: () => true, release: () => {}};
    };
    const sess = {sid: 's1', record: {sandbox: null, settings: null, hostPackageInfo: null, hostDeviceIDs: [], moduleSpec: null}};
    mm.spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', (err) => {
      try {
        assert.ok(err != null, 'the start was refused');
        assert.strictEqual(typeof(got.report), 'function', 'the session\'s quota was made');
        assert.deepStrictEqual(linesOf(got.report), sandboxLines);
        return done();
      } catch (e) { return done(e); }
    }, null, false, sess);
  });
  tmp.hooks();
});
