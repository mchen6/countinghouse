// A validator whose start throws at once (lib/validator-pool.js spawn: `new
// Worker` with no thread or memory to give, ERR_WORKER_INIT_FAILED or a
// RangeError) keeps its place and is tried again, with a backoff, until it
// starts: never a place lost until a restart, never one more lost per throw,
// never a pool made part way. And the paths around it: the spare that takes a
// place is never left named as the spare too; a refusal answers before it
// logs; a resize waiting on a start that throws stops at once, and says so.
//
// The throws come from a subclass's newWorker (the pool's one place a worker
// is made); real validator workers otherwise.
const assert = require('assert');
const {notSameRef} = require('../helpers/same-ref');

describe('module-loading 48: a validator whose start throws', function() {
  this.timeout(120000);
  let ValidatorPool = null;
  const LOG = require('../../lib/logger');
  let logE = null;
  let logW = null;
  const errors = [];
  let workerOptions = null;
  let wasWorkerThread = false;
  let wasSandbox = null;
  const pools = [];
  before(() => {
    const options = require('../../lib/cli-options');
    wasWorkerThread = options.workerThread === true;
    wasSandbox = options.moduleSandbox;
    // (no module loads here: the mode named, the default's)
    options.setOptions({workerThread: true, moduleSandbox: 'enforce'});
    workerOptions = options.getOptionsForWorker();
    ({ValidatorPool} = require('../../lib/validator-pool'));
    logE = LOG.E;
    logW = LOG.W;
    LOG.E = (e) => { errors.push(String(e && e.message)); return e; };
    LOG.W = (line) => line;
  });
  afterEach(() => { while (pools.length > 0) pools.pop().close(); errors.length = 0; });
  after(() => {
    LOG.E = logE;
    LOG.W = logW;
    require('../../lib/cli-options').setOptions({workerThread: wasWorkerThread, moduleSandbox: wasSandbox});
  });

  // throws(n) -> whether the n-th worker made (1-based) throws instead
  const throwing = (throws) => {
    function P(o) { this.made = 0; this.thrown = 0; ValidatorPool.call(this, o); }
    P.prototype = Object.create(ValidatorPool.prototype);
    P.prototype.constructor = P;
    P.prototype.newWorker = function() {
      this.made = (this.made || 0) + 1;
      if (throws(this.made, this)) {
        this.thrown = (this.thrown || 0) + 1;
        throw Object.assign(new Error('Worker initialization failure: ENOMEM'), {code: 'ERR_WORKER_INIT_FAILED'});
      }
      return ValidatorPool.prototype.newWorker.call(this);
    };
    return P;
  };
  const make = (P, opts = {}) => {
    const p = new P(Object.assign({size: 2, timeoutMs: 300, compileMs: 2000, workerOptions}, opts));
    pools.push(p);
    return p;
  };
  const until = async (cond, ms = 30000) => {
    for (let w = 0; !cond() && w < ms; w += 20) await new Promise((r) => setTimeout(r, 20));
    return cond();
  };
  const allReady = (p) => p.slots.every((s) => s.ready && s.worker != null) && p.spare != null && p.spare.ready;

  it('a pool whose first starts throw is made whole: each place is tried again until it starts, the spare too', async () => {
    const P = throwing((n) => n <= 4);
    let p = null;
    assert.doesNotThrow(() => { p = make(P); }, 'the pool was not made');
    assert.strictEqual(p.slots.length, 2);
    assert.ok(await until(() => allReady(p)), 'a place stayed without a validator');
    assert.ok(p.thrown >= 3, `${p.thrown} starts threw`);
    assert.ok(!p.slots.includes(p.spare), 'the spare is also a slot');
    assert.ok(errors.some((e) => /^validator: a validator could not be started \(Worker initialization failure: ENOMEM\); retrying in \d+ ms$/.test(e)), errors.join('\n'));
  });

  it('a first start that throws for anything but want of a thread or memory: the pool is not made, and what it started is ended', () => {
    const made = [];
    function Q(o) { ValidatorPool.call(this, o); }
    Q.prototype = Object.create(ValidatorPool.prototype);
    Q.prototype.constructor = Q;
    Q.prototype.newWorker = function() {
      if (made.length === 1) throw Object.assign(new Error('could not be cloned'), {name: 'DataCloneError'});
      const w = ValidatorPool.prototype.newWorker.call(this);
      made.push(w);
      return w;
    };
    assert.throws(() => new Q({size: 2, timeoutMs: 300, compileMs: 2000, workerOptions}), /could not be cloned/);
    assert.strictEqual(made.length, 1);
    // (its worker was told to end: terminate() was called, so no exit handler of the pool's counts it)
    return new Promise((r, j) => { made[0].once('exit', r); setTimeout(() => j(new Error('the first worker was left running')), 10000).unref(); });
  });

  it('a replacement whose start throws keeps its place: no place is lost, and none is lost per throw', async () => {
    let fail = 0;
    const P = throwing(() => fail > 0 && fail-- > 0);
    const p = make(P, {size: 2});
    assert.ok(await until(() => allReady(p)));
    for (let round = 0; round < 3; round++) {
      fail = 3;
      const s = p.slots[round % 2];
      s.worker.terminate();
      assert.ok(await until(() => fail === 0 && allReady(p)), `round ${round}: a place stayed without a validator`);
      assert.strictEqual(p.slots.length, 2);
      assert.ok(!p.slots.includes(p.spare), 'the spare is also a slot');
      assert.strictEqual(new Set(p.slots).size, 2, 'one validator in two places');
    }
  });

  it('a ready spare that takes a place is not left named as the spare when its successor\'s start throws', async () => {
    let fail = false;
    const P = throwing(() => fail);
    const p = make(P, {size: 1});
    assert.ok(await until(() => allReady(p)));
    const spare = p.spare;
    fail = true;
    p.slots[0].worker.terminate();
    assert.ok(await until(() => p.slots[0] === spare), 'the ready spare did not take the place');
    notSameRef(p.spare, spare, 'the spare that took the place is still named as the spare');
    fail = false;
    assert.ok(await until(() => allReady(p)), 'no new spare started');
    assert.ok(p.spare !== p.slots[0]);
  });

  it('a delayed start that throws in its timer is tried again: the slot gets its worker', async () => {
    let fail = 0;
    const P = throwing(() => fail > 0 && fail-- > 0);
    const p = make(P, {size: 1});
    assert.ok(await until(() => allReady(p)));
    fail = 2;
    // (outside the pool's slots, so close() never ends it: ended here on every path, a failed wait included)
    const slot = p.spawn(50);
    try {
      assert.ok(slot.worker == null, 'started at once');
      assert.ok(await until(() => slot.worker != null && slot.ready), 'the delayed slot never got a worker');
    } finally {
      slot.ending = true;
      if (slot.worker != null) slot.worker.terminate();
    }
  });

  it('a refusal answers its request before it logs: a log that throws leaves nothing unanswered', async () => {
    // (no validator starts: the check waits out its 100 ms in the queue and is refused)
    const p = make(throwing(() => true), {size: 1});
    const realE = LOG.E;
    LOG.E = (e) => { if (/not validated/.test(String(e && e.message))) throw new Error('the log failed'); return realE(e); };
    const caught = [];
    const onUncaught = (e) => { caught.push(e); };
    const mochaHandlers = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    try {
      const answer = await Promise.race([
        p.request('k#1', 'check', {type: 'check'}, {action: 'a', which: 'input', caller: null}, 100),
        new Promise((r) => setTimeout(() => r('unanswered'), 3000))]);
      assert.notStrictEqual(answer, 'unanswered', 'the request was never answered');
      assert.strictEqual(Array.isArray(answer) && answer[0] != null ? answer[0].code : answer, 'VALIDATION_TIMEOUT');
      assert.deepStrictEqual(caught.map((e) => e.message), ['the log failed'], 'the refusal\'s log did not run');
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      for (const h of mochaHandlers) process.on('uncaughtException', h);
      LOG.E = realE;
    }
  });

  it('a resize waiting on a replacement whose start throws stops at once, saying so', async function() {
    // (its wait is 60 s, past this test's own bound: waiting it out fails the test)
    this.timeout(30000);
    let fail = false;
    const P = throwing(() => fail);
    const p = make(P, {size: 1, resizeWaitMs: 60000});
    assert.ok(await until(() => allReady(p)));
    fail = true;
    await assert.rejects(p.resize(64 * 1024 * 1024 * 4), (e) => e.code === 'RESIZE_STOPPED' && e.message === 'the validators were not resized: a validator could not be started (Worker initialization failure: ENOMEM)');
    fail = false;
  });
});
