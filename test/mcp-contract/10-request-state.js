'use strict';
// MCP completeness M12 (docs/superpowers/specs/2026-11-15-mcp-completeness-design.md,
// section 8), server-free: requestState, which a client carries from an
// input_required answer to its retry (2026-07-28's MRTR). It is the
// client's to send, so the attacker's to write: `v2.<sealed payload>.<mac>`, the
// payload a nonce, an expiry, the pending question's key, the round and
// the earlier rounds' answers; the MAC binds it to the caller, the
// session, the method, the tool and the call's arguments. Single use is
// the server's: a nonce is remembered until its state expires. A state that
// fails any check is refused, with nothing that tells which.
const assert = require('assert');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const rs = require('../../lib/request-state');

const LIB = path.join(__dirname, '..', '..', 'lib');

const MIN = 60 * 1000;

describe('mcp-contract 10: requestState, the shared helper (MCP completeness M12)', () => {
  const key = crypto.randomBytes(32);
  const now = 1800000000000;
  const QUESTION = 'c'.repeat(64);
  const binding = (over = {}) => Object.assign({caller: 'u_AbCdEfGhIjKlMnOpQrStUv', session: '', method: 'tools/call', tool: 'ch_pack_service_act',
    arguments: {name: 'report.txt', n: 1, deep: {b: [1, 2], a: null}}}, over);
  const content = (over = {}) => Object.assign({question: QUESTION, round: 1, callRound: 1, answers: {}}, over);
  // (the payload is sealed, F2-4: read and written here with the module's own seal)
  const payloadOf = (state) => rs.openPayload(key, state.split('.')[1]);
  // a state under the right key whose payload is anything: what only the
  // key's holder could make (a later version, or a bug), still checked
  const forged = (payload, b = binding()) => {
    const p = rs.sealPayload(key, payload);
    return `v2.${p}.${rs.macOf(key, [rs.LABEL, p, b.caller, b.session, b.method, b.tool, rs.argumentsHash(b.arguments)])}`;
  };
  const refused = (state, b = binding(), at = now) => {
    const v = rs.verify(key, state, b, {now: at});
    assert.strictEqual(v.ok, false, JSON.stringify(v));
    // one answer, whatever failed: nothing of the state comes back
    assert.deepStrictEqual(Object.keys(v).sort(), ['ok', 'why']);
    return v;
  };

  describe('a state', () => {
    // F2-4 (the Fable pass over asks): the payload is sealed, not just MACed: a client reads nothing of which
    // question is pending or who asked it (an unlisted part's name, device, service and action)
    it('reads as nothing to its client: the question, its asker and the earlier answers are not in it', () => {
      const state = rs.mint(key, content({answers: {[QUESTION]: {approve: 'the answer'}}}), binding(), {now});
      const body = Buffer.from(state.split('.')[1], 'base64url');
      for (const secret of [QUESTION, 'the answer']) assert.ok(!body.toString('latin1').includes(secret), `${secret} in the clear`);
      assert.throws(() => JSON.parse(body.toString('utf8')), 'no JSON to be read');
    });

    it('its length says nothing of the question\'s key: keys of any length or escaping, the same answers, make states of one length', () => {
      const lengths = ['q', 'q'.repeat(900), '\u4e2d'.repeat(600), '"\\'.repeat(250), '\u0001'.repeat(300)].map((question) => {
        assert.ok(Buffer.byteLength(JSON.stringify(question)) <= 2048, 'within the encoded bound');
        return rs.mint(key, content({question}), binding(), {now}).length;
      });
      assert.deepStrictEqual(new Set(lengths).size, 1, JSON.stringify(lengths));
    });

    it('a question\'s key whose JSON passes 2 KiB is no state of ours: none is made, none verifies', () => {
      assert.throws(() => rs.mint(key, content({question: '\u0001'.repeat(400)}), binding(), {now}), /request-state/);
      refused(forged({n: 'A'.repeat(22), e: now + MIN, q: '\u0001'.repeat(400), r: 1, c: 1, a: {}}));
    });

    it('the largest state it can be asked for (a 1024-character key, 8 KiB of answers) is made within the 16 KiB', () => {
      const answers = {x: 'a'.repeat(rs.MAX_ANSWERS_BYTES - 12)};
      assert.ok(Buffer.byteLength(JSON.stringify(answers)) <= rs.MAX_ANSWERS_BYTES);
      const state = rs.mint(key, content({question: 'q'.repeat(1024), answers}), binding(), {now});
      assert.ok(state.length <= rs.MAX_STATE_BYTES, String(state.length));
      assert.strictEqual(rs.verify(key, state, binding(), {now}).ok, true);
    });

    it('a v1 state (its payload in the clear), even under a right MAC, is refused', () => {
      const clear = Buffer.from(JSON.stringify({n: 'A'.repeat(22), e: now + MIN, q: QUESTION, r: 1, c: 1, a: {}}), 'utf8').toString('base64url');
      const b = binding();
      refused(`v1.${clear}.${rs.macOf(key, [rs.LABEL, clear, b.caller, b.session, b.method, b.tool, rs.argumentsHash(b.arguments)])}`);
      // and a v1 state under its own (/1) label, relabelled v2: the MAC refuses it, before anything is opened
      const relabelled = `v2.${clear}.${rs.macOf(key, ['countinghouse-request-state/1', clear, b.caller, b.session, b.method, b.tool, rs.argumentsHash(b.arguments)])}`;
      refused(relabelled);
      assert.strictEqual(rs.verify(key, relabelled, b, {now}).why, 'mac', 'by the MAC, not the seal');
    });

    it('a version to come (v3) is no state of ours', () => {
      const state = rs.mint(key, content(), binding(), {now});
      refused(`v3.${state.slice(3)}`);
    });

    it('is v2.<sealed payload>.<mac>: a 16-byte nonce, an expiry 5 minutes out, the question, its round, the call\'s round, the earlier answers', () => {
      const state = rs.mint(key, content({round: 2, callRound: 5, answers: {[QUESTION]: {approve: true}}}), binding(), {now});
      assert.match(state, /^v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      const p = payloadOf(state);
      assert.deepStrictEqual(Object.keys(p).sort(), ['a', 'c', 'e', 'n', 'q', 'r']);
      assert.match(p.n, /^[A-Za-z0-9_-]{22}$/);
      assert.strictEqual(Buffer.from(p.n, 'base64url').length, 16);
      assert.strictEqual(p.e, now + 5 * MIN);
      assert.strictEqual(rs.TTL_MS, 5 * MIN);
      assert.deepStrictEqual([p.q, p.r, p.c, p.a], [QUESTION, 2, 5, {[QUESTION]: {approve: true}}]);
      // nothing of the caller, the session or the arguments is in it
      assert.ok(!Buffer.from(state.split('.')[1], 'base64url').toString('utf8').includes('report.txt'));
      assert.notStrictEqual(rs.mint(key, content(), binding(), {now}), rs.mint(key, content(), binding(), {now}), 'a fresh nonce each time');
    });

    it('verifies for the request it was made for, and gives back what it carries', () => {
      const state = rs.mint(key, content({round: 3, callRound: 4, answers: {x: {n: 1}}}), binding(), {now});
      const v = rs.verify(key, state, binding(), {now: now + 4 * MIN});
      assert.deepStrictEqual(v, {ok: true, nonce: payloadOf(state).n, expiresAt: now + 5 * MIN, question: QUESTION, round: 3, callRound: 4, answers: {x: {n: 1}}});
    });

    it('the arguments are bound by their canonical form: key order does not matter, any value does', () => {
      const state = rs.mint(key, content(), binding(), {now});
      assert.strictEqual(rs.verify(key, state, binding({arguments: {deep: {a: null, b: [1, 2]}, n: 1, name: 'report.txt'}}), {now}).ok, true);
      for (const args of [{name: 'report.txt', n: 2, deep: {b: [1, 2], a: null}}, {name: 'report.txt', n: 1, deep: {b: [2, 1], a: null}},
        {name: 'report.txt', n: 1}, {name: 'report.txt', n: 1, deep: {b: [1, 2], a: null}, extra: 1}, {}, null, undefined]) {
        refused(state, binding({arguments: args}));
      }
      assert.match(rs.argumentsHash({b: 1, a: 2}), /^[0-9a-f]{64}$/);
      assert.strictEqual(rs.argumentsHash({b: 1, a: 2}), rs.argumentsHash({a: 2, b: 1}));
      // no arguments and empty arguments are one call
      assert.strictEqual(rs.argumentsHash(undefined), rs.argumentsHash({}));
      assert.strictEqual(rs.argumentsHash(null), rs.argumentsHash({}));
    });

    // my /code-review: JSON.stringify spells -0 as 0 and Infinity as null,
    // and JSON.parse gives both ("-0", "1e999"): a state must not verify
    // for arguments other than the ones it was made for
    it('no two argument values a request can carry are one to the MAC: -0 is not 0, and a number that is not finite binds nothing', () => {
      const of = (text) => JSON.parse(text);
      assert.notStrictEqual(rs.argumentsHash(of('{"n":0}')), rs.argumentsHash(of('{"n":-0}')));
      const state = rs.mint(key, content(), binding({arguments: of('{"n":0}')}), {now});
      refused(state, binding({arguments: of('{"n":-0}')}));
      const withNull = rs.mint(key, content(), binding({arguments: of('{"n":null}')}), {now});
      for (const text of ['{"n":1e999}', '{"n":-1e999}', '{"n":[1e999]}']) {
        assert.throws(() => rs.argumentsHash(of(text)), /request-state/, text);
        refused(withNull, binding({arguments: of(text)}));
        assert.throws(() => rs.mint(key, content(), binding({arguments: of(text)}), {now}), /request-state/);
      }
      // what is not JSON at all binds nothing either
      for (const bad of [{d: new Date(0)}, {m: new Map()}, {b: 1n}, {f: () => 1}, {u: [undefined]}, {n: NaN}]) {
        assert.throws(() => rs.argumentsHash(bad), /request-state/);
      }
      // a key with no value is no key, as JSON has it; strings and nesting are bound exactly
      assert.strictEqual(rs.argumentsHash({a: 1, b: undefined}), rs.argumentsHash({a: 1}));
      assert.notStrictEqual(rs.argumentsHash({a: '1'}), rs.argumentsHash({a: 1}));
      assert.notStrictEqual(rs.argumentsHash({a: [[1], 2]}), rs.argumentsHash({a: [1, [2]]}));
      assert.notStrictEqual(rs.argumentsHash({a: {}}), rs.argumentsHash({a: []}));
      assert.notStrictEqual(rs.argumentsHash(JSON.parse('{"__proto__":{"x":1}}')), rs.argumentsHash({}));
      // arguments nested past any use are refused outright, never by the stack running out
      let deep = {};
      for (let i = 0; i < 200; i++) deep = {d: deep};
      assert.throws(() => rs.argumentsHash(deep), /request-state.*nested/);
      let fine = {};
      for (let i = 0; i < 100; i++) fine = {d: fine};
      assert.match(rs.argumentsHash(fine), /^[0-9a-f]{64}$/);
    });

    it('is good only for its caller, its session, its method and its tool', () => {
      const state = rs.mint(key, content(), binding({session: 'a'.repeat(32)}), {now});
      assert.strictEqual(rs.verify(key, state, binding({session: 'a'.repeat(32)}), {now}).ok, true);
      for (const over of [{caller: 'u_AbCdEfGhIjKlMnOpQrStUw'}, {session: 'b'.repeat(32)}, {session: ''}, {method: 'prompts/get'}, {tool: 'ch_pack_service_other'}]) {
        refused(state, binding(Object.assign({session: 'a'.repeat(32)}, over)));
      }
      // fields cannot be shifted into one another (the MAC is over a JSON array)
      const shifted = rs.mint(key, content(), binding({caller: 'u_a', session: 'bc'}), {now});
      refused(shifted, binding({caller: 'u_ab', session: 'c'}));
    });

    it('is good only under its key', () => {
      const state = rs.mint(key, content(), binding(), {now});
      assert.strictEqual(rs.verify(crypto.randomBytes(32), state, binding(), {now}).ok, false);
    });

    it('expires: good until its expiry, refused from it on', () => {
      const state = rs.mint(key, content(), binding(), {now});
      assert.strictEqual(rs.verify(key, state, binding(), {now: now + 5 * MIN - 1}).ok, true);
      refused(state, binding(), now + 5 * MIN);
      refused(state, binding(), now + 60 * MIN);
    });

    // my /code-review: two servers that share the secret and the store do
    // not share a clock. A state made on one whose clock runs ahead is good
    // on the other within a minute's difference, and a used nonce is
    // remembered that minute past its expiry, so the server that is behind
    // refuses a replay for as long as it still takes the state.
    it('a minute between two servers\' clocks is allowed for: a state from the one ahead verifies; its nonce is remembered a minute past its expiry', async () => {
      assert.strictEqual(rs.CLOCK_SKEW_MS, 60 * 1000);
      const state = rs.mint(key, content(), binding(), {now});
      // verified by a server whose clock is behind the minter's
      assert.strictEqual(rs.verify(key, state, binding(), {now: now - 59 * 1000}).ok, true);
      refused(state, binding(), now - 61 * 1000);
      // consumed: remembered until a minute after it expires, so a server
      // a little behind (it still takes the state at its own 4m59s...) finds it used
      const used = new rs.UsedNonces();
      const v = rs.verify(key, state, binding(), {now});
      assert.strictEqual(await rs.consume(used, v, {now}), true);
      assert.strictEqual(await rs.consume(used, v, {now: now + 5 * MIN + 30 * 1000}), false, 'still remembered past its expiry');
      assert.strictEqual(used.use(v.nonce, v.expiresAt + rs.CLOCK_SKEW_MS, now + 5 * MIN + 59 * 1000), false);
      // and the store is asked to keep it that long
      const asked = [];
      await rs.consume({use: async (n, until) => { asked.push(until); return true; }}, v, {now});
      assert.deepStrictEqual(asked, [v.expiresAt + 60 * 1000]);
    });

    it('anything changed in it is refused, and so is anything that is not one', () => {
      const state = rs.mint(key, content(), binding(), {now});
      const [v, p, m] = state.split('.');
      const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);
      const other = rs.sealPayload(key, Object.assign(payloadOf(state), {r: 2}));
      // (v1, the payload in the clear, is refused: F2-4)
      for (const bad of [`v1.${p}.${m}`, `${p}.${m}`, `${v}.${p}`, `${v}.${p}.${m}.x`, `${v}.${flip(p, 5)}.${m}`, `${v}.${p}.${flip(m, 7)}`, `${v}.${other}.${m}`,
        `${v}.${p}.${m.slice(0, 42)}`, `${v}.${p}.${m}=`, ` ${state}`, `${state}\n`, `${v}.${p}+.${m}`, '', 'v1..', null, undefined, 7, {}, [state]]) {
        refused(bad);
      }
      // base64url's last character carries padding bits: another spelling of the same MAC bytes is not the MAC
      const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const same = last[(last.indexOf(m[42]) ^ 1)];
      assert.ok(Buffer.from(m.slice(0, 42) + same, 'base64url').equals(Buffer.from(m, 'base64url')), 'the same 32 bytes');
      refused(`${v}.${p}.${m.slice(0, 42)}${same}`);
    });

    it('a state over 16 KiB is refused before any work, and none is made', () => {
      const big = `v2.${'A'.repeat(17 * 1024)}.${'A'.repeat(43)}`;
      refused(big);
      // one over the bound under a right MAC (only the key's holder could
      // make it) is refused for its size all the same
      const padded = forged({n: 'A'.repeat(22), e: now + MIN, q: QUESTION, r: 1, c: 1, a: {pad: 'x'.repeat(12 * 1024)}});
      assert.ok(padded.length > rs.MAX_STATE_BYTES && padded.length < 22000, String(padded.length));
      refused(padded);
      // and earlier answers over their 8 KiB, in a state within the 16
      const fat = forged({n: 'A'.repeat(22), e: now + MIN, q: QUESTION, r: 1, c: 1, a: {pad: 'x'.repeat(9 * 1024)}});
      assert.ok(fat.length <= rs.MAX_STATE_BYTES, String(fat.length));
      refused(fat);
      assert.strictEqual(rs.MAX_STATE_BYTES, 16 * 1024);
      // the earlier answers are at most 8 KiB
      assert.throws(() => rs.mint(key, content({answers: {x: {text: 'y'.repeat(8 * 1024)}}}), binding(), {now}), /answers/);
      assert.ok(rs.mint(key, content({answers: {x: {text: 'y'.repeat(7 * 1024)}}}), binding(), {now}).length <= 16 * 1024);
    });

    it('what it is made from is checked: the question, its round, the call\'s round (never under its question\'s), the answers, the binding', () => {
      for (const bad of [{question: ''}, {question: 'x'.repeat(1025)}, {question: 7}, {round: 0}, {round: 1.5}, {round: 17}, {round: '1'}, {answers: null}, {answers: []}, {answers: 'x'},
        {callRound: 0}, {callRound: 1.5}, {callRound: 17}, {callRound: '1'}, {callRound: undefined}, {round: 3, callRound: 2}]) {
        assert.throws(() => rs.mint(key, content(bad), binding(), {now}), /request-state/, JSON.stringify(bad));
      }
      for (const bad of [{caller: ''}, {caller: null}, {session: null}, {method: ''}, {tool: 7}]) {
        assert.throws(() => rs.mint(key, content(), binding(bad), {now}), /request-state/, JSON.stringify(bad));
        // and a retry with such a binding verifies nothing
        refused(rs.mint(key, content(), binding(), {now}), binding(bad));
      }
      assert.throws(() => rs.mint(Buffer.alloc(8), content(), binding(), {now}), /request-state/, 'a short key');
      // each bound of the binding
      for (const bad of [{caller: 'c'.repeat(257)}, {session: 's'.repeat(257)}, {method: 'm'.repeat(129)}, {tool: 't'.repeat(513)}]) {
        assert.throws(() => rs.mint(key, content(), binding(bad), {now}), /request-state/, Object.keys(bad)[0]);
      }
      for (const good of [{caller: 'c'.repeat(256)}, {session: 's'.repeat(256)}, {method: 'm'.repeat(128)}, {tool: 't'.repeat(512)}]) {
        assert.match(rs.mint(key, content(), binding(good), {now}), /^v2\./, Object.keys(good)[0]);
      }
    });

    it('a payload of any other shape is refused, though its MAC is right', () => {
      const good = {n: 'A'.repeat(22), e: now + MIN, q: QUESTION, r: 1, c: 1, a: {}};
      assert.strictEqual(rs.verify(key, forged(good), binding(), {now}).ok, true, 'the control');
      assert.strictEqual(rs.verify(key, forged(Object.assign({}, good, {e: now + 6 * MIN})), binding(), {now}).ok, true, 'the furthest one from a clock a minute ahead');
      for (const bad of [Object.assign({}, good, {x: 1}), (({a, ...rest}) => rest)(good), Object.assign({}, good, {n: 'short'}), Object.assign({}, good, {n: 7}),
        Object.assign({}, good, {e: String(now + MIN)}), Object.assign({}, good, {e: now + MIN + 0.5}),
        // further out than any state is given, the minute between clocks allowed for
        Object.assign({}, good, {e: now + 6 * MIN + 1}),
        Object.assign({}, good, {q: ''}), Object.assign({}, good, {r: 0}), Object.assign({}, good, {r: 17}), Object.assign({}, good, {a: []}), Object.assign({}, good, {a: null}),
        // the call's round: there, 1 to 16, and never under its question's
        (({c, ...rest}) => rest)(good), Object.assign({}, good, {c: 0}), Object.assign({}, good, {c: 17}), Object.assign({}, good, {c: '1'}), Object.assign({}, good, {r: 3, c: 2}),
        [good], 'not json', '"a string"', 'null']) {
        refused(forged(bad));
      }
    });
  });

  describe('single use, the server\'s', () => {
    it('a verified state is consumed once: its nonce is remembered until it expires', async () => {
      const used = new rs.UsedNonces();
      const v = rs.verify(key, rs.mint(key, content(), binding(), {now}), binding(), {now});
      assert.strictEqual(await rs.consume(used, v, {now}), true);
      assert.strictEqual(await rs.consume(used, v, {now}), false, 'a replay');
      assert.strictEqual(await rs.consume(used, v, {now: now + MIN}), false);
      // another state of the same request is its own
      const w = rs.verify(key, rs.mint(key, content(), binding(), {now}), binding(), {now});
      assert.strictEqual(await rs.consume(used, w, {now}), true);
    });

    it('a store that cannot say is never taken as a first use: its rejection is the caller\'s, and only its plain true counts', async () => {
      const v = rs.verify(key, rs.mint(key, content(), binding(), {now}), binding(), {now});
      await assert.rejects(rs.consume({use: async () => { throw Object.assign(new Error('down'), {code: 'NR_CLOSED'}); }}, v, {now}), {code: 'NR_CLOSED'});
      for (const said of ['OK', 1, {}, [], 'true', null, undefined, false]) {
        assert.strictEqual(await rs.consume({use: async () => said}, v, {now}), false, String(said));
      }
      assert.strictEqual(await rs.consume({use: () => true}, v, {now}), true, 'a store that answers at once');
    });

    it('nothing but a verified state is consumed', async () => {
      const used = new rs.UsedNonces();
      for (const bad of [null, undefined, {ok: false, why: 'x'}, {ok: true}, {ok: true, nonce: 'short', expiresAt: now + MIN}, {ok: true, nonce: 'A'.repeat(22), expiresAt: 'soon'},
        // refused by verify, though it names a nonce and a time
        {ok: false, nonce: 'A'.repeat(22), expiresAt: now + MIN}]) {
        assert.strictEqual(await rs.consume(used, bad, {now}), false, JSON.stringify(bad));
      }
      assert.strictEqual(used.size, 0);
    });

    it('the memory of used nonces: each kept until its own expiry, then dropped', () => {
      const used = new rs.UsedNonces();
      assert.strictEqual(used.use('n1', now + MIN, now), true);
      assert.strictEqual(used.use('n2', now + 5 * MIN, now), true);
      assert.strictEqual(used.use('n1', now + MIN, now + 30 * 1000), false);
      assert.strictEqual(used.size, 2);
      // past n1's expiry it is forgotten (its state is refused as expired anyway)
      assert.strictEqual(used.use('n3', now + 6 * MIN, now + 2 * MIN), true);
      assert.strictEqual(used.size, 2, 'n2 and n3');
      assert.strictEqual(used.use('n2', now + 5 * MIN, now + 2 * MIN), false);
      // a nonce already past its expiry is not remembered, and not "first use" either
      assert.strictEqual(used.use('late', now, now + 1), false);
    });

    it('it is bounded, and full it refuses: it never forgets a nonce still good to make room', () => {
      const used = new rs.UsedNonces({max: 3});
      for (const n of ['a', 'b', 'c']) assert.strictEqual(used.use(n, now + MIN, now), true);
      assert.strictEqual(used.use('d', now + MIN, now), false, 'full: refused');
      assert.strictEqual(used.use('a', now + MIN, now), false, 'and a is still remembered');
      // room again once some expire
      assert.strictEqual(used.use('e', now + 3 * MIN, now + MIN), true);
      assert.strictEqual(used.size, 1);
      // an expired one behind a longer-lived one makes room too (they are not always used in the order they expire)
      const two = new rs.UsedNonces({max: 2});
      assert.strictEqual(two.use('long', now + 5 * MIN, now), true);
      assert.strictEqual(two.use('short', now + MIN, now), true);
      assert.strictEqual(two.use('next', now + 5 * MIN, now + 2 * MIN), true, 'short has expired');
      assert.strictEqual(two.use('long', now + 5 * MIN, now + 2 * MIN), false, 'long is still remembered');
    });
  });

  // The key is derived from the identity secret, so every process that
  // shares the secret verifies a state, and a restart strands no dialog.
  // Each case is a child process with its own secret: identity keeps one
  // per process. A test starts up to six, one after another.
  describe('the key, derived from the identity secret', function () {
    const CHILD_MS = 20000;
    this.timeout(6 * CHILD_MS + 10000);
    const SECRET = crypto.randomBytes(32).toString('hex');
    const inChild = (body, {secret = SECRET, init = true} = {}) => {
      const script = `
        const identity = require(${JSON.stringify(path.join(LIB, 'identity'))});
        const rs = require(${JSON.stringify(path.join(LIB, 'request-state'))});
        const out = (v) => process.stdout.write('OUT ' + JSON.stringify(v) + '\\n');
        const run = () => { try { ${body} } catch (e) { out({threw: e.message}); } };
        ${init ? `identity.init({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}}).then(run, (e) => { process.stderr.write(e.message); process.exit(1); });` : 'run();'}`;
      const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: CHILD_MS,
        env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: secret})});
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT '));
      assert.ok(line != null, `no output: ${r.stdout} ${r.stderr}`);
      return JSON.parse(line.slice(4));
    };
    const B = {caller: 'u_AbCdEfGhIjKlMnOpQrStUv', session: '', method: 'tools/call', tool: 't', arguments: {a: 1}};

    it('is HKDF-SHA256 of the secret under a label of its own, 32 bytes: another label, or another secret, another key', () => {
      const got = inChild('out({key: identity.derivedKey("countinghouse-request-state-key/1").toString("hex"), other: identity.derivedKey("some-other-use/1").toString("hex"), mine: rs.key().toString("hex")});');
      const want = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(SECRET, 'hex'), Buffer.alloc(0), 'countinghouse-request-state-key/1', 32)).toString('hex');
      assert.strictEqual(got.key, want);
      assert.strictEqual(got.mine, want, 'request-state\'s own');
      assert.match(got.other, /^[0-9a-f]{64}$/);
      assert.notStrictEqual(got.other, want);
      assert.notStrictEqual(got.key, SECRET, 'never the secret itself');
      const elsewhere = inChild('out({key: rs.key().toString("hex")});', {secret: crypto.randomBytes(32).toString('hex')});
      assert.notStrictEqual(elsewhere.key, want);
    });

    it('each caller has its own copy of the key: one that wipes it after use changes nobody else\'s', () => {
      const got = inChild(`
        const first = rs.key();
        const before = first.toString('hex');
        first.fill(0);
        out({same: rs.key() === first, after: rs.key().toString('hex'), before});`);
      assert.strictEqual(got.same, false);
      assert.strictEqual(got.after, got.before);
      assert.notStrictEqual(got.after, '0'.repeat(64));
    });

    it('follows the secret: loaded again as another one (a test, or the --hardened parent\'s check), the key is that one\'s', () => {
      const OTHER = crypto.randomBytes(32).toString('hex');
      const got = inChild(`
        const first = rs.key().toString('hex');
        process.env.COUNTINGHOUSE_IDENTITY_SECRET = ${JSON.stringify(OTHER)};
        identity.initSync({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}});
        out({first, second: rs.key().toString('hex')});`);
      const of = (secret) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.alloc(0), rs.KEY_LABEL, 32)).toString('hex');
      assert.deepStrictEqual(got, {first: of(SECRET), second: of(OTHER)});
    });

    it('a state made by one process verifies in another that shares the secret, and in none that does not', () => {
      const made = inChild(`out({state: rs.mint(rs.key(), {question: 'q', round: 1, callRound: 1, answers: {}}, ${JSON.stringify(B)})});`);
      assert.match(made.state, /^v2\./);
      const check = `out(rs.verify(rs.key(), ${JSON.stringify(made.state)}, ${JSON.stringify(B)}));`;
      assert.strictEqual(inChild(check).ok, true, 'after a restart, or on another server of the same deployment');
      assert.strictEqual(inChild(check, {secret: crypto.randomBytes(32).toString('hex')}).ok, false);
    });

    it('there is no key before the secret is loaded, none for a label that is not one, and none in a worker', () => {
      assert.match(inChild('out({key: rs.key().toString("hex")});', {init: false}).threw, /not initialized/);
      for (const label of ['""', 'null', '7', '"x".repeat(200)']) assert.match(inChild(`out({key: identity.derivedKey(${label}).toString("hex")});`).threw, /label/);
      const worker = inChild(`
        const {Worker} = require('worker_threads');
        const w = new Worker(${JSON.stringify(`
          const {parentPort} = require('worker_threads');
          try { require(${JSON.stringify(path.join(LIB, 'identity'))}).derivedKey('countinghouse-request-state-key/1'); parentPort.postMessage('a key'); }
          catch (e) { parentPort.postMessage(e.message); }`)}, {eval: true});
        w.on('message', (m) => { out({said: m}); w.terminate(); });`);
      assert.match(worker.said, /main thread only/);
    });
  });

  describe('the mechanics the settings dialog shares', () => {
    it('macOf is an HMAC-SHA256 over one JSON array, base64url: no two lists of fields give the same bytes', () => {
      const m = rs.macOf(key, ['label', 'a', 'bc']);
      assert.match(m, /^[A-Za-z0-9_-]{43}$/);
      assert.strictEqual(m, crypto.createHmac('sha256', key).update(JSON.stringify(['label', 'a', 'bc'])).digest('base64url'));
      assert.notStrictEqual(m, rs.macOf(key, ['label', 'ab', 'c']));
      assert.notStrictEqual(m, rs.macOf(key, ['label', 'a', 'bc', '']));
    });

    it('sameMac compares the canonical strings, in constant time: equal only when the same characters', () => {
      const m = rs.macOf(key, ['x']);
      assert.strictEqual(rs.sameMac(m, m), true);
      assert.strictEqual(rs.sameMac(m, rs.macOf(key, ['y'])), false);
      assert.strictEqual(rs.sameMac(m, m.slice(0, 42)), false);
      assert.strictEqual(rs.sameMac(m, `${m}A`), false);
      for (const bad of [null, undefined, 7, {}, Buffer.from(m)]) assert.strictEqual(rs.sameMac(m, bad), false);
    });

    // The dialog's single use is its server-held staging (a form answered is
    // gone); what it remembers of nonces only makes an answer's text exact:
    // a replay is told "used", a late answer "expired", not "no state of
    // ours". So this memory may forget, oldest first, where UsedNonces never does.
    it('RecentNonces is a short memory: the last ones added, oldest out; it is not what makes anything single use', () => {
      const recent = new rs.RecentNonces(3);
      for (const n of ['a', 'b', 'c']) recent.add(n);
      assert.deepStrictEqual(['a', 'b', 'c', 'd'].map((n) => recent.has(n)), [true, true, true, false]);
      recent.add('d');
      assert.deepStrictEqual(['a', 'b', 'c', 'd'].map((n) => recent.has(n)), [false, true, true, true]);
      assert.strictEqual(recent.size, 3);
      // the same one again takes no second place
      recent.add('d');
      assert.deepStrictEqual(['b', 'c', 'd'].map((n) => recent.has(n)), [true, true, true]);
      assert.strictEqual(new rs.RecentNonces().max, 64);
    });

    it('newNonce is 16 random bytes, base64url', () => {
      const n = rs.newNonce();
      assert.match(n, /^[A-Za-z0-9_-]{22}$/);
      assert.notStrictEqual(n, rs.newNonce());
    });
  });
});
