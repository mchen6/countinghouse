const assert = require('assert');
const envelope = require('../../lib/message-envelope');
const fs = require('fs');
const path = require('path');
const {Worker, MessageChannel, receiveMessageOnPort} = require('worker_threads');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {FsScheduler} = require('../../lib/fs-broker/scheduler');
const {createBridge} = require('../../lib/fs-broker/server');
const {mkdtemp} = require('../helpers/test-tmp');

const CLIENT = path.join(__dirname, '..', '..', 'lib', 'fs-broker', 'client.js');

async function harness(opts) {
  opts = opts || {};
  const base = mkdtemp('bridge-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
  await ns.prepare();
  const scheduler = opts.scheduler || new FsScheduler({globalCap: 3});
  const key = opts.key || 'w1';
  const reports = [];
  const broker = new FsBroker({name: 'm', mode: 'audit', namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`),
    schedule: (fn) => scheduler.submit(key, fn), hooks: opts.hooks});
  const bridge = createBridge({broker, scheduler, key, deadlineMs: opts.deadlineMs, maxStuck: opts.maxStuck});
  return {base, dirs, broker, scheduler, bridge, reports,
    run(body) {
      if (this.worker) throw new Error('one run() per harness: a bridge\'s ports can be transferred once');
      const code = `const {workerData, parentPort} = require('worker_threads');
        const client = require(${JSON.stringify(CLIENT)}).createClient(workerData.t, {backstopMs: workerData.backstop || 35000});
        (async () => { ${body} })().then((r) => parentPort.postMessage({ok: true, r}), (e) => parentPort.postMessage({ok: false, e: {code: e.code, message: e.message, path: e.path}}));`;
      const w = new Worker(code, {eval: true, workerData: {t: bridge.transfer, backstop: opts.backstop}, transferList: bridge.transferList});
      this.worker = w;
      return new Promise((resolve, reject) => { w.once('message', resolve); w.once('error', reject); });
    },
    async done() { if (this.worker) await this.worker.terminate(); await bridge.close(); fs.rmSync(base, {recursive: true, force: true}); }
  };
}

// (waits on what a row looks for, bounded at 10 s)
async function until(done) {
  const end = Date.now() + 10000;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

async function repliesUntil(port, wanted) {
  const got = [];
  await until(() => {
    let msg;
    while ((msg = receiveMessageOnPort(port)) !== undefined) got.push(msg.message);
    return got.some(wanted);
  });
  return got;
}

describe('fs-broker 06: the bridge', function() {
  this.timeout(20000);

  it('answers sync and async calls, and rebuilds errors', async () => {
    const h = await harness();
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'a'), 'hello');
      const m = await h.run(`
        const s = client.sync('readFile', ['/data/a', 'r']);
        const a = await client.async('readFile', ['/data/a', 'r']);
        let err = null;
        try { client.sync('stat', ['/data/missing']); } catch (e) { err = {code: e.code, path: e.path, isError: e instanceof Error}; }
        return {s: Buffer.from(s).toString(), a: Buffer.from(a).toString(), err};`);
      assert.deepStrictEqual(m, {ok: true, r: {s: 'hello', a: 'hello', err: {code: 'ENOENT', path: '/data/missing', isError: true}}});
    } finally { await h.done(); }
  });

  it('returns a 16 MB result in one sync call', async () => {
    const h = await harness();
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'big'), Buffer.alloc(16 * 1024 * 1024, 7));
      const m = await h.run(`return Buffer.from(client.sync('readFile', ['/data/big', 'r'])).length;`);
      assert.deepStrictEqual(m, {ok: true, r: 16 * 1024 * 1024});
    } finally { await h.done(); }
  });

  it('a call past the broker deadline gets ETIMEDOUT; the late reply is discarded and the next call in the same worker gets its own', async () => {
    const h = await harness({deadlineMs: 200,
      hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/slow') ? new Promise((r) => setTimeout(r, 400)) : null)}});
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'ok'), 'fine');
      const m = await h.run(`
        let code = null;
        try { client.sync('stat', ['/data/slow']); } catch (e) { code = e.code; }
        await new Promise((r) => setTimeout(r, 400));   // the slow call's late reply lands meanwhile
        let second;
        try { second = Buffer.from(client.sync('readFile', ['/data/ok', 'r'])).toString(); } catch (e) { second = e.code; }
        return {code, second};`);
      assert.deepStrictEqual(m, {ok: true, r: {code: 'ETIMEDOUT', second: 'fine'}});
    } finally { await h.done(); }
  });

  it('refuses a second sync request while one is in flight (a waiting worker cannot send two)', async () => {
    const h = await harness({hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/wait') ? new Promise((r) => setTimeout(r, 300)) : null)}});
    try {
      const port = h.bridge.transfer.syncPort;
      // the wire's envelope (#170), as the client sends it
      const send = (m) => { const w = envelope.wrap(m, envelope.BRIDGE_CAP); port.postMessage(w.envelope, w.transfer); };
      send({id: 1, op: 'stat', args: ['/data/wait']});
      send({id: 2, op: 'stat', args: ['/data']});
      await new Promise((r) => setTimeout(r, 700));
      const got = [];
      let msg;
      while ((msg = receiveMessageOnPort(port)) !== undefined) got.push(msg.message);
      assert.deepStrictEqual(got.find((x) => x.id === 2).error.code, 'EIO', JSON.stringify(got));
      assert.strictEqual(got.find((x) => x.id === 1).error.code, 'ENOENT');
    } finally { await h.done(); }
  });

  it('a second sync call in flight whose operation is not text is answered EIO', async () => {
    const h = await harness({hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/wait') ? new Promise((r) => setTimeout(r, 300)) : null)}});
    try {
      const port = h.bridge.transfer.syncPort;
      const send = (m) => { const w = envelope.wrap(m, envelope.BRIDGE_CAP); port.postMessage(w.envelope, w.transfer); };
      send({id: 1, op: 'stat', args: ['/data/wait']});
      send({id: 2, op: {toString: null}, args: ['/data']});
      const got = await repliesUntil(port, (x) => x.id === 2);
      const second = got.find((x) => x.id === 2);
      assert.ok(second != null, JSON.stringify(got));
      assert.strictEqual(second.error.code, 'EIO');
      assert.strictEqual(second.error.syscall, 'call');
    } finally { await h.done(); }
  });

  it('an operation that is not text, from a worker whose calls are stuck, is answered EIO', async () => {
    const h = await harness({key: 'stuck', deadlineMs: 100, maxStuck: 2,
      hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/hang') ? new Promise(() => {}) : null)}});
    try {
      const port = h.bridge.transfer.asyncPort;
      const send = (m) => { const w = envelope.wrap(m, envelope.BRIDGE_CAP); port.postMessage(w.envelope, w.transfer); };
      send({id: 1, op: 'stat', args: ['/data/hang']});
      send({id: 2, op: 'stat', args: ['/data/hang']});
      await until(() => h.bridge.stuck() === 2);
      assert.strictEqual(h.bridge.stuck(), 2);
      send({id: 3, op: {toString: null}, args: ['/data']});
      const got = await repliesUntil(port, (x) => x.id === 3);
      const third = got.find((x) => x.id === 3);
      assert.ok(third != null, JSON.stringify(got));
      assert.strictEqual(third.error.code, 'EIO');
      assert.strictEqual(third.error.syscall, 'call');
    } finally { await h.done(); }
  });

  it('an answer that can\'t be sent is answered as an i/o error', async () => {
    const h = await harness();
    const handle = h.broker.handle.bind(h.broker);
    h.broker.handle = (op, args, signal) => {
      if (op === 'stat') return Promise.resolve({f: () => {}});
      if (op === 'lstat') return Promise.reject(Object.assign(new Error(`broke at ${h.base}`), {code: 'EIO', path: h.base}));
      return handle(op, args, signal);
    };
    try {
      const m = await h.run(`
        const one = (op) => client.async(op, ['/data']).then(() => null, (e) => ({code: e.code, syscall: e.syscall, message: e.message, path: e.path}));
        return {stat: await one('stat'), lstat: await one('lstat')};`);
      assert.ok(m.ok, JSON.stringify(m));
      for (const op of ['stat', 'lstat']) {
        const got = m.r[op];
        assert.ok(got != null, op);
        assert.strictEqual(got.code, 'EIO', op);
        assert.strictEqual(got.syscall, 'call', op);
        assert.strictEqual(got.path, undefined, op);
        assert.ok(!got.message.includes(h.base), got.message);
      }
    } finally { await h.done(); }
  });

  it('an error made for an operation that is not text names the call by a fixed word', () => {
    const {nodeError} = require('../../lib/fs-broker/errors');
    for (const op of [{toString: null}, 7, ['stat', 'x']]) {
      const e = nodeError('EINVAL', op);
      assert.strictEqual(e.syscall, 'call');
      assert.strictEqual(e.message, 'EINVAL: invalid argument, call');
    }
  });

  // #170: every call is an envelope of bounded bytes
  it('a call that is not an envelope, or is over the cap, is not served: it is reported, answered EINVAL at once, and ends the worker', async () => {
    const h = await harness({});
    const ended = [];
    h.bridge.setOnViolation((why) => ended.push(why));
    try {
      const port = h.bridge.transfer.syncPort;
      port.postMessage({id: 1, op: 'stat', args: ['/data']});
      const big = envelope.wrap({id: 2, op: 'stat', args: ['/data', 'x'.repeat(64)]}, 1e6).envelope;
      port.postMessage({b: big.b.slice(0), f: 'nope'});
      await new Promise((r) => setTimeout(r, 300));
      const got = [];
      let msg;
      while ((msg = receiveMessageOnPort(port)) !== undefined) got.push(msg.message);
      assert.deepStrictEqual(got.map((m) => [m.id, m.ok, m.error.code]), [[null, false, 'EINVAL'], [null, false, 'EINVAL']], JSON.stringify(got));
      assert.ok(h.reports.filter((r) => r.startsWith('message ')).length >= 2, JSON.stringify(h.reports));
      assert.strictEqual(ended.length, 2, JSON.stringify(ended));
    } finally { await h.done(); }
  });

  // (real ports: the client listens with MessagePort's own methods, taken at
  // boot, which a stand-in object is not)
  it('the client refuses a call over the cap EINVAL, before posting it', async () => {
    const {createClient} = require('../../lib/fs-broker/client');
    const {port1, port2} = new MessageChannel();
    try {
      const client = createClient({syncPort: port1, asyncPort: port1, flag: new SharedArrayBuffer(4)});
      assert.throws(() => client.sync('writeFile', ['/data/x', Buffer.alloc(envelope.BRIDGE_CAP + 1), 'w', 0o644]), (e) => e.code === 'EINVAL');
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(receiveMessageOnPort(port2), undefined, 'nothing was posted');
    } finally {
      port1.close();
      port2.close();
    }
  });

  it('a reply with id null (a call the server could not read) fails every async call waiting', async () => {
    const {createClient} = require('../../lib/fs-broker/client');
    const sync = new MessageChannel();
    const {port1, port2} = new MessageChannel();
    try {
      const client = createClient({syncPort: sync.port1, asyncPort: port1, flag: new SharedArrayBuffer(4)});
      const calls = [client.async('stat', ['/data/a']), client.async('stat', ['/data/b'])];
      port2.postMessage({id: null, ok: false, error: {code: 'EINVAL', message: 'EINVAL: invalid argument, bridge'}});
      for (const r of await Promise.allSettled(calls)) assert.strictEqual(r.reason && r.reason.code, 'EINVAL');
    } finally {
      for (const p of [sync.port1, sync.port2, port1, port2]) p.close();
    }
  });

  it('two stuck operations put the worker on EIO, and do not stop another worker', async () => {
    const scheduler = new FsScheduler({globalCap: 3});
    const h = await harness({scheduler, key: 'stuck', deadlineMs: 100, maxStuck: 2,
      hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/hang') ? new Promise(() => {}) : null)}});
    const other = await harness({scheduler, key: 'other'});
    try {
      const m = await h.run(`
        const codes = [];
        for (let i = 0; i < 3; i++) { try { await client.async('stat', ['/data/hang']); } catch (e) { codes.push(e.code); } }
        return codes;`);
      assert.deepStrictEqual(m, {ok: true, r: ['ETIMEDOUT', 'ETIMEDOUT', 'EIO']});
      assert.strictEqual(h.bridge.stuck(), 2);
      fs.writeFileSync(path.join(other.dirs.data, 'x'), 'y');
      const o = await other.run(`return Buffer.from(await client.async('readFile', ['/data/x', 'r'])).toString();`);
      assert.deepStrictEqual(o, {ok: true, r: 'y'});
    } finally { await other.done(); await h.done(); }
  });

  it('counts sync calls in flight for the heartbeat', async () => {
    let release;
    const h = await harness({hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/wait') ? new Promise((r) => { release = r; }) : null)}});
    try {
      const pending = h.run(`try { client.sync('stat', ['/data/wait']); } catch (e) { return e.code; } return 'ok';`);
      // Wait for the call to reach the hook (slow on a loaded machine). Not
      // for syncInFlight() to move: the bridge counts the call on arrival,
      // before the host checks run and the hook assigns `release`.
      for (let waited = 0; typeof release !== 'function' && waited < 10000; waited += 20) await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(h.bridge.syncInFlight(), 1);
      release();
      await pending;
      assert.strictEqual(h.bridge.syncInFlight(), 0);
    } finally { await h.done(); }
  });

  // (a call still waiting for a lock when its deadline passes gives up its
  // place: it never runs later, when the lock frees and nobody is listening)
  it('a call past the deadline while it waits for a lock never runs: answered ETIMEDOUT, nothing made when the lock frees', async () => {
    let release = null;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = await harness({deadlineMs: 200,
      hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/stuck') ? gate : null)}});
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'a'), 'x');
      // (the rename holds the broker's lock alone, stuck at its act; the
      // mkdir waits for that lock)
      const m = await h.run(`
        const first = client.async('rename', ['/data/a', '/data/stuck']).then(() => 'ok', (e) => e.code);
        let code = 'ok';
        try { await client.async('mkdir', ['/data/made']); } catch (e) { code = e.code; }
        return {first: await first, code};`);
      assert.deepStrictEqual(m, {ok: true, r: {first: 'ETIMEDOUT', code: 'ETIMEDOUT'}});
      release();
      await h.broker.idle();
      assert.strictEqual(fs.existsSync(path.join(h.dirs.data, 'made')), false, 'the timed-out call ran when the lock freed');
      assert.strictEqual(fs.existsSync(path.join(h.dirs.data, 'stuck')), true, 'the change that held the lock finished');
    } finally {
      release();
      await h.done();
    }
  });

  it('a worker terminated while waiting ends promptly, and close() releases its descriptors', async () => {
    const h = await harness({hooks: {afterCheck: (syscall, host) => (host.replace(/\\/g, '/').endsWith('/forever') ? new Promise(() => {}) : null)}});
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'f'), 'x');
      h.run(`client.sync('open', ['/data/f', 'r']); client.sync('stat', ['/data/forever']);`);
      await new Promise((r) => setTimeout(r, 300));
      const t0 = Date.now();
      await h.worker.terminate();
      assert.ok(Date.now() - t0 < 2000, `terminate took ${Date.now() - t0} ms`);
      h.worker = null;
      await h.bridge.close();
      assert.strictEqual(h.broker.fds.size, 0);
    } finally { await h.done(); }
  });
});
