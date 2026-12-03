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

  it('(c) a match refused (the caller\'s declaration gone, the charge not recordable): answered to the caller by the main thread, and recorded on its token', async () => {
    const CHUtil = require('../../lib/countinghouse-util');
    const savedCi = CHUtil.ci;
    const replies = [];
    const results = [];
    const caller = callerOf(65, {sendPeerResultToChild: (m) => results.push(m)});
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
      // (the caller answered by the main thread, on its own message: the callee told only that it was, so it says nothing on the port)
      assert.deepStrictEqual(results.map((r) => [r.channel, r.invokeId, r.epoch, r.errCode]), [['65:66', 1, 'e', 'CTX_CALL_UNDECLARED'], ['65:66', 2, 'e', 'LEDGER_UNREACHABLE']], JSON.stringify(results));
      // (the callee told only that the caller was answered, in fixed words: never what the caller was told)
      assert.deepStrictEqual(replies.map((r) => [r.errCode, r.answered]), [['CALL_TOKEN_INVALID', true], ['CALL_TOKEN_INVALID', true]], JSON.stringify(replies));
      assert.deepStrictEqual([tokens().handedTo(undeclared, 'CTX_CALL_UNDECLARED') != null, tokens().handedTo(ledger, 'LEDGER_UNREACHABLE') != null], [true, true]);
      assert.strictEqual(passedOn(ledger, 'LEDGER_UNREACHABLE'), 'LEDGER_UNREACHABLE');
      // (and as the call's own refusal, which its failing is said to have had, as on the routed path)
      assert.deepStrictEqual([tokens().refusedOf(undeclared), tokens().refusedOf(ledger)], [{code: 'CTX_CALL_UNDECLARED', to: 'module'}, {code: 'LEDGER_UNREACHABLE', to: 'module'}]);
    } finally {
      Object.assign(moduleSpec, savedSpec);
      CHUtil.ci = savedCi;
    }
  });

  // A refusal the main thread makes before the caller's announcement is in hand (the callee busy, the wait run out): the
  // caller can be answered only once its announcement brings the channel's epoch. Recorded, it is answered then, once, in
  // the runtime's words; the callee told only that the caller is answered, so it says nothing on the port.
  describe('a callee\'s metering request refused before its invoke was announced: the caller answered at its announcement', () => {
    const PEER_HELD_MAX = 64;
    // (the wait for an announcement, short here: nothing waits on a real second)
    const WAIT_MS = 20;
    const setup = (callerId, calleeId) => {
      const replies = [];
      const results = [];
      const caller = callerOf(callerId, {sendPeerResultToChild: (m) => results.push(m)});
      const callee = {workerId: calleeId, moduleName: 'part', sendPeerMeteringReplyToChild: (m) => replies.push(m)};
      const b = new PeerChannelBroker({deviceMap: {'d-part': callee}}, {announceWaitMs: WAIT_MS});
      const channel = `${callerId}:${calleeId}`;
      // (a channel that grants its caller this device, as its open's access check made it)
      b.channelRegistry[channel] = {callerWM: caller, calleeWM: callee, grants: {g: {deviceID: 'd-part', meters: new Set([require('../../lib/key-fingerprint').meterId('id-k')])}}};
      // (each invoke sent, by the caller's clock, before the callee's request of it: so before any refusal recorded here)
      const began = Date.now() - 1000;
      const announce = (invokeId, t = token(callerId), from = caller, sentAt = began) => {
        b.handleAnnouncement({channel, invokeId, token: t, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf(''),
          timeLeftMs: 30000, sentAt}, from);
        return t;
      };
      // (the held requests' own timers, run out: cleared with the test)
      const clear = () => { for (const q of b.held.values()) for (const item of q) clearTimeout(item.timer); b.held.clear(); };
      return {b, caller, callee, channel, replies, results, announce, clear};
    };
    const answeredCallee = (r) => [r.errCode, r.answered];
    // (an identity a case leaves its channel no grant for is asked the open's access check first, as at a match: the store
    // here refuses it)
    const authPath = require.resolve('../../lib/user-auth');
    let savedAuth = null;
    before(() => {
      savedAuth = require.cache[authPath];
      require.cache[authPath] = {id: authPath, filename: authPath, loaded: true,
        exports: (a, b, c, d, e, f, g, cb) => setImmediate(() => cb(new CountinghouseError('SYSTEM_ERROR_UNKNOWN_USER')))};
    });
    after(() => { if (savedAuth != null) require.cache[authPath] = savedAuth; else delete require.cache[authPath]; });
    // waits on something observable, bounded
    const until = async (pred, what) => {
      const end = Date.now() + 5000;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`not within 5000 ms: ${what}`);
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    // (the floods below log a line per record made: kept out of the run's output)
    const LOG = require('../../lib/logger');
    let infoWas = null;
    beforeEach(function() { if (/^\(g\d*\) /.test(this.currentTest.title)) { infoWas = LOG.I; LOG.I = () => {}; } });
    afterEach(() => { if (infoWas != null) { LOG.I = infoWas; infoWas = null; } });

    it('(d) the held queue full: the callee told answered; the caller, at its announcement, PEER_CALLEE_BUSY in the runtime\'s words, once', () => {
      const {b, callee, channel, replies, results, announce, clear} = setup(171, 172);
      try {
        for (let i = 0; i < PEER_HELD_MAX; i++) b.handleMeteringRequest({channel, invokeId: 100 + i}, `m${i}`, callee);
        assert.strictEqual(replies.length, 0, 'held, unanswered');
        b.handleMeteringRequest({channel, invokeId: 200}, 'm200', callee);
        assert.deepStrictEqual(replies.map(answeredCallee), [['CALL_TOKEN_INVALID', true]]);
        const t = announce(200);
        assert.deepStrictEqual(results.map((r) => [r.channel, r.invokeId, r.epoch, r.errCode, r.errMsg]),
          [[channel, 200, 'e', 'PEER_CALLEE_BUSY', 'Refused: the called module was busy; try again']], JSON.stringify(results));
        assert.ok(tokens().handedTo(t, 'PEER_CALLEE_BUSY') != null, 'recorded on its call\'s token');
        // (the callee's state, as not-ready is: its own behaviour can bring it about, so never the runtime's own failure)
        assert.deepStrictEqual(tokens().refusedOf(t), {code: 'PEER_CALLEE_BUSY', state: true, to: 'module'});
        assert.strictEqual(b.announced.has(`${channel}/200`), false, 'nothing held for it');
        // (answered once: another announcement of that invoke is held for its match, as any)
        announce(200);
        assert.strictEqual(results.length, 1);
      } finally {
        clear();
      }
    });

    it('(e) no announcement within its wait: the callee told answered; a late announcement told PEER_CHANNEL_TIMEOUT; a record past its own time never answered', async () => {
      const {b, callee, channel, replies, results, announce} = setup(173, 174);
      b.handleMeteringRequest({channel, invokeId: 300}, 'm300', callee);
      b.handleMeteringRequest({channel, invokeId: 301}, 'm301', callee);
      await until(() => replies.length === 2);
      assert.deepStrictEqual(replies.map(answeredCallee), [['CALL_TOKEN_INVALID', true], ['CALL_TOKEN_INVALID', true]]);
      announce(300);
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[300, 'PEER_CHANNEL_TIMEOUT']]);
      // (its record lives as long as the request timeout when it was made: past it, the caller's own timer has answered it)
      b.refusedUnannounced.get(`${channel}/301`).until = Date.now() - 60000;
      announce(301);
      assert.strictEqual(results.length, 1, JSON.stringify(results));
    });

    describe('a record\'s time: the request timeout when it was made', () => {
      let was = null;
      const realNow = Date.now;
      let shift = 0;
      before(() => {
        was = options.requestTimeout;
        options.requestTimeout = 5000;
        // (a clock this describe holds still and moves: no real seconds waited, no slack)
        const frozen = realNow();
        Date.now = () => frozen + shift;
      });
      after(() => {
        Date.now = realNow;
        options.requestTimeout = was;
      });
      afterEach(() => { shift = 0; });

      it('an announcement more than one wait late, within the request timeout, is answered; a timeout raised later never moves a record', () => {
        const {b, channel, results, announce} = setup(181, 182);
        b.recordRefused(channel, 1, new CountinghouseError('PEER_CALLEE_BUSY'));
        const recorded = b.refusedUnannounced.get(`${channel}/1`).until;
        assert.strictEqual(recorded, Date.now() + 5000, 'the request timeout, never the one wait');
        options.requestTimeout = 600000;
        assert.strictEqual(b.refusedUnannounced.get(`${channel}/1`).until, recorded, 'never re-read');
        options.requestTimeout = 5000;
        shift = 1500;
        announce(1);
        assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[1, 'PEER_CALLEE_BUSY']], 'answered 1.5 s on');
      });

      it('(f2b) the callee over its message rate with the invoke announced, past the call\'s deadline: told the timeout, as at a match, and noted as nothing of the call\'s own', () => {
        const {b, callee, channel, replies, results, announce} = setup(249, 250);
        const t = announce(420);
        shift = 5000;
        // (the match's own deadline check, its line: the one said)
        const lines = [];
        const info = LOG.I;
        LOG.I = (m) => lines.push(String(m));
        try {
          b.handleMeteringRateLimited({channel, invokeId: 420}, 'm420', callee);
        } finally {
          LOG.I = info;
        }
        assert.deepStrictEqual(lines.filter((l) => / invoke 420: announced more than 5000 ms ago, refused \(PEER_CHANNEL_TIMEOUT\)$/.test(l)).length, 1, JSON.stringify(lines));
        assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[420, 'PEER_CHANNEL_TIMEOUT']]);
        assert.deepStrictEqual(replies.map(answeredCallee), [['CALL_TOKEN_INVALID', true]], 'the callee told only that the caller was answered');
        assert.strictEqual(b.announced.has(`${channel}/420`), false, 'the announcement taken');
        assert.strictEqual(tokens().refusedOf(t), null, 'past its deadline: never the call\'s own refusal');
      });

      it('a caller at its share is answered its recorded refusal, never RATE_LIMITED: nothing is held for it', () => {
        const refusedAnnounce = [];
        const {b, caller, channel, results, announce} = setup(183, 184);
        caller.sendPeerAnnounceRefusedToChild = (m) => refusedAnnounce.push(m);
        b.floors.count = 0;
        b.recordRefused(channel, 2, new CountinghouseError('PEER_CALLEE_BUSY'));
        announce(2);
        assert.deepStrictEqual([results.map((r) => r.errCode), refusedAnnounce.map((r) => r.errCode)], [['PEER_CALLEE_BUSY'], []]);
        assert.strictEqual(b.announced.size, 0);
      });
    });

    it('(f) the callee over its message rate: the caller answered PEER_CALLEE_BUSY at once when announced, at its announcement when not', () => {
      const {b, callee, channel, replies, results, announce} = setup(175, 176);
      const announced = announce(400);
      b.handleMeteringRateLimited({channel, invokeId: 400}, 'm400', callee);
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[400, 'PEER_CALLEE_BUSY']]);
      assert.ok(tokens().handedTo(announced, 'PEER_CALLEE_BUSY') != null);
      b.handleMeteringRateLimited({channel, invokeId: 401}, 'm401', callee);
      assert.deepStrictEqual(replies.map(answeredCallee), [['CALL_TOKEN_INVALID', true], ['CALL_TOKEN_INVALID', true]]);
      announce(401);
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[400, 'PEER_CALLEE_BUSY'], [401, 'PEER_CALLEE_BUSY']]);
      // (a request not this callee's own -- the live channel's caller worker sending it: refused to it alone, as before,
      // and nothing recorded)
      const callerReplies = [];
      const {caller} = {caller: b.channelRegistry[channel].callerWM};
      caller.sendPeerMeteringReplyToChild = (m) => callerReplies.push(m);
      b.handleMeteringRateLimited({channel, invokeId: 402}, 'm402', caller);
      assert.deepStrictEqual(callerReplies.map((r) => [r.errCode, r.answered]), [['RATE_LIMITED', undefined]]);
      assert.strictEqual(b.refusedUnannounced.has(`${channel}/402`), false);
    });

    it('(f2) the callee over its message rate with the invoke announced, as at a match: a caller not granted the device hears that; a call answered since, that it ended', async () => {
      const {b, callee, channel, replies, results, announce} = setup(243, 244);
      // (not granted: never the callee's state, as (j) at an announcement)
      const grants = b.channelRegistry[channel].grants;
      b.channelRegistry[channel].grants = {};
      announce(410);
      b.handleMeteringRateLimited({channel, invokeId: 410}, 'm410', callee);
      // (its identity looked up first, as at a match: refused by the store)
      await until(() => results.some((r) => r.invokeId === 410), '410 answered');
      b.channelRegistry[channel].grants = grants;
      // (its call answered since the announcement: its token gone)
      const t = announce(411);
      tokens().drop(t);
      b.handleMeteringRateLimited({channel, invokeId: 411}, 'm411', callee);
      // (its device hosted elsewhere since: not granted, as at a match)
      announce(412);
      b.dm.deviceMap['d-part'] = {workerId: 999};
      b.handleMeteringRateLimited({channel, invokeId: 412}, 'm412', callee);
      b.dm.deviceMap['d-part'] = callee;
      // (its action no longer declared by the caller -- a binding cleared since -- and its device no longer listed: as at
      // a match, never the callee's state)
      const caller = b.channelRegistry[channel].callerWM;
      const bindings = caller.bindings;
      announce(413);
      caller.bindings = {'d-caller': {identity: null, module: 'caller', targets: new Set()}};
      try {
        b.handleMeteringRateLimited({channel, invokeId: 413}, 'm413', callee);
      } finally {
        caller.bindings = bindings;
      }
      const visibility = require('../../lib/module-visibility');
      const lists = visibility.listsDevice;
      announce(414);
      visibility.listsDevice = () => false;
      try {
        b.handleMeteringRateLimited({channel, invokeId: 414}, 'm414', callee);
      } finally {
        visibility.listsDevice = lists;
      }
      // (not granted as well: a match's checks come first, so the caller hears those, in a match's order)
      b.channelRegistry[channel].grants = {};
      announce(415);
      caller.bindings = {'d-caller': {identity: null, module: 'caller', targets: new Set()}};
      try {
        b.handleMeteringRateLimited({channel, invokeId: 415}, 'm415', callee);
      } finally {
        caller.bindings = bindings;
      }
      announce(416);
      visibility.listsDevice = () => false;
      try {
        b.handleMeteringRateLimited({channel, invokeId: 416}, 'm416', callee);
      } finally {
        visibility.listsDevice = lists;
        b.channelRegistry[channel].grants = grants;
      }
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]),
        [[410, 'PEER_NOT_GRANTED'], [411, 'CALL_TOKEN_INVALID'], [412, 'PEER_NOT_GRANTED'], [413, 'CTX_CALL_UNDECLARED'], [414, 'DEVICE_NOT_FOUND'],
          [415, 'CTX_CALL_UNDECLARED'], [416, 'DEVICE_NOT_FOUND']]);
      // (the callee told only that the caller was answered, each time; nothing left announced or recorded)
      assert.deepStrictEqual(replies.map(answeredCallee), Array(7).fill(['CALL_TOKEN_INVALID', true]));
      assert.deepStrictEqual([b.announced.size, b.refusedUnannounced.size], [0, 0]);
    });

    it('(g) at a cap, lapsed records go first; a live one is never dropped: the newcomer refused through its callee, as before', () => {
      const {b, callee, channel, replies} = setup(177, 178);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      // (another pair's record, made first: no flood here ever drops it)
      assert.strictEqual(b.recordRefused('90:91', 1, busyErr()), true);
      for (let i = 0; i < 64; i++) assert.strictEqual(b.recordRefused(channel, 1000 + i, busyErr()), true);
      assert.strictEqual(b.recordRefused(channel, 2000, busyErr()), false, 'the channel full of live records: not recorded');
      assert.strictEqual(b.refusedUnannounced.has(`${channel}/1000`), true, 'the oldest live one kept');
      // (one lapsed: it goes, and the newcomer is recorded)
      b.refusedUnannounced.get(`${channel}/1000`).until = Date.now() - 60000;
      assert.strictEqual(b.recordRefused(channel, 2001, busyErr()), true);
      assert.strictEqual(b.refusedUnannounced.has(`${channel}/1000`), false);
      // (the held queue full with the channel's records full: the callee refused the old way, not told answered)
      b.refusedUnannounced.get(`${channel}/1001`).until = Date.now() + 60000;
      for (let i = 0; i < 64; i++) b.held.set(channel, (b.held.get(channel) || []).concat([{data: {invokeId: 3000 + i}, timer: null}]));
      b.handleMeteringRequest({channel, invokeId: 4000}, 'm4000', callee);
      assert.deepStrictEqual(replies.map((r) => [r.errCode, r.answered]), [['CALL_TOKEN_INVALID', undefined]]);
      // (the total: full of other pairs' live records, a newcomer is not recorded and none is dropped)
      b.held.clear();
      for (let c = 0; b.refusedUnannounced.size < 4096; c++) for (let i = 0; i < 64 && b.refusedUnannounced.size < 4096; i++) b.recordRefused(`c${c}:x${c}`, i, busyErr());
      assert.strictEqual(b.recordRefused('95:96', 1, busyErr()), false, 'the total full of live records: not recorded');
      assert.deepStrictEqual([b.refusedUnannounced.size, b.refusedUnannounced.has('90:91/1')], [4096, true], 'another pair\'s kept');
    });

    it('(g2) one worker, at either end of its channels, holds at most a sixteenth of the total: another pair is still recorded', () => {
      const {b} = setup(201, 202);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      const recorded = (channels) => { let n = 0; for (const ch of channels) for (let i = 0; i < 64; i++) if (b.recordRefused(ch, i, busyErr())) n++; return n; };
      // (one caller worker on eight channels: 512 asked, its share kept)
      assert.strictEqual(recorded([...Array(8).keys()].map((c) => `500:${600 + c}`)), 256, 'the caller\'s share');
      // (one callee worker on eight channels, each another caller's)
      assert.strictEqual(recorded([...Array(8).keys()].map((c) => `${700 + c}:800`)), 256, 'the callee\'s share');
      assert.strictEqual(b.recordRefused('90:91', 1, busyErr()), true, 'another pair recorded');
      // (a record gone gives its share back)
      b.dropRefused('500:600/0');
      assert.strictEqual(b.recordRefused('500:609', 0, busyErr()), true);
    });

    it('(g3) at a full total, a newcomer reads only the records at its front: lapsed ones there go, never a walk of them all', () => {
      const {b} = setup(203, 204);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      // (a map that counts the records any walk of it reads)
      class Counted extends Map {
        constructor() { super(); this.read = 0; }
        counted(it) { const self = this; return (function* () { for (const x of it) { self.read++; yield x; } })(); }
        keys() { return this.counted(super.keys()); }
        values() { return this.counted(super.values()); }
        entries() { return this.counted(super.entries()); }
        [Symbol.iterator]() { return this.entries(); }
        forEach(f) { for (const [k, v] of this.entries()) f(v, k, this); }
      }
      b.refusedUnannounced = new Counted();
      // (the sweep's clock, held still: its once a second spent by the first newcomer at the full total)
      b.monotonicMs = () => 0;
      for (let c = 0; b.refusedUnannounced.size < 4096; c++) for (let i = 0; i < 64; i++) b.recordRefused(`${c}:${1000 + c}`, i, busyErr());
      assert.strictEqual(b.recordRefused('95:96', 0, busyErr()), false, 'the total full of live records: not recorded');
      b.refusedUnannounced.read = 0;
      assert.strictEqual(b.recordRefused('95:96', 1, busyErr()), false, 'the total full of live records: not recorded');
      assert.ok(b.refusedUnannounced.read <= 1, `records read: ${b.refusedUnannounced.read}`);
      // (the two at the front lapsed: they go, the newcomer is recorded, and the walk stops at the first live one)
      for (const k of ['0:1000/0', '0:1000/1']) b.refusedUnannounced.get(k).until = Date.now() - 60000;
      b.refusedUnannounced.read = 0;
      assert.strictEqual(b.recordRefused('95:96', 2, busyErr()), true);
      assert.ok(b.refusedUnannounced.read <= 3, `records read: ${b.refusedUnannounced.read}`);
      assert.deepStrictEqual(['0:1000/0', '0:1000/1', '0:1000/2'].map((k) => b.refusedUnannounced.has(k)), [false, false, true]);
    });

    it('(g4) the workers paired with one worker can fill its share: its other pair\'s refusal is then not recorded, and goes through the callee, untyped, as before', () => {
      // (caller 211 on channels to four callees, each at its channel's cap: the caller's share full)
      const {b, callee, channel, replies, results, announce, clear} = setup(211, 216);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      // (the sweep's clock held still: nothing here lapses, whenever it runs)
      b.monotonicMs = () => 0;
      try {
        for (const y of [212, 213, 214, 215]) for (let i = 0; i < 64; i++) assert.strictEqual(b.recordRefused(`211:${y}`, i, busyErr()), true);
        assert.strictEqual(b.refusedByWorker.get('caller:211'), 256);
        // (a fifth callee's metering request refused, its held queue full: not recorded, so the callee is not told the
        // caller is answered and says the refusal on its port -- test/sandbox/49-peer-hops-validated.js, "a refusal the
        // main thread could not answer the caller with: said on the port" -- which the caller reads as untyped)
        for (let i = 0; i < 64; i++) b.held.set(channel, (b.held.get(channel) || []).concat([{data: {invokeId: 3000 + i}, timer: null}]));
        b.handleMeteringRequest({channel, invokeId: 4000}, 'm4000', callee);
        assert.strictEqual(b.refusedUnannounced.has(`${channel}/4000`), false, 'not recorded');
        assert.deepStrictEqual(replies.map(answeredCallee), [['CALL_TOKEN_INVALID', undefined]], 'the callee told to say it on its port');
        // (and the main thread never answers that caller from a record: one answer, the port's)
        b.held.clear();
        announce(4000);
        assert.strictEqual(results.length, 0, 'never answered by the main thread as well');
      } finally {
        clear();
      }
    });

    it('(g5) lapsed records behind a longer-lived one: read for when a cap is full, at most once a second, and the newcomer recorded', () => {
      const {b} = setup(221, 222);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      let mono = 0;
      b.monotonicMs = () => mono;
      // (a record made under a long timeout, at the front; then caller 230's share filled under a shorter one, all lapsed:
      // the front walk stops at the long one)
      assert.strictEqual(b.recordRefused('90:91', 1, busyErr()), true);
      b.refusedUnannounced.get('90:91/1').until = Date.now() + 600000;
      const fill = (base) => { for (const y of [0, 1, 2, 3]) for (let i = 0; i < 64; i++) b.recordRefused(`230:${base + y}`, i, busyErr()); };
      const lapse = () => { for (const [k, r] of b.refusedUnannounced) if (k.startsWith('230:')) r.until = Date.now() - 60000; };
      fill(240);
      assert.strictEqual(b.refusedByWorker.get('caller:230'), 256);
      lapse();
      // (the share full: every record read once, the lapsed ones dropped, the newcomer recorded; the long one kept)
      assert.strictEqual(b.recordRefused('230:250', 0, busyErr()), true, 'recorded after the sweep');
      assert.deepStrictEqual([b.refusedByWorker.get('caller:230'), b.refusedUnannounced.has('90:91/1')], [1, true]);
      // (full again within the same second: no second sweep, the newcomer not recorded)
      fill(260);
      assert.strictEqual(b.refusedByWorker.get('caller:230'), 256, 'full again');
      lapse();
      mono = 999;
      assert.strictEqual(b.recordRefused('230:251', 0, busyErr()), false, 'no second sweep within the second');
      // (a second on: swept again, recorded)
      mono = 1000;
      assert.strictEqual(b.recordRefused('230:251', 0, busyErr()), true, 'swept a second on');
      // (the total the same way: full, the long one in front, the rest lapsed; a worker whose share is full of live records
      // spends its own sweep at that same moment, never the total's)
      mono = 2000;
      for (const y of [270, 271, 272, 273]) for (let i = 0; i < 64; i++) b.recordRefused(`231:${y}`, i, busyErr());
      assert.strictEqual(b.recordRefused('231:274', 0, busyErr()), false, 'its share full of live records');
      for (let c = 0; b.refusedUnannounced.size < 4096; c++) for (let i = 0; i < 64 && b.refusedUnannounced.size < 4096; i++) b.recordRefused(`${c}:${5000 + c}`, i, busyErr());
      assert.strictEqual(b.refusedUnannounced.size, 4096, 'the total full');
      for (const [k, r] of b.refusedUnannounced) if (k !== '90:91/1') r.until = Date.now() - 60000;
      assert.strictEqual(b.recordRefused('95:96', 1, busyErr()), true, 'the total swept: recorded');
      assert.deepStrictEqual([b.refusedUnannounced.size, b.refusedUnannounced.has('90:91/1')], [2, true]);
    });

    it('(g6) at most four walks of every record a second for the shares, whatever their number, and the total\'s own', () => {
      const {b} = setup(231, 232);
      const busyErr = () => new CountinghouseError('PEER_CALLEE_BUSY');
      let mono = 0;
      b.monotonicMs = () => mono;
      // (which full shares walked: maySweepRefused's answers, in order)
      const walked = [];
      const may = b.maySweepRefused.bind(b);
      b.maySweepRefused = (by) => { const yes = may(by); walked.push([by, yes]); return yes; };
      // (five caller workers, each with its share full of live records)
      const callers = [281, 282, 283, 284, 285];
      for (const c of callers) for (const y of [0, 1, 2, 3]) for (let i = 0; i < 64; i++) b.recordRefused(`${c}:${900 + 4 * (c - 281) + y}`, i, busyErr());
      for (const c of callers) assert.strictEqual(b.refusedByWorker.get(`caller:${c}`), 256);
      walked.length = 0;
      // (a newcomer for each, in the same moment: four walk, the fifth does not)
      for (const c of callers) assert.strictEqual(b.recordRefused(`${c}:999`, 0, busyErr()), false);
      assert.deepStrictEqual(walked, callers.map((c, i) => [`caller:${c}`, i < 4]));
      // (refused within the window, at 500 and at 999: a refusal is not a walk, so it never holds that share's own turn)
      for (const at of [500, 999]) {
        walked.length = 0;
        mono = at;
        assert.strictEqual(b.recordRefused('285:999', 0, busyErr()), false);
        assert.deepStrictEqual(walked, [['caller:285', false]], `at ${at}`);
      }
      // (the total full in the same window: its own walk, never held up by the shares')
      mono = 999;
      for (let c = 0; b.refusedUnannounced.size < 4096; c++) for (let i = 0; i < 64 && b.refusedUnannounced.size < 4096; i++) b.recordRefused(`${c}:${5000 + c}`, i, busyErr());
      walked.length = 0;
      assert.strictEqual(b.recordRefused('95:96', 0, busyErr()), false, 'all live: not recorded');
      assert.deepStrictEqual(walked, [['total', true]]);
      // (the window over: the fifth walks)
      walked.length = 0;
      mono = 1000;
      for (const k of [...b.refusedUnannounced.keys()]) if (!/^28[1-5]:/.test(k)) b.dropRefused(k);
      assert.strictEqual(b.recordRefused('285:999', 0, busyErr()), false);
      assert.deepStrictEqual(walked, [['caller:285', true]]);
    });

    it('(h) a record made before its invoke began is never that invoke\'s answer: an id the callee used first, or an earlier grant\'s', () => {
      const {b, channel, results, announce} = setup(185, 186);
      b.recordRefused(channel, 7, new CountinghouseError('PEER_CALLEE_BUSY'));
      // (the invoke sent after the record was made: the record is another invoke's, the announcement held for its match)
      b.refusedUnannounced.get(`${channel}/7`).madeAt = Date.now() - 2000;
      announce(7, undefined, undefined, Date.now() - 1000);
      assert.strictEqual(results.length, 0);
      assert.strictEqual(b.announced.has(`${channel}/7`), true, 'held for its own match');
      // (a record that does not apply is dropped, unanswered: it can never be this key's answer later, and it no longer
      // counts against any cap)
      assert.deepStrictEqual([b.refusedUnannounced.has(`${channel}/7`), (b.refusedByChannel.get(channel) || []).length], [false, 0], 'dropped');
      // (with no sending time, its start from its timeout less what it had left)
      b.recordRefused(channel, 8, new CountinghouseError('PEER_CALLEE_BUSY'));
      b.refusedUnannounced.get(`${channel}/8`).madeAt = Date.now() - 60000;
      b.handleAnnouncement({channel, invokeId: 8, token: token(185), deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf(''),
        timeLeftMs: 30000}, b.channelRegistry[channel].callerWM);
      assert.strictEqual(results.length, 0, 'made before it began');
    });

    it('(h2) a sentAt that is no time (a string, NaN, ahead of main\'s clock, older than the call allows): its formula instead, never a throw, no other pair touched', () => {
      const {b, channel, results} = setup(193, 194);
      b.recordRefused('97:98', 1, new CountinghouseError('PEER_CALLEE_BUSY'));
      const caller = b.channelRegistry[channel].callerWM;
      const garbage = ['now', NaN, Date.now() + 60000, Date.now() - 10 * 60 * 1000, Infinity, null, {}];
      garbage.forEach((sentAt, i) => {
        b.recordRefused(channel, 50 + i, new CountinghouseError('PEER_CALLEE_BUSY'));
        // (the formula: its timeout less what it had left -- begun a second ago, before the record: answered)
        assert.doesNotThrow(() => b.handleAnnouncement({channel, invokeId: 50 + i, token: token(193), deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e',
          inputBytes: bytesOf(''), timeLeftMs: require('../../lib/cli-options').requestTimeout - 1000, sentAt}, caller), String(sentAt));
      });
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), garbage.map((g, i) => [50 + i, 'PEER_CALLEE_BUSY']));
      assert.strictEqual(b.refusedUnannounced.has('97:98/1'), true, 'another pair\'s record untouched');
      // (a sentAt older than the call allows is not taken: a record made after it but before the formula's start -- which
      // an accepted sentAt would answer -- is not this invoke's)
      b.recordRefused(channel, 70, new CountinghouseError('PEER_CALLEE_BUSY'));
      b.refusedUnannounced.get(`${channel}/70`).madeAt = Date.now() - 5 * 60 * 1000;
      b.handleAnnouncement({channel, invokeId: 70, token: token(193), deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e',
        inputBytes: bytesOf(''), timeLeftMs: require('../../lib/cli-options').requestTimeout - 1000, sentAt: Date.now() - 10 * 60 * 1000}, caller);
      assert.strictEqual(results.some((r) => r.invokeId === 70), false, 'made before the formula\'s start: not answered');
      assert.deepStrictEqual([b.refusedUnannounced.has(`${channel}/70`), b.announced.has(`${channel}/70`)], [false, true], 'the record read and dropped, the announcement held for its match');
    });

    it('(h3) an announcement with no time of its own (no sentAt, no time left): a live record of its invoke applies', () => {
      const {b, channel, results} = setup(195, 196);
      b.recordRefused(channel, 11, new CountinghouseError('PEER_CALLEE_BUSY'));
      // (made a moment ago: before the announcement is read, as any record is)
      b.refusedUnannounced.get(`${channel}/11`).madeAt = Date.now() - 1000;
      b.handleAnnouncement({channel, invokeId: 11, token: token(195), deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', inputBytes: bytesOf('')},
        b.channelRegistry[channel].callerWM);
      assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[11, 'PEER_CALLEE_BUSY']]);
    });

    it('(h4) a caller\'s sending time drops only records of its own channel\'s invokes: never another pair\'s', () => {
      const {b, caller, callee, channel, results, announce} = setup(225, 226);
      // (another caller's pair on the same callee, with a record of the same invoke id)
      const other = callerOf(227, {sendPeerResultToChild: (m) => results.push(m)});
      const otherChannel = '227:226';
      b.channelRegistry[otherChannel] = {callerWM: other, calleeWM: callee, grants: b.channelRegistry[channel].grants};
      for (const ch of [channel, otherChannel]) b.recordRefused(ch, 5, new CountinghouseError('PEER_CALLEE_BUSY'));
      for (const ch of [channel, otherChannel]) b.refusedUnannounced.get(`${ch}/5`).madeAt = Date.now() - 2000;
      // (caller 225 says its invoke began after the record: its own record dropped, unanswered)
      announce(5, undefined, undefined, Date.now() - 1000);
      assert.deepStrictEqual([b.refusedUnannounced.has(`${channel}/5`), results.length], [false, 0]);
      // (caller 225 announcing on the other pair's channel, with the same claim: refused before any record is read)
      b.handleAnnouncement({channel: otherChannel, invokeId: 5, token: token(225), deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e',
        inputBytes: bytesOf(''), timeLeftMs: 30000, sentAt: Date.now() - 1000}, caller);
      assert.strictEqual(b.refusedUnannounced.has(`${otherChannel}/5`), true, 'another pair\'s record kept');
      assert.strictEqual(results.length, 0);
    });

    it('(h5) a live record\'s invoke refused again and again (a callee past its rate; a forged id repeated through the held queue): one record, one line, kept at most an announcement\'s wait past its last repeat', () => {
      const {b, callee, channel, replies, results, announce} = setup(245, 246);
      const lines = [];
      const infoNow = LOG.I;
      LOG.I = (m) => lines.push(String(m));
      try {
        b.handleMeteringRateLimited({channel, invokeId: 600}, 'm600', callee);
        const first = b.refusedUnannounced.get(`${channel}/600`);
        const firstUntil = first.until;
        for (let i = 0; i < 200; i++) b.handleMeteringRateLimited({channel, invokeId: 600}, `m600-${i}`, callee);
        // (through the held queue full, as an honest callee's requests for a caller's repeated id)
        for (let i = 0; i < PEER_HELD_MAX; i++) b.held.set(channel, (b.held.get(channel) || []).concat([{data: {invokeId: 3000 + i}, timer: null}]));
        for (let i = 0; i < 200; i++) b.handleMeteringRequest({channel, invokeId: 601}, `m601-${i}`, callee);
        b.held.clear();
        const shown = JSON.stringify({lines: lines.length, size: b.refusedUnannounced.size});
        assert.deepStrictEqual([b.refusedUnannounced.size, (b.refusedByChannel.get(channel) || []).length, b.refusedByWorker.get('caller:245'), b.refusedByWorker.get('callee:246')],
          [2, 2, 2, 2], `one record each: ${shown}`);
        assert.ok(b.refusedUnannounced.get(`${channel}/600`) === first && first.until === firstUntil, 'the first record, in place, its lapse not moved by a repeat well before it');
        // (a repeat near the end of its record's life: kept an announcement's wait from now, since the callee is told the
        // caller is answered -- and no more)
        const realNow = Date.now;
        const now = realNow();
        Date.now = () => now;
        try {
          first.until = now + 5;
          b.handleMeteringRateLimited({channel, invokeId: 600}, 'm600-late', callee);
          assert.strictEqual(first.until, now + WAIT_MS, 'kept until its announcement is due');
        } finally {
          Date.now = realNow;
        }
        assert.deepStrictEqual([600, 601].map((id) => lines.filter((l) => l.includes(`invoke ${id}:`)).length), [1, 1], `one line each: ${shown}`);
        assert.ok(replies.every((r) => r.answered === true) && replies.length === 402, 'each told the caller is answered');
        // (answered once, at its announcement)
        announce(600);
        assert.deepStrictEqual(results.map((r) => [r.invokeId, r.errCode]), [[600, 'PEER_CALLEE_BUSY']]);
        // (lapsed: a new refusal is a new record)
        const lapsed = b.refusedUnannounced.get(`${channel}/601`);
        lapsed.until = Date.now() - 1;
        b.handleMeteringRateLimited({channel, invokeId: 601}, 'm601-new', callee);
        const anew = b.refusedUnannounced.get(`${channel}/601`);
        assert.ok(anew !== lapsed && anew.until > Date.now(), 'a lapsed record\'s key recorded anew: a new record, never the lapsed one extended');
      } finally {
        LOG.I = infoNow;
      }
    });

    it('(h6) the broker\'s sweep clears lapsed refusal records, with no traffic to find them', () => {
      const {b, channel} = setup(247, 248);
      b.recordRefused(channel, 1, new CountinghouseError('PEER_CALLEE_BUSY'));
      b.recordRefused(channel, 2, new CountinghouseError('PEER_CALLEE_BUSY'));
      b.refusedUnannounced.get(`${channel}/1`).until = Date.now() - 1;
      b.sweep();
      assert.deepStrictEqual([[...b.refusedUnannounced.keys()], (b.refusedByChannel.get(channel) || []).length, b.refusedByWorker.get('caller:247')],
        [[`${channel}/2`], 1, 1]);
    });

    it('(i) an answer from a record notes the call as gone through first: an earlier refusal of the call is never cited for it', () => {
      const {b, channel, results, announce} = setup(187, 188);
      const t = token(187);
      tokens().noteRefused(t, 'CTX_CALL_UNDECLARED', 'module', 187, {message: 'an earlier call'});
      b.recordRefused(channel, 9, new CountinghouseError('PEER_CHANNEL_TIMEOUT'));
      announce(9, t);
      assert.deepStrictEqual(results.map((r) => r.errCode), ['PEER_CHANNEL_TIMEOUT']);
      assert.strictEqual(tokens().refusedOf(t), null, 'the earlier refusal cleared; a timeout only handed');
    });

    it('(j) a caller the channel does not grant the device hears it is not granted, never the callee\'s state', async () => {
      const {b, channel, results, announce} = setup(189, 190);
      b.channelRegistry[channel].grants = {};
      b.recordRefused(channel, 10, new CountinghouseError('PEER_CALLEE_BUSY'));
      announce(10);
      // (its identity looked up first, as at a match: refused by the store)
      await until(() => results.length > 0, 'answered');
      assert.deepStrictEqual(results.map((r) => r.errCode), ['PEER_NOT_GRANTED']);
    });

    it('(k) a worker\'s refused metering request reaches the broker\'s handler (attachToWorker)', () => {
      const {b} = setup(191, 192);
      const events = require('events');
      const wm = new events.EventEmitter();
      const seen = [];
      b.handleMeteringRateLimited = (data, id, from) => seen.push([data, id, from === wm]);
      b.attachToWorker(wm);
      wm.emit('peer-metering-rate-limited', {data: {channel: '1:2', invokeId: 3}, id: 'm3'}, wm);
      assert.deepStrictEqual(seen, [[{channel: '1:2', invokeId: 3}, 'm3', true]]);
    });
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

// What the main thread refuses a composer's call with on the direct peer path is that call's own refusal, as on the routed
// path (call-tokens noteRefused): the end caller of a composer that then fails untyped is told what the runtime refused one of
// its calls with, and a part's refusal passes up to its caller's call when the part fails -- only while that call has not moved
// on since (its seq). And every code the main thread hands a call is kept: none crowds out a later one.
describe('composition 27: the peer path\'s refusals, as the routed path\'s', () => {
  const DeviceManagerLib = () => require('../../lib/device-manager');
  const PeerChannelBroker = require('../../lib/peer-channel-broker');
  const {toArrayBuffer} = require('../../lib/serialized-result');
  const issued = [];
  afterEach(() => { for (const t of issued.splice(0)) tokens().drop(t); });
  // (a call's deadline is its announcement plus the request timeout: set here, never left to a file run before this one)
  let timeoutWas;
  before(() => { const options = require('../../lib/cli-options'); timeoutWas = options.requestTimeout; options.requestTimeout = 30000; });
  after(() => { require('../../lib/cli-options').requestTimeout = timeoutWas; });
  const token = (workerId, extra = {}) => { const t = tokens().issue(Object.assign({billingKey: 'k', identityKey: 'id-k', workerId: workerId, deviceID: 'd-caller'}, extra)); issued.push(t); return t; };
  const callerOf = (workerId, declared = new Set(['d-part|svc|act'])) => ({workerId: workerId, bindings: {'d-caller': {identity: null, module: 'caller', targets: declared}},
    sendPeerAnnounceRefusedToChild: () => {}});
  const announce = (b, caller, channel, invokeId, t, action = 'act') => b.handleAnnouncement({channel: channel, invokeId: invokeId, token: t, deviceID: 'd-part',
    serviceID: 'svc', actionName: action, epoch: 'e', inputBytes: toArrayBuffer(serialize({input: {}}))}, caller);
  const broker = (caller, callee, channel) => {
    const b = new PeerChannelBroker({deviceMap: {'d-part': callee}});
    b.channelRegistry[channel] = {callerWM: caller, calleeWM: callee, grants: {}};
    // (the tokens' identity granted the device, as a later request's open records it on a channel already open: the
    // broker's own grant(), its messages to the workers taken by stand-ins)
    b.grant('d-part', 'id-k', {workerId: caller.workerId, sendPeerChannelGrantToChild: () => {}, sendPeerChannelDenyToChild: () => {}},
      {workerId: callee.workerId, sendPeerChannelAllowToChild: (m, cb) => cb(null)}, []);
    return b;
  };

  it('an announcement refused is the call\'s own refusal; one of its calls going through after clears it', () => {
    const caller = callerOf(71);
    const callee = {workerId: 72, moduleName: 'part'};
    const b = broker(caller, callee, '71:72');
    const t = token(71);
    announce(b, caller, '71:72', 1, t, 'other');
    assert.deepStrictEqual(tokens().refusedOf(t), {code: 'CTX_CALL_UNDECLARED', to: 'module'});
    announce(b, caller, '71:72', 2, t);
    assert.strictEqual(tokens().refusedOf(t), null, 'cleared by the call that went through');
  });

  it('a match refused as not ready is the callee\'s state: said as another module\'s', () => {
    const {meterId} = require('../../lib/key-fingerprint');
    const results = [];
    const caller = Object.assign(callerOf(73), {sendPeerResultToChild: (m) => results.push(m)});
    const replies = [];
    // (the callee's verdict not delivered: no binding for its device yet)
    const callee = {workerId: 74, moduleName: 'part', moduleSpec: {}, bindings: {}, sendPeerMeteringReplyToChild: (m) => replies.push(m)};
    const b = broker(caller, callee, '73:74');
    // (a channel that grants the caller this device: so the answer is not ready, never not granted)
    b.channelRegistry['73:74'].grants = {g: {deviceID: 'd-part', meters: new Set([meterId('id-k')])}};
    const t = token(73);
    announce(b, caller, '73:74', 1, t);
    b.handleMeteringRequest({channel: '73:74', invokeId: 1}, 'm1', callee);
    assert.deepStrictEqual(replies.map((r) => [r.errCode, r.answered]), [['CALL_TOKEN_INVALID', true]], JSON.stringify(replies));
    assert.deepStrictEqual(results.map((r) => r.errCode), ['CTX_CALL_NOT_READY']);
    assert.deepStrictEqual(tokens().refusedOf(t), {code: 'CTX_CALL_NOT_READY', to: 'module', state: true});
  });

  it('a part\'s refusal passes up to its caller\'s call when the part fails, unless that call has moved on since', () => {
    for (const movedOn of [false, true]) {
      // the composer's call; the part's token for its matched invoke, chained to it, as issueMatched issues it
      const outer = token(81);
      const part = token(82, {parent: outer, deviceID: 'd-part'});
      if (movedOn) tokens().noteThrough(outer, 81);
      // the part's own peer call refused at its announcement (the part is the caller of another channel)
      const partCaller = Object.assign(callerOf(82), {bindings: {'d-part': {identity: null, module: 'part', targets: new Set()}}});
      const b = broker(partCaller, {workerId: 83, moduleName: 'deep'}, '82:83');
      b.handleAnnouncement({channel: '82:83', invokeId: 1, token: part, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e',
        inputBytes: toArrayBuffer(serialize({input: {}}))}, partCaller);
      assert.deepStrictEqual(tokens().refusedOf(part), {code: 'CTX_CALL_UNDECLARED', to: 'module'}, 'the part\'s own');
      // the part then fails: its invoke reported not served, its token dropped as failed (forgetUnbilled)
      tokens().drop(part, {failed: true});
      assert.deepStrictEqual(tokens().refusedOf(outer), movedOn ? null : {code: 'CTX_CALL_UNDECLARED', to: 'module', further: true}, `moved on: ${movedOn}`);
    }
  });

  // (the async match refusals: the input's check answering after the caller's deadline; a caller worker that can't be sent
  // its answer)
  describe('a match refused late, or to a caller that can\'t be answered', () => {
    const moduleSpec = require('../../lib/module-spec');
    let saved = null;
    beforeEach(() => { saved = {checkInput: moduleSpec.checkInput, validateSerialized: moduleSpec.validateSerialized}; });
    afterEach(() => { Object.assign(moduleSpec, saved); });
    const until = async (done) => { const end = Date.now() + 5000; while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };
    const setup = (callerExtra) => {
      const replies = [];
      const caller = Object.assign(callerOf(75), callerExtra);
      const callee = {workerId: 76, moduleName: 'part', moduleSpec: {}, bindings: {'d-part': {identity: null, module: 'part', targets: new Set()}},
        sendPeerMeteringReplyToChild: (m) => replies.push(m)};
      return {replies, caller, callee, b: broker(caller, callee, '75:76')};
    };

    it('a refusal that comes after the caller\'s deadline is only handed to it, never its own refusal', async () => {
      let release = null;
      moduleSpec.checkInput = (own, deviceID, serviceID, actionName) => ({key: 'k', serviceID: serviceID, actionName: actionName});
      moduleSpec.validateSerialized = () => new Promise((r) => { release = () => r({refused: [new CountinghouseError('INPUT_DATA_VALIDATION_FAIL', 'late')], buffer: null}); });
      const results = [];
      const {replies, caller, callee, b} = setup({sendPeerResultToChild: (m) => results.push(m)});
      const t = token(75);
      b.handleAnnouncement({channel: '75:76', invokeId: 1, token: t, deviceID: 'd-part', serviceID: 'svc', actionName: 'act', epoch: 'e', timeLeftMs: 40,
        inputBytes: toArrayBuffer(serialize({input: {}}))}, caller);
      b.handleMeteringRequest({channel: '75:76', invokeId: 1}, 'm1', callee);
      await until(() => release != null);
      // (past the deadline the announcement set: by the clock, as main decides it)
      const end = Date.now() + 60;
      while (Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      release();
      await until(() => replies.length === 1);
      assert.deepStrictEqual(results.map((r) => r.errCode), ['INPUT_DATA_VALIDATION_FAIL']);
      assert.strictEqual(tokens().refusedOf(t), null, 'not its own refusal');
      assert.ok(tokens().handedTo(t, 'INPUT_DATA_VALIDATION_FAIL') != null, 'handed');
    });

    // (a call that moved on since its announcement -- a later call of its went through -- is handed a late refusal only;
    // and a crash's class the main thread decided, a spec it does not hold, is never the call's own refusal)
    it('a call that moved on, or a crash\'s class: only handed', () => {
      const results = [];
      const {replies, caller, callee, b} = setup({sendPeerResultToChild: (m) => results.push(m)});
      const moved = token(75);
      announce(b, caller, '75:76', 1, moved);
      tokens().noteThrough(moved, 75);
      b.dm.deviceMap['d-part'] = {workerId: 99};
      b.handleMeteringRequest({channel: '75:76', invokeId: 1}, 'm1', callee);
      assert.deepStrictEqual([tokens().refusedOf(moved), tokens().handedTo(moved, 'PEER_NOT_GRANTED') != null], [null, true]);
      b.dm.deviceMap['d-part'] = callee;
      moduleSpec.checkInput = () => null;
      const crash = token(75);
      announce(b, caller, '75:76', 2, crash);
      const before = tokens().seqOf(crash);
      b.handleMeteringRequest({channel: '75:76', invokeId: 2}, 'm2', callee);
      assert.deepStrictEqual(results.map((r) => r.errCode), ['PEER_NOT_GRANTED', 'DEVICE_INVOKE_EXCEPTION']);
      // (handed, and no note of the call's: its seq unmoved -- a noted crash's class would clear a kept refusal)
      assert.deepStrictEqual([tokens().seqOf(crash), tokens().handedTo(crash, 'DEVICE_INVOKE_EXCEPTION') != null], [before, true]);
      assert.strictEqual(replies.length, 2);
    });

    it('a caller worker that can\'t be sent its answer: the callee is not told answered, so it says the refusal on the port', () => {
      for (const extra of [{}, {sendPeerResultToChild: () => { throw new Error('DataCloneError'); }}]) {
        const {replies, caller, callee, b} = setup(extra);
        const t = token(75);
        announce(b, caller, '75:76', 1, t);
        // (the callee's device not its: refused at the match, synchronously)
        b.dm.deviceMap['d-part'] = {workerId: 99};
        b.handleMeteringRequest({channel: '75:76', invokeId: 1}, 'm1', callee);
        assert.strictEqual(replies.length, 1, JSON.stringify(replies));
        // (the refusal that ran: the callee's device not its, and the callee says it on the port, in its code)
        assert.deepStrictEqual([replies[0].errCode, replies[0].answered], ['PEER_NOT_GRANTED', undefined], JSON.stringify(replies[0]));
      }
    });
  });

  // the bill's own refusals: one the main thread raised after the hop ran (its output cap) is the call's own; one a callee
  // reports with no bytes is only handed, never a clear of what the call had kept; a charge refused is handed
  describe('the bill\'s refusals', () => {
    const moduleSpec = require('../../lib/module-spec');
    const CHUtil = require('../../lib/countinghouse-util');
    let saved = null;
    beforeEach(() => { saved = {validateSerialized: moduleSpec.validateSerialized, ci: CHUtil.ci}; });
    afterEach(() => { moduleSpec.validateSerialized = saved.validateSerialized; CHUtil.ci = saved.ci; });
    const until = async (done) => { const end = Date.now() + 5000; while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };
    // a match awaiting its bill, for the call `callerToken`; -> {b, callee, partToken, results}
    const matched = (callerToken, {max = null} = {}) => {
      const results = [];
      const callerWM = {workerId: 77, sendPeerResultToChild: (m) => results.push(m)};
      const callee = {workerId: 78, hostModuleName: 'part', bindings: {}, sendPeerMeteringReplyToChild: () => {}};
      const b = new PeerChannelBroker({deviceMap: {'d-part': callee}});
      const partToken = tokens().issue({billingKey: 'k', identityKey: null, workerId: 78, deviceID: 'd-part', ttlMs: 60000, parent: callerToken});
      b.unbilled.set(partToken, {wm: callee, workerId: 78, channel: 'ch', invokeId: 1, epoch: 'e', callerWM, callerToken, deviceID: 'd-part', settingsState: null,
        calleeName: 'part', actionName: 'act', tool: 'part.act', billingKey: 'k', limits: max != null ? {maxOutputBytes: max, requestTimeout: 60000} : null, checked: {}, caller: null,
        at: Date.now(), deadline: Date.now() + 60000});
      b.unbilledPerChannel.set('ch', 1);
      return {b, callee, partToken, results};
    };

    it('over the output cap: the main thread\'s refusal, the call\'s own', () => {
      const t = token(77);
      const {b, callee, partToken, results} = matched(t, {max: 8});
      b.handleBillRequest({token: partToken, channel: 'ch', invokeId: 1, outputBytes: toArrayBuffer(serialize({output: 'x'.repeat(64)}))}, 'm1', callee);
      assert.deepStrictEqual(results.map((r) => r.errCode), ['OUTPUT_TOO_LARGE']);
      assert.deepStrictEqual(tokens().refusedOf(t), {code: 'OUTPUT_TOO_LARGE', to: 'module'});
    });

    it('a report with no bytes: handed, never a clear of the call\'s kept refusal', () => {
      const t = token(77);
      tokens().noteRefused(t, 'DEVICE_NOT_FOUND', 'module', 77);
      for (const report of [{served: false}, {}]) {
        const {b, callee, partToken, results} = matched(t);
        b.handleBillRequest(Object.assign({token: partToken, channel: 'ch', invokeId: 1}, report), 'm1', callee);
        assert.deepStrictEqual(results.map((r) => r.errCode), ['DEVICE_INVOKE_EXCEPTION'], JSON.stringify(report));
        assert.deepStrictEqual(tokens().refusedOf(t), {code: 'DEVICE_NOT_FOUND', to: 'module'}, JSON.stringify(report));
      }
    });

    it('a charge refused after the result was checked: handed to the call, in the catalogue\'s words', async () => {
      moduleSpec.validateSerialized = (checked, which, buffer) => Promise.resolve({refused: null, buffer: buffer});
      CHUtil.ci = {recordCall: (key, tool, cost, cb) => setImmediate(cb, new CountinghouseError('RATE_LIMITED'))};
      const t = token(77);
      const {b, callee, partToken, results} = matched(t);
      b.handleBillRequest({token: partToken, channel: 'ch', invokeId: 1, outputBytes: toArrayBuffer(serialize({output: 1}))}, 'm1', callee);
      await until(() => results.length === 1);
      assert.deepStrictEqual(results.map((r) => r.errCode), ['RATE_LIMITED']);
      const handed = tokens().handedTo(t, 'RATE_LIMITED');
      assert.ok(handed != null && handed.message === new CountinghouseError('RATE_LIMITED').message, JSON.stringify(handed));
    });
  });

  it('a row whose words need its fields keeps them past the sixteen; one never recorded is said without its template', () => {
    const {CODES} = require('../../lib/error-catalogue');
    const t = token(92);
    for (const c of Object.keys(CODES).filter((x) => !/\{\w+\}/.test(CODES[x].en)).slice(0, 16)) tokens().noteHanded(t, c, 92, `words for ${c}`);
    tokens().noteHanded(t, 'DEVICE_NOT_RESPONDING', 92, 'The request ran past this runtime\'s time limit (30 s) and was stopped; ask again, or raise the limit (requestTimeout)');
    assert.ok(/\{\w+\}/.test(CODES.DEVICE_NOT_RESPONDING.en), 'premise: a {placeholder} row');
    assert.strictEqual(tokens().handedTo(t, 'DEVICE_NOT_RESPONDING').message, 'The request ran past this runtime\'s time limit (30 s) and was stopped; ask again, or raise the limit (requestTimeout)');
    // (a composer passing on one recorded without words: never the raw template)
    const passed = DeviceManagerLib().calleeAnswer(CountinghouseError.fromReplyFields({errCode: 'DEVICE_NOT_RESPONDING', errMsg: 'x'}), () => ({message: null}),
      {hostModuleName: 'caller', bindings: {}}, 'd-caller', {action: 'act', max: 1024, dm: {moduleManager: null}});
    assert.strictEqual(passed.code, 'DEVICE_NOT_RESPONDING');
    assert.ok(!/\{\w+\}/.test(passed.message), passed.message);
  });

  it('every code the main thread hands a call is kept: sixteen others never crowd out a later genuine one', () => {
    const {CODES} = require('../../lib/error-catalogue');
    const t = token(91);
    const others = Object.keys(CODES).filter((c) => c !== 'ASK_PENDING').slice(0, 20);
    for (const c of others) tokens().noteHanded(t, c, 91, `words for ${c}`);
    tokens().noteHanded(t, 'ASK_PENDING', 91, 'the runtime\'s words');
    const got = tokens().handedTo(t, 'ASK_PENDING');
    assert.ok(got != null, 'kept');
    // (its words past the first sixteen: the catalogue's own, as an unrecorded code's)
    assert.strictEqual(got.message, null);
    assert.deepStrictEqual(others.slice(0, 16).map((c) => tokens().handedTo(t, c).message), others.slice(0, 16).map((c) => `words for ${c}`));
  });
});
