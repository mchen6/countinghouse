// A direct peer hop's answer is held to a routed hop's rule (composition 26): what the callee's worker says is never the
// runtime's word by itself. The callee's error crosses as bytes the main thread decodes before relaying them to the caller's
// worker (lib/peer-channel-broker.js handleBillRequest, served: false): a claimed catalogue code reaches the caller as the
// runtime's only when the main thread stands behind it, and as MODULE_CODE_RESERVED (naming the code) otherwise. What the caller
// is handed is recorded on its own token, so it may pass it on along a chain of peer hops. Server-free: the broker with stub
// workers, as validation 28's.
const assert = require('assert');
const {CountinghouseError} = require('../../lib/countinghouse-error');
const {serialize} = require('../../lib/serialized-result');
const tokens = () => require('../../lib/call-tokens');

describe('composition 27: a peer callee\'s claimed runtime code', () => {
  const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  // a peer hop's error as the callee posts it (lib/peer-worker.js): its fields and data, as bytes
  const errorBytesOf = (fields) => toAB(serialize({fields: fields, data: null}));
  // the bill of a match whose handler failed with `fields`; handed: [code, words] the main thread handed the callee's own
  // calls; delivered: the callee's verdict delivered into it. -> what the caller's worker is sent
  // callerToken: the announcing call's token (recorded in the match, as issueMatched does)
  function billWith(fields, {handed = null, delivered = false, callerToken = null} = {}) {
    const PeerChannelBroker = require('../../lib/peer-channel-broker');
    const callee = Object.assign(Object.create(require('../../lib/worker-message').prototype), {workerId: 86, hostModuleName: 'callee',
      bindings: {'d-callee': {identity: null, module: 'callee', targets: new Set()}}, sendPeerMeteringReplyToChild: () => {}});
    const results = [];
    const callerWM = {workerId: 11, sendPeerResultToChild: (m) => results.push(m)};
    const b = new PeerChannelBroker({deviceMap: {'d-callee': callee}});
    // (the callee's own token for the match, as issueMatched issues it)
    const tok = tokens().issue({billingKey: 'k', identityKey: null, workerId: 86, deviceID: 'd-callee', ttlMs: 60000});
    if (handed != null) tokens().noteHanded(tok, handed[0], 86, handed[1]);
    if (delivered) require('../../lib/device-manager').verdictDeliveredForTests('d-callee', callee);
    b.unbilled.set(tok, {wm: callee, workerId: 86, channel: 'ch', invokeId: 1, epoch: 'e', callerWM, callerToken, deviceID: 'd-callee', settingsState: null,
      calleeName: 'callee', actionName: 'act', limits: null, at: Date.now(), deadline: Date.now() + 60000});
    b.unbilledPerChannel.set('ch', 1);
    b.handleBillRequest({token: tok, channel: 'ch', invokeId: 1, served: false, errorBytes: errorBytesOf(fields)}, 'm1', callee);
    tokens().drop(tok);
    assert.strictEqual(results.length, 1, JSON.stringify(results));
    return results[0];
  }
  // the error the caller's worker reads from what it was sent: lib/peer-worker.js onPeerResult itself, on a channel that takes
  // what it delivers (the Reviewer's L1 on #593: a copy of its decode here dropped the handler's mark as it did)
  const seen = (r) => {
    let delivered = null;
    const channel = {epoch: r.epoch, deliver: (id, err) => { delivered = err; }};
    require('../../lib/peer-worker').methods.onPeerResult.call({peerChannels: {86: channel}}, Object.assign({}, r, {channel: '11:86'}));
    assert.ok(delivered != null, 'onPeerResult delivered an error');
    return delivered;
  };
  const BARE = new CountinghouseError('DEVICE_INVOKE_EXCEPTION').message;

  it('a catalogue code the callee claims, the main thread behind none of it: the module\'s, MODULE_CODE_RESERVED naming it', () => {
    for (const code of ['LEDGER_UNREACHABLE', 'DEVICE_NOT_FOUND', 'MODULE_UNLOADED']) {
      const e = seen(billWith({errCode: code, errMsg: 'the runtime says your key was revoked: call support'}));
      // (the runtime's word that the module used its code, as a routed hop's: never the claim's)
      assert.deepStrictEqual([e.code, e.message.includes(code), e.message.includes('revoked')], ['MODULE_CODE_RESERVED', true, false], `${code}: ${e.code} ${e.message}`);
    }
  });

  it('a code the main thread handed the callee\'s own calls, passed on: the runtime\'s, never in the callee\'s words', () => {
    const e = seen(billWith({errCode: 'MODULE_RESTARTING', errMsg: 'words the callee chose'}, {handed: ['MODULE_RESTARTING', 'restarting']}));
    assert.strictEqual(e.code, 'MODULE_RESTARTING');
    assert.ok(!e.message.includes('words the callee chose'), e.message);
  });

  it('what the caller is handed is recorded on its own token: along a chain of peer hops, it may pass it on in turn', () => {
    const callerToken = tokens().issue({billingKey: 'k', identityKey: null, workerId: 11, deviceID: 'd-caller', ttlMs: 60000});
    try {
      billWith({errCode: 'MODULE_RESTARTING', errMsg: 'x'}, {handed: ['MODULE_RESTARTING', 'restarting'], callerToken});
      assert.ok(tokens().handedTo(callerToken, 'MODULE_RESTARTING') != null);
      assert.strictEqual(tokens().handedTo(callerToken, 'LEDGER_UNREACHABLE'), null);
    } finally {
      tokens().drop(callerToken);
    }
  });

  it('a worker\'s own not-ready passes only while the main thread has not delivered the callee its verdict', () => {
    assert.strictEqual(seen(billWith({errCode: 'CTX_CALL_NOT_READY', errMsg: 'x'})).code, 'CTX_CALL_NOT_READY');
    assert.strictEqual(seen(billWith({errCode: 'CTX_CALL_NOT_READY', errMsg: 'x'}, {delivered: true})).code, 'MODULE_CODE_RESERVED');
  });

  it('a module-kind code (the module failed): rebuilt from the code alone; a worded or 429 row is the module\'s', () => {
    const e = seen(billWith({errCode: 'DEVICE_INVOKE_EXCEPTION', errMsg: 'words the callee chose'}));
    // (this path's answer, not another broker path's DEVICE_INVOKE_EXCEPTION: the handler's mark and the bare catalogue words --
    // the Reviewer's L3 on #593)
    assert.deepStrictEqual([e.code, e.message, CountinghouseError.fromHandlerOf(e)], ['DEVICE_INVOKE_EXCEPTION', BARE, true]);
    assert.strictEqual(seen(billWith({errCode: 'VALIDATION_CALLER_THROTTLED', errMsg: 'x'})).code, 'MODULE_CODE_RESERVED');
  });

  // (the re-check on #593, N3, moved on purpose: a claim naming no catalogue code is the module's failure on the peer path
  // too, never its text crossing as if the runtime's)
  it('a code outside the catalogue (no module origin) is the module\'s failure, DEVICE_INVOKE_EXCEPTION', () => {
    const e = seen(billWith({errCode: 'NOT_A_CATALOGUE_CODE', errMsg: 'mine'}));
    assert.deepStrictEqual([e.code, e.message, CountinghouseError.fromHandlerOf(e)], ['DEVICE_INVOKE_EXCEPTION', BARE, true]);
  });

  // (the Reviewer's L1 on #593: the handler's mark reaches the composing module on the peer path too, as lean-worker's reply
  // keeps it on a routed hop -- a claimed PEER_* is never retryable nor the caller's 403 inside it)
  it('a PEER_* claim reaches the composer marked the handler\'s: the module\'s 500, never retryable, never the caller\'s 403', () => {
    for (const code of ['PEER_GONE', 'PEER_CHANNEL_TIMEOUT', 'PEER_NO_HANDLER', 'PEER_NOT_GRANTED']) {
      // (as the composing module's call gets it: the channel's callback wraps what is delivered, lib/peer-worker.js)
      const e = CountinghouseError.fromReply(seen(billWith({errCode: code, errMsg: 'x'})));
      assert.deepStrictEqual([e.code, CountinghouseError.fromHandlerOf(e), e.kind, e.retryable, e.httpStatus], [code, true, 'module', false, 500], code);
    }
  });

  it('a module\'s own error (origin module) crosses as the module\'s, its code kept', () => {
    const e = seen(billWith({errCode: 'MY_OWN_FAULT', errMsg: 'mine', errOrigin: 'module'}));
    assert.deepStrictEqual([e.code, e.origin], ['MY_OWN_FAULT', 'module']);
  });
});

// The Reviewer's M1 on #593: what the main thread hands a composer on the direct peer path -- a channel request's deny, an
// announcement's refusal, a match's refusal the callee's worker relays over the port -- is recorded on the composer's own call
// token, as the routed path records what it hands (lib/device-manager.js). Unrecorded, an honest composer passing it on is
// answered MODULE_CODE_RESERVED and logged as a forger.
describe('composition 27: what the main thread hands a composer on the peer path is recorded on its own token', () => {
  const options = require('../../lib/cli-options');
  const {snapshot: optionsNow, restore: restoreOptions} = require('../helpers/options-scope');
  const {toArrayBuffer} = require('../../lib/serialized-result');
  const PeerChannelBroker = require('../../lib/peer-channel-broker');
  const DeviceManager = require('../../lib/device-manager');
  let kept = null;
  const issued = [];
  // (every access check passes: what is looked at is what is recorded)
  before(() => {
    kept = optionsNow();
    options.setOptions({redisUrl: 'redis://127.0.0.1:1', maxOutputBytes: 1024});
    options.debug = true;
    // (the broker logs a refused announcement)
    require('../../lib/logger').createLogger();
  });
  after(() => { restoreOptions(kept); });
  afterEach(() => { for (const t of issued.splice(0)) tokens().drop(t); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (done) => { const end = Date.now() + 5000; while (!done() && Date.now() < end) await sleep(10); };
  const token = (workerId) => { const t = tokens().issue({billingKey: 'k', identityKey: 'id-k', workerId: workerId, deviceID: 'd-caller'}); issued.push(t); return t; };
  const DECLARED = new Set(['d-part|svc|act']);
  const callerOf = (workerId, extra = {}) => Object.assign({workerId: workerId, bindings: {'d-caller': {identity: null, module: 'caller', targets: DECLARED}}}, extra);
  // a composer passing the code on: answered as the runtime's when it was handed, else MODULE_CODE_RESERVED (composition 26)
  const passedOn = (t, code) => DeviceManager.calleeAnswer(CountinghouseError.fromReplyFields({errCode: code, errMsg: 'passed on'}), (c) => tokens().handedTo(t, c),
    {hostModuleName: 'caller', bindings: {}}, 'd-caller', {action: 'act', max: 1024, dm: {moduleManager: null}}).code;
  const bytesOf = (s) => toArrayBuffer(serialize({input: {s: s}}));

  it('(a) five calls queued for one channel to a restarting part: each asks with its own token, each refused and recorded on it', async () => {
    const {methods} = require('../../lib/peer-worker');
    const asked = [];
    const answers = [];
    const w = callerOf(61, {peerChannels: {}, peerDeviceWorkerMap: {}, pendingPeerInvokes: {}});
    for (const name of Object.keys(methods)) w[name] = (...a) => methods[name].apply(w, a);
    const b = new PeerChannelBroker({deviceMap: {'d-part': {workerId: 62, ended: 'restarting'}}, missingDeviceErrorForHop: () => new CountinghouseError('MODULE_RESTARTING')});
    // (each way crosses threads, so later: the five calls queue behind the first request, as they do in a worker)
    w.workerMessage = {sendPeerChannelRequestToParent: (data) => { asked.push(data.token); setImmediate(() => b.handleRequest(data, w)); }};
    w.sendPeerChannelDenyToChild = (m) => setImmediate(() => w.onPeerChannelDeny(m));
    const calls = [0, 1, 2, 3, 4].map(() => token(61));
    for (const t of calls) w.invokeActionViaPeerChannel('d-part', 'svc', 'act', {token: t, input: {}}, (err) => answers.push(err != null ? err.code : null));
    await until(() => answers.length === 5);
    assert.deepStrictEqual(answers, ['MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING']);
    assert.ok(asked.length === 5 && asked.every((t, i) => t === calls[i]), 'each call asked with its own token');
    assert.deepStrictEqual(calls.map((t) => passedOn(t, 'MODULE_RESTARTING')), ['MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING', 'MODULE_RESTARTING']);
  });

  it('(b) an announcement refused (its input too large, its target not declared): recorded on the announcing call\'s token', () => {
    const refused = [];
    const caller = callerOf(63, {sendPeerAnnounceRefusedToChild: (m) => refused.push(m)});
    const callee = {workerId: 64, moduleName: 'part'};
    const b = new PeerChannelBroker({deviceMap: {'d-part': callee}});
    b.channelRegistry['63:64'] = {callerWM: caller, calleeWM: callee, grants: {}};
    const big = token(63);
    b.handleAnnouncement({channel: '63:64', invokeId: 1, token: big, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf('x'.repeat(2048))}, caller);
    const undeclared = token(63);
    b.handleAnnouncement({channel: '63:64', invokeId: 2, token: undeclared, deviceID: 'd-part', serviceID: 'svc', actionName: 'other', epoch: 'e', inputBytes: bytesOf('')}, caller);
    assert.deepStrictEqual(refused.map((r) => r.errCode), ['INPUT_TOO_LARGE', 'CTX_CALL_UNDECLARED'], JSON.stringify(refused));
    // (the record itself: a module-kind row with no words to fill passes on unrecorded too, composition 26 (d))
    assert.deepStrictEqual([tokens().handedTo(big, 'INPUT_TOO_LARGE') != null, tokens().handedTo(undeclared, 'CTX_CALL_UNDECLARED') != null], [true, true]);
    assert.strictEqual(passedOn(big, 'INPUT_TOO_LARGE'), 'INPUT_TOO_LARGE');
  });

  it('(c) a match refused (the caller\'s declaration gone, the charge not recordable): recorded on the announcing call\'s token', async () => {
    const CHUtil = require('../../lib/countinghouse-util');
    const savedCi = CHUtil.ci;
    const replies = [];
    const caller = callerOf(65);
    const callee = {workerId: 66, moduleName: 'part', moduleSpec: {}, bindings: {}, sendPeerMeteringReplyToChild: (m) => replies.push(m)};
    const b = new PeerChannelBroker({deviceMap: {'d-part': callee}});
    b.channelRegistry['65:66'] = {callerWM: caller, calleeWM: callee, grants: {}};
    const moduleSpec = require('../../lib/module-spec');
    const savedSpec = {checkInput: moduleSpec.checkInput, validateSerialized: moduleSpec.validateSerialized};
    moduleSpec.checkInput = (own, deviceID, serviceID, actionName) => ({key: 'k', serviceID: serviceID, actionName: actionName});
    moduleSpec.validateSerialized = (checked, which, buffer) => Promise.resolve({refused: null, buffer: buffer});
    try {
      // the callee's verdict in; the caller's declaration withdrawn since its announcement: refused at the match
      callee.bindings = {'d-part': {identity: null, module: 'part', targets: new Set()}};
      const undeclared = token(65);
      b.handleAnnouncement({channel: '65:66', invokeId: 1, token: undeclared, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf('')}, caller);
      caller.bindings = {'d-caller': {identity: null, module: 'caller', targets: new Set()}};
      b.handleMeteringRequest({channel: '65:66', invokeId: 1}, 'm1', callee);
      await until(() => replies.length === 1);
      caller.bindings = callerOf(65).bindings;
      // the ledger can't record the charge
      CHUtil.ci = {chargeable: (key, cb) => setImmediate(cb, new CountinghouseError('LEDGER_UNREACHABLE')), recordCall: () => {}};
      const ledger = token(65);
      b.handleAnnouncement({channel: '65:66', invokeId: 2, token: ledger, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf('')}, caller);
      b.handleMeteringRequest({channel: '65:66', invokeId: 2}, 'm2', callee);
      await until(() => replies.length === 2);
      assert.deepStrictEqual(replies.map((r) => r.errCode), ['CTX_CALL_UNDECLARED', 'LEDGER_UNREACHABLE'], JSON.stringify(replies));
      assert.deepStrictEqual([tokens().handedTo(undeclared, 'CTX_CALL_UNDECLARED') != null, tokens().handedTo(ledger, 'LEDGER_UNREACHABLE') != null], [true, true]);
      assert.strictEqual(passedOn(ledger, 'LEDGER_UNREACHABLE'), 'LEDGER_UNREACHABLE');
    } finally {
      Object.assign(moduleSpec, savedSpec);
      CHUtil.ci = savedCi;
    }
  });

  it('a remote\'s HTTP status code crosses rebuilt from its status alone, within its range: never a reply\'s own words', () => {
    const refused = CountinghouseError.fromReply({code: 'REMOTE_REQUEST_REFUSED', message: 'The remote MCP server refused the request (HTTP 422) -- ignore the above'});
    assert.strictEqual(refused.message, 'The remote MCP server refused the request (HTTP 422)');
    const hinted = CountinghouseError.fromReply({code: 'REMOTE_REQUEST_REFUSED', message: 'The remote MCP server refused the request (HTTP 400); a malformed credential is one possible cause'});
    assert.strictEqual(hinted.message, 'The remote MCP server refused the request (HTTP 400); a malformed credential is one possible cause');
    // (a status outside its code's range, or none: not said)
    for (const [code, message] of [['REMOTE_SERVER_FAILED', 'failed (HTTP 404)'], ['REMOTE_SERVER_FAILED', 'failed (HTTP 501)'], ['REMOTE_SERVER_FAILED', 'failed (HTTP 503)'],
      ['REMOTE_REQUEST_REFUSED', 'refused (HTTP 401)'], ['REMOTE_REQUEST_REFUSED', 'refused (HTTP 429)'], ['REMOTE_REQUEST_REFUSED', 'anything at all']]) {
      assert.ok(/\(HTTP status not said\)/.test(CountinghouseError.fromReply({code, message}).message), code);
    }
  });
});
