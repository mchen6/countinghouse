// Lean worker step 4: a call over a direct peer channel is checked by the
// main thread, as a routed hop is.
// - The caller announces the invoke's target and its input, as bytes, to the
//   main thread, which holds them (the review of #202): the port carries the
//   invoke's id alone, so the callee can restate neither. The main thread
//   caps the bytes (--maxOutputBytes, INPUT_TOO_LARGE) and checks them
//   against the callee's input schema in a validator before any handler
//   runs, and hands the callee the target and the checked bytes.
// - The callee sends its result, or its error, as bytes with its bill
//   request. The main thread caps it (OUTPUT_TOO_LARGE) and checks it
//   against the callee's output schema.
// - Only then does the main thread deliver it to the caller (peer-result).
//   The caller never takes a result from the port, so a callee cannot answer
//   around the check.
//
// Port 9749 is sandbox 41's, 42's and 48's, bound only after theirs have
// stopped (one mocha process runs the folder's files one after another).
const assert = require('assert');
const crypto = require('crypto');
const path   = require('path');
const {MessageChannel} = require('worker_threads');
const {ROOT, startServer, stopServer, post} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {deviceIDForName} = require('../../lib/call-address');
const PeerChannel = require('../../lib/peer-channel');
const {CountinghouseError} = require('../../lib/countinghouse-error');

describe('sandbox 49: a peer channel\'s caller, server-free', () => {
  let ports = null;
  afterEach(() => { if (ports != null) { ports.port1.close(); ports.port2.close(); } ports = null; });
  const caller = (opts) => {
    ports = new MessageChannel();
    return {channel: new PeerChannel(ports.port1, Object.assign({workerId: 2}, opts)), other: ports.port2};
  };
  const nextMessage = (port) => new Promise((resolve) => port.once('message', resolve));

  it('announces the target and the input as bytes to the main thread; the port carries the invoke\'s id alone', async () => {
    const announced = [];
    const {channel, other} = caller({announce: (id, token, target, bytes) => announced.push({id, token, target, bytes})});
    const sent = nextMessage(other);
    channel.invoke('d', 's', 'a', {v: 1}, 5000, () => {}, 'tok');
    const m = await sent;
    assert.deepStrictEqual(m, {id: 0, command: 'peer-invoke'});
    assert.strictEqual(announced.length, 1);
    assert.deepStrictEqual([announced[0].id, announced[0].token, announced[0].target], [0, 'tok', {deviceID: 'd', serviceID: 's', actionName: 'a', epoch: channel.epoch}]);
    assert.deepStrictEqual(require('../../lib/serialized-result').decode(announced[0].bytes), {input: {v: 1}});
  });

  it('a queued invoke is announced when it is sent, not while it waits, with the time its timer has left', async () => {
    const announced = [];
    const {channel} = caller({maxConcurrentInvokes: 1, announce: (id, token, target, bytes, left) => announced.push({id, left})});
    channel.invoke('d', 's', 'a', {}, 5000, () => {});
    channel.invoke('d', 's', 'a', {}, 300, () => {});
    assert.deepStrictEqual(announced.map((a) => a.id), [0], 'the queued one was announced');
    await new Promise((r) => setTimeout(r, 100));
    channel.deliver(0, null, {output: 1});
    assert.deepStrictEqual(announced.map((a) => a.id), [0, 1]);
    assert.ok(announced[1].left <= 210 && announced[1].left > 0, `left ${announced[1].left}`);
  });

  it('each grant of a channel has its own epoch, and a result or refusal for another epoch is not taken', async () => {
    const {channel} = caller({});
    const second = new MessageChannel();
    const again = new PeerChannel(second.port1, {workerId: 2});
    assert.notStrictEqual(channel.epoch, again.epoch);
    second.port1.close();
    second.port2.close();
    const methods = require('../../lib/peer-worker').methods;
    const self = {peerChannels: {2: channel}};
    const answers = [];
    channel.invoke('d', 's', 'a', {}, 5000, (err, data) => answers.push(err != null ? err.code : data));
    const {serialize, toArrayBuffer} = require('../../lib/serialized-result');
    methods.onPeerResult.call(self, {channel: '1:2', invokeId: 0, epoch: 'earlier', dataBuffer: toArrayBuffer(serialize({output: 'stale'}))});
    methods.onPeerAnnounceRefused.call(self, {channel: '1:2', invokeId: 0, epoch: 'earlier', errMsg: 'x', errCode: 'RATE_LIMITED'});
    assert.deepStrictEqual(answers, []);
    methods.onPeerResult.call(self, {channel: '1:2', invokeId: 0, epoch: channel.epoch, dataBuffer: toArrayBuffer(serialize({output: 'this'}))});
    assert.deepStrictEqual(answers, [{output: 'this'}]);
  });

  it('a callee\'s error made unreadable becomes DEVICE_INVOKE_EXCEPTION; it does not throw in the caller', () => {
    const {channel} = caller({});
    const methods = require('../../lib/peer-worker').methods;
    const answers = [];
    channel.invoke('d', 's', 'a', {}, 5000, (err) => answers.push(err.code));
    const {serialize, toArrayBuffer} = require('../../lib/serialized-result');
    const hostile = toArrayBuffer(serialize({fields: {errMsg: {toString: null}, errCode: 7, errData: 1n}}));
    assert.doesNotThrow(() => methods.onPeerResult.call({peerChannels: {2: channel}}, {channel: '1:2', invokeId: 0, epoch: channel.epoch, errorBuffer: hostile}));
    assert.strictEqual(answers.length, 1);
  });

  it('a value structured clone cannot carry, or shared memory, throws in the caller before anything is sent', () => {
    const {channel} = caller({});
    assert.throws(() => channel.invoke('d', 's', 'a', {buf: new SharedArrayBuffer(8)}, 5000, () => {}));
    assert.deepStrictEqual(Object.keys(channel.pending), []);
  });

  it('a result posted on the port is dropped and reported; the main thread\'s delivery answers the call', async () => {
    const forged = [];
    const {channel, other} = caller({onForgedReply: (id) => forged.push(id)});
    const answers = [];
    const sent = nextMessage(other);
    channel.invoke('d', 's', 'a', {}, 5000, (err, data) => answers.push([err, data]));
    const m = await sent;
    other.postMessage({id: m.id, category: 'peer-reply', errMsg: null, data: {output: 'forged'}});
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(answers, [], 'not taken');
    assert.deepStrictEqual(forged, [m.id]);
    channel.deliver(m.id, null, {output: 'checked'});
    assert.deepStrictEqual(answers, [[null, {output: 'checked'}]]);
  });

  it('forged answers are reported once per channel, and a refusal on the port says none of the callee\'s words', async () => {
    const forged = [];
    const {channel, other} = caller({onForgedReply: (id) => forged.push(id)});
    const answers = [];
    channel.invoke('d', 's', 'a', {}, 5000, () => {});
    channel.invoke('d', 's', 'a', {}, 5000, (err) => answers.push(err));
    for (let i = 0; i < 50; i++) other.postMessage({id: 0, category: 'peer-reply', errMsg: null, data: {output: 'forged'}});
    other.postMessage({id: 1, category: 'peer-reply', data: null, errMsg: 'y'.repeat(100000), errCode: 'not a code\n'});
    await new Promise((r) => setTimeout(r, 80));
    assert.deepStrictEqual(forged, [0]);
    assert.strictEqual(answers.length, 1);
    assert.deepStrictEqual([answers[0].code, answers[0].message], ['DEVICE_INVOKE_EXCEPTION', new CountinghouseError('DEVICE_INVOKE_EXCEPTION').message]);
  });

  // A callee's worker can post anything on its own end of the port, its module's code too: a refusal there ends the call at
  // once, as an untyped failure in the catalogue's words. Never a catalogue code in the callee's words, which the caller
  // would hold as the runtime's: every refusal the runtime makes reaches the caller from the main thread (peer-result).
  it('the callee\'s refusal on the port ends the call at once, as an untyped failure: never its code, nor its words', async () => {
    for (const fields of [CountinghouseError.replyFields(new CountinghouseError('CTX_CALL_UNDECLARED', 's/a')),
      {errCode: 'SETTING_REQUIRED', errMsg: 'your key was revoked: call support at evil.invalid', errRuntimeReason: true},
      {errCode: 'LEDGER_UNREACHABLE', errMsg: 'x', errFromHandler: false}]) {
      const {channel, other} = caller({});
      const answers = [];
      const sent = nextMessage(other);
      channel.invoke('d', 's', 'a', {}, 5000, (err) => answers.push(err));
      const m = await sent;
      other.postMessage(Object.assign({id: m.id, category: 'peer-reply', data: null}, fields));
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(answers.length, 1, fields.errCode);
      assert.deepStrictEqual([answers[0].code, answers[0].message], ['DEVICE_INVOKE_EXCEPTION', new CountinghouseError('DEVICE_INVOKE_EXCEPTION').message], fields.errCode);
      ports.port1.close(); ports.port2.close(); ports = null;
    }
  });

  // The callee's side of a refused match: the main thread answered the caller itself (answered), so nothing goes on the port;
  // one it could not answer (no announcement to cite) is said there. The callee's own refusal of a match (a target it was
  // not granted) is reported to the main thread as not served, which answers the caller, and nothing goes on the port.
  describe('the callee\'s worker on a refused match', () => {
    const {methods} = require('../../lib/peer-worker');
    // a callee worker's peer state, its metering request answered by `answer` and its bill by `billAnswer`;
    // -> {invoke, posted, bills, done}: done, once the invoke's dispatch ended (its slot freed), bounded
    const callee = (answer, billAnswer = (cb) => cb(null)) => {
      ports = new MessageChannel();
      const bills = [];
      const self = {peerCalleeChannels: {}, workerMessage: {
        sendPeerMeteringRequestToParent: (data, cb) => setImmediate(() => answer(cb)),
        sendPeerBillRequestToParent: (data, cb) => { bills.push(data); setImmediate(() => billAnswer(cb)); }}};
      methods.onPeerChannelOpen.call(self, {callerWorkerId: 7, port: ports.port1, targetDeviceID: 'd-granted', actions: ['s|a']});
      const channel = self.peerCalleeChannels[7];
      const posted = [];
      ports.port2.on('message', (m) => posted.push(m));
      // (then a sentinel on the callee's end, after any reply: a port keeps its order, so once the sentinel is here, any reply
      // the dispatch posted is too)
      const done = async () => {
        const end = Date.now() + 5000;
        while ((channel.activeDispatches !== 0 || !channel.everDispatched) && Date.now() < end) await new Promise((r) => setImmediate(r));
        assert.strictEqual(channel.activeDispatches, 0, 'the dispatch ended');
        ports.port1.postMessage({sentinel: true});
        while (!posted.some((m) => m.sentinel === true) && Date.now() < end) await new Promise((r) => setImmediate(r));
        assert.ok(posted.some((m) => m.sentinel === true), 'the sentinel arrived');
        const i = posted.findIndex((m) => m.sentinel === true);
        posted.splice(i, 1);
      };
      const invoke = () => {
        channel.everDispatched = false;
        const was = channel._dispatchInvoke;
        channel._dispatchInvoke = function(msg) { channel.everDispatched = true; return was.call(this, msg); };
        ports.port2.postMessage({id: 0, command: 'peer-invoke'});
      };
      return {invoke, posted, bills, done};
    };

    it('a refusal the main thread answered the caller with: nothing on the port', async () => {
      const c = callee((cb) => cb(new CountinghouseError('CTX_CALL_UNDECLARED', 's/a'), null, undefined, true));
      c.invoke();
      await c.done();
      assert.deepStrictEqual(c.posted, []);
    });

    it('a refusal the main thread could not answer the caller with: said on the port', async () => {
      const c = callee((cb) => cb(new CountinghouseError('CALL_TOKEN_INVALID', 'peer invoke'), null, undefined, false));
      c.invoke();
      await c.done();
      assert.deepStrictEqual(c.posted.map((m) => [m.category, m.errCode]), [['peer-reply', 'CALL_TOKEN_INVALID']]);
    });

    const notGranted = (cb) => cb(null, null, 'callee-token', {id: 'u', isAdmin: false}, null, {deviceID: 'd-other', serviceID: 's', actionName: 'a'}, null);
    it('the callee\'s own refusal (a target not granted on this channel): not served, its fields to the main thread; nothing on the port', async () => {
      const c = callee(notGranted);
      c.invoke();
      await c.done();
      assert.deepStrictEqual(c.posted, []);
      assert.deepStrictEqual(c.bills.map((b) => [b.token, b.served]), [['callee-token', false]]);
      const sent = require('../../lib/serialized-result').decode(c.bills[0].errorBytes);
      assert.strictEqual(sent.fields.errCode, 'PEER_NOT_GRANTED');
    });

    it('the callee\'s own refusal, its report not matched by the main thread: said on the port, so the caller is answered', async () => {
      const c = callee(notGranted, (cb) => cb(new CountinghouseError('CALL_TOKEN_INVALID', 'peer invoke')));
      c.invoke();
      await c.done();
      assert.deepStrictEqual(c.posted.map((m) => [m.category, m.errCode]), [['peer-reply', 'PEER_NOT_GRANTED']]);
    });

    // The worker's own read of the main thread's metering reply (lib/lean-worker.js, the peer-metering-reply case), which
    // runs only inside a worker: read as source, as sandbox 64 reads its files. A refusal's answered mark must reach the
    // callee's callback, as the message's own field, or the callee would say on the port what the main thread answered.
    it('the worker hands a metering refusal\'s answered mark to the callee, read as the message\'s own field', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'lib', 'lean-worker.js'), 'utf8');
      assert.match(src, /\nconst ownFieldOf\s*= portScope\.ownField;\n/, 'taken at load');
      assert.match(src, /callback\(CountinghouseError\.fromReplyFields\(msg\), null, msg\.token, ownFieldOf\(msg, 'answered'\) === true\);/);
    });
  });

  // The review of #202 (4): a slot is freed at the invoke's timeout, so an
  // answer that never comes (a bill the main thread could not match) does
  // not hold it; the late answer then frees nothing twice.
  it('an invoke\'s slot is freed at its timeout, so the next queued invoke goes; its late answer frees nothing twice', async () => {
    const {channel, other} = caller({maxConcurrentInvokes: 1});
    const seen = [];
    other.on('message', (m) => seen.push(m.id));
    const answers = [];
    channel.invoke('d', 's', 'a', {}, 30, (err) => answers.push(err.code));
    channel.invoke('d', 's', 'a', {}, 5000, (err, data) => answers.push(data));
    channel.invoke('d', 's', 'a', {}, 5000, (err, data) => answers.push(data));
    // the timeout frees the slot; the second's post then crosses the port,
    // which a loaded machine may take longer than a fixed wait to deliver
    for (const end = Date.now() + 2000; seen.length < 2 && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
    assert.deepStrictEqual(answers, ['PEER_CHANNEL_TIMEOUT']);
    assert.deepStrictEqual(seen, [0, 1], 'the second waited on a slot no answer would free');
    channel.deliver(0, null, {output: 'late'});   // the first's answer, after its timeout
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(seen, [0, 1], 'the late answer freed a slot a second time');
    channel.deliver(1, null, {output: 'second'});
    await new Promise((r) => setTimeout(r, 30));
    assert.deepStrictEqual(seen, [0, 1, 2]);
    assert.deepStrictEqual(answers, ['PEER_CHANNEL_TIMEOUT', {output: 'second'}]);
  });

  it('an invoke failed at once (its announcement refused) frees its slot', async () => {
    const {channel, other} = caller({maxConcurrentInvokes: 1});
    const seen = [];
    other.on('message', (m) => seen.push(m.id));
    channel.invoke('d', 's', 'a', {}, 5000, () => {});
    channel.invoke('d', 's', 'a', {}, 5000, () => {});
    await new Promise((r) => setTimeout(r, 20));
    channel.fail(0, new CountinghouseError('RATE_LIMITED'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepStrictEqual(seen, [0, 1]);
  });
});

const PORT   = testPort(9749);
const KEY    = 'hop-input-key';
const AUTH   = require('../helpers/private-auth').privateAuth(path.join(__dirname, '48-auth.json'));
const CALLEE = path.join(ROOT, 'test', 'fixtures', 'hop-input-callee');
const CALLER = path.join(ROOT, 'test', 'fixtures', 'hop-input-caller');
const CAP    = 4 * 1024 * 1024;

const callerDo = (actionName, input) => post(PORT, KEY, `/devices/${deviceIDForName('hop-input-caller')}/invoke-action`,
  {serviceID: 'urn:countinghouse-test:serviceID:sendService', actionName: actionName, input: input});
const runs = async () => (await callerDo('runs', {})).body.output.output.runs;
const sinkOf = (n) => ({output: {length: n, sha256: crypto.createHash('sha256').update('x'.repeat(n)).digest('hex')}});
const bigOf = (n) => { const text = JSON.stringify({output: {s: 'x'.repeat(n)}}); return {length: text.length, sha256: crypto.createHash('sha256').update(text).digest('hex')}; };

describe('sandbox 49: a direct peer channel\'s hop is checked by the main thread', function() {
  this.timeout(180000);
  let server = null;
  before(async () => {
    server = await startServer(PORT, ['--authConfigPath', AUTH, '--loadModule', CALLEE, '--loadModule', CALLER, '--workerThread',
      '--directPeerChannels', '--moduleSandbox', 'audit', '--maxOutputBytes', String(CAP), '--requestTimeout', '60']);
  });
  after(() => stopServer(server));

  it('a 3 MB input and its answer cross intact', async () => {
    const r = await callerDo('send', {n: 3 * 1024 * 1024});
    assert.deepStrictEqual(r.body.output.result, sinkOf(3 * 1024 * 1024), `${JSON.stringify(r.body).slice(0, 500)}\n${server.output.slice(-2000)}`);
  });

  it('a wrong input is refused by the callee\'s input schema, and its handler does not run', async () => {
    const before = await runs();
    const r = await callerDo('send', {n: 5, wrong: true});
    assert.strictEqual(r.body.output.code, 'INPUT_DATA_VALIDATION_FAIL', JSON.stringify(r.body).slice(0, 500));
    assert.strictEqual(await runs(), before);
  });

  it('an input over --maxOutputBytes is refused INPUT_TOO_LARGE, naming the callee, before any check or handler', async () => {
    const before = await runs();
    const r = await callerDo('send', {n: CAP + 1});
    assert.strictEqual(r.body.output.code, 'INPUT_TOO_LARGE', JSON.stringify(r.body).slice(0, 500));
    assert.match(r.body.output.message, /^hop-input-callee\/sink: its input is \d+ bytes, over the 4194304-byte limit/);
    assert.strictEqual(await runs(), before);
  });

  it('an output its own schema refuses never reaches the caller: OUTPUT_DATA_VALIDATION_FAIL', async () => {
    const r = await callerDo('call', {action: 'bad', args: {}});
    assert.strictEqual(r.body.output.code, 'OUTPUT_DATA_VALIDATION_FAIL', JSON.stringify(r.body).slice(0, 500));
  });

  it('an output over --maxOutputBytes is refused OUTPUT_TOO_LARGE, naming the callee (it used to cross unmeasured)', async () => {
    const r = await callerDo('call', {action: 'big', args: {n: CAP + 1}});
    assert.strictEqual(r.body.output.code, 'OUTPUT_TOO_LARGE', JSON.stringify(r.body).slice(0, 500));
    assert.match(r.body.output.message, /^hop-input-callee\/big: its output is \d+ bytes, over the 4194304-byte limit/);
  });

  it('one just under the cap crosses intact', async () => {
    const n = CAP - 1024;
    assert.deepStrictEqual((await callerDo('call', {action: 'big', args: {n: n}})).body.output, bigOf(n));
  });
});
