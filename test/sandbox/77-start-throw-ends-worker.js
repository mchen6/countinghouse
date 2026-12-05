'use strict';
// A start that throws after its worker exists -- the post of the worker's
// options throwing, as one that can't be cloned does -- is answered once,
// LOAD_MODULE_FAIL, by the spawn's own catch, and its worker is ended then:
// the load's timer neither answers it again (MODULE_LOAD_TIMEOUT) nor is what
// ends the worker. Driven in-process, as sandbox 76 drives a spawn; once the
// spawn's file broker is made (the step before its worker), the options the
// main thread sends a worker are given a function, which no post can clone.
// (Not before: the validators' own workers, which the spec's checks start,
// are sent the same options.)
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const ROOT  = path.join(__dirname, '..', '..');
const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');

const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
// (the store outside the runtime's own tree, as a runtime's is)
const tmp = require('../helpers/test-tmp').forFile(['ch-start-77-'], {base: os.tmpdir()});

describe('sandbox 77: a start that throws after its worker exists ends it, and answers once', function() {
  this.timeout(60000);
  const validators = require('../../lib/validator-pool');
  const fsBroker = require('../../lib/fs-broker');
  let was = null;
  let forWorker = null;
  let createForWorker = null;
  let armed = false;
  let endWith = null;
  // (the reasons a worker's end is given, and every log line: neither holds any part of the value that failed)
  let ends = [];
  let logged = [];
  // (in the function's own source, which a clone error's message renders)
  const MARKER = 'ch-77-not-cloneable-marker';
  before(() => {
    LOG.createLogger();
    was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath,
      moduleLoadTimeoutMs: options.moduleLoadTimeoutMs, E: LOG.E, I: LOG.I};
    LOG.E = (e) => {
      logged.push(String(e && e.message));
      return e;
    };
    LOG.I = (m) => {
      logged.push(String(m));
      return m;
    };
    forWorker = options.getOptionsForWorker;
    const WorkerMessage = require('../../lib/worker-message');
    endWith = WorkerMessage.prototype.endWith;
    WorkerMessage.prototype.endWith = function(code, name, reason) {
      ends.push(String(reason));
      return endWith.apply(this, arguments);
    };
    createForWorker = fsBroker.createForWorker;
  });
  // (each case under both modes: the start is refused the same way in each)
  const inMode = (mode) => {
    options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(tmp.mkdtemp('ch-start-77-'), 'store')});
  };
  beforeEach(() => {
    armed = false;
    ends = [];
    logged = [];
    fsBroker.createForWorker = async function() {
      const made = await createForWorker.apply(this, arguments);
      armed = true;
      return made;
    };
    // (what the main thread posts to the module's worker first: a function in it, which a post can't clone)
    options.getOptionsForWorker = function() {
      const given = forWorker.apply(this, arguments);
      return armed ? Object.assign(given, {notCloneable: () => 'ch-77-not-cloneable-marker'}) : given;
    };
  });
  afterEach(() => {
    options.getOptionsForWorker = forWorker;
    fsBroker.createForWorker = createForWorker;
  });
  after(() => {
    require('../../lib/worker-message').prototype.endWith = endWith;
    LOG.E = was.E;
    LOG.I = was.I;
    options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    options.moduleLoadTimeoutMs = was.moduleLoadTimeoutMs;
    validators.closeShared();
  });

  // A spawn of the probe (for a session, with that session's record): every answer it gives, and the worker the
  // lifecycle tracked for it.
  const spawn = (session) => {
    const mm = new (require('../../lib/module-manager'))();
    const tracked = [];
    const track = mm.lifecycle.track;
    mm.lifecycle.track = function(key, entry) {
      tracked.push(entry);
      return track.apply(this, arguments);
    };
    const answers = [];
    const first = new Promise((resolve) => {
      const answered = (err) => {
        answers.push(err);
        resolve(err);
      };
      if (session == null) mm.spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', answered);
      else mm.spawnModuleWorker(PROBE, 'validate-probe', '1.0.0', answered, () => true, false, session);
    });
    return {answers, first, tracked};
  };
  // (the worker's exit, or 'running' if it hasn't ended within the bound)
  const exitWithin = (entry, ms) => {
    let timer = null;
    const bound = new Promise((resolve) => {
      timer = setTimeout(() => resolve('running'), ms);
    });
    return Promise.race([entry.exited.then(() => 'exited'), bound]).finally(() => clearTimeout(timer));
  };
  // (the refusal and the worker's end say why by the error's name, never with the value that failed, which a clone
  // error's message renders)
  const saysNoValue = (err) => {
    for (const said of [err.message, ...ends, ...logged]) assert.ok(!said.includes(MARKER), `no part of the value: ${said}`);
    assert.ok(/its options could not be sent to its worker \(DataCloneError\)/.test(err.message), err.message);
    assert.ok(ends.some((r) => r.includes('its options could not be sent to its worker (DataCloneError)')), `the end says why: ${ends}`);
  };

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: its worker is ended at once, not when the load's timer fires`, async() => {
      inMode(mode);
      // (a load bound longer than this test's: only the start's own end can end the worker within it)
      options.moduleLoadTimeoutMs = 120000;
      const run = spawn();
      const err = await run.first;
      assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', `the start was refused: ${err && err.code}`);
      assert.strictEqual(run.tracked.length, 1, 'one worker was made');
      try {
        assert.strictEqual(await exitWithin(run.tracked[0], 15000), 'exited', 'the worker was ended with the refusal');
        saysNoValue(err);
      } finally {
        await run.tracked[0].terminate();
      }
    });
    it(`${mode}: the load is answered once: its timer never answers it again`, async() => {
      inMode(mode);
      // (a short load bound: before the fix it fires, answers MODULE_LOAD_TIMEOUT, and only then ends the worker)
      options.moduleLoadTimeoutMs = 300;
      const run = spawn();
      const err = await run.first;
      assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', `the start was refused: ${err && err.code}`);
      assert.strictEqual(run.tracked.length, 1, 'one worker was made');
      try {
        // (once the worker has exited, whatever ended it has answered: the refusal's end, or the timer's)
        assert.strictEqual(await exitWithin(run.tracked[0], 15000), 'exited', 'the worker ended');
        assert.deepStrictEqual(run.answers.map((e) => e && e.code), ['LOAD_MODULE_FAIL'], 'one answer');
        saysNoValue(err);
      } finally {
        await run.tracked[0].terminate();
      }
    });
    // (a session's worker starts through the same startWorker, from its module's record: lib/module-manager.js
    // startSessionWorker)
    it(`${mode}: a session's worker too: ended, and its load answered once`, async() => {
      inMode(mode);
      options.moduleLoadTimeoutMs = 300;
      const specs = require('../../lib/module-spec');
      const record = {hostPackageInfo: JSON.parse(fs.readFileSync(path.join(PROBE, 'package.json'), 'utf8')), hostDeviceIDs: [],
        settings: null, moduleSpec: await specs.build(PROBE, 'validate-probe')};
      try {
        const run = spawn({sid: 'a'.repeat(32), record: record});
        const err = await run.first;
        assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', `the start was refused: ${err && err.code}`);
        assert.strictEqual(run.tracked.length, 1, 'one worker was made');
        try {
          assert.strictEqual(await exitWithin(run.tracked[0], 15000), 'exited', 'the worker ended');
          assert.deepStrictEqual(run.answers.map((e) => e && e.code), ['LOAD_MODULE_FAIL'], 'one answer');
          saysNoValue(err);
        } finally {
          await run.tracked[0].terminate();
        }
      } finally {
        specs.release(record.moduleSpec);
      }
    });
  }
  tmp.hooks();
});
