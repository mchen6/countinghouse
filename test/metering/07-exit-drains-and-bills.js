'use strict';
// A runtime that stops bills what it ran (CLAUDE.md: "a cancel never loses
// billing"): a running runtime ends one way, lib/shutdown.js drainThenExit.
// It stops taking calls (a new one is refused RUNTIME_BUSY past its rate
// limit gates, so it still counts), lets the calls in flight end (bounded by
// --requestTimeout and a margin), waits for the charges still being written
// (lib/pending-charges.js, bounded by the store's own longest wait), then
// exits. SIGTERM (143), SIGINT (0) and POST /shutdown (0, answered 202
// first) take it; a second signal exits at once. Before, SIGTERM was
// process.exit(143) at once: a call still running was never charged, and a
// charge still being written was dropped.
// POSIX signals: not on Windows, where a signal ends a process outright
// (there the control channel's drain is the way to stop a runtime cleanly).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const {ROOT, startServer, stopServer} = require('../helpers/sandbox-server');
const {testPort, redisUrlFor} = require('../helpers/test-env');
const tmp = require('../helpers/test-tmp').forFile(['ch-metering-07-']);

// lib/pending-charges.js and the shutdown's charge wait, in-process: a
// charge whose store answers late is waited for before the exit; one that
// never answers is said by its meterId once the bound has passed, never by
// its key
describe('metering 07: the exit waits for the charges still being written', function() {
  // (the first case loads the interface; one case runs a child process, up to 5 s)
  this.timeout(30000);
  const shutdown = () => require('../../lib/shutdown');
  const pending = () => require('../../lib/pending-charges');
  let exits;
  let logged;
  let warned;
  let keptLog;
  before(() => {
    const LOG = require('../../lib/logger');
    keptLog = {E: LOG.E, W: LOG.W, I: LOG.I};
    LOG.E = (e) => { logged.push(String(e && e.message)); };
    LOG.W = (m) => { warned.push(String(m)); };
    LOG.I = () => {};
  });
  after(() => { Object.assign(require('../../lib/logger'), keptLog); shutdown().resetForTests(); });
  beforeEach(() => {
    exits = [];
    logged = [];
    warned = [];
    // (short bounds: a drain a case leaves pending ends within this file)
    shutdown().resetForTests({exit: (code) => exits.push(code), callsMs: 300, chargesMs: 300});
  });

  it('a charge recorded through the interface is pending until its store answers; the exit comes after it', async () => {
    const CdifInterface = require('../../lib/countinghouse-interface');
    let answer = null;
    const ci = Object.create(CdifInterface.prototype);
    ci.emit = () => {};
    ci.meteringProvider = {recordCall: (k, t, c, cb) => { answer = cb; }};
    const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
    let charged = false;
    ci.recordCall(KEY, 't', 1, () => { charged = true; });
    assert.strictEqual(pending().count(), 1);
    const leaving = shutdown().exitAfterCharges(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(exits, [], 'not before the charge lands');
    answer(null, {charged: 1});
    await leaving;
    assert.deepStrictEqual([charged, exits, pending().count()], [true, [0], 0]);
  });

  it('a charge that never answers is said by its key\'s fingerprint once the bound has passed, never its meterId, and the exit goes on', async () => {
    const CdifInterface = require('../../lib/countinghouse-interface');
    const ci = Object.create(CdifInterface.prototype);
    ci.emit = () => {};
    ci.meteringProvider = {recordCall: () => {}};
    const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
    ci.recordCall(KEY, 't', 1, () => {});
    await shutdown().exitAfterCharges(143);
    assert.deepStrictEqual(exits, [143]);
    const {meterId, keyFingerprint} = require('../../lib/key-fingerprint');
    assert.ok(logged.some((l) => l.includes(keyFingerprint(KEY))), JSON.stringify(logged));
    // (the ledger's own record key, a hash that confirms a guessed key: never logged)
    assert.ok(!logged.some((l) => l.includes(meterId(KEY))), 'never the meterId');
    assert.ok(!logged.some((l) => l.includes(KEY)), 'never the key');
    pending().resetForTests();
  });

  it('drainThenExit runs each transport\'s drain, then the charge wait, once; a second call joins the first', async () => {
    const order = [];
    let release = null;
    shutdown().onDrain(() => { order.push('drain'); return new Promise((resolve) => { release = resolve; }); });
    const first = shutdown().drainThenExit(143);
    const second = shutdown().drainThenExit(0);
    assert.ok(first === second, 'one leaving');
    assert.strictEqual(shutdown().draining(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual([order, exits], [['drain'], []]);
    release();
    await first;
    assert.deepStrictEqual(exits, [143]);
  });

  it('a running call is waited for; one past the bound is said, and the exit goes on', async () => {
    shutdown().resetForTests({exit: (code) => exits.push(code), callsMs: 300, chargesMs: 300});
    const release = shutdown().holdCall();
    const leaving = shutdown().drainThenExit(143);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(exits, [], 'not while it runs');
    release();
    await leaving;
    assert.deepStrictEqual(exits, [143]);
    exits = [];
    logged = [];
    shutdown().resetForTests({exit: (code) => exits.push(code), callsMs: 200, chargesMs: 200});
    shutdown().holdCall();
    await shutdown().drainThenExit(0);
    assert.deepStrictEqual(exits, [0], 'a hung call never holds the exit past its bound');
    assert.ok(warned.some((w) => /1 call still running/.test(w)), JSON.stringify(warned));
  });

  it('a hop\'s charge answered pending (past METER_PENDING_MS) is still waited for before the exit', async () => {
    const CdifInterface = require('../../lib/countinghouse-interface');
    const {boundedCharge} = require('../../lib/metering/charge-bound');
    let answer = null;
    const ci = Object.create(CdifInterface.prototype);
    ci.emit = () => {};
    ci.meteringProvider = {recordCall: (k, t, c, cb) => { answer = cb; }};
    const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
    const heard = [];
    boundedCharge(ci, KEY, 't', 1, (err, result, pendingNow) => heard.push(pendingNow), {boundMs: 10});
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepStrictEqual(heard, [true], 'the hop was answered pending');
    const leaving = shutdown().exitAfterCharges(143);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepStrictEqual(exits, [], 'not before its charge lands');
    answer(null, {charged: 1});
    await leaving;
    assert.deepStrictEqual(exits, [143]);
    require('../../lib/metering/charge-bound').resetForTests();
  });

  it('while draining, a new call is refused RUNTIME_BUSY after its gates counted it, and never runs', async () => {
    const CdifInterface = require('../../lib/countinghouse-interface');
    const ci = Object.create(CdifInterface.prototype);
    const counted = [];
    const ran = [];
    ci.rateLimiter = null;
    ci.rateLimit = (key, cb) => { counted.push(key); cb(null, {limited: false}); };
    ci.deviceManager = {emit: (...a) => ran.push(a[0])};
    const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
    const answer = (entryCall) => new Promise((resolve) => {
      const session = {appKey: KEY, entryCall, callbackWithoutTimer: (err) => resolve(err), callback: (err) => resolve(err)};
      ci.invokeDeviceAction('d', 's', 'a', {}, session);
      setImmediate(() => resolve('dispatched'));
    });
    shutdown().onDrain(() => new Promise(() => {}));
    shutdown().drainThenExit(143);
    const err = await answer(true);
    assert.ok(err != null && err.code === 'RUNTIME_BUSY', String(err && err.code));
    assert.deepStrictEqual([counted.length, ran], [1, []], 'counted by the per-key gate, never dispatched');
    // (a hop of a call already running is no new call: it runs)
    assert.strictEqual(await answer(undefined), 'dispatched');
    assert.deepStrictEqual(ran, ['invokeaction']);
  });

  // (the medium on the drain: a listen opened during it would be cut at the
  // exit, without the graceful end the drain gives the others)
  it('while draining, a new subscriptions/listen is refused RUNTIME_BUSY after its gate counted it, and no stream opens', () => {
    const ROOT07 = path.join(__dirname, '..', '..');
    const child = `
      const W = process.argv[1];
      const authPath = require.resolve(W + '/lib/user-auth');
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true, exports: (a, b, c, d, e, f, g, cb) => setImmediate(() => cb(null, {appKey: 'k-l', username: 'u'}))};
      const gate = require(require.resolve(W + '/lib/rate-limit-gate'));
      let counted = 0;
      gate.check = (iface, key, cb) => { counted += 1; cb(false); };
      require(W + '/lib/cli-options').setOptions({workerThread: true, requestTimeout: 30});
      require(W + '/lib/logger').createLogger();
      const shutdown = require(W + '/lib/shutdown');
      shutdown.resetForTests({exit: () => {}});
      shutdown.onDrain(() => new Promise(() => {}));
      shutdown.drainThenExit(143);
      const gw = require(W + '/lib/mcp/gateway');
      let opened = 0;
      const opts = {subscriptions: {}, openStream: () => { opened += 1; return null; }};
      gw.handle({jsonrpc: '2.0', id: 5, method: 'subscriptions/listen', params: {notifications: {toolsListChanged: true}, _meta: {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}}}}, {}, 'k-l', (err, res) => {
        setImmediate(() => { console.log(JSON.stringify({code: res && res.error ? res.error.data && res.error.data['countinghouse/code'] : null, counted, opened})); process.exit(0); });
      }, opts);
      setTimeout(() => { console.log(JSON.stringify({none: true, counted, opened})); process.exit(3); }, 5000);`;
    const r = require('child_process').spawnSync(process.execPath, ['-e', child, ROOT07], {encoding: 'utf8', timeout: 30000});
    const out = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{"')).pop() || '{}');
    assert.deepStrictEqual(out, {code: 'RUNTIME_BUSY', counted: 1, opened: 0}, r.stdout + r.stderr.slice(-400));
  });

  it('a drain begun without a signal (stdin\'s end, /shutdown, the daemon gone): the first signal joins it, only a second exits at once', async () => {
    const release = shutdown().holdCall();
    const leaving = shutdown().drainThenExit(0);
    shutdown().signal(143);
    // (a few turns, so an exit scheduled by the first signal would show)
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(exits, [], 'the first signal never cuts the drain');
    shutdown().signal(143);
    assert.deepStrictEqual(exits, [143], 'a second exits at once');
    release();
    await leaving;
  });

  it('a task creation held for its module\'s verdict when the drain begins is refused RUNTIME_BUSY at its release, never queued', () => {
    // (in a child process: it loads the gateway with user-auth stubbed, as
    // composition 18's held-creation cases do)
    const ROOT07 = path.join(__dirname, '..', '..');
    const child = `
      const W = process.argv[1];
      const authPath = require.resolve(W + '/lib/user-auth');
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true, exports: (a, b, c, d, e, f, g, cb) => cb(null, {})};
      require(W + '/lib/cli-options').setOptions({workerThread: true, requestTimeout: 30});
      require(W + '/lib/logger').createLogger();
      const shutdown = require(W + '/lib/shutdown');
      shutdown.resetForTests({exit: () => {}, callsMs: 50, chargesMs: 50});
      const gw = require(W + '/lib/mcp/gateway');
      // (the drain begins while the creation is held; the verdict lands after)
      const dm = {untilVerdict: (id, limits, cb) => { shutdown.drainThenExit(143); setImmediate(() => cb('landed', undefined, false)); }};
      gw.createTaskForToolCallFor({id: 7, params: {name: 'held_tool'}}, {deviceManager: dm}, {deviceID: require(W + '/lib/call-address').deviceIDForName('held-tool-module'), serviceID: 's', actionName: 'a', name: 'held_tool'},
        {}, null, (err, res) => { console.log(JSON.stringify({res: res === undefined ? null : res, err: err ? String(err.message || err) : null})); process.exit(0); }, null, null, false, null);
      setTimeout(() => { console.log('{}'); process.exit(3); }, 5000);`;
    const r = require('child_process').spawnSync(process.execPath, ['-e', child, ROOT07], {encoding: 'utf8', timeout: 30000});
    const out = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
    assert.ok(JSON.stringify(out.res || {}).includes('RUNTIME_BUSY'), r.stdout.slice(-600) + r.stderr.slice(-600));
  });

  // (the medium on the drain: a throw once the request is the handler's --
  // after it answered, or in the transport's own callback -- is logged, never
  // a second answer for the same id)
  it('a gated request answered once even when its answer\'s own callback throws', () => {
    const ROOT07 = path.join(__dirname, '..', '..');
    const child = `
      const W = process.argv[1];
      const authPath = require.resolve(W + '/lib/user-auth');
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true, exports: (a, b, c, d, e, f, g, cb) => setImmediate(() => cb(null, {appKey: 'k-c', username: 'u'}))};
      const gate = require(require.resolve(W + '/lib/rate-limit-gate'));
      gate.check = (iface, key, cb) => cb(false);
      require(W + '/lib/cli-options').setOptions({workerThread: true, requestTimeout: 30});
      require(W + '/lib/logger').createLogger();
      process.on('uncaughtException', () => {});
      const gw = require(W + '/lib/mcp/gateway');
      const answers = [];
      gw.handle({jsonrpc: '2.0', id: 4, method: 'completion/complete', params: {}}, {}, 'k-c', (err, res) => {
        answers.push(res && res.error ? res.error.code : 'ok');
        if (answers.length === 1) throw new Error('the transport threw');
      });
      setTimeout(() => { console.log(JSON.stringify({answers})); process.exit(0); }, 800);`;
    const r = require('child_process').spawnSync(process.execPath, ['-e', child, ROOT07], {encoding: 'utf8', timeout: 30000});
    const out = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{"')).pop() || '{}');
    assert.ok(Array.isArray(out.answers), r.stdout + r.stderr.slice(-400));
    assert.strictEqual(out.answers.length, 1, `answered ${JSON.stringify(out.answers)}`);
  });

  it('a stored result\'s read whose gate throws after an asynchronous identity lookup is answered, and its hold released', () => {
    // (in a child process, as above: user-auth answers on a later turn, as a
    // real lookup does, and the rate-limit gate then throws)
    const ROOT07 = path.join(__dirname, '..', '..');
    const child = `
      const W = process.argv[1];
      const authPath = require.resolve(W + '/lib/user-auth');
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true, exports: (a, b, c, d, e, f, g, cb) => setImmediate(() => cb(null, {appKey: 'k-read', username: 'u'}))};
      const gatePath = require.resolve(W + '/lib/rate-limit-gate');
      const gate = require(gatePath);
      gate.check = () => { throw new Error('the gate threw'); };
      require(W + '/lib/cli-options').setOptions({workerThread: true, requestTimeout: 30});
      require(W + '/lib/logger').createLogger();
      process.on('uncaughtException', (e) => { console.log(JSON.stringify({uncaught: String(e.message), calls: require(W + '/lib/shutdown').calls()})); process.exit(0); });
      const gw = require(W + '/lib/mcp/gateway');
      const uri = 'countinghouse://r/' + 'A'.repeat(43);
      gw.handle({jsonrpc: '2.0', id: 9, method: 'resources/read', params: {uri}}, {}, 'k-read', (err, res) => {
        setImmediate(() => { console.log(JSON.stringify({res, calls: require(W + '/lib/shutdown').calls()})); process.exit(0); });
      });
      setTimeout(() => { console.log(JSON.stringify({none: true, calls: require(W + '/lib/shutdown').calls()})); process.exit(3); }, 5000);`;
    const r = require('child_process').spawnSync(process.execPath, ['-e', child, ROOT07], {encoding: 'utf8', timeout: 30000});
    const out = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{"')).pop() || '{}');
    assert.ok(out.res != null && out.res.error != null && out.res.error.code === -32603, JSON.stringify(out) + r.stderr.slice(-400));
    assert.strictEqual(out.calls, 0, 'its hold released');
  });

  it('a stop with no call running ends within 12 s, under the shared runtime\'s kill grace (ch-local start.js SESSION_KILL_MS, 13 s)', () => {
    // (the charges' wait and the written pause: what a SIGTERM after
    // ch-local's own drain still costs, before the SIGKILL that follows it)
    shutdown().resetForTests();
    assert.ok(shutdown().boundWithoutCalls() <= 12000, String(shutdown().boundWithoutCalls()));
  });

  it('the steps run once the drain is under way (draining() true in them); a step taken off never runs', async () => {
    const seen = [];
    const off = shutdown().onDrain(() => { seen.push('gone'); });
    shutdown().onDrain(() => { seen.push(shutdown().draining()); });
    assert.strictEqual(typeof off, 'function');
    off();
    await shutdown().drainThenExit(0);
    assert.deepStrictEqual(seen, [true]);
  });

  it('a step after the calls runs once they have settled, or at their bound, before the charges and the exit', async () => {
    const order = [];
    shutdown().resetForTests({exit: (code) => { order.push(`exit ${code}`); }, callsMs: 150, chargesMs: 150});
    shutdown().holdCall();   // (hung: the bound passes)
    shutdown().afterCalls(() => { order.push('after the calls'); return new Promise((resolve) => setTimeout(resolve, 20)); });
    await shutdown().drainThenExit(143);
    assert.deepStrictEqual(order, ['after the calls', 'exit 143']);
  });
});

// A running server, under both stores: a call still running at SIGTERM is
// answered and charged; /shutdown answers first and does the same; a second
// SIGTERM ends the process at once.
let nextId = 1;
const rpc = (port, method, params, key) => new Promise((resolve, reject) => {
  const data = JSON.stringify({jsonrpc: '2.0', id: nextId++, method, params});
  const rq = http.request({host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: {'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data), 'X-CH-Key': key}}, (r) => {
    let t = '';
    r.on('data', (c) => { t += c; });
    r.on('end', () => { try { resolve(JSON.parse(t)); } catch (e) { resolve({raw: t}); } });
  });
  rq.on('error', reject);
  rq.end(data);
});
const post = (port, route, key) => new Promise((resolve, reject) => {
  const rq = http.request({host: '127.0.0.1', port, path: route, method: 'POST', headers: {'X-CH-Key': key, 'Content-Length': 0}}, (r) => {
    let t = '';
    r.on('data', (c) => { t += c; });
    r.on('end', () => resolve({status: r.statusCode, text: t}));
  });
  rq.on('error', reject);
  rq.end();
});
// the m15-tasks fixture's slow action, held 4 s: still running when the
// signal comes (each case checks it hadn't answered by then)
const SLOW_MS = 4000;
const NEVER = 'echo_device_timeouttestservice_testtimeout';   // answers at the device timeout
const FAST = 'echo_device_echoservice_echo';
const exitOf = (s) => new Promise((resolve) => (s.exitCode != null || s.signalCode != null ? resolve({code: s.exitCode, signal: s.signalCode})
  : s.once('exit', (code, signal) => resolve({code, signal}))));

// the server says it drains -> true, or it exits first -> false
const drainingSaid = (s) => new Promise((resolve) => {
  const look = () => (/stopping: draining/.test(s.output) ? resolve(true) : null);
  s.stdout.on('data', look);
  s.stderr.on('data', look);
  s.once('exit', () => resolve(false));
  look();
});

const posix = process.platform === 'win32' ? describe.skip : describe;
[['the local store', true, testPort(9843)], ['Redis', false, testPort(9844)]].forEach(([label, local, port]) => {
  posix(`metering 07: a running server drains and bills before it exits, ${label}`, function() {
    this.timeout(120000);
    const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
    const ADMIN = `a${crypto.randomBytes(12).toString('hex')}`;
    const BALANCE = 100;
    const {meterId} = require('../../lib/key-fingerprint');
    let server = null;
    let redis = null;
    let dir = null;
    afterEach(() => { if (server != null) stopServer(server); server = null; });
    after(() => { if (redis != null) redis.quit(); });

    const seed = async () => {
      if (local) {
        fs.mkdirSync(path.join(dir, 'store'), {recursive: true});
        fs.writeFileSync(path.join(dir, 'store', 'metering.json'), JSON.stringify({[meterId(KEY)]: {balance: BALANCE}}));
        return;
      }
      if (redis == null) {
        redis = require('redis').createClient(redisUrlFor());
        redis.on('error', () => {});
      }
      await new Promise((resolve) => redis.hmset(meterId(KEY), 'balance', String(BALANCE), 'toolPriceRecord', '{}', resolve));
    };
    const balance = async () => {
      if (local) return JSON.parse(fs.readFileSync(path.join(dir, 'store', 'metering.json'), 'utf8'))[meterId(KEY)].balance;
      return Number(await new Promise((resolve) => redis.hget(meterId(KEY), 'balance', (e, v) => resolve(v))));
    };
    const start = async () => {
      dir = tmp.mkdtemp('ch-metering-07-');
      await seed();
      const auth = path.join(dir, 'auth.json');
      fs.writeFileSync(auth, JSON.stringify({[KEY]: {userName: 'u', devices: ['*']}, [ADMIN]: {userName: 'admin', admin: true, devices: ['*']}}), {mode: 0o600});
      server = await startServer(port, ['--workerThread', '--authProvider', 'file', '--authConfigPath', auth, '--mcpToolCallCost', '1',
        '--moduleDataPath', path.join(dir, 'data'), '--loadModule', path.join(ROOT, 'pre-installed-packages', 'echo-device-module'),
        '--loadModule', path.join(ROOT, 'test', 'fixtures', 'm15-tasks'),
        ...(local ? ['--store', 'local', '--storePath', path.join(dir, 'store'), '--meter'] : [])]);
      return server;
    };
    // the call dispatched: a list answered after it was sent. -> {call}: its
    // answer, wrapped (an async function's returned promise would be waited
    // for); checked unanswered then, so a case signals only while it runs,
    // never passing for a call that ended before the signal
    let slowName = null;
    const running = async (which) => {
      if (slowName == null) {
        const tools = (await rpc(port, 'tools/list', {}, KEY)).result.tools;
        slowName = tools.map((t) => t.name).find((n) => n.endsWith('taskservice_slow'));
        assert.ok(slowName != null, JSON.stringify(tools.map((t) => t.name)));
      }
      const [name, args] = which === 'never' ? [NEVER, {}] : [slowName, {ms: SLOW_MS}];
      const state = {answered: false};
      const call = rpc(port, 'tools/call', {name, arguments: args}, KEY).catch((e) => ({error: String(e)}))
        .then((a) => { state.answered = true; return a; });
      await rpc(port, 'tools/list', {}, KEY);
      assert.strictEqual(state.answered, false, 'the call was still running at the signal');
      return {call};
    };

    it('SIGTERM: the call still running is answered and charged, then the exit (143)', async () => {
      const s = await start();
      const {call} = await running('slow');
      process.kill(s.pid, 'SIGTERM');
      const answered = await call;
      assert.ok(answered.result != null && answered.result.isError !== true, `${JSON.stringify(answered).slice(0, 400)} ${s.output.slice(-800)}`);
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      assert.strictEqual(await balance(), BALANCE - 1, 'the call was charged');
    });

    it('POST /shutdown: answered 202 first, the call still running answered and charged, then the exit (0)', async () => {
      const s = await start();
      const {call} = await running('slow');
      const said = await post(port, '/shutdown', ADMIN);
      assert.deepStrictEqual([said.status, JSON.parse(said.text)], [202, {ok: true, draining: true}], said.text);
      const answered = await call;
      assert.ok(answered.result != null && answered.result.isError !== true, JSON.stringify(answered).slice(0, 400));
      assert.deepStrictEqual(await exitOf(s), {code: 0, signal: null}, s.output.slice(-1500));
      assert.strictEqual(await balance(), BALANCE - 1);
    });

    it('a new call during the drain is refused RUNTIME_BUSY and not charged; the running one is', async () => {
      const s = await start();
      const {call} = await running('slow');
      process.kill(s.pid, 'SIGTERM');
      assert.ok(await drainingSaid(s), s.output.slice(-800));
      const late = await rpc(port, 'tools/call', {name: FAST, arguments: {foo: [], bar: 'x'}}, KEY);
      assert.ok(JSON.stringify(late).includes('RUNTIME_BUSY'), JSON.stringify(late).slice(0, 400));
      const answered = await call;
      assert.ok(answered.result != null && answered.result.isError !== true, JSON.stringify(answered).slice(0, 400));
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      assert.strictEqual(await balance(), BALANCE - 1, 'only the running call');
    });

    it('SIGTERM: a task working is let finish and charged, then the exit (143)', async () => {
      const s = await start();
      // (no direct call running: only the task holds the stop)
      const name = (await rpc(port, 'tools/list', {}, KEY)).result.tools.map((t) => t.name).find((n) => n.endsWith('taskservice_slow'));
      const created = await rpc(port, 'tools/call', {name, arguments: {ms: SLOW_MS}, task: {}}, KEY);
      assert.ok(created.result != null && created.result.task != null, JSON.stringify(created));
      const taskId = created.result.task.taskId;
      let status = null;
      for (let i = 0; i < 400 && status !== 'working'; i++) {
        status = ((await rpc(port, 'tasks/get', {taskId}, KEY)).result || {}).status;
        if (status !== 'working') await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.strictEqual(status, 'working', 'the task was working at the signal');
      process.kill(s.pid, 'SIGTERM');
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      assert.strictEqual(await balance(), BALANCE - 1, 'the task was charged');
    });

    it('a server whose output reader is gone still drains, bills and exits (its EPIPE never loops)', async () => {
      const s = await start();
      const {call} = await running('slow');
      // (the reader of its stdout and stderr gone, as when the process that
      // started it ends first: every line it writes from here is an EPIPE)
      s.stdout.destroy();
      s.stderr.destroy();
      process.kill(s.pid, 'SIGTERM');
      const answered = await call;
      assert.ok(answered.result != null && answered.result.isError !== true, JSON.stringify(answered).slice(0, 400));
      const ended = await Promise.race([exitOf(s), new Promise((resolve) => setTimeout(() => resolve('still running'), 20000))]);
      assert.deepStrictEqual(ended, {code: 143, signal: null}, 'exited after its drain');
      assert.strictEqual(await balance(), BALANCE - 1);
    });

    it('during the drain, a task-augmented call and a stored result\'s read are refused RUNTIME_BUSY, and nothing runs or is charged', async () => {
      const s = await start();
      const {call} = await running('slow');
      process.kill(s.pid, 'SIGTERM');
      assert.ok(await drainingSaid(s), s.output.slice(-800));
      const task = await rpc(port, 'tools/call', {name: FAST, arguments: {foo: [], bar: 'x'}, task: {}}, KEY);
      assert.ok(JSON.stringify(task).includes('RUNTIME_BUSY') && !(task.result != null && task.result.task != null), JSON.stringify(task).slice(0, 400));
      const read = await rpc(port, 'resources/read', {uri: `countinghouse://r/${crypto.randomBytes(32).toString('base64url')}`}, KEY);
      assert.ok(read.error != null && JSON.stringify(read.error).includes('RUNTIME_BUSY'), JSON.stringify(read).slice(0, 400));
      await call;
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      assert.strictEqual(await balance(), BALANCE - 1, 'only the running call');
    });

    (local ? it.skip : it)('a task finished in the drain is written completed before the exit (BullMQ: never left active, to run again)', async () => {
      const s = await start();
      const name = (await rpc(port, 'tools/list', {}, KEY)).result.tools.map((t) => t.name).find((n) => n.endsWith('taskservice_slow'));
      const created = await rpc(port, 'tools/call', {name, arguments: {ms: 1500}, task: {}}, KEY);
      const taskId = created.result.task.taskId;
      let status = null;
      for (let i = 0; i < 400 && status !== 'working'; i++) {
        status = ((await rpc(port, 'tasks/get', {taskId}, KEY)).result || {}).status;
        if (status !== 'working') await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.strictEqual(status, 'working');
      process.kill(s.pid, 'SIGTERM');
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      const keys = await new Promise((resolve) => redis.keys('*job-queue:active', (e, k) => resolve(k || [])));
      const active = await Promise.all(keys.map((k) => new Promise((resolve) => redis.llen(k, (e, n) => resolve(n)))));
      assert.deepStrictEqual(active.filter((n) => n > 0), [], `jobs still active after the exit: ${JSON.stringify(keys)}`);
    });

    it('a second SIGTERM ends the process at once, the call still running', async () => {
      const s = await start();
      await running('never');
      process.kill(s.pid, 'SIGTERM');
      // (the first one drains: it says so, and the server is still there,
      // its call running -- whichever comes first, its line or its exit)
      const said = await drainingSaid(s);
      assert.ok(said && s.exitCode == null && s.signalCode == null, `the first SIGTERM did not drain: ${s.output.slice(-800)}`);
      const t0 = Date.now();
      process.kill(s.pid, 'SIGTERM');
      assert.deepStrictEqual(await exitOf(s), {code: 143, signal: null}, s.output.slice(-1500));
      assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    });
    tmp.hooks();
  });
});
