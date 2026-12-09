'use strict';
// A job call the store refuses is answered with the catalogue's own text for
// its code, never with the store's text, and the log says which call failed
// with no part of --redisUrl's user or password. Server-free:
// lib/job-control.js over a stub queue whose every call rejects with an
// error made at run time.
const assert = require('assert');
const crypto = require('crypto');
const options = require('../../lib/cli-options');
const LOG = require('../../lib/logger');
const {CountinghouseError, errorBody} = require('../../lib/countinghouse-error');
const {useIdentity} = require('../helpers/identity-scope');

describe('jobs-local 12: a job call the store refuses is answered with the runtime\'s own text', function() {
  this.timeout(20000);
  useIdentity(['mine-key']);
  const user = `u${crypto.randomBytes(6).toString('hex')}`;
  const password = crypto.randomBytes(16).toString('hex');
  const said = () => `ERR the store refused it (${user} ${password})`;
  let saved = null;
  let logE = null;
  let logged = [];
  before(() => {
    saved = {workerThread: options.workerThread, redisUrl: options.redisUrl};
    options.workerThread = true;
    options.redisUrl = `redis://${user}:${password}@127.0.0.1:1`;
    logE = LOG.E;
    LOG.E = (m) => { logged.push(String(m != null && m.message != null ? m.message : m)); };
  });
  beforeEach(() => { logged = []; });
  after(() => {
    LOG.E = logE;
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

  it('a repeating add whose cron pattern can\'t be read is the caller\'s to fix: the store is never asked', async () => {
    const q = queue();
    const err = await errOf((cb) => runner(q).addJob({appKey: 'mine-key'}, {name: 'n', repeat: {cron: '61 * * * *'}}, 'd', 's', 'a', {}, cb));
    assert.ok(err != null && err.code === 'JOB_OPTS_INVALID' && /repeat\.cron is not a cron pattern: /.test(err.message), `answered ${err != null ? err.message : err}`);
    assert.strictEqual(q.called.upsertJobScheduler, undefined, 'the store was not asked');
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
});
