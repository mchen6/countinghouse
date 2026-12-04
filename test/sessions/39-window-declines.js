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
    s.replace = (entries) => { if (s.connected) frames[id].push(['replace', entries]); };
    s.tightenings = (ok, after) => frames[id].push(['tightenings', ok, after]);
    reg.emit('session', s);
    return s;
  };
  // (the last snapshot's entry, whichever frame carried it: a record adds one, a replace is the whole set)
  const lastRecord = (id) => { const r = frames[id].filter((f) => f[0] === 'record' || (f[0] === 'replace' && f[1].length > 0)); if (r.length === 0) return null; const f = r[r.length - 1]; return f[0] === 'record' ? f[1] : f[1][f[1].length - 1]; };
  // (what the shim holds now: its frames played in order, a replace the whole set)
  const held = (id) => frames[id].reduce((h, f) => (f[0] === 'replace' ? (f[1].length > 0 ? f[1][f[1].length - 1] : null) : f[0] === 'record' ? f[1] : h), null);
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
      {locks: ['module'], formsLeft: -1, unanswered: []}, {locks: ['module'], formsLeft: 9, unanswered: []}, null, 'module', ['module'],
      {locks: [], formsLeft: 3, unanswered: 'module'}, {locks: [], formsLeft: '3', unanswered: []}, 7]) {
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

  // (the Fable high review, 1: a latch -- one "no" from a client is final, since a hook can be deleted from disk and a fresh
  // check then says yes while the client still answers forms itself -- rides the record too: the record lives as long as
  // the shim, i.e. the client process, which is the latch's own life. A new session after a missed window has no other
  // carrier: its own conditions are a fresh scan.)
  it('a latch rides the record: a latched session, its hook gone, the window missed: the new session holds every lock', () => {
    openSession(A);
    confirm.confirmations(A).latch();
    const record = held(A);
    assert.deepStrictEqual(record.declines.locks, ['enabled', 'maxOutputBytes', 'module', 'requestTimeout']);
    // (the new session's client says yes now -- the hook was removed -- so no latch comes from it)
    const s = openSession(C);
    s.emit('replay', [record]);
    assert.deepStrictEqual(confirm.exportedOf(C).locks, ['enabled', 'maxOutputBytes', 'module', 'requestTimeout'], 'no form for any kind');
  });

  it('an unanswered form, then a latch: the kind is held, locked by the latch', () => {
    openSession(A);
    confirm.confirmations(A).countExpiry('module.m.s');
    assert.deepStrictEqual(held(A).declines.unanswered, ['module']);
    confirm.confirmations(A).latch();
    const h = held(A);
    assert.ok(h != null && h.declines != null, `the shim still holds the decline state: ${JSON.stringify(frames[A])}`);
    assert.ok(h.declines.locks.includes('module'), JSON.stringify(h.declines));
  });

  // (the Fable high review, 2: a resume inside an open form's 120 s replays a record that counted the form as unanswered,
  // provisionally; its kind is left out of the replay, so the user's yes to that form isn't refused as locked)
  it('a resume of a latched session replaying its own decline state restores nothing: no lock becomes a user\'s (the undo of its own lowering stays open)', () => {
    const s = openSession(A);
    // (a client frame saying no: the session latches)
    s.client = Object.assign({}, s.client, {conditions: 'no'});
    s.emit('client', s.client);
    const confirm = require('../../lib/settings-confirm');
    const c = confirm.confirmations(A);
    const before = confirm.KINDS.map((k) => c.userLockOf(k));
    const own = confirm.exportedOf(A);
    assert.ok(own.locks.length > 0, 'latched: it holds locks');
    s.emit('replay', [{declines: own}]);
    assert.deepStrictEqual(confirm.KINDS.map((k) => c.userLockOf(k)), before, 'no kind marked a restored user lock');
    assert.deepStrictEqual(confirm.exportedOf(A), own);
  });

  // the re-check on #630, F1: a declines equal to the store's export restores nothing, but the entry's caps beside it are still
  // applied and judged -- a record carries both in one entry
  const latch = (s) => { s.client = Object.assign({}, s.client, {conditions: 'no'}); s.emit('client', s.client); };
  it('a latched session\'s record (a cap beside its declines) replayed into a latched session: the cap applied and recorded', () => {
    const a = openSession(A);
    latch(a);
    settings.set(A, 'requestTimeout', 10000);
    const record = lastRecord(A);
    assert.deepStrictEqual(Object.keys(record).sort(), ['declines', 'requestTimeout'], JSON.stringify(record));
    const c = openSession(C);
    latch(c);
    c.emit('replay', [record]);
    assert.deepStrictEqual(answers(C), [[true, 'replay']]);
    assert.strictEqual(settings.effective(C, 'requestTimeout'), 10000, 'the cap applied');
    assert.strictEqual(lastRecord(C).requestTimeout, 10000, 'and in the record');
  });

  it('a cap the bounds refuse, beside a declines equal to the export, is answered not kept', () => {
    const c = openSession(C);
    latch(c);
    const own = require('../../lib/settings-confirm').exportedOf(C);
    c.emit('replay', [{requestTimeout: 1, declines: own}]);
    assert.deepStrictEqual(answers(C), [[false, 'replay']]);
  });

  it('a replay on a resume leaves out the kind of a form open now', () => {
    const s = openSession(A);
    const c = confirm.confirmations(A);
    c.countExpiry('maxOutputBytes');
    const staged = c.stage({name: 'maxOutputBytes', old: 8 * MiB, next: 16 * MiB, client: {name: 'test', version: '1'}, session: A});
    assert.ok(staged != null, 'premise: a form is open');
    const record = held(A);
    assert.ok(record.declines.locks.includes('maxOutputBytes'), `premise: the record counts the open form: ${JSON.stringify(record)}`);
    s.emit('replay', [record]);
    assert.ok(!c.declines.has('maxOutputBytes'), 'not locked by the replay: the open form can still be answered');
  });

  it('the longest decline state stays far inside the shim\'s record bound (16 KiB)', () => {
    openSession(A);
    for (const name of ['maxOutputBytes', 'requestTimeout', 'enabled.p', 'module.m.s']) confirm.confirmations(A).decline(name);
    settings.set(A, 'requestTimeout', 20000);
    settings.set(A, 'maxOutputBytes', 2 * MiB);
    assert.ok(JSON.stringify(lastRecord(A)).length < 512, JSON.stringify(lastRecord(A)));
  });
});

// (the Fable high review, 3: the vector's own record entry is one the runtime sends and accepts -- replayed here, kept)
describe('sessions 39b: the wire vector recordDeclines is kept', () => {
  let reg;
  let saved;
  beforeEach(() => {
    saved = {maxOutputBytes: options.maxOutputBytes, requestTimeout: options.requestTimeout};
    Object.assign(options, {maxOutputBytes: 8 * MiB, requestTimeout: 30000});
    sessions.resetForTests(); settings.resetForTests(); confirm.resetForTests(); reg = new EventEmitter(); sessions.attach(reg);
  });
  afterEach(() => { Object.assign(options, saved); sessions.resetForTests(); settings.resetForTests(); confirm.resetForTests(); });
  it('the vector\'s entry replays into a new session, answered kept, its declines held', () => {
    const v = require('../../docs/superpowers/specs/shared-runtime-wire/vectors.json');
    const entry = JSON.parse(v.control.recordDeclines.json).entry;
    const s = new EventEmitter();
    s.id = 'e'.repeat(32);
    s.client = {status: 'ok', conditions: 'yes', repo: null};
    s.notify = () => {}; s.connected = true;
    const told = [];
    s.record = () => {}; s.replace = () => {}; s.tightenings = (ok, after) => told.push([ok, after]);
    reg.emit('session', s);
    s.emit('replay', [entry]);
    assert.deepStrictEqual(told, [[true, 'replay']]);
    assert.deepStrictEqual(confirm.exportedOf(s.id).locks, entry.declines.locks);
    assert.strictEqual(confirm.exportedOf(s.id).formsLeft, entry.declines.formsLeft);
  });
});
