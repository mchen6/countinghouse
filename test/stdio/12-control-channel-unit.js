// lib/control-channel.js (packs in place, part 2, plan Task A2), server-free:
// requests are answered by id, one at a time and in order; an unknown type,
// a request not served yet and a handler's failure each answer ok: false.
const assert = require('assert');
const {start, refusal} = require('../../lib/control-channel');

describe('stdio 12: the control channel, server-free', () => {
  function channel(handlers) {
    let listener = null;
    // the replies, and apart from them the unasked ready, sent once it listens
    const sent = [];
    const all = [];
    const ch = start(handlers, {on: (fn) => { listener = fn; }, off: () => { listener = null; }, send: (m) => { all.push(m); if (m.type !== 'ready') sent.push(m); }});
    const ask = (msg) => listener(msg);
    const settled = () => new Promise((r) => setTimeout(r, 50));
    return {ch, ask, sent, settled, all};
  }

  it('the shared runtime\'s requests: restore and drain are served when given; tell sends an unasked message (C3)', async () => {
    const {ask, sent, settled, all} = channel({restore: async (m) => ({sessions: m.sessions.length}), drain: async () => ({})});
    ask({id: 'd1', type: 'restore', sessions: [], declines: []});
    ask({id: 'd2', type: 'drain'});
    await settled();
    assert.deepStrictEqual(sent.map((m) => [m.id, m.ok]), [['d1', true], ['d2', true]]);
    assert.strictEqual(sent[0].sessions, 0);
    require('../../lib/control-channel').tell({type: 'session-gone', session: 'abc'});
    assert.deepStrictEqual(all[all.length - 1], {type: 'session-gone', session: 'abc'}, 'no id: a message, not a request');
  });

  // (a caller that keeps what it could not tell -- module-manager's tellStartRefused -- is told so)
  it('tell answers false for a message its send dropped (the channel gone), true for one it sent', () => {
    let drop = false;
    const sent = [];
    const ch = start({}, {on: () => {}, off: () => {}, send: (m) => { if (drop) return false; sent.push(m); return undefined; }});
    const {tell} = require('../../lib/control-channel');
    try {
      assert.strictEqual(tell({type: 'session-gone', session: 'a'}), true);
      drop = true;
      assert.strictEqual(tell({type: 'session-gone', session: 'b'}), false);
      assert.deepStrictEqual(sent.filter((m) => m.type === 'session-gone').map((m) => m.session), ['a']);
    } finally {
      ch.stop();
    }
  });

  it('tell refuses a message with an id or no type, and sends nothing without a channel', () => {
    const cc = require('../../lib/control-channel');
    const {all} = channel({});
    const before = all.length;
    assert.throws(() => cc.tell({type: 'x', id: 1}), /id/);
    assert.throws(() => cc.tell({}), /type/);
    assert.strictEqual(all.length, before);
    cc.resetForTests();
    assert.strictEqual(cc.tell({type: 'session-gone', session: 'x'}), false, 'no channel: nothing sent');
  });

  // (with the codes it speaks, from its own table at the moment it starts:
  // what start reads to know this runtime's answers -- never what is on disk,
  // which an upgrade may have changed under a runtime still running)
  it('says ready, unasked and once, as soon as it listens, naming the codes it speaks', () => {
    const {all} = channel({});
    const {CONTROL_CODES} = require('../../lib/control-channel');
    // (never the runtime's own ask results, which no answer to start carries)
    assert.deepStrictEqual(all, [{type: 'ready', codes: Object.keys(CONTROL_CODES).filter((c) => !['CONTROL_NO_ANSWER', 'CONTROL_NONE'].includes(c)).sort(),
      restoreReads: ['tighteningsLost']}]);
    assert.ok(all[0].codes.includes('CONTROL_LOADED_ALREADY') && all[0].codes.every((c) => /^CONTROL_[A-Z0-9_]+$/.test(c)) && all[0].codes.length <= 64);
  });

  it('answers each request by its id; unknown, not served and failing requests answer ok: false with their codes', async () => {
    const {ask, sent, settled} = channel({load: async (m) => ({tools: [m.name]}), unload: async () => { throw Object.assign(new Error('no such pack'), {code: 'PACK_UNKNOWN'}); }});
    ask({id: 1, type: 'load', name: 'one'});
    ask({id: 2, type: 'nonsense'});
    ask({id: 3, type: 'reload', name: 'one'});
    ask({id: 4, type: 'unload', name: 'two'});
    ask({type: 'load'});   // no id: nothing to answer
    await settled();
    assert.deepStrictEqual(sent.map((m) => [m.id, m.ok, m.code || null]), [[1, true, null], [2, false, 'CONTROL_UNKNOWN'], [3, false, 'CONTROL_NOT_READY'], [4, false, 'PACK_UNKNOWN']]);
    assert.deepStrictEqual(sent[0].tools, ['one']);
    assert.strictEqual(sent[3].message, 'no such pack');
  });

  it('applies requests one at a time, in order, even when an earlier one takes longer', async () => {
    const order = [];
    const {ask, sent} = channel({load: async (m) => {
      order.push(`start ${m.name}`);
      await new Promise((r) => setTimeout(r, m.name === 'slow' ? 80 : 1));
      order.push(`end ${m.name}`);
      return {};
    }});
    ask({id: 1, type: 'load', name: 'slow'});
    ask({id: 2, type: 'load', name: 'quick'});
    await new Promise((r) => setTimeout(r, 200));
    assert.deepStrictEqual(order, ['start slow', 'end slow', 'start quick', 'end quick']);
    assert.deepStrictEqual(sent.map((m) => m.id), [1, 2]);
  });

  it('a reply cannot carry another id or ok than its own', async () => {
    const {ask, sent, settled} = channel({set: async () => ({id: 99, ok: false, value: 1})});
    ask({id: 7, type: 'set', name: 'requestTimeout', value: 20});
    await settled();
    assert.deepStrictEqual(sent, [{value: 1, id: 7, ok: true}]);
  });

  // The fields an answer may carry beside {id, ok, code, message}, by name
  // and type (lib/control-channel.js REFUSAL_FIELDS and OK_FIELDS): a refusal's only its
  // code's own, each checked; a load's `kept`, checked. ch-local reads them
  // to tell what the runtime holds (the readd leftovers, M1 and M2).
  it('a refusal carries only its code\'s own fields, each of its type; anything else on the error is dropped', async () => {
    const {ask, sent, settled} = channel({load: async (m) => {
      throw Object.assign(refusal(m.code, `${m.name} is loaded already; reload it`), {secret: 'never sent', controlFields: m.fields});
    }});
    // (each module by the directory it runs from: the Reviewer's high review of #627, 3)
    const held = {'@t/one': '/m/one', '@t/part': '/m/node_modules/@t/part'};
    ask({id: 1, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: held, other: 'x'}});
    ask({id: 2, type: 'load', name: 'one', code: 'CONTROL_FAILED', fields: {modules: held}});
    ask({id: 3, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: {'@t/one': 7}}});
    ask({id: 4, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: Object.fromEntries(Array.from({length: 300}, (x, i) => [`m${i}`, `/m/m${i}`]))}});
    ask({id: 5, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: ['@t/one']}});
    ask({id: 6, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: {'@t/one': '1.0.0'}}});
    ask({id: 7, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: {'@t/one': '/m/one\u202e'}}});
    ask({id: 8, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: {'@t/o ne': '/m/one'}}});
    await settled();
    assert.deepStrictEqual(Object.keys(sent[0]).sort(), ['code', 'id', 'message', 'modules', 'ok']);
    assert.deepStrictEqual(sent[0].modules, held);
    assert.deepStrictEqual(Object.keys(sent[1]).sort(), ['code', 'id', 'message', 'ok'], 'another code: no field of the loaded-already one');
    // (its own field failing its check: never sent without it, as if not given -- the refusal says it)
    for (const [i, why] of [[2, 'a dir not a string'], [3, 'past the bound'], [4, 'not a map'], [5, 'a version, not a dir'], [6, 'a hidden character'], [7, 'a name with a space']]) {
      assert.deepStrictEqual([sent[i].ok, sent[i].code, sent[i].message, sent[i].modules], [false, 'CONTROL_NOT_KNOWN', 'CONTROL_LOADED_ALREADY: its modules could not be vouched for', undefined], why);
    }
  });

  it('a load\'s kept goes when it is a bounded list of {name, dir, heldBy}; otherwise the load is not confirmed', async () => {
    const {ask, sent, settled} = channel({load: async (m) => ({modules: ['@t/one', '@t/part'], kept: m.kept})});
    const k = {name: '@t/part', dir: '/m/node_modules/@t/part', heldBy: '@t/other'};
    ask({id: 1, type: 'load', name: 'one', kept: [k, {name: '@t/lone', dir: '/m/lone', heldBy: null}]});
    ask({id: 2, type: 'load', name: 'one', kept: []});
    ask({id: 3, type: 'load', name: 'one', kept: ['@t/part']});
    ask({id: 4, type: 'load', name: 'one', kept: [{...k, dir: 7}]});
    ask({id: 5, type: 'load', name: 'one', kept: Array.from({length: 300}, (x, i) => ({...k, name: `m${i}`}))});
    ask({id: 6, type: 'load', name: 'one', kept: [{...k, extra: 'x'}]});
    ask({id: 7, type: 'load', name: 'one', kept: [{...k, heldBy: 7}]});
    ask({id: 8, type: 'load', name: 'one', kept: [{name: '@t/part', version: '1.0.0', heldBy: null}]});
    ask({id: 9, type: 'load', name: 'one', kept: [{...k, dir: 'relative/part'}]});
    ask({id: 10, type: 'load', name: 'one', kept: [{...k, dir: '/m/part\u0007'}]});
    await settled();
    assert.deepStrictEqual(sent.slice(0, 2).map((m) => [m.ok, m.kept]), [[true, [k, {name: '@t/lone', dir: '/m/lone', heldBy: null}]], [true, []]]);
    // (an answer the runtime can't vouch for: ch-local never takes it as loaded)
    for (const m of sent.slice(2)) assert.deepStrictEqual([m.ok, m.code], [false, 'CONTROL_NOT_KNOWN'], JSON.stringify(m));
  });

  // (the review's nits: a module operation's ok answer is exactly its own fields, each checked -- tools are tool names, a
  // module's to choose)
  it('a load\'s, reload\'s or unload\'s ok answer is its own fields only, each checked; another field is dropped', async () => {
    const {ask, sent, settled} = channel({load: async (m) => m.answer, unload: async (m) => m.answer});
    ask({id: 1, type: 'load', name: 'one', answer: {tools: ['tool_one', 'tool_two'], kept: [], secret: 'x'}});
    ask({id: 2, type: 'unload', name: 'one', answer: {tools: [], modules: ['x']}});
    ask({id: 3, type: 'load', name: 'one', answer: {tools: ['Tool One']}});
    ask({id: 4, type: 'load', name: 'one', answer: {tools: 'tool_one'}});
    ask({id: 5, type: 'load', name: 'one', answer: {tools: ['t'.repeat(200)]}});
    await settled();
    assert.deepStrictEqual(sent.slice(0, 2), [{id: 1, ok: true, tools: ['tool_one', 'tool_two'], kept: []}, {id: 2, ok: true, tools: []}]);
    for (const m of sent.slice(2)) assert.deepStrictEqual([m.ok, m.code], [false, 'CONTROL_NOT_KNOWN'], JSON.stringify(m));
  });

  // The Reviewer's high review of #627, 1: a failed load's error can be rebuilt
  // on main from a worker's reply and rethrown, so a module could choose the
  // answer's code. A CONTROL_* code, and its fields, only for an error this
  // thread's refusal() made; any other code only in the catalogue's shape and
  // never a CONTROL_* one; else CONTROL_FAILED.
  it('a CONTROL_* code is the channel\'s own refusal\'s only: one on any other error is CONTROL_FAILED, its fields dropped', async () => {
    const {ask, sent, settled} = channel({load: async (m) => {
      if (m.branded) throw refusal(m.code, 'refused');
      throw Object.assign(new Error('a worker said so'), {code: m.code, controlFields: {modules: {'@t/one': '/m/one'}}});
    }});
    ask({id: 1, type: 'load', name: 'one', code: 'CONTROL_BUSY', branded: true});
    ask({id: 2, type: 'load', name: 'one', code: 'CONTROL_BUSY'});
    ask({id: 3, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY'});
    ask({id: 4, type: 'load', name: 'one', code: 'CONTROL_NO_ANSWER'});
    ask({id: 5, type: 'load', name: 'one', code: 'PART_VERSION_CONFLICT'});
    ask({id: 6, type: 'load', name: 'one', code: 'not a code'});
    ask({id: 7, type: 'load', name: 'one', code: 'X'.repeat(80)});
    await settled();
    assert.deepStrictEqual(sent.map((m) => [m.id, m.code, m.modules]), [[1, 'CONTROL_BUSY', undefined], [2, 'CONTROL_FAILED', undefined], [3, 'CONTROL_FAILED', undefined],
      [4, 'CONTROL_FAILED', undefined], [5, 'PART_VERSION_CONFLICT', undefined], [6, 'CONTROL_FAILED', undefined], [7, 'CONTROL_FAILED', undefined]]);
  });

  // Every CONTROL_* code lib/ names is in the channel's own table, with its
  // meaning and fix; every entry is named (validation 04 does this for the
  // client catalogue, which these never enter).
  it('every CONTROL_* code is in the channel\'s own table, and every entry is one lib/ names', () => {
    const fs = require('fs');
    const path = require('path');
    const {CONTROL_CODES} = require('../../lib/control-channel');
    const files = [];
    (function walk(d) { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) files.push(p); } })(path.join(__dirname, '..', '..', 'lib'));
    const text = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    const named = new Set([...text.matchAll(/['"`](CONTROL_[A-Z0-9_]+)['"`]/g)].map((m) => m[1]));
    assert.ok(named.size >= 10, `premise: ${named.size} codes`);
    assert.deepStrictEqual([...named].filter((c) => !Object.prototype.hasOwnProperty.call(CONTROL_CODES, c)).sort(), [], 'each in the table');
    assert.deepStrictEqual(Object.keys(CONTROL_CODES).filter((c) => !named.has(c)).sort(), [], 'each named in lib/');
    for (const [c, e] of Object.entries(CONTROL_CODES)) assert.ok(typeof(e.means) === 'string' && e.means !== '' && typeof(e.fix) === 'string' && e.fix !== '', c);
  });

  // ... and no client error is made with one, and the client catalogue holds
  // none (the codes are internal to start and the runtime). This checks the
  // client error paths only: a control refusal is a plain Error from
  // modules-in-place's refusal(), reached through lib/module-control.js.
  it('no client error is made with a CONTROL_* code, and the client catalogue holds none', () => {
    const fs = require('fs');
    const path = require('path');
    const {CODES} = require('../../lib/error-catalogue');
    assert.deepStrictEqual(Object.keys(CODES).filter((c) => c.startsWith('CONTROL_')), []);
    const files = [];
    (function walk(d) { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) files.push(p); } })(path.join(__dirname, '..', '..', 'lib'));
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      assert.ok(!/(?:new CountinghouseError|CountinghouseError\.(?:create|withFields))\(\s*['"`]CONTROL_/.test(src), `${path.relative(path.join(__dirname, '..', '..'), f)} makes a client error with a CONTROL_ code`);
    }
  });
});

// ch-local disconnects the runtime's IPC channel before it stops (the drain
// path on Windows): what the runtime still tells or answers after that is
// dropped, never an 'error' event left with no listener, which framework.js's
// uncaughtException handler logs as a stack. In a child process with a real
// IPC channel and the channel's own send (process.send), its handler as
// framework.js has it.
describe('stdio 12c: after ch-local disconnects the channel, its tells and answers are dropped quietly', function() {
  this.timeout(20000);
  it('tells, a late answer and an ask after the disconnect: dropped and said so, no error raised, the ask answered at once', async () => {
    const MOD = require('path').resolve(__dirname, '../../lib/control-channel');
    // (the child counts what its handler, framework.js's, would have logged, and says it with what tell and ask answered)
    const script = `
      let uncaught = 0;
      process.on('uncaughtException', (e) => { uncaught++; console.error('Error: ' + e.stack); });
      const ch = require(${JSON.stringify(MOD)});
      let listener = null;
      ch.start({drain: async () => ({})}, {on: (fn) => { listener = fn; process.on('message', fn); }, off: () => {}});
      process.on('disconnect', async () => {
        const told = [];
        for (let i = 0; i < 3; i++) told.push(ch.tell({type: 'session-gone', session: 's' + i}));
        // (an answer to a request already received, sent after the disconnect)
        listener({id: 'late', type: 'drain'});
        const began = Date.now();
        const asked = await ch.ask({type: 'may-elicit'}, {timeoutMs: 10000});
        const askMs = Date.now() - began;
        // (a turn after the last, for an 'error' the sends would have raised)
        setTimeout(() => process.stdout.write(JSON.stringify({told, asked, askMs, uncaught}), () => process.exit(0)), 100);
      });
    `;
    const child = require('child_process').spawn(process.execPath, ['-e', script], {stdio: ['ignore', 'pipe', 'pipe', 'ipc']});
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    // (its end: exited, and both streams read to their end -- 'close' never comes once the parent has disconnected the channel)
    const ended = (stream) => new Promise((resolve) => stream.on('end', resolve));
    const closed = Promise.all([new Promise((resolve) => child.on('exit', resolve)), ended(child.stdout), ended(child.stderr)]);
    const bounded = (p, ms, what) => Promise.race([p, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`${what} not within ${ms} ms: exit ${child.exitCode} ${child.signalCode} out ${JSON.stringify(out)} err ${err}`)), ms))]);
    try {
      // (ready, once it listens: then ch-local's side goes)
      await bounded(new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('message', (m) => { if (m != null && m.type === 'ready') resolve(); });
      }), 10000, 'ready');
      child.disconnect();
      await bounded(closed, 10000, 'the child\'s end');
      // (nothing said: it ended first -- an ask still waiting for its timeout, on a timer that keeps nothing alive)
      assert.ok(out !== '', `the child ended without saying what tell and ask answered: exit ${child.exitCode}; ${err}`);
      const said = JSON.parse(out);
      assert.deepStrictEqual(said.told, [false, false, false], 'a tell after the disconnect said it was sent');
      assert.deepStrictEqual(said.asked, {ok: false, code: 'CONTROL_NO_ANSWER'});
      assert.ok(said.askMs < 5000, `the ask waited for an answer that could not come: ${said.askMs} ms`);
      assert.strictEqual(said.uncaught, 0, `an error was raised after the disconnect: ${err}`);
      assert.strictEqual(err, '');
    } finally {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill('SIGKILL');
        await Promise.race([closed, new Promise((r) => setTimeout(r, 5000))]);
      }
    }
  });
});

describe('stdio 12b: the runtime asks ch-local (part 3 P2, Task 4)', () => {
  const control = require('../../lib/control-channel');
  function pair() {
    let listener = null;
    const sent = [];
    const ch = control.start({}, {on: (fn) => { listener = fn; }, off: () => { listener = null; }, send: (m) => sent.push(m)});
    return {ch, sent, deliver: (m) => listener(m)};
  }
  afterEach(() => control.resetForTests());

  it('ask sends a request with an r-id; the reply goes to it, never answered as an unknown request', async () => {
    const {sent, deliver} = pair();
    const p = control.ask({type: 'may-elicit', client: {name: 'claude-code', version: '2.1.323'}});
    const req = sent.find((m) => m.type === 'may-elicit');
    assert.match(String(req.id), /^r\d+$/);
    deliver({id: req.id, ok: true, mayElicit: false, why: 'client hook present'});
    assert.deepStrictEqual(await p, {id: req.id, ok: true, mayElicit: false, why: 'client hook present'});
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!sent.some((m) => m.code === 'CONTROL_UNKNOWN'), JSON.stringify(sent));
  });

  it('no answer (an older ch-local ignores the request): CONTROL_NO_ANSWER after its timeout; no channel: CONTROL_NONE', async () => {
    pair();
    const t = Date.now();
    assert.deepStrictEqual(await control.ask({type: 'may-elicit'}, {timeoutMs: 60}), {ok: false, code: 'CONTROL_NO_ANSWER'});
    assert.ok(Date.now() - t >= 50);
    control.resetForTests();
    assert.deepStrictEqual(await control.ask({type: 'may-elicit'}), {ok: false, code: 'CONTROL_NONE'});
  });

  it('an older ch-local that answers the request as unknown: that, not a hang', async () => {
    const {sent, deliver} = pair();
    const p = control.ask({type: 'may-elicit'});
    const req = sent.find((m) => m.type === 'may-elicit');
    deliver({id: req.id, ok: false, code: 'CONTROL_UNKNOWN'});
    assert.strictEqual((await p).code, 'CONTROL_UNKNOWN');
  });
});

// The Reviewer's high review of #627, 2: CONTROL_NOT_LOADED tells ch-local nothing runs, so it is answered only when
// the name is in neither the module map nor the supervisor's records. A unit with no record whose module still serves
// (the start's expansion threw, say) answers CONTROL_FAILED, never "not loaded".
describe('stdio 12: not loaded means nothing runs', () => {
  const inPlace = require('../../lib/modules-in-place');
  const mmWith = ({modules = {}, recorded = () => null} = {}) => ({modules, packsInPlace: new Map(), supervisor: {recorded}, startPlan: null});
  const codeOf = async (p) => { try { await p; return 'answered'; } catch (e) { return e.code; } };
  // (an unload of one with no record that serves unloads what runs: a turn-off is never refused -- sessions 19)
  it('an unload: NOT_LOADED for a name nothing holds', async () => {
    assert.strictEqual(await codeOf(inPlace.unloadPack(mmWith(), {type: 'unload', name: 'ch-pack-gone'})), 'CONTROL_NOT_LOADED');
  });
  it('a reload naming one: the same rule', async () => {
    assert.strictEqual(await codeOf(inPlace.reloadPack(mmWith(), {type: 'reload', names: ['ch-pack-gone'], dirs: {}})), 'CONTROL_NOT_LOADED');
    assert.strictEqual(await codeOf(inPlace.reloadPack(mmWith({modules: {'ch-pack-live': {modulePath: '/m/live'}}}), {type: 'reload', names: ['ch-pack-live'], dirs: {}})), 'CONTROL_FAILED');
  });
});

// The shared wire vectors' controlAnswers (docs/superpowers/specs/shared-runtime-wire/vectors.json), which ch-local
// reads too: the codes ready names are these, an accepted answer goes out as it is, an unvouched one is
// CONTROL_NOT_KNOWN.
describe('stdio 12: control answers, as the shared wire vectors give them', () => {
  const V = require('../../docs/superpowers/specs/shared-runtime-wire/vectors.json').controlAnswers;
  const {start: startChannel, CONTROL_CODES} = require('../../lib/control-channel');
  const run = async (handler, msg) => {
    let listener = null;
    const sent = [];
    startChannel({load: handler, reload: handler, unload: handler}, {on: (fn) => { listener = fn; }, off: () => {}, send: (m) => sent.push(m)});
    listener(msg);
    await new Promise((r) => setTimeout(r, 30));
    return sent.filter((m) => m.type !== 'ready');
  };
  it('a name is checked by the one package rule, the vectors\' pattern', () => {
    const P = require('../../docs/superpowers/specs/shared-runtime-wire/vectors.json').moduleMessages.packagePattern;
    assert.strictEqual(require('../../lib/remote/credentials').isPackage.toString().includes('PACKAGE'), true);
    const {keptList} = require('../../lib/control-channel');
    for (const name of ['@countinghouse/ch-step-x', 'ch-pack-y', 'Bad Name', '@x/', '-ok', 'UPPER']) {
      assert.strictEqual(keptList([{name, dir: '/m/x', heldBy: null}]), new RegExp(P).test(name), name);
    }
  });
  it('ready\'s codes are the vectors\' codes', async () => {
    let listener = null;
    const sent = [];
    startChannel({}, {on: (fn) => { listener = fn; }, off: () => {}, send: (m) => sent.push(m)});
    assert.ok(listener != null);
    assert.deepStrictEqual(sent[0].codes, V.codes);
    // and the optional row keys it reads in a restore, as the vectors give them
    const L = require('../../docs/superpowers/specs/shared-runtime-wire/vectors.json').restoreRows.lostMark;
    assert.deepStrictEqual(sent[0].restoreReads, L.restoreReads);
    assert.deepStrictEqual(V.codes, Object.keys(CONTROL_CODES).filter((c) => CONTROL_CODES[c].ask !== true).sort());
  });
  it('each accepted answer goes out as the vectors give it; each unvouched one is CONTROL_NOT_KNOWN', async () => {
    assert.ok(V.accepted.some((v) => /^a reload/.test(v.why)), 'a reload\'s answer is among them');
    for (const {why, answer} of V.accepted) {
      // (a reload's answer carries kept as a load's does)
      const type = /^a reload/.test(why) ? 'reload' : answer.tools != null && answer.kept === undefined ? 'unload' : 'load';
      const handler = answer.ok
        ? async () => ({tools: answer.tools, ...(answer.kept !== undefined ? {kept: answer.kept} : {})})
        : async () => { throw Object.assign(refusal(answer.code, answer.message), {controlFields: {modules: answer.modules}}); };
      const [out] = await run(handler, {id: answer.id, type, name: 'x'});
      assert.deepStrictEqual(out, answer, why);
    }
    for (const {why, fields, modules} of V.unvouched) {
      const handler = modules != null
        ? async () => { throw Object.assign(refusal('CONTROL_LOADED_ALREADY', 'loaded already'), {controlFields: {modules}}); }
        : async () => fields;
      for (const type of modules != null ? ['load'] : ['load', 'reload']) {
        const [out] = await run(handler, {id: 9, type, name: 'x'});
        assert.deepStrictEqual([out.ok, out.code], [false, 'CONTROL_NOT_KNOWN'], `${type}: ${why}`);
      }
    }
  });
});
