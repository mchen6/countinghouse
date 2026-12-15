'use strict';
// A tool call refused SETTING_REQUIRED (a required module setting unset) under
// --meter: it is never charged, and it still counts against the caller's
// per-key limit (--apiKeyRateLimit), as every call does, billed or not.
// - The balance is read once, from the ledger, after the runtime's exit, which
//   writes every charge still pending (metering 07): never polled for the
//   value expected.
// - The limit's window is the runtime's one second, made long by
//   COUNTINGHOUSE_TEST_RATE_WINDOW_MS, so that all of a case's calls fall in
//   one window however slow the runner: the limited call is read from its
//   answer, never from the time it took. The variable can only lengthen the
//   window (a shorter one would loosen the limit): the first rows show a value
//   that would shorten it, is over an hour, or isn't plain digits, is ignored.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const request = require('supertest');
const {ROOT, startServer, stopServer, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const tmpTrees = require('../helpers/test-tmp').forFile(['ch-metering-11-']);

const SVC = 'probeService';
const GATED = 'gated-probe';
const OPEN = 'open-probe';
const tool = (mod) => `${mod.replace(/-/g, '_')}_probeservice_answer`;

// a module with one action that answers {ok: true}; `settings`, its declared ones
function writeModule(dir, name, settings) {
  const mod = path.join(dir, name);
  fs.mkdirSync(path.join(mod, 'handlers', SVC), {recursive: true});
  fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({name, version: '1.0.0', license: 'Apache-2.0',
    ...(settings != null ? {countinghouse: {settings}} : {})}));
  fs.writeFileSync(path.join(mod, 'api.json'), JSON.stringify({device: {friendlyName: name, manufacturer: 'countinghouse-test', modelDescription: 'answers',
    serviceList: {[`urn:countinghouse-test:serviceID:${SVC}`]: {actionList: [{name: 'answer', description: 'Answers ok.',
      input: {schema: `/${SVC}/answer/input`}, output: {schema: `/${SVC}/answer/output`}}]}}}}));
  fs.writeFileSync(path.join(mod, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    [SVC]: {answer: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(mod, 'handlers', SVC, 'answer.js'), 'module.exports = async () => ({output: {ok: true}});\n');
  return mod;
}

const exitOf = (s) => new Promise((resolve) => (s.exitCode != null || s.signalCode != null ? resolve({code: s.exitCode, signal: s.signalCode})
  : s.once('exit', (code, signal) => resolve({code, signal}))));

describe('metering 11: COUNTINGHOUSE_TEST_RATE_WINDOW_MS can only lengthen the per-key window', function() {
  this.timeout(60000);

  // (each value given to a fresh local store's provider, in a child: the window its limiter answers with)
  const windows = (values, marker) => {
    const dir = tmpTrees.mkdtemp('ch-metering-11-');
    const script = `
      const lib = (f) => require(require('path').join(${JSON.stringify(ROOT)}, 'lib', f));
      (async () => {
        const out = [];
        for (const v of ${JSON.stringify(values)}) {
          if (v === null) delete process.env.COUNTINGHOUSE_TEST_RATE_WINDOW_MS; else process.env.COUNTINGHOUSE_TEST_RATE_WINDOW_MS = v;
          const store = lib('store').createStore({store: 'local', storePath: ${JSON.stringify(dir)}, meter: true, apiKeyRateLimit: 1});
          out.push(await new Promise((resolve) => store.metering.rateLimit('k-' + out.length, (err, r) => resolve(err != null ? String(err) : r.windowMs))));
        }
        // (the in-memory limiter keeps a timer for its window: the child exits once it has answered)
        process.stdout.write(JSON.stringify(out), () => process.exit(0));
      })().catch((e) => { process.stderr.write(String(e && e.stack)); process.exit(1); });`;
    const env = {...process.env};
    if (marker) env.COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG = '1'; else delete env.COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG;
    const r = spawnSync(process.execPath, ['-e', script], {env, encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 0, `${r.stderr} ${r.error || ''}`);
    return JSON.parse(r.stdout);
  };

  it('unset, one second; a whole number of milliseconds above 1000, up to an hour, lengthens it', () => {
    assert.deepStrictEqual(windows([null, '60000', '1001', '3600000'], true), [1000, 60000, 1001, 3600000]);
  });

  it('a value that would shorten it, is over an hour, or isn\'t plain digits, is ignored: the window stays one second', () => {
    // (over an hour: '3000000000' is past Node's timer ceiling, where the limiter's timer would fire at once)
    const ignored = ['1000', '999', '500', '1', '0', '-60000', '1500.5', '3600001', '3000000000', '1e21',
      '6e4', '0xEA60', ' 60000 ', '060000', '+60000', 'abc', '', ' '];
    assert.deepStrictEqual(windows(ignored, true), ignored.map(() => 1000));
  });

  it('outside the suite (no marker), even a longer window is ignored', () => {
    assert.deepStrictEqual(windows(['60000'], false), [1000]);
  });

  tmpTrees.hooks();
});

// one runtime, metered, its key's balance seeded; gated-probe's required setting unset (no settings given at all)
function runtime(port, {env = {}, limit = null, meter = ['--meter']} = {}) {
  const dir = tmpTrees.mkdtemp('ch-metering-11-');
  const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
  // (the wait for the listing asks with keys of its own, a fresh one per poll: the per-key limit
  // counts KEY's calls alone, and no poll waits on a budget another one spent)
  const LISTERS = Array.from({length: 200}, () => `l${crypto.randomBytes(12).toString('hex')}`);
  const BALANCE = 100;
  const {meterId} = require('../../lib/key-fingerprint');
  const store = path.join(dir, 'store');
  fs.mkdirSync(store, {recursive: true});
  fs.writeFileSync(path.join(store, 'metering.json'), JSON.stringify({[meterId(KEY)]: {balance: BALANCE}}));
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, JSON.stringify(Object.fromEntries([[KEY, {userName: 'k', devices: ['*']}], ...LISTERS.map((l) => [l, {userName: 'l', devices: ['*']}])])), {mode: 0o600});
  const args = ['--workerThread', '--authProvider', 'file', '--authConfigPath', auth,
    '--store', 'local', '--storePath', store, ...meter, '--mcpToolCallCost', '1', '--moduleDataPath', path.join(dir, 'module_data'),
    ...(limit != null ? ['--apiKeyRateLimit', String(limit)] : []),
    '--loadModule', writeModule(dir, GATED, {region: {type: 'string', required: true, title: 'Region'}}), '--loadModule', writeModule(dir, OPEN, null)];
  const mcp = (method, params, key = KEY) => request(`http://127.0.0.1:${port}`).post('/mcp').set('X-CH-Key', key)
    .set('Accept', 'application/json, text/event-stream').send({jsonrpc: '2.0', id: crypto.randomInt(1e9), method, params}).then((r) => r.body);
  return {
    KEY, BALANCE, mcp,
    call: (mod) => mcp('tools/call', {name: tool(mod), arguments: {}}).then((b) => b.result),
    start: async () => {
      const server = await startServer(port, ['--moduleSandbox', 'enforce', ...args], {env});
      let polls = 0;
      await waitFor(async () => {
        if (polls >= LISTERS.length) return false;
        const listed = await mcp('tools/list', {}, LISTERS[polls++]);
        return listed.result != null && [GATED, OPEN].every((m) => listed.result.tools.some((t) => t.name === tool(m)));
      }, 30000, 'both probes to be listed');
      return server;
    },
    // the ledger's balance, read once (after the exit)
    balance: () => JSON.parse(fs.readFileSync(path.join(store, 'metering.json'), 'utf8'))[meterId(KEY)].balance
  };
}
const codeOf = (r) => (r != null && r._meta != null ? r._meta['countinghouse/code'] : undefined);

// (the exit's drain is a POSIX signal's: on Windows a SIGTERM ends the process at once)
const posix = process.platform === 'win32' ? describe.skip : describe;
posix('metering 11: a call refused SETTING_REQUIRED is never charged', function() {
  this.timeout(120000);
  let server = null;
  after(() => { if (server != null) stopServer(server); });

  it('one answered call charged its cost, three refused SETTING_REQUIRED charged nothing: the balance after the exit is one less', async () => {
    const rt = runtime(testPort(9896));
    server = await rt.start();
    const answered = await rt.call(OPEN);
    assert.ok(answered != null && answered.isError !== true, JSON.stringify(answered));
    for (let i = 0; i < 3; i++) {
      const refused = await rt.call(GATED);
      assert.strictEqual(codeOf(refused), 'SETTING_REQUIRED', JSON.stringify(refused));
    }
    // (the exit writes every charge still pending, then the ledger is read once)
    process.kill(server.pid, 'SIGTERM');
    assert.deepStrictEqual(await exitOf(server), {code: 143, signal: null}, server.output.slice(-1500));
    assert.strictEqual(rt.balance(), rt.BALANCE - 1);
  });

  tmpTrees.hooks();
});

describe('metering 11: a call refused SETTING_REQUIRED still counts against the per-key limit', function() {
  this.timeout(120000);
  let server = null;
  after(() => { if (server != null) stopServer(server); });

  it('two refused SETTING_REQUIRED fill a limit of two; the next call, to a module that would answer, is limited', async () => {
    // (a minute's window: every call below falls in it)
    const rt = runtime(testPort(9897), {env: {COUNTINGHOUSE_TEST_RATE_WINDOW_MS: '60000'}, limit: 2});
    server = await rt.start();
    const refused = [await rt.call(GATED), await rt.call(GATED)];
    assert.deepStrictEqual(refused.map(codeOf), ['SETTING_REQUIRED', 'SETTING_REQUIRED'], JSON.stringify(refused));
    const third = await rt.call(OPEN);
    assert.strictEqual(codeOf(third), 'RATE_LIMIT_EXCEEDED', JSON.stringify(third));
  });

  tmpTrees.hooks();
});

describe('metering 11: --meter given with its value', function() {
  this.timeout(120000);
  let server = null;
  afterEach(() => { if (server != null) stopServer(server); server = null; });

  // (only a metered runtime of the local store keeps --apiKeyRateLimit)
  for (const [meter, metered] of [[['--meter=true'], true], [['--meter', 'true'], true], [['--meter=false'], false]]) {
    it(`${meter.join(' ')}: the per-key limit is ${metered ? 'kept' : 'not'}`, async () => {
      const rt = runtime(testPort(9897), {env: {COUNTINGHOUSE_TEST_RATE_WINDOW_MS: '60000'}, limit: 1, meter});
      server = await rt.start();
      const first = await rt.call(OPEN);
      assert.ok(first != null && first.isError !== true, JSON.stringify(first));
      const second = await rt.call(OPEN);
      if (metered) assert.strictEqual(codeOf(second), 'RATE_LIMIT_EXCEEDED', JSON.stringify(second));
      else assert.ok(second != null && second.isError !== true, JSON.stringify(second));
    });
  }

  tmpTrees.hooks();
});
