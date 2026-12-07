// Restart, backoff and suspend as pure logic, on a fake clock.
const assert = require('assert');
const ModuleSupervisor = require('../../lib/module-supervisor');

function harness() {
  const h = {t: 0, timers: [], restarts: []};
  h.sup = new ModuleSupervisor({
    now: () => h.t,
    setTimer: (fn, ms) => { const timer = {fn: fn, at: h.t + ms, cancelled: false}; h.timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer != null) timer.cancelled = true; },
    restart: (name, record) => h.restarts.push({name: name, at: h.t, modulePath: record.modulePath})
  });
  h.advance = (ms) => {
    h.t += ms;
    h.timers.filter((x) => !x.cancelled && x.at <= h.t).forEach((x) => { x.cancelled = true; x.fn(); });
  };
  return h;
}

const SPECS = {dev1: {device: {friendlyName: 'm'}}};

describe('sandbox 06: module supervisor', () => {
  it('restarts after 1 s, then 2 s, and suspends on the third exit', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.deepStrictEqual(h.sup.exited('m', 'crash: boom', SPECS), {action: 'restart', delayMs: 1000, at: 1000});
    h.advance(1000);
    assert.deepStrictEqual(h.restarts, [{name: 'm', at: 1000, modulePath: '/m'}]);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.exited('m', 'heap limit', SPECS).delayMs, 2000);
    h.advance(2000);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.deepStrictEqual(h.sup.exited('m', 'blocked event loop', SPECS), {action: 'suspend'});
    assert.strictEqual(h.sup.status('m').state, 'suspended');
    h.advance(120000);
    assert.strictEqual(h.restarts.length, 2);
  });

  // (a restart that can't start yet -- a call still running over a folder it needs, MODULE_START_WAITING -- is
  // tried again after the backoff, and never counted as an exit: one module's stuck call never gets another
  // suspended)
  it('a restart that couldn\'t start yet is tried again after the backoff, never suspended, however often', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: boom', SPECS);
    h.advance(1000);
    const delays = [];
    for (let i = 0; i < 8; i++) {
      const d = h.sup.waiting('m', 'restart refused: not yet', SPECS);
      assert.strictEqual(d.action, 'restart');
      assert.strictEqual(h.sup.status('m').state, 'restarting');
      delays.push(d.delayMs);
      h.advance(d.delayMs);
    }
    assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.strictEqual(h.restarts.length, 9);
    assert.strictEqual(h.sup.status('m').exits.length, 1, 'a wait counted as an exit');
    // (it starts: the waits are forgotten, and its exits are counted as before)
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.waiting('m', 'restart refused: not yet', SPECS).delayMs, 1000);
    h.advance(1000);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.exited('m', 'crash: boom', SPECS).delayMs, 2000);
  });

  it('the module manager hands a restart refused for a walk still waiting to the supervisor\'s backoff, never suspending it', () => {
    const h = harness();
    const {restartFailed} = require('../../lib/module-manager');
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: boom', SPECS);
    const record = h.sup.records.m;
    const givenUp = [];
    const mm = {supervisor: h.sup, givenUp: (n, code) => givenUp.push(code)};
    // (each refusal is logged: the logger's lines taken here, given back after)
    const LOG = require('../../lib/logger');
    const kept = {E: LOG.E, I: LOG.I};
    const logged = [];
    const errors = [];
    LOG.E = (e) => { errors.push(e instanceof Error ? e.message : String(e)); return e; };
    LOG.I = (line) => { logged.push(String(line)); };
    try {
      for (let i = 0; i < 6; i++) {
        h.advance(60000);
        restartFailed(mm, 'm', record, Object.assign(new Error('The module could not start yet; retry shortly.'), {code: 'MODULE_START_WAITING'}));
        assert.strictEqual(h.sup.status('m').state, 'restarting');
      }
      assert.deepStrictEqual(givenUp, []);
      assert.strictEqual(h.sup.status('m').exits.length, 1);
      assert.strictEqual(logged.filter((l) => /^module sandbox: m could not start yet; trying again in [0-9]+ ms$/.test(l)).length, 6, JSON.stringify(logged));
      // (a wait is no error: the walk's own line said which folder; nothing at error level here)
      assert.deepStrictEqual(errors, []);
      // (any other failure is still an exit: three in the window suspend)
      restartFailed(mm, 'm', record, new Error('a crash'));
      restartFailed(mm, 'm', record, new Error('a crash'));
      assert.strictEqual(h.sup.status('m').state, 'suspended');
      assert.deepStrictEqual(givenUp, ['MODULE_SUSPENDED']);
    } finally {
      LOG.E = kept.E;
      LOG.I = kept.I;
    }
  });

  it('caps the delay at 60 s', () => {
    const h = harness();
    const sup = new ModuleSupervisor({now: () => 0, setTimer: () => null, clearTimer: () => {}, restart: () => {}});
    assert.strictEqual(sup.backoffFor(7), 60000);
    assert.strictEqual(h.sup.backoffFor(1), 1000);
  });

  it('forgets exits older than 10 minutes', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    h.advance(1000);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: b', SPECS);
    h.advance(600001);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.exited('m', 'crash: c', SPECS).delayMs, 1000);
  });

  it('answers calls for a restarting or suspended module\'s devices', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: boom', SPECS);
    assert.deepStrictEqual(h.sup.errorForDevice('dev1'),
      {code: 'MODULE_RESTARTING', module: 'm', reason: 'crash: boom', retryAt: 1000});
    assert.deepStrictEqual(h.sup.retainedSpecs(), SPECS);
    assert.strictEqual(h.sup.errorForDevice('other'), null);
  });

  it('keeps the package.json given at an exit, and the last one through an exit with none (F3-5)', () => {
    const h = harness();
    const pkg = {name: 'm', version: '1.0.0', countinghouse: {role: 'part'}};
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: boom', SPECS, pkg);
    assert.strictEqual(h.sup.packageInfoOf('m'), pkg);
    // a worker that exited before its devices registered has none: the last one stays
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: again', SPECS, null);
    assert.strictEqual(h.sup.packageInfoOf('m'), pkg);
    // an operator's restart, reload or upgrade clears the record, and it
    h.sup.clear('m');
    assert.strictEqual(h.sup.packageInfoOf('m'), null);
    assert.strictEqual(h.sup.packageInfoOf('never'), null);
  });

  it('clear() cancels a pending restart and resets the history', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    h.sup.clear('m');
    h.advance(5000);
    assert.strictEqual(h.restarts.length, 0);
    assert.strictEqual(h.sup.errorForDevice('dev1'), null);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.exited('m', 'crash: b', SPECS).delayMs, 1000);
  });

  it('track() after a restart keeps the history but marks the module running', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    h.advance(1000);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    const s = h.sup.status('m');
    assert.strictEqual(s.state, 'running');
    assert.strictEqual(s.exits.length, 1);
  });

  it('a second exit before the restart cancels the pending restart timer', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    h.sup.exited('m', 'crash: b', SPECS);
    h.advance(5000);
    assert.strictEqual(h.restarts.length, 1);
  });

  it('suspend() puts a restarting module straight into suspended and cancels its timer', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    assert.strictEqual(h.sup.suspend('m', 'restart refused: x'), true);
    h.advance(5000);
    assert.strictEqual(h.restarts.length, 0);
    const s = h.sup.status('m');
    assert.strictEqual(s.state, 'suspended');
    assert.strictEqual(s.lastReason, 'restart refused: x');
    assert.strictEqual(h.sup.suspend('nope', 'x'), false);
  });

  it('isCurrent() is false for a record that clear() or a newer record replaced', () => {
    const h = harness();
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    h.sup.exited('m', 'crash: a', SPECS);
    h.advance(1000);
    const rec = h.restarts[0];
    assert.ok(rec != null);
    const record = h.sup.records.m;
    assert.strictEqual(h.sup.isCurrent('m', record), true);
    h.sup.clear('m');
    assert.strictEqual(h.sup.isCurrent('m', record), false);
    h.sup.track('m', {modulePath: '/m', version: '1.0.0'});
    assert.strictEqual(h.sup.isCurrent('m', record), false);
  });
});
