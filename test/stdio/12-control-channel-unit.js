// lib/control-channel.js (packs in place, part 2, plan Task A2), server-free:
// requests are answered by id, one at a time and in order; an unknown type,
// a request not served yet and a handler's failure each answer ok: false.
const assert = require('assert');
const {start} = require('../../lib/control-channel');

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
    assert.deepStrictEqual(all, [{type: 'ready', codes: Object.keys(CONTROL_CODES).filter((c) => !['CONTROL_NO_ANSWER', 'CONTROL_NONE'].includes(c)).sort()}]);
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
      const e = Object.assign(new Error(`${m.name} is loaded already; reload it`), {code: m.code, secret: 'never sent'});
      e.controlFields = m.fields;
      throw e;
    }});
    const held = {'@t/one': '1.0.0', '@t/part': 'a'.repeat(64)};
    ask({id: 1, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: held, other: 'x'}});
    ask({id: 2, type: 'load', name: 'one', code: 'CONTROL_FAILED', fields: {modules: held}});
    ask({id: 3, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: {'@t/one': 7}}});
    ask({id: 4, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: Object.fromEntries(Array.from({length: 300}, (x, i) => [`m${i}`, '1.0.0']))}});
    ask({id: 5, type: 'load', name: 'one', code: 'CONTROL_LOADED_ALREADY', fields: {modules: ['@t/one']}});
    await settled();
    assert.deepStrictEqual(Object.keys(sent[0]).sort(), ['code', 'id', 'message', 'modules', 'ok']);
    assert.deepStrictEqual(sent[0].modules, held);
    assert.deepStrictEqual(Object.keys(sent[1]).sort(), ['code', 'id', 'message', 'ok'], 'another code: no field of the loaded-already one');
    // (its own field failing its check: never sent without it, as if not given -- the refusal says it)
    for (const [i, why] of [[2, 'a version not a string'], [3, 'past the bound'], [4, 'not a map']]) {
      assert.deepStrictEqual([sent[i].ok, sent[i].code, sent[i].message, sent[i].modules], [false, 'CONTROL_FAILED', 'CONTROL_LOADED_ALREADY: its modules could not be vouched for', undefined], why);
    }
  });

  it('a load\'s kept goes when it is a bounded list of {name, version, heldBy}; otherwise the load is not confirmed', async () => {
    const {ask, sent, settled} = channel({load: async (m) => ({modules: ['@t/one', '@t/part'], kept: m.kept})});
    const k = {name: '@t/part', version: '1.0.0', heldBy: '@t/other'};
    ask({id: 1, type: 'load', name: 'one', kept: [k, {name: '@t/lone', version: 'a'.repeat(64), heldBy: null}]});
    ask({id: 2, type: 'load', name: 'one', kept: []});
    ask({id: 3, type: 'load', name: 'one', kept: ['@t/part']});
    ask({id: 4, type: 'load', name: 'one', kept: [{...k, version: 7}]});
    ask({id: 5, type: 'load', name: 'one', kept: Array.from({length: 300}, (x, i) => ({...k, name: `m${i}`}))});
    ask({id: 6, type: 'load', name: 'one', kept: [{...k, extra: 'x'}]});
    ask({id: 7, type: 'load', name: 'one', kept: [{...k, heldBy: 7}]});
    await settled();
    assert.deepStrictEqual(sent.slice(0, 2).map((m) => [m.ok, m.kept]), [[true, [k, {name: '@t/lone', version: 'a'.repeat(64), heldBy: null}]], [true, []]]);
    // (an answer the runtime can't vouch for: ch-local never takes it as loaded)
    for (const m of sent.slice(2)) assert.deepStrictEqual([m.ok, m.code], [false, 'CONTROL_FAILED'], JSON.stringify(m));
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
