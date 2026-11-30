// A direct peer hop's answer is held to a routed hop's rule (composition 26): what the callee's worker says is never the
// runtime's word by itself. The callee's error crosses as bytes the main thread decodes before relaying them to the caller's
// worker (lib/peer-channel-broker.js handleBillRequest, served: false): a claimed catalogue code reaches the caller as the
// runtime's only when the main thread stands behind it, and as MODULE_CODE_RESERVED (naming the code) otherwise. What the caller
// is handed is recorded on its own token, so it may pass it on along a chain of peer hops. Server-free: the broker with stub
// workers, as validation 28's.
const assert = require('assert');
const {CountinghouseError} = require('../../lib/countinghouse-error');
const {serialize, decode} = require('../../lib/serialized-result');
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
  // the error the caller's worker reads from what it was sent, decoded as lib/peer-worker.js onPeerResult does: error bytes
  // with every field; the main thread's own answer from its code, words and runtime mark alone
  const seen = (r) => (r.errorBuffer instanceof ArrayBuffer ? CountinghouseError.fromReplyFields(decode(r.errorBuffer).fields)
    : CountinghouseError.fromReplyFields({errMsg: r.errMsg, errCode: r.errCode != null ? r.errCode : 'DEVICE_INVOKE_EXCEPTION', errRuntimeReason: r.errRuntimeReason === true}));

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
    assert.deepStrictEqual([e.code, e.message.includes('words the callee chose')], ['DEVICE_INVOKE_EXCEPTION', false]);
    assert.strictEqual(seen(billWith({errCode: 'VALIDATION_CALLER_THROTTLED', errMsg: 'x'})).code, 'MODULE_CODE_RESERVED');
  });

  // (the re-check on #593, N3, moved on purpose: a claim naming no catalogue code is the module's failure on the peer path
  // too, never its text crossing as if the runtime's)
  it('a code outside the catalogue (no module origin) is the module\'s failure, DEVICE_INVOKE_EXCEPTION', () => {
    const e = seen(billWith({errCode: 'NOT_A_CATALOGUE_CODE', errMsg: 'mine'}));
    assert.strictEqual(e.code, 'DEVICE_INVOKE_EXCEPTION');
    assert.ok(!e.message.includes('mine'), e.message);
  });

  it('a module\'s own error (origin module) crosses as the module\'s, its code kept', () => {
    const e = seen(billWith({errCode: 'MY_OWN_FAULT', errMsg: 'mine', errOrigin: 'module'}));
    assert.deepStrictEqual([e.code, e.origin], ['MY_OWN_FAULT', 'module']);
  });
});
