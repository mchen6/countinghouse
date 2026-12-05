// The validator pool (lib/validator-pool.js; lean worker step 1(b) as the
// reviewer corrected it on #152, 2026-11-13), server-free, with real validator
// workers. JSON Schema validation of a module's schema cannot be bounded by a
// check made beforehand: the reviewer's inputs below pass any such check and
// still take seconds. So:
// - each request has a deadline from when it is queued, and is refused
//   within it while the main thread's event loop keeps time; one still
//   queued is dropped, never validated nor sent on;
// - one queue per module, round-robin, and a module holds at most one of two
//   validators: another module's trivial check stays under 50 ms during a
//   flood;
// - only an output's or a compile's timeout is a strike against the module
//   (a caller can send a slow input); three quarantine it, by name, until an
//   operator loads it again;
// - a module's actions are compiled per action under their own budget: at
//   load (warm), and again in a validator that replaced one; a module of 50
//   actions of 30 properties each (135 KB) compiles at load and answers;
// - a validator that ends refuses its request and is replaced, with a
//   backoff when it keeps happening; an uncloneable value is refused and the
//   queue goes on; a safety check that fails to run refuses the module;
// - the value checked is the structured clone the module's worker receives,
//   and ajv's log lines are bounded and escaped.
const assert = require('assert');
const {sameRef, notSameRef} = require('../helpers/same-ref');

const TIMEOUT_MS = 300;
const COMPILE_MS = 2000;
const SERVICE = 'urn:countinghouse-test:serviceID:s';

describe('module-loading 24: the validator pool', function() {
  this.timeout(120000);
  let ValidatorPool = null;
  let CALL_DEADLINE_MARGIN_MS = null;
  let START_WAIT_LIMIT = null;
  let defaultValidatorWorkers = null;
  let respawnDelay = null;
  let pool = null;
  let names = 0;
  const LOG = require('../../lib/logger');
  let logW = null;
  let logE = null;
  const warned = [];
  const errors = [];
  let workerOptions = null;
  before(() => {
    const options = require('../../lib/cli-options');
    options.setOptions({workerThread: true});
    workerOptions = options.getOptionsForWorker();
    ({ValidatorPool, respawnDelay, defaultValidatorWorkers, CALL_DEADLINE_MARGIN_MS, START_WAIT_LIMIT} = require('../../lib/validator-pool'));
    logW = LOG.W;
    logE = LOG.E;
    LOG.W = (line) => { warned.push(String(line)); return line; };
    LOG.E = (e) => { errors.push(String(e && e.message)); return e; };
    pool = newPool();
    return whenReady(pool);
  });
  after(() => {
    if (pool != null) pool.close();
    LOG.W = logW;
    LOG.E = logE;
    require('../../lib/cli-options').setOptions({workerThread: false});
  });
  const newPool = (opts = {}) => new ValidatorPool(Object.assign({size: 2, timeoutMs: TIMEOUT_MS, compileMs: COMPILE_MS, workerOptions}, opts));
  // Holds the ready message of each of p's validators that `which(slot)`
  // picks: for `ms`, or, with none, until release(). A boot made as long as a
  // test needs, never raced against the host's own.
  function holdReady(p, which, ms) {
    const onMessage = ValidatorPool.prototype.onMessage;
    const waiting = [];
    const held = {count: 0, release() { p.onMessage = onMessage; for (const [slot, msg] of waiting.splice(0)) if (!p.closed) onMessage.call(p, slot, msg); }};
    p.onMessage = function(slot, msg) {
      if (msg == null || msg.type !== 'ready' || !which(slot)) return onMessage.call(this, slot, msg);
      held.count++;
      if (ms == null) return waiting.push([slot, msg]);
      setTimeout(() => { if (!p.closed) onMessage.call(p, slot, msg); }, ms).unref();
    };
    return held;
  }
  async function whenReady(p) {
    for (let waited = 0; !p.slots.every((s) => s.ready) && waited < 30000; waited += 20) await new Promise((r) => setTimeout(r, 20));
  }
  // Ready, and done compiling in the background: every new validator warms
  // every known module before it takes a call (the review of #165).
  // Until `count()` reaches n, with a bound. A stall counts when its
  // validator is replaced (fail), which for a call that started late comes
  // after its answer; until then that validator is busy, and a recently
  // stalling caller takes no last free validator, so its next request would
  // be refused as a wait, never counted (CI at 623831c, r24 here).
  async function counted(count, n) {
    for (let w = 0; count() < n && w < 10000; w += 20) await new Promise((res) => setTimeout(res, 20));
    assert.strictEqual(count(), n);
  }

  async function warmed(p) {
    await whenReady(p);
    for (let w = 0; (p.slots.some((x) => x.background.size > 0) || !(p.spare && p.spare.ready)) && w < 60000; w += 20) await new Promise((r) => setTimeout(r, 20));
  }

  // A module with one action `a` whose input is `input` and output `output`,
  // and `extra` in its schema.json, registered in `p`; -> {key, name}.
  function moduleWith(input, extra = {}, output = {type: 'object'}, p = pool, name = `pool-module-${++names}`) {
    const api = {device: {friendlyName: name, serviceList: {[SERVICE]: {actionList: [{name: 'a', input: {schema: '/s/a/input'}, output: {schema: '/s/a/output'}}]}}}};
    const schema = {$id: '#/', s: {a: {input: input, output: output}}, ...extra};
    const key = `${name}#${names}`;
    p.register(key, name, JSON.stringify(api), JSON.stringify(schema));
    return {key, name};
  }
  const checkIn = (m, input, p = pool) => p.check(m.key, SERVICE, 'a', 'input', {input: input});
  const checkOut = (m, output, p = pool) => p.check(m.key, SERVICE, 'a', 'output', {output: output});
  const codeOf = (answer) => (answer == null ? null : answer[0].code);
  // Whether a check was taken by a validator at once: read in the same turn as the check() that made it (check reaches
  // the pool's dispatch synchronously), so it pins no wait in the queue, by no clock. -> the index of the validator that
  // holds it (of `caller`'s, when given), or -1: queued.
  // Whether every validator is up: ready, not ending or draining, compiling nothing in the background (a replacement
  // still booting or warming its home modules takes no call, nor is it any module's share); and a wait for it,
  // bounded only by the test's own timeout.
  const allUp = (p) => p.slots.every((sl) => sl.ready && !sl.ending && !sl.draining && sl.background.size === 0);
  const untilUp = async (p, cond = () => true) => {
    while (!(allUp(p) && cond())) await new Promise((r) => setTimeout(r, 5));
  };
  const takenAtOnce = (p, key, caller = null) => {
    if ((p.queues.get(key) || []).some((r) => r.done !== true)) return -1;
    return p.slots.findIndex((s) => s.current != null && s.current.done !== true && s.current.key === key &&
      (caller == null || (s.current.meta != null && s.current.meta.caller === caller)));
  };
  // A module whose request stalled a validator waits a one-second cool-down
  // before it gets another (lib/validator-pool.js COOLDOWN_MS).
  const cooled = () => new Promise((r) => setTimeout(r, 1100));

  // Runs `work` while a 10 ms timer on this thread records its worst lateness.
  async function whileTimed(work) {
    let last = Date.now();
    let worst = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      worst = Math.max(worst, now - last - 10);
      last = now;
    }, 10);
    const started = Date.now();
    try {
      const answer = await work();
      return {answer, ms: Date.now() - started, worst};
    } finally {
      clearInterval(timer);
    }
  }

  // uniqueItems over 20000 objects: a loop, not a regular expression, so it
  // always outlasts the deadline (a regular expression may instead overflow
  // a validator's small stack, refused at once as a failed validation).
  const STALL = {type: 'array', uniqueItems: true};
  const STALLING = Array.from({length: 20000}, (_, i) => ({i}));

  const SLOW = [
    ['a pattern with overlapping alternatives', {type: 'string', pattern: '^(\\w|a)+$'}, `${'a'.repeat(40)}!`],
    ['repeated stars', {type: 'string', pattern: '^\\d*\\d*\\d*\\d*$'}, `${'1'.repeat(5000)}x`],
    ['\\s+$ on 50 KB', {type: 'string', pattern: '\\s+$'}, `${' '.repeat(50000)}x`],
    ['uniqueItems over 20000 items', STALL, STALLING]
  ];
  for (const [label, schema, value] of SLOW) {
    it(`${label}: refused within the deadline, the main thread running all along`, async () => {
      const m = moduleWith(schema);
      await warmed(pool);
      const {answer, ms, worst} = await whileTimed(() => checkIn(m, value));
      assert.ok(['VALIDATION_TIMEOUT', 'INPUT_DATA_VALIDATION_FAIL'].includes(codeOf(answer)), JSON.stringify(answer && answer[0].message));
      assert.ok(ms < TIMEOUT_MS + 300, `${ms} ms`);
      assert.ok(worst < 100, `a 10 ms timer was ${worst} ms late`);
      if (codeOf(answer) === 'VALIDATION_TIMEOUT') assert.match(answer[0].message, new RegExp(`^${m.name}/a: its input was not validated within ${TIMEOUT_MS} ms`));
      assert.ok(!answer[0].message.includes('aaaa') && !answer[0].message.includes('1111'), 'never the value');
    });
  }

  it('an input\'s timeout is no strike: any number of slow inputs never quarantine a module', async () => {
    const m = moduleWith(STALL);
    for (let i = 0; i < 4; i++) {
      await warmed(pool);
      assert.strictEqual(codeOf(await checkIn(m, STALLING)), 'VALIDATION_TIMEOUT');
      await cooled();
    }
    assert.strictEqual(pool.isQuarantined(m.name), false);
    await warmed(pool);
    assert.strictEqual(await checkIn(m, [1, 2]), null, 'still validated');
  });

  it('an output\'s timeouts are: three quarantine the module by name, past a restart; an operator\'s load ends it', async () => {
    const m = moduleWith({type: 'object'}, {}, STALL);
    for (let i = 0; i < 3; i++) {
      await warmed(pool);
      assert.strictEqual(codeOf(await checkOut(m, STALLING)), 'VALIDATION_TIMEOUT');
      await counted(() => (pool.strikes.get(m.name) || []).length, i + 1);
      await cooled();
    }
    // the third strike counts when its validator is replaced: waited for
    for (let w = 0; !pool.isQuarantined(m.name) && w < 10000; w += 20) await new Promise((res) => setTimeout(res, 20));
    assert.ok(pool.isQuarantined(m.name));
    assert.ok(errors.some((l) => l.includes(`${m.name}: quarantined after 3`)), errors.join('\n'));
    // at once, never sent: answered before the next turn of the event loop, nothing posted to a validator
    const sent = pool.stats.sent;
    let answered = null;
    const refusedNow = checkIn(m, {}).then((a) => { answered = a; });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(codeOf(answered), 'VALIDATION_QUARANTINED', 'not answered at once');
    assert.strictEqual(pool.stats.sent, sent, 'sent to a validator');
    await refusedNow;
    // a supervisor's restart: the same name, a new key
    pool.forget(m.key);
    const restarted = moduleWith({type: 'object'}, {}, STALL, pool, m.name);
    assert.strictEqual(codeOf(await checkIn(restarted, {})), 'VALIDATION_QUARANTINED', 'kept by name');
    pool.clearQuarantine(m.name);
    assert.strictEqual(await checkIn(restarted, {}), null, 'an operator\'s load ends it');
  });

  it('fairness: during a flood of one module\'s slow inputs, another module\'s trivial check is taken by a validator at once and served; a request timed out in the queue is never sent', async () => {
    await warmed(pool);
    const flood = moduleWith(STALL);
    const quiet = moduleWith({type: 'object', properties: {n: {type: 'integer'}}});
    assert.strictEqual(await checkIn(quiet, {n: 1}), null);   // compiled in one validator
    // and in the others, in the background: what is measured is the flood's
    // effect, not a validator's first compile of the quiet module (52 ms in
    // r15 at 5231143)
    await warmed(pool);
    const sentBefore = pool.stats.sent;
    const flooded = Array.from({length: 20}, () => checkIn(flood, STALLING));
    await new Promise((r) => setTimeout(r, 30));
    const timings = [];
    let answers;
    try {
      for (let i = 0; i < 5; i++) {
        // (every validator up: one the flood's stall replaced, booting, takes no call; the flood's share counts it)
        await untilUp(pool);
        const started = Date.now();
        const answer = checkIn(quiet, {n: i});
        assert.ok(takenAtOnce(pool, quiet.key) >= 0, `the quiet module's check ${i} queued behind the flood`);
        assert.strictEqual(await answer, null);
        timings.push(Date.now() - started);
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      // (on a failure too: the shared pool left as the next case expects it)
      answers = await Promise.all(flooded);
      await cooled();
    }
    // (how long they took is the host's, not the pool's: printed, never asserted)
    if (process.env.CH_POOL_NUMBERS === '1') console.log(`fairness: the quiet module's checks took ${timings.join(', ')} ms`);
    assert.ok(answers.every((a) => codeOf(a) === 'VALIDATION_TIMEOUT'));
    const floodSent = pool.stats.sent - sentBefore - 5;
    assert.ok(floodSent <= 2, `only the flood's running requests were sent to a validator (${floodSent} of 20)`);
  });

  // A start delayed until `ms` of the request's budget are left (as a long
  // wait in the queue leaves it), whatever the clock: deterministic.
  const startLate = (p, ms) => {
    const start = p.start;
    p.start = function(slot, req) {
      req.deadlineAt = Date.now() + ms;
      return start.call(this, slot, req);
    };
    return () => { p.start = start; };
  };

  it('a module that has not stalled a validator: its request is started however little of its budget is left (a load\'s check after the validators boot, an innocent call)', async () => {
    const p = newPool();
    try {
      const m = moduleWith({type: 'object'}, {}, {type: 'object'}, p);
      await warmed(p);
      const restore = startLate(p, 40);   // 40 ms of 300: under a quarter
      try {
        assert.strictEqual(await checkIn(m, {}, p), null);
        assert.strictEqual(await p.safety(m.key), null, 'a load-time check too');
      } finally {
        restore();
      }
    } finally {
      p.close();
    }
  });

  // The review of #165 (HIGH 1 and 2, MED 4): an input's stall is held
  // against its caller only; a module's share counts the validators that are
  // up; one caller has one validation in flight; a replacement starts at once and
  // warms off the call path; a call never waits past its own deadline.
  it('a load\'s safety check and warm compile wait for the validators to boot: their budget runs from when one starts them', async () => {
    // a fresh pool, asked at once (its workers still booting), with a
    // budget shorter than a boot: each boot held past its own (its ready
    // message) for longer than the file's compile budget, so the budget
    // never races the host's load
    const p = newPool({compileMs: COMPILE_MS});
    const held = holdReady(p, () => true, COMPILE_MS + 500);
    try {
      const m = moduleWith({type: 'object'}, {}, {type: 'object'}, p);
      assert.strictEqual(await p.safety(m.key), null);
      assert.strictEqual(await p.warm(m.key), null);
      assert.ok(held.count >= 1, 'a boot was held past the budget');
    } finally {
      p.close();
    }
  });

  describe('callers, floods and replacements', () => {
    const checkFrom = (p, m, input, caller) => p.check(m.key, SERVICE, 'a', 'input', {input: input}, caller);
    const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };
    // A stall counts when its validator is replaced: a call refused first as a
    // late start runs on to its full budget. Waits for the caller's block.
    const blocked = async (p, caller, m) => {
      for (let w = 0; !p.callerBlocked.has(`${caller}\n${m.name}`) && w < 5000; w += 20) await new Promise((res) => setTimeout(res, 20));
    };

    // The reviewer's repro: one slow input a second to module B from one
    // caller. Its stalls are held against that caller, and no one else is
    // refused for them. With three validators B always has one beside the
    // attacker's. With two (the default on 2 CPUs) a module holds one at a
    // time, so another caller of B can wait out the attacker's first three
    // stalls, before the attacker is throttled, and never after.
    for (const [size, mayFail] of [[3, 0], [2, 3]]) {
      it(`one slow input a second to module B from one caller (${size} validators): another caller's 15 calls to B pass${mayFail ? `, but for at most ${mayFail} beside the attacker's first stalls` : ''}`, async () => {
        const p = newPool({size: size});
        try {
          const b = moduleWith({type: 'object', properties: {s: {type: 'string', pattern: '^(\\w|a)+$'}}}, {}, {type: 'object'}, p);
          await warmed(p);
          const attack = [];
          const answers = [];
          for (let i = 0; i < 15; i++) {
            if (i % 5 === 0) attack.push(checkFrom(p, b, {s: `${'a'.repeat(30)}!`}, 'u_attacker'));
            answers.push(codeOf(await checkFrom(p, b, {s: 'abc'}, 'u_legit')));
            await new Promise((r) => setTimeout(r, 200));
          }
          await Promise.all(attack);
          assert.ok(!answers.includes('VALIDATION_CALLER_THROTTLED'), JSON.stringify(answers));
          assert.ok(answers.filter((c) => c != null).length <= mayFail, JSON.stringify(answers));
          assert.deepStrictEqual(answers.slice(11), [null, null, null, null], 'once the attacker is throttled, none');
        } finally {
          p.close();
        }
      });
    }

    it('an input\'s stall replaces the validator and nothing else: no cool-down, no late-start refusal for the module', async () => {
      const p = newPool();
      try {
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        await warmed(p);
        assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, 'u_a')), 'VALIDATION_TIMEOUT');
        // judged once the stall has been dealt with (the validator replaced,
        // which may come after the answer), not before it could have been
        await warmed(p);
        assert.strictEqual(p.cooldown.has(m.key), false);
        assert.strictEqual(p.stalledAt.has(m.key), false);
        const t = Date.now();
        assert.strictEqual(await checkFrom(p, m, [1, 2], 'u_b'), null);
        assert.ok(Date.now() - t < 200, `${Date.now() - t} ms`);
      } finally {
        p.close();
      }
    });

    it('a caller whose inputs stall 3 times in 5 minutes is refused VALIDATION_CALLER_THROTTLED for its calls to that module; no one else is', async () => {
      const p = newPool();
      try {
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        const other = moduleWith({type: 'object'}, {}, {type: 'object'}, p);
        await warmed(p);
        for (let i = 0; i < 3; i++) {
          assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, 'u_flood')), 'VALIDATION_TIMEOUT');
          await counted(() => (p.callerStalls.get(`u_flood\n${m.name}`) || []).length, i + 1);
          await warmed(p);
        }
        await blocked(p, 'u_flood', m);
        const throttled = await checkFrom(p, m, [1], 'u_flood');
        assert.strictEqual(codeOf(throttled), 'VALIDATION_CALLER_THROTTLED');
        assert.match(throttled[0].message, new RegExp(`^${m.name}/a: this caller's inputs to the module kept missing the validation deadline \\(3 in 5 minutes\\), so its calls to the module are refused for \\d+ s`));
        assert.ok(!/u_flood/.test(throttled[0].message), 'never the caller id');
        assert.strictEqual(await checkFrom(p, m, [1], 'u_someone'), null, 'another caller');
        assert.strictEqual(await checkFrom(p, other, {}, 'u_flood'), null, 'the same caller, another module');
        assert.strictEqual(p.isQuarantined(m.name), false, 'no strike against the module');
      } finally {
        p.close();
      }
    });

    // B-valsess (the Fable pass of 11-17): in a shared runtime every session
    // is the one local user's, one caller id; the per-caller key is the
    // caller and its session there (lib/sessions.js validationCallerOf), so
    // one session's stalling inputs throttle that session alone. Elsewhere
    // (HTTP: a client could pick new session ids; --stdio: one session) it
    // stays the caller id.
    it('in a shared runtime, session A\'s inputs stalling 3 times throttle session A on the module; session B of the same caller is not throttled', async () => {
      const sessions = require('../../lib/sessions');
      const p = newPool();
      // (shared mode alone: attach would wire hooks no reset undoes, for the
      // files after this one in the folder's process)
      sessions.sharedForTests(true);
      try {
        const A = sessions.validationCallerOf('u_local', 's-a');
        const B = sessions.validationCallerOf('u_local', 's-b');
        assert.notStrictEqual(A, B);
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        await warmed(p);
        for (let i = 0; i < 3; i++) {
          assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, A)), 'VALIDATION_TIMEOUT');
          await counted(() => (p.callerStalls.get(`${A}\n${m.name}`) || []).length, i + 1);
          await warmed(p);
        }
        await blocked(p, A, m);
        assert.strictEqual(codeOf(await checkFrom(p, m, [1], A)), 'VALIDATION_CALLER_THROTTLED', 'session A');
        assert.strictEqual(await checkFrom(p, m, [1], B), null, 'session B, the same caller');
        // its end takes its entries with it (sessions.close: forgetSession)
        p.forgetSession('s-a');
        assert.ok(![...p.callerStalls.keys(), ...p.callerBlocked.keys(), ...p.callerStalledAt.keys()].some((k) => k.startsWith(A)), 'session A\'s entries gone');
        assert.strictEqual(await checkFrom(p, m, [1], A), null, 'session A\'s key is free again');
      } finally {
        sessions.sharedForTests(false);
        p.close();
      }
    });

    it('outside a shared runtime the per-caller key is the caller id, whatever session a call names (HTTP: never a way out of a throttle)', () => {
      const sessions = require('../../lib/sessions');
      sessions.resetForTests();
      assert.strictEqual(sessions.validationCallerOf('u_x', 's-a'), 'u_x');
      assert.strictEqual(sessions.validationCallerOf('u_x', null), 'u_x');
      assert.strictEqual(sessions.validationCallerOf(null, 's-a'), null);
    });

    // (a static pin: the places a validation's caller is taken -- every
    // call, routed hop and job run through sendCounted, each with its own
    // session; a direct peer-channel hop; prompts/get's arguments -- take it
    // through validationCallerOf with the call's session)
    it('every validation\'s caller is keyed through validationCallerOf with its session: sendCounted (its three sends), the peer hop, prompts/get', () => {
      const fs = require('fs');
      const path = require('path');
      const lib = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', 'lib', ...p), 'utf8');
      const dm = lib('device-manager.js');
      assert.match(dm, /const caller = \(message != null && typeof\(message\.caller\) === 'string'\) \? sessionsLib\(\)\.validationCallerOf\(message\.caller, session\) : null;/);
      assert.strictEqual((dm.match(/\bsendCounted\(/g) || []).length, 4, 'its definition and three sends');
      // each send's session: the hop's token's, the job run's, the call's
      for (const tail of [/\}, tokenEntry\.session, \(\) => this\.deadline, settingsDM\);/, /\}, runSession, \(fullMs != null\)/, /\}, this\.sessionId, \(\) => this\.deadline, settingsDM\);/]) assert.match(dm, tail);
      assert.match(lib('peer-channel-broker.js'), /const caller = sessionsLib\(\)\.validationCallerOf\(deviceManagerLib\(\)\.hopCallerOf\(entry\.callerWM, tokenEntry\.billingKey\), tokenEntry\.session\);/);
      const gw = lib('mcp', 'gateway.js');
      assert.match(gw, /promptsLib\.checkArguments\(entry, args, sessionsLib\(\)\.validationCallerOf\(caller, session\)\)/);
      assert.strictEqual((gw.match(/checkArguments\(/g) || []).length, 1, 'one prompts/get check');
      // nothing else hands the pool a caller
      for (const f of ['module-spec.js', 'mcp/prompts.js']) assert.ok(!/callerIdOf\(|hopCallerOf\(/.test(lib(...f.split('/'))), f);
    });

    // the review of #321: a prompts/get's arguments are an input like a
    // call's. Before, their stalls were never counted, so one caller could
    // cost a replaced validator on every request, braked by the rate limit
    // alone.
    it('a prompts/get whose arguments stall 3 times in 5 minutes: that caller is refused VALIDATION_CALLER_THROTTLED; no one else is', async () => {
      const p = newPool();
      try {
        const name = `pool-module-${++names}`;
        const api = {device: {friendlyName: name, serviceList: {[SERVICE]: {actionList: [{name: 'a', input: {schema: '/s/a/input'}}]}},
          promptList: [{name: 'slow', arguments: {schema: '/prompts/slow'}, messages: [{role: 'user', text: 'x'}]}]}};
        const schema = {$id: '#/', s: {a: {input: {type: 'object'}}}, prompts: {slow: {type: 'object', properties: {x: STALL}}}};
        const m = {key: `${name}#${names}`, name};
        p.register(m.key, name, JSON.stringify(api), JSON.stringify(schema));
        await warmed(p);
        assert.ok((await p.prompts(m.key)).prompts != null, 'derived at load');
        const stalls = () => (p.callerStalls.get(`u_prompt\n${name}`) || []).length;
        // a validator that has not derived the prompts yet may run out of
        // the deadline deriving: that is no stall of the caller's, so try on
        for (let tries = 0; stalls() < 3 && tries < 10; tries++) {
          const before = stalls();
          const answer = await p.promptArgs(m.key, 'slow', {x: STALLING}, 'u_prompt');
          assert.ok(answer != null && answer.timeout != null, JSON.stringify(answer).slice(0, 200));
          assert.strictEqual(answer.timeout.code, 'VALIDATION_TIMEOUT');
          for (let w = 0; stalls() === before && w < 3000; w += 20) await new Promise((res) => setTimeout(res, 20));
          await warmed(p);
        }
        assert.strictEqual(stalls(), 3, 'each stall held against the caller');
        await blocked(p, 'u_prompt', m);
        const throttled = await p.promptArgs(m.key, 'slow', {x: [1]}, 'u_prompt');
        assert.ok(Array.isArray(throttled), JSON.stringify(throttled));
        assert.strictEqual(codeOf(throttled), 'VALIDATION_CALLER_THROTTLED');
        assert.deepStrictEqual(await p.promptArgs(m.key, 'slow', {x: [1]}, 'u_someone'), {errors: null}, 'another caller');
        assert.strictEqual(p.isQuarantined(name), false, 'no strike against the module');
      } finally {
        p.close();
      }
    });

    it('the stall window slides across a block: once a block ends, the next stall within 5 minutes blocks the caller again', async () => {
      // a block of 2 s: long enough that a loaded machine reaches the check
      // inside it, short enough to wait out
      const p = newPool({callerCooldownMs: 2000});
      try {
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        await warmed(p);
        for (let i = 0; i < 3; i++) {
          assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, 'u_flood')), 'VALIDATION_TIMEOUT');
          await counted(() => (p.callerStalls.get(`u_flood\n${m.name}`) || []).length, i + 1);
          await warmed(p);
        }
        await blocked(p, 'u_flood', m);
        assert.strictEqual(codeOf(await checkFrom(p, m, [1], 'u_flood')), 'VALIDATION_CALLER_THROTTLED');
        await new Promise((r) => setTimeout(r, 2100));
        await warmed(p);
        assert.strictEqual(await checkFrom(p, m, [1], 'u_flood'), null, 'the block has ended');
        // a recently stalling caller takes no last free validator: both free
        await warmed(p);
        assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, 'u_flood')), 'VALIDATION_TIMEOUT');
        // the stall counts when its validator is replaced (a call refused
        // first as a late start runs on to its full budget)
        await blocked(p, 'u_flood', m);
        await warmed(p);
        assert.strictEqual(codeOf(await checkFrom(p, m, [1], 'u_flood')), 'VALIDATION_CALLER_THROTTLED', 'its fourth stall in the window blocks it again');
      } finally {
        p.close();
      }
    });

    it('one caller has one validation in flight across the pool: five slow inputs at once are sent one at a time', async () => {
      const p = newPool({size: 3});
      try {
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        await warmed(p);
        const sent = p.stats.sent;
        const five = Array.from({length: 5}, () => checkFrom(p, m, STALLING, 'u_one'));
        await new Promise((r) => setTimeout(r, 100));
        assert.strictEqual(p.stats.sent - sent, 1, 'only one in flight');
        await Promise.all(five);
      } finally {
        p.close();
      }
    });

    // (one caller has one check in flight: this flood never takes more than one validator; what keeps another free for B
    // is that a caller whose input stalled lately takes neither the pool's last free validator nor its module's last
    // share, its validator being replaced meanwhile: the case below takes every validator but the reserve)
    it('one caller\'s slow inputs to module A, one after another for 3 s: every check of another caller\'s module B is taken by a validator at once, and none refused', async () => {
      const p = newPool();
      try {
        const flooded = moduleWith(STALL, {}, {type: 'object'}, p);
        const b = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
        await warmed(p);
        let flooding = true;
        const yieldNow = () => new Promise((r) => setImmediate(r));
        const flood = (async () => { while (flooding) { await checkFrom(p, flooded, STALLING, 'u_flood'); await yieldNow(); } })();
        const times = [];
        const codes = [];
        const queued = [];
        const started = Date.now();
        while (Date.now() - started < 3000) {
          const t = Date.now();
          const answer = checkFrom(p, b, {n: 1}, 'u_b');
          if (takenAtOnce(p, b.key) < 0) queued.push(codes.length);
          codes.push(codeOf(await answer));
          times.push(Date.now() - t);
          await new Promise((r) => setTimeout(r, 20));
        }
        flooding = false;
        await flood;
        // (how long they took is the host's, not the pool's: printed, never asserted)
        if (process.env.CH_POOL_NUMBERS === '1') console.log(`one flooded: B ${codes.filter((c) => c != null).length}/${codes.length} refused, ${queued.length} queued, p90 ${p90(times)} ms`);
        assert.deepStrictEqual(codes.filter((c) => c != null), []);
        assert.deepStrictEqual(queued, [], `of ${codes.length} checks of B, these queued`);
      } finally {
        p.close();
      }
    });

    // A flood in parallel: as many slow inputs to module A in flight as the pool lets one module hold (its share: every
    // validator up but one, the reserve), more queued behind them, each from a caller of its own (so no caller's
    // stall or limit holds any back). Each round waits until A holds its whole share, read from the pool, then checks
    // B in that same turn: whatever the host's speed, B finds the reserve.
    for (const size of [2, 3]) {
      it(`module A flooded in parallel to its whole share (${size} validators): every check of module B is taken by the reserve at once, and none refused`, async () => {
        const p = newPool({size: size});
        let flooding = true;
        let floods = [];
        try {
          const a = moduleWith(STALL, {}, {type: 'object'}, p);
          const b = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
          await warmed(p);
          let n = 0;
          floods = Array.from({length: p.slots.length + 2}, async () => {
            while (flooding) await checkFrom(p, a, STALLING, `u_flood${n++}`);
          });
          const up = (sl) => sl.ready && !sl.ending && !sl.draining;
          const heldByA = () => p.slots.filter((sl) => up(sl) && sl.current != null && sl.current.done !== true && sl.current.key === a.key).length;
          const queuedA = () => (p.queues.get(a.key) || []).filter((r) => r.done !== true).length;
          for (let round = 0; round < 3; round++) {
            // (a wait for the pool's state, never a bound on it: every validator up, A's cool-downs after its stalls
            // passed, A holding its share with more queued)
            await untilUp(p, () => heldByA() >= p.perModuleNow() && queuedA() > 0);
            const share = p.perModuleNow();
            assert.strictEqual(p.slots.filter(up).length, size, 'every validator up');
            const answer = checkFrom(p, b, {n: round}, `u_b${round}`);
            const at = takenAtOnce(p, b.key);
            assert.ok(at >= 0, `round ${round}: B queued, A holding ${heldByA()} validators, its share ${share}, of ${size}`);
            assert.strictEqual(share, size - 1, 'a share of every validator up but one');
            assert.strictEqual(codeOf(await answer), null, `round ${round}: B refused`);
          }
        } finally {
          flooding = false;
          await Promise.allSettled(floods);
          p.close();
        }
      });
    }

    // A module's share counts only the validators a check can be sent to: one still compiling in the background (a
    // replacement warming its home modules) takes no call, so it is no share of any module's. With it counted, module A
    // could hold every validator a check can go to while that compile runs, and module B's check would wait for it.
    it('a validator compiling in the background is no part of a module\'s share: A holds all but one of the others, and B is taken at once', async () => {
      const p = newPool({size: 3});
      const answers = [];
      let warming = null;
      try {
        const a = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
        const b = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
        await warmed(p);
        // (every check post held: A's stay under way, and what is asserted is only where each check goes, in the turn
        // of its check(), by no clock)
        for (const sl of p.slots) {
          const real = sl.worker.postMessage.bind(sl.worker);
          sl.worker.postMessage = (msg, ...rest) => (msg != null && msg.type === 'check' ? undefined : real(msg, ...rest));
        }
        // (one validator compiling in the background, as a replacement warming its home modules is)
        warming = p.slots[2];
        warming.background.set('held-compile', {key: a.key, actionId: 'held', warmup: false});
        assert.strictEqual(p.slots.filter((sl) => p.servable(sl)).length, 2, 'two validators a check can go to');
        for (const who of ['u_a1', 'u_a2']) answers.push(checkFrom(p, a, {n: 1}, who));
        const heldByA = p.slots.filter((sl) => sl.current != null && sl.current.key === a.key).length;
        answers.push(checkFrom(p, b, {n: 1}, 'u_b'));
        const at = takenAtOnce(p, b.key);
        assert.ok(at >= 0 && p.slots[at] !== warming, `B queued: A holding ${heldByA} of the 2 validators a check can go to, its share ${p.perModuleNow()}`);
        assert.deepStrictEqual([heldByA, p.perModuleNow()], [1, 1], 'A\'s share: all but one of the validators a check can go to');
        // (the compile ends as one in the background does, its answer serving the queue: A's share is two again, and its
        // second check is taken by the validator that compiled)
        warming.background.delete('held-compile');
        p.dispatch();
        const a2 = p.slots.findIndex((sl) => sl.current != null && sl.current.key === a.key && sl.current.meta != null && sl.current.meta.caller === 'u_a2');
        assert.ok(a2 >= 0 && p.slots[a2] === warming, `A's second check taken once the compile ended: ${a2}`);
        assert.strictEqual(p.perModuleNow(), 2);
      } finally {
        if (warming != null) warming.background.delete('held-compile');
        p.close();
        await Promise.allSettled(answers);
      }
    });

    // Two floods keep two validators busy flat out; B's needs a CPU of its
    // own beside them (on 2 CPUs it is starved of CPU, not of a validator).
    const enoughCpus = require('os').cpus().length >= 4;
    (enoughCpus ? it : it.skip)('two modules flooded by two callers for 3 s (three validators, 4 CPUs or more): under 1% of B\'s calls refused', async () => {
      const p = newPool({size: 3});
      try {
        const f1 = moduleWith(STALL, {}, {type: 'object'}, p);
        const f2 = moduleWith(STALL, {}, {type: 'object'}, p);
        const b = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
        await warmed(p);
        let flooding = true;
        const yieldNow = () => new Promise((r) => setImmediate(r));
        const floods = [[f1, 'u_flood1'], [f2, 'u_flood2']].map(([m, who]) => (async () => { while (flooding) { await checkFrom(p, m, STALLING, who); await yieldNow(); } })());
        let calls = 0;
        let refused = 0;
        const started = Date.now();
        while (Date.now() - started < 3000) {
          calls += 1;
          if (codeOf(await checkFrom(p, b, {n: 1}, 'u_b')) != null) refused += 1;
          await new Promise((r) => setTimeout(r, 20));
        }
        flooding = false;
        await Promise.all(floods);
        if (process.env.CH_POOL_NUMBERS === '1') console.log(`two flooded: B ${refused}/${calls} refused`);
        assert.ok(refused / calls < 0.01, `${refused} of ${calls} refused`);
      } finally {
        p.close();
      }
    });

    it('a module\'s own output stall still cools the module down, and a late request of its is refused unstarted', async () => {
      const p = newPool();
      try {
        const m = moduleWith({type: 'object'}, {}, STALL, p);
        await warmed(p);
        // a module loaded after the validators started: its first call
        // compiles the action on the call path, so one passing call first
        assert.strictEqual(await checkOut(m, [1], p), null);
        assert.strictEqual(codeOf(await checkOut(m, STALLING, p)), 'VALIDATION_TIMEOUT');
        // A call that started late is answered at its own deadline, as a wait;
        // its validator is given a full budget before it counts as stalled,
        // and only then is the module cooled down (lib/validator-pool.js
        // onDeadline, fail). So the cool-down is waited for, with a bound:
        // CI's test (24) and (24.15.0) at 623831c.
        for (let w = 0; !(p.cooldown.has(m.key) && p.stalledAt.has(m.key)) && w < 10000; w += 20) await new Promise((res) => setTimeout(res, 20));
        assert.ok(p.cooldown.has(m.key) && p.stalledAt.has(m.key));
        await cooled();
        await warmed(p);
        const sent = p.stats.sent;
        const restore = startLate(p, 40);
        try {
          assert.strictEqual(codeOf(await checkOut(m, STALLING, p)), 'VALIDATION_TIMEOUT');
        } finally {
          restore();
        }
        assert.strictEqual(p.stats.sent, sent, 'never sent to a validator');
      } finally {
        p.close();
      }
    });

    it('a replacement starts at once; only workers that end before they are ready back off', async () => {
      const p = newPool();
      try {
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        await warmed(p);
        assert.strictEqual(codeOf(await checkFrom(p, m, STALLING, 'u_a')), 'VALIDATION_TIMEOUT');
        assert.strictEqual(p.startFailures, 0);
        const t = Date.now();
        await warmed(p);
        assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms to a full, ready pool`);
      } finally {
        p.close();
      }
      assert.deepStrictEqual([1, 2, 3, 4, 10].map(respawnDelay), [0, 100, 200, 400, 5000]);
    });

    // A long-idle runtime's refusals: a validator replaced, and the spare that
    // took its place had never compiled the slot's modules, so a call's first
    // check there spent its whole deadline compiling. A compile is the
    // runtime's own wait: for a call with a deadline of its own (every call
    // sendCounted sends), it runs under the compile budget, bounded by that
    // deadline, and the check then has its own deadline. A slow compile is
    // injected: its worker's compile posts held back (holdPosts), so no
    // machine is too fast for the case under test.
    const PLAIN = {type: 'object', properties: {n: {type: 'integer'}}};
    const ACTION = `${SERVICE}\na`;
    const compiledIn = (slot, m) => { const c = slot.compiled.get(m.key); return c === 'all' || (c != null && c.has(ACTION)); };
    // a call's check, with its call's own deadline far off
    const callCheck = (p, m, input, caller, notAfter = Date.now() + 120000) => p.check(m.key, SERVICE, 'a', 'input', {input: input}, caller, notAfter);
    // its worker's posts of `type` held back `ms` (null: never sent), the rest as they are
    const holdPosts = (slot, type, ms) => {
      const real = slot.worker.postMessage.bind(slot.worker);
      slot.worker.postMessage = (msg, ...rest) => {
        if (msg == null || msg.type !== type) return real(msg, ...rest);
        if (ms != null) setTimeout(() => real(msg, ...rest), ms);
        return undefined;
      };
    };
    const SLOW = 2 * TIMEOUT_MS;
    // until a validator of `p` runs a request in `phase`, with a bound (never a fixed sleep)
    const underWay = async (p, phase) => {
      const seen = () => p.slots.some((x) => x != null && x.current != null && x.current.phase === phase);
      for (let w = 0; !seen() && w < 10000; w += 5) await new Promise((r) => setTimeout(r, 5));
      assert.ok(seen(), `a request in ${phase} under way`);
    };
    const noMarks = (p, m, caller) => assert.deepStrictEqual([(p.strikes.get(m.name) || []).length, (p.callerStalls.get(`${caller}\n${m.name}`) || []).length], [0, 0], 'no strike, no caller stall');

    it('a call whose action is not compiled where it lands waits for that compile under the compile budget, then has its own deadline: served, no strike, no caller stall; after a replacement, the same where it lands', async () => {
      // one validator and its spare: which one compiled what is known
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const staller = moduleWith(STALL, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(staller.key), null);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', SLOW);
        assert.ok(!compiledIn(p.slots[0], m), 'not compiled where it lands: the call compiles it');
        let t = Date.now();
        assert.strictEqual(await callCheck(p, m, {n: 1}, 'u_a'), null, 'served once compiled');
        assert.ok(Date.now() - t >= SLOW, 'it waited for its compile, past its own deadline');
        assert.ok(compiledIn(p.slots[0], m));
        noMarks(p, m, 'u_a');
        // the validator replaced: the spare takes its place at once and warms
        // nothing (homes), so m's first call there compiles its action, and is
        // served all the same
        errors.length = 0;
        assert.strictEqual(codeOf(await checkFrom(p, staller, STALLING, 'u_b')), 'VALIDATION_TIMEOUT');
        await counted(() => p.respawns.length, 1);
        // (the stall's log line: its validator's idle time and how long the check ran, numbers only; a check that
        // started a moment after it was queued is refused as a wait, and its validator judged on a full budget after)
        assert.ok(errors.some((e) => new RegExp(`^validator: ${staller.name}/a: input not validated: (its deadline|its wait in the queue) \\(${TIMEOUT_MS} ms\\); its validator idle \\d+ s before it, checking \\d+ ms$`).test(e)), JSON.stringify(errors));
        await warmed(p);
        assert.ok(!compiledIn(p.slots[0], m), 'the spare in its place never compiled it');
        holdPosts(p.slots[0], 'compile', SLOW);
        t = Date.now();
        assert.strictEqual(await callCheck(p, m, {n: 1}, 'u_c'), null, 'served where it landed');
        assert.ok(Date.now() - t >= SLOW);
        assert.ok(compiledIn(p.slots[0], m));
        noMarks(p, m, 'u_c');
      } finally {
        p.close();
      }
    });

    it('a check whose call names no deadline compiles within its own deadline, as before: refused with no strike, the compile going on in the background', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', SLOW);
        errors.length = 0;
        assert.strictEqual(codeOf(await checkFrom(p, m, {n: 1}, 'u_a')), 'VALIDATION_TIMEOUT');
        assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: input not validated: its action still compiling (${TIMEOUT_MS} ms); its validator idle `)), JSON.stringify(errors));
        assert.strictEqual((p.strikes.get(m.name) || []).length, 0);
        await warmed(p);
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null, 'served once the compile is done');
      } finally {
        p.close();
      }
    });

    it('a compile past its budget: refused in the existing words, naming the compile budget, with no strike and no caller stall', async () => {
      const p = newPool({size: 1, compileMs: 200});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 3 * 200);
        errors.length = 0;
        const answer = await callCheck(p, m, {n: 1}, 'u_a');
        assert.strictEqual(codeOf(answer), 'VALIDATION_TIMEOUT');
        assert.strictEqual(answer[0].message, `${m.name}/a: its input was not validated within 200 ms, so the call was refused`);
        noMarks(p, m, 'u_a');
        assert.ok(errors.some((e) => new RegExp(`^validator: ${m.name}/a: input not validated: its action still compiling \\(200 ms\\); its validator idle \\d+ s before it, compiling \\d+ ms$`).test(e)), JSON.stringify(errors));
      } finally {
        p.close();
      }
    });

    it('a call\'s own deadline bounds a compile: its check is let go just after it, never sent to a validator to check, with no strike and no caller stall', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 1000);
        errors.length = 0;
        const sent = p.stats.sent;
        const notAfter = Date.now() + 150;
        assert.strictEqual(codeOf(await callCheck(p, m, {n: 1}, 'u_a', notAfter)), 'VALIDATION_TIMEOUT');
        assert.ok(Date.now() >= notAfter, 'never before the call\'s own deadline');
        assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: input not validated: its call's own deadline (`)), JSON.stringify(errors));
        // the compile goes on in the background; the check is never sent
        await warmed(p);
        assert.strictEqual(p.stats.sent, sent, 'never checked for a call past its deadline');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a call\'s own deadline read through a getter: a tightening is read at the check\'s next step, and it is let go, never sent', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 1000);
        errors.length = 0;
        let deadline = Date.now() + 60000;
        const sent = p.stats.sent;
        const answer = p.check(m.key, SERVICE, 'a', 'input', {input: {n: 1}}, 'u_a', () => deadline);
        deadline = Date.now() + 100;
        assert.strictEqual(codeOf(await answer), 'VALIDATION_TIMEOUT');
        assert.strictEqual(p.stats.sent, sent, 'never sent');
        assert.ok(Date.now() >= deadline);
        assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: input not validated: its call's own deadline (`)), JSON.stringify(errors));
      } finally {
        p.close();
      }
    });

    // A compile's request holds its caller's one validation in flight and its
    // module's share: a request queued behind it waits until that compile's
    // end (the Fable high on the compile budget, its important 1)
    it('a sibling queued behind its caller\'s compile waits for it, then is served (two calls of one caller after a replacement)', async () => {
      const p = newPool({size: 2, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        for (const slot of p.slots) holdPosts(slot, 'compile', 3 * TIMEOUT_MS);
        const [x, y] = await Promise.all([callCheck(p, m, {n: 1}, 'u_a'), callCheck(p, m, {n: 2}, 'u_a')]);
        assert.deepStrictEqual([x, y], [null, null], 'both served');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a running call\'s output check queued behind another call\'s compile of its caller is served, after its handler ran', async () => {
      const p = newPool({size: 2, compileMs: 30000});
      try {
        await warmed(p);
        const done = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(done.key), null);
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        for (const slot of p.slots) holdPosts(slot, 'compile', 3 * TIMEOUT_MS);
        // call X's input compiling; then call Z's output (its handler has run), the same caller
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'compile');
        const z = p.check(done.key, SERVICE, 'a', 'output', {output: {}}, 'u_a', Date.now() + 120000);
        assert.deepStrictEqual(await Promise.all([x, z]), [null, null], 'Z\'s output served, never refused for X\'s compile');
      } finally {
        p.close();
      }
    });

    // `f` run under a clock that moves a millisecond at every reading (restored whatever `f` meets): a bound taken from two
    // readings is off by one every time
    const stepped = (f) => {
      const realNow = Date.now;
      let tick = realNow();
      Date.now = () => ++tick;
      try { return f(); } finally { Date.now = realNow; }
    };
    // a request's timer armed again from the real clock, after a stepped run set it from a clock ahead of it
    const realTimer = (p, q) => {
      clearTimeout(q.timer);
      q.timer = setTimeout(() => p.onDeadline(q), Math.max(0, q.deadlineAt - Date.now()));
    };

    it('a sibling held behind a caller\'s compile, its call\'s own deadline before that compile\'s end: its bound is that deadline exactly, never a moment past it', async () => {
      const {CALL_DEADLINE_MARGIN_MS} = require('../../lib/validator-pool');
      const p = newPool({size: 1, compileMs: 2 * TIMEOUT_MS});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 3000);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'compile');
        const xq = p.slots[0].current;
        // (its call's deadline before the compile's end, taken from that end as the pool set it: never a clock reading
        // here, which a loaded host could put past it)
        const notAfter = xq.deadlineAt - CALL_DEADLINE_MARGIN_MS - 100;
        assert.ok(notAfter > Date.now(), 'the call\'s deadline still ahead');
        const y = callCheck(p, m, {n: 2}, 'u_a', notAfter);
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        clearTimeout(yq.timer);
        stepped(() => p.onDeadline(yq));
        assert.ok(yq.moved === true && yq.heldBy === xq, 'held behind the compile, its bound moved');
        assert.strictEqual(yq.deadlineAt, notAfter + CALL_DEADLINE_MARGIN_MS, 'its call\'s deadline exactly');
        realTimer(p, yq);
        assert.deepStrictEqual((await Promise.all([x, y])).map(codeOf), ['VALIDATION_TIMEOUT', 'VALIDATION_TIMEOUT']);
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a compile for a call whose own deadline comes before the compile budget\'s end, and the requests released behind a compile: each bound is that deadline exactly, never a moment past it', async () => {
      const {CALL_DEADLINE_MARGIN_MS} = require('../../lib/validator-pool');
      const p = newPool({size: 1, compileMs: 2 * TIMEOUT_MS});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 3000);
        // (the compile's bound, set as the validator takes the call, is the call's deadline)
        const notAfter = Date.now() + TIMEOUT_MS;
        const x = stepped(() => callCheck(p, m, {n: 1}, 'u_a', notAfter));
        const xq = p.slots[0].current;
        assert.ok(xq != null && xq.phase === 'compile', 'compiling for x');
        assert.strictEqual(xq.deadlineAt, notAfter + CALL_DEADLINE_MARGIN_MS, 'the compile\'s bound: x\'s call\'s deadline exactly');
        realTimer(p, xq);
        // (a request held behind it, released from it with its own call's deadline the nearer: that deadline exactly)
        const yAfter = Date.now() + TIMEOUT_MS;
        const y = callCheck(p, m, {n: 2}, 'u_a', yAfter);
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        clearTimeout(yq.timer);
        yq.heldBy = xq;
        stepped(() => p.releaseHeld(xq));
        assert.strictEqual(yq.deadlineAt, yAfter + CALL_DEADLINE_MARGIN_MS, 'released: its call\'s deadline exactly');
        realTimer(p, yq);
        assert.deepStrictEqual((await Promise.all([x, y])).map(codeOf), ['VALIDATION_TIMEOUT', 'VALIDATION_TIMEOUT']);
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a caller\'s compile that overruns its budget: its sibling still waiting is refused at that compile\'s end, never later', async () => {
      // (the compile budget over the check's deadline: the sibling's bound is moved to the compile's end)
      const p = newPool({size: 1, compileMs: 2 * TIMEOUT_MS});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 3000);
        errors.length = 0;
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'compile');
        // (the compile's own end, as the pool set it: the bound is judged against it, never a clock reading here)
        const xq = p.slots[0].current;
        const compileEnd = xq.deadlineAt;
        const y = callCheck(p, m, {n: 2}, 'u_a');
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        assert.ok(yq != null, 'y queued');
        // (its own queue bound, as the pool armed it, before it is run here)
        assert.ok(yq.timer != null && yq.queueBoundMs === TIMEOUT_MS && yq.deadlineAt === yq.queuedAt + TIMEOUT_MS, 'its own bound armed');
        // (its own bound run here, under a clock that moves a millisecond at every reading: a moved bound read from two
        // readings would land past the compile's end every time)
        clearTimeout(yq.timer);
        stepped(() => p.onDeadline(yq));
        assert.ok(yq.moved === true && yq.heldBy === xq, 'held behind the compile, its bound moved');
        assert.strictEqual(yq.deadlineAt, compileEnd, 'moved to the compile\'s end exactly, never a moment past it');
        realTimer(p, yq);
        assert.deepStrictEqual((await Promise.all([x, y])).map(codeOf), ['VALIDATION_TIMEOUT', 'VALIDATION_TIMEOUT']);
        const waited = errors.map((e) => e.match(new RegExp(`^validator: ${m.name}/a: input not validated: its wait in the queue \\((\\d+) ms\\)`))).find((x) => x != null);
        assert.ok(waited != null, JSON.stringify(errors));
        const shown = JSON.stringify({logged: Number(waited[1]), queuedAt: yq.queuedAt, deadlineAt: yq.deadlineAt, compileEnd});
        assert.ok(yq.moved === true && yq.deadlineAt > yq.queuedAt + TIMEOUT_MS, `its bound moved past its own check's deadline: ${shown}`);
        assert.strictEqual(Number(waited[1]), yq.deadlineAt - yq.queuedAt, `the bound it was refused at is the one logged: ${shown}`);
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a sibling held behind a compile that ends near its budget has time for that compile\'s check and its own: served', async () => {
      // the compile ends just inside its budget, and each check is held back: the sibling's moved bound (the
      // compile's end) passes before the first check is answered
      const p = newPool({size: 1, compileMs: 2 * TIMEOUT_MS});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 2 * TIMEOUT_MS - 100);
        holdPosts(p.slots[0], 'check', 200);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'compile');
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a request whose bound was moved for a compile, started on a warm validator, has its own deadline there: its stall judged at it', async () => {
      const p = newPool({size: 2, compileMs: 30000});
      try {
        await warmed(p);
        const {homeIndex} = require('../../lib/validator-pool');
        const homedAt = (home) => { for (let i = 0; i < 10000; i++) { const n = `moved-${names}-${home}-${i}`; if (homeIndex(n, 2) === home) return n; } throw new Error('no name'); };
        const cold = moduleWith(PLAIN, {}, {type: 'object'}, p, homedAt(0));
        const staller = moduleWith(STALL, {}, {type: 'object'}, p, homedAt(1));
        assert.strictEqual(await p.warm(staller.key), null);
        await warmed(p);
        holdPosts(p.slots[0], 'compile', 60000);
        // the caller's first call compiles (held); its second, a stalling input, waits behind it, its bound moved
        const x = callCheck(p, cold, {n: 1}, 'u_a');
        await underWay(p, 'compile');
        const y = callCheck(p, staller, STALLING, 'u_a');
        const moved = () => [...p.queues.values()].some((q) => q.some((r) => r.moved === true));
        for (let w = 0; !moved() && w < 10000; w += 5) await new Promise((r) => setTimeout(r, 5));
        assert.ok(moved(), 'its bound moved to the compile\'s end');
        // the compiling validator ends: the second call starts on its module's warm home, and stalls there
        p.slots[0].worker.terminate();
        await x;
        assert.strictEqual(codeOf(await y), 'VALIDATION_TIMEOUT');
        // judged at its own deadline, never the compile's end (30 s away)
        await counted(() => (p.callerStalls.get(`u_a\n${staller.name}`) || []).length, 1);
      } finally {
        p.close();
      }
    });

    it('a caller whose input stalled lately, held off its module\'s last share while another caller compiles it, waits for that compile, then is served', async () => {
      const p = newPool({size: 3, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        for (const slot of p.slots) holdPosts(slot, 'compile', 3 * TIMEOUT_MS);
        const x = callCheck(p, m, {n: 1}, 'u_b');
        await underWay(p, 'compile');
        // (its stall a moment ago, as the pool records one: it takes no module's last share)
        p.callerStalledAt.set('u_a', Date.now());
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served');
      } finally {
        p.close();
      }
    });

    it('a compile holds a queued request only through its own part in the counts', () => {
      const p = newPool({size: 3});
      try {
        const now = Date.now();
        const c = {phase: 'compile', timedFromSend: true, key: 'M#1', meta: {caller: 'u_x'}, deadlineAt: now + 30000};
        const r = {kind: 'check', key: 'M#1', meta: {caller: 'u_a', notAfter: now + 60000}};
        const share = p.perModuleNow();
        // r's caller at its limit with another of its own validations, r's module under its share: not c's hold
        p.callerBusy.set('u_a', p.perCaller);
        p.busy.set('M#1', share - 1);
        assert.strictEqual(p.holdsBy(c, r, 2, now), false);
        // r's module's share full, c in it: c's hold
        p.busy.set('M#1', share);
        assert.strictEqual(p.holdsBy(c, r, 2, now), true);
        // the same caller at its limit, c one of its validations: c's hold
        p.busy.set('M#1', 0);
        assert.strictEqual(p.holdsBy(Object.assign({}, c, {key: 'N#1', meta: {caller: 'u_a'}}), r, 2, now), true);
        // another module of another caller: never
        p.busy.set('M#1', share);
        assert.strictEqual(p.holdsBy(Object.assign({}, c, {key: 'N#1'}), r, 2, now), false);
      } finally {
        p.close();
      }
    });

    it('a request waiting out its call\'s deadline when the pool closes is answered', async () => {
      const p = newPool({size: 1});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        // its call's deadline just past: refused a moment after it, unless the pool closes first
        const answer = p.check(m.key, SERVICE, 'a', 'input', {input: {n: 1}}, 'u_a', Date.now() - 10);
        assert.strictEqual(p.lettingGo.size, 1);
        p.close();
        const got = await Promise.race([answer, new Promise((r) => setTimeout(() => r('unanswered'), 2000))]);
        assert.strictEqual(codeOf(got), 'VALIDATION_TIMEOUT');
      } finally {
        p.close();
      }
    });

    // The deadline's other branches (its important 2)
    it('a stalling input with its call\'s deadline near: let go at the deadline, its caller\'s stall counted only after a full budget', async () => {
      const p = newPool({size: 1});
      try {
        await warmed(p);
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        errors.length = 0;
        const stalls = () => (p.callerStalls.get(`u_a\n${m.name}`) || []).length;
        const notAfter = Date.now() + 100;
        assert.strictEqual(codeOf(await callCheck(p, m, STALLING, 'u_a', notAfter)), 'VALIDATION_TIMEOUT');
        assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: input not validated: its call's own deadline (`)), JSON.stringify(errors));
        assert.strictEqual(stalls(), 0, 'not yet: judged on a full budget of its own');
        await counted(stalls, 1);
      } finally {
        p.close();
      }
    });

    it('a stalling input after its compile is refused as its deadline, with one caller stall', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(STALL, {}, {type: 'object'}, p);
        holdPosts(p.slots[0], 'compile', 100);
        errors.length = 0;
        assert.strictEqual(codeOf(await callCheck(p, m, STALLING, 'u_a')), 'VALIDATION_TIMEOUT');
        await counted(() => (p.callerStalls.get(`u_a\n${m.name}`) || []).length, 1);
        assert.ok(errors.some((e) => new RegExp(`^validator: ${m.name}/a: input not validated: its deadline \\(${TIMEOUT_MS} ms\\); its validator idle \\d+ s before it, checking \\d+ ms$`).test(e)), JSON.stringify(errors));
        assert.strictEqual((p.strikes.get(m.name) || []).length, 0);
      } finally {
        p.close();
      }
    });

    it('a check still queued at its call\'s own deadline is let go there, never sent', async () => {
      const p = newPool({size: 1});
      try {
        await warmed(p);
        const staller = moduleWith(STALL, {}, {type: 'object'}, p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        for (const x of [staller, m]) assert.strictEqual(await p.warm(x.key), null);
        await warmed(p);
        errors.length = 0;
        const stalled = checkFrom(p, staller, STALLING, 'u_b');
        await underWay(p, 'run');
        const sent = p.stats.sent;
        assert.strictEqual(codeOf(await callCheck(p, m, {n: 1}, 'u_a', Date.now() + 100)), 'VALIDATION_TIMEOUT');
        assert.ok(errors.some((e) => new RegExp(`^validator: ${m.name}/a: input not validated: its call's own deadline \\(\\d+ ms\\); it waited \\d+ ms in the queue$`).test(e)), JSON.stringify(errors));
        assert.strictEqual(p.stats.sent, sent, 'never sent');
        await stalled;
      } finally {
        p.close();
      }
    });

    // A validator idle a minute or more may have been paged out (a long-idle
    // runtime's first check took seconds): it is warmed up with a fixed check
    // of its own before a request a client waits on, off that request's own
    // deadline. The idle time is set here, as a clock would have moved it.
    const idleFor = (slot, ms) => { slot.lastActiveAt = Date.now() - ms; };
    // its worker's warm-up posts held back `ms` (null: never sent)
    const holdWarmups = (slot, ms) => holdPosts(slot, 'warmup', ms);
    // A request warming up its validator holds it: the warm-up is its own (its `current`, never background work), so
    // that validator is in its module's share and in what the module holds against it, and the reserve stays.
    it('a module whose check is warming up a validator holds it: its second check waits, and another module\'s takes the last one', async () => {
      const p = newPool({size: 2});
      const answers = [];
      try {
        await warmed(p);
        const a = moduleWith(PLAIN, {}, {type: 'object'}, p);
        const b = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.deepStrictEqual([await p.warm(a.key), await p.warm(b.key)], [null, null]);
        await warmed(p);
        // (both validators idle a minute, their warm-ups never answered: A's first check stays warming up)
        for (const sl of p.slots) { idleFor(sl, 61000); holdWarmups(sl, null); }
        answers.push(checkFrom(p, a, {n: 1}, 'u_a1'));
        const warming = p.slots.find((sl) => sl.current != null && sl.current.key === a.key);
        assert.ok(warming != null && warming.current.phase === 'warmup' && warming.background.size === 0, 'A\'s check warming up its validator, as its own');
        answers.push(checkFrom(p, a, {n: 2}, 'u_a2'));
        assert.strictEqual(takenAtOnce(p, a.key, 'u_a2'), -1, `A's second check took the last validator: its share ${p.perModuleNow()}, A on ${p.busy.get(a.key)} validators`);
        answers.push(checkFrom(p, b, {n: 1}, 'u_b'));
        const at = takenAtOnce(p, b.key);
        assert.ok(at >= 0 && p.slots[at] !== warming, 'B taken by the reserve at once');
      } finally {
        p.close();
        await Promise.allSettled(answers);
      }
    });

    it('a validator idle a minute or more is warmed up first, off the request\'s own deadline; one idle less is not, nor one that just compiled in the background', async () => {
      const p = newPool({size: 1});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const slot = p.slots[0];
        const w = p.stats.warmups;
        idleFor(slot, 61000);
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null);
        assert.strictEqual(p.stats.warmups, w + 1, 'warmed up after a minute idle');
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null);
        idleFor(slot, 59000);
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null);
        assert.strictEqual(p.stats.warmups, w + 1, 'not again while busy, nor under a minute idle');
        // off its own deadline: a warm-up that takes twice the check's deadline, and the check is served
        holdWarmups(slot, 2 * TIMEOUT_MS);
        idleFor(slot, 61000);
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null, 'served: the warm-up is not on its clock');
        assert.strictEqual(p.stats.warmups, w + 2);
        // a background compile is activity: no warm-up after one
        const m2 = moduleWith(PLAIN, {}, {type: 'object'}, p);
        idleFor(slot, 61000);
        p.backgroundWarm(slot, m2.key);
        assert.strictEqual(slot.background.size, 1);
        await warmed(p);
        assert.strictEqual(await checkFrom(p, m2, {n: 1}, 'u_a'), null);
        assert.strictEqual(p.stats.warmups, w + 2, 'none after a background compile');
      } finally {
        p.close();
      }
    });

    it('a warm-up past the compile budget is the runtime\'s fault: the validator replaced, no strike, no caller stall, and the request served by another', async () => {
      const p = newPool({size: 2, compileMs: 300});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        errors.length = 0;
        const respawns = p.respawns.length;
        assert.strictEqual(await checkFrom(p, m, {n: 1}, 'u_a'), null, 'served by another validator');
        assert.strictEqual(p.respawns.length, respawns + 1, 'the cold one replaced');
        assert.ok(!p.slots.includes(home));
        assert.deepStrictEqual([(p.strikes.get(m.name) || []).length, (p.callerStalls.get(`u_a\n${m.name}`) || []).length], [0, 0]);
        assert.ok(errors.some((e) => e === `validator: ${m.name}/a: its validator, idle 61 s, did not warm up within 300 ms; the validator is replaced and the request served by another`), JSON.stringify(errors));
      } finally {
        p.close();
      }
    });

    it('a sibling queued behind its caller\'s warm-up waits for it, then is served', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const slot = p.slots[0];
        holdWarmups(slot, 3 * TIMEOUT_MS);
        idleFor(slot, 61000);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a warm-up past its budget: the requests held behind it have their time from then, and are served', async () => {
      const p = newPool({size: 1, compileMs: 2 * TIMEOUT_MS});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        holdWarmups(p.slots[0], null);
        idleFor(p.slots[0], 61000);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served once the cold validator was replaced');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a warm-up past its budget, its request compiling next where it is served: the requests held behind it have their time from that compile\'s end', async () => {
      // the warm-up overruns its budget; its request then compiles on the spare that takes the place, and the compile and
      // its check together outlast two check deadlines from the overrun: the sibling held behind them is still served
      const p = newPool({size: 1, compileMs: 2000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        holdWarmups(p.slots[0], null);
        holdPosts(p.spare, 'compile', 2 * TIMEOUT_MS - 50);
        holdPosts(p.spare, 'check', TIMEOUT_MS - 100);
        idleFor(p.slots[0], 61000);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a warm-up\'s overrun and the bound of a request held behind it, due at the same moment: the overrun first, once, so the held request has its time from then', async () => {
      // the two timers fire in either order; here the held request's first. The warm-up's own timer is left armed: run early
      // from the held request's, the overrun clears it, so it never runs a second time
      const BUDGET = 1500;
      const p = newPool({size: 1, compileMs: BUDGET});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        holdWarmups(p.slots[0], null);
        idleFor(p.slots[0], 61000);
        const calls = {requeueWarm: 0, fail: 0, finish: new Map()};
        for (const name of ['requeueWarm', 'fail']) {
          const real = p[name].bind(p);
          p[name] = (...args) => { calls[name]++; return real(...args); };
        }
        const finish = p.finish.bind(p);
        p.finish = (req, ...args) => { calls.finish.set(req, (calls.finish.get(req) || 0) + 1); return finish(req, ...args); };
        // (every run of a request's deadline, its timers' included: they call it through the pool)
        const onDeadline = p.onDeadline.bind(p);
        const deadlines = new Map();
        p.onDeadline = (req) => { deadlines.set(req, (deadlines.get(req) || 0) + 1); return onDeadline(req); };
        const respawns = p.respawns.length;
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        const xq = p.slots[0].current;
        const y = callCheck(p, m, {n: 2}, 'u_a');
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        // (held behind the warm-up: its bound moved to the warm-up's end)
        clearTimeout(yq.timer);
        p.onDeadline(yq);
        assert.ok(yq.heldBy === xq, 'held behind the warm-up');
        // (both due now; the held request's timer first; the warm-up's own timer still armed, due at its budget)
        xq.deadlineAt = Date.now();
        yq.deadlineAt = xq.deadlineAt;
        clearTimeout(yq.timer);
        p.onDeadline(yq);
        assert.deepStrictEqual(await Promise.all([x, y]), [null, null], 'both served once the cold validator was replaced');
        // (past the warm-up's own timer: it never ran again)
        await new Promise((r) => setTimeout(r, xq.warmStartedAt + BUDGET + 200 - Date.now()));
        assert.strictEqual(deadlines.get(xq), 1, 'the warm-up\'s deadline ran once, from the held request\'s');
        assert.deepStrictEqual([calls.requeueWarm, calls.fail, p.respawns.length - respawns], [1, 1, 1], 'one overrun, one replacement');
        assert.deepStrictEqual([calls.finish.get(xq), calls.finish.get(yq)], [1, 1], 'each answered once');
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    // Validators started from here on come up only when the test says: each one's 'ready' is held (gated), and its
    // warm-ups never return. -> {up(slot, {idle}): let a held one come up (idle: its validator idle a minute since),
    // started: the slots started, in order}
    const gatedStarts = (p) => {
      const held = new Map();
      const started = [];
      const onMessage = p.onMessage.bind(p);
      p.onMessage = (slot, msg) => {
        if (msg != null && msg.type === 'ready' && started.includes(slot) && !held.has(slot)) { held.set(slot, msg); return undefined; }
        return onMessage(slot, msg);
      };
      const spawn = p.spawn.bind(p);
      p.spawn = (...args) => {
        const slot = spawn(...args);
        assert.ok(slot.worker != null, 'started at once');
        holdWarmups(slot, null);
        started.push(slot);
        return slot;
      };
      const up = async (slot, {idle = false} = {}) => {
        for (let w = 0; !held.has(slot) && w < 10000; w += 5) await new Promise((r) => setTimeout(r, 5));
        assert.ok(held.has(slot), 'its worker started');
        const dispatch = p.dispatch;
        p.dispatch = () => undefined;
        try { onMessage(slot, held.get(slot)); } finally { p.dispatch = dispatch; }
        if (idle) idleFor(slot, 61000);
        p.dispatch();
      };
      return {up, started};
    };
    // A request's answer: its code, words and when it came
    const timed = (q) => q.then((a) => ({code: codeOf(a), words: a == null ? null : String(a[0].message), at: Date.now()}));

    it('warm-ups that overrun again and again, on every validator that takes the place: the requests held behind them are answered by their call\'s own deadline, never past it', async () => {
      // the place's validator and the spare idle a minute, their warm-ups never returning; every validator started after
      // them never comes up. A validator idle a minute warms up once: a started one is active from its start, a
      // replacement's background compile is activity, so the design gives two warm-ups here, the place's and the spare's
      const p = newPool({size: 1, compileMs: 400});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        for (const slot of [p.slots[0], p.spare]) { holdWarmups(slot, null); idleFor(slot, 61000); }
        const {started} = gatedStarts(p);
        const before = {warmups: p.stats.warmups, respawns: p.respawns.length};
        const notAfter = Date.now() + 2500;
        const x = timed(callCheck(p, m, {n: 1}, 'u_a', notAfter));
        await underWay(p, 'warmup');
        const xq = p.slots[0].current;
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        const [ax, ay] = await Promise.all([x, y]);
        const shown = JSON.stringify({notAfter, ax, ay, warmups: p.stats.warmups - before.warmups, respawns: p.respawns.length - before.respawns, started: started.length});
        // the bound first: each answered by its call's own deadline (let go a moment after it), never past it. y, held
        // behind x's warm-ups, waits for the start as x does: on a check's budget it would come early (a start's own
        // bound, four compile budgets, ends past the call's deadline here)
        for (const [name, r, q] of [['x', ax, xq], ['y', ay, yq]]) {
          assert.strictEqual(r.code, 'VALIDATION_TIMEOUT', `${name}: ${shown}`);
          assert.ok(r.at >= notAfter, `${name} never answered before its call's deadline: ${shown}`);
          // (refused as cut by its call's own deadline: the time its call had left when it was queued, never a check's,
          // a compile's or a start's bound)
          assert.ok(r.words.includes(`within ${notAfter - q.queuedAt} ms`), `${name} answered at its call's deadline: ${shown}`);
          // (and by the pool's own state, never the clock: its last bound armed no later than a moment after that deadline)
          assert.ok(q.deadlineAt <= notAfter + CALL_DEADLINE_MARGIN_MS, `${name}'s last bound past its call's deadline and the margin: ${q.deadlineAt - notAfter} ms: ${shown}`);
        }
        assert.deepStrictEqual([p.stats.warmups - before.warmups, p.respawns.length - before.respawns], [2, 2], `two warm-ups, each overrun, each validator replaced: ${shown}`);
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('both the place\'s validator and the spare past their warm-ups\' budget: the wait for a new one to start is the runtime\'s, under the call\'s own deadline, and the requests are served', async () => {
      const p = newPool({size: 1, compileMs: 400});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        for (const slot of [p.slots[0], p.spare]) { holdWarmups(slot, null); idleFor(slot, 61000); }
        const {up, started} = gatedStarts(p);
        const notAfter = Date.now() + 20000;
        const x = timed(callCheck(p, m, {n: 1}, 'u_a', notAfter));
        await underWay(p, 'warmup');
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        // (both overrun: the spare started at the first, then the replacement at the second)
        for (let w = 0; started.length < 2 && w < 10000; w += 5) await new Promise((r) => setTimeout(r, 5));
        assert.strictEqual(started.length, 2);
        // (the replacement comes up past a check's budget, within the call's deadline: each waits for it, its check's
        // bound run out)
        let waiting = [];
        await until(() => { waiting = [...p.queues.values()].flat(); return waiting.length === 2 && waiting.every((q) => q.freshWait === 'waiting'); }, 'both wait for the start');
        const shownWaits = JSON.stringify(waiting.map((q) => ({freshWait: q.freshWait, toNotAfter: q.deadlineAt - notAfter})));
        assert.strictEqual(waiting.length, 2, `both wait: ${shownWaits}`);
        for (const q of waiting) assert.ok(q.freshWait === 'waiting' && q.deadlineAt > Date.now() && q.deadlineAt < notAfter, `waiting for the start, under a start's own bound: ${shownWaits}`);
        await up(started[1]);
        const releasedAt = Date.now();
        const [ax, ay] = await Promise.all([x, y]);
        const shown = JSON.stringify({releasedAt, notAfter, ax, ay});
        assert.deepStrictEqual([ax.code, ay.code], [null, null], `both served: ${shown}`);
        // served as the validator came up, never left to their long timers, which are cleared
        for (const r of [ax, ay]) assert.ok(r.at - releasedAt < 1000, `served as it came up: ${shown}`);
        assert.deepStrictEqual(waiting.map((q) => q.freshWait), [false, false], 'the mark ends when a validator takes it');
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    // the place's validator and the spare idle a minute, their warm-ups never returning, and every validator started
    // after them held until the test says (x first, its two warm-ups overrun) -> {p, m, x, xq, started, up}
    const twoOverruns = async (opts, notAfter) => {
      const p = newPool(Object.assign({size: 1}, opts));
      await warmed(p);
      const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
      assert.strictEqual(await p.warm(m.key), null);
      await warmed(p);
      for (const slot of [p.slots[0], p.spare]) { holdWarmups(slot, null); idleFor(slot, 61000); }
      const {up, started} = gatedStarts(p);
      const first = p.slots[0];
      const x = timed(callCheck(p, m, {n: 1}, 'u_a', notAfter));
      await underWay(p, 'warmup');
      const xq = first.current;
      return {p, m, x, xq, first, started, up};
    };
    // until f(), with a bound (never a fixed sleep)
    const until = async (f, what, ms = 5000) => {
      for (let w = 0; !f() && w < ms; w += 5) await new Promise((r) => setTimeout(r, 5));
      assert.ok(f(), what);
    };

    it('a request of the caller\'s queued during the spare\'s warm-up, its own bound still to come when that overruns, waits for the start too, and is served', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, first, started, up} = await twoOverruns({compileMs: 600}, notAfter);
      try {
        // (the spare took the place: x warms up there, and y comes)
        await until(() => p.slots[0] !== first && xq.slot === p.slots[0] && xq.phase === 'warmup', 'x warms up on the spare');
        // (the two timers run here, in this order, so no window of the clock decides it: the spare's warm-up overruns while
        // y's own bound is still to come, so y is never held behind it; then y's bound runs out)
        clearTimeout(xq.timer);
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        assert.ok(yq != null && yq.heldBy == null, 'y queued, not held');
        clearTimeout(yq.timer);
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        assert.ok(xq.phase === 'queued' && !yq.done && yq.heldBy == null, 'the spare\'s warm-up overran, y still queued and not held');
        // (its own bound passed with no validator up: it waits for the start, or, without that, is refused)
        let early = null;
        y.then((a) => { early = a; });
        yq.deadlineAt = Date.now();
        p.onDeadline(yq);
        await until(() => yq.freshWait === 'waiting' || early != null, 'y waits, or is answered');
        assert.strictEqual(early, null, `y waits for the start, never refused at its check's bound: ${JSON.stringify(early)}`);
        assert.ok(yq.deadlineAt < notAfter, 'under a start\'s own bound');
        await until(() => started.length >= 2, 'the replacement started');
        await up(started[1]);
        const [ax, ay] = await Promise.all([x, y]);
        assert.deepStrictEqual([ax.code, ay.code], [null, null], `both served: ${JSON.stringify({ax, ay})}`);
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    // A request a warm-up's overrun sent back has its own bound from then (requeueWarm). When a validator comes up before
    // that bound runs out, the time the start took is still the runtime's own wait, never the check's: started, the
    // request has its own deadline from its start. (The two moments are forced here, in this order, so no window of the
    // clock decides it: the replacement up, the request started on it and its check under way, and only then the bound
    // it was sent back with runs out. A start as quick as that bound, and a check that ends after it, is the host's
    // timing that ordering stands for.)
    it('a request a warm-up\'s overrun sent back, a validator up before its own bound runs out: started there, its check has its own deadline, never what the start left of that bound', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, first, started, up} = await twoOverruns({compileMs: 600}, notAfter);
      let requeueBound = null;
      try {
        await until(() => p.slots[0] !== first && xq.slot === p.slots[0] && xq.phase === 'warmup', 'x warms up on the spare');
        // (the spare's warm-up overruns now: x sent back, with its own bound from now)
        clearTimeout(xq.timer);
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        assert.ok(xq.phase === 'queued' && !xq.done && xq.freshWait === true, 'x sent back, its own bound to come');
        // (that bound's timer, run by the test below: the moment it runs out is chosen, not the clock's)
        clearTimeout(xq.timer);
        requeueBound = setTimeout(() => undefined, 600000);
        xq.timer = requeueBound;
        await until(() => started.length >= 2, 'the replacement started');
        const replacement = started[1];
        const releaseCheck = holdPostsUntil(replacement, 'check');
        await up(replacement);
        await until(() => xq.slot === replacement && xq.phase === 'run', 'x started on the replacement, its check under way');
        // (the bound it was sent back with runs out now, while its check runs: if it is still x's timer -- asserted
        // below that it is not)
        const xStillBound = xq.timer === requeueBound;
        if (xStillBound) {
          xq.deadlineAt = Date.now();
          p.onDeadline(xq);
          await new Promise((r) => setImmediate(r));
        }
        let early = null;
        x.then((a) => { early = a; });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(early, null, `x refused for what the start left of its bound: ${JSON.stringify(early)}`);
        assert.strictEqual(xStillBound, false, 'started, x has its own deadline, never the bound it was sent back with');
        releaseCheck();
        const ax = await x;
        assert.strictEqual(ax.code, null, `x served: ${JSON.stringify(ax)}`);
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        assert.strictEqual(xq.afterOverrun, false, 'its mark cleared');
        noMarks(p, m, 'u_a');
      } finally {
        clearTimeout(requeueBound);
        p.close();
      }
    });

    // The same for a request queued behind that warm-up (of its caller's, or its module's): it waited on the overrun as
    // much as the request sent back. (The same moments forced in order: the replacement up, the request sent back served
    // first, this one started after it with its check under way, and only then its own bound from its queuing runs out)
    it('a request queued behind a warm-up that overran, a validator up before its own bound runs out: started there, its check has its own deadline too', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, first, started, up} = await twoOverruns({compileMs: 600}, notAfter);
      const fake = [];
      // (a request's bound, its timer replaced by one the test runs: the moment it runs out is chosen, not the clock's)
      const takeBound = (q) => { clearTimeout(q.timer); const t = setTimeout(() => undefined, 600000); fake.push(t); q.timer = t; return t; };
      try {
        await until(() => p.slots[0] !== first && xq.slot === p.slots[0] && xq.phase === 'warmup', 'x warms up on the spare');
        clearTimeout(xq.timer);
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        assert.ok(yq != null && yq.heldBy == null, 'y queued, not held');
        const yBound = takeBound(yq);
        // (the spare's warm-up overruns now: x sent back, y marked behind it, its own bound still to come)
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        assert.ok(xq.phase === 'queued' && yq.phase === 'queued' && yq.freshWait === true && !yq.done, 'y queued behind the overrun, its bound to come');
        takeBound(xq);
        await until(() => started.length >= 2, 'the replacement started');
        const replacement = started[1];
        // (y's check held on the replacement, x's not)
        const real = replacement.worker.postMessage.bind(replacement.worker);
        let heldY = null;
        replacement.worker.postMessage = (msg, ...rest) => {
          if (msg != null && msg.type === 'check' && msg.id === yq.msg.id) { heldY = [msg, rest]; return undefined; }
          return real(msg, ...rest);
        };
        await up(replacement);
        const ax = await x;
        assert.strictEqual(ax.code, null, `x served: ${JSON.stringify(ax)}`);
        await until(() => yq.slot === replacement && yq.phase === 'run' && heldY != null, 'y started on the replacement, its check under way');
        // (the bound it was queued with runs out now, while its check runs: if it is still y's timer -- asserted below
        // that it is not)
        const yStillBound = yq.timer === yBound;
        if (yStillBound) {
          yq.deadlineAt = Date.now();
          p.onDeadline(yq);
          await new Promise((r) => setImmediate(r));
        }
        let early = null;
        y.then((a) => { early = a; });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(early, null, `y refused for what the overrun and the start left of its bound: ${JSON.stringify(early)}`);
        assert.strictEqual(yStillBound, false, 'started, y has its own deadline, never the bound it was queued with');
        replacement.worker.postMessage = real;
        real(heldY[0], ...heldY[1]);
        const ay = await y;
        assert.strictEqual(ay.code, null, `y served: ${JSON.stringify(ay)}`);
        assert.deepStrictEqual([xq.afterOverrun, yq.afterOverrun], [false, false], 'each mark cleared');
        noMarks(p, m, 'u_a');
      } finally {
        for (const t of fake) clearTimeout(t);
        p.close();
      }
    });

    // ... and a module that stalled lately, which a start refuses with too little of its budget left: the little left
    // here is what the overrun and the start took, the runtime's, so it is started, never refused for it
    it('a request a warm-up\'s overrun sent back, its module stalled lately and almost nothing left of its bound when a validator is up: started, never refused for the time the overrun took', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, first, started, up} = await twoOverruns({compileMs: 600}, notAfter);
      let requeueBound = null;
      try {
        await until(() => p.slots[0] !== first && xq.slot === p.slots[0] && xq.phase === 'warmup', 'x warms up on the spare');
        clearTimeout(xq.timer);
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        clearTimeout(xq.timer);
        requeueBound = setTimeout(() => undefined, 600000);
        xq.timer = requeueBound;
        // (its module stalled a validator a moment ago, and the overrun and the start have left 1 ms of its bound)
        p.stalledAt.set(xq.key, Date.now());
        xq.deadlineAt = Date.now() + 1;
        await until(() => started.length >= 2, 'the replacement started');
        await up(started[1]);
        const ax = await x;
        assert.strictEqual(ax.code, null, `x served: ${JSON.stringify(ax)}`);
      } finally {
        clearTimeout(requeueBound);
        p.close();
      }
    });

    // ... and a request that already had its one wait for a start, then waited on a second overrun: that overrun, and
    // the start after it, are the runtime's too
    it('a request that had its wait for a start, then queued behind a second warm-up that overran: started, its check has its own deadline', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, first, started, up} = await twoOverruns({compileMs: 600}, notAfter);
      const fake = [];
      const takeBound = (q) => { clearTimeout(q.timer); const t = setTimeout(() => undefined, 600000); fake.push(t); q.timer = t; return t; };
      try {
        await until(() => p.slots[0] !== first && xq.slot === p.slots[0] && xq.phase === 'warmup', 'x warms up on the spare');
        clearTimeout(xq.timer);
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        clearTimeout(yq.timer);
        // (the spare's warm-up overruns: x sent back, y marked; then y's bound runs out with none up: its wait for a start)
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        takeBound(xq);
        yq.deadlineAt = Date.now();
        p.onDeadline(yq);
        assert.ok(yq.freshWait === 'waiting' && yq.startWaited === true, 'y waits for the start');
        // (the replacement up, then idle a minute once its background compile is done -- that compile is activity -- so
        // x warms up there, its warm-ups never returning; y's wait for a start over)
        await until(() => started.length >= 2, 'the replacement started');
        const replacement = started[1];
        const dispatch = p.dispatch;
        let idled = false;
        p.dispatch = function() {
          if (!idled && replacement.ready && replacement.background.size === 0) { idled = true; idleFor(replacement, 61000); }
          return dispatch.call(this);
        };
        await up(replacement);
        await until(() => xq.slot === replacement && xq.phase === 'warmup', 'x warms up on the replacement');
        p.dispatch = dispatch;
        assert.ok(yq.phase === 'queued' && yq.freshWait === false, 'y queued behind it, its wait for a start over');
        const yBound = takeBound(yq);
        // (the second warm-up overruns now: y waited on it too)
        clearTimeout(xq.timer);
        xq.deadlineAt = Date.now();
        p.onDeadline(xq);
        takeBound(xq);
        await until(() => started.length >= 3, 'the next replacement started');
        const next = started[2];
        const real = next.worker.postMessage.bind(next.worker);
        let heldY = null;
        next.worker.postMessage = (msg, ...rest) => {
          if (msg != null && msg.type === 'check' && msg.id === yq.msg.id) { heldY = [msg, rest]; return undefined; }
          return real(msg, ...rest);
        };
        await up(next);
        const ax = await x;
        assert.strictEqual(ax.code, null, `x served: ${JSON.stringify(ax)}`);
        await until(() => yq.slot === next && yq.phase === 'run' && heldY != null, 'y started on the next replacement, its check under way');
        // (the bound it had from the first start runs out now, while its check runs: if it is still y's timer -- asserted
        // below that it is not)
        const yStillBound = yq.timer === yBound;
        if (yStillBound) {
          yq.deadlineAt = Date.now();
          p.onDeadline(yq);
          await new Promise((r) => setImmediate(r));
        }
        let early = null;
        y.then((a) => { early = a; });
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(early, null, `y refused for what the second overrun and its start left of its bound: ${JSON.stringify(early)}`);
        assert.strictEqual(yStillBound, false, 'started, y has its own deadline, never the bound it had from the first start');
        next.worker.postMessage = real;
        real(heldY[0], ...heldY[1]);
        const ay = await y;
        assert.strictEqual(ay.code, null, `y served: ${JSON.stringify(ay)}`);
        noMarks(p, m, 'u_a');
      } finally {
        for (const t of fake) clearTimeout(t);
        p.close();
      }
    });

    it('the wait for a validator to start, with none ever up, ends at a start\'s own bound, long before a far call deadline', async function() {
      this.timeout(30000);
      const COMPILE = 400;
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq} = await twoOverruns({compileMs: COMPILE}, notAfter);
      try {
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        // (each waits for the start, its bound at most a start's bound away, never the call's deadline)
        let waits = [];
        await until(() => { waits = [...p.queues.values()].flat(); return waits.length === 2 && waits.every((q) => q.freshWait === 'waiting'); }, 'both wait for the start');
        const shownWaits = JSON.stringify(waits.map((q) => ({freshWait: q.freshWait, left: q.deadlineAt - Date.now()})));
        for (const q of waits) assert.ok(q.deadlineAt <= Date.now() + 4 * COMPILE, `under a start's bound: ${shownWaits}`);
        // (once per request: y marked again, as a later overrun would mark it, and its bound run out now -- refused, never
        // a second wait)
        const yq = waits.find((q) => q !== xq);
        clearTimeout(yq.timer);
        yq.freshWait = true;
        p.onDeadline(yq);
        assert.strictEqual(yq.done, true, 'refused at once: one wait for a start, no second');
        const [ax, ay] = await Promise.all([x, y]);
        const shown = JSON.stringify({notAfter, ax, ay});
        for (const r of [ax, ay]) {
          assert.strictEqual(r.code, 'VALIDATION_TIMEOUT', shown);
          assert.ok(r.at < notAfter - 10000, `answered at a start's bound, not the call's deadline: ${shown}`);
        }
        assert.ok(xq.done, 'x answered');
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a validator up but busy ends the wait for a start: a request still queued has its check\'s own deadline from then, never its call\'s nor a start\'s', async function() {
      this.timeout(30000);
      // (a start's own bound, four compile budgets, far longer than a check's deadline)
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, started, up} = await twoOverruns({compileMs: 1500}, notAfter);
      try {
        const y = timed(callCheck(p, m, {n: 2}, 'u_a', notAfter));
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        await until(() => xq.freshWait === 'waiting' && yq.freshWait === 'waiting', 'both wait for the start', 15000);
        await until(() => started.length >= 2, 'the replacement started');
        // (its checks never answered: x takes it and holds it; y, of x's caller, waits behind x)
        holdPosts(started[1], 'check', null);
        await up(started[1]);
        await until(() => xq.slot === started[1], 'x taken by the replacement, once its background compile is done');
        const releasedAt = Date.now();
        const ay = await y;
        const shown = JSON.stringify({releasedAt, notAfter, ay, freshWait: yq.freshWait});
        assert.strictEqual(ay.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ay.at - releasedAt < 4 * TIMEOUT_MS, `refused at its check's deadline from then, not a start's bound nor its call's: ${shown}`);
        assert.strictEqual(yq.freshWait, false, `its wait for a start over: ${shown}`);
        await x;
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
      } finally {
        p.close();
      }
    });

    // a slot's worker posts of `type` held until the test lets them through -> release()
    const holdPostsUntil = (slot, type) => {
      const real = slot.worker.postMessage.bind(slot.worker);
      const held = [];
      slot.worker.postMessage = (msg, ...rest) => {
        if (msg == null || msg.type !== type) return real(msg, ...rest);
        held.push([msg, rest]);
        return undefined;
      };
      return () => { slot.worker.postMessage = real; for (const [msg, rest] of held.splice(0)) real(msg, ...rest); };
    };

    // (on a call's deadline, never a check's: the replacement's load and compile are not on a 300 ms clock)
    it('a log that throws as a warm-up overruns never leaves the cold validator unreplaced: the request is served by another', async () => {
      const p = newPool({size: 2, compileMs: 300});
      const logE = LOG.E;
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        const respawns = p.respawns.length;
        let thrown = 0;
        LOG.E = (e) => {
          if (/did not warm up within/.test(String(e && e.message))) { thrown++; throw new Error('the log is down'); }
          return logE(e);
        };
        assert.strictEqual(await callCheck(p, m, {n: 1}, 'u_a'), null, 'served by another validator');
        assert.strictEqual(thrown, 1, 'the overrun\'s log threw');
        await until(() => p.respawns.length > respawns && !p.slots.includes(home), 'the cold validator replaced');
        noMarks(p, m, 'u_a');
      } finally {
        LOG.E = logE;
        p.close();
      }
    });

    // A request held by the counts alone (no heldBy) whose bound runs out is refused as a plain wait, whatever holds it:
    // an overdue warm-up ahead of it is judged by its own timer, never from inside this one's. Stated limit: with the
    // event loop late, that is a tick earlier than the warm-up's overrun would have let it be served.
    it('a request whose bound runs out with a warm-up of its caller\'s ahead of it, that warm-up\'s own bound already past though its timer has not run: refused as a plain wait; the warm-up judged by its own timer', async () => {
      const p = newPool({size: 1, compileMs: 1500});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        holdWarmups(p.slots[0], null);
        idleFor(p.slots[0], 61000);
        let requeues = 0;
        const requeueWarm = p.requeueWarm.bind(p);
        p.requeueWarm = (...args) => { requeues++; return requeueWarm(...args); };
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        const xq = p.slots[0].current;
        const y = callCheck(p, m, {n: 2}, 'u_a');
        const yq = [...p.queues.values()].flat().find((q) => q !== xq && !q.done);
        assert.ok(yq != null && yq.heldBy == null, 'y queued, not held yet');
        // (the warm-up's bound past, its timer still armed; y's bound runs out now, its timer first)
        xq.deadlineAt = Date.now() - 1;
        clearTimeout(yq.timer);
        yq.deadlineAt = Date.now();
        p.onDeadline(yq);
        assert.deepStrictEqual([requeues, yq.done, yq.slot == null, xq.phase], [0, true, true, 'warmup'], 'y refused, the warm-up left to its own timer');
        assert.strictEqual(codeOf(await y), 'VALIDATION_TIMEOUT');
        assert.strictEqual(await x, null, 'x served once its own timer ran the overrun');
        assert.strictEqual(requeues, 1, 'one overrun, from its own timer');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    // (held by its caller's count alone behind an overdue warm-up of another module's, a request whose bound ran out was
    // once started by what that warm-up's overrun freed, from inside its own fired timer, with no timer armed; its input
    // stalling, nothing refused it, and its validator, its caller's one validation and its module's one share stayed held)
    it('a request held by its caller\'s count alone, an overdue warm-up of another module\'s ahead: refused as a plain wait, never started untimed; its module and caller not stuck after', async () => {
      const p = newPool({size: 2, compileMs: 1500});
      try {
        await warmed(p);
        const {homeIndex} = require('../../lib/validator-pool');
        const tag = `held-${process.pid}-${Date.now()}`;
        const homedAt = (home) => { for (let i = 0; i < 10000; i++) { const n = `${tag}-${home}-${i}`; if (homeIndex(n, 2) === home) return n; } throw new Error('no name'); };
        const M = moduleWith(PLAIN, {}, {type: 'object'}, p, homedAt(0));
        const N = moduleWith(STALL, {}, {type: 'object'}, p, homedAt(1));
        assert.strictEqual(await p.warm(M.key), null);
        assert.strictEqual(await p.warm(N.key), null);
        await warmed(p);
        const home = p.homeOf(M.key);
        assert.notStrictEqual(p.slots.indexOf(home), p.slots.indexOf(p.homeOf(N.key)), 'two homes');
        holdWarmups(home, null);
        idleFor(home, 61000);
        // (x with no deadline of its own, its warm-ups' bound spent: its overrun refuses it at once, freeing u_a's count)
        const x = checkFrom(p, M, {n: 1}, 'u_a');
        await until(() => home.current != null && home.current.phase === 'warmup', 'x warms up');
        const xq = home.current;
        xq.warmSince = Date.now() - START_WAIT_LIMIT * 1500 - 1;
        const y = callCheck(p, N, STALLING, 'u_a');
        const yq = (p.queues.get(N.key) || []).find((q) => !q.done);
        assert.ok(yq != null && yq.heldBy == null && yq.phase === 'queued', 'y queued behind its caller\'s count, held by nothing');
        // (x's bound past, its timer still armed; y's bound runs out now, its timer first)
        xq.deadlineAt = Date.now() - 1;
        clearTimeout(yq.timer);
        yq.deadlineAt = Date.now();
        p.onDeadline(yq);
        const shown = JSON.stringify({phase: yq.phase, done: yq.done === true, onSlot: yq.slot != null, late: Date.now() - yq.deadlineAt, xPhase: xq.phase, xDone: xq.done === true});
        assert.ok(yq.done === true && yq.slot == null && yq.phase !== 'run', `y refused where it waited, never started: ${shown}`);
        assert.strictEqual(codeOf(await y), 'VALIDATION_TIMEOUT');
        assert.strictEqual(codeOf(await x), 'VALIDATION_TIMEOUT', 'x refused at its bound by its own timer');
        // (N's one share and u_a's one validation free again: served)
        assert.strictEqual(await callCheck(p, N, [1, 2], 'u_a'), null, 'N and u_a not stuck');
      } finally {
        p.close();
      }
    });

    it('with no deadline of its own, a request warmed up again and again on every validator that comes up: at most a start\'s own bound in all from its first warm-up, then refused', async function() {
      this.timeout(30000);
      const COMPILE = 400;
      // (a check's bound past every wait for a start here: only the warm-ups' own bound ends it)
      const {p, m, x, xq, started, up} = await twoOverruns({compileMs: COMPILE, timeoutMs: 3000}, null);
      try {
        let answered = false;
        x.then(() => { answered = true; });
        // (every validator started comes up and, its background compile done, is taken as one paged out again, as a clock
        // would have moved it; its warm-up never answered)
        const idled = new Set();
        const dispatch = p.dispatch.bind(p);
        p.dispatch = () => {
          for (const slot of started) {
            if (!idled.has(slot) && slot.ready && slot.background.size === 0) { idled.add(slot); idleFor(slot, 61000); }
          }
          return dispatch();
        };
        for (let k = 1; !answered; k++) {
          await until(() => started.length > k || answered, `validator ${k} started, or x answered`, 10000);
          if (!answered) await up(started[k]);
        }
        const ax = await x;
        const shown = JSON.stringify({ax, warmedFor: ax.at - xq.warmSince, warmups: p.stats.warmups, started: started.length});
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ax.words.includes(`within ${4 * COMPILE} ms`), `refused at a start's own bound: ${shown}`);
        // (the place's and the spare's at least; on a host quick enough, one more on a validator that came up after them,
        // cut at the bound and let go -- the words above are the bound's either way)
        assert.ok(p.stats.warmups >= 2, `both warm-ups counted: ${shown}`);
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('with no deadline of its own, a request whose two warm-ups overran never waits for a validator to start: refused at its check\'s own bound', async function() {
      this.timeout(30000);
      const {p, m, x, xq} = await twoOverruns({compileMs: 400}, null);
      try {
        let waited = false;
        await until(() => { if (xq.freshWait === 'waiting') waited = true; return xq.done; }, 'x answered', 10000);
        const ax = await x;
        const shown = JSON.stringify({ax, freshWait: xq.freshWait});
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ax.words.includes(`within ${TIMEOUT_MS} ms`), `at its check's bound: ${shown}`);
        assert.ok(!waited && xq.freshWait !== 'waiting', `never a wait for a start: ${shown}`);
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    // (a request of u_a's that has warmed up: what is left of its warm-ups' bound, as the test sets it; any other, the pool's)
    const leftFor = (p, get) => {
      const real = p.warmLeft.bind(p);
      p.warmLeft = (r) => (r.meta != null && r.meta.caller === 'u_a' && (r.warmSince != null || get.always === true)) ? get() : real(r);
    };

    it('with no deadline of its own, a warm-up cut by its warm-ups\' bound whose timer runs a moment early is still let go: its validator is never replaced for it', async () => {
      const p = newPool({size: 2, compileMs: 2000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        // (most of the bound spent: what is left is short of the compile budget)
        let left = 200;
        leftFor(p, () => left);
        const respawns = p.respawns.length;
        const x = timed(checkFrom(p, m, {n: 1}, 'u_a'));
        await until(() => home.current != null && home.current.phase === 'warmup', 'x warms up');
        const xq = home.current;
        assert.strictEqual(xq.deadlineAt - xq.warmStartedAt, 200, 'cut by its warm-ups\' bound');
        // (its timer run a moment ahead of the clock: by the clock, a millisecond of the bound still left)
        left = 1;
        clearTimeout(xq.timer);
        p.onDeadline(xq);
        const ax = await x;
        const shown = JSON.stringify({ax, respawns: p.respawns.length - respawns});
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ax.words.includes('within 8000 ms'), `refused at its warm-ups' bound: ${shown}`);
        assert.strictEqual(p.respawns.length, respawns, `its validator never replaced: ${shown}`);
        assert.ok(p.slots.includes(home) && home.background.size === 1, 'still in its place, warming up in the background');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('with no deadline of its own, a request whose warm-ups\' bound has run out is never warmed up or started again: refused at once, no warm-up posted', async () => {
      const p = newPool({size: 2, compileMs: 2000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        idleFor(home, 61000);
        const get = () => 0;
        get.always = true;
        leftFor(p, get);
        const w = p.stats.warmups;
        const ax = await timed(checkFrom(p, m, {n: 1}, 'u_a'));
        const shown = JSON.stringify({ax, warmups: p.stats.warmups - w});
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ax.words.includes('within 8000 ms'), `refused at its warm-ups' bound: ${shown}`);
        assert.strictEqual(p.stats.warmups, w, `no warm-up posted: ${shown}`);
        assert.ok(p.slots.every((s) => s.current == null && s.background.size === 0), 'no validator taken for it');
        assert.deepStrictEqual([p.queues.size, p.busy.get(m.key) || 0, p.callerBusy.get('u_a') || 0, p.freshWaits.size], [0, 0, 0, 0], 'nothing left of it');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('with no deadline of its own, a request a warm-up overrun sent back with its wait cut by its warm-ups\' bound is checked under its own deadline once started, never what was left of that bound', async () => {
      const p = newPool({size: 2, compileMs: 300, timeoutMs: 3000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        // (a check on any other validator, the spare too, takes longer than what is left of the bound, well within its own
        // deadline)
        for (const s of [...p.slots, p.spare]) if (s != null && s !== home) holdPosts(s, 'check', 300);
        let left = Infinity;
        leftFor(p, () => left);
        const respawns = p.respawns.length;
        const x = timed(checkFrom(p, m, {n: 1}, 'u_a'));
        await until(() => home.current != null && home.current.phase === 'warmup', 'x warms up');
        const xq = home.current;
        // (its warm-up overruns the compile budget with 40 ms of the bound left: sent back, its wait cut to that; its module
        // stalled a validator lately, so a start with too little of its budget left is refused -- its own budget is not)
        left = 40;
        p.stalledAt.set(m.key, Date.now());
        const ax = await x;
        const shown = JSON.stringify({ax, respawns: p.respawns.length - respawns, phase: xq.phase, waitCut: xq.waitCut, ownMs: xq.deadlineAt - xq.startedAt});
        assert.ok(p.respawns.length > respawns, `the cold validator replaced: ${shown}`);
        assert.strictEqual(ax.code, null, `served under its own deadline: ${shown}`);
        assert.ok(xq.waitCut === false && xq.deadlineAt - xq.startedAt > 1000, `its own deadline from its start: ${shown}`);
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('with no deadline of its own, a request waiting in the queue past its warm-ups\' bound is refused at once, never held behind a compile for a refusal later; one held behind it has its time from then', async () => {
      const p = newPool({size: 1, compileMs: 2000, timeoutMs: 3000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        // (its one validator busy with another caller's check, never answered: x and y wait in the queue)
        holdPosts(p.slots[0], 'check', null);
        checkFrom(p, m, {n: 0}, 'u_b');
        await underWay(p, 'run');
        const x = timed(checkFrom(p, m, {n: 1}, 'u_a'));
        const queued = (caller) => [...p.queues.values()].flat().find((q) => q.meta.caller === caller);
        const xq = queued('u_a');
        assert.ok(xq != null && xq.phase === 'queued', 'x queued');
        checkFrom(p, m, {n: 2}, 'u_c');
        const yq = queued('u_c');
        // (y held behind x, as a warm-up's overrun leaves those held behind it; x's bound spent, a compile of its module's
        // ahead of it two seconds from its end)
        yq.heldBy = xq;
        const yBound = yq.deadlineAt;
        const get = () => 0;
        get.always = true;
        leftFor(p, get);
        const compileAhead = p.compileAhead.bind(p);
        p.compileAhead = (r) => (r === xq ? {phase: 'compile', done: false, slot: null, deadlineAt: Date.now() + 2000} : compileAhead(r));
        clearTimeout(xq.timer);
        p.onDeadline(xq);
        const shown = () => JSON.stringify({done: xq.done, moved: xq.moved === true, yHeldBy: yq.heldBy === xq ? 'x' : yq.heldBy, yMovedMs: yq.deadlineAt - yBound});
        assert.ok(xq.done && xq.moved !== true, `refused at once, never held behind the compile: ${shown()}`);
        assert.ok(yq.heldBy === null && !yq.done && yq.deadlineAt - yBound > 2000, `y released, its time from then: ${shown()}`);
        const ax = await x;
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', JSON.stringify(ax));
        assert.ok(ax.words.includes('within 8000 ms'), `refused at its warm-ups' bound: ${JSON.stringify(ax)}`);
      } finally {
        p.close();
      }
    });

    it('a request that had its wait for a start, its warm-up on the validator that came up overrunning too: never a second wait, refused at its check\'s own bound', async function() {
      this.timeout(30000);
      const notAfter = Date.now() + 20000;
      const {p, m, x, xq, started, up} = await twoOverruns({compileMs: 400}, notAfter);
      try {
        await until(() => xq.freshWait === 'waiting', 'x waits for the start', 10000);
        await until(() => started.length >= 2, 'the replacement started');
        // (it comes up, and once its background compile is done it is taken as one paged out again, as a clock would have
        // moved it: x warms up there too, and that overruns -- the mark is not set again)
        const replacement = started[1];
        let idled = false;
        const dispatch = p.dispatch.bind(p);
        p.dispatch = () => {
          if (!idled && replacement.ready && replacement.background.size === 0) { idled = true; idleFor(replacement, 61000); }
          return dispatch();
        };
        await up(replacement);
        await until(() => (xq.slot === replacement && xq.phase === 'warmup') || xq.done, 'x warms up on the replacement');
        assert.ok(!xq.done, 'x warmed up on the replacement');
        // (that overrun sends it back unmarked: no second wait for a start is ever set up)
        await until(() => xq.phase !== 'warmup' || xq.done, 'x\'s warm-up on the replacement overran');
        assert.ok(xq.freshWait !== true && !p.freshWaits.has(xq), `not marked again: ${JSON.stringify({freshWait: xq.freshWait, done: xq.done})}`);
        const ax = await x;
        const shown = JSON.stringify({ax, notAfter, startWaited: xq.startWaited, freshWait: xq.freshWait});
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', shown);
        assert.ok(ax.words.includes(`within ${TIMEOUT_MS} ms`), `at its check's bound, not a start's: ${shown}`);
        assert.ok(xq.startWaited === true && xq.freshWait !== 'waiting', `one wait for a start, no second: ${shown}`);
        assert.strictEqual(p.freshWaits.size, 0, 'no wait for a start left');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a warm-up let go at its call\'s deadline goes on, counted from its start: its late answer frees the validator, compiling nothing', async () => {
      const COMPILE = 1500;
      const p = newPool({size: 1, compileMs: COMPILE});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const slot = p.slots[0];
        const release = holdPostsUntil(slot, 'warmup');
        idleFor(slot, 61000);
        const x = timed(callCheck(p, m, {n: 1}, 'u_a', Date.now() + 300));
        await underWay(p, 'warmup');
        const xq = slot.current;
        const ax = await x;
        assert.strictEqual(ax.code, 'VALIDATION_TIMEOUT', JSON.stringify(ax));
        const job = slot.background.get(xq.warmId);
        assert.ok(job != null && job.warmup === true, 'its warm-up goes on in the background');
        assert.strictEqual(job.startedAt, xq.warmStartedAt, 'counted from the warm-up\'s own start');
        // (its module's compile forgotten here: the warm-up's answer must not set it)
        slot.compiled.delete(m.key);
        release();
        await until(() => slot.background.size === 0, 'the late answer frees the validator');
        assert.strictEqual(slot.compiled.has(m.key), false, 'nothing marked compiled');
        assert.ok(p.slots[0] === slot && !slot.ending, 'never replaced');
        noMarks(p, m, 'u_a');
      } finally {
        p.close();
      }
    });

    it('a warm-up let go at its call\'s deadline, its module then forgotten: still watched as the validator\'s own, the validator kept off the queue until it answers', async () => {
      const COMPILE = 600;
      const p = newPool({size: 1, compileMs: COMPILE});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const slot = p.slots[0];
        const release = holdPostsUntil(slot, 'warmup');
        idleFor(slot, 61000);
        const x = timed(callCheck(p, m, {n: 1}, 'u_a', Date.now() + 200));
        await underWay(p, 'warmup');
        assert.strictEqual((await x).code, 'VALIDATION_TIMEOUT');
        p.forget(m.key);
        warned.length = 0;
        await until(() => warned.some((w) => /its validator warming up in the background past/.test(w)), 'warned past the compile budget');
        assert.strictEqual(slot.background.size, 1, 'the warm-up still held against the validator');
        release();
        await until(() => slot.background.size === 0, 'its answer frees the validator');
        assert.ok(p.slots[0] === slot && !slot.ending, 'never replaced');
      } finally {
        p.close();
      }
    });

    it('a prompt\'s arguments and a question, on a validator idle a minute: each warmed up first, and served', async () => {
      const p = newPool({size: 1});
      try {
        await warmed(p);
        const name = `pool-module-${++names}`;
        const api = {device: {friendlyName: name, serviceList: {[SERVICE]: {actionList: [{name: 'a', input: {schema: '/s/a/input'}}]}},
          promptList: [{name: 'p', arguments: {schema: '/prompts/p'}, messages: [{role: 'user', text: 'x'}]}]}};
        const schema = {$id: '#/', s: {a: {input: {type: 'object'}}}, prompts: {p: {type: 'object'}}};
        const m = {key: `${name}#${names}`, name};
        p.register(m.key, name, JSON.stringify(api), JSON.stringify(schema));
        await warmed(p);
        assert.ok((await p.prompts(m.key)).prompts != null);
        await warmed(p);
        const slot = p.slots[0];
        const w = p.stats.warmups;
        idleFor(slot, 61000);
        assert.deepStrictEqual(await p.promptArgs(m.key, 'p', {}, 'u_prompt'), {errors: null});
        assert.strictEqual(p.stats.warmups, w + 1, 'a prompt\'s arguments: warmed up first');
        idleFor(slot, 61000);
        assert.ok(await p.question(m.key, '/s/a/input') != null, 'the question answered');
        assert.strictEqual(p.stats.warmups, w + 2, 'a question: warmed up first');
      } finally {
        p.close();
      }
    });

    it('a validator whose worker ends while it warms up: the runtime\'s fault, no strike, no caller stall, the request served by another', async () => {
      const p = newPool({size: 2, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        errors.length = 0;
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        home.worker.terminate();
        assert.strictEqual(await x, null, 'served by another');
        noMarks(p, m, 'u_a');
        assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: its validator, idle 61 s, ended while it warmed up (`)), JSON.stringify(errors));
      } finally {
        p.close();
      }
    });

    it('a warm-up let go at its call\'s deadline: the queue is served at once, a sibling it held served on a free validator', async () => {
      const p = newPool({size: 2, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const home = p.homeOf(m.key);
        holdWarmups(home, null);
        idleFor(home, 61000);
        const x = callCheck(p, m, {n: 1}, 'u_a', Date.now() + 100);
        await underWay(p, 'warmup');
        const y = callCheck(p, m, {n: 2}, 'u_a');
        assert.strictEqual(codeOf(await x), 'VALIDATION_TIMEOUT');
        assert.strictEqual(await y, null, 'served on the free validator');
      } finally {
        p.close();
      }
    });

    it('a module forgotten while its request warms up: answered as one not loaded', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        holdWarmups(p.slots[0], TIMEOUT_MS);
        idleFor(p.slots[0], 61000);
        const x = callCheck(p, m, {n: 1}, 'u_a');
        await underWay(p, 'warmup');
        p.forget(m.key);
        const answer = await x;
        assert.strictEqual(codeOf(answer), 'DEVICE_INVOKE_EXCEPTION');
        assert.ok(/not loaded/.test(answer[0].message), answer[0].message);
      } finally {
        p.close();
      }
    });

    it('a call\'s own deadline bounds a warm-up: let go at it, with no strike, no caller stall and no replacement; the validator finishes warming up before it takes another', async () => {
      const p = newPool({size: 1, compileMs: 30000});
      try {
        await warmed(p);
        const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
        assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const slot = p.slots[0];
        holdWarmups(slot, null);
        idleFor(slot, 61000);
        errors.length = 0;
        const respawns = p.respawns.length;
        const notAfter = Date.now() + 150;
        assert.strictEqual(codeOf(await callCheck(p, m, {n: 1}, 'u_a', notAfter)), 'VALIDATION_TIMEOUT');
        assert.ok(Date.now() >= notAfter, 'never before the call\'s own deadline');
        assert.ok(errors.some((e) => new RegExp(`^validator: ${m.name}/a: input not validated: its call's own deadline \\(\\d+ ms\\); its validator idle 61 s before it, warming up \\d+ ms$`).test(e)), JSON.stringify(errors));
        assert.strictEqual(p.respawns.length, respawns, 'no replacement');
        assert.strictEqual(slot.background.size, 1, 'its warm-up held as background work');
        assert.deepStrictEqual([(p.strikes.get(m.name) || []).length, (p.callerStalls.get(`u_a\n${m.name}`) || []).length], [0, 0]);
      } finally {
        p.close();
      }
    });

    // An output check its call's own deadline cuts while it runs (a hop whose callee answered just before its caller's
    // deadline) is refused for the call, with no strike, but its validator is judged as one with no deadline is: held
    // until it answers, struck only past a full budget of its own. So the deadline changes when the caller is answered,
    // never what the module may hold. The check's run is one the test controls: its post to the validator held until
    // released (holdPostsUntil), so no machine's speed decides which side of the budget it lands on. (The call's
    // deadline, 30 ms after the send, and the release just after the call's answer stay wall-clock: a pause of this
    // thread longer than the budget, 2 s here, between them would move the check past it.)
    describe('an output check its call\'s deadline cuts holds its validator as one with no deadline does', () => {
      // (a budget far above the call's deadline and its margin, so "released under a full budget" never races it)
      const BUDGET_MS = 2000;
      const caller = 'module:stall-caller';
      // a warmed pool with a check budget of BUDGET_MS, whose judgements of a running request (runDeadline) are
      // recorded once made -> p, with p.judged: the requests judged
      const heldPool = async (size) => {
        const p = newPool({size, timeoutMs: BUDGET_MS});
        await warmed(p);
        p.judged = new Set();
        const runDeadline = p.runDeadline;
        p.runDeadline = function(req) {
          const out = runDeadline.apply(this, arguments);
          // (after the judgement's own setImmediate turn)
          setImmediate(() => p.judged.add(req));
          return out;
        };
        return p;
      };
      // until req has been judged on a full budget of its own, with a bound
      const judgedOnItsBudget = async (p, req) => {
        for (let w = 0; !p.judged.has(req) && w < 3 * BUDGET_MS; w += 10) await new Promise((r) => setTimeout(r, 10));
        assert.ok(p.judged.has(req), 'judged on a full budget of its own');
      };
      const holdChecks = (p) => {
        const releases = p.slots.map((slot) => holdPostsUntil(slot, 'check'));
        return () => releases.forEach((r) => r());
      };
      const strikesOf = (p, m) => (p.strikes.get(m.name) || []).length;
      // the validator running m's request, and that request
      const runningFor = (p, m) => {
        const slot = p.slots.find((s) => s.current != null && s.current.key === m.key);
        return slot == null ? null : {slot, req: slot.current};
      };
      const freed = async (run) => {
        for (let w = 0; run.slot.current === run.req && w < 10000; w += 5) await new Promise((r) => setTimeout(r, 5));
        assert.ok(run.slot.current !== run.req, 'its validator is free again');
      };

      for (const cut of [true, false]) {
        const label = cut ? 'cut by its call\'s deadline' : 'with no deadline of its call\'s';
        it(`${label}, answered under a full budget: its validator held until then, no strike, not replaced`, async () => {
          const p = await heldPool(2);
          try {
            const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
            assert.strictEqual(await p.warm(m.key), null);
            await warmed(p);
            const release = holdChecks(p);
            const respawns = p.respawns.length;
            const answer = p.check(m.key, SERVICE, 'a', 'output', {output: {}}, caller, cut ? Date.now() + 30 : null);
            const run = runningFor(p, m);
            assert.ok(run != null, 'its check was sent');
            // (running, not compiling or queued: the deadline's branch for a running check)
            assert.strictEqual(run.req.phase, 'run');
            if (cut) {
              // (the call answered at its deadline, while its check still runs)
              assert.strictEqual(codeOf(await answer), 'VALIDATION_TIMEOUT');
              assert.ok(run.slot.current === run.req, 'its validator still held after the call was answered');
              assert.strictEqual(p.callerBusy.get(caller), 1, 'its caller still has a validation in flight');
            } else {
              assert.ok(run.slot.current === run.req, 'its validator held');
            }
            release();
            await freed(run);
            if (!cut) assert.strictEqual(await answer, null, 'the check answered: valid');
            // (the cut check's judgement, armed at the call's deadline for a full budget from its send, made and found
            // nothing to strike)
            if (cut) await judgedOnItsBudget(p, run.req);
            assert.strictEqual(strikesOf(p, m), 0, 'no strike');
            assert.strictEqual(p.respawns.length, respawns, 'its validator not replaced');
            assert.ok(!p.callerBusy.has(caller), 'its caller free once its validator is');
          } finally {
            p.close();
          }
        });

        it(`${label}, never answered: one strike once it has run a full budget, and its validator replaced`, async () => {
          const p = await heldPool(2);
          try {
            const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
            assert.strictEqual(await p.warm(m.key), null);
            await warmed(p);
            holdChecks(p);
            const respawns = p.respawns.length;
            const answer = p.check(m.key, SERVICE, 'a', 'output', {output: {}}, caller, cut ? Date.now() + 30 : null);
            const run = runningFor(p, m);
            assert.ok(run != null, 'its check was sent');
            assert.strictEqual(run.req.phase, 'run');
            assert.strictEqual(codeOf(await answer), 'VALIDATION_TIMEOUT');
            if (cut) assert.strictEqual(strikesOf(p, m), 0, 'not at the call\'s deadline: judged on a full budget of its own');
            await counted(() => strikesOf(p, m), 1);
            await freed(run);
            assert.ok(p.respawns.length > respawns, 'its validator replaced');
            // (struck a full budget after its send, never at the call's deadline; a timer may fire a millisecond early)
            const struckAfter = p.strikes.get(m.name)[0] - run.req.startedAt;
            assert.ok(struckAfter >= BUDGET_MS - 5, `struck ${struckAfter} ms after its send`);
          } finally {
            p.close();
          }
        });
      }

      it('its caller is held to one validation in flight until the cut check\'s validator is free: its next call waits, though validators are free', async () => {
        const p = await heldPool(4);
        try {
          const m = moduleWith(PLAIN, {}, {type: 'object'}, p);
          const other = moduleWith(PLAIN, {}, {type: 'object'}, p);
          assert.strictEqual(await p.warm(m.key), null);
          assert.strictEqual(await p.warm(other.key), null);
          await warmed(p);
          const release = holdChecks(p);
          const first = p.check(m.key, SERVICE, 'a', 'output', {output: {}}, caller, Date.now() + 30);
          const run = runningFor(p, m);
          assert.ok(run != null, 'its check was sent');
          assert.strictEqual(run.req.phase, 'run');
          assert.strictEqual(codeOf(await first), 'VALIDATION_TIMEOUT');
          assert.ok(run.slot.current === run.req, 'the cut check still runs');
          assert.strictEqual(p.callerBusy.get(caller), 1, 'its caller at its one validation in flight');
          assert.ok(p.slots.filter((s) => p.servable(s)).length >= 2, 'validators are free');
          // the same caller, to another module: queued, not sent
          const next = p.check(other.key, SERVICE, 'a', 'output', {output: {}}, caller, Date.now() + 60000);
          assert.strictEqual(takenAtOnce(p, other.key, caller), -1, 'its next call is not sent while the cut check runs');
          assert.ok((p.queues.get(other.key) || []).some((r) => r.meta.caller === caller && !r.done), 'queued');
          // (another caller to the same module is sent at once: what holds the first caller's is its caller)
          const control = p.check(other.key, SERVICE, 'a', 'output', {output: {}}, 'module:another-caller', Date.now() + 60000);
          // (read on the validators: takenAtOnce answers -1 while the module has any request queued, as the first
          // caller's is)
          assert.ok(p.slots.some((sl) => sl.current != null && sl.current.key === other.key && sl.current.meta.caller === 'module:another-caller'),
            'another caller\'s call is sent at once');
          release();
          await freed(run);
          assert.strictEqual(await control, null);
          assert.strictEqual(await next, null, 'then sent and answered: valid');
          // (the cut check's judgement made before the pool closes: nothing to strike)
          await judgedOnItsBudget(p, run.req);
          assert.strictEqual(strikesOf(p, m), 0);
        } finally {
          p.close();
        }
      });
    });

    // With a request timeout (its own, or --requestTimeout) shorter than a
    // compile, the call's own timer answers it, in its usual words, and its
    // module is never sent the call: sendCounted hands the pool the call's
    // deadline, and never sends an input checked after it
    describe('through sendCounted: a call past its own deadline is never sent to its module', () => {
      const vp = () => require('../../lib/validator-pool');
      const dmLib = () => require('../../lib/device-manager');
      const moduleSpec = () => require('../../lib/module-spec');
      let shared = null;
      before(async () => {
        shared = vp().pool();
        await warmed(shared);
        // the call path loaded once (its lazy requires: run alone, this file's first call through sendCounted loads
        // them, which can take longer than a test's deadline): a call already past its deadline, answered at once
        await new Promise((resolve) => dmLib().sendCounted(targetFor('k-load', []), {deviceID: 'd1', serviceID: SERVICE, actionName: 'a',
          args: {input: {n: 1}}, caller: 'u_load'}, () => resolve(), null, Date.now() - 1, {deviceMap: {}}));
      });
      after(() => vp().closeShared());
      // a target that answers at once, so a call wrongly sent never hangs the test
      const targetFor = (key, sent) => Object.assign(Object.create(require('../../lib/worker-message').prototype), {workerId: 4801, worker: {},
        moduleSpec: {deviceID: 'd1', key: key, names: {[SERVICE]: new Set(['a'])}}, sendInvokeActionMessage: (m, cb) => { sent.push(m); setImmediate(() => cb(null, {output: {}})); }});
      const callOf = (target, deadline, args = {input: {n: 1}}, extra = {}) => new Promise((resolve) => dmLib().sendCounted(target, Object.assign({deviceID: 'd1', serviceID: SERVICE, actionName: 'a',
        args: args, caller: 'u_a'}, extra), (err) => resolve({at: Date.now(), code: err && err.code}), null, deadline, {deviceMap: {}}));
      const registered = (schema) => {
        const name = `pool-module-${++names}`;
        const key = `${name}#${names}`;
        const api = {device: {friendlyName: name, serviceList: {[SERVICE]: {actionList: [{name: 'a', input: {schema: '/s/a/input'}, output: {schema: '/s/a/output'}}]}}}};
        shared.register(key, name, JSON.stringify(api), JSON.stringify({$id: '#/', s: {a: {input: schema, output: {type: 'object'}}}}));
        return {key, name};
      };
      const stubbed = async (which, fn, work) => {
        const real = moduleSpec()[which];
        moduleSpec()[which] = fn;
        try { return await work(); } finally { moduleSpec()[which] = real; }
      };
      const passAfter = (deadline, value) => new Promise((resolve) => { const wait = () => (Date.now() >= deadline ? resolve(value) : setTimeout(wait, 10)); wait(); });

      it('its input still compiling at the deadline: answered no sooner than its timer, never sent', async () => {
        const m = registered(PLAIN);
        for (const slot of shared.slots) holdPosts(slot, 'compile', 1500);
        try {
          const sent = [];
          errors.length = 0;
          const deadline = Date.now() + 200;
          const answered = await callOf(targetFor(m.key, sent), deadline);
          // (past its deadline: the call's timeout in its usual words, whatever the check said)
          assert.strictEqual(answered.code, 'DEVICE_NOT_RESPONDING');
          assert.ok(answered.at >= deadline, `${answered.at - deadline} ms: never before the call's own timer, which answers it first`);
          // (the pool was handed the call's deadline: it let the check go there, not at its own 1 s)
          assert.ok(errors.some((e) => e.startsWith(`validator: ${m.name}/a: input not validated: its call's own deadline (`)), JSON.stringify(errors));
          await warmed(shared);
          assert.deepStrictEqual(sent, [], 'its module never sent the call');
        } finally {
          shared.forget(m.key);
        }
      });

      it('its input passing only after the deadline (the moment its check is let go in): never sent, the usual timeout answer', async () => {
        const deadline = Date.now() + 100;
        const sent = [];
        const answered = await stubbed('validate', () => passAfter(deadline, null), () => callOf(targetFor('k-late', sent), deadline));
        assert.strictEqual(answered.code, 'DEVICE_NOT_RESPONDING');
        assert.deepStrictEqual(sent, [], 'its module never sent the call');
      });

      it('a hop\'s input bytes passing only after the deadline: never sent, the usual timeout answer', async () => {
        const deadline = Date.now() + 100;
        const sent = [];
        const answered = await stubbed('validateSerialized', () => passAfter(deadline, {refused: null, buffer: new ArrayBuffer(8)}),
          () => callOf(targetFor('k-late-hop', sent), deadline, {inputBytes: new ArrayBuffer(8)}));
        assert.strictEqual(answered.code, 'DEVICE_NOT_RESPONDING');
        assert.deepStrictEqual(sent, [], 'its module never sent the hop');
      });

      it('a job run\'s input passing after its deadline: its own JOB_TIMEOUT, never sent', async () => {
        const deadline = Date.now() + 100;
        const sent = [];
        const answered = await stubbed('validate', () => passAfter(deadline, null),
          () => callOf(targetFor('k-late-run', sent), deadline, {input: {n: 1}}, {timeoutAnswer: () => require('../../lib/job-control-common').timeoutError(100)}));
        assert.strictEqual(answered.code, 'JOB_TIMEOUT');
        assert.deepStrictEqual(sent, []);
      });

      it('a job run whose input passes after its deadline: the runtime\'s own JOB_TIMEOUT through the run\'s judging, never a module\'s forged code', async () => {
        const sent = [];
        const dev = Object.assign(targetFor('k-run', sent), {workerId: 4802, bindings: {d1: {identity: 'k', module: 'm', targets: new Set()}}});
        warned.length = 0;
        const answers = [];
        let checks = 0;
        // (the check passes a while after it was asked for, and so after the run's deadline, however long the run's
        // own setup took: the deadline ran from before the check was asked for)
        const RUN_MS = 1000;
        await stubbed('validate', () => { checks += 1; return passAfter(Date.now() + RUN_MS + 100, null); }, () => new Promise((resolve) => {
          dmLib().prototype.invokeJobs.call({}, dev, 'd1', SERVICE, 'a', {input: {n: 1}}, 'j-late', (err) => { answers.push(err && err.code); resolve(); }, {ownerKey: 'k', timeoutMs: RUN_MS});
        }));
        assert.strictEqual(checks, 1, 'its input was checked: the late pass is the path under test');
        assert.deepStrictEqual(answers, ['JOB_TIMEOUT']);
        assert.deepStrictEqual(sent, [], 'never sent');
        assert.ok(!warned.some((w) => /JOB_TIMEOUT/.test(w)), JSON.stringify(warned));
      });

      it('a check that fails after the deadline is answered as the call\'s timeout: a call\'s usual words, a job run\'s JOB_TIMEOUT', async () => {
        const deadline = Date.now() + 100;
        const failLate = () => passAfter(deadline, null).then(() => { throw new Error('the pool failed'); });
        const call = await stubbed('validate', failLate, () => callOf(targetFor('k-fail', []), deadline));
        assert.strictEqual(call.code, 'DEVICE_NOT_RESPONDING');
        const sent = [];
        const dev = Object.assign(targetFor('k-fail-run', sent), {workerId: 4803, bindings: {d1: {identity: 'k', module: 'm', targets: new Set()}}});
        const answers = [];
        const RUN_MS = 1000;
        await stubbed('validate', () => passAfter(Date.now() + RUN_MS + 100, null).then(() => { throw new Error('the pool failed'); }), () => new Promise((resolve) => {
          dmLib().prototype.invokeJobs.call({}, dev, 'd1', SERVICE, 'a', {input: {n: 1}}, 'j-fail', (err) => { answers.push(err && err.code); resolve(); }, {ownerKey: 'k', timeoutMs: RUN_MS});
        }));
        assert.deepStrictEqual([answers, sent], [['JOB_TIMEOUT'], []]);
      });

      it('already past its deadline: answered at once, never checked nor sent', async () => {
        const sent = [];
        let checked = 0;
        const answered = await stubbed('validate', () => { checked += 1; return Promise.resolve(null); }, () => callOf(targetFor('k-past', sent), Date.now() - 1));
        assert.deepStrictEqual([answered.code, checked, sent.length], ['DEVICE_NOT_RESPONDING', 0, 0]);
      });

      it('its deadline is read through a getter: a tightening before its check passes keeps it from its module', async () => {
        let deadline = Date.now() + 60000;
        const sent = [];
        const answered = await stubbed('validate', () => { deadline = Date.now() - 1; return Promise.resolve(null); }, () => callOf(targetFor('k-tight', sent), () => deadline));
        assert.strictEqual(answered.code, 'DEVICE_NOT_RESPONDING');
        assert.deepStrictEqual(sent, []);
      });

      it('the output checks are handed the call\'s deadline too (a value and bytes)', async () => {
        const seen = [];
        const deadline = Date.now() + 60000;
        const record = (which) => (checked, side, value, caller, notAfter) => { seen.push([which, side, typeof notAfter === 'function' ? notAfter() : notAfter]); return Promise.resolve(side === 'output' && which === 'validateSerialized' ? {refused: null, buffer: value} : null); };
        const {SerializedResult} = require('../../lib/serialized-result');
        await stubbed('validate', record('validate'), () => callOf(targetFor('k-out', []), deadline));
        assert.deepStrictEqual(seen.filter((x) => x[1] === 'output'), [['validate', 'output', deadline]]);
        seen.length = 0;
        const target = targetFor('k-out-bytes', []);
        target.sendInvokeActionMessage = (m, cb) => setImmediate(() => cb(null, new SerializedResult(new ArrayBuffer(8))));
        await stubbed('validate', record('validate'), () => stubbed('validateSerialized', record('validateSerialized'), () => callOf(target, deadline)));
        assert.deepStrictEqual(seen.filter((x) => x[1] === 'output'), [['validateSerialized', 'output', deadline]]);
      });
    });

    it('the default pool: one validator per spare CPU, 2 to 4', () => {
      assert.deepStrictEqual([1, 2, 3, 4, 5, 8, 64].map((c) => defaultValidatorWorkers(c)), [2, 2, 2, 3, 4, 4, 4]);
    });
  });

  // Lean worker step 2 (the reviewer's ruling (a) of 2026-11-13): a hop's
  // result is a v8.serialize buffer, transferred to a validator, checked
  // against the callee's output schema, and transferred back; never
  // deserialised on the main thread. A stall is a strike against the callee.
  describe('a serialized output (a hop\'s result)', () => {
    const v8 = require('v8');
    const bytesOf = (value) => { const b = v8.serialize(value); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
    const OUT = {type: 'object', properties: {n: {type: 'integer'}}, required: ['n']};
    const checkBytes = (m, buffer, p = pool) => p.checkSerialized(m.key, SERVICE, 'a', 'output', buffer);

    it('one that passes comes back as the same bytes, transferred both ways, and is never deserialised here', async () => {
      const m = moduleWith({type: 'object'}, {}, OUT);
      await warmed(pool);
      const sent = bytesOf({output: {n: 7}});
      const copy = Buffer.from(sent.slice(0));
      const real = v8.deserialize;
      let calls = 0;
      v8.deserialize = (...a) => { calls += 1; return real(...a); };
      let answer;
      try {
        answer = await checkBytes(m, sent);
      } finally {
        v8.deserialize = real;
      }
      assert.strictEqual(answer.refused, null);
      assert.strictEqual(sent.byteLength, 0, 'transferred, not copied');
      assert.ok(answer.buffer instanceof ArrayBuffer);
      assert.ok(Buffer.from(answer.buffer).equals(copy));
      assert.strictEqual(calls, 0);
    });

    it('one that fails is refused as the same value cloned is, with no bytes back', async () => {
      const m = moduleWith({type: 'object'}, {}, OUT);
      const answer = await checkBytes(m, bytesOf({output: {n: 'seven'}}));
      assert.strictEqual(answer.buffer, null);
      assert.strictEqual(codeOf(answer.refused), 'OUTPUT_DATA_VALIDATION_FAIL');
      const cloned = await checkOut(m, {n: 'seven'});
      assert.deepStrictEqual([answer.refused[0].message, answer.refused[1]], [cloned[0].message, cloned[1]]);
    });

    it('one that stalls its validator is refused VALIDATION_TIMEOUT, a strike against that module; the pool serves on', async () => {
      const m = moduleWith({type: 'object'}, {}, STALL);
      await warmed(pool);
      // compiled on the call path first (a module loaded after the validators started)
      assert.strictEqual((await checkBytes(m, bytesOf({output: [1, 2]}))).refused, null);
      const before = (pool.strikes.get(m.name) || []).length;
      const answer = await checkBytes(m, bytesOf({output: STALLING}));
      assert.strictEqual(answer.buffer, null);
      assert.strictEqual(codeOf(answer.refused), 'VALIDATION_TIMEOUT');
      // the strike counts when the stalled validator is replaced, which may
      // come after the answer (a call refused first as a late start): waited
      // for, with a bound, not assumed (CI's test (24) at 39d6606)
      const struck = () => (pool.strikes.get(m.name) || []).length;
      for (let w = 0; struck() < before + 1 && w < 10000; w += 20) await new Promise((res) => setTimeout(res, 20));
      assert.strictEqual(struck(), before + 1);
      await cooled();
      await warmed(pool);
      assert.strictEqual((await checkBytes(m, bytesOf({output: [1, 2]}))).refused, null);
    });

    it('bytes that are not a serialized value are refused DEVICE_INVOKE_EXCEPTION (the check failed to run), fail closed', async () => {
      const m = moduleWith({type: 'object'});
      const answer = await checkBytes(m, new Uint8Array([0xff, 0x0f, 0x01, 0x02]).buffer);
      assert.strictEqual(codeOf(answer.refused), 'DEVICE_INVOKE_EXCEPTION');
      assert.strictEqual(answer.buffer, null);
    });

    it('a validator\'s heap follows --maxOutputBytes: 256 MB up to a 48 MiB cap, then four times the cap and 64 MB more', () => {
      const MiB = 1024 * 1024;
      for (const [cap, mb] of [[undefined, 256], [8 * MiB, 256], [48 * MiB, 256], [64 * MiB, 320], [256 * MiB, 1088]]) {
        const p = new ValidatorPool({size: 1, maxOutputBytes: cap});
        try {
          assert.strictEqual(p.resourceLimits.maxOldGenerationSizeMb, mb, String(cap));
        } finally {
          p.close();
        }
      }
    });

    it('a module not loaded, or quarantined, is refused before anything is sent', async () => {
      const answer = await pool.checkSerialized('no-such#1', SERVICE, 'a', 'output', bytesOf({output: {}}));
      assert.strictEqual(codeOf(answer.refused), 'DEVICE_INVOKE_EXCEPTION');
      assert.strictEqual(answer.buffer, null);
    });
  });

  it('a module of 50 actions of 30 properties each (135 KB) compiles at load, per action, and every call answers', async () => {
    const props = Object.fromEntries(Array.from({length: 30}, (_, i) => [`p${i}`, {type: 'string', description: 'd'.repeat(60), maxLength: 100}]));
    const api = {device: {friendlyName: 'big-module', serviceList: {[SERVICE]: {actionList: Array.from({length: 50}, (_, i) => ({name: `a${i}`,
      input: {schema: `/s/a${i}/input`}, output: {schema: `/s/a${i}/output`}}))}}}};
    const schema = {$id: '#/', s: Object.fromEntries(Array.from({length: 50}, (_, i) => [`a${i}`, {input: {type: 'object', properties: props}, output: {type: 'object', properties: props}}]))};
    assert.ok(JSON.stringify(schema).length > 130000, String(JSON.stringify(schema).length));
    // the runtime's default compile budget (--validationCompileMs 10000)
    const p = newPool({compileMs: 10000});
    try {
      const key = 'big-module#1';
      p.register(key, 'big-module', JSON.stringify(api), JSON.stringify(schema));
      await warmed(p);
      const started = Date.now();
      assert.strictEqual(await p.warm(key), null);
      const warmMs = Date.now() - started;
      assert.ok(warmMs < 5000, `warm ${warmMs} ms`);
      for (let i = 0; i < 50; i += 7) {
        assert.strictEqual(await p.check(key, SERVICE, `a${i}`, 'input', {input: {p0: 'x'}}), null, `a${i}`);
      }
    } finally {
      p.close();
    }
  });

  it('a schema too slow to compile (700 bytes of anyOf) is refused at load within the compile budget, and is a strike', async () => {
    const defs = {l0: {type: 'object', properties: {a: {type: 'string'}, b: {type: 'integer'}}}};
    for (let i = 1; i <= 7; i++) defs[`l${i}`] = {anyOf: Array.from({length: 3}, () => ({$ref: `#/defs/l${i - 1}`}))};
    const quick = newPool({compileMs: 500});
    try {
      await whenReady(quick);
      const m = moduleWith({$ref: '#/defs/l7'}, {defs}, {type: 'object'}, quick);
      const {answer, ms, worst} = await whileTimed(() => quick.warm(m.key));
      assert.ok(answer != null && answer.timeout != null, JSON.stringify(answer));
      assert.ok(ms < 1100, `${ms} ms`);
      assert.ok(worst < 100, `${worst} ms late`);
    } finally {
      quick.close();
    }
  });

  it('a validator that replaced one compiles an action again before its check, and the check answers', async () => {
    const m = moduleWith({type: 'object', properties: {n: {type: 'integer'}}});
    await warmed(pool);
    assert.strictEqual(await pool.warm(m.key), null);
    for (const slot of pool.slots) await slot.worker.terminate();
    await new Promise((r) => setTimeout(r, 50));
    await warmed(pool);
    assert.strictEqual(await checkIn(m, {n: 1}), null);
    assert.strictEqual(codeOf(await checkIn(m, {n: 'x'})), 'INPUT_DATA_VALIDATION_FAIL');
  });

  it('a validator that ends while it validates refuses its request, and is replaced', async () => {
    const m = moduleWith(STALL);
    await warmed(pool);
    const pending = checkIn(m, STALLING);
    let slot = null;
    for (let waited = 0; slot == null && waited < 5000; waited += 10) {
      await new Promise((r) => setTimeout(r, 10));
      slot = pool.slots.find((s) => s.current != null && s.current.key === m.key && s.current.phase === 'run');
    }
    assert.ok(slot != null, 'the request is being validated');
    await slot.worker.terminate();
    const started = Date.now();
    assert.strictEqual(codeOf(await pending), 'VALIDATION_TIMEOUT');
    assert.ok(Date.now() - started < TIMEOUT_MS, 'refused when it ended, not at the deadline');
    await cooled();
    await warmed(pool);
    assert.strictEqual(await checkIn(moduleWith({type: 'object'}), {}), null);
  });

  it('a replaced validator\'s place is taken at once by a ready spare: during a flood just after a replacement, another module still checks in, no start awaited', async () => {
    const p = newPool();
    try {
      await warmed(p);
      for (let w = 0; !(p.spare && p.spare.ready) && w < 30000; w += 20) await new Promise((r) => setTimeout(r, 20));
      // every validator started from here on stays booting until the end:
      // a check that waited for a start would never be served
      const before = new Set([...p.slots, p.spare]);
      const spare = p.spare;
      const held = holdReady(p, (slot) => !before.has(slot));
      const flood = moduleWith(STALL, {}, {type: 'object'}, p);
      const quiet = moduleWith({type: 'object', properties: {n: {type: 'integer'}}}, {}, {type: 'object'}, p);
      // one validator replaced (a slow input), then a flood at once (its
      // module cooled down: the flood itself is refused in the queue)
      const replaced = p.respawns.length;
      assert.strictEqual(codeOf(await checkIn(flood, STALLING, p)), 'VALIDATION_TIMEOUT');
      const flooded = Array.from({length: 5}, () => checkIn(flood, STALLING, p));
      // (a stall's refusal may come before its validator is replaced: the
      // replacement waited for, then the spare in its place in that same
      // step, never later)
      for (let w = 0; p.respawns.length === replaced && w < 5000; w += 20) await new Promise((r) => setTimeout(r, 20));
      assert.ok(p.respawns.length > replaced, 'the stalled validator replaced');
      assert.ok(p.slots.includes(spare) && spare.ready, 'the ready spare took the replaced place at once');
      // (bounded: a check that waited for a start would wait out the file's timeout, naming no cause)
      let bound = null;
      const waitedForStart = new Promise((resolve) => { bound = setTimeout(() => resolve('waited for a start'), 10000); });
      try {
        assert.strictEqual(await Promise.race([checkIn(quiet, {n: 1}, p), waitedForStart]), null);
      } finally {
        clearTimeout(bound);
      }
      // (the hold engaged: the new spare booted, its ready held)
      for (let w = 0; held.count === 0 && w < 30000; w += 20) await new Promise((r) => setTimeout(r, 20));
      assert.ok(held.count >= 1 && !p.spare.ready, 'a validator started since was held booting');
      held.release();
      await Promise.all(flooded);
    } finally {
      p.close();
    }
  });

  it('replacements back off when they keep happening: none, then 100 ms, doubling, up to 5 s', () => {
    assert.deepStrictEqual([1, 2, 3, 4, 8, 20].map(respawnDelay), [0, 100, 200, 400, 5000, 5000]);
  });

  it('a value that cannot be cloned is refused, not sent, and the queue goes on', async () => {
    const m = moduleWith({type: 'object'});
    await warmed(pool);
    const [bad, good] = await Promise.all([checkIn(m, {f: () => 1}), checkIn(m, {})]);
    assert.strictEqual(codeOf(bad), 'DEVICE_INVOKE_EXCEPTION');
    assert.strictEqual(good, null);
  });

  it('a safety check that fails to run refuses the module (fail closed)', async () => {
    pool.register('broken#1', 'broken', JSON.stringify({device: {friendlyName: 'broken'}}), 12345);
    await warmed(pool);
    const problem = await pool.safety('broken#1');
    assert.ok(problem != null && /failed to run/.test(problem.reason), JSON.stringify(problem));
  });

  it('the value checked is the structured clone the module\'s worker receives: a getter on a class is not there', async () => {
    const m = moduleWith({type: 'object', properties: {n: {type: 'integer'}}, required: ['n']});
    class Num { get n() { return 1; } }
    await warmed(pool);
    assert.strictEqual(codeOf(await checkIn(m, new Num())), 'INPUT_DATA_VALIDATION_FAIL');
    assert.strictEqual(await checkIn(m, {n: 1}), null);
  });

  // Homes (the RSS split of 2026-11-14): a module is compiled on one
  // validator, its home (FNV-1a of its name, modulo the pool's size), not
  // on every validator. Its checks go to its home when the home is free; to
  // another free validator when the home is busy, respawning or gone, which
  // compiles the action there on that first check and keeps it. Homes decide
  // only where a request goes: every fairness rule above stays. The spare is
  // kept from the start and warms nothing; it takes a failed validator's
  // place at once, and compiles that slot's home modules as their checks
  // come (a compile in the background would make it unservable meanwhile).
  describe('homes', () => {
    let homeIndex = null;
    before(() => { ({homeIndex} = require('../../lib/validator-pool')); });
    // `n` module names whose home in a pool of `size` is `home`
    const namesHomedAt = (home, size, n) => {
      const out = [];
      for (let i = 0; out.length < n && i < 10000; i++) {
        const name = `home-module-${names}-${i}`;
        if (homeIndex(name, size) === home) out.push(name);
      }
      return out;
    };
    const checkFrom = (p, m, input, caller) => p.check(m.key, SERVICE, 'a', 'input', {input: input}, caller);
    const compiledOn = (p, key) => p.slots.map((s, i) => [i, s.compiled.get(key)]).filter(([, c]) => c != null).map(([i]) => i);
    const QUIET = {type: 'object', properties: {n: {type: 'integer'}}};

    it('a module\'s warm compile runs on its home only, and the spare warms nothing', async () => {
      const p = newPool();
      try {
        await warmed(p);
        const ms = [0, 1, 0, 1].map((home, i) => moduleWith(QUIET, {}, {type: 'object'}, p, namesHomedAt(home, 2, i + 1)[i]));
        for (const m of ms) assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        for (const m of ms) assert.deepStrictEqual(compiledOn(p, m.key), [homeIndex(m.name, 2)], `${m.name} compiled on ${compiledOn(p, m.key)}`);
        assert.strictEqual(p.spare.compiled.size, 0, 'the spare warmed nothing');
        assert.strictEqual(p.spare.loaded.size, 0, 'nor holds any module');
      } finally {
        p.close();
      }
    });

    it('a check goes to its module\'s home when the home is free', async () => {
      const p = newPool();
      try {
        await warmed(p);
        // homed on the second validator: a dispatch that takes the first free
        // validator would send it to the first
        const m = moduleWith(QUIET, {}, {type: 'object'}, p, namesHomedAt(1, 2, 1)[0]);
        assert.strictEqual(await p.warm(m.key), null);
        const before = p.slots.map((s) => s.sent);
        for (let i = 0; i < 5; i++) assert.strictEqual(await checkIn(m, {n: i}, p), null);
        assert.deepStrictEqual(p.slots.map((s, i) => s.sent - before[i]), [0, 5]);
      } finally {
        p.close();
      }
    });

    it('a check whose home is busy runs on another validator, which compiles the action there and keeps it', async () => {
      const p = newPool();
      try {
        await warmed(p);
        const [aName, bName] = namesHomedAt(0, 2, 2);
        const a = moduleWith(STALL, {}, {type: 'object'}, p, aName);
        const b = moduleWith(QUIET, {}, {type: 'object'}, p, bName);
        assert.strictEqual(await p.warm(a.key), null);
        assert.strictEqual(await p.warm(b.key), null);
        await warmed(p);
        assert.deepStrictEqual(compiledOn(p, b.key), [0]);
        // a's slow input holds the home both share
        const stalled = checkFrom(p, a, STALLING, 'u_stall');
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(p.slots[0].current != null && p.slots[0].current.key, a.key, 'the home is busy');
        assert.strictEqual(await checkIn(b, {n: 1}, p), null);
        assert.ok(p.slots[1].compiled.get(b.key) != null, 'compiled where it spilled');
        assert.notStrictEqual(p.slots[1].compiled.get(b.key), 'all', 'only the action checked');
        await stalled;
      } finally {
        p.close();
      }
    });

    it('a spilled check whose compile outlasts its deadline is refused for that check only, with no strike; its home compiled it within the budget', async () => {
      // slow to compile (about a second), quick to validate once compiled
      const props = Object.fromEntries(Array.from({length: 1500}, (_, i) => [`p${i}`, {type: 'string', maxLength: 10, pattern: `^x${i}`}]));
      const p = newPool({compileMs: 30000});
      try {
        await warmed(p);
        const [aName, bName] = namesHomedAt(0, 2, 2);
        const a = moduleWith(STALL, {}, {type: 'object'}, p, aName);
        const b = moduleWith({type: 'object', properties: props}, {}, {type: 'object'}, p, bName);
        assert.strictEqual(await p.warm(a.key), null);
        assert.strictEqual(await p.warm(b.key), null, 'compiled on its home within the compile budget');
        await warmed(p);
        const stalled = checkFrom(p, a, STALLING, 'u_stall');
        await new Promise((r) => setTimeout(r, 30));
        const t = Date.now();
        assert.strictEqual(codeOf(await checkFrom(p, b, {p1: 'x1'}, 'u_b')), 'VALIDATION_TIMEOUT');
        assert.ok(Date.now() - t < TIMEOUT_MS + 300, `${Date.now() - t} ms: never past the check's own deadline`);
        assert.strictEqual((p.strikes.get(b.name) || []).length, 0, 'no strike');
        assert.ok(!p.quarantined.has(b.name));
        await stalled;
        // the home serves it as before
        await warmed(p);
        assert.strictEqual(await checkFrom(p, b, {p1: 'x1'}, 'u_c'), null);
      } finally {
        p.close();
      }
    });

    it('a home that fails: its module is answered by another validator meanwhile, with no strike; the spare takes the place and compiles only that slot\'s home modules', async () => {
      const p = newPool();
      try {
        await warmed(p);
        const [aName, bName] = namesHomedAt(0, 2, 2);
        const [cName] = namesHomedAt(1, 2, 1);
        const a = moduleWith(STALL, {}, {type: 'object'}, p, aName);
        const b = moduleWith(QUIET, {}, {type: 'object'}, p, bName);
        const c = moduleWith(QUIET, {}, {type: 'object'}, p, cName);
        for (const m of [a, b, c]) assert.strictEqual(await p.warm(m.key), null);
        await warmed(p);
        const spare = p.spare;
        const home = p.slots[0];
        // a's slow input stalls the home past its deadline: the home is
        // replaced. Either way it's refused (lib/validator-pool.js
        // onDeadline): on time, the home is failed first and then the check
        // answered; started late, answered first and the home failed a full
        // budget after its start. So the replacement is waited for, within
        // one budget (#344: CI took the late way, and the old assertion
        // here, failing, diffed two slots and took the runner)
        assert.strictEqual(codeOf(await checkFrom(p, a, STALLING, 'u_stall')), 'VALIDATION_TIMEOUT');
        for (const until = Date.now() + TIMEOUT_MS + 2000; p.slots[0] === home && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
        sameRef(p.slots[0], spare, 'the ready spare took the place, nothing else');
        assert.strictEqual(spare.compiled.size, 0, 'and warmed nothing');
        assert.strictEqual(await checkIn(b, {n: 1}, p), null);
        assert.strictEqual(await checkIn(c, {n: 1}, p), null);
        assert.strictEqual((p.strikes.get(b.name) || []).length, 0);
        assert.ok(spare.compiled.get(c.key) == null, 'c (homed elsewhere, its home free) never reached the spare');
      } finally {
        p.close();
      }
    });
  });

  describe('homes, a replacement', () => {
    let homeIndex = null;
    before(() => { ({homeIndex} = require('../../lib/validator-pool')); });
    const namesHomedAt = (home, size, n) => {
      const out = [];
      for (let i = 0; out.length < n && i < 10000; i++) {
        const name = `rhome-module-${names}-${i}`;
        if (homeIndex(name, size) === home) out.push(name);
      }
      return out;
    };

    // Both ways a stalled check is refused (lib/validator-pool.js onDeadline):
    // on time, its validator is failed at once; started late (any time after
    // it was queued, its wait using part of its deadline), it is refused as a
    // wait, and its validator is failed a full budget after its start. Either
    // way slot 0 is replaced within one budget of the refusal, so the case
    // waits for that, never assumes it happened by the answer (#237: CI took
    // the late way on a docs-only change). The late way is also forced:
    // send() delayed 100 ms past the queueing.
    for (const late of [false, true]) {
      it(`with no ready spare, a fresh replacement warms its slot's home modules, and only those, before it takes a call${late ? ' (the check started late)' : ''}`, async () => {
        const p = newPool();
        try {
          await warmed(p);
          const [aName, bName] = namesHomedAt(0, 2, 2);
          const [cName] = namesHomedAt(1, 2, 1);
          const a = moduleWith(STALL, {}, {type: 'object'}, p, aName);
          const b = moduleWith({type: 'object'}, {}, {type: 'object'}, p, bName);
          const c = moduleWith({type: 'object'}, {}, {type: 'object'}, p, cName);
          for (const m of [a, b, c]) assert.strictEqual(await p.warm(m.key), null);
          await warmed(p);
          // no spare at all: the pool's spare taken out (a successor would boot
          // in under the stall's 300 ms on a fast machine, and take the place)
          const spare = p.spare;
          p.spare = null;
          spare.ending = true;
          await spare.worker.terminate();
          if (late) {
            const send = p.send.bind(p);
            p.send = (slot, req) => {
              for (const until = Date.now() + 100; Date.now() < until;) { /* the check starts late */ }
              p.send = send;
              return send(slot, req);
            };
          }
          // the home of a and b stalls past its deadline: no ready spare, so a
          // fresh replacement takes slot 0, within one budget of the refusal
          const home = p.slots[0];
          assert.strictEqual(codeOf(await p.check(a.key, SERVICE, 'a', 'input', {input: STALLING}, 'u_stall')), 'VALIDATION_TIMEOUT');
          for (const until = Date.now() + TIMEOUT_MS + 2000; p.slots[0] === home && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
          notSameRef(p.slots[0], home, 'slot 0 replaced within one budget of the refusal');
          assert.ok(p.slots[0].replacement, 'a fresh replacement in slot 0');
          // its warm-up done: the slots ready and idle (not warmed(), which also
          // waits for a ready spare, and this pool has none)
          for (const until = Date.now() + 30000; !(p.slots.every((x) => x.ready && x.background.size === 0)) && Date.now() < until;) await new Promise((r) => setTimeout(r, 20));
          assert.ok(p.slots.every((x) => x.ready && x.background.size === 0), 'the replacement warmed up within 30 s');
          assert.strictEqual(p.slots[0].compiled.get(a.key), 'all');
          assert.strictEqual(p.slots[0].compiled.get(b.key), 'all');
          assert.strictEqual(p.slots[0].compiled.get(c.key), undefined, 'c is homed on slot 1');
        } finally {
          p.close();
        }
      });
    }

    // #217's review: the attacker's slow input pinned on the victim module's
    // home (after its warm, the home is where its action is compiled, so a
    // check of it is placed there first); the victim's trivial check then
    // finds the home busy and runs on a validator where the action is cold,
    // and is served: a primed validator compiles it within the bound. With
    // two validators a module holds one at a time (its share), so there the
    // victim waits out the attacker's stall in the queue, as on master: the
    // case "one slow input a second to module B ... (2 validators)" above.
    for (const size of [3]) {
      it(`a slow input pinned on a module's home (${size} validators): another caller's trivial check of it, spilled to a cold validator, is served`, async () => {
        const p = newPool({size: size});
        try {
          await warmed(p);
          const b = moduleWith({type: 'object', properties: {s: {type: 'string', pattern: '^(\\w|a)+$'}}}, {}, {type: 'object'}, p, namesHomedAt(0, size, 1)[0]);
          assert.strictEqual(await p.warm(b.key), null);
          await warmed(p);
          assert.deepStrictEqual(p.slots.map((s) => s.compiled.get(b.key) != null), p.slots.map((_, i) => i === 0), 'compiled on its home only');
          const attack = p.check(b.key, SERVICE, 'a', 'input', {input: {s: `${'a'.repeat(30)}!`}}, 'u_attacker');
          for (let w = 0; !(p.slots[0].current != null && p.slots[0].current.meta.caller === 'u_attacker') && w < 2000; w += 5) await new Promise((r) => setTimeout(r, 5));
          assert.ok(p.slots[0].current != null && p.slots[0].current.meta.caller === 'u_attacker', 'the attacker holds the home');
          const answering = p.check(b.key, SERVICE, 'a', 'input', {input: {s: 'abc'}}, 'u_legit');
          const at = takenAtOnce(p, b.key, 'u_legit');
          assert.ok(at > 0, `taken at once by a validator other than its home (slot ${at}; -1: queued)`);
          const taker = p.slots[at];   // (the validator itself: its place may be another's by the answer)
          const answer = await answering;
          assert.strictEqual(answer, null, `refused: ${JSON.stringify(answer && answer[0] && answer[0].code)}`);
          assert.ok(taker.compiled.get(b.key) != null, 'it ran where the action was cold, compiled there');
          await attack;
        } finally {
          p.close();
        }
      });
    }

    it('a load\'s warm compile waits for its home only a little: a home that stays busy does not fail the load', async () => {
      const p = newPool({timeoutMs: 3000});
      try {
        await warmed(p);
        const [aName, bName] = namesHomedAt(0, 2, 2);
        const a = moduleWith(STALL, {}, {type: 'object'}, p, aName);
        assert.strictEqual(await p.warm(a.key), null);
        // a's slow inputs hold the home, one after another, longer than the
        // warm's short wait
        const holds = Array.from({length: 3}, (_, i) => p.check(a.key, SERVICE, 'a', 'input', {input: STALLING}, `u_hold${i}`));
        await new Promise((r) => setTimeout(r, 30));
        const b = moduleWith({type: 'object'}, {}, {type: 'object'}, p, bName);
        const t = Date.now();
        assert.strictEqual(await p.warm(b.key), null, 'warmed elsewhere');
        assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
        await Promise.all(holds);
      } finally {
        p.close();
      }
    });
  });

  it('ajv\'s log lines are bounded: one per module per level, cut, escaped', async () => {
    warned.length = 0;
    const m = moduleWith({type: 'object', properties: {
      a: {type: 'number', minLength: 1}, b: {type: 'number', maxLength: 2}, c: {type: 'number', pattern: `x\n${'y'.repeat(1000)}`}}});
    await warmed(pool);
    await checkIn(m, {a: 1});
    // ajv warns three times here (strictTypes): one line reaches the log
    const mine = warned.filter((l) => l.includes(m.name));
    assert.strictEqual(mine.length, 1, mine.join('\n'));
    assert.ok(mine[0].length < 600 && !mine[0].includes('\n'));
  });
});
