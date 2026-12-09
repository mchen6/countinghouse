'use strict';
// A job call the store refuses is answered with the catalogue's own text for
// its code, never with the store's text, and the log says which call failed
// with no part of --redisUrl's user or password. No server:
// lib/job-control.js over a stub queue whose every call rejects with an
// error made at run time; a run's stored job is read raw from the test Redis.
const assert = require('assert');
const crypto = require('crypto');
const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
const {CountinghouseError, errorBody} = require('../../lib/countinghouse-error');
const {useIdentity} = require('../helpers/identity-scope');

describe('jobs-local 12: a job call the store refuses is answered with the runtime\'s own text', function() {
  this.timeout(20000);
  useIdentity(['mine-key']);
  require('../helpers/server-id').useServerId();
  const user = `u${crypto.randomBytes(6).toString('hex')}`;
  const password = crypto.randomBytes(16).toString('hex');
  const said = () => `ERR the store refused it (${user} ${password})`;
  let saved = null;
  let logE = null;
  let logI = null;
  let logged = [];
  let infos = [];
  before(() => {
    saved = {workerThread: options.workerThread, redisUrl: options.redisUrl};
    options.workerThread = true;
    options.redisUrl = `redis://${user}:${password}@127.0.0.1:1`;
    logE = LOG.E;
    logI = LOG.I;
    LOG.E = (m) => { logged.push(String(m != null && m.message != null ? m.message : m)); };
    LOG.I = (m) => { infos.push(String(m != null && m.message != null ? m.message : m)); };
  });
  beforeEach(() => { logged = []; infos = []; });
  after(() => {
    LOG.E = logE;
    LOG.I = logI;
    options.workerThread = saved.workerThread;
    options.redisUrl = saved.redisUrl;
  });

  const refusing = () => Promise.reject(new Error(said()));
  // a queue whose every call is refused, counting the calls
  function queue() {
    const called = {};
    const count = (name, f) => (...args) => { called[name] = (called[name] || 0) + 1; return f(...args); };
    return {called, add: count('add', refusing), upsertJobScheduler: count('upsertJobScheduler', refusing), getJob: count('getJob', refusing),
      removeJobScheduler: count('removeJobScheduler', refusing), getJobCountByTypes: count('getJobCountByTypes', refusing), getJobs: count('getJobs', refusing)};
  }
  const runner = (q) => Object.assign(Object.create(require('../../lib/job-control')), {jobQueue: q});
  const errOf = (f) => new Promise((resolve) => f((err) => resolve(err)));
  const textOf = (code) => new CountinghouseError(code).message;
  // the answer is the catalogue's text alone, in REST's body and the gateway's; the log names the call, cut
  function refusedAs(err, code, call) {
    assert.ok(err != null && err.code === code, `answered ${err != null ? err.code : err}`);
    assert.strictEqual(err.message, textOf(code));
    const rest = JSON.stringify(errorBody(err));
    assert.ok(!rest.includes(password) && !rest.includes(user), 'the REST body holds none of it');
    const mcp = require('../../lib/mcp/gateway').identityRefusalFor(7, err);
    assert.ok(mcp.error != null && mcp.error.message === textOf(code), JSON.stringify(mcp).split(password).join('<pw>'));
    assert.ok(!JSON.stringify(mcp).includes(password) && !JSON.stringify(mcp).includes(user), 'the MCP answer holds none of it');
    const line = logged.find((m) => m.startsWith(`job store call failed (${call}): `));
    assert.ok(line != null, `logged: ${JSON.stringify(logged.map((m) => m.split(password).join('<pw>').split(user).join('<user>')))}`);
    assert.ok(/the store refused it/.test(line), 'the log keeps the store\'s own words');
    assert.ok(logged.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), 'neither the user nor the password is logged');
  }

  it('an add, one-off or repeating', async () => {
    const q = queue();
    const add = (opts) => errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, opts, 'd', 's', 'a', {}, cb));
    refusedAs(await add({name: 'n'}), 'ADD_JOB_ERROR', 'add');
    assert.strictEqual(q.called.add, 1, 'the store was asked');
    logged = [];
    refusedAs(await add({name: 'n', repeat: {every: 60000}}), 'ADD_JOB_ERROR', 'upsertJobScheduler');
    assert.strictEqual(q.called.upsertJobScheduler, 1, 'the store was asked');
  });

  it('a get: the job, its state, and its read again', async () => {
    const q = queue();
    refusedAs(await errOf((cb) => runner(q).getJob({appKey: 'mine-key'}, 'j1', cb)), 'GET_JOB_ERROR', 'getJob');
    assert.strictEqual(q.called.getJob, 1, 'the store was asked');
    const identity = require('../../lib/identity');
    const job = {id: 'j1', name: 'n', data: {ownerId: identity.idForKey('mine-key')}, opts: {}, timestamp: 0, getState: refusing};
    logged = [];
    const states = Object.assign(queue(), {getJob: () => Promise.resolve(job)});
    refusedAs(await errOf((cb) => runner(states).getJob({appKey: 'mine-key'}, 'j1', cb)), 'GET_JOB_ERROR', 'getState');
    logged = [];
    let reads = 0;
    const again = Object.assign(queue(), {getJob: () => (++reads === 1 ? Promise.resolve(Object.assign({}, job, {getState: () => Promise.resolve('failed')})) : refusing())});
    refusedAs(await errOf((cb) => runner(again).getJob({appKey: 'mine-key'}, 'j1', cb)), 'GET_JOB_ERROR', 'getJob');
    assert.strictEqual(reads, 2, 'the job was read again');
  });

  it('a remove: the job, its removal, and a repeating one\'s', async () => {
    const q = queue();
    refusedAs(await errOf((cb) => runner(q).removeJob({appKey: 'mine-key'}, 'n', 'j1', false, cb)), 'REMOVE_JOB_ERROR', 'getJob');
    assert.strictEqual(q.called.getJob, 1, 'the store was asked');
    const identity = require('../../lib/identity');
    let removes = 0;
    const job = {id: 'j1', name: 'n', data: {ownerId: identity.idForKey('mine-key')}, remove: () => { removes += 1; return refusing(); }};
    logged = [];
    refusedAs(await errOf((cb) => runner(Object.assign(queue(), {getJob: () => Promise.resolve(job)})).removeJob({appKey: 'mine-key'}, 'n', 'j1', false, cb)),
      'REMOVE_JOB_ERROR', 'remove');
    assert.strictEqual(removes, 1, 'the store was asked');
    logged = [];
    const r = queue();
    refusedAs(await errOf((cb) => runner(r).removeJob({appKey: 'mine-key'}, 'n', null, true, cb)), 'REMOVE_JOB_ERROR', 'removeJobScheduler');
    assert.strictEqual(r.called.removeJobScheduler, 1, 'the store was asked');
  });

  it('a list: its count, and its page', async () => {
    const q = queue();
    refusedAs(await errOf((cb) => runner(q).listJobs({appKey: 'mine-key'}, cb)), 'GET_JOB_ERROR', 'getJobCountByTypes');
    assert.strictEqual(q.called.getJobCountByTypes, 1, 'the store was asked');
    logged = [];
    const counted = Object.assign(queue(), {getJobCountByTypes: () => Promise.resolve(3)});
    refusedAs(await errOf((cb) => runner(counted).listJobs({appKey: 'mine-key'}, cb)), 'GET_JOB_ERROR', 'getJobs');
    assert.strictEqual(counted.called.getJobs, 1, 'the store was asked');
  });

  it('a remove of a job a worker is running: BullMQ\'s own refusal, answered with the catalogue\'s text and not logged', async () => {
    // (the refusal as bullmq's Job.remove words it)
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'node_modules', 'bullmq', 'dist', 'cjs', 'classes', 'job.js'), 'utf8');
    const said = /`(Job \$\{this\.id\} could not be removed because it is locked by another worker)`/.exec(source);
    assert.ok(said != null, 'bullmq words its refusal as this runner reads it');
    const identity = require('../../lib/identity');
    let removes = 0;
    const job = {id: 'j1', name: 'n', data: {ownerId: identity.idForKey('mine-key')},
      remove: () => { removes += 1; return Promise.reject(new Error(said[1].replace('${this.id}', 'j1'))); }};
    const err = await errOf((cb) => runner(Object.assign(queue(), {getJob: () => Promise.resolve(job)})).removeJob({appKey: 'mine-key'}, 'n', 'j1', false, cb));
    assert.ok(err != null && err.code === 'REMOVE_JOB_ERROR' && err.message === textOf('REMOVE_JOB_ERROR'), `answered ${err != null ? err.code : err}`);
    assert.strictEqual(removes, 1, 'the store was asked');
    assert.deepStrictEqual(logged, []);
  });

  // (both runners: BullMQ's, over the stub queue, and the local one)
  const local = () => {
    const r = require('../../lib/job-control-local').createRunner({jobTimeoutMs: 0});
    r.authorizeRun = require('../helpers/identity-scope').authorizedRun;
    return r;
  };
  it('a repeating add whose cron pattern this runtime can\'t schedule is the caller\'s to fix, in both runners: the store is never asked, and no part of it is said', async () => {
    const CRON = 'repeat.cron is not a cron pattern this runtime can schedule';
    // (a field out of range, an H field read anew at each parse, a date that
    // never comes, none at all)
    for (const cron of ['61 * * * *', 'H * * * *', 'H(0-29) 3 * * *', '0 0 * * H#2', '0-H * * * *', '1-H(2-5) * * * *', '1-H/2 * * * *', '@hourly H', '@ H * * * *', '@HOURLY', ' @hourly', 'h * * * *', '0 0 * * SAT-THU', '0 0 31 2,4 *', '', '   ']) {
      const q = queue();
      const bull = await errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb));
      const mine = local();
      let own;
      try {
        own = await errOf((cb) => mine.addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb));
      } finally {
        mine.close();
      }
      for (const err of [bull, own]) {
        assert.ok(err != null && err.code === 'JOB_OPTS_INVALID' && err.message === `${textOf('JOB_OPTS_INVALID')}: ${CRON}`, `${JSON.stringify(cron)}: answered ${err != null ? err.message : err}`);
      }
      assert.strictEqual(q.called.upsertJobScheduler, undefined, 'the store was not asked');
    }
    // (one it can: the store is asked)
    for (const cron of ['0 * * * *', '0 0 * * THU', '0 0 * * mon-thu', '0 0 * * THU#2', '@hourly', '@monthly']) {
      const q = queue();
      refusedAs(await errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb)), 'ADD_JOB_ERROR', 'upsertJobScheduler');
      const mine = local();
      let own;
      try {
        own = await errOf((cb) => mine.addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb));
      } finally {
        mine.close();
      }
      assert.ok(own == null, `${JSON.stringify(cron)}: answered ${own != null ? own.message : own}`);
    }
  });

  it('every named cron pattern the parser knows is scheduled, in both runners', async () => {
    const named = Object.keys(require('cron-parser/dist/CronExpressionParser').PredefinedExpressions);
    assert.ok(named.length > 0 && named.includes('@hourly'), JSON.stringify(named));
    for (const cron of named) {
      const q = queue();
      refusedAs(await errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb)), 'ADD_JOB_ERROR', 'upsertJobScheduler');
      const mine = local();
      let own;
      try {
        own = await errOf((cb) => mine.addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron}}, 'd', 's', 'a', {}, cb));
      } finally {
        mine.close();
      }
      assert.ok(own == null, `${JSON.stringify(cron)}: answered ${own != null ? own.message : own}`);
    }
  });

  it('a repeating add whose limit is given as null is the caller\'s to fix, in both runners', async () => {
    const q = queue();
    const opts = {name: 'n', repeat: {every: 60000, limit: null}};
    const bull = await errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, opts, 'd', 's', 'a', {}, cb));
    const mine = local();
    const own = await errOf((cb) => mine.addJob({appKey: 'mine-key'}, opts, 'd', 's', 'a', {}, cb));
    mine.close();
    for (const err of [bull, own]) {
      assert.ok(err != null && err.code === 'JOB_OPTS_INVALID' && /repeat\.limit must be a whole number/.test(err.message), `answered ${err != null ? err.message : err}`);
    }
    assert.strictEqual(q.called.upsertJobScheduler, undefined, 'the store was not asked');
  });

  it('a task run again whose job the store refuses to read is not run, and its log line is cut', async () => {
    const q = queue();
    assert.strictEqual(await runner(q).rerunTask('t1'), false);
    assert.strictEqual(q.called.getJob, 1, 'the store was asked');
    const line = infos.find((m) => m.startsWith('task t1: not run again ('));
    assert.ok(line != null && /the store refused it/.test(line), JSON.stringify(infos.map((m) => m.split(password).join('<pw>').split(user).join('<user>'))));
    assert.ok(infos.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), 'neither the user nor the password is logged');
  });

  it('a cancelled task\'s tombstone the store refuses to write: its log line is cut', () => {
    require('../../lib/mcp/gateway').tombstoneRefusedFor(new Error(said()));
    assert.strictEqual(logged.length, 1, 'logged');
    assert.ok(/^task tombstone not written: .*the store refused it/.test(logged[0]), logged[0].split(password).join('<pw>').split(user).join('<user>'));
    assert.ok(logged.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), 'neither the user nor the password is logged');
  });

  it('a job\'s failure no runner wrote is answered RUN_ENDED_UNANSWERED: the store\'s text, one ending in a bare run mark, or in another job\'s', () => {
    const common = require('../../lib/job-control-common');
    const gateway = require('../../lib/mcp/gateway');
    const UNANSWERED = `RUN_ENDED_UNANSWERED: ${textOf('RUN_ENDED_UNANSWERED')}`;
    const clean = (o) => !JSON.stringify(o).includes(password.slice(0, 6)) && !JSON.stringify(o).includes(user);
    for (const failedReason of [said(), `${said()}\u001frun`, `${said()}\u001frun=j2`, `MODULE_UNLOADED: ${said()}\u001ffromHandler\u001frun=j2`, null]) {
      const job = {id: 'j1', name: 'n', failedReason, stacktrace: [`Error: ${failedReason}`], timestamp: 0, opts: {}, data: {era: 'modern'}};
      const shown = JSON.stringify(failedReason).split(password).join('<pw>').split(user).join('<user>');
      const record = common.publicRecord({job, state: 'failed'});
      if (failedReason != null) assert.strictEqual(record.job.failedReason, UNANSWERED, shown);
      assert.deepStrictEqual([record.job.stacktrace, record.job.failedKind], [[], undefined], shown);
      const task = gateway.taskFailureFor({job});
      assert.ok(task.code === 'RUN_ENDED_UNANSWERED' && task.answered === false && clean(task.message), `${shown}: ${task.code}`);
      if (failedReason != null) {
        const legacy = gateway.jobToTaskFor({state: 'failed', job});
        assert.ok(legacy.statusMessage.startsWith('RUN_ENDED_UNANSWERED: ') && clean(legacy.statusMessage), shown);
      }
      assert.ok(clean(record), shown);
    }
    // (this job's own mark: the runner's text)
    const own = {id: 'j1', failedReason: common.runFailure(common.handlerAnswer(new Error('MODULE_UNLOADED: gone')), 'j1', true), stacktrace: [], timestamp: 0, opts: {}, data: {}};
    assert.strictEqual(common.publicRecord({job: own, state: 'failed'}).job.failedReason, 'MODULE_UNLOADED: gone');
    assert.strictEqual(gateway.taskFailureFor({job: own}).code, 'MODULE_UNLOADED');
  });

  it('a failure marked for one run is left unchanged for another, its class kept', () => {
    const common = require('../../lib/job-control-common');
    const {UnrecoverableError} = require('bullmq');
    const made = [() => new Error('MODULE_UNLOADED: gone'), () => new UnrecoverableError('MODULE_UNLOADED: gone'),
      () => Object.assign(new Error('JOB_TIMEOUT: late'), {code: 'JOB_TIMEOUT', retry: false})];
    for (const make of made) {
      const e = common.handlerAnswer(make());
      const text = e.message;
      const before = e.stack;
      const frames = before.slice(before.indexOf('\n    at '));
      const one = common.markRun(e, 'j1');
      const two = common.markRun(e, 'j2');
      assert.strictEqual(e.message, text, 'the caller\'s error');
      assert.ok(e.stack === before);
      for (const [marked, id] of [[one, 'j1'], [two, 'j2']]) {
        assert.ok(marked !== e && Object.getPrototypeOf(marked) === Object.getPrototypeOf(e), `${text} ${id}: a copy of its class`);
        assert.deepStrictEqual([marked.name, marked.code, marked.retry], [e.name, e.code, e.retry], `${text} ${id}`);
        const read = common.decodeFailedReason(marked.message, id);
        assert.deepStrictEqual([read.unmarked, read.text], [false, text], `${text} ${id}`);
        assert.ok(marked.stack.startsWith(`${e.name}: ${read.text}\n    at `));
        assert.ok(frames.startsWith('\n    at ') && marked.stack.endsWith(frames));
      }
    }
    const hex = crypto.randomBytes(8).toString('hex');
    const head = `Error: RUN_ENDED_UNANSWERED: ${textOf('RUN_ENDED_UNANSWERED')}`;
    const framesAlone = (stack) => stack.split('\n').length > 1 && stack.split('\n').slice(1).every((line) => /^    at /.test(line));
    const embedded = common.markRun(new Error(`refused\n    at x (y:1:1)\n${hex}`), 'j1', true).stack;
    assert.ok(embedded.startsWith(`${head}\n`) && framesAlone(embedded) && !embedded.includes(hex) && !embedded.includes('at x (y:1:1)'));
    const changed = new Error(`refused ${hex}`);
    assert.ok(changed.stack.includes(hex));
    changed.message = 'refused';
    assert.ok(common.markRun(changed, 'j1', true).stack === head);
    const caused = new Error('refused');
    caused.stack = `${caused.stack}\nCaused by: ${hex}`;
    const kept = common.markRun(caused, 'j1', true).stack;
    assert.ok(kept.startsWith(`${head}\n`) && framesAlone(kept) && !kept.includes(hex));
  });

  const answeredLine = (id) => `job ${String(id).slice(0, 34)}: the run's failure is answered with the runtime's text; the error said (`;
  const coded = (code) => `${code}: ${textOf(code)}`;
  const failedRun = async (mine, auth, opts = {}) => {
    const {INTERNAL} = require('../../lib/job-control-common');
    const added = await new Promise((resolve) => mine.addJob(auth, Object.assign({name: 'n'}, opts), 'd', 's', 'a', {}, (err, r) => resolve({err, r})));
    assert.ifError(added.err);
    let record = null;
    for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
      record = await new Promise((resolve) => mine.getJob(INTERNAL, added.r.id, (err, r) => resolve(r)));
      if (record != null && record.state === 'failed' && record.job.failedReason != null) break;
    }
    assert.ok(record != null && record.state === 'failed' && record.job.failedReason != null, `the run failed: ${record != null ? record.state : record}`);
    return record;
  };
  const readers = (record) => {
    const shown = require('../../lib/job-control-common').publicRecord(record);
    const task = require('../../lib/mcp/gateway').taskFailureFor(record);
    const own = require('../../lib/device-manager').forWorker(record);
    return {rest: shown.job.failedReason, taskCode: task.code, module: own.job.failedReason,
      all: JSON.stringify([shown, {code: task.code, message: task.message}, own])};
  };

  it('a run refused before its handler, by its owner check or its charge, is answered without the refusal\'s own text, to a client and to its module', async () => {
    const {INTERNAL} = require('../../lib/job-control-common');
    const token = crypto.randomBytes(12).toString('hex');
    const own = `${said()} token=${token}`;
    const refusals = [
      {code: 'RUN_FAILED_BEFORE_HANDLER', authorize: () => Promise.reject(new Error(`X_REFUSED: ${own}`))},
      {code: 'SYSTEM_ERROR_UNKNOWN_USER', authorize: () => Promise.reject(Object.assign(new Error(`${coded('SYSTEM_ERROR_UNKNOWN_USER')} (${own})`), {final: true}))},
      {code: 'RUN_FAILED_BEFORE_HANDLER', chargeable: (key, cb) => setImmediate(cb, Object.assign(new Error(own), {code: 'X_REFUSED'}))},
      {code: 'LEDGER_UNREACHABLE', chargeable: (key, cb) => setImmediate(cb, new CountinghouseError('LEDGER_UNREACHABLE', own))}
    ];
    const redisAPI = require('../../lib/redis-api');
    const kv = require('redis').createClient(require('../helpers/test-env').redisUrlFor(), {db: require('../../lib/store').KV_REDIS_DB});
    const savedKv = redisAPI.client;
    redisAPI.client = kv;
    try {
      for (const [i, refusal] of refusals.entries()) {
        logged = [];
        const mine = local();
        try {
          let invoked = 0;
          const ci = {recordCall: (k, t, c, cb) => { if (cb) cb(null); },
            invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, null, {ok: 1}); }};
          if (refusal.chargeable != null) ci.chargeable = refusal.chargeable;
          if (refusal.authorize != null) mine.authorizeRun = refusal.authorize;
          mine.initJobProcess(ci);
          const record = await failedRun(mine, refusal.chargeable != null ? {appKey: 'mine-key'} : INTERNAL, {name: `raw-${i}`});
          assert.strictEqual(invoked, 0, `${i}: nothing ran`);
          const read = readers(record);
          assert.deepStrictEqual([read.rest, read.taskCode, read.module], [coded(refusal.code), refusal.code, coded(refusal.code)], `${i}`);
          assert.ok(!read.all.includes(token) && !read.all.includes(password.slice(0, 6)) && !read.all.includes(user) && !/the store refused it/.test(read.all), `${i}`);
          const history = await new Promise((resolve, reject) => kv.lrange(`jobinfo:${require('../../lib/job-control-common').jobQueuePrefix()}:raw-${i}`, 0, -1,
            (err, list) => (err != null ? reject(err) : resolve(list))));
          assert.ok(history.some((h) => JSON.parse(h).state === 'failed') && record.job.stacktrace.length === 1 && record.job.stacktrace[0].includes(coded(refusal.code)), `${i}`);
          const raw = JSON.stringify(record) + history.join('');
          assert.ok(!raw.includes(token) && !raw.includes(password.slice(0, 6)) && !raw.includes(user) && !/the store refused it/.test(raw), `${i}`);
          const line = logged.find((m) => m.startsWith(answeredLine(record.job.id)));
          assert.ok(line != null, `${i}: ${JSON.stringify(logged.map((m) => m.split(password).join('<pw>').split(user).join('<user>')))}`);
          assert.ok(line.length <= answeredLine(record.job.id).length + 201, `${i}: ${line.length}`);
          if (refusal.code === 'RUN_FAILED_BEFORE_HANDLER') assert.ok(/the store refused it/.test(line), `${i}: the log keeps the store's own words`);
          assert.ok(logged.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), `${i}: neither the user nor the password is logged`);
        } finally {
          mine.close();
        }
      }
    } finally {
      redisAPI.client = savedKv;
      kv.quit();
    }
  });

  it('each of the charge check\'s refusals is answered as before', async () => {
    const common = require('../../lib/job-control-common');
    for (const code of ['LEDGER_UNREACHABLE', 'LEDGER_UNWRITABLE', 'LEDGER_UNREADABLE', 'LEDGER_CORRUPT', 'LEDGER_RECORD_INVALID']) {
      logged = [];
      const mine = local();
      try {
        let invoked = 0;
        mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
          chargeable: (key, cb) => setImmediate(cb, new CountinghouseError(code)),
          invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, null, {ok: 1}); }});
        const record = await failedRun(mine, {appKey: 'mine-key'});
        assert.strictEqual(invoked, 0, `${code}: nothing ran`);
        assert.strictEqual(common.publicRecord(record).job.failedReason, `${code}: ${new CountinghouseError(code).message}`);
        assert.ok(!logged.some((m) => m.startsWith(answeredLine(record.job.id))), `${code}: ${JSON.stringify(logged)}`);
      } finally {
        mine.close();
      }
    }
  });

  it('a module reading its own job is answered its failure as a client is', () => {
    const {forWorker} = require('../../lib/device-manager');
    const hex = crypto.randomBytes(12).toString('hex');
    const rec = {state: 'failed', job: {id: 'j1', failedReason: `ERR refused ${hex}`, stacktrace: [`Error: ERR refused ${hex}\n    at run (/abs/path/lib/x.js:1:1)`],
      data: {deviceID: 'd', outputSchemaHash: 'h'}, opts: {attempts: 3}}};
    const out = forWorker(rec);
    assert.strictEqual(out.job.failedReason, coded('RUN_ENDED_UNANSWERED'));
    assert.deepStrictEqual(out.job.stacktrace, []);
    assert.ok(out.job.data !== rec.job.data);
    assert.deepStrictEqual([out.job.data.deviceID, out.job.data.outputSchemaHash, out.job.opts, out.state], ['d', 'h', undefined, 'failed']);
    assert.ok(!Object.keys(out.job).includes('failedKind'));
    assert.ok(!JSON.stringify(out).includes(hex) && !JSON.stringify(out).includes('/abs/path'));
    const answered = forWorker({state: 'failed', job: {id: 'j1', failedReason: `PROBE_BAD_INPUT: no row\u001ffromHandler\u001frun=j1`, stacktrace: [], data: {}, opts: {}}});
    assert.strictEqual(answered.job.failedReason, 'PROBE_BAD_INPUT: no row');
    assert.ok(!Object.keys(answered.job).includes('failedKind'));
  });

  it('a handler\'s answer is answered as the handler\'s, its marks kept, whichever path stores it', async () => {
    const common = require('../../lib/job-control-common');
    const {markFromHandler} = require('../../lib/countinghouse-error');
    const hex = crypto.randomBytes(8).toString('hex');
    const answers = [
      {err: markFromHandler(Object.assign(new Error(`no such row ${hex}`), {code: 'PROBE_BAD_INPUT'})), text: `PROBE_BAD_INPUT: no such row ${hex}`, fromHandler: true, missingSettings: null},
      {err: CountinghouseError.withFields('SETTING_REQUIRED', {missingSettings: ['apiToken', 'region']}), text: null, fromHandler: false, missingSettings: ['apiToken', 'region']},
      {err: Object.assign(new Error(`gone ${hex}`), {code: 'MODULE_UNLOADED'}), text: `MODULE_UNLOADED: gone ${hex}`, fromHandler: false, missingSettings: null}
    ];
    for (const answer of answers) {
      logged = [];
      const mine = local();
      try {
        let invoked = 0;
        mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
          invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, answer.err, null); }});
        const record = await failedRun(mine, require('../../lib/job-control-common').INTERNAL);
        assert.strictEqual(invoked, 1, String(answer.err.code));
        const read = common.decodeFailedReason(record.job.failedReason, record.job.id);
        assert.deepStrictEqual([read.unmarked, read.fromHandler, read.missingSettings], [false, answer.fromHandler, answer.missingSettings], String(answer.err.code));
        assert.strictEqual(read.text, answer.text != null ? answer.text : `SETTING_REQUIRED: ${answer.err.message}`);
        assert.strictEqual(common.publicRecord(record).job.failedKind, answer.fromHandler ? 'module' : undefined);
        assert.ok(!logged.some((m) => m.startsWith(answeredLine(record.job.id))), JSON.stringify(logged));
      } finally {
        mine.close();
      }
    }
  });

  it('a run\'s timeout is answered with its seconds, and with the catalogue\'s text alone when its seconds aren\'t a number', () => {
    const common = require('../../lib/job-control-common');
    const answerOf = (err) => common.decodeFailedReason(common.runFailure(err, 'j1', true), 'j1');
    const timed = answerOf(Object.assign(new Error('JOB_TIMEOUT: late'), {code: 'JOB_TIMEOUT', fields: {seconds: '5'}}));
    assert.deepStrictEqual([timed.unmarked, timed.text], [false, `JOB_TIMEOUT: ${CountinghouseError.withFields('JOB_TIMEOUT', {seconds: '5'}).message}`]);
    assert.ok(timed.text.includes('(5 s)'), timed.text);
    const odd = `${crypto.randomBytes(8).toString('hex')}x`;
    const other = answerOf(Object.assign(new Error('JOB_TIMEOUT: late'), {code: 'JOB_TIMEOUT', fields: {seconds: odd}}));
    assert.deepStrictEqual([other.unmarked, other.text], [false, coded('JOB_TIMEOUT')]);
    assert.ok(!other.text.includes(odd));
    const real = common.timeoutError(5000);
    assert.deepStrictEqual([real.fields, Object.keys(real).includes('fields'), answerOf(real).text], [{seconds: '5'}, false, real.message]);
  });

  it('a run refused before its handler, on its first start, is answered RUN_FAILED_BEFORE_HANDLER', async () => {
    const hex = crypto.randomBytes(8).toString('hex');
    const mine = local();
    try {
      let invoked = 0;
      mine.authorizeRun = () => Promise.reject(new Error(`refused ${hex}`));
      mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
        invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, null, {ok: 1}); }});
      const record = await failedRun(mine, require('../../lib/job-control-common').INTERNAL);
      assert.deepStrictEqual([invoked, record.job.attemptsMade, readers(record).rest], [0, 1, coded('RUN_FAILED_BEFORE_HANDLER')]);
      assert.ok(!readers(record).all.includes(hex));
    } finally {
      mine.close();
    }
  });

  it('a run whose dispatch throws is answered RUN_ENDED_UNANSWERED', async () => {
    const hex = crypto.randomBytes(8).toString('hex');
    const mine = local();
    try {
      let invoked = 0;
      mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
        invokeJobs: () => { invoked += 1; throw new Error(`module state bug ${hex}`); }});
      const record = await failedRun(mine, require('../../lib/job-control-common').INTERNAL);
      assert.deepStrictEqual([invoked, record.job.attemptsMade, readers(record).rest], [1, 1, coded('RUN_ENDED_UNANSWERED')]);
      assert.ok(!readers(record).all.includes(hex));
    } finally {
      mine.close();
    }
  });

  it('a run\'s second attempt, refused before its handler, is answered RUN_ENDED_UNANSWERED', async () => {
    const hex = crypto.randomBytes(8).toString('hex');
    const mine = local();
    try {
      let invoked = 0;
      let asked = 0;
      mine.authorizeRun = () => { asked += 1; return Promise.reject(new Error(`refused ${hex}`)); };
      mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
        invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, null, {ok: 1}); }});
      const record = await failedRun(mine, require('../../lib/job-control-common').INTERNAL, {attempts: 2});
      assert.deepStrictEqual([invoked, asked, record.job.attemptsMade, readers(record).rest], [0, 2, 2, coded('RUN_ENDED_UNANSWERED')]);
      assert.ok(!readers(record).all.includes(hex));
      assert.strictEqual(logged.filter((m) => m.startsWith(answeredLine(record.job.id))).length, 2, JSON.stringify(logged));
    } finally {
      mine.close();
    }
  });

  it('a run\'s read or write of its task\'s state: its record is the catalogue\'s text, coded, and logged once where it fails a run', () => {
    const {stateRefused, logRefused} = require('../../lib/job-control-common');
    const e = stateRefused('task state read', new Error(said()));
    assert.strictEqual(e.code, 'TASK_STATE_UNAVAILABLE');
    assert.strictEqual(e.message, `TASK_STATE_UNAVAILABLE: ${textOf('TASK_STATE_UNAVAILABLE')}`);
    assert.ok(!JSON.stringify(e).includes(password.slice(0, 6)) && !Object.keys(e).includes('storeSaid'), 'its serialised form holds none of it');
    assert.deepStrictEqual(logged, [], 'not logged where it is made');
    assert.strictEqual(logRefused(e), true);
    assert.strictEqual(logRefused(e), true);
    assert.strictEqual(logRefused(new Error('x')), false);
    assert.strictEqual(logged.length, 1, 'logged once');
    assert.ok(logged[0].startsWith('job store call failed (task state read): ') && /the store refused it/.test(logged[0]));
    assert.ok(logged.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), 'neither the user nor the password is logged');
  });

  it('a run failed by its task\'s state the store refused: its record is the catalogue\'s text, and the store\'s is logged once, cut', async () => {
    const {stateRefused, INTERNAL} = require('../../lib/job-control-common');
    const mine = local();
    try {
      let invoked = 0;
      mine.initJobProcess({recordCall: (k, t, c, cb) => { if (cb) cb(null); },
        invokeJobs: (deviceID, serviceID, actionName, input, jobID, callback) => { invoked += 1; setImmediate(callback, null, {ok: 1}); }});
      // (its task's state read before the run, as a 2026-07-28 task's is: refused)
      mine.setAskHooks({before: () => Promise.reject(stateRefused('task state read', new Error(said()))),
        asked: () => Promise.resolve(null), settled: () => Promise.resolve(), holdMs: () => 60000});
      const added = await new Promise((resolve) => mine.addJob(INTERNAL, {name: 'n', era: 'modern', asks: true}, 'd', 's', 'a', {}, (err, r) => resolve({err, r})));
      assert.ifError(added.err);
      let record = null;
      for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
        record = await new Promise((resolve) => mine.getJob(INTERNAL, added.r.id, (err, r) => resolve(r)));
        if (record != null && record.state === 'failed') break;
      }
      assert.ok(record != null && record.state === 'failed', `the run failed: ${record != null ? record.state : record}`);
      assert.strictEqual(invoked, 0, 'nothing ran');
      const kept = JSON.stringify(record);
      assert.ok(kept.includes('TASK_STATE_UNAVAILABLE') && !kept.includes(password.slice(0, 6)) && !kept.includes(user) && !/the store refused it/.test(kept), 'the record holds the code, none of the store\'s text');
      const lines = logged.filter((m) => /the store refused it/.test(m));
      assert.strictEqual(lines.length, 1, JSON.stringify(logged.map((m) => m.split(password).join('<pw>').split(user).join('<user>'))));
      assert.ok(lines[0].startsWith('job store call failed (task state read): '), 'labelled with its call');
      assert.ok(!logged.some((m) => m.startsWith('TASK_STATE_UNAVAILABLE')), 'no line of the catalogue\'s text');
      assert.ok(logged.every((m) => !m.includes(password.slice(0, 6)) && !m.includes(user)), 'neither the user nor the password is logged');
    } finally {
      mine.close();
    }
  });
});
