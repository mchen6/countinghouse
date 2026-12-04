'use strict';
// Under audit, a volume that gives no file ids has its writes reported once,
// as `unverified` (lib/fs-broker/broker.js, verifyOpened). The runtime logs
// that report as what it is -- the volume's writes can't be verified, and
// later ones there that can't be checked aren't reported again -- not as a
// file violation. Driven
// through the report the runtime itself hands a worker's file broker
// (createForWorker's cfg.report), in-process, as sandbox 22 drives a
// validation; no volume without file ids is needed. The validation's site
// is the one driven: a module's and a session's worker take their report
// from the same function (lib/module-manager.js fileReported). Under
// enforce the broker never reports `unverified` (it refuses such a write,
// as `escape`): the line for any other rule is pinned in both modes.
const assert = require('assert');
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
  tmp.hooks();
});
