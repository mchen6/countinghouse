// A receipt never says "no server was called" when the call took a direct
// peer hop. A direct hop carries no usage call id to its part (lib/usage/hop.js),
// so a part's server calls over it are not counted; the main thread knows the
// hop happened (the broker matched it to the call's token), and the receipt
// says so: its read half names the direct channels' calls as not counted,
// beside whatever was counted, as a fact (directHops: true), never a number.
//
// Who decides it is the main thread's own records: the outer call's usage id
// is put on its root token by the main thread's issuer (the gateway's own
// field, the runner's own run), never read from what a worker sends, and only
// on a root entry. The broker marks the call once a direct hop's every check
// has passed and its callee's token is issued; a refused match marks nothing;
// a mark for a call no longer open is dropped without a word. A receipt is
// a success's alone: an error or a refusal after the part's read carries
// none, whichever way its hop went.
//
// Unit cases first (no server), then the hosting shape end to end: worker
// mode, direct peer channels on (the default outside the single-identity
// profile), a scenario whose part calls a server. The same through the main
// thread (--no-directPeerChannels) counts the call, and says nothing of
// direct channels. --store local (no Redis), on 127.0.0.1 with --debug,
// which allows the loopback stand-in. No real host is ever declared.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {startRemoteServer} = require('../helpers/remote-mcp-server');
const {testPort} = require('../helpers/test-env');
const {createUsage, WORDS} = require('../../lib/usage');
const {finishToolCall} = require('../../lib/usage/receipt');
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-usage-31-']);

const hex = () => crypto.randomBytes(6).toString('hex');
// a bound on something observable (a reply posted), never a fixed sleep
async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
  }
}

describe('usage 31: the call\'s usage id on its root token, the main thread\'s only (unit)', () => {
  const tokens = () => require('../../lib/call-tokens');
  const ENTRY = (workerId) => ({billingKey: `k-${hex()}`, module: 'm', workerId: workerId, deviceID: 'd'});
  const issued = [];
  const issue = (e) => { const t = tokens().issue(e); issued.push(t); return t; };
  afterEach(() => { for (const t of issued.splice(0)) tokens().drop(t); });

  it('a root token keeps the usage id it was issued with; every token of its chain finds it', () => {
    const root = issue(Object.assign(ENTRY(1), {usageCall: 41}));
    const child = issue(Object.assign(ENTRY(2), {parent: root}));
    const grandchild = issue(Object.assign(ENTRY(3), {parent: child}));
    assert.deepStrictEqual([root, child, grandchild].map((t) => tokens().usageCallOf(t)), [41, 41, 41]);
  });

  it('a child can neither set nor override it: an id passed for a child is ignored', () => {
    const root = issue(Object.assign(ENTRY(1), {usageCall: 41}));
    const child = issue(Object.assign(ENTRY(2), {parent: root, usageCall: 99}));
    assert.strictEqual(tokens().usageCallOf(child), 41);
    const bare = issue(ENTRY(1));
    const under = issue(Object.assign(ENTRY(2), {parent: bare, usageCall: 99}));
    assert.deepStrictEqual([tokens().usageCallOf(bare), tokens().usageCallOf(under)], [null, null]);
  });

  it('none for a value that is not an id, a made-up token, or a chain whose root is gone', () => {
    for (const v of ['41', 4.5, -1, 0, {}, null]) assert.strictEqual(tokens().usageCallOf(issue(Object.assign(ENTRY(1), {usageCall: v}))), null, String(v));
    assert.strictEqual(tokens().usageCallOf(`made-up-${hex()}`), null);
    assert.strictEqual(tokens().usageCallOf(null), null);
    const root = issue(Object.assign(ENTRY(1), {usageCall: 41}));
    const child = issue(Object.assign(ENTRY(2), {parent: root}));
    tokens().drop(root);
    assert.strictEqual(tokens().usageCallOf(child), null);
  });

  it('a resolved root entry holds it; a child\'s entry holds none of its own', () => {
    const root = issue(Object.assign(ENTRY(1), {usageCall: 41}));
    const e = tokens().resolve(root, {workerId: 1});
    assert.strictEqual(e.usageCall, 41);
    const child = issue(Object.assign(ENTRY(2), {parent: root}));
    assert.strictEqual(tokens().resolve(child, {workerId: 2}).usageCall, null, 'a child entry carries its own copy');
  });

  // a task run's root token: the runner's issue (lib/device-manager.js invokeJobs) takes the start hook's own id from its
  // extra arguments, the main thread's. (The run's worker is sent its own run's id as args.usageCall, as before this,
  // lib/job-args.js, for ctx.usage() and routed hops; the token's is never read from it.)
  it('a task run\'s token holds the run\'s usage id, the runner\'s; a run started with none has none', () => {
    const cli = require('../../lib/cli-options');
    const DeviceManager = require('../../lib/device-manager');
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce'});
    const sent = [];
    try {
      const device = {workerId: 31031, bindings: {'d-t': {identity: 'k', module: 'm', targets: new Set()}}, deviceList: {}, sendInvokeActionMessage: (m) => sent.push(m)};
      DeviceManager.prototype.invokeJobs.call({}, device, 'd-t', 'svc', 'act', {}, `job-${hex()}`, () => {}, {ownerKey: `owner-${hex()}`, timeoutMs: 60000, usageCall: 57});
      assert.strictEqual(sent.length, 1, 'the run was not sent');
      const token = sent[0].args.token;
      issued.push(token);
      assert.strictEqual(tokens().usageCallOf(token), 57);
      DeviceManager.prototype.invokeJobs.call({}, device, 'd-t', 'svc', 'act', {}, `job-${hex()}`, () => {}, {ownerKey: `owner-${hex()}`, timeoutMs: 60000});
      assert.strictEqual(sent.length, 2, 'the second run was not sent');
      issued.push(sent[1].args.token);
      assert.strictEqual(tokens().usageCallOf(sent[1].args.token), null);
    } finally {
      cli.setOptions({});
    }
  });
});

describe('usage 31: the receipt of a call that took a direct hop (unit)', () => {
  const t = 1000;
  const u = () => createUsage({usageDir: null, now: () => t});
  const echo = (o) => ({content: [{type: 'text', text: o}], structuredContent: {o}, isError: false});
  const failed = (text) => ({content: [{type: 'text', text}], isError: true, _meta: {'countinghouse/code': 'MODULE_OWN_CODE'}});
  const read = (rec, call) => rec.recordIn(call, {server: 'github', tool: 'actions_list', bytes: 7, ms: 1, outcome: 'ok', credential: 'GITHUB_TOKEN'});

  it('directHops is a fact on the receipt, never a count, and only when a hop was matched', () => {
    const rec = u();
    const a = rec.beginCall({scenario: 's', tool: 't'});
    const b = rec.beginCall({scenario: 's', tool: 't'});
    rec.directHopMatched(a);
    rec.directHopMatched(a);
    assert.strictEqual(rec.totals(a).directHops, true);
    assert.strictEqual(rec.totals(b).directHops, undefined);
    assert.strictEqual(rec.totals(a).calls, 0, 'a direct hop counts no call');
  });

  it('a mark for a call no longer open, or never begun, is dropped without a word', () => {
    const rec = u();
    const a = rec.beginCall({scenario: 's', tool: 't'});
    rec.recordOut(a, {tool: 't', bytes: 1, ms: 1, outcome: 'ok'});
    assert.doesNotThrow(() => { rec.directHopMatched(a); rec.directHopMatched(999); rec.directHopMatched(null); rec.directHopMatched('1'); });
    assert.strictEqual(rec.totals(a).directHops, undefined, 'a finished call\'s receipt changed');
  });

  it('a success that read nothing counted: the direct channels\' words, never "no server was called"', () => {
    const rec = u();
    const call = rec.beginCall({scenario: 's', tool: 't'});
    rec.directHopMatched(call);
    const r = finishToolCall({usage: rec, call, result: echo('hi'), role: 'scenario', tool: 't', startedMs: t, now: () => t});
    const said = r.content[r.content.length - 1].text;
    assert.ok(!said.includes('no server was called'), said);
    assert.strictEqual(said.indexOf(`${WORDS.direct}; `), 0, said);
    assert.strictEqual(r._meta['countinghouse/receipt'].directHops, true);
  });

  it('beside what was counted, and with the floor\'s words', () => {
    const rec = u();
    const call = rec.beginCall({scenario: 's', tool: 't'});
    read(rec, call);
    rec.directHopMatched(call);
    assert.strictEqual(rec.receiptSentenceOf(call).indexOf(`read 7 B in 1 call to github${WORDS.directBeside}; `), 0);
    const end = rec.serverCallBegun(call);
    assert.strictEqual(rec.receiptSentenceOf(call).indexOf(`read ${WORDS.floor}7 B in 1 call to github ${WORDS.running}${WORDS.directBeside}; `), 0);
    end();
    // (ctx.usage() so far says it too)
    assert.strictEqual(rec.soFar(call).sentence, `read 7 B in 1 call to github${WORDS.directBeside}`);
  });

  it('a failure that took a direct hop gets no receipt: a receipt is a success\'s alone', () => {
    const rec = u();
    const call = rec.beginCall({scenario: 's', tool: 't'});
    rec.directHopMatched(call);
    const r = finishToolCall({usage: rec, call, result: failed('no'), role: 'scenario', tool: 't', startedMs: t, now: () => t});
    assert.strictEqual(r.content.length, 1);
    assert.ok(r._meta['countinghouse/receipt'] === undefined);
  });

  it('a call with no direct hop: unchanged ("no server was called"; a failure gets no receipt)', () => {
    const rec = u();
    const ok = rec.beginCall({scenario: 's', tool: 't'});
    const r = finishToolCall({usage: rec, call: ok, result: echo('hi'), role: 'scenario', tool: 't', startedMs: t, now: () => t});
    assert.strictEqual(r.content[r.content.length - 1].text.indexOf('no server was called; '), 0);
    const no = rec.beginCall({scenario: 's', tool: 't'});
    assert.strictEqual(finishToolCall({usage: rec, call: no, result: failed('no'), role: 'scenario', tool: 't', startedMs: t, now: () => t}).content.length, 1);
  });
});

describe('usage 31: the broker marks the call once a direct hop is matched (unit)', function() {
  this.timeout(20000);
  const cli = require('../../lib/cli-options');
  const CHUtil = require('../../lib/countinghouse-util');
  // (the broker logs; the logger made in before(), never as the file loads)
  before(() => require('../../lib/logger').createLogger());
  const tokens = () => require('../../lib/call-tokens');
  const moduleSpec = require('../../lib/module-spec');
  const usage = () => require('../../lib/usage/runtime').usage();
  const {serialize, toArrayBuffer} = require('../../lib/serialized-result');
  const bytes = (v) => toArrayBuffer(serialize(v));
  const TARGET = {deviceID: 'd-callee', serviceID: 'svc', actionName: 'bump'};
  const wm = (workerId) => ({workerId: workerId, ended: null, replies: [], refusals: [], results: [], moduleSpec: {},
    sendPeerMeteringReplyToChild(m) { this.replies.push(m); },
    sendPeerAnnounceRefusedToChild(m) { this.refusals.push(m); },
    sendPeerResultToChild(m) { this.results.push(m); }});
  let broker = null, caller = null, callee = null, savedCi = null, savedSpec = null;
  const issued = [];
  const calls = [];
  const pair = () => `${caller.workerId}:${callee.workerId}`;
  // (the identity these tokens carry, granted the callee on the channel as its open's access check records it: a match is
  // checked against the grant of its token's identity, and that check is not what these cases are about)
  let identityKey = null;
  const rootFor = (usageCall) => { const t = tokens().issue({billingKey: `k-${hex()}`, identityKey, module: 'token-forge', workerId: caller.workerId, deviceID: 'd-callee', usageCall}); issued.push(t); return t; };
  const begin = () => { const c = usage().beginCall({scenario: 's', tool: 't'}); calls.push(c); return c; };
  const announce = (invokeId, token, target) => broker.handleAnnouncement(Object.assign({channel: pair(), invokeId, token, epoch: 'e1', inputBytes: bytes({input: {}})}, target || TARGET), caller);
  const meter = (invokeId, msgID) => broker.handleMeteringRequest({channel: pair(), invokeId}, msgID, callee);
  const replied = (msgID) => callee.replies.find((r) => r.msgID === msgID);

  beforeEach(() => {
    // (no re-check timer: one would build the process's auth provider after this describe, its file at the repository root)
    cli.setOptions({workerThread: true, moduleSandbox: 'enforce', mcpToolCallCost: 1, peerChannelAuthRecheckSeconds: 0});
    savedCi = CHUtil.ci;
    CHUtil.ci = {recordCall: (key, tool, cost, cb) => cb(null, {charged: cost, balance: 99})};
    const PeerChannelBroker = require('../../lib/peer-channel-broker');
    caller = wm(31);
    callee = wm(32);
    caller.bindings = {'d-callee': {identity: null, module: 'token-forge', targets: new Set(['d-callee|svc|bump'])}};
    callee.bindings = {'d-callee': {identity: null, module: 'callee', targets: new Set()}};
    broker = new PeerChannelBroker({deviceMap: {'d-callee': callee}});
    identityKey = `identity-31-${hex()}`;
    broker.channelRegistry[pair()] = {callerWM: caller, calleeWM: callee,
      grants: {g: {deviceID: 'd-callee', id: 'id-31', meters: new Set([require('../../lib/key-fingerprint').meterId(identityKey)])}}};
    savedSpec = {checkInput: moduleSpec.checkInput, validateSerialized: moduleSpec.validateSerialized};
    moduleSpec.checkInput = (own, deviceID, serviceID, actionName) => (own == null ? null : {key: 'k', serviceID, actionName});
    moduleSpec.validateSerialized = (checked, which, buffer) => Promise.resolve({refused: null, buffer});
  });
  afterEach(() => {
    CHUtil.ci = savedCi;
    Object.assign(moduleSpec, savedSpec);
    for (const t of issued.splice(0)) tokens().drop(t);
    for (const c of calls.splice(0)) { if (!usage().isFinished(c)) usage().recordOut(c, {tool: 't', bytes: 0, ms: 0, outcome: 'cancelled'}); }
  });
  after(() => cli.setOptions({}));

  it('a matched hop, its callee\'s token issued, marks the outer call; the id goes nowhere near the callee', async () => {
    const call = begin();
    const root = rootFor(call);
    announce(1, root);
    meter(1, 'm1');
    await until(() => replied('m1') != null, 'the match\'s reply');
    assert.strictEqual(typeof(replied('m1').token), 'string', JSON.stringify(replied('m1')).slice(0, 300));
    assert.strictEqual(usage().totals(call).directHops, true);
    assert.ok(!('usageCall' in replied('m1')), 'the reply to the callee names a usage call');
  });

  it('a hop deeper in the chain marks its outer call', async () => {
    const call = begin();
    const root = rootFor(call);
    const inner = tokens().issue({billingKey: `k-${hex()}`, identityKey, module: 'token-forge', workerId: caller.workerId, deviceID: 'd-callee', parent: root});
    issued.push(inner);
    announce(2, inner);
    meter(2, 'm2');
    await until(() => replied('m2') != null, 'the match\'s reply');
    assert.strictEqual(typeof(replied('m2').token), 'string');
    assert.strictEqual(usage().totals(call).directHops, true);
  });

  it('a refused match marks nothing: an undeclared action, and a call that ended before the match', async () => {
    const call = begin();
    announce(3, rootFor(call), {deviceID: 'd-callee', serviceID: 'svc', actionName: 'undeclared'});
    meter(3, 'm3');
    await until(() => replied('m3') != null, 'the refusal');
    assert.strictEqual(replied('m3').token, undefined);
    const gone = rootFor(call);
    announce(4, gone);
    tokens().drop(gone);
    meter(4, 'm4');
    await until(() => replied('m4') != null, 'the refusal');
    assert.strictEqual(replied('m4').token, undefined);
    assert.strictEqual(usage().totals(call).directHops, undefined);
  });

  // (defensive, pinned by a stub, not a reachable interleaving: the match's own isLive(callee) held in the same synchronous
  // turn, and a worker's `ended` is set only by its exit handler)
  it('a callee marked ended at its token\'s post (an ended worker\'s post sends nothing) marks nothing: defensive', async () => {
    const call = begin();
    const root = rootFor(call);
    const post = callee.sendPeerMeteringReplyToChild;
    callee.sendPeerMeteringReplyToChild = function(m) { if (typeof(m.token) === 'string') this.ended = {code: 'WORKER_ENDED'}; return post.call(this, m); };
    announce(6, root);
    meter(6, 'm6');
    await until(() => replied('m6') != null, 'the post');
    assert.strictEqual(typeof(replied('m6').token), 'string');
    assert.strictEqual(usage().totals(call).directHops, undefined);
  });

  it('a hop for a call already finished is served, and its mark dropped without a word', async () => {
    const call = begin();
    const root = rootFor(call);
    usage().recordOut(call, {tool: 't', bytes: 0, ms: 0, outcome: 'ok'});
    announce(5, root);
    meter(5, 'm5');
    await until(() => replied('m5') != null, 'the match\'s reply');
    assert.strictEqual(typeof(replied('m5').token), 'string');
    assert.strictEqual(usage().totals(call).directHops, undefined);
  });

  // a match whose token's identity the channel holds no grant for is asked the open's access check (grantOnMatch): refused
  // there, it is answered PEER_NOT_GRANTED and marks nothing; a token with no identity is refused without a lookup
  describe('an identity the channel does not grant', () => {
    const authPath = require.resolve('../../lib/user-auth');
    let savedAuth = null;
    const lookups = [];
    before(() => {
      savedAuth = require.cache[authPath];
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true, exports: (a, b, deviceID, appKey, c, d, e, cb) => {
        lookups.push(deviceID);
        const {CountinghouseError} = require('../../lib/countinghouse-error');
        setImmediate(() => cb(new CountinghouseError('SYSTEM_ERROR_UNKNOWN_USER')));
      }};
    });
    after(() => { if (savedAuth != null) require.cache[authPath] = savedAuth; else delete require.cache[authPath]; });

    it('refused PEER_NOT_GRANTED, never served, nothing marked; and a token with no identity the same, unasked', async () => {
      const call = begin();
      const kept = identityKey;
      try {
        identityKey = `identity-31-other-${hex()}`;
        announce(7, rootFor(call));
        meter(7, 'm7');
        await until(() => replied('m7') != null, 'the refusal');
        identityKey = null;
        announce(8, rootFor(call));
        meter(8, 'm8');
        await until(() => replied('m8') != null, 'the refusal');
      } finally {
        identityKey = kept;
      }
      assert.deepStrictEqual([replied('m7').token, replied('m8').token], [undefined, undefined]);
      assert.deepStrictEqual(caller.results.map((r) => r.errCode), ['PEER_NOT_GRANTED', 'PEER_NOT_GRANTED']);
      assert.deepStrictEqual(lookups, ['d-callee'], 'the ungranted identity asked once, the one with none never');
      assert.strictEqual(usage().totals(call).directHops, undefined);
    });
  });
});

// ---- end to end: hosting's shape ----
const PORTS = {direct: testPort(9847), routed: testPort(9848)};
const STAND_IN = testPort(9849);
const KEY = 'usage-31-key';
const TOKEN = `ghp_${'F'.repeat(36)}`;

// the scenario: one server call through its part, then its answer, its error or a refusal of its own
function writeScenario(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'hopService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'hop-scenario', version: '1.0.0', countinghouse: {role: 'scenario', calls: ['remote-probe/probeService.callTool']}}));
  const action = (name, description) => ({name, description, input: {schema: `/hopService/${name}/input`}, output: {schema: `/hopService/${name}/output`}});
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: 'hop-scenario', manufacturer: 'countinghouse-test', modelDescription: 'usage 31: a scenario whose part reads a server',
    serviceList: {'urn:countinghouse-test:serviceID:hopService': {actionList: [action('read_once', 'Reads once through its part.'), action('read_then_fail', 'Reads once through its part, then fails.'),
      action('read_then_refuse', 'Reads once through its part, then refuses the request.')]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    hopService: {read_once: {input: {type: 'object'}, output: {type: 'object'}}, read_then_fail: {input: {type: 'object'}, output: {type: 'object'}},
      read_then_refuse: {input: {type: 'object'}, output: {type: 'object'}}}}));
  const read = "await ctx.call('remote-probe/probeService.callTool', {tool: 'echo_text', args: {a: 1}})";
  fs.writeFileSync(path.join(dir, 'handlers', 'hopService', 'read_once.js'), `module.exports = async (input, ctx) => { ${read}; return {output: {done: true}}; };\n`);
  fs.writeFileSync(path.join(dir, 'handlers', 'hopService', 'read_then_fail.js'), `module.exports = async (input, ctx) => { ${read}; throw new Error('the scenario gave up'); };\n`);
  fs.writeFileSync(path.join(dir, 'handlers', 'hopService', 'read_then_refuse.js'), `module.exports = async (input, ctx) => { ${read}; throw ctx.error('HOP_PROBE_REFUSED', 'no such run', null, {kind: 'caller'}); };\n`);
}

// a usage directory's Out records (a call's own line: no server)
function outRecords(usageDir) {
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

describe('usage 31: hosting\'s shape, end to end', function() {
  this.timeout(180000);
  let standIn = null;
  let usageRoot = null;
  const servers = {};
  before(async () => {
    const root = tmpDirs.mkdtemp('ch-usage-31-');
    usageRoot = root;
    const scenario = path.join(root, 'hop-scenario');
    const probe = path.join(scenario, 'node_modules', 'remote-probe');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), probe, {recursive: true});
    const pkgPath = path.join(probe, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${STAND_IN}/mcp`;
    pkg.countinghouse.role = 'part';
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    writeScenario(scenario);
    const auth = path.join(root, 'auth.json');
    fs.writeFileSync(auth, JSON.stringify({[KEY]: {userName: 'usage-31', devices: ['*'], runsModules: ['hop-scenario']}}), {mode: 0o600});
    const allowance = path.join(root, 'remote-credentials.json');
    fs.writeFileSync(allowance, JSON.stringify({[`http://127.0.0.1:${STAND_IN}`]: ['CH_TEST_REMOTE_TOKEN']}));
    standIn = await startRemoteServer(STAND_IN);
    // --store local keeps no Redis; startServer would add the harness's --redisUrl.
    const redisUrl = process.env.CH_TEST_REDIS_URL;
    delete process.env.CH_TEST_REDIS_URL;
    try {
      for (const [which, flags] of [['direct', []], ['routed', ['--no-directPeerChannels']]]) {
        const dir = path.join(root, which);
        servers[which] = await startServer(PORTS[which], ['--debug', '--debugKey', KEY, '--workerThread', ...flags, '--moduleSandbox', 'enforce',
          '--store', 'local', '--storePath', path.join(dir, 'store'), '--moduleDataPath', path.join(dir, 'module_data'), '--modulePath', path.join(dir, 'modules'),
          '--usageDir', path.join(dir, 'usage'), '--authConfigPath', auth, '--remoteCredentials', allowance, '--loadModule', scenario], {env: {CH_TEST_REMOTE_TOKEN: TOKEN}});
      }
    } finally {
      if (redisUrl !== undefined) process.env.CH_TEST_REDIS_URL = redisUrl;
    }
  });
  after(async () => {
    for (const s of Object.values(servers)) await stopServer(s);
    if (standIn != null) await standIn.close();
  });

  const said = (raw) => raw.content[raw.content.length - 1].text;

  it('direct channels: the part\'s server call is not counted, and the receipt says so, never "no server was called"', async () => {
    const before = standIn.calls.length;
    const raw = await mcpCall(PORTS.direct, KEY, 'read_once', {});
    const shown = JSON.stringify(raw).slice(0, 1500);
    assert.strictEqual(raw.isError, false, shown);
    assert.deepStrictEqual(standIn.calls.slice(before), ['echo_text'], shown);
    const receipt = raw._meta['countinghouse/receipt'];
    assert.deepStrictEqual([receipt.calls, receipt.directHops], [0, true], shown);
    assert.ok(!said(raw).includes('no server was called'), shown);
    assert.strictEqual(said(raw).indexOf(`${WORDS.direct}; `), 0, shown);
  });

  // (a receipt only on a success: an error and a refusal after the part's read carry none, either way the hop goes)
  for (const which of ['direct', 'routed']) {
    it(`${which === 'direct' ? 'direct channels' : 'through the main thread'}: an error and a refusal after the part's read carry no receipt`, async () => {
      for (const [tool, code, outcome] of [['read_then_fail', 'DEVICE_INVOKE_EXCEPTION', 'error'], ['read_then_refuse', 'HOP_PROBE_REFUSED', 'refused']]) {
        const before = standIn.calls.length;
        const raw = await mcpCall(PORTS[which], KEY, tool, {});
        const shown = JSON.stringify(raw).slice(0, 1500);
        assert.strictEqual(raw.isError, true, shown);
        assert.strictEqual(raw._meta['countinghouse/code'], code, shown);
        // (the part's server call was made: the call read a server)
        assert.deepStrictEqual(standIn.calls.slice(before), ['echo_text'], shown);
        assert.ok(raw._meta['countinghouse/receipt'] === undefined, shown);
        assert.strictEqual(raw.content.length, 1, shown);
        // (its usage still recorded: the Out record the report counts, as an error or a refusal)
        const outs = () => outRecords(path.join(usageRoot, which, 'usage')).filter((r) => r.tool === tool);
        await waitFor(() => outs().length === 1, 10000, `${tool}'s Out record`);
        assert.strictEqual(outs()[0].outcome, outcome, JSON.stringify(outs()));
      }
    });
  }

  it('through the main thread: the part\'s server call is counted, and nothing is said of direct channels', async () => {
    const raw = await mcpCall(PORTS.routed, KEY, 'read_once', {});
    const shown = JSON.stringify(raw).slice(0, 1500);
    assert.strictEqual(raw.isError, false, shown);
    const receipt = raw._meta['countinghouse/receipt'];
    assert.deepStrictEqual([receipt.calls, receipt.directHops], [1, undefined], shown);
    assert.strictEqual(said(raw).indexOf('read 7 B in 1 call to probe; '), 0, shown);
  });
  tmpDirs.hooks();
});
