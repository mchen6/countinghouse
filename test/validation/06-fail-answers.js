'use strict';

// Service.prototype.doActionCall's failure answers, driven directly: no
// server, no redis. A handler's failure is always answered, whatever the
// value; a crash's answer carries the fault (message, name, stack) as a
// crash always has, each field as text (logger-design §5.1; reviews of
// c10, c11 and c12 on #37).

const assert = require('assert');
const Service = require('../../lib/service');
const {CountinghouseError} = require('../../lib/countinghouse-error');
const LOG = require('../../lib/logger');

function makeService(invoke) {
  const stubDevice = {deviceID: 'stub', resolveSchemaFromPath: function() {}};
  const service = new Service(stubDevice, 'urn:test:serviceID:svc', {actionList: []});
  return {service: service, action: {name: 'act', invoke: invoke, input: null, output: null}};
}

// The answer (err, data) a handler gets, or a failure if none comes.
function answer(invoke) {
  const {service, action} = makeService(invoke);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), 2000);
    service.doActionCall(action, {}, (err, data) => {
      clearTimeout(timer);
      resolve({err: err, data: data});
    });
  });
}

describe('validation 06: a handler failure is always answered (Service.doActionCall)', () => {
  it('renders a fault field that cannot be rendered as "[unrenderable value]"', async () => {
    const stack = new Proxy({}, {get() { throw new Error('trap'); }});
    const a = await answer(async () => { throw Object.assign(new Error('x'), {stack: stack}); });
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
    assert.deepStrictEqual(a.data, {message: 'x', name: 'Error', stack: '[unrenderable value]'});
  });

  it('loses only the field whose getter throws', async () => {
    const a = await answer(async () => {
      const e = new Error('db down');
      Object.defineProperty(e, 'stack', {get() { throw new Error('trap'); }});
      throw e;
    });
    assert.deepStrictEqual(a.data, {message: 'db down', name: 'Error', stack: undefined});
  });

  it('never puts a function\'s source in the message', async () => {
    const fn = function moduleSecretSource() { return 'body of the module'; };
    const a = await answer((args, callback) => callback({message: fn}));
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_FAIL');
    assert.ok(!a.err.message.includes('body of the module'), a.err.message);
    assert.ok(a.err.message.endsWith(': [function]'), a.err.message);
  });

  it('never runs a message\'s own toString when its JSON is nothing', async () => {
    const message = {toJSON() { return undefined; }, toString() { return 'from toString'; }};
    const a = await answer((args, callback) => callback({message: message}));
    assert.ok(!a.err.message.includes('from toString'), a.err.message);
    assert.ok(a.err.message.endsWith(': [unrenderable value]'), a.err.message);
  });

  it('answers as a crash when building a module\'s error fails (a runtime bug), not never, and logs where', async () => {
    const original = CountinghouseError.module;
    const originalE = LOG.E;
    const lines = [];
    CountinghouseError.module = () => { throw new TypeError('the stub\'s own message'); };
    LOG.E = (line) => { lines.push(line); return line; };
    try {
      const a = await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'}), {fault: {kept: 'no'}}));
      assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
      assert.strictEqual(a.data.message, 'typed');
      assert.strictEqual(a.data.name, 'Error');
      assert.strictEqual(typeof(a.data.stack), 'string');
      assert.ok(!('kept' in a.data), JSON.stringify(a.data));
      const b = await answer(async () => { throw Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'}); });
      assert.strictEqual(b.err.code, 'DEVICE_INVOKE_EXCEPTION');
    } finally {
      CountinghouseError.module = original;
      LOG.E = originalE;
    }
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
    for (const line of lines) {
      assert.strictEqual(typeof(line), 'string');
      assert.ok(line.includes('TypeError'), line);
      assert.ok(/06-fail-answers\.js:\d+/.test(line), `names where it threw: ${line}`);
      assert.ok(!line.includes('the stub\'s own message') && !line.includes('typed'), line);
    }
  });

  it('never logs a runtime bug\'s message, even one that looks like a stack frame, or a thrown string', async () => {
    const original = CountinghouseError.module;
    const originalE = LOG.E;
    const lines = [];
    LOG.E = (line) => { lines.push(line); return line; };
    try {
      CountinghouseError.module = () => { throw new TypeError('module text\n    at secret-token.js:1:1'); };
      await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'})));
      CountinghouseError.module = () => { throw 'bad secret-token'; };
      const b = await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'})));
      assert.strictEqual(b.err.code, 'DEVICE_INVOKE_EXCEPTION');
    } finally {
      CountinghouseError.module = original;
      LOG.E = originalE;
    }
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
    for (const line of lines) assert.ok(!line.includes('secret-token') && !line.includes('module text'), line);
    assert.ok(/06-fail-answers\.js:\d+/.test(lines[0]), lines[0]);
  });

  it('reads a failure\'s message once', async () => {
    let reads = 0;
    const thrown = {get message() { reads++; return 'counted'; }};
    const a = await answer(async () => { throw thrown; });
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
    assert.strictEqual(a.data.message, 'counted');
    assert.strictEqual(reads, 1);
  });
});

// The review of c14: a module owns the error object it hands back and may
// change it afterwards; the answer is the runtime's copy, which always
// crosses a thread reply and is always written as JSON.
describe('validation 06: the review of c14 -- a module\'s own error is answered as the runtime\'s copy', () => {
  // The answer must survive what every edge does to it: a thread reply's
  // structured clone, and JSON.
  function assertAnswerable(err) {
    assert.ok(err.code == null || typeof(err.code) === 'string', `code: ${typeof(err.code)}`);
    assert.strictEqual(typeof(err.message), 'string');
    structuredClone(CountinghouseError.replyFields(err));
    JSON.stringify({code: err.code, message: err.message});
  }

  const changed = {
    'a function code': (e) => { e.code = () => 1; },
    'a Symbol code': (e) => { e.code = Symbol('s'); },
    'an object code': (e) => { e.code = {a: 1}; },
    'a code getter that throws': (e) => { Object.defineProperty(e, 'code', {get() { throw new Error('trap'); }}); },
    'a message whose toString throws': (e) => { e.message = {toString() { throw new Error('trap'); }, toJSON() { throw new Error('trap'); }}; },
    'a message getter that throws': (e) => { Object.defineProperty(e, 'message', {get() { throw new Error('trap'); }}); }
  };
  for (const [what, change] of Object.entries(changed)) {
    it(`answers a returned module error given ${what} afterwards`, async () => {
      const a = await answer(() => { const e = CountinghouseError.module('SHAPE_REJECTED', 'm'); change(e); return e; });
      assertAnswerable(a.err);
    });
  }

  it('answers an error built through the constructor with a function code', async () => {
    const a = await answer(() => new CountinghouseError(() => 1));
    assertAnswerable(a.err);
  });

  it('is not the module\'s object, so a later change never reaches the answer', async () => {
    let kept;
    const a = await answer(() => { kept = CountinghouseError.module('SHAPE_REJECTED', 'm', {n: 1}); return kept; });
    assert.notStrictEqual(a.err, kept);
    assert.strictEqual(a.err.code, 'SHAPE_REJECTED');
    assert.strictEqual(a.err.message, 'SHAPE_REJECTED: m');
    assert.strictEqual(a.err.origin, 'module');
    assert.deepStrictEqual(CountinghouseError.replyFields(a.err).errDetails, {n: 1});
    kept.code = () => 1;
    assertAnswerable(a.err);
  });

  it('replyFields never throws and is always cloneable, whatever the error holds', () => {
    for (const change of Object.values(changed)) {
      const e = CountinghouseError.module('SHAPE_REJECTED', 'm');
      change(e);
      structuredClone(CountinghouseError.replyFields(e));
    }
  });

  it('names an object code in no log line', () => {
    const originalW = LOG.W;
    const lines = [];
    LOG.W = (line) => { lines.push(line); return line; };
    try {
      CountinghouseError.replyFields(CountinghouseError.module({apiKey: 'sk-secret'}, 'm', {n: 1n}));
      CountinghouseError.replyFields(CountinghouseError.module('SHAPE_REJECTED', 'm', {n: 1n}));
    } finally {
      LOG.W = originalW;
    }
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
    assert.ok(!lines[0].includes('sk-secret') && !lines[0].includes('apiKey'), lines[0]);
    assert.ok(lines[1].includes('SHAPE_REJECTED'), lines[1]);
  });

  it('logs no line of a runtime bug\'s message, even after the message was changed, and no name of its own', async () => {
    const original = CountinghouseError.module;
    const originalE = LOG.E;
    const lines = [];
    LOG.E = (line) => { lines.push(line); return line; };
    try {
      CountinghouseError.module = () => {
        const e = new TypeError('module text\n    at /secret-token.js:1:1');
        void e.stack;
        e.message = '';
        throw e;
      };
      await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'})));
      CountinghouseError.module = () => { throw Object.assign(new TypeError('x'), {name: 'sk_live_name'}); };
      await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'})));
    } finally {
      CountinghouseError.module = original;
      LOG.E = originalE;
    }
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
    for (const line of lines) {
      assert.ok(!line.includes('secret-token') && !line.includes('module text') && !line.includes('sk_live_name'), line);
      assert.ok(/06-fail-answers\.js:\d+/.test(line), `names where it threw: ${line}`);
    }
  });
});

// The review of c15: what a handler returns, and what it reports with its
// failure, is read guarded too; a reply that cannot be cloned is still a
// reply; no log line names a file outside the runtime or the caller's input.
describe('validation 06: the review of c15 -- every failure is answered, and logged without module or caller data', () => {
  const trapPrototype = () => new Proxy({}, {getPrototypeOf() { throw new Error('trap'); }});

  it('answers a returned value whose prototype trap throws', async () => {
    const a = await answer(() => trapPrototype());
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
  });

  it('answers a returned value whose then getter throws', async () => {
    const a = await answer(() => ({get then() { throw new Error('trap'); }}));
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
  });

  it('answers a promise that resolves to a value whose prototype trap throws', async () => {
    const a = await answer(async () => trapPrototype());
    assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
  });

  it('answers a failure whose output\'s fault getter throws', async () => {
    const output = new Proxy({}, {get() { throw new Error('trap'); }});
    const a = await answer((args, callback) => callback(CountinghouseError.module('SHAPE_REJECTED', 'm'), output));
    assert.strictEqual(a.err.code, 'SHAPE_REJECTED');
  });

  it('a worker reply whose data cannot be cloned is answered as a crash', async () => {
    const {Worker} = require('worker_threads');
    const lib = require('path').resolve(__dirname, '../../lib/worker-message.js');
    const worker = new Worker(`
      const WorkerMessage = require(${JSON.stringify(lib)});
      WorkerMessage.prototype.sendMessageToParent.call({}, 7, null, {f() {}});
    `, {eval: true});
    const msg = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply')), 5000);
      // a worker's messages to the main thread are envelopes (#170): opened as WorkerMessage does
      worker.once('message', (raw) => { clearTimeout(timer); resolve(require('../../lib/message-envelope').unwrap(raw, Infinity).message); });
      worker.once('error', (e) => { clearTimeout(timer); reject(e); });
    });
    await worker.terminate();
    assert.strictEqual(msg.id, 7);
    assert.strictEqual(msg.errCode, 'DEVICE_INVOKE_EXCEPTION');
    assert.ok(msg.errMsg != null);
    assert.strictEqual(msg.data, null, 'no module data');
  });

  it('logs no file outside the runtime\'s root for a runtime bug', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch06-alice-'));
    const file = path.join(dir, 'alice-thrower.js');
    fs.writeFileSync(file, 'module.exports = function() { throw new TypeError(\'x\'); };\n');
    const thrower = require(file);
    const original = CountinghouseError.module;
    const originalE = LOG.E;
    const lines = [];
    LOG.E = (line) => { lines.push(line); return line; };
    try {
      CountinghouseError.module = () => thrower();
      await answer((args, callback) => callback(Object.assign(new Error('typed'), {code: 'SHAPE_REJECTED'})));
    } finally {
      CountinghouseError.module = original;
      LOG.E = originalE;
      delete require.cache[file];
      fs.rmSync(dir, {recursive: true, force: true});
    }
    assert.strictEqual(lines.length, 1, JSON.stringify(lines));
    assert.ok(!lines[0].includes('alice') && !lines[0].includes(os.tmpdir()), lines[0]);
    assert.ok(/06-fail-answers\.js:\d+/.test(lines[0]), `names the runtime's own frame: ${lines[0]}`);
  });

  // (#194's PR 2: in a worker the seal empties require.cache of the
  // runtime's files, so a runtime bug's frame is named by the list the seal
  // took, handed over once; in a child, so the hand-over stays out of here)
  it('names a runtime bug\'s frame by the sealed runtime files once handed over, never by require.cache after', () => {
    const {spawnSync} = require('child_process');
    const lib = require('path').resolve(__dirname, '../../lib');
    const script = `
      const lib = ${JSON.stringify(lib)};
      const {whereFrom, runtimeFilesAre} = require(lib + '/handler-answer');
      const err = new TypeError('x');
      err.stack = 'TypeError: x\\n    at f (' + lib + '/logger.js:10:5)\\n    at g (' + lib + '/cli-options.js:20:3)';
      const before = whereFrom(err);
      runtimeFilesAre([lib + '/cli-options.js']);
      const after = whereFrom(err);
      runtimeFilesAre([lib + '/logger.js']);
      process.stdout.write(JSON.stringify([before, after, whereFrom(err)]));
    `;
    const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 0, r.stderr);
    const [before, after, again] = JSON.parse(r.stdout);
    assert.strictEqual(before, 'TypeError at lib/logger.js:10');
    assert.strictEqual(after, 'TypeError at lib/cli-options.js:20');
    assert.strictEqual(again, after, 'handed over once');
  });

  // (#493's high: under enforce a worker's stacks name the runtime's files
  // countinghouse:/lib/... -- countinghouse:\lib\... on Windows -- and a
  // runtime bug's frame is still found, by the runtime file it names)
  it('names a runtime bug\'s frame by its virtual name too, as the runtime file it is', () => {
    const {spawnSync} = require('child_process');
    const lib = require('path').resolve(__dirname, '../../lib');
    const script = `
      const lib = ${JSON.stringify(lib)};
      const {whereFrom, runtimeFilesAre} = require(lib + '/handler-answer');
      runtimeFilesAre([lib + '/cli-options.js', lib + '/logger.js']);
      const err = new TypeError('x');
      err.stack = 'TypeError: x\\n    at f (countinghouse:/lib/logger.js:10:5)\\n    at g (countinghouse:/lib/cli-options.js:20:3)';
      const posix = whereFrom(err);
      err.stack = 'TypeError: x\\n    at f (countinghouse:\\\\lib\\\\cli-options.js:21:3)';
      const win = whereFrom(err);
      err.stack = 'TypeError: x\\n    at f (countinghouse:/lib/not-a-runtime-file.js:1:1)';
      const other = whereFrom(err);
      process.stdout.write(JSON.stringify([posix, win, other]));
    `;
    const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 0, r.stderr);
    const [posix, win, other] = JSON.parse(r.stdout);
    assert.strictEqual(posix, 'TypeError at lib/logger.js:10');
    assert.strictEqual(win, 'TypeError at lib/cli-options.js:21');
    assert.strictEqual(other, 'TypeError', 'a name no runtime file has is never logged');
  });

  it('the debug API log line carries neither the caller\'s input nor the module\'s message or fault', () => {
    // In a child process, so the options it sets (--debug) stay out of
    // this folder's process.
    const {spawnSync} = require('child_process');
    const lib = require('path').resolve(__dirname, '../../lib');
    const script = `
      const options = require(${JSON.stringify(`${lib}/cli-options`)});
      options.debug = true;
      const LOG = require(${JSON.stringify(`${lib}/logger`)});
      const {CountinghouseError} = require(${JSON.stringify(`${lib}/countinghouse-error`)});
      const Session = require(${JSON.stringify(`${lib}/session`)});
      const lines = [];
      LOG.E = (line) => { lines.push(String(line && line.message != null ? line.message : line)); return line; };
      const err = CountinghouseError.module('UPSTREAM_FAIL', 'token sk-module-secret rejected');
      Session.prototype.logAPICall.call({}, err, {input: {apiKey: 'sk-caller-secret'}}, {fault: 'f-secret'}, true);
      Session.prototype.logAPICall.call({}, err, null, {fault: 'f-secret'}, true);
      process.stdout.write(JSON.stringify(lines));
      process.exit(0);
    `;
    const run = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000});
    assert.strictEqual(run.status, 0, run.stderr);
    const lines = JSON.parse(run.stdout);
    assert.strictEqual(lines.length, 2, run.stdout);
    for (const line of lines) {
      assert.ok(!/sk-module-secret|sk-caller-secret|f-secret/.test(line), line);
      assert.ok(line.includes('UPSTREAM_FAIL'), line);
    }
  });
});

// The reviewer's high review of #37 (c17): a trap that throws a boolean is
// still a crash; every reply encoder answers an uncloneable body; a timed
// out composed call keeps its code.
describe('validation 06: the high review of #37 -- c17', () => {
  for (const thrown of [false, true]) {
    it(`answers a returned value whose prototype trap throws ${thrown} as a crash`, async () => {
      const a = await answer(() => new Proxy({}, {getPrototypeOf() { throw thrown; }}));
      assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
    });
    it(`answers a resolved value whose prototype trap throws ${thrown} as a crash`, async () => {
      const a = await answer(async () => new Proxy({}, {getPrototypeOf() { throw thrown; }}));
      assert.strictEqual(a.err.code, 'DEVICE_INVOKE_EXCEPTION');
    });
  }

  // The first message on port2, or a failure if none comes.
  function firstMessage(port) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no reply')), 3000);
      port.once('message', (m) => { clearTimeout(timer); resolve(m); });
    });
  }

  // Lean worker step 4: a served invoke is answered by the main thread
  // (peer-result), never on the port; the callee posts only its own refusal,
  // with no data. A result that cannot be cloned is answered as a crash by
  // the callee's serialisation (lib/peer-worker.js), through the main thread.
  it('a direct peer channel\'s callee posts only a refusal, with no data; a served invoke posts nothing; either frees the slot once', async () => {
    const {MessageChannel} = require('worker_threads');
    const PeerChannel = require('../../lib/peer-channel');
    const {port1, port2} = new MessageChannel();
    const channel = Object.create(PeerChannel.prototype);
    channel.port = port1;
    channel.activeDispatches = 0;
    channel.dispatchQueue = [];
    let drained = 0;
    channel._drainDispatchQueue = () => { drained++; };
    const seen = [];
    port2.on('message', (m) => seen.push(m));
    try {
      const {CountinghouseError} = require('../../lib/countinghouse-error');
      channel.onInvoke = (msg, cb) => { cb(new CountinghouseError('CTX_CALL_UNDECLARED', 's/a')); cb(new CountinghouseError('CTX_CALL_UNDECLARED', 's/a')); };
      channel._dispatchInvoke({id: 4});
      channel.onInvoke = (msg, cb) => { cb(); cb(); };
      channel._dispatchInvoke({id: 5});
      await new Promise((r) => setTimeout(r, 100));
      assert.deepStrictEqual(seen.map((m) => [m.id, m.category, m.errCode, m.data]), [[4, 'peer-reply', 'CTX_CALL_UNDECLARED', null]]);
      assert.strictEqual(drained, 2, 'once each');
      assert.strictEqual(channel.activeDispatches, 0);
    } finally {
      port1.close();
      port2.close();
    }
  });

  it('the main thread answers a composing worker whose reply body cannot be cloned', async () => {
    const {MessageChannel} = require('worker_threads');
    const WorkerMessage = require('../../lib/worker-message');
    const {port1, port2} = new MessageChannel();
    const wm = Object.create(WorkerMessage.prototype);
    wm.worker = port1;
    wm.ended = null;
    try {
      const reply = firstMessage(port2);
      wm.sendActionInvokeReplyToChild({msgID: 3, errMsg: null, errCode: null, data: {fn() { return 1; }}});
      const msg = await reply;
      assert.strictEqual(msg.command, 'invoke-action-reply');
      assert.strictEqual(msg.msgID, 3);
      assert.strictEqual(msg.errCode, 'DEVICE_INVOKE_EXCEPTION');
      assert.strictEqual(msg.data, null);
    } finally {
      port1.close();
      port2.close();
    }
  });

  it('a composed call that timed out keeps its code (DEVICE_NOT_RESPONDING)', () => {
    // In a child process: lib/session.js opens a Redis client when loaded.
    const {spawnSync} = require('child_process');
    const lib = require('path').resolve(__dirname, '../../lib');
    const script = `
      const {CountinghouseError} = require(${JSON.stringify(`${lib}/countinghouse-error`)});
      const Session = require(${JSON.stringify(`${lib}/session`)});
      const s = Object.create(Session.prototype);
      s.timer = {expired: true};
      s.localInput = null;
      s.logAPICall = () => {};
      let got = null;
      s.localCallback = (err) => { got = err; };
      Session.prototype.callback.call(s, CountinghouseError.withFields('DEVICE_NOT_RESPONDING', {seconds: '30'}), null);
      process.stdout.write(JSON.stringify({code: got && got.code, message: got && got.message}));
      process.exit(0);
    `;
    const run = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000});
    assert.strictEqual(run.status, 0, run.stderr);
    const got = JSON.parse(run.stdout);
    assert.strictEqual(got.code, 'DEVICE_NOT_RESPONDING', run.stdout);
    assert.strictEqual(got.message, 'The request ran past this runtime\'s time limit (30 s) and was stopped; ask again, or raise the limit (requestTimeout)');
  });
});

// The cleanups deferred from the reviewer's high review of #37 (d2b).
describe('validation 06: the cleanups deferred from #37', () => {
  const {hopError} = require('../../lib/countinghouse-error');

  it('a hop hands over a decoded copy as it is, and a module\'s live error as a copy', () => {
    const originalW = LOG.W;
    const lines = [];
    LOG.W = (line) => { lines.push(line); return line; };
    try {
      const live = CountinghouseError.module('SHAPE_GONE', 'm', {n: 1n});
      const decoded = CountinghouseError.fromReplyFields(CountinghouseError.replyFields(live));
      assert.strictEqual(hopError(decoded), decoded);
      assert.notStrictEqual(hopError(live), live);
    } finally {
      LOG.W = originalW;
    }
    assert.strictEqual(lines.length, 2, JSON.stringify(lines));
  });

  it('an unreadable message reads the same on the typed path as in a crash\'s fault', async () => {
    const typed = await answer(() => {
      const e = CountinghouseError.module('SHAPE_GONE', 'm');
      Object.defineProperty(e, 'message', {get() { throw new Error('trap'); }});
      return e;
    });
    const crash = await answer(async () => { throw new Proxy({}, {get() { throw new Error('trap'); }}); });
    assert.strictEqual(typed.err.message, crash.data.message);
  });
});
