// RC1-min plan step 5 (spec section 6): one usage record per call to a
// remote, under the tools/call it was made for, and that call's id carried
// unchanged from a composite through its parts to the remote. The remote
// message's id is the worker's claim, checked on the main thread after the
// remote's own checks (lib/usage/hop.js): an id the worker was not given is
// refused USAGE_CALL_FOREIGN, a finished one goes on and records nothing.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const wt     = require('worker_threads');
const {ROOT} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {startRemoteServer} = require('../helpers/remote-mcp-server');
const {createUsage} = require('../../lib/usage');
require('../../lib/logger').createLogger();

const REMOTE = testPort(9728);
const KEY = 'remote-counting-key';
const TOKEN = `ghp_${'A'.repeat(36)}`;

// remote-probe at this port, declaring too the tool this file calls that the remote serves unlisted (mixed)
function probeAt(port) {
  const dir = path.join(tmpDirs.mkdtemp('ch-remote-07-'), 'remote-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), dir, {recursive: true});
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${port}/mcp`;
  pkg.countinghouse.remotes[0].tools = pkg.countinghouse.remotes[0].tools.concat(['mixed']);
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  return dir;
}

// this file's temporary trees, in os.tmpdir() (a module a runtime loads
// stays outside the runtime's tree) and removed (test/helpers/test-tmp.js
// forFile); nothing left there
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-07'], {base: require('os').tmpdir()});

describe('remote 07: usage records for remote calls, and the call id across every hop', function() {
  this.timeout(60000);
  const cli = require('../../lib/cli-options');
  const registry = require('../../lib/remote');
  const credentials = require('../../lib/remote/credentials');
  const remoteUsage = require('../../lib/remote/usage');
  const handlerCtx = require('../../lib/handler-ctx');
  const PROBE = probeAt(REMOTE);
  let remote = null;
  let u = null;
  before(async () => {
    cli.setOptions({workerThread: false, debug: true});
    const file = path.join(tmpDirs.mkdtemp('ch-remote-07a-'), 'remote-credentials.json');
    fs.writeFileSync(file, JSON.stringify({[`http://127.0.0.1:${REMOTE}`]: ['CH_TEST_REMOTE_TOKEN'], [`http://127.0.0.1:${REMOTE + 1}`]: ['CH_TEST_REMOTE_TOKEN']}));
    credentials.configure(file);
    process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
    remote = await startRemoteServer(REMOTE);
    registry.register('count-probe', PROBE);
    await registry.listing('count-probe', 'probe');
  });
  after(async () => {
    await registry.unregister('count-probe');
    if (remote != null) await remote.close();
    remoteUsage.setRecorder(null);
    cli.setOptions({workerThread: false});
    delete process.env.CH_TEST_REMOTE_TOKEN;
  });
  beforeEach(() => {
    u = createUsage({usageDir: null});
    remoteUsage.setRecorder(u);
  });
  const ins = () => u.records().filter((r) => r.bytesIn !== undefined);
  const call = (tool, args, meta) => registry.callRemote('count-probe', 'probe', tool, args, Object.assign({billingKey: KEY}, meta));

  it('one recordIn per call, with the documented fields and no content', async () => {
    const id = u.beginCall({module: 'count-probe', tool: 'outer', caller: 'u_test'});
    await call('echo_text', {n: 1}, {usageCall: id});
    const text = JSON.stringify({n: 1});
    const records = ins();
    assert.strictEqual(records.length, 1);
    const r = records[0];
    assert.deepStrictEqual([r.call, r.server, r.module, r.tool, r.bytesIn, r.outcome, r.credential, r.caller],
      [id, 'probe', 'count-probe', 'echo_text', Buffer.byteLength(text), 'ok', 'CH_TEST_REMOTE_TOKEN', 'u_test']);
    assert.ok(Number.isInteger(r.ms) && r.ms >= 0);
    assert.ok(!JSON.stringify(r).includes(text), 'no content is recorded');
  });

  it('outcome is isError for a tool error, and the code for a rejection', async () => {
    const id = u.beginCall({tool: 'outer'});
    await call('fails', {}, {usageCall: id});
    await registry.unregister('count-probe');
    registry.register('count-probe', probeAt(REMOTE + 1));     // nothing listens there
    try {
      await assert.rejects(call('echo_text', {}, {usageCall: id}), {code: 'REMOTE_UNREACHABLE'});
    } finally {
      await registry.unregister('count-probe');
      registry.register('count-probe', PROBE);
    }
    assert.deepStrictEqual(ins().map((r) => [r.tool, r.outcome, r.bytesIn]),
      [['fails', 'isError', Buffer.byteLength('failed to get job logs: unexpected status code: 410 Gone')], ['echo_text', 'REMOTE_UNREACHABLE', 0]]);
  });

  it('a call the remote refuses before contacting the server records nothing', async () => {
    const id = u.beginCall({tool: 'outer'});
    await assert.rejects(registry.callRemote('count-probe', 'nope', 'echo_text', {}, {billingKey: KEY, usageCall: id}), {code: 'REMOTE_UNDECLARED'});
    await assert.rejects(call('echo_text', [1], {usageCall: id}), {code: 'REMOTE_ARGS_INVALID'});
    assert.deepStrictEqual(ins(), []);
  });

  it('a null id records nothing', async () => {
    await call('echo_text', {n: 2}, {usageCall: null});
    await call('echo_text', {n: 3}, {});
    assert.deepStrictEqual(ins(), []);
  });

  it('non-text content is passed and not counted', async () => {
    const id = u.beginCall({tool: 'outer'});
    const r = await call('mixed', {}, {usageCall: id});
    assert.deepStrictEqual(r.content.map((c) => c.type), ['text', 'image'], 'passed as the server sent it');
    assert.deepStrictEqual(ins().map((x) => x.bytesIn), [Buffer.byteLength('ab\ncd')]);
  });

  it('no record holds the token', async () => {
    const id = u.beginCall({tool: 'outer'});
    await call('echo_text', {}, {usageCall: id});
    await call('fails', {}, {usageCall: id});
    assert.ok(ins().length === 2);
    assert.ok(!JSON.stringify(u.records()).includes(TOKEN));
  });

  describe('the call id across every hop', () => {
    const device = {moduleName: 'count-probe', deviceID: 'd-count', spec: {device: {friendlyName: 'count-probe'}}};
    // a call on the main thread: its billing key rides on its args under
    // the runtime's private Symbol (R2-1 Task 5), as countinghouse-interface
    // attaches it
    const outerArgs = (usageCall) => {
      const args = {input: {}, ctx: {id: null, isAdmin: false}, usageCall: usageCall};
      handlerCtx.attachBilling(args, {appKey: KEY});
      return args;
    };

    it('the call id is carried unchanged from the composite through the part to the remote', async () => {
      const id = u.beginCall({tool: 'outer'});
      const ctx = handlerCtx.buildCtx(device, outerArgs(id));
      assert.strictEqual(ctx.usageCall, undefined, 'never on ctx');
      assert.ok(!Object.values(ctx).includes(id), 'never on ctx');
      await ctx.call('remote:probe/echo_text', {n: 4});
      assert.deepStrictEqual(ins().map((r) => r.call), [id]);

      // the part hop: a cached client gets the id beside billingKey, whatever
      // the module states. This runs on the main thread with no workers,
      // where the hop must be among the module's declarations (R2-1 Task 4,
      // spec section 8): the composition declares it.
      device._composition = {identity: 'internal', allowed: {}, targets: ['d-part|svc|act']};
      device._compositionSettled = true;
      let sent = null;
      device._ctxServiceClients = {'d-part|svc|internal': {invoke: (opts, cb) => { sent = opts; cb(null, {}); }, deviceID: 'd-part', serviceID: 'svc'}};
      await new Promise((resolve, reject) => ctx.serviceClient({deviceID: 'd-part', serviceID: 'svc'}, (err, client) =>
        (err != null ? reject(err) : client.invoke({actionName: 'act', input: {}, usageCall: 999}, resolve))));
      assert.strictEqual(sent.usageCall, id);
      assert.strictEqual(sent.billingKey, KEY);
    });

    it('a routed hop carries the id in its args; a direct peer channel does not', () => {
      const ServiceClient = require('../../lib/service-client');
      const seen = {};
      const dm = {
        sendActionInvokeMessageToParent: (deviceID, serviceID, actionName, args) => { seen.routed = args; },
        invokeActionViaPeerChannel: (deviceID, serviceID, actionName, args) => { seen.peer = args; }
      };
      const client = new ServiceClient({deviceManager: dm}, false, true, 'internal', 'd-part', 'svc', KEY);
      cli.setOptions({workerThread: false, debug: true, directPeerChannels: false});
      client.invoke({actionName: 'act', input: {a: 1}, usageCall: 5}, () => {});
      cli.setOptions({workerThread: false, debug: true, directPeerChannels: true});
      client.invoke({actionName: 'act', input: {a: 1}, usageCall: 5}, () => {});
      cli.setOptions({workerThread: false, debug: true});
      // (the service client's copies have no prototype, by design: compared by their fields)
      assert.deepStrictEqual({...seen.routed}, {input: {a: 1}, usageCall: 5});
      assert.deepStrictEqual({...seen.peer}, {input: {a: 1}});
    });

    it('a worker\'s remote message carries the id', async () => {
      const CHUtil = require('../../lib/countinghouse-util');
      const saved = CHUtil.dm;
      let data = null;
      CHUtil.dm = {workerMessage: {sendRemoteCallToParent: (d, cb) => { data = d; cb(null, {content: []}); }}};
      Object.defineProperty(wt, 'isMainThread', {value: false, configurable: true, writable: true});
      try {
        await handlerCtx.buildCtx(device, outerArgs(11)).call('remote:probe/echo_text', {});
      } finally {
        Object.defineProperty(wt, 'isMainThread', {value: true, configurable: true, writable: true});
        CHUtil.dm = saved;
      }
      assert.strictEqual(data.usageCall, 11);
    });
  });

  describe('the remote message, answered on the main thread', () => {
    const W = 41;
    // the call's token, as the main thread issues one to worker W (R2-1 Task 3)
    const tokenFor = (workerId) => require('../../lib/call-tokens').issue({billingKey: KEY, module: 'count-probe', workerId: workerId, deviceID: 'd-count'});

    it('an id the worker owns is recorded', async () => {
      const id = u.beginCall({tool: 'outer'});
      const release = u.grantCall(id, W);
      await registry.answerRemoteMessage('count-probe', {remote: 'probe', tool: 'echo_text', args: {}, billingKey: KEY, usageCall: id, token: tokenFor(W)}, W);
      release();
      assert.deepStrictEqual(ins().map((r) => r.call), [id]);
    });

    it('an id the worker was not given is refused USAGE_CALL_FOREIGN, and the server is not called', async () => {
      const id = u.beginCall({tool: 'outer'});
      const before = remote.calls.length;
      await assert.rejects(registry.answerRemoteMessage('count-probe', {remote: 'probe', tool: 'echo_text', args: {}, billingKey: KEY, usageCall: id, token: tokenFor(W)}, W),
        {code: 'USAGE_CALL_FOREIGN'});
      assert.strictEqual(remote.calls.length, before);
      assert.deepStrictEqual(ins(), []);
    });

    it('a token issued to another worker is refused CALL_TOKEN_INVALID, and the server is not called', async () => {
      const id = u.beginCall({tool: 'outer'});
      const release = u.grantCall(id, W);
      const before = remote.calls.length;
      await assert.rejects(registry.answerRemoteMessage('count-probe', {remote: 'probe', tool: 'echo_text', args: {}, billingKey: KEY, usageCall: id, token: tokenFor(W + 1)}, W),
        {code: 'CALL_TOKEN_INVALID'});
      release();
      assert.strictEqual(remote.calls.length, before);
      assert.deepStrictEqual(ins(), []);
    });

    it('a remote the module does not declare is refused as such whatever the id says', async () => {
      await assert.rejects(registry.answerRemoteMessage('count-probe', {remote: 'nope', tool: 'echo_text', args: {}, billingKey: KEY, usageCall: 424242, token: tokenFor(W)}, W),
        {code: 'REMOTE_UNDECLARED'});
    });

    it('a finished id goes on and records nothing', async () => {
      const id = u.beginCall({tool: 'outer'});
      u.recordOut(id, {tool: 'outer', bytes: 0, ms: 0, outcome: 'ok'});
      const r = await registry.answerRemoteMessage('count-probe', {remote: 'probe', tool: 'echo_text', args: {n: 5}, billingKey: KEY, usageCall: id, token: tokenFor(W)}, W);
      assert.deepStrictEqual(r.content, [{type: 'text', text: JSON.stringify({n: 5})}]);
      assert.deepStrictEqual(ins(), []);
    });
  });

  // A server call is counted as running under its tools/call from the moment
  // it goes out (every refusal past, the id main's own) until it ends,
  // however it ends, so the call's receipt knows whether every server call
  // had ended when it answered (a floor, lib/usage/receipt.js).
  describe('a server call counted as running until it ends', () => {
    const W = 43;
    const callTokens = require('../../lib/call-tokens');
    // (each token issued is dropped after its test: the token table is the process's)
    const issued = [];
    const tokenFor = (workerId) => { const t = callTokens.issue({billingKey: KEY, module: 'count-probe', workerId: workerId, deviceID: 'd-count'}); issued.push(t); return t; };
    afterEach(() => { for (const t of issued.splice(0)) callTokens.drop(t); });
    // the recorder's begin, watched: how many began, and the count while each ran
    const watch = () => {
      const seen = {begun: 0, whileRunning: []};
      const begin = u.serverCallBegun.bind(u);
      u.serverCallBegun = (id) => {
        seen.begun += 1;
        const release = begin(id);
        seen.whileRunning.push(u.serverCallsRunning(id));
        return release;
      };
      return seen;
    };
    const message = (id, tool, token) => registry.answerRemoteMessage('count-probe', {remote: 'probe', tool, args: {}, usageCall: id, token}, W);

    it('counted while it runs and not once it has answered, an isError answer too', async () => {
      for (const tool of ['echo_text', 'fails']) {
        const id = u.beginCall({tool: 'outer'});
        const release = u.grantCall(id, W);
        const seen = watch();
        await message(id, tool, tokenFor(W));
        release();
        assert.deepStrictEqual([seen.begun, seen.whileRunning[0], u.serverCallsRunning(id)], [1, 1, 0], tool);
      }
    });

    it('a call aborted while it runs ends uncounted', async () => {
      const id = u.beginCall({tool: 'outer'});
      const release = u.grantCall(id, W);
      const seen = watch();
      const token = tokenFor(W);
      const pending = message(id, 'slow', token);
      // (it goes out after the token's and the charge's checks: wait, bounded, until it has)
      for (let i = 0; i < 200 && seen.begun === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.strictEqual(u.serverCallsRunning(id), 1);
      callTokens.drop(token, {abort: true});
      await assert.rejects(pending, {code: 'CALL_TOKEN_INVALID'});
      release();
      assert.strictEqual(u.serverCallsRunning(id), 0);
    });

    it('a refusal before the call goes out counts nothing', async () => {
      const id = u.beginCall({tool: 'outer'});
      const release = u.grantCall(id, W);
      const seen = watch();
      await assert.rejects(message(id, 'echo_text', tokenFor(W + 1)), {code: 'CALL_TOKEN_INVALID'});
      await assert.rejects(registry.answerRemoteMessage('count-probe', {remote: 'probe', tool: 'echo_text', args: {}, usageCall: id + 1000, token: tokenFor(W)}, W), {code: 'USAGE_CALL_FOREIGN'});
      await assert.rejects(message(id, 'not_declared', tokenFor(W)), {code: 'REMOTE_TOOL_UNDECLARED'});
      release();
      assert.deepStrictEqual([seen.begun, u.serverCallsRunning(id)], [0, 0]);
    });
  });
  tmpDirs.hooks();
});
