// A module's input and output are checked in a validator worker, in code the
// module cannot reach, off the main thread (lean worker, step 1(b):
// docs/superpowers/specs/2026-11-13-lean-worker-design.md section 4, as
// revised on #152). A value its validation takes seconds over is refused
// at the deadline (--validationTimeoutMs 300 here) while the server answers. The fixture
// (test/fixtures/main-checked) would turn off its own worker's validation on
// request, replacing the runtime's Service and validator in its worker's
// require.cache with ones that accept anything; a lean worker holds neither
// (step 3), so it finds nothing to turn off. Either way:
// - a bad input never reaches the worker (take counts its runs);
// - a bad output is refused;
// - over a hop routed through the main thread too (main-checked-caller);
// - each answer is the one single-thread mode gives, where the module's own
//   validation is not touched: the same status, code, text and fault (but
//   for worker mode's own rule, unchanged: an error that crossed back from a
//   worker is answered with its code's catalogue text, so a name in the
//   message, such as the unknown action's, is not repeated);
// - the order of the checks is kept: an unknown service or action is
//   answered as such, whatever the input.
// A direct peer channel's call is checked by the main thread's validators
// too (lean worker step 4): its input before the callee's handler runs, its
// output before the caller sees it. A module that tampers with its own
// worker changes neither.
const assert = require('assert');
const path   = require('path');
const {ROOT, startServer, stopServer, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {deviceIDForName} = require('../../lib/call-address');
const {STALL_MEMORY_MS} = require('../../lib/validator-pool');

const PORT    = testPort(9749);
const KEY     = 'main-checked-key';
const OTHER_KEY = 'main-checked-other-key';
const AUTH    = require('../helpers/private-auth').privateAuth(path.join(__dirname, '41-auth.json'));
const CALLEE  = path.join(ROOT, 'test', 'fixtures', 'main-checked');
const CALLER  = path.join(ROOT, 'test', 'fixtures', 'main-checked-caller');
const SERVICE = 'urn:countinghouse-test:serviceID:checkService';

const invoke = (actionName, input, serviceID) => post(PORT, KEY, `/devices/${deviceIDForName('main-checked')}/invoke-action`,
  {serviceID: serviceID || SERVICE, actionName: actionName, input: input});
// The floods' own key: an input's stalls are held against its caller (the
// review of #165), so KEY, which the other cases use, is never throttled.
const FLOOD_KEY = 'main-checked-flood-key';
const flood = (actionName, input) => post(PORT, FLOOD_KEY, `/devices/${deviceIDForName('main-checked')}/invoke-action`,
  {serviceID: SERVICE, actionName: actionName, input: input});
const hop = (action, args) => post(PORT, KEY, `/devices/${deviceIDForName('main-checked-caller')}/invoke-action`,
  {serviceID: 'urn:countinghouse-test:serviceID:callerService', actionName: 'hop', input: {action: action, args: args}});
const count = async () => (await invoke('count', {})).body.output;
const tamper = async () => (await invoke('tamper', {})).body.output;

// The calls whose answers are compared with single-thread mode's.
const REFUSALS = {
  badInput:       () => invoke('take', {n: 'not an integer'}),
  extraInputKey:  () => invoke('take', {n: 1, more: true}),
  badOutputType:  () => invoke('give', {kind: 'badType'}),
  extraOutputKey: () => invoke('give', {kind: 'extraKey'}),
  noOutput:       () => invoke('give', {kind: 'noOutput'}),
  unknownAction:  () => invoke('nowhere', {n: 'not an integer'}),
  unknownService: () => invoke('take', {n: 'not an integer'}, 'urn:countinghouse-test:serviceID:nowhere')
};
const CODES = {
  badInput: 'INPUT_DATA_VALIDATION_FAIL', extraInputKey: 'INPUT_DATA_VALIDATION_FAIL',
  badOutputType: 'OUTPUT_DATA_VALIDATION_FAIL', extraOutputKey: 'OUTPUT_DATA_VALIDATION_FAIL',
  // (a missing service answers as a missing action: post-rel caller 400)
  noOutput: 'OUTPUT_DATA_VALIDATION_FAIL', unknownAction: 'ACTION_NOT_FOUND', unknownService: 'ACTION_NOT_FOUND'
};

// Single-thread mode's answer as worker mode gives it: an error that crosses
// back from a worker is remade from its code (CountinghouseError.fromReply),
// so its message is the catalogue's text, without the name that single-thread
// mode adds. A refusal the main thread makes goes through the same decoding.
function asWorkerMode(answer) {
  const {CountinghouseError} = require('../../lib/countinghouse-error');
  return {status: answer.status, body: Object.assign({}, answer.body, {message: new CountinghouseError(answer.body.code).message})};
}

const SERVER_ARGS = ['--authConfigPath', AUTH, '--loadModule', CALLEE, '--loadModule', CALLER];
// The default sandbox, and none.
// (audit, where a module trying to turn off its worker's validation gets
// furthest: under enforce its require('worker_threads') is refused first)
const MAIN_ROUTED = [{label: 'audit', args: ['--moduleSandbox', 'audit']}, {label: 'no module sandbox', args: ['--moduleSandbox', 'off']}];

describe('sandbox 41: a module\'s input and output are checked on the main thread', function() {
  this.timeout(120000);
  const singleThread = {};

  describe('single-thread mode (the answers to compare with)', () => {
    let server = null;
    before(async () => { server = await startServer(PORT, SERVER_ARGS.concat(['--no-workerThread'])); });
    after(() => stopServer(server));

    it('refuses each call, with its code', async () => {
      for (const name of Object.keys(REFUSALS)) {
        const r = await REFUSALS[name]();
        assert.strictEqual(r.body.code, CODES[name], `${name}: ${JSON.stringify(r.body)}`);
        singleThread[name] = r;
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
      assert.deepStrictEqual(await tamper(), {tampered: false}, 'single-thread mode: the fixture leaves the main thread alone');
    });
  });

  MAIN_ROUTED.forEach((mode) => describe(`worker mode, ${mode.label}, hops through the main thread`, () => {
    let server = null;
    before(async () => {
      server = await startServer(PORT, SERVER_ARGS.concat(['--workerThread', '--no-directPeerChannels', '--validationTimeoutMs', '300', '--maxOutputBytes', '100000'], mode.args));
    });
    after(() => stopServer(server));

    // A lean worker holds no validation of its own (lean worker step 3): the
    // runtime's Service and validator are not in its require.cache, so the
    // module finds nothing to turn off, and the main thread's checks below
    // are the only ones.
    it('the module finds no validation of its worker\'s own to turn off (lean worker)', async () => {
      assert.deepStrictEqual(await tamper(), {tampered: false});
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    it('a bad input is refused, and never reaches the worker', async () => {
      const r = await REFUSALS.badInput();
      assert.strictEqual(r.body.code, 'INPUT_DATA_VALIDATION_FAIL', JSON.stringify(r.body));
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    it('every refusal is single-thread mode\'s answer: status, code, text and fault', async () => {
      for (const name of Object.keys(REFUSALS)) {
        const r = await REFUSALS[name]();
        assert.deepStrictEqual({status: r.status, body: r.body}, asWorkerMode(singleThread[name]), name);
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    it('a service or action named like an Object.prototype member is not found, and nothing runs', async () => {
      for (const name of ['constructor', '__proto__', 'toString']) {
        const action = await invoke(name, {n: 'not an integer'});
        assert.deepStrictEqual([action.status, action.body.code], [404, 'ACTION_NOT_FOUND'], `action ${name}: ${JSON.stringify(action.body)}`);
        const service = await invoke('take', {n: 'not an integer'}, name);
        // (a missing service answers as a missing action: post-rel caller 400)
        assert.deepStrictEqual([service.status, service.body.code], [404, 'ACTION_NOT_FOUND'], `service ${name}: ${JSON.stringify(service.body)}`);
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    // another caller: one caller has one validation in flight across the pool
    // (the review of #165), so a flood's own key would wait behind it
    const ping = () => post(PORT, OTHER_KEY, `/devices/${deviceIDForName('main-checked-caller')}/invoke-action`,
      {serviceID: 'urn:countinghouse-test:serviceID:callerService', actionName: 'ping', input: {}});
    // the runtime's own line for each check it refused: a stall at its deadline, or a wait in the queue (an error's
    // text is its `e`, a warning's its `msg`)
    const textOf = (l) => { try { const o = JSON.parse(l); return (typeof o.e === 'string') ? o.e : (typeof o.msg === 'string') ? o.msg : l; } catch (e) { return l; } };
    const checkLines = () => server.output.split('\n').filter((l) => l.includes('validator: ')).map(textOf);
    // a queued check's refusal, or a check started late (its wait used most of its deadline), refused as a wait
    // and never a stall of its own; or one its call's own deadline cut: never a stall, a strike or a cool-down
    const WAIT = / input not validated: (its wait in the queue|its call's own deadline) \(\d+ ms\)(; it waited \d+ ms in the queue|; its validator idle \S+ s before it, checking \d+ ms)$/;
    const refusedOf = (action) => checkLines().filter((l) => l.startsWith(`validator: main-checked/${action}: `) && l.includes(' not validated: '));
    // Another module's call during a slow check: answered, with its output, within 10 s, and the runtime refused
    // none of its checks (no line names its module: no wait in the queue, no stall, no strike, no cool-down).
    // No clock: the slow input never finishes validating (slow's pattern on 40 a's and a '!' backtracks 2^40
    // times), so an answer at all shows the main thread was free (and the flood, valid but slow, is refused at its
    // deadline, which a check on the main thread would pass); that another module's check is taken by a
    // validator at once is pinned without load in module-loading/24 (the fairness during a flood, one caller's slow
    // inputs to A while B is taken at once, and an input's stall replacing the validator and nothing else).
    async function pingAnswered(label) {
      const linesBefore = checkLines().length;
      const r = await Promise.race([ping(), new Promise((resolve) => setTimeout(() => resolve(null), 10000).unref())]);
      assert.ok(r != null, `${label}: another module's call not answered within 10 s\n${checkLines().join('\n')}`);
      assert.ok(r.status === 200 && r.body != null && r.body.output != null && r.body.output.pong === true, `${label}: status ${r.status}, ${JSON.stringify(r.body)}\n${checkLines().join('\n')}`);
      const named = checkLines().slice(linesBefore).filter((l) => l.startsWith('validator: main-checked-caller/') || l.startsWith('validator: main-checked-caller:'));
      assert.deepStrictEqual(named, [], `${label}: the runtime refused a check of another module's call`);
    }
    // KEY's plain call to main-checked/slow until it is served. A validator that missed a deadline is being replaced,
    // and a module holds at most all but one of the validators that are up, so on a loaded machine the call may wait
    // in the queue and be refused at its deadline: load, never a cool-down. Each refusal on the way must be the
    // runtime's own line for a wait in the queue; any other answer, or a line naming anything else (a stall, a
    // strike, a throttle), fails at once with the lines. (A queue wait is never a stall: KEY is never throttled.)
    async function servedAfterQueueWaits(label) {
      const until = Date.now() + 30000;
      for (let n = 1; ; n++) {
        const before = refusedOf('slow').length;
        const r = await invoke('slow', {s: 'abc'});
        if (r.status === 200) return r;
        const code = (r.body != null) ? r.body.code : undefined;
        assert.ok(r.status === 500 && code === 'VALIDATION_TIMEOUT', `${label}, try ${n}: status ${r.status}, code ${code}\n${checkLines().join('\n')}`);
        // (the log arrives after the answer, on another pipe: waited for, bounded)
        await waitFor(() => refusedOf('slow').length > before, 10000, `${label}, try ${n}: its refusal logged`, () => checkLines().join('\n'));
        const fresh = refusedOf('slow').slice(before);
        assert.deepStrictEqual(fresh.filter((l) => !WAIT.test(l)), [], `${label}, try ${n}: refused, but not as a wait in the queue`);
        assert.ok(Date.now() < until, `${label}: not served within 30 s\n${checkLines().join('\n')}`);
      }
    }

    it('a value its validation takes seconds over is refused at the deadline, and another module answers meanwhile', async () => {
      const slowBefore = refusedOf('slow').length;
      const slow = flood('slow', {s: `${'a'.repeat(40)}!`});
      await new Promise((r) => setTimeout(r, 50));
      await pingAnswered('during the slow input');
      const r = await slow;
      assert.ok(['VALIDATION_TIMEOUT', 'INPUT_DATA_VALIDATION_FAIL'].includes(r.body.code), JSON.stringify(r.body));
      // (its own line first, so it is never read as the plain call's below)
      if (r.body.code === 'VALIDATION_TIMEOUT') await waitFor(() => refusedOf('slow').length > slowBefore, 10000, 'the slow input\'s refusal logged', () => checkLines().join('\n'));
      // An input's stall cools nothing down: another caller's plain value to the module is validated, once a
      // validator is free (the stalled one is being replaced). That nothing else follows a stall is pinned without
      // load in module-loading/24.
      await servedAfterQueueWaits('a plain value after the stall');
    });

    // (That a call timed out in the queue is never validated nor sent on is
    // shown server-free, by the pool's count of what it sent: module-loading 24.)
    it('during a flood of one module\'s slow inputs, another module answers at once, and the flood is refused at the deadline', async () => {
      const stallBefore = refusedOf('stall').length;
      const stalling = Array.from({length: 20000}, (_, i) => ({i}));
      const flooded = Array.from({length: 4}, () => flood('stall', {items: stalling}));
      await new Promise((r) => setTimeout(r, 100));
      for (let i = 0; i < 3; i++) await pingAnswered(`during the flood, call ${i + 1}`);
      const floodAnswers = await Promise.all(flooded);
      for (const r of floodAnswers) assert.ok(['VALIDATION_TIMEOUT', 'VALIDATION_CALLER_THROTTLED'].includes(r.body.code), JSON.stringify(r.body));
      // each refusal at the deadline logged first (a throttled call is refused before it is queued, with no line)
      const timedOut = floodAnswers.filter((r) => r.body.code === 'VALIDATION_TIMEOUT').length;
      await waitFor(() => refusedOf('stall').length - stallBefore >= timedOut, 10000, 'the flood\'s refusals logged', () => checkLines().join('\n'));
      // the flood's last validators finish or are replaced before the next cases' calls: KEY's plain call is served
      await servedAfterQueueWaits('a plain value after the flood');
    });

    it('an output over --maxOutputBytes is refused in the module\'s worker, naming the module and the action', async () => {
      const r = await invoke('big', {n: 200000});
      assert.strictEqual(r.body.code, 'OUTPUT_TOO_LARGE', `${JSON.stringify(r.body)}\n${server.output.slice(-3000)}`);
      assert.match(r.body.message, /^main-checked\/big: its output is \d+ bytes, over the 100000-byte limit \(--maxOutputBytes\)/);
      assert.strictEqual((await invoke('big', {n: 1000})).status, 200);
    });

    it('a valid call runs, once', async () => {
      const r = await invoke('take', {n: 7});
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.deepStrictEqual(await count(), {takes: 1, tampered: false});
      assert.strictEqual((await invoke('give', {kind: 'good'})).status, 200);
    });

    it('over a hop: a bad input never reaches the called worker, and a bad output is refused', async () => {
      const before = (await count()).takes;
      const bad = await hop('take', {n: 'not an integer'});
      assert.deepStrictEqual(bad.body, {output: {code: 'INPUT_DATA_VALIDATION_FAIL'}}, JSON.stringify(bad.body));
      assert.strictEqual((await count()).takes, before);
      for (const kind of ['badType', 'extraKey', 'noOutput']) {
        const r = await hop('give', {kind: kind});
        assert.deepStrictEqual(r.body, {output: {code: 'OUTPUT_DATA_VALIDATION_FAIL'}}, `${kind}: ${JSON.stringify(r.body)}`);
      }
      const good = await hop('take', {n: 3});
      assert.strictEqual(good.status, 200, JSON.stringify(good.body));
      assert.strictEqual((await count()).takes, before + 1);
    });

    // The review of #165: a hop's input stalls count against the CALLING
    // module, whatever end user's key it hops for, so a module cannot spread
    // them over its users' ids. Last in this server: it leaves
    // main-checked-caller throttled on main-checked for a minute.
    it('stalling hops, each under an end user\'s key of its own, throttle the calling module; another key\'s own calls keep passing', async function () {
      // (above the hops' bound, 90 s, with one more pass and the last ping's 30 s: a slow run fails on its own
      // message, never on mocha's)
      this.timeout(180000);
      const ROTATING = Object.keys(require('./41-auth.json')).filter((k) => /^main-checked-rotating-\d+$/.test(k)).length;
      const slowHop = (n) => post(PORT, `main-checked-rotating-${n}`, `/devices/${deviceIDForName('main-checked-caller')}/invoke-action`,
        {serviceID: 'urn:countinghouse-test:serviceID:callerService', actionName: 'hop', input: {action: 'slow', args: {s: `${'a'.repeat(40)}!`}}});
      // Slow hops, a new key each, until the calling module is refused. Not a fixed count: a hop that waited in the
      // queue behind the last stall (its validator not yet replaced) is refused at its deadline, VALIDATION_TIMEOUT,
      // and a queue wait is never counted as a stall, so on a loaded machine it takes more hops than the three stalls.
      // No key is used twice, so a count held per key would never throttle: the refusal itself shows the stalls are
      // held against the calling module. (No plain hop between them: under load its own check can stall too.)
      // (the runtime's own line for each check it refused: a stall at its deadline, or a wait in the queue)
      const checks = () => server.output.split('\n').filter((l) => l.includes('validator: ')).map((l) => { try { return JSON.parse(l).e; } catch (e) { return l; } }).join('\n');
      const codes = [];
      const quiet = [];
      // (a queued request's refusal, at its wait's bound or its call's own deadline, says how long it waited)
      const waits = () => checks().split('\n').filter((l) => l.startsWith('validator: main-checked/slow: input not validated: ') && l.endsWith(' ms in the queue')).length;
      const judged = () => checks().split('\n').filter((l) => l.startsWith('validator: main-checked/slow: input not validated: ')).length;
      const judged0 = judged();   // (the earlier cases' slow inputs, on this server)
      const until = Date.now() + 90000;
      for (let n = 1; codes[codes.length - 1] !== 'VALIDATION_CALLER_THROTTLED'; n++) {
        assert.ok(Date.now() < until, `the calling module not refused within 90 s: ${JSON.stringify(codes)}\n${checks()}`);
        // (a key the auth file does not hold is refused as an unknown user, rightly: the hops end with its keys)
        assert.ok(n <= ROTATING, `the calling module not refused within the ${ROTATING} rotating keys 41-auth.json holds: ${JSON.stringify(codes)}\n${checks()}`);
        const waited = waits();
        const r = await slowHop(n);
        const code = (r.body != null && typeof r.body.code === 'string') ? r.body.code : null;
        if (r.status === 500 && code === 'VALIDATION_TIMEOUT' && r.body.output == null) {
          // (the hop's own output check missed its deadline under load: the runtime's refusal of the whole call, its
          // key spent; the next key goes on. Any other answer without an output fails here at once, named by its
          // status, its keys and its code: never retried under the same key, which would hide what it was)
          codes.push('the hop refused: VALIDATION_TIMEOUT');
        } else {
          assert.ok(r.body != null && r.body.output != null, `hop ${n}: status ${r.status}, keys ${JSON.stringify(Object.keys(r.body || {}))}${code ? ` code ${code}` : ''}; before it ${JSON.stringify(codes)}\n${checks()}`);
          codes.push(r.body.output.code);
        }
        if (codes[codes.length - 1] === 'VALIDATION_TIMEOUT') {
          // its check's own line (the log arrives after the answer, on another pipe: waited for, bounded)
          await waitFor(() => judged() - judged0 >= codes.filter((c) => c === 'VALIDATION_TIMEOUT').length, 10000, `hop ${n}'s check logged`, checks);
          // A wait in the queue is never a stall: while this caller's input stalled within STALL_MEMORY_MS it never
          // takes the pool's last free validator, and on a loaded machine the stalled ones are still being
          // replaced. Past that memory it may take the last one, so its next slow input reaches a validator. (A
          // check refused as a late start runs on to its full budget, 300 ms here, before its stall counts: the
          // memory may start that much after the line.)
          if (waits() > waited) await new Promise((resolve) => setTimeout(resolve, STALL_MEMORY_MS + 1500));
        }
        const q = await ping();
        quiet.push(q.status === 200 ? 200 : `${q.status} ${(q.body && q.body.code) || JSON.stringify(Object.keys(q.body || {}))}`);
      }
      const earlier = codes.slice(0, -1);
      assert.ok(earlier.length >= 3, `the throttle takes three stalls, each from a key of its own: ${JSON.stringify(codes)}`);
      assert.deepStrictEqual(earlier.filter((c) => !['VALIDATION_TIMEOUT', 'INPUT_DATA_VALIDATION_FAIL', 'the hop refused: VALIDATION_TIMEOUT'].includes(c)), [], JSON.stringify(codes));
      // Another key's calls are never throttled for this caller's stalls. While the stalled validators are replaced
      // no validator may be up, and then any caller's check is refused at its deadline (on a loaded machine that
      // lasts a while): load, not the throttle. Once one is up, its call passes. (That a stalled caller leaves the
      // last free validator to another is pinned without load in module-loading/24.)
      assert.deepStrictEqual(quiet.filter((a) => a !== 200 && a !== '500 VALIDATION_TIMEOUT'), [], `another key's calls during the hops: ${JSON.stringify(quiet)}; the hops ${JSON.stringify(codes)}\n${checks()}`);
      await waitFor(async () => (await ping()).status === 200, 30000, 'another key\'s call passing after the hops', checks);
    });
  }));

  // (the same module under the enforce default: its attempt to turn off its
  // worker's validation is refused before it can act -- the lockdown refuses
  // its require('worker_threads') -- and every answer is still the main
  // thread's; the audit cases above show the furthest it gets)
  describe('worker mode, the enforce default', () => {
    let server = null;
    before(async () => { server = await startServer(PORT, SERVER_ARGS.concat(['--workerThread'])); });
    after(() => stopServer(server));

    it('the tamper is refused, nothing turned off; every client call is still single-thread mode\'s answer', async () => {
      const r = await invoke('tamper', {});
      assert.strictEqual(r.body.output, undefined, JSON.stringify(r.body));
      assert.ok(typeof r.body.code === 'string', JSON.stringify(r.body));
      // (the refusal is the lockdown's: its require('worker_threads'))
      // (the line is logged as the call ends: waited for, bounded)
      await waitFor(() => server.output.includes('module sandbox: main-checked violation builtin worker_threads (blocked)'), 5000, 'the lockdown\'s refusal in the log', () => server.output.slice(-2000));
      for (const name of Object.keys(REFUSALS)) {
        const a = await REFUSALS[name]();
        assert.deepStrictEqual({status: a.status, body: a.body}, asWorkerMode(singleThread[name]), name);
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });
  });

  describe('worker mode, audit and direct peer channels', () => {
    let server = null;
    before(async () => { server = await startServer(PORT, SERVER_ARGS.concat(['--workerThread', '--moduleSandbox', 'audit'])); });
    after(() => stopServer(server));

    it('before any tamper, every client call is worker mode\'s answer (as it was when the worker checked it)', async () => {
      for (const name of Object.keys(REFUSALS)) {
        const r = await REFUSALS[name]();
        assert.deepStrictEqual({status: r.status, body: r.body}, asWorkerMode(singleThread[name]), name);
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    it('a peer channel\'s call is checked by the main thread\'s validators, with the same answers', async () => {
      const bad = await hop('take', {n: 'not an integer'});
      assert.deepStrictEqual(bad.body, {output: {code: 'INPUT_DATA_VALIDATION_FAIL'}}, JSON.stringify(bad.body));
      const out = await hop('give', {kind: 'badType'});
      assert.deepStrictEqual(out.body, {output: {code: 'OUTPUT_DATA_VALIDATION_FAIL'}}, JSON.stringify(out.body));
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    // Since lean worker step 4 no call is validated in a module's worker, a
    // peer channel's included, so the worker never loads Service: a module
    // that tries to turn validation off finds nothing to turn off
    // (tampered: false). Every answer stays the main thread's either way.
    it('once the module tries to turn off its worker\'s validation, every client call is still single-thread mode\'s answer', async () => {
      assert.deepStrictEqual(await tamper(), {tampered: false}, 'nothing in the worker to tamper with');
      for (const name of Object.keys(REFUSALS)) {
        const r = await REFUSALS[name]();
        assert.deepStrictEqual({status: r.status, body: r.body}, asWorkerMode(singleThread[name]), name);
      }
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });

    it('and over a peer channel too: the tampering callee\'s bad input and bad output are still refused (lean worker step 4)', async () => {
      const bad = await hop('take', {n: 'not an integer'});
      assert.deepStrictEqual(bad.body, {output: {code: 'INPUT_DATA_VALIDATION_FAIL'}}, JSON.stringify(bad.body));
      const out = await hop('give', {kind: 'badType'});
      assert.deepStrictEqual(out.body, {output: {code: 'OUTPUT_DATA_VALIDATION_FAIL'}}, JSON.stringify(out.body));
      assert.deepStrictEqual(await count(), {takes: 0, tampered: false});
    });
  });
});
