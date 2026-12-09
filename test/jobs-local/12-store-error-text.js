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

  it('a list', async () => {
    const q = queue();
    refusedAs(await errOf((cb) => runner(q).listJobs({appKey: 'mine-key'}, cb)), 'GET_JOB_ERROR', 'getJobs');
    assert.ok((q.called.getJobCountByTypes || 0) + (q.called.getJobs || 0) > 0, 'the store was asked');
  });

  it('a run\'s read or write of its task\'s state: its record is the catalogue\'s text, coded', () => {
    const {stateRefused} = require('../../lib/job-control-common');
    const e = stateRefused('task state read', new Error(said()));
    assert.strictEqual(e.code, 'TASK_STATE_UNAVAILABLE');
    assert.strictEqual(e.message, `TASK_STATE_UNAVAILABLE: ${textOf('TASK_STATE_UNAVAILABLE')}`);
    assert.ok(logged.some((m) => m.startsWith('job store call failed (task state read): ')) && logged.every((m) => !m.includes(password.slice(0, 6))));
  });
});
