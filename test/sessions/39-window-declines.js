'use strict';
// A session's decline state across a missed reconnect window (1.1,
// security-only): a session that misses its 60 s window is gone, and its
// shim opens a new session and replays its one record. That record carried
// only the cap tightenings, so the new session started with no locks and
// all its forms: a form could be shown again for a kind the user declined
// in that session. The record now carries the session's decline state
// (`declines`: exactly {locks, formsLeft, unanswered}, settings-confirm's
// export) beside the caps, and a replay applies it only ever tighter
// (Confirmations.restore). One not shaped as the export makes it is not
// kept: the session is refused, SESSION_TIGHTENINGS_LOST, as a malformed cap
// is (the reviewer's ruling: a decline lock is a tightening). The shim keeps
// the record's bytes as the runtime sent them (a 1.0 shim too), so nothing
// changes there.
const assert = require('assert');
const EventEmitter = require('events');
const options = require('../../lib/cli-options');
const notices = require('../../lib/notices');
const sessions = require('../../lib/sessions');
const settings = require('../../lib/session-settings');
const jobSessions = require('../../lib/job-sessions');
const settingsTool = require('../../lib/settings-tool');
const confirm = require('../../lib/settings-confirm');

const MiB = 1024 * 1024;

describe('sessions 39: a session\'s declines ride its shim record, and come back only ever tighter', () => {
  const A = 'a'.repeat(32);
  const C = 'c'.repeat(32);
  let reg;
  let frames;
  let saved;
  const openSession = (id) => {
    const s = new EventEmitter();
    s.id = id;
    // (a client that can show a form: one that says conditions: no latches every kind, N1, which would hide what this tests)
    s.client = {status: 'ok', conditions: 'yes', repo: null};
    s.notify = () => {};
    s.connected = true;
    frames[id] = [];
    s.record = (entry) => { if (s.connected) frames[id].push(['record', entry]); };
    s.forget = () => { if (s.connected) frames[id].push(['forget']); };
    s.tightenings = (ok, after) => frames[id].push(['tightenings', ok, after]);
    reg.emit('session', s);
    return s;
  };
  const lastRecord = (id) => { const r = frames[id].filter((f) => f[0] === 'record'); return r.length === 0 ? null : r[r.length - 1][1]; };
  // (what the shim holds now: its frames played in order, a forget erasing what came before)
  const held = (id) => frames[id].reduce((h, f) => (f[0] === 'forget' ? null : f[0] === 'record' ? f[1] : h), null);
  const reset = () => { sessions.resetForTests(); settings.resetForTests(); jobSessions.resetForTests(); notices.resetForTests(); settingsTool.resetForTests(); confirm.resetForTests(); };
  beforeEach(() => {
    saved = {maxOutputBytes: options.maxOutputBytes, requestTimeout: options.requestTimeout};
    Object.assign(options, {maxOutputBytes: 8 * MiB, requestTimeout: 30000});
    reset();
    reg = new EventEmitter();
    sessions.attach(reg);
    frames = {};
  });
  afterEach(() => { Object.assign(options, saved); reset(); });

  it('a decline reaches the shim at once, in the session\'s one record, after the caps', () => {
    openSession(A);
    confirm.confirmations(A).decline('maxOutputBytes');
    assert.deepStrictEqual(lastRecord(A), {declines: {locks: ['maxOutputBytes'], formsLeft: 3, unanswered: []}});
    // (a cap beside it: one record, the caps first)
    settings.set(A, 'requestTimeout', 20000);
    const rec = lastRecord(A);
    assert.deepStrictEqual(Object.keys(rec), ['requestTimeout', 'declines']);
    assert.deepStrictEqual(rec.declines.locks, ['maxOutputBytes']);
  });

  it('a new session that replays the record holds the lock: the kind the user declined stays declined', () => {
    openSession(A);
    confirm.confirmations(A).decline('enabled.some-pack');
    const record = lastRecord(A);
    // (the window missed: A is gone, and its shim opens C and replays)
    const s = openSession(C);
    assert.deepStrictEqual(confirm.exportedOf(C).locks, [], 'a fresh session holds no lock');
    s.emit('replay', [record]);
    assert.deepStrictEqual(confirm.exportedOf(C).locks, ['enabled']);
    assert.ok(confirm.confirmations(C).declined('enabled.other-pack'));
  });

  const answers = (id) => frames[id].filter((f) => f[0] === 'tightenings').map((f) => [f[1], f[2]]);

  it('a well-shaped declines only tightens: locks and unanswered added, forms never given back; answered kept', () => {
    const s = openSession(C);
    confirm.confirmations(C).restore({locks: ['module'], formsLeft: 1, unanswered: []});
    s.emit('replay', [{declines: {locks: ['enabled'], formsLeft: 3, unanswered: ['requestTimeout']}}]);
    assert.deepStrictEqual(answers(C), [[true, 'replay']]);
    assert.strictEqual(sessions.refusalOf(C), null);
    const d = confirm.exportedOf(C);
    assert.deepStrictEqual([d.locks, d.formsLeft, d.unanswered], [['enabled', 'module'], 1, ['requestTimeout']], 'forms are never given back');
  });

  // (the reviewer's ruling: one the runtime doesn't understand is not kept -- refused, its calls stopped -- never dropped
  // in silence, which would bring back the form a decline locked)
  it('a malformed declines is not kept: the session is refused, SESSION_TIGHTENINGS_LOST, its calls stopped', () => {
    const inFlight = require('../../lib/mcp/in-flight');
    const D = 'd'.repeat(32);
    for (const bad of [{locks: ['secret'], formsLeft: 3, unanswered: []}, {locks: ['module'], formsLeft: 3, unanswered: ['module']},
      {locks: ['module', 'module'], formsLeft: 3, unanswered: []}, {locks: ['module'], formsLeft: 3, unanswered: [], extra: 1},
      {locks: ['module'], formsLeft: 3}, {locks: 'module', formsLeft: 3, unanswered: []}, {locks: ['module'], formsLeft: 1.5, unanswered: []},
      {locks: ['module'], formsLeft: -1, unanswered: []}, {locks: ['module'], formsLeft: 9, unanswered: []}, null, 'module', ['module']]) {
      const why = [];
      const unregister = inFlight.register(D, 7, (w) => why.push(w));
      try {
        const t = openSession(D);
        t.emit('replay', [{declines: bad}]);
        assert.deepStrictEqual(answers(D), [[false, 'replay']], JSON.stringify(bad));
        const refusal = sessions.refusalOf(D);
        assert.ok(refusal != null && refusal.code === 'SESSION_TIGHTENINGS_LOST', `${JSON.stringify(bad)}: ${refusal && refusal.code}`);
        assert.deepStrictEqual(why, ['refused'], `${JSON.stringify(bad)}: its call in flight stopped`);
      } finally { unregister(); }
      reset(); reg = new EventEmitter(); sessions.attach(reg); frames = {};
    }
  });

  // (a latch -- a client that says it can't show a form -- locks every kind for the session's life, but it is the client's
  // to say again in the next session: only the user's own locks ride the record; one declined before the latch stays)
  it('a latch alone records no declines; a kind the user declined stays recorded under a latch', () => {
    openSession(A);
    confirm.confirmations(A).latch();
    assert.strictEqual(lastRecord(A), null, 'a latch alone: nothing to keep');
    openSession(C);
    confirm.confirmations(C).decline('requestTimeout');
    confirm.confirmations(C).latch();
    assert.deepStrictEqual(lastRecord(C).declines.locks, ['requestTimeout']);
  });

  // (a form the user left unanswered, then a latch: the latch's lock isn't the user's, but the expiry is, so the kind
  // rides the record as unanswered, never dropped from both lists -- the medium on this change)
  it('an unanswered form, then a latch: the kind stays recorded as unanswered', () => {
    openSession(A);
    confirm.confirmations(A).countExpiry('module.m.s');
    assert.deepStrictEqual(lastRecord(A).declines.unanswered, ['module']);
    confirm.confirmations(A).latch();
    const h = held(A);
    assert.ok(h != null && h.declines != null, `the shim still holds the decline state: ${JSON.stringify(frames[A])}`);
    assert.deepStrictEqual([h.declines.locks, h.declines.unanswered], [[], ['module']]);
  });

  it('the longest decline state stays far inside the shim\'s record bound (16 KiB)', () => {
    openSession(A);
    for (const name of ['maxOutputBytes', 'requestTimeout', 'enabled.p', 'module.m.s']) confirm.confirmations(A).decline(name);
    settings.set(A, 'requestTimeout', 20000);
    settings.set(A, 'maxOutputBytes', 2 * MiB);
    assert.ok(JSON.stringify(lastRecord(A)).length < 512, JSON.stringify(lastRecord(A)));
  });
});
