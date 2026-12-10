// The main thread's message bounds, which must not rely on anything the
// worker enforces: module code can reach the worker's WorkerMessage
// (CHUtil.ci.deviceManager.workerMessage, require.cache) and send any
// command itself.
const assert = require('assert');
// (the options are set in each describe's before(), the process's put back
// in its after(): never at load, which every file of a folder run would
// see -- B-loadopts-2)
const {snapshot: optionsNow, restore: restoreOptions} = require('../helpers/options-scope');
const WorkerMessage = require('../../lib/worker-message');
const DeviceManager = require('../../lib/device-manager');

function exhausted() {
  const posted = [];
  const wm = new WorkerMessage({on() {}, postMessage: (m) => posted.push(m)});
  wm.messageRate = 1;
  wm.rateTokens = 0;
  wm.rateRefillAt = require('perf_hooks').performance.now();   // the bucket's own clock (monotonic)
  return {wm, posted};
}

describe('sandbox 14: main-thread message bounds', () => {
  let keptOptions = null;
  before(() => { keptOptions = optionsNow(); require('../../lib/cli-options').setOptions({workerThread: false}); });
  after(() => { restoreOptions(keptOptions); });
  it('delivers sandbox-violation and peer-self-invalidate with the bucket empty', () => {
    ['sandbox-violation', 'peer-self-invalidate'].forEach((command) => {
      const {wm, posted} = exhausted();
      let seen = false;
      wm.on(command, () => { seen = true; });
      wm.onWorkerMessage({id: 1, category: 'child', command: command, data: {}});
      assert.strictEqual(seen, true, command);
      assert.deepStrictEqual(posted, [], command);
    });
  });

  it('still refuses a message that has a callback', () => {
    const {wm, posted} = exhausted();
    wm.onWorkerMessage({id: 7, category: 'child', command: 'rediscommand', data: {}});
    assert.deepStrictEqual(posted, [{command: 'rate-limited-reply', msgID: 7}]);
  });

  it('hands a callee\'s refused metering request to the peer broker, which answers it (and the call\'s caller); with none, a rate-limited reply', () => {
    const {wm, posted} = exhausted();
    const handed = [];
    wm.on('peer-metering-rate-limited', (m) => handed.push(m));
    let served = false;
    wm.on('peer-metering-request', () => { served = true; });
    wm.onWorkerMessage({id: 9, category: 'child', command: 'peer-metering-request', data: {channel: '1:2', invokeId: 5}});
    assert.deepStrictEqual([served, posted, handed], [false, [], [{data: {channel: '1:2', invokeId: 5}, id: 9}]]);
    const plain = exhausted();
    plain.wm.onWorkerMessage({id: 10, category: 'child', command: 'peer-metering-request', data: {channel: '1:2', invokeId: 6}});
    assert.deepStrictEqual(plain.posted, [{command: 'rate-limited-reply', msgID: 10}]);
  });

  it('answers a refused peer-channel-request with a RATE_LIMITED deny', () => {
    const {wm, posted} = exhausted();
    let seen = false;
    wm.on('peer-channel-request', () => { seen = true; });
    wm.onWorkerMessage({id: 3, category: 'child', command: 'peer-channel-request', data: {targetDeviceID: 'dev-b'}});
    assert.strictEqual(seen, false);
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].command, 'peer-channel-deny');
    assert.strictEqual(posted[0].targetDeviceID, 'dev-b');
    assert.strictEqual(posted[0].errCode, 'RATE_LIMITED');
  });

  it('processes one peer-self-invalidate per event-loop turn', async () => {
    const {wm} = exhausted();
    let count = 0;
    wm.on('peer-self-invalidate', () => { count++; });
    for (let i = 0; i < 50; i++) wm.onWorkerMessage({id: i, category: 'child', command: 'peer-self-invalidate'});
    assert.strictEqual(count, 1);
    await new Promise((resolve) => setImmediate(resolve));
    wm.onWorkerMessage({id: 99, category: 'child', command: 'peer-self-invalidate'});
    assert.strictEqual(count, 2);
  });

  // Each kind of report has its own budget on this thread, whatever the
  // worker sends: a worker's reports are read as untrusted, so a flood of
  // one kind (or of names made up, which share one) can't hide another's.
  const violations = (wm) => {
    const seen = [];
    wm.on('sandbox-violation', (d) => seen.push(d));
    let id = 0;
    const send = (data) => wm.onWorkerMessage({id: id++, category: 'child', command: 'sandbox-violation', data});
    return {seen, send};
  };

  it('a report of one kind still shows after another kind passes its budget', () => {
    const {wm} = exhausted();
    const {seen, send} = violations(wm);
    for (let i = 0; i < 300; i++) send({rule: 'require', target: `r${i}`});
    send({rule: 'net', target: '127.0.0.1:1'});
    assert.strictEqual(seen.filter((d) => d.rule === 'require').length, 100);
    assert.deepStrictEqual(seen.filter((d) => d.rule === 'not-shown').map((d) => [d.kind, d.count, d.target]),
      [['require', 1, 'r100'], ['require', 10, 'r109'], ['require', 100, 'r199']]);
    assert.deepStrictEqual(seen[seen.length - 1], {rule: 'net', target: '127.0.0.1:1'});
  });

  it('names a worker made up share one budget, and a listed kind still shows past it', () => {
    const {wm} = exhausted();
    const {seen, send} = violations(wm);
    for (let i = 0; i < 300; i++) send({rule: `made-up-${i}`, target: String(i)});
    send({rule: 'suppressed', target: ''});
    send({rule: 'loadFile', target: '/elsewhere/x'});
    assert.strictEqual(seen.filter((d) => /^made-up-/.test(d.rule)).length, 100);
    assert.deepStrictEqual(seen.filter((d) => d.rule === 'not-shown').map((d) => [d.kind, d.count]), [['other', 1], ['other', 10], ['other', 100]]);
    assert.deepStrictEqual(seen[seen.length - 1], {rule: 'loadFile', target: '/elsewhere/x'});
  });

  it('a not-shown report a worker sends is read as untrusted, in a small budget of its own', () => {
    const {wm} = exhausted();
    const {seen, send} = violations(wm);
    send({rule: 'not-shown', kind: 'net', count: 7, target: 'h:1'});
    send({rule: 'not-shown', kind: 'made-up', count: 3, target: {not: 'a string'}});
    send({rule: 'not-shown', kind: 'net', count: -1, target: 'h:2'});
    send({rule: 'not-shown', kind: 'process.x', count: 1.5, target: 'h:3'});
    send({rule: 'not-shown', kind: 'process.y', count: '9', target: 'h:4'});
    send({rule: 'not-shown', kind: 'loadFile', count: 2, target: 'x'.repeat(5000)});
    // (each kind's budget is the worker's own count of them: three)
    for (let i = 0; i < 20; i++) send({rule: 'not-shown', kind: 'require', count: 100 + i, target: `r:${i}`});
    send({rule: 'not-shown', kind: 'net', count: 8, target: 'h:5'});
    send({rule: 'not-shown', kind: 'net', count: 9, target: 'h:6'});
    send({rule: 'net', target: '127.0.0.1:1'});
    const told = seen.filter((d) => d.rule === 'not-shown');
    assert.deepStrictEqual(told.map((d) => [d.kind, d.count, d.target.length >= 512 ? 'long' : d.target]),
      [['net', 7, 'h:1'], ['other', 3, ''], ['loadFile', 2, 'long'], ['require', 100, 'r:0'], ['require', 101, 'r:1'], ['require', 102, 'r:2'],
        ['net', 8, 'h:5']]);
    assert.ok(told[2].target.length <= 512, `cut at ${told[2].target.length}`);
    assert.deepStrictEqual(seen[seen.length - 1], {rule: 'net', target: '127.0.0.1:1'});
  });

  it('a report with no target is counted, its latest said as nothing', () => {
    const {wm} = exhausted();
    const {seen, send} = violations(wm);
    for (let i = 0; i < 101; i++) send({rule: 'require'});
    assert.deepStrictEqual(seen.filter((d) => d.rule === 'not-shown').map((d) => [d.kind, d.count, d.target]), [['require', 1, '']]);
  });

  // What a worker sends in a sandbox report is module text: the main
  // thread's log line has it cleaned and cut like other module text, every
  // kind of line; what is decided from it is decided on it as sent.
  it('text a module sends in a sandbox report is cleaned and cut like other module text', () => {
    const {sandboxReportLine} = require('../../lib/module-manager');
    const {hasControlOrBidi} = require('../../lib/module-text');
    // (every character module-text cleans, below U+3000)
    let cleaned = '';
    for (let c = 0; c < 0x3000; c++) if (hasControlOrBidi(String.fromCharCode(c))) cleaned += String.fromCharCode(c);
    assert.ok(cleaned.length > 40, `${cleaned.length} characters`);
    const target = `t${cleaned}${'x'.repeat(10000)}`;
    const lines = ['uses', 'unguarded', 'unguarded-late', 'loadFile', `loadFile${cleaned}${'r'.repeat(1000)}`].map((rule) =>
      sandboxReportLine('m', {rule, target}, 'audit', false));
    // (each character cleaned a space; the target cut to 4,160, the rule to 256)
    const shownTarget = `t${' '.repeat(cleaned.length)}${'x'.repeat(4160 - 1 - cleaned.length)}`;
    const shownRule = `loadFile${' '.repeat(cleaned.length)}${'r'.repeat(256 - 8 - cleaned.length)}`;
    for (const l of lines) assert.ok(!hasControlOrBidi(l.text) && l.text.includes(` ${shownTarget} `), JSON.stringify(l.text.slice(0, 80)));
    assert.deepStrictEqual(lines.map((l) => [l.error, l.violation]), [[false, false], [true, false], [true, false], [false, true], [false, true]]);
    assert.ok(lines[4].text === `module sandbox: m violation ${shownRule} ${shownTarget} (allowed, audit)`, lines[4].text.slice(0, 80));
    // (a target the worker cut itself keeps the worker's mark of how long it was: lib/worker-message.js)
    const workerCut = `/etc/${'a'.repeat(4091)}... (5000 characters)`;
    assert.ok(sandboxReportLine('m', {rule: 'loadFile', target: workerCut}, 'audit', false).text === `module sandbox: m violation loadFile ${workerCut} (allowed, audit)`);
    // (a kind's not-shown line too: its latest cleaned and cut)
    const notShown = sandboxReportLine('m', {rule: 'not-shown', kind: 'loadFile', count: 3, target: 'y'.repeat(10000)}, 'audit', false);
    assert.deepStrictEqual([notShown.error, notShown.violation], [false, false]);
    assert.ok(notShown.text === `module sandbox: m further loadFile violations not shown: 3 so far (latest: ${'y'.repeat(4160)})`, notShown.text.slice(0, 80));
    // (blocked and allowed still said; a report that is not an object is one with neither)
    assert.ok(sandboxReportLine('m', {rule: 'redis', target}, 'audit', false).text.endsWith('(blocked)'));
    assert.ok(sandboxReportLine('m', {rule: 'loadFile', target}, 'audit', false).text.endsWith('(allowed, audit)'));
    for (const sent of [null, 7, 'loadFile']) {
      assert.ok(sandboxReportLine('m', sent, 'audit', false).text === 'module sandbox: m violation undefined undefined (allowed, audit)', String(sent));
    }
  });

  it('a worker whose peer-channel-request was refused fails the queued calls and asks again on the next call', () => {
    const requests = [];
    const dm = Object.create(DeviceManager.prototype);
    Object.assign(dm, {peerDeviceWorkerMap: {}, peerChannels: {}, pendingPeerInvokes: {},
      workerMessage: {sendPeerChannelRequestToParent: (d) => requests.push(d)}});
    const results = [];
    const call = () => dm.invokeActionViaPeerChannel('dev-b', 'svc', 'act', {input: {}}, (err) => results.push(err));
    call();
    call();
    assert.strictEqual(requests.length, 1);
    dm.onPeerChannelDeny({targetDeviceID: 'dev-b', errCode: 'RATE_LIMITED', errMsg: 'too many messages'});
    assert.deepStrictEqual(results.map((e) => e.code), ['RATE_LIMITED', 'RATE_LIMITED']);
    call();
    assert.strictEqual(requests.length, 2);
  });
});
