// A module's refusal -- an error it raised itself through ctx.error with {kind: 'caller'},
// judging the request wrong, which crossed back as its answer -- is counted apart in usage: MODULE_REFUSED, the report's `refused`, never
// its errors, and never by the module's own code (no module text in usage). Its default
// kind (the module's own failure) and a thrown Error, whatever code it carries, are errors. The answer to the model is unchanged:
// the same isError result, its code and kind in _meta as before.
const assert  = require('assert');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');
const request = require('supertest');
const {startServer, stopServer, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const tmpTrees = require('../helpers/test-tmp').forFile(['ch-usage-29-']);

const KEY = 'refusals-key';
const MOD = 'refusing-probe';
const SVC = 'probeService';
const HANDLERS = {
  declared: "module.exports = async (input, ctx) => { throw ctx.error('PROBE_NOT_FOUND', 'no such run', null, {kind: 'caller'}); };\n",
  undeclared: "module.exports = async (input, ctx) => { throw ctx.error('PROBE_BROKEN', 'its own fault'); };\n",
  thrown: "module.exports = async (input, ctx) => { throw Object.assign(new Error('thrown, not ctx.error'), {code: 'PROBE_NOT_FOUND'}); };\n"
};
const tool = (mod, action) => `${mod.replace(/-/g, '_')}_probeservice_${action.toLowerCase()}`;

function writeModule(dir, name, more = {}) {
  const handlers = {...HANDLERS, ...more};
  const mod = path.join(dir, name);
  fs.mkdirSync(path.join(mod, 'handlers', SVC), {recursive: true});
  fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({name, version: '1.0.0', license: 'Apache-2.0'}));
  const actions = Object.keys(handlers);
  fs.writeFileSync(path.join(mod, 'api.json'), JSON.stringify({device: {friendlyName: name, manufacturer: 'countinghouse-test', modelDescription: 'refusals and errors',
    serviceList: {[`urn:countinghouse-test:serviceID:${SVC}`]: {actionList: actions.map((a) => ({name: a, description: `Fails: ${a}.`,
      input: {schema: `/${SVC}/${a}/input`}, output: {schema: `/${SVC}/${a}/output`}}))}}}}));
  fs.writeFileSync(path.join(mod, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    [SVC]: Object.fromEntries(actions.map((a) => [a, {input: {type: 'object'}, output: {type: 'object'}}]))}));
  for (const [a, code] of Object.entries(handlers)) fs.writeFileSync(path.join(mod, 'handlers', SVC, `${a}.js`), code);
  return mod;
}

function records(usageDir) {
  const out = [];
  for (const day of fs.existsSync(usageDir) ? fs.readdirSync(usageDir) : []) {
    const at = path.join(usageDir, day);
    if (!fs.statSync(at).isDirectory()) continue;
    for (const file of fs.readdirSync(at)) {
      for (const line of fs.readFileSync(path.join(at, file), 'utf8').split('\n')) {
        if (line === '') continue;
        const r = JSON.parse(line);
        if (r.outcome != null && r.server == null) out.push(r);
      }
    }
  }
  return out;
}

const VARIANTS = [
  {name: 'worker mode, the local runner', port: testPort(9774), flags: ['--workerThread', '--store', 'local'], local: true, tasks: true},
  {name: 'single-thread mode', port: testPort(9778), flags: ['--no-workerThread', '--store', 'local'], local: true, tasks: false}
];

for (const variant of VARIANTS) {
  describe(`usage 29: a module's own refusal is counted apart, never as an error (${variant.name})`, function() {
    this.timeout(120000);
    let server, dir, usageDir;
    const mcp = (method, params) => request(`http://127.0.0.1:${variant.port}`).post('/mcp').set('X-CH-Key', KEY)
      .set('Accept', 'application/json, text/event-stream').send({jsonrpc: '2.0', id: Date.now(), method, params}).then((r) => r.body);

    before(async () => {
      dir = tmpTrees.mkdtemp('ch-usage-29-');
      usageDir = path.join(dir, 'usage');
      const auth = path.join(dir, 'auth.json');
      fs.writeFileSync(auth, JSON.stringify({[KEY]: {userName: 'k', devices: ['*']}}), {mode: 0o600});
      server = await startServer(variant.port, variant.flags.concat(['--storePath', path.join(dir, 'store'), '--moduleDataPath', path.join(dir, 'module_data'),
        '--authConfigPath', auth, '--usageDir', usageDir,
        '--loadModule', writeModule(dir, MOD)]));
      await waitFor(async () => {
        const listed = await mcp('tools/list', {});
        return listed.result != null && listed.result.tools.some((t) => t.name === tool(MOD, 'declared'));
      }, 30000, 'the probe to be listed');
    });
    after(() => {
      stopServer(server);
    });

    it('the answer to the model is as before: an error result, its code and kind in _meta, nothing of usage\'s', async () => {
      for (const action of Object.keys(HANDLERS)) {
        const r = (await mcp('tools/call', {name: tool(MOD, action), arguments: {}})).result;
        assert.strictEqual(r.isError, true, JSON.stringify(r));
        assert.deepStrictEqual(Object.keys(r._meta), ['countinghouse/code', 'countinghouse/kind'], JSON.stringify(r));
        assert.ok(!JSON.stringify(r).includes('MODULE_REFUSED'), JSON.stringify(r));
      }
    });

    it('usage: a caller-kind ctx.error refused as MODULE_REFUSED, never by its code; the default kind and a thrown one errors', async () => {
      await waitFor(async () => Object.keys(HANDLERS).every((a) => records(usageDir).some((r) => r.tool === tool(MOD, a))), 10000, 'the Out records');
      const of = (action) => records(usageDir).filter((r) => r.tool === tool(MOD, action)).map((r) => [r.outcome, r.code]);
      assert.deepStrictEqual(of('declared'), [['refused', 'MODULE_REFUSED']]);
      // (its default kind, the module's own failure: an error, as before)
      assert.deepStrictEqual(of('undeclared'), [['error', 'MODULE_ERROR']]);
      assert.deepStrictEqual(of('thrown')[0][0], 'error');
      // (no module code anywhere in usage's files)
      for (const r of records(usageDir)) assert.ok(!/PROBE_/.test(JSON.stringify(r)), JSON.stringify(r));
    });

    (variant.tasks ? it : it.skip)('a task-augmented call: the same, from the job runner\'s completion', async () => {
      const before = records(usageDir).length;
      const created = await mcp('tools/call', {name: tool(MOD, 'declared'), arguments: {}, task: {}});
      assert.ok(created.result && created.result.task, JSON.stringify(created));
      const taskId = created.result.task.taskId;
      await waitFor(async () => ['completed', 'failed'].includes((await mcp('tasks/get', {taskId})).result.status), 20000, `task ${taskId} to settle`);
      await waitFor(async () => records(usageDir).length >= before + 1, 10000, 'the task\'s Out record');
      assert.deepStrictEqual(records(usageDir).slice(before).map((r) => [r.outcome, r.code]), [['refused', 'MODULE_REFUSED']]);
    });

    it('the usage report counts the refusals apart: in refused, never in errors', async () => {
      const r = (await mcp('tools/call', {name: 'countinghouse_usage_report', arguments: {}})).result;
      assert.strictEqual(r.isError, false, JSON.stringify(r).slice(0, 800));
      const p = r.structuredContent.profile;
      // (one inline refusal, and the task's where tasks run)
      assert.strictEqual(p.refused.calls, variant.tasks ? 2 : 1, JSON.stringify(p));
      assert.ok(!JSON.stringify(p).includes('PROBE_'), JSON.stringify(p));
      // (and the report's text, as countinghouse-usage prints it)
      const text = require('../../lib/usage/report').reportText(r.structuredContent);
      assert.match(text, new RegExp(variant.tasks ? "refused by the module: 2 calls; the module said each request couldn't be answered as asked \\(not an error\\)"
        : "refused by the module: 1 call; the module said the request couldn't be answered as asked \\(not an error\\)"));
    });

    tmpTrees.hooks();
  });
}

describe('usage 29: only usage reads a refusal; billing, the rate limit and the answer never do', () => {
  it('the origin mark and the refused outcome are read nowhere but lib/usage and the mark\'s one writer', () => {
    const root = path.join(__dirname, '..', '..', 'lib');
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, {withFileTypes: true})) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } };
    walk(root);
    const readers = files.filter((f) => /RESULT_ORIGIN|madeByModule|outcome === 'refused'/.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(root, f)).sort();
    assert.deepStrictEqual(readers, ['countinghouse-error.js', 'mcp/gateway.js', 'usage/index.js', 'usage/receipt.js', 'usage/report.js'], readers.join(', '));
  });
});

describe('usage 29: the mark of ctx.error, across copies, a worker reply and a hop', () => {
  const CE = require('../../lib/countinghouse-error');
  const {CountinghouseError, madeByModule, hopError} = CE;
  it('ctx.error\'s error is marked; a thrown one is not; the mark crosses a copy and a reply', () => {
    const own = CountinghouseError.moduleOwn('PROBE_NOT_FOUND', 'no such run', null, 'probe');
    assert.strictEqual(madeByModule(own), true);
    assert.strictEqual(madeByModule(Object.assign(new Error('x'), {code: 'PROBE_NOT_FOUND'})), false);
    assert.strictEqual(madeByModule(CountinghouseError.answerable(own)), true);
    assert.strictEqual(madeByModule(CountinghouseError.fromReplyFields(CountinghouseError.replyFields(own))), true);
  });
  it('a part\'s refusal passed on by its composer is not the composer\'s: a hop drops the mark', () => {
    const own = CountinghouseError.moduleOwn('PROBE_NOT_FOUND', 'no such run', null, 'part');
    const crossed = hopError(own);
    assert.strictEqual(madeByModule(crossed), false);
    // (and what the composer's handler rejects with, copied for its answer: still not its own)
    assert.strictEqual(madeByModule(CountinghouseError.answerable(crossed)), false);
  });
});

// Billing, the per-key limit and the answer are the same for a refusal as for the module's own failure: the
// refusal is usage's alone. Behavioural, under --meter with a per-key limit (the lexical pin above says who
// reads the mark; this says what the meter and the limiter do).
describe('usage 29: under --meter and a per-key limit, a refusal is billed, limited and answered as before', function() {
  this.timeout(120000);
  const PORT = testPort(9779);
  let server, dir, store;
  const mcp = (method, params) => request(`http://127.0.0.1:${PORT}`).post('/mcp').set('X-CH-Key', KEY)
    .set('Accept', 'application/json, text/event-stream').send({jsonrpc: '2.0', id: Date.now(), method, params}).then((r) => r.body);
  const call = (action) => mcp('tools/call', {name: tool(MOD, action), arguments: {}}).then((b) => b.result);
  const limitedBy = (r) => r != null && r.isError === true && r._meta != null && r._meta['countinghouse/code'] === 'RATE_LIMIT_EXCEEDED';
  // (the key's balance, read under the store lock: one key, so the ledger's one record)
  const {withStoreLock} = require('../../lib/store/json-file');
  const balance = () => withStoreLock(store, () => {
    let m = {};
    try { m = JSON.parse(fs.readFileSync(path.join(store, 'metering.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return Object.values(m).reduce((n, r) => n + r.balance, 0);
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  before(async () => {
    dir = tmpTrees.mkdtemp('ch-usage-29-');
    store = path.join(dir, 'store');
    const auth = path.join(dir, 'auth.json');
    fs.writeFileSync(auth, JSON.stringify({[KEY]: {userName: 'k', devices: ['*']}}), {mode: 0o600});
    server = await startServer(PORT, ['--workerThread', '--store', 'local', '--storePath', store, '--moduleDataPath', path.join(dir, 'module_data'),
      '--authConfigPath', auth, '--usageDir', path.join(dir, 'usage'), '--meter', '--mcpToolCallCost', '1', '--apiKeyRateLimit', '2',
      '--loadModule', writeModule(dir, MOD, {answered: 'module.exports = async () => ({output: {ok: true}});\n'})]);
    await waitFor(async () => {
      const listed = await mcp('tools/list', {});
      return listed.result != null && listed.result.tools.some((t) => t.name === tool(MOD, 'declared'));
    }, 30000, 'the probe to be listed');
  });
  after(() => {
    stopServer(server);
  });

  it('the refused result is today\'s, by value', async () => {
    await sleep(1100);
    assert.deepStrictEqual(await call('declared'), {content: [{type: 'text', text: 'PROBE_NOT_FOUND: no such run'}], isError: true,
      _meta: {'countinghouse/code': 'PROBE_NOT_FOUND', 'countinghouse/kind': 'caller'}});
  });

  // (an error result is never charged, gateway.js: the same for both, nothing; an answer shows the meter is on)
  it('a refusal and the module\'s own failure change the balance alike: neither is charged, where an answer is', async () => {
    const change = async (action, charged) => {
      await sleep(1100);
      const was = balance();
      const r = await call(action);
      assert.ok(!limitedBy(r), JSON.stringify(r));
      assert.strictEqual(r.isError, action !== 'answered', JSON.stringify(r));
      if (charged) await waitFor(async () => balance() !== was, 10000, `${action}'s charge`);
      // (and nothing after it: a charge is written at once, fire and forget)
      await sleep(1000);
      return balance() - was;
    };
    assert.strictEqual(await change('answered', true), -1, 'the meter is on: an answer is charged its cost');
    const refused = await change('declared', false);
    const failed = await change('undeclared', false);
    assert.deepStrictEqual([refused, failed], [0, 0]);
  });

  it('the per-key limit counts a refusal as it counts a failure: two in its second, and the next is limited', async () => {
    // (the window is one second: two calls at once, then a third; a third that ran over the
    // second is tried again, never taken as passing)
    for (const pair of [['declared', 'declared'], ['undeclared', 'undeclared'], ['declared', 'undeclared']]) {
      let limited = false;
      for (let tries = 0; tries < 5 && !limited; tries++) {
        await sleep(1100);
        const t0 = Date.now();
        const first = await Promise.all(pair.map(call));
        assert.ok(!first.some(limitedBy), `${pair}: ${JSON.stringify(first)}`);
        const third = await call('declared');
        if (limitedBy(third)) limited = true;
        else assert.ok(Date.now() - t0 >= 1000, `${pair}: a third call within the second was not limited: ${JSON.stringify(third)}`);
      }
      assert.ok(limited, `${pair}: never limited in five tries`);
    }
  });

  tmpTrees.hooks();
});
