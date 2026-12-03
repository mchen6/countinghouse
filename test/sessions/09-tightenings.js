'use strict';
// B2 Task 4 (docs/superpowers/plans/2026-11-15-shared-runtime-b2-session-settings.md),
// server-free: in a shared runtime a session tightens the two caps in
// conversation, for itself. The change is the session's override: nothing
// is written to settings.json, the options every session shares stay as
// they were, and the history line names the session. A loosening stays the
// terminal's until Task 5. `get` shows a session its own values and its own
// history. The session's tightenings are kept by its shim as one snapshot,
// sent again when it reattaches, and a replayed one is applied only if it
// tightens. (The gateway's guard and two real sessions over the listener:
// test/session-runtime/01.)
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const options = require('../../lib/cli-options');
const notices = require('../../lib/notices');
const sessions = require('../../lib/sessions');
const settings = require('../../lib/session-settings');
const jobSessions = require('../../lib/job-sessions');
const settingsTool = require('../../lib/settings-tool');
// the module manager the tool reads what is loaded from (#449's high
// review, round 6, 8): none loaded here
const NO_MODULES = {modules: {}};
const Session = require('../../lib/session');

const MiB = 1024 * 1024;

// a 'no' client's latch, as the record carries it: every kind locked, no form spent, none open
const LATCHED = {locks: ['enabled', 'maxOutputBytes', 'module', 'requestTimeout'], formsLeft: 3, unanswered: []};
const withoutLatch = (entry) => {
  if (entry == null || typeof entry !== 'object' || !Object.prototype.hasOwnProperty.call(entry, 'declines')) return entry;
  if (JSON.stringify(entry.declines) !== JSON.stringify(LATCHED)) return entry;
  const rest = Object.assign({}, entry);
  delete rest.declines;
  return rest;
};

describe('sessions 09: tightenings in conversation (shared runtime B2, Task 4)', () => {
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  const C = 'c'.repeat(32);
  let reg;
  let sources;
  let frames;   // id -> what its shim was sent: ['record', entry] (adds) or ['replace', entries] (all, at once)
  let opening;  // id -> what its shim was sent at open, before its case ran
  let home;
  let file;
  let tool;
  let saved;
  // (A and B, every case's own sessions, replay at open as a protocol-2 shim holding nothing does; C is the cases' replaying
  // session, which sends its own replay)
  const openSession = (id, {replayAtOpen = id !== C} = {}) => {
    const s = new EventEmitter();
    s.id = id;
    s.client = {status: 'ok', conditions: 'no', repo: null};
    s.notify = () => {};
    // C1's session: connected is true from a connection's WELCOME, before it
    // has settled; a record or a forget sent with none attached is dropped
    s.connected = true;
    frames[id] = [];
    // (every session here opens latched, its client's conditions 'no': its record carries that latch's locks beside
    // its caps (a latch survives a missed window). The caps are what these cases pin, so the latch's own set is left
    // out of each entry here, as itself and nothing else; any other decline state shows in full, and the latch's
    // riding the record is pinned on its own below)
    s.record = (entry) => { if (s.connected) frames[id].push(['record', withoutLatch(entry)]); };
    s.replace = (entries) => { if (s.connected) frames[id].push(['replace', entries.map(withoutLatch)]); };
    s.tightenings = (kept, after) => { if (s.connected) frames[id].push(['tightenings', kept, after]); };
    sources[id] = s;
    reg.emit('session', s);
    // (its client's 'no' latches it at open, and the latch is recorded at once: kept in opening[id], which the
    // shim's model reads first, so each case's own frames are what it caused; a refused session's id opened again
    // is sent its verdict and no snapshot: its case reads that itself)
    if (!(frames[id].length > 0 && frames[id][0][0] === 'tightenings')) {
      assert.deepStrictEqual(frames[id], [['record', {}]], 'a latched session records its latch at open, only adding');
      // (a protocol-2 shim replays after its settle, an empty list when it holds nothing: the runtime then stops only
      // adding, and replaces what the shim holds with its snapshot, whole)
      if (replayAtOpen) {
        s.emit('replay', []);
        assert.deepStrictEqual(frames[id].slice(1), [['tightenings', true, 'replay'], ['replace', [{}]]], 'an empty replay: kept, then the snapshot replaces');
      }
      opening[id] = frames[id];
      frames[id] = [];
    }
    return s;
  };
  const ctx = (id) => ({shared: true, session: id, clientInfo: null, capabilities: null});
  const history = () => (fs.existsSync(path.join(home, 'history.jsonl'))
    ? fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const refused = async (p, code) => {
    let err = null;
    try { await p; } catch (e) { err = e; }
    assert.ok(err != null, `refused ${code}`);
    assert.strictEqual(err.code, code, err.message);
    return err;
  };
  const reset = () => { sessions.resetForTests(); settings.resetForTests(); jobSessions.resetForTests(); notices.resetForTests(); settingsTool.resetForTests(); require('../../lib/settings-confirm').resetForTests(); };
  beforeEach(() => {
    saved = {maxOutputBytes: options.maxOutputBytes, requestTimeout: options.requestTimeout};
    // the defaults every session shares, whatever the options' own are
    Object.assign(options, {maxOutputBytes: 8 * MiB, requestTimeout: 30000});
    reset();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-s09-'));
    file = path.join(home, 'settings.json');
    // (a list with no tested client, as production's is now)
    tool = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, allowlist: require('../../lib/elicitation-clients').listFrom({clients: [{name: 'claude-code', conditions: 'claude-code', tested: []}]})});
    reg = new EventEmitter();
    sessions.attach(reg);
    sources = {};
    frames = {};
    opening = {};
    openSession(A);
    openSession(B);
  });
  afterEach(() => { Object.assign(options, saved); reset(); fs.rmSync(home, {recursive: true, force: true}); });

  it('A tightens maxOutputBytes: A\'s value only; settings.json, the options and the live options are as they were', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {upgradeCheck: 'weekly'}}));
    const before = {bytes: fs.readFileSync(file), mtimeMs: fs.statSync(file).mtimeMs, live: settingsTool.liveOptions()};
    assert.deepStrictEqual(await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A)),
      {name: 'maxOutputBytes', old: 8 * MiB, new: 2 * MiB, applies: 'this session'});
    assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 2 * MiB);
    assert.strictEqual(settings.effective(B, 'maxOutputBytes'), 8 * MiB);
    assert.strictEqual(settings.limitsOf(B), null, 'B has no override');
    assert.deepStrictEqual(fs.readFileSync(file), before.bytes, 'settings.json byte-identical');
    assert.strictEqual(fs.statSync(file).mtimeMs, before.mtimeMs, 'and not rewritten');
    assert.strictEqual(options.maxOutputBytes, 8 * MiB, 'the shared option');
    assert.deepStrictEqual(settingsTool.liveOptions(), before.live);
    const h = history();
    assert.strictEqual(h.length, 1);
    assert.deepStrictEqual((({at, ...rest}) => rest)(h[0]), {by: 'settings tool', setting: 'maxOutputBytes', old: 8 * MiB, new: 2 * MiB, change: 'this session', session: A});
    assert.ok(!Number.isNaN(Date.parse(h[0].at)));
  });

  it('the same value again changes nothing and records nothing', async () => {
    await tool.set('requestTimeout', '20s', 'settings tool', ctx(A));
    const lines = history().length;
    const sent = frames[A].length;
    assert.deepStrictEqual(await tool.set('requestTimeout', '20s', 'settings tool', ctx(A)), {name: 'requestTimeout', old: 20000, new: 20000, applies: 'this session'});
    assert.strictEqual(history().length, lines);
    assert.strictEqual(frames[A].length, sent, 'nor sent to the shim again');
  });

  it('a tightened timeout re-arms the session\'s calls under way; a tightened output cap needs none (it is read at the reply)', async () => {
    const was = Session.rearmSession;
    const rearmed = [];
    Session.rearmSession = (id) => rearmed.push(id);
    try {
      await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
      assert.deepStrictEqual(rearmed, []);
      await tool.set('requestTimeout', '20s', 'settings tool', ctx(A));
      assert.deepStrictEqual(rearmed, [A]);
    } finally {
      Session.rearmSession = was;
    }
  });

  // these sessions' clients say "conditions: no" (openSession), so Task 5's
  // latch has locked them: a loosening is never asked of their users (the
  // form and its answer are sessions 10's)
  it('in a session whose client could answer for the user: its own lowering undone; a loosening above the value for all sessions is not asked, and changes nothing', async () => {
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    // back toward the default: its own lowering undone, though its client
    // latched it (the undo shows no form: sessions 10)
    assert.strictEqual((await tool.set('maxOutputBytes', '4MiB', 'settings tool', ctx(A))).new, 4 * MiB);
    // above it: a loosening, not asked
    await refused(tool.set('maxOutputBytes', '16MiB', 'settings tool', ctx(A)), 'SETTING_NEEDS_CONFIRMATION');
    assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 4 * MiB);
    // B has no override: above the default is one
    await refused(tool.set('requestTimeout', '60s', 'settings tool', ctx(B)), 'SETTING_NEEDS_CONFIRMATION');
    assert.strictEqual(settings.limitsOf(B), null);
    assert.ok(!fs.existsSync(file), 'settings.json never written');
    assert.strictEqual(options.maxOutputBytes, 8 * MiB);
    assert.strictEqual(options.requestTimeout, 30000);
  });

  it('a session that has ended changes nothing and records nothing; a change the store refuses is said in the history as not made', async () => {
    // ended (or never opened): answered as its calls are, nothing recorded
    await refused(tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(C)), 'MODULE_NOT_LISTED');
    sources[B].emit('end');
    await refused(tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(B)), 'MODULE_NOT_LISTED');
    assert.deepStrictEqual(history(), []);
    // the store refusing a session's change (a stand-in: no input the tool
    // passes reaches its refusal now): the line already written is followed
    // by one saying the change was not made
    const realSet = settings.set;
    settings.set = () => { throw Object.assign(new Error('the store refused it'), {code: 'SETTING_OUT_OF_BOUNDS'}); };
    try {
      await refused(tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A)), 'SETTING_OUT_OF_BOUNDS');
    } finally { settings.set = realSet; }
    assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 8 * MiB);
    // (both of the session's own lines carry no scope: ch-local's outside-edit check reads a not made with a session and
    // without the every-session scope as that session's own change failing, which undoes nothing stored; validation 30
    // pins the every-session one, sessions 10 the way back's)
    assert.deepStrictEqual(history().map((h) => [h.setting, h.change, h.session, h.scope]), [['maxOutputBytes', 'this session', A, undefined], ['maxOutputBytes', 'not made', A, undefined]]);
    assert.deepStrictEqual((await tool.get(ctx(A))).history.map((h) => h.change), ['this session', 'not made']);
  });

  // (a tightening of a runtime-wide setting is never refused: a session makes it for every session's next start, as a
  // terminal change is, its lines naming the session)
  it('a session tightens the sandbox or automatic upgrades for every session: written for the next start, its line naming the session', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {moduleSandbox: 'audit', autoUpgrade: true}}));
    const a = await tool.set('moduleSandbox', 'enforce', 'settings tool', ctx(A));
    assert.deepStrictEqual([a.name, a.new, a.applies, a.scope], ['moduleSandbox', 'enforce', 'next start', 'every session of this user']);
    const b = await tool.set('autoUpgrade', 'off', 'settings tool', ctx(A));
    assert.deepStrictEqual([b.name, b.new, b.applies, b.scope], ['autoUpgrade', 'off', 'next start', 'every session of this user']);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')).values;
    assert.deepStrictEqual([stored.moduleSandbox, stored.autoUpgrade], ['enforce', false]);
    const lines = history().filter((h) => h.setting === 'moduleSandbox' || h.setting === 'autoUpgrade');
    assert.deepStrictEqual(lines.map((h) => [h.setting, h.session, h.scope]), [['moduleSandbox', A, 'every session'], ['autoUpgrade', A, 'every session']]);
    assert.strictEqual(settings.limitsOf(A), null, 'no session override');
  });

  it('a runtime-wide tightening from a session that ended, or names none, is answered as its calls are: nothing written; its retry is a set', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {moduleSandbox: 'audit', autoUpgrade: true}}));
    const before = fs.readFileSync(file);
    const lines = history().length;
    await refused(tool.set('moduleSandbox', 'enforce', 'settings tool', ctx('e'.repeat(32))), 'MODULE_NOT_LISTED');
    await refused(tool.set('autoUpgrade', 'off', 'settings tool', {shared: true}), 'MODULE_NOT_LISTED');
    assert.deepStrictEqual(fs.readFileSync(file), before, 'nothing written');
    assert.strictEqual(history().length, lines, 'nothing recorded');
    // (a retry, its form unknown: no form is ever needed for it, so it is made as the set is)
    const retried = await tool.confirm('moduleSandbox', 'enforce', {requestState: 'x', inputResponses: {}}, ctx(A));
    assert.deepStrictEqual([retried.new, retried.scope], ['enforce', 'every session of this user']);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values.moduleSandbox, 'enforce');
  });

  it('every other setting stays the terminal\'s for a session, but a tightening: nothing is written (finding 2)', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {'pack.ci': true}}));
    const before = fs.readFileSync(file);
    // (a stored pack.* is no setting since M5b; a module's on/off is every session's: sessions 37)
    for (const [name, value] of [['moduleSandbox', 'audit'], ['autoUpgrade', 'on'], ['upgradeCheck', 'weekly']]) {
      const e = await refused(tool.set(name, value, 'settings tool', ctx(A)), 'SETTING_TERMINAL_ONLY_SHARED');
      assert.strictEqual(e.message, `This shared runtime takes this change to ${name} from a terminal only; nothing was changed. To change ${name} for all sessions, run \`ch-local settings set ${name} ${value}\` in a terminal yourself.`);
    }
    await refused(tool.set('nonsense', '1', 'settings tool', ctx(A)), 'SETTING_UNKNOWN');
    await refused(tool.set('maxOutputBytes', '1KiB', 'settings tool', ctx(A)), 'SETTING_OUT_OF_BOUNDS');
    assert.deepStrictEqual(fs.readFileSync(file), before, 'settings.json byte-identical');
    assert.strictEqual(settings.limitsOf(A), null);
  });

  it('get shows a session its own values, and only the history that has no session or is its own (finding 8, F8)', async () => {
    // a terminal change: no session
    fs.appendFileSync(path.join(home, 'history.jsonl'), `${JSON.stringify({at: new Date().toISOString(), by: 'cli', setting: 'upgradeCheck', old: 'daily', new: 'weekly'})}\n`);
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    await refused(tool.set('maxOutputBytes', '64MiB', 'settings tool', ctx(A)), 'SETTING_NEEDS_CONFIRMATION');
    await refused(tool.set('maxOutputBytes', '65MiB', 'settings tool', ctx(A)), 'SETTING_NEEDS_CONFIRMATION');
    await tool.set('requestTimeout', '20s', 'settings tool', ctx(B));
    const value = (got, name) => got.settings.find((s) => s.name === name).value;
    const seen = (got) => got.history.map((h) => [h.setting, h.change || null, h.new !== undefined ? h.new : (h.asked !== undefined ? h.asked : null)]);

    const a = await tool.get(ctx(A));
    assert.strictEqual(value(a, 'maxOutputBytes'), 2 * MiB, 'A\'s own');
    assert.strictEqual(value(a, 'requestTimeout'), 30000, 'B\'s tightening is not A\'s');
    // A's second request was counted, and the count written (as A's) ahead of the next change recorded: B's
    assert.deepStrictEqual(seen(a), [['upgradeCheck', null, 'weekly'], ['maxOutputBytes', 'this session', 2 * MiB], ['maxOutputBytes', 'not confirmed (locked in this session)', 64 * MiB],
      ['maxOutputBytes', 'not confirmed (locked in this session), asked again', null]]);
    assert.ok(history().some((h) => h.session === A && h.count === 1 && h.change === 'not confirmed (locked in this session), asked again'), JSON.stringify(history()));
    const b = await tool.get(ctx(B));
    assert.strictEqual(value(b, 'maxOutputBytes'), 8 * MiB);
    assert.strictEqual(value(b, 'requestTimeout'), 20000);
    assert.deepStrictEqual(seen(b), [['upgradeCheck', null, 'weekly'], ['requestTimeout', 'this session', 20000]]);
    // no session's id is shown, its own included
    for (const got of [a, b]) assert.ok(got.history.every((h) => h.session === undefined), JSON.stringify(got.history));
    // with no session (--stdio, or the terminal's reader): no session's lines
    assert.deepStrictEqual(seen(await tool.get()), [['upgradeCheck', null, 'weekly']]);
  });

  it('a new session\'s first snapshot, before its replay is judged, only adds: what the shim held from before stays', () => {
    openSession(C);
    assert.deepStrictEqual(opening[C], [['record', {}]], 'its latch recorded, with no forget ahead of it');
  });

  it('a latched session\'s record carries its latch, whole, beside its caps (kept across a missed window)', async () => {
    const raw = [];
    const s = openSession(C);
    s.record = (entry) => { if (s.connected) raw.push(entry); };
    s.replace = (entries) => { if (s.connected) raw.push(...entries); };
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(C));
    assert.deepStrictEqual(raw[raw.length - 1], {maxOutputBytes: 2 * MiB, declines: LATCHED});
  });

  it('a session\'s record with its shim is one snapshot of all its tightenings, replaced at each change', async () => {
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A], [['replace', [{maxOutputBytes: 2 * MiB}]]]);
    await tool.set('requestTimeout', '20s', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A].slice(1), [['replace', [{maxOutputBytes: 2 * MiB, requestTimeout: 20000}]]]);
    assert.deepStrictEqual(frames[B], [], 'B\'s shim hears nothing of A');
    // a terminal tightening under A's values ends neither: a session's own
    // tightening is kept (held to the default while that is lower: #296's
    // review), so its shim's record stands
    frames[A].length = 0;
    settings.dropLooser('maxOutputBytes', 1 * MiB);
    settings.dropLooser('requestTimeout', 10000);
    assert.deepStrictEqual(frames[A], []);
    // a value of its own taken back (as a change it confirmed for all sessions does): the snapshot follows
    settings.clear(A, 'maxOutputBytes');
    assert.deepStrictEqual(frames[A], [['replace', [{requestTimeout: 20000}]]]);
    frames[A].length = 0;
    settings.clear(A, 'requestTimeout');
    // (no cap left: the shim keeps only the session's latch -- the entry's latch left out here, as above)
    assert.deepStrictEqual(frames[A], [['replace', [{}]]], 'no cap left: the shim keeps the latch alone');
  });

  it('a tightening made while the session is detached reaches the shim when it attaches again (F10)', async () => {
    sources[A].connected = false;
    sources[A].emit('detach');
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A], [], 'nothing is sent while detached');
    // a resumed connection is welcomed (connected) before it has settled,
    // and C1 drops what is sent in between: nothing is taken as sent until
    // the session's 'attach'
    sources[A].connected = true;
    await tool.set('requestTimeout', '20s', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A], [], 'nor between the welcome and the settle');
    sources[A].emit('attach');
    // (only added: until the shim's replay on this connection is judged, the runtime never sends a forget -- the re-check
    // on #630, F2; the real shim replays at its settle, before it reads this)
    assert.deepStrictEqual(frames[A], [['record', {maxOutputBytes: 2 * MiB, requestTimeout: 20000}]]);
    // a session with no cap adds its latch on attach; what the shim holds is
    // not known after a detach (a snapshot cut short, below), and only its judged replay replaces it
    sources[B].emit('detach');
    sources[B].emit('attach');
    assert.deepStrictEqual(frames[B], [['record', {}]]);
    // an override ended while detached: the attach adds the latch alone; what the shim held is replaced only by its
    // judged replay's snapshot
    sources[A].emit('detach');
    settings.clear(A, 'maxOutputBytes');
    settings.clear(A, 'requestTimeout');
    frames[A].length = 0;
    sources[A].emit('attach');
    assert.deepStrictEqual(frames[A], [['record', {}]]);
  });

  // (the listener shuts a connection whose write buffer passes its bound
  // (listener.js writeBound), and the session drops what is sent after
  // that. A snapshot is ONE frame now (replace): cut, it is dropped whole, so
  // the shim holds its old set, never less -- with a forget then a record, a
  // cut between them left it holding nothing. What it holds is then not
  // known, so the next attach sends the snapshot again)
  it('a snapshot cut as it is sent is dropped whole: the shim keeps its old set, never less; the next attach sends it again', async () => {
    const s = sources[A];
    const replace = s.replace;
    // (the bound passed as the snapshot goes: the connection shut, its one frame dropped)
    s.replace = (entries) => { s.connected = false; replace(entries); };
    frames[A].length = 0;
    await tool.set('requestTimeout', '20s', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A], [], 'nothing reached the shim: it holds what it held');
    s.replace = replace;
    s.emit('detach');
    s.connected = true;
    frames[A].length = 0;
    s.emit('attach');
    assert.deepStrictEqual(frames[A], [['record', {requestTimeout: 20000}]]);
  });

  // (the Reviewer's Fable high on #592, 3) at an attach, what the shim should
  // hold may not be judgeable (a default that can't be read): the latch on a
  // client's "no" still runs, and an override that can't be judged is
  // recorded, as the tighter reading
  it('an attach whose snapshot can\'t judge a loosening still latches a "no", and records the override', async () => {
    const confirm = require('../../lib/settings-confirm');
    const latchWas = confirm.latch;
    const defaultWas = settings.defaultNow;
    const latched = [];
    try {
      // (a loosening needs a usable ceiling: none set, as in sessions 11; reset by beforeEach)
      settings.configure({ceiling: () => ({state: 'none'})});
      settings.set(A, 'maxOutputBytes', 16 * MiB, {loosening: true, over: 8 * MiB});
      confirm.latch = (id, why) => latched.push(id);
      settings.defaultNow = () => { throw new Error('the default can\'t be read'); };
      const s = sources[A];
      s.emit('detach');
      s.client = {status: 'ok', conditions: 'no', repo: null};
      frames[A].length = 0;
      s.emit('attach');
      assert.deepStrictEqual(latched, [A], 'latched');
      assert.deepStrictEqual(frames[A], [['record', {maxOutputBytes: 16 * MiB}]], 'recorded when in doubt');
    } finally {
      confirm.latch = latchWas;
      settings.defaultNow = defaultWas;
    }
  });

  // (the final pass's gateway part, A5: a tightening is never refused, the
  // budget included; past it the session's tightenings are one line and a
  // count, so the shared tail stays bounded)
  it('a session writes at most 32 changes to the history every session reads; past that a tightening still applies, as one line and a count', async () => {
    // one history, read by its 64 KiB tail: a session stepping a cap down
    // call after call must not push the others' lines out of it
    for (let i = 0; i < 32; i++) await tool.set('maxOutputBytes', String(8 * MiB - 1 - i), 'settings tool', ctx(A));
    const at = settings.effective(A, 'maxOutputBytes');
    for (let i = 1; i <= 5; i++) assert.strictEqual((await tool.set('maxOutputBytes', String(at - i), 'settings tool', ctx(A))).new, at - i);
    assert.strictEqual((await tool.set('requestTimeout', '20s', 'settings tool', ctx(A))).new, 20000);
    assert.strictEqual(settings.effective(A, 'maxOutputBytes'), at - 5, 'tightened');
    assert.strictEqual(settings.effective(A, 'requestTimeout'), 20000, 'tightened');
    assert.strictEqual(history().filter((h) => h.session === A && h.change === 'this session').length, 32);
    // one line for each kind past the budget; the rest counted at the end
    const past = history().filter((h) => h.session === A && /past this session's 32/.test(String(h.change)));
    assert.strictEqual(past.length, 2, JSON.stringify(past));
    // a loosening past it (above the value for all sessions: up to it, a
    // session's own lowering is undone in conversation) stays the terminal's
    await refused(tool.set('maxOutputBytes', String(8 * MiB + 1), 'settings tool', ctx(A)), 'SETTING_TERMINAL_ONLY_SHARED');
    assert.strictEqual(settings.effective(A, 'maxOutputBytes'), at - 5, 'unchanged');
    // another session has its own
    assert.deepStrictEqual(await tool.set('requestTimeout', '20s', 'settings tool', ctx(B)), {name: 'requestTimeout', old: 30000, new: 20000, applies: 'this session'});
  });

  it('a session\'s end writes the counts of its repeated requests and keeps nothing of it', async () => {
    await refused(tool.set('maxOutputBytes', '64MiB', 'settings tool', ctx(A)), 'SETTING_NEEDS_CONFIRMATION');
    await refused(tool.set('maxOutputBytes', '65MiB', 'settings tool', ctx(A)), 'SETTING_NEEDS_CONFIRMATION');
    assert.strictEqual(history().length, 1, 'the second only counted');
    sources[A].emit('end');
    assert.deepStrictEqual(history().map((h) => [h.session, h.change, h.count]),
      [[A, 'not confirmed (locked in this session)', undefined], [A, 'not confirmed (locked in this session), asked again', 1]]);
    // nothing of A is left to write
    tool.writeCounts();
    assert.strictEqual(history().length, 2);
  });

  it('the ceiling is read afresh before a session\'s set is judged, as a terminal-less set reads it', async () => {
    let reads = 0;
    const t2 = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: (o) => { if (o == null || o.cacheOnly !== true) reads += 1; return {state: 'none'}; }});
    await t2.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    assert.ok(reads >= 1, 'a real read, not the cache only');
  });

  it('attaching again (or another registry) hears each change once', async () => {
    sessions.attach(reg);
    const other = new EventEmitter();
    sessions.attach(other);
    await tool.set('maxOutputBytes', '2MiB', 'settings tool', ctx(A));
    assert.deepStrictEqual(frames[A], [['replace', [{maxOutputBytes: 2 * MiB}]]]);
  });

  // (a confirmed loosening a later change of the default leaves under the
  // default is a tightening of it: kept for the shim, so a daemon death does
  // not give the session the default back)
  describe('a loosening left under the default by a change of the default', () => {
    beforeEach(() => { settings.configure({ceiling: () => ({state: 'none'}), defaultOf: (n) => options[n]}); });

    it('is in the snapshot once the default moves: sessions.defaultsChanged sends it', () => {
      settings.set(A, 'maxOutputBytes', 12 * MiB, {loosening: true, over: 8 * MiB});
      const held = () => { let h = []; for (const f of frames[A]) { if (f[0] === 'replace') h = f[1].slice(); else if (f[0] === 'record') h.push(f[1]); } return h; };
      assert.deepStrictEqual(held(), [], 'a loosening is not the shim\'s to replay');
      options.maxOutputBytes = 16 * MiB;
      assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 12 * MiB, 'under the raised default');
      sessions.defaultsChanged();
      assert.deepStrictEqual(held(), [{maxOutputBytes: 12 * MiB}]);
      // (and a new session given it back keeps it)
      const n = openSession(C);
      n.emit('replay', held());
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 12 * MiB);
    });

    it('a default raised or lowered by the control set sends the snapshot of every session', () => {
      settingsTool.resetForTests();
      options.maxOutputBytes = 16 * MiB;
      settingsTool.captureAtStart();
      options.maxOutputBytes = 8 * MiB;
      settings.set(A, 'maxOutputBytes', 12 * MiB, {loosening: true, over: 8 * MiB});
      frames[A].length = 0;
      assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 16 * MiB}), {ok: true});
      assert.deepStrictEqual(frames[A], [['replace', [{maxOutputBytes: 12 * MiB}]]], 'raised: the loosening is now under it');
      frames[A].length = 0;
      assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 14 * MiB}), {ok: true});
      assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 12 * MiB, 'lowered, still above it: kept');
      assert.deepStrictEqual(frames[A], [], 'nothing changed for the shim');
      settingsTool.resetForTests();
    });

    it('requestTimeout too: a control set (in seconds) raising the default past a loosening sends it', () => {
      settingsTool.resetForTests();
      options.requestTimeout = 60000;
      settingsTool.captureAtStart();
      options.requestTimeout = 30000;
      settings.set(A, 'requestTimeout', 45000, {loosening: true, over: 30000});
      frames[A].length = 0;
      assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 60}), {ok: true});
      assert.deepStrictEqual(frames[A], [['replace', [{requestTimeout: 45000}]]]);
      settingsTool.resetForTests();
    });

    it('a loosening the ceiling held under the default when it was confirmed is not the shim\'s: a fresh session is held there too', () => {
      settings.configure({ceiling: () => ({state: 'trusted', ceiling: {maxOutputBytes: 6 * MiB}}), defaultOf: (n) => options[n]});
      settings.set(A, 'maxOutputBytes', 12 * MiB, {loosening: true, over: 8 * MiB});
      assert.strictEqual(settings.effective(A, 'maxOutputBytes'), 6 * MiB);
      sessions.defaultsChanged();
      assert.ok(!frames[A].some((f) => f[0] === 'record' && f[1].maxOutputBytes != null), JSON.stringify(frames[A]));
    });

    it('one session whose snapshot throws leaves the others theirs', () => {
      settings.set(A, 'maxOutputBytes', 12 * MiB, {loosening: true, over: 8 * MiB});
      settings.set(B, 'maxOutputBytes', 12 * MiB, {loosening: true, over: 8 * MiB});
      sources[A].record = () => { throw new Error('a shim that went away'); };
      options.maxOutputBytes = 16 * MiB;
      frames[B].length = 0;
      sessions.defaultsChanged();
      assert.deepStrictEqual(frames[B], [['replace', [{maxOutputBytes: 12 * MiB}]]]);
    });
  });

  describe('a replay (a new session, from a restarted daemon\'s shim)', () => {
    // (the shim holds its client's lines until the answer: kept, or not,
    // which it refuses as it refuses a record it lost; sent before the
    // snapshot that replaces what the shim holds)
    describe('its answer', () => {
      const answers = (id) => frames[id].filter((f) => f[0] === 'tightenings');
      it('kept: every entry applied, or already at least as tight; sent before the new snapshot', () => {
        const s = openSession(C);
        s.emit('replay', [{maxOutputBytes: 2 * MiB}, {requestTimeout: 60000}]);
        assert.deepStrictEqual(answers(C), [['tightenings', true, 'replay']]);
        const i = frames[C].findIndex((f) => f[0] === 'tightenings');
        // (60 s, over the 30 s this runtime runs at: held dormant, #596's high review)
        assert.deepStrictEqual(frames[C].slice(i + 1, i + 3), [['replace', [{maxOutputBytes: 2 * MiB, requestTimeout: 60000}]]], 'the snapshot after the answer');
      });
      it('kept: an empty replay (the shim waits for every answer)', () => {
        const s = openSession(C);
        s.emit('replay', []);
        assert.deepStrictEqual(answers(C), [['tightenings', true, 'replay']]);
      });
      it('kept: a value above the cap\'s max now (an upgrade lowered it): the session is already tighter', () => {
        const entry = settingsTool.ALLOWLIST.maxOutputBytes;
        const was = entry.max;
        entry.max = 4 * MiB;
        try {
          const s = openSession(C);
          s.emit('replay', [{maxOutputBytes: 6 * MiB}]);
          assert.deepStrictEqual(answers(C), [['tightenings', true, 'replay']]);
        } finally {
          entry.max = was;
        }
      });
      for (const [what, entry] of [['a value as a string', {maxOutputBytes: String(2 * MiB)}], ['a value out of bounds', {requestTimeout: 1}],
        ['a value not whole', {maxOutputBytes: 2 * MiB + 0.5}], ['a name not a cap', {locale: 'zh'}], ['an entry not an object', 7], ['an array', [{maxOutputBytes: 2 * MiB}]], ['null', null]]) {
        it(`not kept: ${what}, beside an entry that applies`, () => {
          const s = openSession(C);
          s.emit('replay', [{maxOutputBytes: 2 * MiB}, entry]);
          assert.deepStrictEqual(answers(C), [['tightenings', false, 'replay']]);
          assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 2 * MiB, 'what could apply still applies');
        });
      }
    });

    it('applies a tightening, and records it as the session\'s snapshot', () => {
      const s = openSession(C);
      const was = Session.rearmSession;
      const rearmed = [];
      Session.rearmSession = (id) => rearmed.push(id);
      try {
        s.emit('replay', [{maxOutputBytes: 2 * MiB}, {requestTimeout: 20000}, {requestTimeout: 15000}]);
      } finally {
        Session.rearmSession = was;
      }
      assert.deepStrictEqual(settings.limitsOf(C), {maxOutputBytes: 2 * MiB, requestTimeout: 15000});
      // the answer, then one snapshot for the whole replay, not one per entry
      assert.deepStrictEqual(frames[C], [['tightenings', true, 'replay'], ['replace', [{maxOutputBytes: 2 * MiB, requestTimeout: 15000}]]]);
      // a replay may come mid-life (a resumed connection's): its calls under way are re-armed, once
      assert.deepStrictEqual(rearmed, [C]);
      assert.strictEqual(settings.limitsOf(A), null);
    });

    it('is recorded in the history, one line a setting, marked as a replay and as its session\'s; the client is sent no notice', async () => {
      const was = {settingsFile: options.settingsFile, add: notices.add};
      const noticed = [];
      options.settingsFile = file;
      notices.add = (...args) => { noticed.push(args); };
      try {
        const s = openSession(C);
        s.emit('replay', [{maxOutputBytes: 2 * MiB}, {requestTimeout: 20000}, {requestTimeout: 15000}]);
        assert.deepStrictEqual(history().map(({at, ...rest}) => rest), [
          {by: 'replay', setting: 'maxOutputBytes', old: 8 * MiB, new: 2 * MiB, change: 'this session (replayed after a restart)', session: C},
          {by: 'replay', setting: 'requestTimeout', old: 30000, new: 15000, change: 'this session (replayed after a restart)', session: C}]);
        assert.ok(history().every((h) => !Number.isNaN(Date.parse(h.at))));
        // the session sees why its values hold; no other session does
        assert.deepStrictEqual((await tool.get(ctx(C))).history.map((h) => [h.by, h.setting, h.new]), [['replay', 'maxOutputBytes', 2 * MiB], ['replay', 'requestTimeout', 15000]]);
        assert.deepStrictEqual((await tool.get(ctx(A))).history, []);
        assert.deepStrictEqual(noticed, [], 'it asked for them itself');
        // its lines count toward what a session may write (the 32): 2 here, 30
        // more, then a tightening still applies, as one past-budget line (A5)
        for (let i = 0; i < 30; i++) await tool.set('maxOutputBytes', String(2 * MiB - 1 - i), 'settings tool', ctx(C));
        const before = history().length;
        assert.strictEqual((await tool.set('maxOutputBytes', String(MiB), 'settings tool', ctx(C))).new, MiB);
        assert.deepStrictEqual(history().slice(before).map((h) => [h.session, h.setting, /past this session's 32/.test(String(h.change))]), [[C, 'maxOutputBytes', true]]);
        // a replay that applies nothing records nothing
        const lines = history().length;
        openSession('d'.repeat(32)).emit('replay', [{maxOutputBytes: 64 * MiB}, {locale: 'zh'}]);
        assert.strictEqual(history().length, lines);
      } finally {
        options.settingsFile = was.settingsFile;
        notices.add = was.add;
      }
    });

    it('ignores what does not tighten, and what set would refuse (review focus 4)', () => {
      const s = openSession(C);
      s.emit('replay', [
        {maxOutputBytes: String(2 * MiB)},        // a string
        {maxOutputBytes: 16 * MiB},               // looser than the default
        {requestTimeout: 1},                      // out of bounds
        {maxOutputBytes: 2 * MiB + 0.5},          // not a whole number
        {nonsense: 1}, {locale: 'zh'}, {'pack.ci': false}, {moduleSandbox: 'audit'},
        null, 'maxOutputBytes', 7, [{maxOutputBytes: 2 * MiB}]
      ]);
      assert.strictEqual(settings.limitsOf(C), null, 'nothing applied');
      // not kept (a value under the bounds is among them), then: the shim
      // keeps only what is a cap's whole number: the value under the bounds,
      // held lost (judged again at every later replay), and the looser one,
      // held dormant (#596's high review); the rest it is told to forget
      // (refused: no snapshot, its shim keeps what it replayed, the re-check on #596)
      assert.deepStrictEqual(frames[C], [['tightenings', false, 'replay']]);
    });

    // the Reviewer's L1 on #634: a session refused is answered not kept, whatever it replays -- an empty replay too, on
    // the one rule the non-empty path keeps; and no snapshot replaces what its shim holds
    it('a refused session\'s empty replay is answered not kept, and sends no snapshot', () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 1}]);
      assert.deepStrictEqual(frames[C], [['tightenings', false, 'replay']], 'refused by its replay');
      frames[C] = [];
      s.emit('replay', []);
      assert.deepStrictEqual(frames[C], [['tightenings', false, 'replay']]);
    });

    it('takes an entry\'s good names and leaves its bad ones; a later entry only tightens further', () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 20000, locale: 'zh', maxOutputBytes: 64 * MiB}, {requestTimeout: 25000}, {requestTimeout: 10000}]);
      assert.deepStrictEqual(settings.limitsOf(C), {maxOutputBytes: 8 * MiB, requestTimeout: 10000});
    });

    it('is held to the ceiling as well as the default', () => {
      settings.configure({ceiling: () => ({state: 'trusted', ceiling: {maxOutputBytes: 4 * MiB}})});
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 6 * MiB}]);
      assert.strictEqual(settings.limitsOf(C), null, 'under the default, above the ceiling: no tightening');
      s.emit('replay', [{maxOutputBytes: 3 * MiB}]);
      assert.deepStrictEqual(settings.limitsOf(C), {maxOutputBytes: 3 * MiB, requestTimeout: 30000});
    });

    it('is no more than 64 entries\' work, and a hostile one throws nothing', () => {
      const s = openSession(C);
      const hostile = Object.create(null);
      Object.defineProperty(hostile, 'maxOutputBytes', {enumerable: true, get() { throw new Error('a getter'); }});
      assert.doesNotThrow(() => s.emit('replay', [hostile, {maxOutputBytes: 2 * MiB}]));
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 2 * MiB);
      assert.doesNotThrow(() => s.emit('replay', 'not a list'));
    });
  });
  // The high review on #596: an entry that is a tightening the session chose,
  // but not one now, is held, never dropped. A dormant one (above the
  // session's value now, a default having been lowered) stays in the shim's
  // record and is applied once a default makes it a tightening again; a lost
  // one (in its shape, but one the bounds refuse now) stays in the record
  // too, so each later replay is judged not kept again, and the session is
  // refused by the runtime itself on every route into it, not only by a shim
  // that knows the answer.
  describe('entries held in the record: dormant and lost (the high review on #596)', () => {
    beforeEach(() => { settings.configure({ceiling: () => ({state: 'none'}), defaultOf: (n) => options[n]}); });
    // what the shim holds, from the frames it was sent (a replace is the whole set)
    const held = (id) => { let h = {}; for (const f of frames[id]) { if (f[0] === 'replace') h = Object.assign({}, ...f[1]); else if (f[0] === 'record') h = Object.assign({}, f[1]); } return h; };
    const answers = (id) => frames[id].filter((f) => f[0] === 'tightenings').map((f) => [f[1], f[2]]);
    // what a shim holds after replaying `replayed`: its record, changed only
    // by the forget and record frames it is sent after (a refused session is
    // sent none: the re-check on #596, N1)
    // (the shim as it is: a replace is what it holds, a record adds its entry; a replay hands every entry back,
    // the later over the earlier -- what it was sent at open first)
    const shimAfter = (id, replayed) => { let h = Object.assign({}, ...replayed); for (const f of [...(opening[id] || []), ...frames[id]]) { if (f[0] === 'replace') h = Object.assign({}, ...f[1]); else if (f[0] === 'record') h = Object.assign({}, h, f[1]); } return h; };
    const sentSnapshot = (id) => frames[id].some((f) => f[0] === 'replace' || f[0] === 'record');
    const withMin = async (name, min, fn) => {
      const entry = settingsTool.ALLOWLIST[name];
      const was = entry.min;
      entry.min = min;
      try { return await fn(); } finally { entry.min = was; }
    };

    it('a replayed entry above the session\'s value now is held dormant, in the record, and applied once a default makes it a tightening', () => {
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 12 * MiB}]);
      assert.deepStrictEqual(answers(C), [[true, 'replay']], 'kept: the session is at least as tight now');
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 8 * MiB);
      assert.deepStrictEqual(held(C), {maxOutputBytes: 12 * MiB}, 'never erased by the snapshot\'s forget');
      options.maxOutputBytes = 16 * MiB;
      sessions.defaultsChanged();
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 12 * MiB, 'its own value, never the raised default');
      assert.deepStrictEqual(held(C), {maxOutputBytes: 12 * MiB});
    });

    it('a dormant entry goes only with the session\'s own confirmed change of that cap, never as a side effect', async () => {
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 12 * MiB}]);
      // (a side effect: another replay, applying the other cap)
      s.emit('replay', [{requestTimeout: 20000}]);
      assert.deepStrictEqual(held(C), {requestTimeout: 20000, maxOutputBytes: 12 * MiB}, 'kept through it');
      // (its own tightening of that cap, made in conversation)
      await tool.set('maxOutputBytes', '4MiB', 'settings tool', ctx(C));
      assert.deepStrictEqual(held(C), {requestTimeout: 20000, maxOutputBytes: 4 * MiB});
      options.maxOutputBytes = 16 * MiB;
      sessions.defaultsChanged();
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 4 * MiB, 'the dormant 12 MiB is gone, its own 4 MiB stands');
    });

    it('an entry the bounds refuse now is answered not kept, stays in the record, and the runtime refuses the session', () => withMin('requestTimeout', 18000, () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      assert.deepStrictEqual(answers(C), [[false, 'replay']]);
      assert.ok(!sentSnapshot(C), 'no snapshot to a refused session: its shim keeps what it replayed');
      assert.deepStrictEqual(shimAfter(C, [{requestTimeout: 15000}]), {requestTimeout: 15000}, 'still the shim\'s to replay: the next replay is judged again');
      const refusal = sessions.refusalOf(C);
      assert.ok(refusal != null && refusal.code === 'SESSION_TIGHTENINGS_LOST', String(refusal && refusal.code));
    }));

    it('a 1.0-shaped shim, which ignores the answer and replays its record, is refused across two runtime restarts', () => withMin('requestTimeout', 18000, () => {
      // (an entry the bounds refuse, and ones that can't be judged at all)
      for (const first of [{requestTimeout: 15000}, {maxOutputBytes: '2MiB'}, {nonsense: 1}, {maxOutputBytes: 2 * MiB + 0.5}]) {
      let record = first;
      for (const round of [1, 2]) {
        // a runtime restart: everything the runtime held is gone; the shim's record stays
        reset();
        settings.configure({ceiling: () => ({state: 'none'}), defaultOf: (n) => options[n]});
        reg = new EventEmitter();
        sessions.attach(reg);
        const s = openSession(C);
        s.emit('replay', [record]);
        assert.deepStrictEqual(answers(C), [[false, 'replay']], `restart ${round}: not kept`);
        assert.strictEqual(sessions.refusalOf(C).code, 'SESSION_TIGHTENINGS_LOST', `restart ${round}: refused`);
        record = shimAfter(C, [record]);
        assert.deepStrictEqual(record, first, `restart ${round}: the entry is still in the record`);
      }
      }
    }));

    it('a refused session stays refused on every route: each reattach and a second shim for its id get the verdict again, and nothing is served', () => withMin('requestTimeout', 18000, () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      s.emit('detach');
      frames[C].length = 0;
      s.emit('attach');
      assert.deepStrictEqual(answers(C), [[false, 'replay']], 'at the reattach');
      assert.ok(sessions.refusalOf(C) != null);
      // a second shim for the same session id
      openSession(C);
      assert.deepStrictEqual(answers(C), [[false, 'replay']], 'to the new shim at once');
      assert.ok(sessions.refusalOf(C) != null, 'still refused');
      // (another session is not)
      assert.strictEqual(sessions.refusalOf(A), null);
    }));

    it('a refused session\'s every request gets the one refusal, a notification is dropped; another session is served', () => withMin('requestTimeout', 18000, () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      const {CODES} = require('../../lib/error-catalogue');
      for (const [id, method] of [[1, 'tools/call'], ['x', 'tools/list'], [2, 'initialize']]) {
        const answer = sessions.refusedAnswer(C, {jsonrpc: '2.0', id, method, params: {}});
        assert.strictEqual(answer.id, id);
        assert.strictEqual(answer.error.data['countinghouse/code'], 'SESSION_TIGHTENINGS_LOST');
        assert.strictEqual(answer.error.data['countinghouse/kind'], 'runtime', 'the catalogue\'s row');
        assert.strictEqual(answer.error.message, CODES.SESSION_TIGHTENINGS_LOST.en);
      }
      // (a notification is dropped; a cancel goes on to the cancel path, below)
      assert.strictEqual(sessions.refusedAnswer(C, {jsonrpc: '2.0', method: 'notifications/progress', params: {}}), null);
      assert.strictEqual(sessions.refusedAnswer(A, {jsonrpc: '2.0', id: 1, method: 'tools/list'}), undefined, 'not refused');
      // (the shim's answer for the same cause, byte for byte: the wire vector)
      const V = require('../../docs/superpowers/specs/shared-runtime-wire/vectors.json');
      assert.strictEqual(JSON.stringify(sessions.refusedAnswer(C, {jsonrpc: '2.0', id: 7, method: 'tools/list'})), V.sessionTighteningsLostAnswer.json);
      // (route-manager's onMessage asks it first, before anything else)
      const src = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'route-manager.js'), 'utf8');
      assert.ok(/onMessage: \(s, message, reply\) => \{\n(\s*\/\/[^\n]*\n)*\s*const refusal = require\('\.\/sessions'\)\.refusedAnswer\(s\.id, message\);/.test(src), 'onMessage\'s first statement');
    }));

    // (the medium on #596's rework)
    it('a replayed tightening equal to the session\'s value now is its own: a default that rises later never loosens it', () => {
      options.maxOutputBytes = 4 * MiB;
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 4 * MiB}]);
      assert.deepStrictEqual(held(C), {maxOutputBytes: 4 * MiB}, 'never erased by the snapshot');
      options.maxOutputBytes = 16 * MiB;
      sessions.defaultsChanged();
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 4 * MiB);
    });

    it('a dormant entry a default lands on exactly becomes the session\'s own: a further rise never loosens it', () => {
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 12 * MiB}]);
      options.maxOutputBytes = 12 * MiB;
      sessions.defaultsChanged();
      options.maxOutputBytes = 16 * MiB;
      sessions.defaultsChanged();
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 12 * MiB);
      assert.deepStrictEqual(held(C), {maxOutputBytes: 12 * MiB});
    });

    it('a dormant entry a raised least value puts out of bounds is lost: not kept, and the session refused', () => withMin('requestTimeout', 5000, () => {
      options.requestTimeout = 10000;
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      assert.deepStrictEqual(answers(C), [[true, 'replay']], 'dormant, kept');
      settingsTool.ALLOWLIST.requestTimeout.min = 18000;
      options.requestTimeout = 30000;
      sessions.defaultsChanged();
      assert.deepStrictEqual(answers(C), [[true, 'replay'], [false, 'replay']]);
      assert.ok(sessions.refusalOf(C) != null, 'refused');
      assert.deepStrictEqual(held(C), {requestTimeout: 15000}, 'still in the record');
    }));

    it('a refused session\'s batch: each request in it answered with the refusal, never dropped', () => withMin('requestTimeout', 18000, () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      const answer = sessions.refusedAnswer(C, [{jsonrpc: '2.0', id: 1, method: 'tools/list'}, {jsonrpc: '2.0', method: 'notifications/progress'}, {jsonrpc: '2.0', id: 'b', method: 'tools/call'}]);
      assert.ok(Array.isArray(answer));
      assert.deepStrictEqual(answer.map((a) => [a.id, a.error.data['countinghouse/code']]), [[1, 'SESSION_TIGHTENINGS_LOST'], ['b', 'SESSION_TIGHTENINGS_LOST']]);
      // (a batch with no request: the normal path's own answer to a batch)
      for (const none of [[], [{jsonrpc: '2.0', method: 'notifications/progress'}]]) {
        assert.deepStrictEqual(sessions.refusedAnswer(C, none), {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'invalid JSON-RPC 2.0 request'}});
      }
    }));

    it('a refused session\'s cancel still reaches its calls, and its calls in flight are stopped and answered with the refusal', () => withMin('requestTimeout', 18000, () => {
      const inFlight = require('../../lib/mcp/in-flight');
      const why = [];
      const unregister = inFlight.register(C, 7, (w) => why.push(w));
      const other = [];
      const unregisterA = inFlight.register(A, 7, (w) => other.push(w));
      try {
        const s = openSession(C);
        s.emit('replay', [{requestTimeout: 15000}]);
        assert.deepStrictEqual(why, ['refused'], 'its call in flight, stopped as refused');
        assert.deepStrictEqual(other, [], 'another session\'s call runs on');
        assert.strictEqual(sessions.refusedAnswer(C, {jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 9}}), undefined, 'a cancel goes on to the cancel path');
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'route-manager.js'), 'utf8');
        assert.ok(src.includes("if (why === 'refused')"), 'route-manager answers a call stopped as refused');
      } finally { unregister(); unregisterA(); }
    }));

    it('a refused session\'s mark goes when the registry forgets it, on every end', () => withMin('requestTimeout', 18000, () => {
      // (the real registry's order, lib/session-transport/registry.js end:
      // 'gone' for every reason, then 'end'; 'closed' is the runtime
      // stopping, whose next runtime judges the replay again)
      for (const reason of ['bye', 'window', 'closed', 'unsettled']) {
        reset();
        settings.configure({ceiling: () => ({state: 'none'}), defaultOf: (n) => options[n]});
        reg = new EventEmitter();
        sessions.attach(reg);
        const s = openSession(C);
        s.emit('replay', [{requestTimeout: 15000}]);
        assert.ok(sessions.refusalOf(C) != null);
        reg.emit('gone', C, reason);
        s.emit('end', reason);
        assert.strictEqual(sessions.refusalOf(C), null, reason);
      }
      // a late verdict for an id the runtime no longer has leaves no mark
      sessions.tighteningsLost('d'.repeat(32), 'restore');
      assert.strictEqual(sessions.refusalOf('d'.repeat(32)), null, 'no mark for an id it has not');
    }));

    // (the re-check on #596)
    it('a later replay of a refused session is answered not kept, whatever it holds', () => withMin('requestTimeout', 18000, () => {
      const s = openSession(C);
      s.emit('replay', [{requestTimeout: 15000}]);
      s.emit('replay', [{maxOutputBytes: 2 * MiB}]);
      assert.deepStrictEqual(answers(C), [[false, 'replay'], [false, 'replay']]);
    }));

    it('a dormant entry the ceiling held is applied once the ceiling rises', async () => {
      let ceiling = {state: 'trusted', ceiling: {maxOutputBytes: 4 * MiB}};
      // (no memo of the ceiling: each read reads it)
      settings.configure({ceiling: () => ceiling, defaultOf: (n) => options[n], ceilingMemoMs: 0});
      const s = openSession(C);
      s.emit('replay', [{maxOutputBytes: 6 * MiB}]);
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 4 * MiB, 'the ceiling bounds it');
      ceiling = {state: 'trusted', ceiling: {maxOutputBytes: 16 * MiB}};
      settings.effective(C, 'maxOutputBytes');   // (a read sees the new ceiling)
      await new Promise((r) => setImmediate(r));
      assert.strictEqual(settings.effective(C, 'maxOutputBytes'), 6 * MiB, 'its own value, never the default');
    });

    it('a request that passed the arrival check is checked again when it runs', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'route-manager.js'), 'utf8');
      assert.ok(/const run = \(\) => \{\n(\s*\/\/[^\n]*\n)*\s*const late = require\('\.\/sessions'\)\.refusedAnswer\(s\.id, message\);/.test(src), 'run\'s first statement');
    });

    // (no entry is lost here: a refused session is sent no record at all)
    it('held entries are bounded: whatever a replay holds, the record is one entry of the two caps', () => {
      const s = openSession(C);
      const entries = [];
      for (let i = 0; i < 200; i++) entries.push(i % 2 === 0 ? {maxOutputBytes: (10 + i) * MiB} : {requestTimeout: 6000 + i});
      s.emit('replay', entries);
      const record = held(C);
      assert.deepStrictEqual(Object.keys(record).sort(), ['maxOutputBytes', 'requestTimeout']);
      assert.ok(JSON.stringify(record).length < 100, JSON.stringify(record));
      const records = frames[C].filter((f) => f[0] === 'record');
      assert.ok(records.every((f) => Object.keys(f[1]).length <= 2));
    });
  });
});
