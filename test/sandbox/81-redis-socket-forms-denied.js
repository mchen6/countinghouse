'use strict';
// The Redis socket a --redisUrl names is denied to modules in every form that
// names one: the bare path the runtime connects to, and the unix: and
// redis+unix: URLs the start refuses (denied anyway, so a refused form never
// leaves the socket open), their path percent-decoded. The denied set once
// came from the WHATWG parser alone: a bare path, which isn't a URL, denied
// nothing, and a percent-encoded path denied a name no socket has.
// Under audit and enforce alike, a connection to it is refused EACCES and
// reported 'redis', as sandbox 51 asserts at the handle for a set given
// directly.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {inWorker, LOCKDOWN} = require('../helpers/lockdown-worker');

const ROOT = path.join(__dirname, '..', '..');

describe('sandbox 81: the Redis socket a --redisUrl names is denied, in every form', function() {
  this.timeout(60000);
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-81-']);
  // (outside the checkout, which the hardened launch grants read on as countinghouse's installation)
  const outsideTrees = require('../helpers/test-tmp').forFile(['ch-sandbox-81h-'], {base: require('os').tmpdir()});
  const config = require('../../lib/module-sandbox-config');

  // (a folder with a space, which a URL percent-encodes)
  let sock;
  before(function() {
    if (process.platform === 'win32') return this.skip();
    const dir = path.join(trees.mkdtemp('ch-sandbox-81-'), 'my redis');
    fs.mkdirSync(dir);
    sock = path.join(dir, 'r.sock');
  });
  const forms = () => {
    const encoded = sock.split('/').map(encodeURIComponent).join('/');
    return {
      bare: sock,
      unix: `unix://${encoded}`,
      'redis+unix': `redis+unix://${encoded}`,
      // (a query, as a refused form may carry one: the path is what is denied)
      'unix with a query': `unix://${encoded}?db=3`
    };
  };

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a connection to the socket is refused EACCES and reported, whichever form named it`, function() {
      if (process.platform === 'win32') return this.skip();
      for (const [form, redisUrl] of Object.entries(forms())) {
        const denied = config.deniedEndpoints(redisUrl, null);
        assert.ok(denied.socketPaths.includes(sock), `${form}: ${JSON.stringify(denied)}`);
        const r = inWorker(`
          const net = require('net');
          const hits = {sock: 0};
          const server = await new Promise((resolve) => {
            const s = net.createServer((c) => { hits.sock++; c.destroy(); });
            s.listen(${JSON.stringify(sock)}, () => resolve(s));
          });
          const reports = [];
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: ${JSON.stringify(denied)}}, (rule, target) => reports.push(rule + ' ' + target));
          const out = {};
          // (refused where it is asked, a throw, or at the handle, an error)
          out.connect = await new Promise((resolve) => {
            let s;
            try { s = net.connect(${JSON.stringify(sock)}); } catch (e) { return resolve('refused ' + e.code); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          await new Promise((res) => setTimeout(res, 100));
          out.hits = hits;
          out.reports = reports.filter((l) => l.startsWith('redis '));
          await new Promise((res) => server.close(res));
          return out;`);
        const all = `${form}: ${JSON.stringify(r)}`;
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.connect, 'refused EACCES', all);
        assert.strictEqual(r.hits.sock, 0, all);
        assert.ok(r.reports.includes(`redis ${sock}`), all);
      }
    });
  }

  // A socket configured by a path through a link (a /var/run/... that is /run/...) is denied by its real path too,
  // resolved on the main thread when the denied set is built: the denial compares paths as written, so a module
  // connecting by the real path got past it. (Any other path to it is the next rows'.)
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a socket configured through a link is refused by its real path too`, async function() {
      if (process.platform === 'win32') return this.skip();
      const net = require('net');
      const real = path.join(trees.mkdtemp('ch-sandbox-81-'), 'real');
      fs.mkdirSync(real);
      const linked = `${real}-link`;
      fs.symlinkSync(real, linked);
      const realSock = path.join(fs.realpathSync.native(real), 'r.sock');
      // (built before the socket exists: a Redis that makes its socket after the runtime starts)
      const denied = config.deniedEndpoints(path.join(linked, 'r.sock'), null);
      const hits = {sock: 0};
      const server = await new Promise((resolve) => {
        const srv = net.createServer((c) => { hits.sock++; c.destroy(); });
        srv.listen(realSock, () => resolve(srv));
      });
      try {
        assert.ok(denied.socketPaths.includes(path.join(linked, 'r.sock')), `as given: ${JSON.stringify(denied)}`);
        assert.ok(denied.socketPaths.includes(realSock), `by its real path: ${JSON.stringify(denied)}`);
        const r = inWorker(`
          const net = require('net');
          const reports = [];
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: ${JSON.stringify(denied)}}, (rule, target) => reports.push(rule + ' ' + target));
          const out = {};
          out.connect = await new Promise((resolve) => {
            let s;
            try { s = net.connect(${JSON.stringify(realSock)}); } catch (e) { return resolve('refused ' + e.code); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          out.reports = reports.filter((l) => l.startsWith('redis '));
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.connect, 'refused EACCES', all);
        assert.ok(r.reports.includes(`redis ${realSock}`), all);
      } finally {
        await new Promise((res) => server.close(res));
      }
      assert.strictEqual(hits.sock, 0, 'nothing reached the socket');
    });
  }
  // Any other path to the socket -- a link to its folder (one the system has, as /var/run -> /run, or one a module
  // makes) or to the socket itself, a /proc/self/root/... spelling, a hard link -- is refused too. The worker can't
  // tell: before a module connects to a Unix socket path, it asks the main thread, which compares what the kernel
  // reaches (lib/fs-broker/broker.js connectTarget). On Linux the main thread holds the file it checked open, and the
  // connect is made by /proc/self/fd/N, that very file: what the module changes after the check changes nothing.
  // Elsewhere the connect goes by its path, checked just before.
  const LINUX = process.platform === 'linux';
  const PIN = /^\/proc\/self\/fd\/[0-9]+$/;
  describe('the main thread\'s answer to whether a socket path reaches the Redis socket', () => {
    const net = require('net');
    const {createNamespace} = require('../../lib/fs-broker/namespace');
    const FsBrokerMod = require('../../lib/fs-broker/broker');
    const {FsBroker} = FsBrokerMod;
    const brokerFor = async(top, denied, reports, now) => {
      const dirs = {app: path.join(top, 'app'), data: path.join(top, 'data'), tmp: path.join(top, 'tmp')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
      await ns.prepare();
      return new FsBroker({name: 'socket-ask', mode: 'enforce', namespace: ns, cwd: '/app', report: (rule, target) => { if (reports != null) reports.push(`${rule} ${target}`); },
        schedule: async(fn) => fn(), deniedSockets: () => denied, now});
    };
    // (these rows are about the Redis socket, and the paths they ask about are outside the module's folders: an
    // answer that comes marked so, sandbox 99's row, is compared without its mark)
    const unmarked = (a) => {
      if (typeof(a) !== 'string' || !a.startsWith('outside:')) return a;
      return a === 'outside:false' ? false : a.slice('outside:'.length);
    };
    // (a file held for the connect, its number after '#', is let go of as the worker does: connectDone)
    const released = async(b, a) => {
      if (typeof(a) !== 'string' || !a.includes('#')) return a;
      await b.handle('connectDone', [`/proc/self/fd/${a.slice(a.indexOf('#') + 1)}`]);
      const rest = a.slice(0, a.indexOf('#'));
      return rest === 'true' ? true : rest;
    };
    const ask = (b, p) => b.handle('connectTarget', [p]).then((a) => released(b, a)).then(unmarked, (e) => `throws ${e && e.code}`);
    const done = (b, pin) => b.handle('connectDone', [pin]);
    // (the answer that lets a connect go on: a pin on Linux, false elsewhere; a pin is let go at once)
    const goesOn = async(b, p, what) => {
      const a = await ask(b, p);
      if (LINUX) {
        assert.ok(typeof(a) === 'string' && PIN.test(a), `${what}: ${a}`);
        assert.strictEqual(await done(b, a), true, `${what}: its pin let go`);
      } else {
        assert.strictEqual(a, false, what);
      }
    };
    const listenOn = (p, hits, key) => new Promise((resolve) => {
      const srv = net.createServer((c) => { if (hits != null) hits[key]++; c.destroy(); });
      srv.listen(p, () => resolve(srv));
    });
    const connectTo = (p) => new Promise((resolve) => {
      const c = net.connect(p);
      c.on('error', (e) => resolve(e.code));
      c.on('connect', () => { c.destroy(); resolve('connected'); });
    });
    const closeAllOf = async(servers) => { for (const srv of servers) await new Promise((res) => srv.close(res)); };
    // (a connect has resolved before its server's callback may have run: wait, bounded, for the count to arrive)
    const hitsReach = async(hits, key, n) => {
      for (let i = 0; i < 200 && hits[key] < n; i++) await new Promise((res) => setImmediate(res));
    };

    it('another path to the socket is refused; another socket, a plain file, nothing there, go on as the connect would', async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const real = path.join(top, 'run');
      fs.mkdirSync(real);
      const sock = path.join(fs.realpathSync.native(real), 'r.sock');
      const other = path.join(top, 'other.sock');
      const servers = [await listenOn(sock), await listenOn(other)];
      try {
        fs.symlinkSync(real, path.join(top, 'var-run'));
        fs.symlinkSync(sock, path.join(top, 'to-sock'));
        fs.writeFileSync(path.join(top, 'plain'), '');
        const yes = {itself: sock, 'a link to its folder': path.join(top, 'var-run', 'r.sock'), 'a link to it': path.join(top, 'to-sock')};
        if (LINUX) yes['/proc/self/root'] = `/proc/self/root${sock}`;
        try {
          fs.linkSync(sock, path.join(top, 'hard.sock'));
          yes['a hard link'] = path.join(top, 'hard.sock');
        } catch (e) { /* a system that refuses a hard link to the socket (protected_hardlinks): nothing to test */ }
        // (a process with no permission model -- process.permission undefined -- looks at every path)
        assert.strictEqual(process.permission, undefined, 'this row runs without the permission model');
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths);
        for (const [way, p] of Object.entries(yes)) assert.strictEqual(await ask(b, p), true, way);
        await goesOn(b, other, 'another socket');
        await goesOn(b, path.join(top, 'plain'), 'a plain file');
        assert.strictEqual(await ask(b, path.join(top, 'none.sock')), LINUX ? 'ENOENT' : false, 'nothing there');
        assert.strictEqual(await ask(b, path.join(top, 'plain', 'r.sock')), LINUX ? 'ENOTDIR' : false, 'under a file');
        assert.strictEqual(await ask(b, 'run/r.sock'), 'throws EINVAL', 'a relative path');
        assert.strictEqual(await ask(b, ''), 'throws EINVAL', 'an empty path');
        assert.strictEqual(b.pins.size, 0, 'a pin was kept');
        // (no Redis socket denied: asked all the same, and the connect goes on, by a pin on Linux)
        const none = await brokerFor(trees.mkdtemp('ch-sandbox-81-'), []);
        await goesOn(none, sock, 'nothing denied');
        assert.strictEqual(none.pins.size, 0, 'a pin was kept');
      } finally {
        await closeAllOf(servers);
      }
    });

    it('while there\'s no socket there, a path that leads to where it will be made never connects', async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const real = path.join(top, 'run');
      fs.mkdirSync(real);
      const sock = path.join(fs.realpathSync.native(real), 'r.sock');
      fs.symlinkSync(real, path.join(top, 'var-run'));
      fs.symlinkSync(sock, path.join(top, 'to-sock'));
      const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths);
      // (Linux: no file there now, so no connect is made -- the socket made later is a file no pin holds; elsewhere:
      // matched by where the path leads)
      const leads = LINUX ? 'ENOENT' : true;
      assert.strictEqual(await ask(b, path.join(top, 'var-run', 'r.sock')), leads, 'a link to its folder');
      assert.strictEqual(await ask(b, path.join(top, 'to-sock')), leads, 'a link to where it will be');
      assert.strictEqual(await ask(b, path.join(top, 'var-run', 'other.sock')), LINUX ? 'ENOENT' : false, 'another name in its folder');
    });

    it('a path it can\'t look at is refused', async function() {
      if (process.platform === 'win32' || (typeof(process.getuid) === 'function' && process.getuid() === 0)) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const shut = path.join(top, 'shut');
      fs.mkdirSync(shut);
      fs.chmodSync(shut, 0o000);
      try {
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths);
        assert.strictEqual(await ask(b, path.join(shut, 'x.sock')), 'unchecked');
      } finally {
        fs.chmodSync(shut, 0o700);
      }
    });

    // (outside Linux, the path check: a denied socket it can't look at, or a target, refuses -- never falls back to
    // comparing paths, which a hard link escapes)
    it('the path check refuses when it can\'t look at a denied socket or the target', async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const target = path.join(top, 'hard.sock');
      const failing = (bad) => async(p) => {
        if (p === bad) throw Object.assign(new Error('cannot look'), {code: 'EACCES'});
        return null;
      };
      assert.strictEqual(await FsBrokerMod.socketIsDenied(target, [sock], failing(sock)), 'unchecked', 'the denied socket');
      assert.strictEqual(await FsBrokerMod.socketIsDenied(target, [sock], failing(target)), 'unchecked', 'the target');
    });

    // (the path check, which every system but Linux runs, run here directly on every system that has it: another
    // path to the socket is it, another socket or a missing path isn't, and before the socket exists a path that
    // leads to where it will be made is it)
    it('the path check: another path to the socket is it; another socket, nothing there, are not', async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const real = path.join(top, 'run');
      fs.mkdirSync(real);
      const sock = path.join(fs.realpathSync.native(real), 'r.sock');
      const other = path.join(top, 'other.sock');
      fs.symlinkSync(real, path.join(top, 'var-run'));
      fs.symlinkSync(sock, path.join(top, 'to-sock'));
      const denied = config.deniedEndpoints(sock, null).socketPaths;
      // (not there yet: matched by where the path leads)
      assert.strictEqual(await FsBrokerMod.socketIsDenied(path.join(top, 'var-run', 'r.sock'), denied), true, 'a link to its folder, before it exists');
      assert.strictEqual(await FsBrokerMod.socketIsDenied(path.join(top, 'var-run', 'x.sock'), denied), false, 'another name in its folder');
      const servers = [await listenOn(sock), await listenOn(other)];
      try {
        const yes = {itself: sock, 'a link to its folder': path.join(top, 'var-run', 'r.sock'), 'a link to it': path.join(top, 'to-sock')};
        try {
          fs.linkSync(sock, path.join(top, 'hard.sock'));
          yes['a hard link'] = path.join(top, 'hard.sock');
        } catch (e) { /* a system that refuses a hard link to the socket (protected_hardlinks): nothing to test */ }
        for (const [way, p] of Object.entries(yes)) assert.strictEqual(await FsBrokerMod.socketIsDenied(p, denied), true, way);
        assert.strictEqual(await FsBrokerMod.socketIsDenied(other, denied), false, 'another socket');
        assert.strictEqual(await FsBrokerMod.socketIsDenied(path.join(top, 'none.sock'), denied), false, 'nothing there');
      } finally {
        await closeAllOf(servers);
      }
    });

    // (Linux: the pin is what the connect lands on, whatever the path becomes after the check)
    it('a link repointed at the socket after the check still connects to the file checked', async function() {
      if (!LINUX) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const other = path.join(top, 'other.sock');
      const hits = {sock: 0, other: 0};
      const servers = [await listenOn(sock, hits, 'sock'), await listenOn(other, hits, 'other')];
      try {
        const flip = path.join(top, 'flip.sock');
        fs.symlinkSync(other, flip);
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths);
        // (connected as the worker would on the answer: by the pin, or on false by the path as given)
        const a = await ask(b, flip);
        assert.ok(a === false || (typeof(a) === 'string' && PIN.test(a)), String(a));
        fs.unlinkSync(flip);
        fs.symlinkSync(sock, flip);
        assert.strictEqual(await connectTo(a === false ? flip : a), 'connected');
        if (a !== false) assert.strictEqual(await done(b, a), true);
        await hitsReach(hits, 'other', 1);
        assert.deepStrictEqual(hits, {sock: 0, other: 1});
        // (and asked again, the path is refused: it reaches the socket now)
        assert.strictEqual(await ask(b, flip), true);
      } finally {
        await closeAllOf(servers);
      }
    });

    // (a /proc/self/fd/N the module names itself: the main thread opens what it reaches and checks it as any path --
    // the runtime's own connection to Redis is no file a socket is bound to, and another connect's pin reaches only
    // the file that connect was checked against)
    it('a /proc/self/fd path of the runtime\'s own Redis connection, or of another connect\'s pin, never reaches the socket', async function() {
      if (!LINUX) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const other = path.join(top, 'other.sock');
      const hits = {sock: 0, other: 0};
      // (the stand-in for Redis keeps its connections open, as Redis does: the runtime's own one stays up)
      const kept = [];
      const redis = await new Promise((resolve) => {
        const srv = net.createServer((c) => { hits.sock++; kept.push(c); c.on('error', () => {}); });
        srv.listen(sock, () => resolve(srv));
      });
      const servers = [redis, await listenOn(other, hits, 'other')];
      const own = net.connect(sock);
      try {
        await new Promise((resolve, reject) => { own.once('connect', resolve); own.once('error', reject); });
        await hitsReach(hits, 'sock', 1);
        assert.strictEqual(hits.sock, 1);
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths);
        const viaOwn = await ask(b, `/proc/self/fd/${own._handle.fd}`);
        // (refused as a check not made: a connection's /proc/self/fd entry has no real path)
        assert.strictEqual(viaOwn, 'unchecked');
        const pin = await ask(b, other);
        const viaPin = await ask(b, pin);
        assert.ok(PIN.test(viaPin), String(viaPin));
        assert.strictEqual(await connectTo(viaPin), 'connected');
        await done(b, viaPin);
        await done(b, pin);
        await hitsReach(hits, 'other', 1);
        assert.deepStrictEqual(hits, {sock: 1, other: 1});
      } finally {
        own.destroy();
        for (const c of kept) c.destroy();
        await closeAllOf(servers);
      }
    });

    // (Linux: the pins a worker holds are capped: past the cap a connect is refused, and reported, never made
    // unpinned; its pins go when it says so, or when its broker closes)
    it('past the cap a connect is refused and reported; the broker\'s close lets go of every pin', async function() {
      if (!LINUX) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const other = path.join(top, 'other.sock');
      const servers = [await listenOn(other)];
      const reports = [];
      try {
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths, reports);
        const pins = [];
        for (;;) {
          const a = await ask(b, other);
          if (a === 'unchecked') break;
          assert.ok(PIN.test(a), String(a));
          pins.push(a);
          assert.ok(pins.length <= 64, 'no cap');
        }
        assert.ok(pins.length > 0);
        assert.strictEqual(pins.length, FsBrokerMod.MAX_PINS);
        // (the worker reports the refusal: 'connect-check', the worker contract's row)
        assert.deepStrictEqual(reports, []);
        const fds = pins.map((p) => Number(p.slice('/proc/self/fd/'.length)));
        assert.strictEqual(await done(b, pins[0]), true);
        assert.ok(PIN.test(await ask(b, other)), 'a pin let go makes room');
        assert.strictEqual(await done(b, '/proc/self/fd/999999'), false, 'not a pin of this broker');
        await b.closeAll();
        assert.strictEqual(b.pins.size, 0);
        for (const fd of fds.slice(1)) assert.throws(() => fs.fstatSync(fd), /EBADF/, `pin ${fd} still open`);
      } finally {
        await closeAllOf(servers);
      }
    });

    // (Linux: a pin no worker can still use -- its check finished after the worker stopped waiting for it, as an open
    // held by a stalled mount does -- is closed at the next check, so such pins never fill the cap)
    it('a pin older than any worker waits for is closed at the next check, and never counts toward the cap', async function() {
      if (!LINUX) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const other = path.join(top, 'other.sock');
      const servers = [await listenOn(other)];
      let clock = 1000000;
      try {
        const b = await brokerFor(top, config.deniedEndpoints(sock, null).socketPaths, null, () => clock);
        const left = [];
        for (let i = 0; i < FsBrokerMod.MAX_PINS; i++) {
          const a = await ask(b, other);
          assert.ok(PIN.test(a), String(a));
          left.push(Number(a.slice('/proc/self/fd/'.length)));
        }
        assert.strictEqual(await ask(b, other), 'unchecked', 'the cap is reached');
        // (no worker collected them: past the wait of any worker's check, the next check closes them)
        clock += 40001;
        const fresh = await ask(b, other);
        assert.ok(PIN.test(fresh), `room made: ${fresh}`);
        assert.strictEqual(b.pins.size, 1);
        const freshFd = Number(fresh.slice('/proc/self/fd/'.length));
        for (const fd of left) if (fd !== freshFd) assert.throws(() => fs.fstatSync(fd), /EBADF/, `pin ${fd} still open`);
        // (a pin within that age is kept)
        clock += 40000;
        assert.ok(PIN.test(await ask(b, other)));
        assert.strictEqual(b.pins.size, 2);
        await b.closeAll();
      } finally {
        await closeAllOf(servers);
      }
    });

    // Under --hardened the whole process runs under Node's permission model, granted by the hardened launch's own
    // flags (permissionFlags): read on the module folders and, while Redis is on a Unix socket, on that socket's
    // file by the path given and the path it resolves to. So a module's socket in its data folder is checked and
    // connects; a socket outside the grants can't be looked at, and the answer is a check not made ('unchecked':
    // refused EACCES, reported connect-check, as the worker row asserts); the Redis socket, by any path, is
    // refused. A path outside the grants is never tried: on Node 22.16 a refused fs promise call also raises an
    // uncaught ERR_ACCESS_DENIED, which would reach the operator's log at each connect.
    const hardened = require('../../lib/hardened-launch');
    for (const mode of ['audit', 'enforce']) {
      it(`${mode}, under the hardened launch's grants: the module's own socket connects; one outside them, and the Redis socket by any path, are refused`, async function() {
        if (!LINUX) return this.skip();
        const top = outsideTrees.mkdtemp('ch-sandbox-81h-');
        const dirs = {m: path.join(top, 'modules'), d: path.join(top, 'data'), run: path.join(top, 'run'), out: path.join(top, 'outside'),
          decl: path.join(top, 'declared')};
        Object.values(dirs).forEach((d) => fs.mkdirSync(d));
        const ns = {app: path.join(dirs.m, 'probe'), data: path.join(dirs.d, 'probe'), tmp: path.join(dirs.d, 'probe-tmp')};
        Object.values(ns).forEach((d) => fs.mkdirSync(d));
        const sock = path.join(dirs.run, 'r.sock');
        const own = path.join(ns.data, 'own.sock');
        const other = path.join(dirs.out, 'other.sock');
        const db = path.join(dirs.decl, 'db.sock');
        const servers = [await listenOn(sock), await listenOn(own), await listenOn(other), await listenOn(db)];
        fs.symlinkSync(sock, path.join(dirs.out, 'to-redis'));
        fs.symlinkSync(sock, path.join(ns.data, 'to-redis'));
        const flags = hardened.permissionFlags({modulePath: dirs.m, moduleDataPath: dirs.d, debug: true, redisUrl: sock}, ROOT, top);
        const ROOT_LIB = path.join(ROOT, 'lib');
        const script = `
          const out = {uncaught: [], answers: {}};
          process.on('uncaughtException', (e) => { out.uncaught.push(e && e.code); });
          const path = require('path');
          const {Worker} = require('worker_threads');
          const {createNamespace} = require(${JSON.stringify(path.join(ROOT_LIB, 'fs-broker', 'namespace'))});
          const {FsBroker} = require(${JSON.stringify(path.join(ROOT_LIB, 'fs-broker', 'broker'))});
          const config = require(${JSON.stringify(path.join(ROOT_LIB, 'module-sandbox-config'))});
          const connectIn = (p) => new Promise((resolve) => {
            const w = new Worker("const c = require('net').connect(require('worker_threads').workerData);" +
              "c.on('connect', () => { c.destroy(); require('worker_threads').parentPort.postMessage('connected'); });" +
              "c.on('error', (e) => require('worker_threads').parentPort.postMessage('refused ' + e.code));", {eval: true, workerData: p});
            w.once('message', (m) => { resolve(m); w.terminate(); });
            w.once('error', (e) => resolve('worker ' + (e.code || e.message)));
          });
          (async() => {
            const denied = config.deniedEndpoints(${JSON.stringify(sock)}, null).socketPaths;
            const n = createNamespace({moduleRoot: ${JSON.stringify(ns.app)}, dataDir: ${JSON.stringify(ns.data)}, tmpDir: ${JSON.stringify(ns.tmp)}, declared: [], protectedPaths: []});
            await n.prepare();
            const b = new FsBroker({name: 'probe', mode: ${JSON.stringify(mode)}, namespace: n, cwd: '/app', report: () => {}, schedule: async(fn) => fn(), deniedSockets: () => denied});
            const targets = ${JSON.stringify({own, outside: other, redis: sock, 'redis by a link outside': path.join(dirs.out, 'to-redis'),
              'redis by a link in the data folder': path.join(ns.data, 'to-redis'), 'redis by /proc/self/root': `/proc/self/root${sock}`})};
            for (const [name, p] of Object.entries(targets)) {
              let a = await b.handle('connectTarget', [p]).then((v) => v, (e) => 'throws ' + (e && e.code));
              // (a file held for the connect, its number after '#', let go of as the worker does)
              if (typeof(a) === 'string' && a.includes('#')) {
                await b.handle('connectDone', ['/proc/self/fd/' + a.slice(a.indexOf('#') + 1)]);
                a = a.slice(0, a.indexOf('#'));
                if (a === 'true') a = true;
              }
              out.answers[name] = a;
              if (typeof(a) === 'string' && a.startsWith('/proc/self/fd/')) {
                out.answers[name + ': the connect by its pin'] = await connectIn(a);
                await b.handle('connectDone', [a]);
              }
            }
            await b.closeAll();
            // (a denied socket the main thread may not look at -- the Redis socket's link repointed after the start, so
            // the path it now resolves to isn't granted: no check is made, and none is tried)
            const moved = new FsBroker({name: 'probe', mode: ${JSON.stringify(mode)}, namespace: n, cwd: '/app', report: () => {}, schedule: async(fn) => fn(),
              deniedSockets: () => denied.concat([${JSON.stringify(other)}])});
            out.answers['own, a denied socket not granted'] = await moved.handle('connectTarget', [${JSON.stringify(own)}]).then((v) => String(v).split('#')[0], (e) => 'throws ' + (e && e.code));
            await moved.closeAll();
            // (22.16's uncaught error comes a turn or more after the refused call: give it time to arrive)
            await new Promise((res) => setTimeout(res, 300));
            out.uncaughtByTheChecks = out.uncaught.slice();
            // (a folder the module declares, read-only, outside the grants: a module's declaration grants the main
            // thread nothing, so a socket in it can't be checked either)
            const d = createNamespace({moduleRoot: ${JSON.stringify(ns.app)}, dataDir: ${JSON.stringify(ns.data)}, tmpDir: ${JSON.stringify(ns.tmp)},
              declared: [{path: ${JSON.stringify(dirs.decl)}, access: 'r'}], protectedPaths: []});
            out.declaredPrepare = await d.prepare().then(() => 'ok', (e) => 'refused ' + (e && (e.code || e.message)));
            const bd = new FsBroker({name: 'probe', mode: ${JSON.stringify(mode)}, namespace: d, cwd: '/app', report: () => {}, schedule: async(fn) => fn(), deniedSockets: () => denied});
            out.answers['in a declared folder'] = await bd.handle('connectTarget', [${JSON.stringify(db)}]).then((v) => String(v).split('#')[0], (e) => 'throws ' + (e && e.code));
            await bd.closeAll();
            process.stdout.write(JSON.stringify(out));
          })().catch((e) => { process.stdout.write(JSON.stringify({failed: String(e && e.stack)})); });`;
        try {
          const got = await new Promise((resolve) => {
            require('child_process').execFile(process.execPath, flags.concat(['-e', script]), {timeout: 30000, killSignal: 'SIGKILL'},
              (err, stdout, stderr) => resolve({err, stdout, stderr}));
          });
          let r;
          try { r = JSON.parse(got.stdout); } catch (e) { assert.fail(`no answer: ${got.err} ${got.stdout} ${got.stderr}`); }
          const all = JSON.stringify(r);
          assert.strictEqual(r.failed, undefined, all);
          // (the checks raise none; the walk of a declared folder outside the grants, at its namespace's start, is
          // not the checks' and raises one on Node 22.16)
          assert.deepStrictEqual(r.uncaughtByTheChecks, [], `no uncaught error: ${all}`);
          assert.ok(PIN.test(r.answers.own), `the module's own socket is checked: ${all}`);
          assert.strictEqual(r.answers['own: the connect by its pin'], 'connected', all);
          assert.strictEqual(r.answers.outside, 'unchecked', `outside the grants: ${all}`);
          assert.strictEqual(r.answers['own, a denied socket not granted'], 'unchecked', all);
          for (const way of ['redis', 'redis by a link in the data folder']) assert.strictEqual(r.answers[way], true, `${way}: ${all}`);
          for (const way of ['redis by a link outside', 'redis by /proc/self/root']) assert.strictEqual(r.answers[way], 'unchecked', `${way}: ${all}`);
          assert.strictEqual(r.answers['in a declared folder'], 'unchecked', `declaring the folder grants nothing: ${all}`);
        } finally {
          await closeAllOf(servers);
        }
      });
    }

    // (the hardened launch grants read on the Redis socket's file, by the path given and the path it resolves to,
    // only while Redis is on a Unix socket; write never; over TCP nothing)
    it('the hardened launch grants read on the Redis socket\'s file, and only while Redis is on one', function() {
      if (process.platform === 'win32') return this.skip();
      // (outside the checkout: a grant inside the installation's is dropped)
      const top = outsideTrees.mkdtemp('ch-sandbox-81h-');
      const real = path.join(top, 'run');
      fs.mkdirSync(real);
      fs.symlinkSync(real, path.join(top, 'var-run'));
      const given = path.join(top, 'var-run', 'r.sock');
      const resolved = path.join(fs.realpathSync.native(real), 'r.sock');
      const base = {modulePath: path.join(top, 'm'), moduleDataPath: path.join(top, 'd'), debug: true};
      const onSocket = hardened.permissionFlags(Object.assign({}, base, {redisUrl: given}), ROOT, top);
      for (const p of [given, resolved]) {
        assert.ok(onSocket.includes(`--allow-fs-read=${p}`), `read on ${p}: ${onSocket.join(' ')}`);
        assert.ok(!onSocket.includes(`--allow-fs-write=${p}`), `no write on ${p}`);
      }
      const tcp = hardened.permissionFlags(Object.assign({}, base, {redisUrl: 'redis://127.0.0.1:6379'}), ROOT, top);
      assert.deepStrictEqual(tcp.filter((f) => !onSocket.includes(f)), [], 'over TCP, no grant of its own');
      assert.deepStrictEqual(onSocket.filter((f) => !tcp.includes(f)).sort(), [`--allow-fs-read=${given}`, `--allow-fs-read=${resolved}`].sort());
    });

    // (a module can't close the descriptor the main thread holds: a number its fs didn't hand out goes to the broker,
    // which doesn't know it)
    it('a module\'s close of the main thread\'s descriptor is EBADF, and the descriptor stays open', async function() {
      if (!LINUX) return this.skip();
      const {runBrokered} = require('../helpers/brokered-worker');
      const top = trees.mkdtemp('ch-sandbox-81-');
      const held = fs.openSync(top, 0o10000000);
      try {
        const script = path.join(top, 'close-it.js');
        fs.writeFileSync(script, `module.exports = (fs, root, ctx) => {
          const out = {};
          try { fs.closeSync(ctx.extra.fd); out.sync = 'closed'; } catch (e) { out.sync = e.code; }
          return new Promise((resolve) => fs.close(ctx.extra.fd, (e) => { out.cb = e ? e.code : 'closed'; resolve(out); }));
        };`);
        const m = await runBrokered(script, {mode: 'enforce', extra: {fd: held}});
        assert.ok(m.ok, JSON.stringify(m));
        assert.deepStrictEqual(m.r, {sync: 'EBADF', cb: 'EBADF'});
        assert.ok(fs.fstatSync(held).isDirectory(), 'the descriptor was closed');
      } finally {
        fs.closeSync(held);
      }
    });
  });

  // (the worker: it asks about every Unix socket path a module connects to, a Redis socket denied or not, by the
  // path resolved, once for each connect; it connects by the path as given on no, by a pin on a pin, then lets the
  // pin go however the connect ended; answers a code as the connect would; and refuses on anything else -- yes, a
  // throw (no answer), anything else, no one to ask. An abstract name isn't asked.)
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: the worker connects only as the main thread answers, and asks about every path, a socket denied or not`, async function() {
      if (process.platform === 'win32') return this.skip();
      const net = require('net');
      const top = trees.mkdtemp('ch-sandbox-81-');
      const sock = path.join(top, 'r.sock');
      const other = path.join(top, 'other.sock');
      const flip = path.join(top, 'flip.sock');
      fs.symlinkSync(other, flip);
      const hits = {sock: 0, other: 0};
      const servers = [];
      for (const [p, key] of [[sock, 'sock'], [other, 'other']]) {
        servers.push(await new Promise((resolve) => {
          const srv = net.createServer((c) => { hits[key]++; c.destroy(); });
          srv.listen(p, () => resolve(srv));
        }));
      }
      const run = (denied, asker, extra) => inWorker(`
        const net = require('net');
        const fs = require('fs');
        const reports = [];
        const asked = [];
        const released = [];
        let answer = null;
        let pinned = null;
        const answers = {no: () => false, yes: () => true, throws: () => { throw new Error('no answer'); }, maybe: () => 'maybe',
          unchecked: () => 'unchecked',
          ENOENT: () => 'ENOENT', '/proc/self/fd/': () => '/proc/self/fd/',
          // (a pin: the file checked held open, the path then repointed at the socket, as a module would)
          pin: (p) => {
            pinned = fs.openSync(p, 0o10000000);
            fs.unlinkSync(p);
            fs.symlinkSync(${JSON.stringify(sock)}, p);
            return '/proc/self/fd/' + pinned;
          }};
        ${extra || ''}
        require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
          denied: ${JSON.stringify(denied)}}, (rule, target) => reports.push(rule + ' ' + target),
          {connectTarget: ${asker ? '(p) => { asked.push(p); return answers[answer](p); }' : 'null'},
           connectDone: (pin) => { released.push(pin); if (pinned != null) { fs.closeSync(pinned); pinned = null; } }});
        const connect = (p) => new Promise((resolve) => {
          let s;
          try { s = net.connect(p); } catch (e) { return resolve('threw ' + (e.code || e.message)); }
          s.on('error', (e) => resolve('refused ' + e.code));
          s.on('connect', () => { s.destroy(); resolve('connected'); });
        });
        const out = {};
        // (a pin only on Linux: elsewhere 0o10000000 is another flag, O_SYMLINK on macOS, and there is no /proc)
        for (const a of ['no', 'yes', 'throws', 'maybe', 'unchecked', 'ENOENT', '/proc/self/fd/'].concat(${LINUX} ? ['pin'] : [])) {
          answer = a;
          out[a] = await connect(a === 'pin' ? ${JSON.stringify(flip)} : ${JSON.stringify(other)});
        }
        ${LINUX ? "out.abstract = await connect('\\0ch-sandbox-81-abstract');" : ''}
        out.asked = asked.length;
        out.released = released;
        out.reports = reports.filter((l) => l.startsWith('redis ')).length;
        out.checks = reports.filter((l) => l.startsWith('connect-check ')).length;
        return out;`);
      try {
        const denied = config.deniedEndpoints(sock, null);
        const r = run(denied, true);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.no, 'connected', all);
        for (const a of ['yes', 'throws', 'maybe', 'unchecked', '/proc/self/fd/']) assert.strictEqual(r[a], 'refused EACCES', `${a}: ${all}`);
        assert.strictEqual(r.ENOENT, 'refused ENOENT', all);
        assert.strictEqual(r.asked, LINUX ? 8 : 7, `one question a connect, the abstract name not asked: ${all}`);
        if (LINUX) {
          assert.strictEqual(r.pin, 'connected', all);
          assert.strictEqual(r.released.length, 1, all);
          assert.ok(PIN.test(r.released[0]), all);
        }
        // (each refusal reported, one line for one rule and path, as every report is: the socket as 'redis', a check
        // not made as 'connect-check')
        assert.strictEqual(r.reports, 1, all);
        assert.strictEqual(r.checks, 1, all);
        for (let i = 0; i < 200 && hits.other < (LINUX ? 2 : 1); i++) await new Promise((res) => setImmediate(res));
        assert.deepStrictEqual(hits, {sock: 0, other: LINUX ? 2 : 1}, 'the pin\'s connect landed on the file checked');
        if (LINUX) {
          // (a connect that throws inside the guard still lets its pin go)
          fs.unlinkSync(flip);
          fs.symlinkSync(other, flip);
          const thrown = run(denied, true, `const {Pipe} = process.binding('pipe_wrap');
            Pipe.prototype.connect = function() { throw Object.assign(new Error('the connect threw'), {code: 'TEST_THROW'}); };`);
          assert.strictEqual(thrown.pin, 'threw TEST_THROW', JSON.stringify(thrown));
          assert.strictEqual(thrown.released.length, 1, `the pin was let go: ${JSON.stringify(thrown)}`);
        }
        const none = run(denied, false);
        for (const a of LINUX ? ['no', 'pin'] : ['no']) assert.strictEqual(none[a], 'refused EACCES', `no one to ask, ${a}: ${JSON.stringify(none)}`);
        assert.strictEqual(none.reports, 0, JSON.stringify(none));
        assert.strictEqual(none.checks, LINUX ? 2 : 1, `no one to ask: a check not made, one line for each of its paths: ${JSON.stringify(none)}`);
        if (LINUX) {
          fs.unlinkSync(flip);
          fs.symlinkSync(other, flip);
        }
        // (no socket denied: asked all the same, and answered as above)
        const nothing = run(config.deniedEndpoints(null, null), true);
        assert.strictEqual(nothing.thrown, undefined, JSON.stringify(nothing));
        assert.strictEqual(nothing.asked, LINUX ? 8 : 7, `no socket denied, still asked: ${JSON.stringify(nothing)}`);
        assert.strictEqual(nothing.no, 'connected', JSON.stringify(nothing));
        for (const a of ['yes', 'throws', 'maybe', 'unchecked', '/proc/self/fd/']) assert.strictEqual(nothing[a], 'refused EACCES', `no socket denied, ${a}: ${JSON.stringify(nothing)}`);
        assert.strictEqual(nothing.ENOENT, 'refused ENOENT', JSON.stringify(nothing));
        if (LINUX) assert.strictEqual(nothing.pin, 'connected', JSON.stringify(nothing));
      } finally {
        for (const srv of servers) await new Promise((res) => srv.close(res));
      }
    });
  }

  // End to end: a server whose --redisUrl is a Unix socket (here a stand-in that passes the runtime's own connection
  // on to the test's Redis), and a module that connects to it through a link to its folder, as /var/run is to /run:
  // refused EACCES and logged, as by the socket's own path; another socket connects.
  // (a '..' after a link: the kernel takes the link first, then '..' from where it led -- so the path the worker asks
  // about is the one the connect resolves, not one with '..' taken as text. Here the main thread's answer is the
  // kernel's own -- the socket's file or not, by what the path reaches -- and no pin, as outside Linux: asked about
  // a '..' taken as text, it answers no, and the connect by the path as given reaches the socket)
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a '..' after a link is asked about as the connect resolves it`, async function() {
      if (process.platform === 'win32') return this.skip();
      const net = require('net');
      const top = trees.mkdtemp('ch-sandbox-81-');
      const run = path.join(top, 'run');
      fs.mkdirSync(path.join(run, 'sub'), {recursive: true});
      fs.mkdirSync(path.join(top, 'm'));
      const sock = path.join(fs.realpathSync.native(run), 'r.sock');
      fs.symlinkSync(path.join(run, 'sub'), path.join(top, 'm', 'lnk'));
      let hits = 0;
      const srv = await new Promise((resolve) => {
        const s = net.createServer((c) => { hits++; c.destroy(); });
        s.listen(sock, () => resolve(s));
      });
      try {
        const where = `${path.join(top, 'm', 'lnk')}/../r.sock`;
        const r = inWorker(`
          const net = require('net');
          const fs = require('fs');
          const asked = [];
          const same = (p) => {
            try {
              const a = fs.statSync(p);
              const b = fs.statSync(${JSON.stringify(sock)});
              return a.dev === b.dev && a.ino === b.ino;
            } catch (e) { return false; }
          };
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: ${JSON.stringify(config.deniedEndpoints(sock, null))}}, () => {},
            {connectTarget: (p) => { asked.push(p); return same(p); }, connectDone: () => {}});
          const out = await new Promise((resolve) => {
            let s;
            try { s = net.connect(${JSON.stringify(where)}); } catch (e) { return resolve('threw ' + (e.code || e.message)); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          return {out, asked};`);
        assert.strictEqual(r.thrown, undefined, JSON.stringify(r));
        assert.strictEqual(r.out, 'refused EACCES', JSON.stringify(r));
        assert.deepStrictEqual(r.asked, [where]);
        assert.strictEqual(hits, 0, 'the socket was reached');
      } finally {
        await new Promise((res) => srv.close(res));
      }
    });
  }

  describe('a module, through a link to the Redis socket\'s folder', () => {
    const net = require('net');
    const {startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
    const {testPort, redisUrlFor} = require('../helpers/test-env');
    const {toolOutput} = require('../helpers/tool-result');
    const ADMIN = 'redis-socket-admin-key';
    const FIXTURE = path.join(__dirname, '..', 'fixtures', 'deny-probe');
    const tool = 'deny_probe_probeservice_httpsocket';
    const escape = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    for (const [mode, port] of [['audit', testPort(9857)], ['enforce', testPort(9858)]]) {
      it(`${mode}: is refused EACCES and logged; another socket connects`, async function() {
        if (process.platform === 'win32') return this.skip();
        const redisAt = new URL(redisUrlFor());
        // (a socket path carries no password: a Redis that needs one can't stand behind it)
        // (a stand-in that passes plain bytes to the test Redis: not one behind TLS, credentials or another database)
        if (redisAt.protocol !== 'redis:' || redisAt.password !== '' || redisAt.username !== '' ||
          !['', '/', '/0'].includes(redisAt.pathname)) return this.skip();
        const top = trees.mkdtemp('ch-sandbox-81-');
        const run = path.join(top, 'run');
        fs.mkdirSync(run);
        const sock = path.join(run, 'r.sock');
        const other = path.join(top, 'other.sock');
        const conns = new Set();
        // (a connection whose first bytes are an HTTP request is the module's: the runtime's speak Redis)
        const reached = {module: 0};
        const standIn = await new Promise((resolve) => {
          const srv = net.createServer((c) => {
            const r = net.connect(Number(redisAt.port) || 6379, redisAt.hostname.replace(/^\[(.*)\]$/, '$1'));
            c.once('data', (chunk) => { if (String(chunk).startsWith('GET ')) reached.module++; });
            conns.add(c);
            conns.add(r);
            c.on('error', () => r.destroy());
            r.on('error', () => c.destroy());
            c.pipe(r).pipe(c);
          });
          srv.listen(sock, () => resolve(srv));
        });
        const web = await new Promise((resolve) => {
          const srv = require('http').createServer((q, s) => s.end('ok'));
          srv.listen(other, () => resolve(srv));
        });
        fs.symlinkSync(run, path.join(top, 'var-run'));
        const store = path.join(top, 'store');
        fs.mkdirSync(store);
        const authPath = path.join(top, 'auth.json');
        require('../helpers/private-auth').writePrivate(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}));
        const fixture = path.join(top, 'deny-probe');
        fs.cpSync(FIXTURE, fixture, {recursive: true});
        const pkg = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'));
        pkg.countinghouse.permissions = {fs: []};
        fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
        const policy = path.join(top, 'policy.json');
        fs.writeFileSync(policy, JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
        let server = null;
        try {
          server = await startServer(port, ['--workerThread', '--authProvider', 'file', '--authConfigPath', authPath, '--moduleDataPath', store,
            '--moduleSandbox', mode, '--modulePolicy', policy, '--loadModule', fixture, '--redisUrl', sock]);
          const linked = path.join(top, 'var-run', 'r.sock');
          const viaLink = await mcpCall(port, ADMIN, tool, {socketPath: linked});
          assert.deepStrictEqual(toolOutput(viaLink), {code: 'EACCES'}, JSON.stringify(viaLink));
          await waitFor(() => new RegExp(`module sandbox: deny-probe violation redis ${escape(linked)}`).test(server.output), 5000,
            'a denial line for the link', () => server.output.split('\n').filter((l) => l.includes('module sandbox')).slice(-8));
          assert.strictEqual(reached.module, 0, 'the module reached the Redis socket');
          const own = await mcpCall(port, ADMIN, tool, {socketPath: other});
          assert.deepStrictEqual(toolOutput(own), {code: 'connected'}, JSON.stringify(own));
          // (the server's own descriptors by /proc/self/fd -- its connections to Redis among them -- reach no socket)
          if (process.platform === 'linux') {
            for (let fd = 0; fd < 48; fd++) {
              const r = await mcpCall(port, ADMIN, tool, {socketPath: `/proc/self/fd/${fd}`});
              assert.notStrictEqual(toolOutput(r).code, 'connected', `/proc/self/fd/${fd}: ${JSON.stringify(r)}`);
            }
          }
          assert.strictEqual(reached.module, 0, 'the module reached the Redis socket by /proc/self/fd');
        } finally {
          stopServer(server);
          for (const c of conns) c.destroy();
          await new Promise((res) => standIn.close(res));
          await new Promise((res) => web.close(res));
        }
      });
    }
  });

  // Before the socket exists, more of its path may be missing than its name -- a Redis's own folder, made when it
  // starts (systemd's RuntimeDirectory) -- or the path itself may be a link to a socket not made yet: the link is
  // followed, a bounded number of times, and the real path of the deepest folder that exists taken with the rest.
  // The path as given is always denied too. (What the worker does with each denied path is asserted above.)
  it('before the socket exists: a missing folder under a link, and a link to a socket not made yet, are denied by where they lead', function() {
    if (process.platform === 'win32') return this.skip();
    const top = trees.mkdtemp('ch-sandbox-81-');
    const real = path.join(top, 'real');
    fs.mkdirSync(real);
    const realReal = fs.realpathSync.native(real);
    fs.symlinkSync(real, path.join(top, 'run-link'));
    const deep = path.join(top, 'run-link', 'redis', 'r.sock');
    const byDeep = config.deniedEndpoints(deep, null).socketPaths;
    assert.ok(byDeep.includes(deep), `as given: ${JSON.stringify(byDeep)}`);
    assert.ok(byDeep.includes(path.join(realReal, 'redis', 'r.sock')), `a missing folder under a link: ${JSON.stringify(byDeep)}`);
    // (a link, absolute or relative, to a socket not made yet; and one through a link to a link)
    fs.symlinkSync(path.join(real, 'target.sock'), path.join(top, 'dangling.sock'));
    fs.symlinkSync(path.join('real', 'other.sock'), path.join(top, 'relative.sock'));
    fs.symlinkSync(path.join(top, 'relative.sock'), path.join(top, 'twice.sock'));
    for (const [given, leads] of [['dangling.sock', 'target.sock'], ['relative.sock', 'other.sock'], ['twice.sock', 'other.sock']]) {
      const denied = config.deniedEndpoints(path.join(top, given), null).socketPaths;
      assert.ok(denied.includes(path.join(top, given)), `${given} as given: ${JSON.stringify(denied)}`);
      assert.ok(denied.includes(path.join(realReal, leads)), `${given} by where it leads: ${JSON.stringify(denied)}`);
    }
    // (a relative link whose target climbs with '..', in a folder reached through a link: the kernel climbs from the
    // folder's real path, never from the path as written)
    fs.mkdirSync(path.join(real, 'run'));
    fs.mkdirSync(path.join(top, 'var'));
    fs.symlinkSync(path.join(real, 'run'), path.join(top, 'var', 'run'));
    fs.symlinkSync(path.join('..', 'data', 'r.sock'), path.join(real, 'run', 'climb.sock'));
    const climb = config.deniedEndpoints(path.join(top, 'var', 'run', 'climb.sock'), null).socketPaths;
    assert.ok(climb.includes(path.join(realReal, 'data', 'r.sock')), `'..' from the real folder: ${JSON.stringify(climb)}`);
    // (a loop of links leads nowhere: the path as given, and the start goes on)
    fs.symlinkSync(path.join(top, 'loop-b'), path.join(top, 'loop-a'));
    fs.symlinkSync(path.join(top, 'loop-a'), path.join(top, 'loop-b'));
    const loop = config.deniedEndpoints(path.join(top, 'loop-a'), null).socketPaths;
    assert.ok(loop.includes(path.join(top, 'loop-a')), JSON.stringify(loop));
  });
  trees.hooks();
  outsideTrees.hooks();
});
