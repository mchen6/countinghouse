// Each operation takes its arguments by their shape: a path is text, a
// descriptor, a mode, a flag, a length or a time is a plain value (text, a
// number, true or false, or none), a write's data is bytes or text, and an
// options argument is a plain object whose named fields are plain values.
// An argument of any other shape is answered EINVAL, told by its type
// alone, and is not used. More arguments than an operation takes, or
// arguments sent in another form, are answered alike. A call whose id is
// not a whole number is no call the worker's own client makes: it is not
// served, and the worker is ended, as for a malformed message.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const util = require('util');
const {receiveMessageOnPort} = require('worker_threads');
const envelope = require('../../lib/message-envelope');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {FsScheduler} = require('../../lib/fs-broker/scheduler');
const {createBridge} = require('../../lib/fs-broker/server');
const tmp = require('../helpers/test-tmp').forFile(['broker-shapes-']);

async function setup(mode) {
  const base = fs.realpathSync(tmp.mkdtemp('broker-shapes-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  fs.writeFileSync(path.join(dirs.data, 'f'), 'hello');
  fs.mkdirSync(path.join(dirs.data, 'd'));
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {base, dirs, broker, reports, done: () => broker.closeAll()};
}

// (a value of another shape whose every use is counted)
function wrongShape(counter) {
  const a = [];
  a.length = 4;
  Object.defineProperty(a, 0, {get() { counter.uses++; return 'r'; }, enumerable: true});
  return a;
}
// (another value whose every use is counted)
function withLength(counter) {
  return {get length() { counter.uses++; return 4; }};
}

async function answer(promise) {
  try {
    await promise;
    return 'ok';
  } catch (e) {
    return e.code;
  }
}

// [operation, arguments it takes, the places that are not a path, a
// descriptor's place if it takes one]
const CALLS = [
  ['access', ['/data/f', 0], [1]],
  ['stat', ['/data/f', {}], [1]],
  ['lstat', ['/data/f', {}], [1]],
  ['statfs', ['/data/f', {}], [1]],
  ['readdir', ['/data/d', {}], [1]],
  ['mkdir', ['/data/n', {}], [1]],
  ['rmdir', ['/data/d', {}], [1]],
  ['rm', ['/data/f', {}], [1]],
  ['copyFile', ['/data/f', '/data/g', 0], [2]],
  ['symlink', ['f', '/data/l', 'file'], [2]],
  ['chmod', ['/data/f', 0o644], [1]],
  ['chown', ['/data/f', -1, -1], [1, 2]],
  ['lchown', ['/data/f', -1, -1], [1, 2]],
  ['utimes', ['/data/f', 1, 1], [1, 2]],
  ['lutimes', ['/data/f', 1, 1], [1, 2]],
  ['truncate', ['/data/f', 1], [1]],
  ['open', ['/data/f', 'r', 0o666], [1, 2]],
  ['readFile', ['/data/f', 'r'], [1]],
  ['writeFile', ['/data/w', 'x', 'w', 0o666], [1, 2, 3]],
  ['read', [null, 1, null], [1, 2], 0],
  ['write', [null, 'x', null], [1, 2], 0],
  ['fstat', [null, {}], [1], 0],
  ['ftruncate', [null, 1], [1], 0],
  ['fchmod', [null, 0o644], [1], 0],
  ['fchown', [null, -1, -1], [1, 2], 0],
  ['futimes', [null, 1, 1], [1, 2], 0]
];

// [operation, the arguments before its options, the named fields it uses]
const OPTIONS = [
  ['stat', ['/data/f'], ['bigint']],
  ['lstat', ['/data/f'], ['bigint']],
  ['statfs', ['/data/f'], ['bigint']],
  ['readdir', ['/data/d'], ['withFileTypes', 'recursive']],
  ['mkdir', ['/data/n'], ['recursive', 'mode']],
  ['rmdir', ['/data/d'], ['recursive', 'maxRetries', 'retryDelay']],
  ['rm', ['/data/f'], ['recursive', 'force', 'maxRetries', 'retryDelay']],
  ['fstat', [null], ['bigint'], 0]
];

// (the shape is checked alike in every mode)
for (const mode of ['enforce', 'audit']) describe(`fs-broker 58: every argument is taken by its shape, ${mode}`, function() {
  this.timeout(60000);
  tmp.hooks();
  let t = null;
  let fd;
  beforeEach(async () => {
    t = null;
    t = await setup(mode);
    fd = await t.broker.handle('open', ['/data/f', 'r+', 0o666]);
  });
  afterEach(async () => {
    if (t == null) return;
    try { await t.done(); } finally { tmp.remove(t.base); }
  });

  it('an argument of the wrong shape for its operation is answered EINVAL, and is not used', async () => {
    const wrong = [];
    for (const [op, args, places, fdAt] of CALLS) {
      for (const at of places) {
        const counter = {uses: 0};
        const a = args.slice();
        if (fdAt != null) a[fdAt] = fd;
        a[at] = wrongShape(counter);
        const got = await answer(t.broker.handle(op, a));
        if (got !== 'EINVAL' || counter.uses !== 0) wrong.push(`${op} [${at}]: ${got}, ${counter.uses} used`);
      }
    }
    assert.deepStrictEqual(wrong, []);
    assert.ok(!fs.existsSync(path.join(t.dirs.data, 'w')), 'nothing written');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'hello');
  });

  it('a bigint where an operation takes a plain value is answered EINVAL', async () => {
    const wrong = [];
    for (const [op, args, places, fdAt] of CALLS) {
      for (const at of places) {
        // (a read's and a write's position may be a bigint, as Node takes it)
        if ((op === 'read' || op === 'write') && at === 2) continue;
        const a = args.slice();
        if (fdAt != null) a[fdAt] = fd;
        a[at] = 2n ** 70n;
        const got = await answer(t.broker.handle(op, a));
        if (got !== 'EINVAL') wrong.push(`${op} [${at}]: ${got}`);
      }
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('an options field that is not a plain value is answered EINVAL, and is not used', async () => {
    const wrong = [];
    for (const [op, before, fields, fdAt] of OPTIONS) {
      for (const field of fields) {
        const counter = {uses: 0};
        const a = before.slice();
        if (fdAt != null) a[fdAt] = fd;
        a.push({[field]: wrongShape(counter)});
        const got = await answer(t.broker.handle(op, a));
        if (got !== 'EINVAL' || counter.uses !== 0) wrong.push(`${op} ${field}: ${got}, ${counter.uses} used`);
      }
    }
    assert.deepStrictEqual(wrong, []);
    assert.ok(fs.existsSync(path.join(t.dirs.data, 'd')) && fs.existsSync(path.join(t.dirs.data, 'f')), 'nothing removed');
  });

  it('a write\'s data that is neither bytes nor text is answered EINVAL, and is not used', async () => {
    const wrong = [];
    for (const [op, make] of [['writeFile', (d) => ['/data/w', d, 'w', 0o666]], ['write', (d) => [fd, d, null]]]) {
      for (const [name, value] of [['an object with a length', withLength], ['another value', wrongShape], ['a number', () => 4]]) {
        const counter = {uses: 0};
        const got = await answer(t.broker.handle(op, make(value(counter))));
        if (got !== 'EINVAL' || counter.uses !== 0) wrong.push(`${op} ${name}: ${got}, ${counter.uses} used`);
      }
    }
    assert.deepStrictEqual(wrong, []);
    assert.ok(!fs.existsSync(path.join(t.dirs.data, 'w')), 'nothing written');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'hello');
  });

  it('an argument of the wrong shape is answered naming the call alone', async () => {
    const secret = 'module-text-7f3a';
    // (the call as the operation's own answers name it)
    for (const [op, args, call] of [['open', ['/data/f', [secret]], 'open'], ['writeFile', [`/data/${secret}`, {length: 1}, 'w'], 'open'],
      ['stat', [`/data/${secret}`, {}, secret], 'stat'], ['copyFile', ['/data/f', `/data/${secret}`, {}], 'copyfile'], ['futimes', [fd, {}, 1], 'futime']]) {
      let e = null;
      try { await t.broker.handle(op, args); } catch (err) { e = err; }
      assert.ok(e != null && e.code === 'EINVAL', `${op}: ${e && e.code}`);
      assert.strictEqual(e.message, `EINVAL: invalid argument, ${call}`);
      assert.strictEqual(e.syscall, call, op);
      assert.strictEqual(e.path, undefined, op);
    }
  });

  it('more arguments than an operation takes, or arguments sent in another form, are answered EINVAL', async () => {
    assert.strictEqual(await answer(t.broker.handle('stat', ['/data/f', {}, 1])), 'EINVAL');
    assert.strictEqual(await answer(t.broker.handle('unlink', ['/data/f', 1])), 'EINVAL');
    assert.strictEqual(await answer(t.broker.handle('stat', {0: '/data/f', length: 1})), 'EINVAL');
    assert.strictEqual(await answer(t.broker.handle('stat', '/data/f')), 'EINVAL');
    assert.ok(fs.existsSync(path.join(t.dirs.data, 'f')), 'nothing removed');
  });

  it('the arguments the worker\'s own calls send are served', async () => {
    assert.strictEqual(await answer(t.broker.handle('stat', ['/data/f', {bigint: true}])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('readdir', ['/data', {withFileTypes: true, recursive: false}])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/w', Buffer.from('xy'), 'w', 0o666])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/w2', new Uint8Array([1, 2]), 'w', 0o666])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('write', [fd, new Uint8Array([104]), 0])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('read', [fd, 1, -1n])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('mkdir', ['/data/m/n', {recursive: true, mode: 0o755}])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('rm', ['/data/m', {recursive: true, force: true}])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('stat', ['/data/f'])), 'ok');
    assert.strictEqual(await answer(t.broker.handle('stat', ['/data/f', null])), 'ok');
    // (a view is written as its own bytes, as Node writes it)
    const doubles = new Float64Array([1.5, -2, 1e300]);
    assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/v', doubles, 'w', 0o666])), 'ok');
    assert.deepStrictEqual(fs.readFileSync(path.join(t.dirs.data, 'v')), Buffer.from(doubles.buffer));
    const units = new Uint16Array([0x4142, 0x4344]);
    const view = new DataView(new ArrayBuffer(6), 1, 4);
    view.setUint32(0, 0x45464748);
    assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/u', units.subarray(1), 'w', 0o666])), 'ok');
    assert.deepStrictEqual(fs.readFileSync(path.join(t.dirs.data, 'u')), Buffer.from(units.buffer, 2, 2));
    const vfd = await t.broker.handle('open', ['/data/dv', 'w', 0o666]);
    assert.strictEqual(await answer(t.broker.handle('write', [vfd, view, null])), 'ok');
    assert.deepStrictEqual(fs.readFileSync(path.join(t.dirs.data, 'dv')), Buffer.from('EFGH'));
  });
});

describe('fs-broker 58: over the bridge', function() {
  this.timeout(20000);
  tmp.hooks();
  let h = null;
  beforeEach(async () => {
    h = null;
    const base = fs.realpathSync(tmp.mkdtemp('broker-shapes-'));
    const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
    Object.values(dirs).forEach((d) => fs.mkdirSync(d));
    const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
    await ns.prepare();
    const scheduler = new FsScheduler({globalCap: 3});
    const reports = [];
    const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`),
      schedule: (fn) => scheduler.submit('w1', fn)});
    const bridge = createBridge({broker, scheduler, key: 'w1'});
    const ended = [];
    bridge.setOnViolation((why) => ended.push(why));
    h = {base, dirs, bridge, reports, ended};
  });
  afterEach(async () => {
    if (h == null) return;
    try { await h.bridge.close(); } finally { tmp.remove(h.base); }
  });

  const post = (port, m) => port.postMessage(envelope.wrap(m, envelope.BRIDGE_CAP).envelope);
  async function replies(port, count) {
    const got = [];
    const end = Date.now() + 10000;
    while (got.length < count && Date.now() < end) {
      let msg;
      while ((msg = receiveMessageOnPort(port)) !== undefined) got.push(msg.message);
      await new Promise((r) => setTimeout(r, 10));
    }
    return got;
  }

  it('a write\'s data of the wrong shape, sent by a worker, is answered EINVAL and nothing is written', async () => {
    const port = h.bridge.transfer.asyncPort;
    const data = [];
    data.length = 1024;
    post(port, {id: 1, op: 'writeFile', args: ['/data/w', data, 'w', 0o666]});
    post(port, {id: 2, op: 'stat', args: ['/data']});
    const got = await replies(port, 2);
    assert.deepStrictEqual(got.map((m) => [m.id, m.ok, m.ok ? null : m.error.code]), [[1, false, 'EINVAL'], [2, true, null]], JSON.stringify(got));
    assert.ok(!fs.existsSync(path.join(h.dirs.data, 'w')), 'nothing written');
    assert.deepStrictEqual(h.ended, []);
  });

  it('a call whose id is not a whole number is not served: it is reported, answered EINVAL with no id, and ends the worker', async () => {
    const port = h.bridge.transfer.asyncPort;
    const ids = ['1', 1.5, 2 ** 53, -(2 ** 53), {n: 1}, [1], null, undefined, true, 1n];
    for (const id of ids) post(port, {id, op: 'mkdir', args: ['/data/made']});
    const got = await replies(port, ids.length);
    assert.deepStrictEqual(got.map((m) => [m.id, m.ok, m.error && m.error.code]), ids.map(() => [null, false, 'EINVAL']), util.inspect(got));
    assert.strictEqual(h.ended.length, ids.length, JSON.stringify(h.ended));
    // (reported once: a report is told once for its text)
    assert.deepStrictEqual(h.reports.filter((r) => r.startsWith('message ')), ['message a call whose id is not a whole number'], JSON.stringify(h.reports));
    assert.ok(!fs.existsSync(path.join(h.dirs.data, 'made')), 'nothing made');
  });

  it('a whole-number id is served, and answered with that id', async () => {
    const port = h.bridge.transfer.asyncPort;
    for (const id of [0, 7, 2 ** 53 - 1, -3]) post(port, {id, op: 'stat', args: ['/data']});
    const got = await replies(port, 4);
    assert.deepStrictEqual(got.map((m) => [m.id, m.ok]).sort((x, y) => x[0] - y[0]), [[-3, true], [0, true], [7, true], [2 ** 53 - 1, true]], JSON.stringify(got));
    assert.deepStrictEqual(h.ended, []);
  });
});
