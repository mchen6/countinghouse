'use strict';
// A session of any client but interactive Claude Code is latched (no form for it, ever), and that latch is the client's own:
// every session of the same shim is latched again when it opens. So the latch alone isn't put in the record the shim
// keeps: a shim holding a record refuses to move its session to a runtime of its own once the shared one has given up,
// and this session has nothing that would be lost by it. Anything else -- a cap, a decline, a form shown or left
// unanswered, a latch for another reason or for none given -- is recorded whole, the latch's locks included: a hook that
// was found can be removed, and the session that replays the record must still be locked (sessions 39).
const assert = require('assert');
const EventEmitter = require('events');
const options = require('../../lib/cli-options');
const notices = require('../../lib/notices');
const sessions = require('../../lib/sessions');
const sessionState = require('../../lib/session-state');
const settings = require('../../lib/session-settings');
const jobSessions = require('../../lib/job-sessions');
const settingsTool = require('../../lib/settings-tool');
const confirm = require('../../lib/settings-confirm');
const {REASONS} = require('../../lib/conditions-why');

const MiB = 1024 * 1024;
const LASTING = 'not an interactive session';
const NO = {status: 'ok', conditions: 'no', repo: null, why: {reason: LASTING}};
const YES = {status: 'ok', conditions: 'yes', repo: null};
const ALL = ['enabled', 'maxOutputBytes', 'module', 'requestTimeout'];
const LATCHED = {locks: ALL, formsLeft: 3, unanswered: []};

describe('sessions 40: a latch that lasts as long as its client is not recorded by itself', () => {
  const A = 'a'.repeat(32);
  const C = 'c'.repeat(32);
  let reg;
  let frames;
  let saved;
  let told;
  const openSession = (id, client = NO) => {
    const s = new EventEmitter();
    Object.assign(s, {id, client: Object.assign({}, client), connected: true, notify() {}, askConditions: async () => Object.assign({}, s.client)});
    frames[id] = [];
    s.record = (entry) => frames[id].push(['record', entry]);
    s.replace = (entries) => frames[id].push(['replace', entries]);
    s.tightenings = (ok, after) => frames[id].push(['tightenings', ok, after]);
    reg.emit('session', s);
    return s;
  };
  // what the shim holds: what it held before, and its frames played in order
  const held = (id, before = []) => frames[id].reduce((h, f) => (f[0] === 'replace' ? f[1] : f[0] === 'record' ? h.concat([f[1]]) : h), before);
  const no = (s, why) => { s.client = Object.assign({}, YES, {conditions: 'no'}, why === undefined ? {} : {why}); s.emit('client', s.client); };
  const form = (id, name = 'requestTimeout') => confirm.confirmations(id).stage({name, old: 30000, next: 60000, client: {name: 'x', version: '1'}, session: id});
  const reset = () => { sessions.resetForTests(); settings.resetForTests(); jobSessions.resetForTests(); notices.resetForTests(); settingsTool.resetForTests(); confirm.resetForTests(); sessionState.resetForTests(); };
  beforeEach(() => {
    saved = {maxOutputBytes: options.maxOutputBytes, requestTimeout: options.requestTimeout};
    Object.assign(options, {maxOutputBytes: 8 * MiB, requestTimeout: 30000});
    reset();
    told = [];
    sessionState.configure({tell: (m) => { told.push(JSON.parse(JSON.stringify(m))); return true; }});
    confirm.configure({tell: () => {}});
    reg = new EventEmitter();
    sessions.attach(reg);
    frames = {};
  });
  afterEach(() => { Object.assign(options, saved); reset(); });

  it('its shim holds nothing: not at the attach, and not once its empty replay is judged', () => {
    const s = openSession(A);
    assert.deepStrictEqual(confirm.exportedOf(A), LATCHED, 'latched all the same');
    assert.deepStrictEqual(frames[A], []);
    s.emit('replay', []);
    assert.deepStrictEqual(held(A), []);
    assert.deepStrictEqual(frames[A].filter((f) => f[0] === 'tightenings'), [['tightenings', true, 'replay']]);
    // (a connection lost, and the session attached again)
    s.emit('detach');
    s.emit('attach');
    s.emit('replay', []);
    assert.deepStrictEqual(held(A), []);
  });

  it('after a runtime restart, its locks back from the daemon\'s own row: its shim still holds nothing', async () => {
    sessions.importTable({sessions: [{session: A, state: {overrides: [], locks: ALL, formsLeft: 3}}], declines: [], reset: []});
    const s = openSession(A);
    s.emit('replay', []);
    await sessionState.whenApplied(A);
    assert.deepStrictEqual(confirm.exportedOf(A), LATCHED);
    assert.deepStrictEqual(held(A), []);
  });

  // (the row's locks stand before the client has said anything: why they fell isn't known yet)
  for (const judged of [false, true]) {
    it(`after a runtime restart, its row applied before its client's line comes: recorded, then emptied by the line${judged ? ', its replay judged before it' : ', its replay judged after it'}`, async () => {
      const before = [{declines: LATCHED}];
      sessions.importTable({sessions: [{session: A, state: {overrides: [], locks: ALL, formsLeft: 3}}], declines: [], reset: []});
      const s = openSession(A, {status: 'ok', repo: null});
      await sessionState.whenApplied(A);
      assert.deepStrictEqual(held(A), [{declines: LATCHED}]);
      if (judged) { s.emit('replay', before); assert.deepStrictEqual(held(A), before); }
      no(s, {reason: LASTING});
      if (!judged) s.emit('replay', before);
      assert.deepStrictEqual(frames[A][frames[A].length - 1], ['replace', []]);
      assert.deepStrictEqual(held(A), []);
    });
  }

  for (const why of [{reason: 'client hook present'}, undefined]) {
    it(`a later "no" for ${why ? 'another reason' : 'no reason given'} puts the record back, and it stays`, () => {
      const s = openSession(A);
      s.emit('replay', []);
      assert.deepStrictEqual(held(A), []);
      no(s, why);
      assert.deepStrictEqual(held(A), [{declines: LATCHED}]);
      no(s, {reason: LASTING});
      assert.deepStrictEqual(held(A), [{declines: LATCHED}]);
      // (the connection lost and back, then a second shim on the same session: neither client's line takes it out again)
      s.emit('detach');
      s.emit('attach');
      no(s, {reason: LASTING});
      s.emit('replay', [{declines: LATCHED}]);
      assert.deepStrictEqual(held(A, [{declines: LATCHED}]), [{declines: LATCHED}]);
      s.emit('detach');
      const second = openSession(A);
      second.emit('replay', [{declines: LATCHED}]);
      assert.deepStrictEqual(held(A, [{declines: LATCHED}]), [{declines: LATCHED}]);
    });
  }

  // what the rule rests on: a lock with every form left is never the user's
  for (const name of ['requestTimeout', 'maxOutputBytes', 'enabled.some-pack', 'module.m.s']) {
    it(`a form shown for ${name} is spent, whatever becomes of it: open, declined or left unanswered`, () => {
      const c = () => confirm.confirmations(A);
      for (const what of ['open', 'declined', 'unanswered']) {
        confirm.resetForTests();
        confirm.configure({tell: () => {}});
        const f = form(A, name);
        assert.ok(f != null, name);
        if (what === 'declined') { assert.ok(c().verify(f.requestState, {name, next: 60000, session: A}).ok); c().decline(name); }
        if (what === 'unanswered') c().end();
        const now = confirm.exportedOf(A);
        assert.deepStrictEqual([what, now.formsLeft, now.locks.length + now.unanswered.length], [what, 2, 1]);
      }
    });
  }

  it('its window missed: the new session its shim opens is latched before any form can open, with nothing replayed', () => {
    openSession(A);
    openSession(C);
    for (const name of ['requestTimeout', 'maxOutputBytes', 'enabled.some-pack', 'module.m.s']) assert.strictEqual(form(C, name), null, name);
    assert.deepStrictEqual(confirm.exportedOf(C), LATCHED);
  });

  it('the daemon is told its state as before, the locks in it', () => {
    openSession(A);
    assert.deepStrictEqual(told.filter((m) => m.type === 'session-state').map((m) => m.state), [{overrides: [], locks: ALL, formsLeft: 3}]);
  });

  it('a cap it tightens: the record goes whole, with the locks; the cap gone again, the shim is left holding nothing', () => {
    const s = openSession(A);
    s.emit('replay', []);
    settings.set(A, 'requestTimeout', 10000);
    assert.deepStrictEqual(held(A), [{requestTimeout: 10000, declines: LATCHED}]);
    settings.clear(A, 'requestTimeout');
    assert.deepStrictEqual(frames[A][frames[A].length - 1], ['replace', []]);
    assert.deepStrictEqual(held(A), []);
  });

  it('a cap held for its shim (a default under it now): the record goes whole', () => {
    const s = openSession(A);
    s.emit('replay', [{requestTimeout: 60000}]);
    assert.deepStrictEqual(held(A, [{requestTimeout: 60000}]), [{requestTimeout: 60000, declines: LATCHED}]);
  });

  for (const why of [...REASONS.filter((r) => r !== LASTING).map((reason) => ({reason})), null, undefined, {reason: 'one not known here'}]) {
    it(`latched for ${why == null ? `no reason (${why})` : `"${why.reason}"`}: recorded`, () => {
      const s = openSession(A, YES);
      no(s, why);
      assert.deepStrictEqual(held(A), [{declines: LATCHED}]);
    });
  }

  // (a session that answered "yes" first, so that a form could be shown in it at all)
  for (const [what, act, want] of [
    ['a kind its user declined', () => { const f = form(A); const p = confirm.confirmations(A).verify(f.requestState, {name: 'requestTimeout', next: 60000, session: A}); assert.ok(p.ok); confirm.confirmations(A).decline('requestTimeout'); }, {formsLeft: 2, unanswered: []}],
    ['a kind declined, as its lock says it, with no form counted', () => confirm.confirmations(A).decline('requestTimeout'), {formsLeft: 3, unanswered: []}],
    ['a form left unanswered', () => { form(A); form(A, 'maxOutputBytes'); }, {formsLeft: 1, unanswered: []}],
    ['a form shown, and answered yes', () => { const f = form(A); assert.ok(confirm.confirmations(A).verify(f.requestState, {name: 'requestTimeout', next: 60000, session: A}).ok); }, {formsLeft: 2, unanswered: []}],
    ['a form open as the latch falls', () => { form(A); }, {formsLeft: 2, unanswered: []}]
  ]) {
    it(`${what}, then latched: recorded whole, and still after a runtime restart`, async () => {
      const s = openSession(A, YES);
      act();
      no(s, {reason: LASTING});
      assert.deepStrictEqual(held(A).slice(-1), [{declines: Object.assign({}, LATCHED, want)}]);
      if (want.formsLeft === 3) return;   // (a lock with no form spent: no session of a runtime has one but a latched one)
      const {state} = told.filter((m) => m.type === 'session-state').pop();
      reset();
      reg = new EventEmitter();
      sessions.attach(reg);
      sessions.importTable({sessions: [{session: A, state}], declines: [], reset: []});
      openSession(A).emit('replay', []);
      await sessionState.whenApplied(A);
      assert.deepStrictEqual(held(A).slice(-1), [{declines: Object.assign({}, LATCHED, want)}]);
    });
  }
});
