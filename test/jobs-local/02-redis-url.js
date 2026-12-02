'use strict';

// job-control.js's initJobProcess with a redisUrl that isn't a Redis URL:
// the refusal is logged and returned, never thrown (the catch once read `err`
// inside catch (e)). It names the option, never its value or the parse
// error (which could carry the value, password included). It returns before
// any queue is built, so nothing connects to a Redis.

const assert = require('assert');

describe('jobs-local 02: a redisUrl that is not a Redis URL is logged, not thrown, its value never said', () => {
  const options = require('../../lib/cli-options');
  const LOG = require('../../lib/logger');
  let redisUrl;
  let logE;
  let logged;
  before(() => {
    redisUrl = options.redisUrl;
    logE = LOG.E;
    options.redisUrl = undefined;
    logged = [];
    LOG.E = (e) => { logged.push(e); return e; };
  });
  after(() => {
    options.redisUrl = redisUrl;
    LOG.E = logE;
  });

  it('initJobProcess logs the refusal that names the option, and returns it; no queue is built', () => {
    const jobControl = require('../../lib/job-control');
    const {NOT_A_REDIS_URL} = require('../../lib/redis-url');
    let out;
    assert.doesNotThrow(() => { out = jobControl.initJobProcess({}); });
    assert.strictEqual(logged.length, 1);
    assert.strictEqual(logged[0].message, NOT_A_REDIS_URL);
    assert.ok(out === logged[0]);
    assert.strictEqual(jobControl.jobQueue == null, true, 'no queue was built');
  });

  it('a redisUrl that holds a password and is not a Redis URL: the same refusal, the password nowhere in it', () => {
    const jobControl = require('../../lib/job-control');
    const {NOT_A_REDIS_URL} = require('../../lib/redis-url');
    const secret = ['pw', 'jl', String(process.pid)].join('');
    options.redisUrl = `http://user:${secret}@127.0.0.1/0`;
    logged = [];
    const out = jobControl.initJobProcess({});
    assert.strictEqual(logged.length, 1);
    assert.ok(!logged[0].message.includes(secret), 'its value never said');
    assert.strictEqual(logged[0].message, NOT_A_REDIS_URL);
    assert.ok(out === logged[0]);
    assert.strictEqual(jobControl.jobQueue == null, true, 'no queue was built');
  });
});
