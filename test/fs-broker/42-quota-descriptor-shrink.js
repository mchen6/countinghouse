// A descriptor's file gives back only bytes still counted: a file unlinked
// or renamed over while open was given back by that removal, so shrinking
// it through the descriptor gives back nothing more; and a cut beside
// another size change to the same file gives nothing back. Nothing waits on
// another descriptor's call: a write that never settles holds up no other.
// (The quota never goes below zero, so each case keeps another file counted:
// a give-back twice shows as that file's bytes gone missing.)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const {FsScheduler} = require('../../lib/fs-broker/scheduler');
const tmp = require('../helpers/test-tmp').forFile(['quota-shrink-']);

// (o.scheduler: the brokers share it, each under its own key, as a
// process's workers do -- lib/fs-broker/index.js)
async function setup(mode, o = {}) {
  const base = fs.realpathSync(tmp.mkdtemp('quota-shrink-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const reports = [];
  const report = (rule, target) => reports.push(`${rule} ${target}`);
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: [], mode});
  await namespace.prepare();
  const quota = new Quota({maxBytes: 1e6, maxEntries: 1000, enforce: mode === 'enforce', report});
  const key = {};
  const schedule = o.scheduler != null ? (fn) => o.scheduler.submit(key, fn) : undefined;
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota, schedule});
  const h = (op, args) => broker.handle(op, args);
  return {dirs, broker, quota, h, used: () => [quota.bytes, quota.entries], done: () => broker.closeAll()};
}

// what /data holds on disk: every file's size, and its names
function onDisk(dir) {
  let bytes = 0;
  let entries = 0;
  for (const n of fs.readdirSync(dir)) {
    const st = fs.lstatSync(path.join(dir, n));
    entries++;
    if (st.isFile()) bytes += st.size;
  }
  return [bytes, entries];
}

// Holds a descriptor's own method (its FileHandle: this test's object, not
// a process-wide stub) until open() is called; reached resolves once a call
// is waiting there.
function held(fh, method) {
  const orig = fh[method];
  let release;
  let arrived;
  const gate = new Promise((res) => { release = res; });
  const reached = new Promise((res) => { arrived = res; });
  fh[method] = async function(...args) {
    fh[method] = orig;
    arrived();
    await gate;
    return orig.apply(fh, args);
  };
  return {reached, open: () => release()};
}

// Waits, a bounded number of turns, until the window on a descriptor's file
// has noted n changes: a later one has taken its note (and waits, if the
// first's size read is out)
async function notedChanges(t, fd, n) {
  const key = t.broker.fds.get(fd).key;
  for (let i = 0; i < 5000; i++) {
    const rec = t.broker.sizeChanges.get(key);
    if (rec != null && rec.gen >= n) return;
    await new Promise((res) => setImmediate(res));
  }
  assert.fail(`no change ${n} noted on the file`);
}

describe('fs-broker 42: a descriptor gives back only what is still counted', function() {
  this.timeout(20000);
  // (a test that stubs fs.promises.lstat or rm restores it in its finally;
  // this restores them after every test as well)
  const realLstat = fs.promises.lstat;
  const realRm = fs.promises.rm;
  afterEach(() => { fs.promises.lstat = realLstat; fs.promises.rm = realRm; });

  for (const mode of ['enforce', 'audit']) {
    it(`a file unlinked while open, then truncated through its descriptor, gives nothing back twice (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await t.h('unlink', ['/data/a']);
        assert.deepStrictEqual(t.used(), [700, 1], 'the unlink gave a\'s 500 back');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 1], 'keep\'s 700 still counted');
        await t.h('close', [fd]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
      } finally { await t.done(); }
    });

    it(`a file renamed over while open, then truncated through its descriptor, gives nothing back twice (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('writeFile', ['/data/b', Buffer.alloc(700), 'w', 0o666]);
        await t.h('rename', ['/data/b', '/data/a']);
        assert.deepStrictEqual(t.used(), [700, 1], 'the rename gave the replaced 500 back');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 1], 'the new a\'s 700 still counted');
        await t.h('close', [fd]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
      } finally { await t.done(); }
    });

    it(`an unlinked file grown through its descriptor is charged, and shrinking it gives nothing back (over, never under) (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('unlink', ['/data/a']);
        await t.h('write', [fd, Buffer.alloc(300), null]);
        assert.deepStrictEqual(t.used(), [1000, 1]);
        await t.h('ftruncate', [fd, 100]);
        assert.deepStrictEqual(t.used(), [1000, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a file unlinked on the host while open gives nothing back when cut through its descriptor: its link count says it (${mode})`, async function() {
      // (POSIX: the link count of an open file unlinked reaches 0; on
      // Windows a delete is pending until the last close)
      if (process.platform === 'win32') this.skip();
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (not the broker's removal: nothing given back, the 500 stays
        // counted, over, until a walk measures it again)
        fs.unlinkSync(path.join(t.dirs.data, 'a'));
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`where the system still counts a link to a file the broker removed, the broker's own record of the removal decides (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('unlink', ['/data/a']);
        // (this descriptor's stat answers with a link still there)
        const fh = t.broker.fds.get(fd).fh;
        const stat = fh.stat;
        fh.stat = async function(...args) { const st = await stat.apply(fh, args); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a file with another name left gives its bytes back when truncated through the descriptor (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (a second name, made on the host: the file stays counted once)
        fs.linkSync(path.join(t.dirs.data, 'a'), path.join(t.dirs.data, 'b'));
        await t.h('unlink', ['/data/a']);
        assert.deepStrictEqual(t.used(), [500, 0], 'b still holds the 500');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [0, 0]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`two descriptors truncating one file at once give its bytes back at most once (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd1 = await t.h('open', ['/data/a', 'w']);
        const fd2 = await t.h('open', ['/data/a', 'r+']);
        await t.h('write', [fd1, Buffer.alloc(500), null]);
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await Promise.all([t.h('ftruncate', [fd1, 0]), t.h('ftruncate', [fd2, 0])]);
        // (each beside the other: neither gives back, over, never under)
        assert.ok(t.quota.bytes >= 700 && t.quota.bytes <= 1200, `counted ${t.quota.bytes}`);
        await t.h('close', [fd1]);
        await t.h('close', [fd2]);
        assert.ok(t.quota.bytes >= onDisk(t.dirs.data)[0]);
      } finally { await t.done(); }
    });

    it(`a write held while another descriptor cuts the file counts what the file holds (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd1 = await t.h('open', ['/data/a', 'w']);
        const fd2 = await t.h('open', ['/data/a', 'r+']);
        await t.h('write', [fd1, Buffer.alloc(500), null]);
        // (fd1's next write measured at 500, then held; it lands at 500,
        // past the end once fd2 has cut the file)
        const gate = held(t.broker.fds.get(fd1).fh, 'write');
        const w = t.h('write', [fd1, Buffer.alloc(100), null]);
        await gate.reached;
        // (the cut answers while the write is held: nothing waits on it)
        await t.h('ftruncate', [fd2, 0]);
        gate.open();
        await w;
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd1]);
        await t.h('close', [fd2]);
      } finally { await t.done(); }
    });

    it(`a write held while a truncating open cuts the file counts what the file holds (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd1 = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd1, Buffer.alloc(500), null]);
        const gate = held(t.broker.fds.get(fd1).fh, 'write');
        const w = t.h('write', [fd1, Buffer.alloc(100), null]);
        await gate.reached;
        const fd2 = await t.h('open', ['/data/a', 'w']);
        gate.open();
        await w;
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd1]);
        await t.h('close', [fd2]);
      } finally { await t.done(); }
    });

    it(`a cut held while the file is unlinked gives its bytes back once (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the cut measured at 500, then held, while the unlink runs)
        const gate = held(t.broker.fds.get(fd).fh, 'truncate');
        const cut = t.h('ftruncate', [fd, 0]);
        await gate.reached;
        // (the cut holds no lock: the unlink answers while it is held)
        await t.h('unlink', ['/data/a']);
        gate.open();
        await cut;
        assert.deepStrictEqual(t.used(), [700, 1]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a write that never settles holds up no other call: a cut of its file answers, giving nothing back, and so do removals and opens (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd1 = await t.h('open', ['/data/a', 'w']);
        const fd2 = await t.h('open', ['/data/a', 'r+']);
        await t.h('write', [fd1, Buffer.alloc(500), null]);
        const gate = held(t.broker.fds.get(fd1).fh, 'write');
        const w = t.h('write', [fd1, Buffer.alloc(100), null]);
        await gate.reached;
        // (each answers while the write is still held: none waits on it)
        await t.h('ftruncate', [fd2, 0]);
        assert.deepStrictEqual(t.used(), [1300, 2], 'the cut beside the write gave nothing back; the write\'s 100 reserved');
        const fd3 = await t.h('open', ['/data/a', 'w']);
        await t.h('close', [fd3]);
        await t.h('unlink', ['/data/keep']);
        await t.h('writeFile', ['/data/c', Buffer.alloc(10), 'w', 0o666]);
        assert.deepStrictEqual(t.used(), [610, 2]);
        gate.open();
        await w;
        assert.ok(t.quota.bytes >= onDisk(t.dirs.data)[0], 'over, never under');
        await t.h('close', [fd1]);
        await t.h('close', [fd2]);
      } finally { await t.done(); }
    });

    it(`a cut queued behind its own descriptor's held write doesn't hold the lock while it waits (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const gate = held(t.broker.fds.get(fd).fh, 'write');
        const w = t.h('write', [fd, Buffer.alloc(100), null]);
        await gate.reached;
        let cutDone = false;
        const cut = t.h('ftruncate', [fd, 0]).then(() => { cutDone = true; });
        // (exclusive path calls answer meanwhile)
        await t.h('writeFile', ['/data/b', Buffer.alloc(10), 'w', 0o666]);
        await t.h('rename', ['/data/b', '/data/c']);
        assert.strictEqual(cutDone, false, 'the cut waits for the write before it');
        gate.open();
        await Promise.all([w, cut]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`characterization: another session's broker, on the same scheduler, is not held up by this one's held write or cut (${mode})`, async () => {
      // (one slot past the two this broker's held calls take: a broker takes
      // no third while another waits, lib/fs-broker/scheduler.js)
      const scheduler = new FsScheduler({globalCap: 3});
      const t = await setup(mode, {scheduler});
      const u = await setup(mode, {scheduler});
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const gate = held(t.broker.fds.get(fd).fh, 'write');
        const w = t.h('write', [fd, Buffer.alloc(100), null]);
        await gate.reached;
        // (and a cut of this broker's, held, its descriptor's calls queued
        // behind it)
        const fd2 = await t.h('open', ['/data/b', 'w']);
        await t.h('write', [fd2, Buffer.alloc(200), null]);
        const cutGate = held(t.broker.fds.get(fd2).fh, 'truncate');
        const cut = t.h('ftruncate', [fd2, 0]);
        await cutGate.reached;
        const fu = await u.h('open', ['/data/a', 'w']);
        await u.h('write', [fu, Buffer.alloc(300), null]);
        await u.h('ftruncate', [fu, 0]);
        await u.h('stat', ['/data']);
        await u.h('unlink', ['/data/a']);
        assert.deepStrictEqual(u.used(), [0, 0]);
        await u.h('close', [fu]);
        cutGate.open();
        await cut;
        gate.open();
        await w;
        await t.h('close', [fd]);
        await t.h('close', [fd2]);
      } finally { await t.done(); await u.done(); }
    });

    it(`a write or a cut that throws leaves no note: the next cut of its file gives back (${mode})`, async() => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const fh = t.broker.fds.get(fd).fh;
        // (this descriptor's own handle throws once, at each step a note covers)
        const once = (method) => {
          const orig = fh[method];
          fh[method] = async() => { fh[method] = orig; throw Object.assign(new Error('injected'), {code: 'EIO'}); };
        };
        once('write');
        await assert.rejects(t.h('write', [fd, Buffer.alloc(100), null]), {code: 'EIO'});
        once('truncate');
        await assert.rejects(t.h('ftruncate', [fd, 100]), {code: 'EIO'});
        // (a cut's one status read, inside its note)
        once('stat');
        await assert.rejects(t.h('ftruncate', [fd, 100]), {code: 'EIO'});
        assert.strictEqual(t.broker.sizeChanges.size, 0, 'no note left');
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 2], 'the cut gave the 500 back');
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a write refused for the quota leaves no note: the next cut of its file gives back (${mode})`, async() => {
      const t = await setup(mode);
      try {
        t.quota.maxBytes = 1000;
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(900), null]);
        const over = t.h('write', [fd, Buffer.alloc(200), null]);
        if (mode === 'enforce') await assert.rejects(over, {code: 'ENOSPC'});
        else await over;
        assert.strictEqual(t.broker.sizeChanges.size, 0, 'no note left');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [0, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a truncating open whose cut throws leaves no note (${mode})`, async() => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the cut of the next open throws: the handle this broker opens next,
        // through its own openNoting -- this broker's, not a process-wide stub)
        const openNoting = t.broker.openNoting;
        t.broker.openNoting = async function(...args) {
          t.broker.openNoting = openNoting;
          const o = await openNoting.apply(this, args);
          o.fh.truncate = async() => { throw Object.assign(new Error('injected'), {code: 'EIO'}); };
          return o;
        };
        await assert.rejects(t.h('open', ['/data/a', 'w']), {code: 'EIO'});
        assert.strictEqual(t.broker.sizeChanges.size, 0, 'no note left');
        assert.deepStrictEqual(t.used(), [500, 1], 'nothing given back for a cut that failed');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [0, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`the broker's end leaves each note to its own call: a held write's ends when it does (${mode})`, async() => {
      const t = await setup(mode);
      let gate = null;
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        gate = held(t.broker.fds.get(fd).fh, 'write');
        const w = t.h('write', [fd, Buffer.alloc(100), null]);
        await gate.reached;
        assert.strictEqual(t.broker.sizeChanges.size, 1);
        await t.done();
        assert.strictEqual(t.broker.sizeChanges.size, 1, 'still noted while it runs');
        gate.open();
        await w.catch(() => {});
        assert.strictEqual(t.broker.sizeChanges.size, 0, 'its end drops it');
      } finally {
        if (gate != null) gate.open();
        await t.done();
      }
    });

    it(`two truncating opens of one file at once give its bytes back once: each takes the exclusive lock (${mode})`, async() => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(500), 'w', 0o666]);
        // (O_WRONLY | O_TRUNC, no O_CREAT: still a creating open's lock)
        const flags = fs.constants.O_WRONLY | fs.constants.O_TRUNC;
        const fds = await Promise.all([t.h('open', ['/data/a', flags]), t.h('open', ['/data/a', flags])]);
        assert.deepStrictEqual(t.used(), [700, 2]);
        for (const fd of fds) await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut that only grows the file takes no lock: path calls answer while it is held (${mode})`, async() => {
      const t = await setup(mode);
      let gate = null;
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(100), null]);
        gate = held(t.broker.fds.get(fd).fh, 'truncate');
        const grow = t.h('ftruncate', [fd, 900]);
        await gate.reached;
        await t.h('writeFile', ['/data/b', Buffer.alloc(10), 'w', 0o666]);
        await t.h('unlink', ['/data/b']);
        gate.open();
        await grow;
        assert.deepStrictEqual(t.used(), [900, 1]);
        await t.h('close', [fd]);
      } finally {
        if (gate != null) gate.open();
        await t.done();
      }
    });

    it(`a directory removed while a file in it is open: a cut through its descriptor gives nothing back, even where the system still counts a link (${mode})`, async() => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/d/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        assert.deepStrictEqual(t.used(), [1200, 3]);
        await t.h('rm', ['/data/d', {recursive: true}]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        const fh = t.broker.fds.get(fd).fh;
        const stat = fh.stat;
        fh.stat = async function(...args) { const st = await stat.apply(fh, args); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a copy onto a file beside a held write counts what the file holds, or over (${mode})`, async() => {
      const t = await setup(mode);
      let gate = null;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/src', Buffer.alloc(10), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        gate = held(t.broker.fds.get(fd).fh, 'write');
        const w = t.h('write', [fd, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('copyFile', ['/data/src', '/data/a']);
        gate.open();
        await w;
        const [bytes] = onDisk(t.dirs.data);
        assert.ok(t.quota.bytes >= bytes, `counted ${t.quota.bytes}, on disk ${bytes}`);
        assert.strictEqual(t.broker.sizeChanges.size, 0, 'no note left');
        await t.h('close', [fd]);
      } finally {
        if (gate != null) gate.open();
        await t.done();
      }
    });

    it(`a cut never waits for the lock inside a scheduler slot: with one slot, a cut and a path call beside it both answer (${mode})`, async () => {
      const t = await setup(mode, {scheduler: new FsScheduler({globalCap: 1})});
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const both = Promise.all([t.h('ftruncate', [fd, 0]), t.h('stat', ['/data']), t.h('ftruncate', [fd, 0])]);
        // (bounded by mocha's timeout: on the shape that waited for the lock
        // inside the slot, this never answers)
        await both;
        assert.deepStrictEqual(t.used(), [700, 2]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut beside a removal that measured its file gives nothing back, though the file is still linked when the cut looks (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the unlink held after its measure, before the name goes: this
        // broker's own run, for that one call)
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'unlink') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const gone = t.h('unlink', ['/data/a']);
        await reached;
        await t.h('ftruncate', [fd, 0]);
        release();
        await gone;
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a removal begun while a cut runs, measuring the file before the cut, makes the cut give nothing back (${mode})`, async () => {
      const t = await setup(mode);
      let cutGate = null;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the cut measured at 500, held before it cuts; then the unlink
        // measures 500 and is held before the name goes)
        cutGate = held(t.broker.fds.get(fd).fh, 'truncate');
        const cut = t.h('ftruncate', [fd, 0]);
        await cutGate.reached;
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'unlink') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const gone = t.h('unlink', ['/data/a']);
        await reached;
        cutGate.open();
        await cut;
        release();
        await gone;
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally {
        if (cutGate != null) cutGate.open();
        await t.done();
      }
    });

    it(`a directory removed gives nothing back again through a descriptor whose file it held, opened elsewhere and renamed in (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('rename', ['/data/a', '/data/d/a']);
        await t.h('rm', ['/data/d', {recursive: true}]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        const fh = t.broker.fds.get(fd).fh;
        const stat = fh.stat;
        fh.stat = async function(...args) { const st = await stat.apply(fh, args); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a directory removed leaves a descriptor on a file outside it counted: its cut gives back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        await t.h('writeFile', ['/data/d/x', Buffer.alloc(100), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('rm', ['/data/d', {recursive: true}]);
        assert.deepStrictEqual(t.used(), [500, 1]);
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [0, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a write at a negative position lands at the descriptor's position and is charged there (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(300), null]);
        await t.h('write', [fd, Buffer.alloc(200), -1]);
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 500);
        assert.deepStrictEqual(t.used(), [500, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a write at a position through an append descriptor is charged where it lands (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'a']);
        await t.h('write', [fd, Buffer.alloc(10), 0]);
        const size = fs.statSync(path.join(t.dirs.data, 'a')).size;
        assert.ok(t.quota.bytes >= size, `counted ${t.quota.bytes}, on disk ${size}`);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a write past the end through an append descriptor is charged at the end on Linux, where it lands, and at its position elsewhere (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/a', Buffer.alloc(100), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'a']);
        // (a small write at a far position: on Linux never refused for it.
        // Elsewhere it is charged at its position, past this quota: refused
        // under enforce, counted at least what landed under audit -- over,
        // never under)
        const w = t.h('write', [fd, Buffer.alloc(10), 1e9]);
        if (process.platform === 'linux') {
          await w;
          assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 110);
          assert.deepStrictEqual(t.used(), [110, 1]);
        } else if (mode === 'enforce') {
          await assert.rejects(w, (e) => e.code === 'ENOSPC');
          assert.deepStrictEqual(t.used(), [100, 1]);
        } else {
          await w;
          assert.ok(t.quota.bytes >= fs.statSync(path.join(t.dirs.data, 'a')).size, `counted ${t.quota.bytes}`);
        }
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut queued behind a slow call, on a descriptor closed meanwhile, gives nothing back for a file the broker removed (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const fh = t.broker.fds.get(fd).fh;
        const gate = held(fh, 'sync');
        const synced = t.h('fsync', [fd]);
        await gate.reached;
        const cut = t.h('ftruncate', [fd, 0]);
        const closed = t.h('close', [fd]);
        // (this descriptor's stat answers with a link still there)
        const stat = fh.stat;
        fh.stat = async function(...args) { const st = await stat.apply(fh, args); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        await t.h('unlink', ['/data/a']);
        assert.deepStrictEqual(t.used(), [700, 1], 'the unlink gave a\'s 500 back');
        gate.open();
        await Promise.all([synced, cut, closed]);
        assert.deepStrictEqual(t.used(), [700, 1]);
      } finally { await t.done(); }
    });

    it(`a copy from a source that grows while it copies is charged what it wrote (${mode})`, async () => {
      const t = await setup(mode);
      const openNoting = t.broker.openNoting;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/src', Buffer.alloc(500), 'w', 0o666]);
        const src = path.join(t.dirs.data, 'src');
        // (a host process appends 300 to the source at the copy's first read)
        let first = true;
        t.broker.openNoting = async function(...args) {
          const o = await openNoting.apply(this, args);
          if (first) {
            first = false;
            const read = o.fh.read;
            o.fh.read = async function(...ra) { o.fh.read = read; fs.appendFileSync(src, Buffer.alloc(300)); return read.apply(o.fh, ra); };
          }
          return o;
        };
        await t.h('copyFile', ['/data/src', '/data/dst', 0]);
        t.broker.openNoting = openNoting;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'dst')).size, 800);
        assert.deepStrictEqual(t.used(), [700 + 500 + 800, 3]);
      } finally { t.broker.openNoting = openNoting; await t.done(); }
    });

    it(`a removal whose file a host swapped after the first look gives nothing back for the file swapped in (${mode})`, async () => {
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(100), 'w', 0o666]);
        fs.writeFileSync(path.join(t.dirs.data, 'h'), Buffer.alloc(600));
        const at = path.join(t.dirs.data, 'a');
        // (the third exact read of a during an unlink is its measure: the
        // place's, the first look's, the measure's)
        let n = 0;
        fs.promises.lstat = async function(p, o) {
          if (p === at && o != null && o.bigint === true && ++n === 3) fs.renameSync(path.join(t.dirs.data, 'h'), at);
          return lstat.call(this, p, o);
        };
        await t.h('unlink', ['/data/a']);
        fs.promises.lstat = lstat;
        assert.strictEqual(n >= 3, true, 'the measure ran');
        // (a's 100, removed by the host's rename, stays counted: over)
        assert.deepStrictEqual(t.used(), [800, 2]);
      } finally { fs.promises.lstat = lstat; await t.done(); }
    });

    // The window's ledger: a cut withheld beside another change is
    // reconciled at the window's end against the file's size then
    for (const how of ['a path truncate', 'a truncating reopen']) {
      it(`a log cut by ${how} while an append is in flight is counted what it holds after both (${mode})`, async () => {
        const t = await setup(mode);
        try {
          await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
          await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
          const fd = await t.h('open', ['/data/a', 'a']);
          const gate = held(t.broker.fds.get(fd).fh, 'write');
          const w = t.h('write', [fd, Buffer.alloc(100), null]);
          await gate.reached;
          if (how === 'a path truncate') await t.h('truncate', ['/data/a', 0]);
          else await t.h('close', [await t.h('open', ['/data/a', 'w'])]);
          assert.deepStrictEqual(t.used(), [1800, 2], 'withheld until the append settles');
          gate.open();
          await w;
          assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 100);
          assert.deepStrictEqual(t.used(), [800, 2]);
          assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
          assert.strictEqual(t.broker.sizeChanges.size, 0);
          await t.h('close', [fd]);
        } finally { await t.done(); }
      });
    }

    // (each change's own part of the window's net: a cut held after its
    // measure while the change runs, then cut to 200)
    const besides = {
      'an append': async (t) => { const fd = await t.h('open', ['/data/a', 'a']); await t.h('write', [fd, Buffer.alloc(500), null]); await t.h('close', [fd]); },
      'a write at a position': async (t) => { const fd = await t.h('open', ['/data/a', 'r+']); await t.h('write', [fd, Buffer.alloc(500), 1000]); await t.h('close', [fd]); },
      'a growing cut': async (t) => { const fd = await t.h('open', ['/data/a', 'r+']); await t.h('ftruncate', [fd, 1500]); await t.h('close', [fd]); },
      'a copy onto it': async (t) => { await t.h('copyFile', ['/data/src', '/data/a', 0]); }
    };
    for (const [name, change] of Object.entries(besides)) {
      it(`a cut withheld beside ${name} is reconciled with what that change settled (${mode})`, async () => {
        const t = await setup(mode);
        try {
          await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
          await t.h('writeFile', ['/data/src', Buffer.alloc(1500), 'w', 0o666]);
          await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
          const fd = await t.h('open', ['/data/a', 'r+']);
          const gate = held(t.broker.fds.get(fd).fh, 'truncate');
          const cut = t.h('ftruncate', [fd, 200]);
          await gate.reached;
          await change(t);
          assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 1500);
          gate.open();
          await cut;
          assert.deepStrictEqual(t.used(), [700 + 1500 + 200, 3]);
          assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
          assert.strictEqual(t.broker.sizeChanges.size, 0);
          await t.h('close', [fd]);
        } finally { await t.done(); }
      });
    }

    it(`a cut that measured its file empty, beside an append that then landed, is reconciled (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(0), 'w', 0o666]);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fa = await t.h('open', ['/data/a', 'a']);
        const gate = held(t.broker.fds.get(fb).fh, 'truncate');
        const cut = t.h('ftruncate', [fb, 0]);
        await gate.reached;
        await t.h('write', [fa, Buffer.alloc(500), null]);
        gate.open();
        await cut;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 0);
        assert.deepStrictEqual(t.used(), [700, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { await t.done(); }
    });

    it(`a truncating reopen that measured its file empty, beside an append that then landed, is reconciled (${mode})`, async () => {
      const t = await setup(mode);
      const openNoting = t.broker.openNoting;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(0), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        // (the reopen's own cut held after its measure)
        let gate = null;
        t.broker.openNoting = async function(...args) {
          const o = await openNoting.apply(this, args);
          t.broker.openNoting = openNoting;
          gate = held(o.fh, 'truncate');
          return o;
        };
        const reopen = t.h('open', ['/data/a', 'w']);
        while (gate == null) await new Promise((res) => setImmediate(res));
        await gate.reached;
        await t.h('write', [fa, Buffer.alloc(500), null]);
        gate.open();
        await t.h('close', [await reopen]);
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 0);
        assert.deepStrictEqual(t.used(), [700, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
      } finally { t.broker.openNoting = openNoting; await t.done(); }
    });

    it(`a copy that grew its file, beside an append that landed before its cut, is reconciled (${mode})`, async () => {
      const t = await setup(mode);
      const openNoting = t.broker.openNoting;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/src', Buffer.alloc(1500), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        // (the copy's cut of its destination, its second open, held)
        let n = 0;
        let gate = null;
        t.broker.openNoting = async function(...args) {
          const o = await openNoting.apply(this, args);
          if (++n === 2) { t.broker.openNoting = openNoting; gate = held(o.fh, 'truncate'); }
          return o;
        };
        const copy = t.h('copyFile', ['/data/src', '/data/a', 0]);
        while (gate == null) await new Promise((res) => setImmediate(res));
        await gate.reached;
        await t.h('write', [fa, Buffer.alloc(500), null]);
        gate.open();
        await copy;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 1500);
        assert.deepStrictEqual(t.used(), [700 + 1500 + 1500, 3]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
      } finally { t.broker.openNoting = openNoting; await t.done(); }
    });

    // (log rotation: a cut while an append is out, noted before the append's
    // size read -- the window's first -- returns, or after. Before, it waits
    // for that read: the base is known either way)
    for (const [order, method] of [['before', 'stat'], ['after', 'write']]) {
      it(`a cut noted ${order} the window's first size read returns is reconciled exactly (${mode})`, async () => {
        const t = await setup(mode);
        try {
          await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
          await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
          const fa = await t.h('open', ['/data/a', 'a']);
          const fb = await t.h('open', ['/data/a', 'r+']);
          const fhB = t.broker.fds.get(fb).fh;
          const statB = fhB.stat;
          let cutReads = 0;
          fhB.stat = function(...args) { cutReads++; return statB.apply(fhB, args); };
          const gate = held(t.broker.fds.get(fa).fh, method);
          const w = t.h('write', [fa, Buffer.alloc(100), null]);
          await gate.reached;
          const cut = t.h('ftruncate', [fb, 0]);
          if (method === 'stat') {
            await notedChanges(t, fa, 2);
            for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
            assert.strictEqual(cutReads, 0, 'the cut waits for the first read');
          } else {
            await cut;
          }
          gate.open();
          await w;
          await cut;
          fhB.stat = statB;
          assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
          assert.strictEqual(t.broker.sizeChanges.size, 0);
          await t.h('close', [fa]);
          await t.h('close', [fb]);
        } finally { await t.done(); }
      });
    }

    it(`a growth noted while the window's first size read is out waits for it: the cut beside is reconciled, never under (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'r+']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fc = await t.h('open', ['/data/a', 'r+']);
        const fhA = t.broker.fds.get(fa).fh;
        const gateS = held(fhA, 'stat');
        const gateW = held(fhA, 'write');
        const first = t.h('write', [fa, Buffer.alloc(100), 0]);
        await gateS.reached;
        // (a growth to 1500 noted while the first change's read is out: it
        // lands only once that read has returned 1000)
        const grow = t.h('write', [fb, Buffer.alloc(500), 1000]);
        await notedChanges(t, fa, 2);
        for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 1000, 'the growth waits for the first read');
        gateS.open();
        await grow;
        await gateW.reached;
        await t.h('ftruncate', [fc, 200]);
        gateW.open();
        await first;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 200);
        assert.deepStrictEqual(t.used(), [900, 2]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        for (const fd of [fa, fb, fc]) await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    // (a path change noted while the window's first size read is out: it
    // waits for that read, holding its lock)
    const waiters = {
      'a copy onto it': (t) => t.h('copyFile', ['/data/src', '/data/a', 0]),
      'a truncating open': async (t) => { await t.h('close', [await t.h('open', ['/data/a', 'w'])]); }
    };
    for (const [name, start] of Object.entries(waiters)) {
      it(`${name}, noted while the window's first size read is out, waits for it and is reconciled (${mode})`, async () => {
        const t = await setup(mode);
        try {
          await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
          await t.h('writeFile', ['/data/src', Buffer.alloc(1500), 'w', 0o666]);
          await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
          const fa = await t.h('open', ['/data/a', 'a']);
          const gate = held(t.broker.fds.get(fa).fh, 'stat');
          const w = t.h('write', [fa, Buffer.alloc(100), null]);
          await gate.reached;
          const c = start(t);
          await notedChanges(t, fa, 2);
          for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
          assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 1000, 'it waits for the first read');
          gate.open();
          await w;
          await c;
          assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
          assert.strictEqual(t.broker.sizeChanges.size, 0);
          await t.h('close', [fa]);
        } finally { await t.done(); }
      });
    }

    it(`a truncating open waiting for the window's first size read truncates nothing once the broker closed (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const gate = held(t.broker.fds.get(fa).fh, 'stat');
        const w = t.h('write', [fa, Buffer.alloc(100), null]).catch((e) => e);
        await gate.reached;
        const o = t.h('open', ['/data/a', 'w']);
        await notedChanges(t, fa, 2);
        const closing = t.broker.closeAll();
        gate.open();
        await assert.rejects(o, (e) => e.code === 'EIO');
        await w;
        await closing;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 1000);
      } finally { await t.done(); }
    });

    it(`a copy whose destination a host swapped after its first look sets no base at once: a change beside it is not held for the copy (${mode})`, async () => {
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      const openNoting = t.broker.openNoting;
      let gate = null;
      try {
        await t.h('writeFile', ['/data/src', Buffer.alloc(1500), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        fs.writeFileSync(path.join(t.dirs.data, 'h'), Buffer.alloc(10));
        const fa = await t.h('open', ['/data/a', 'r+']);
        const at = path.join(t.dirs.data, 'a');
        // (the copy's note taken, its next look at the name finds the host's
        // file there; then the copy held at its source's open, which comes
        // after that look)
        const sizeChange = t.broker.sizeChange;
        let noted = false;
        t.broker.sizeChange = function(key) { noted = true; delete t.broker.sizeChange; return sizeChange.call(this, key); };
        let swapped = false;
        fs.promises.lstat = async function(p, o) {
          if (noted && !swapped && p === at) { swapped = true; fs.renameSync(path.join(t.dirs.data, 'h'), at); }
          return lstat.call(this, p, o);
        };
        let release;
        let arrived;
        const opened = new Promise((res) => { arrived = res; });
        gate = {open: () => release()};
        const go = new Promise((res) => { release = res; });
        t.broker.openNoting = async function(...args) {
          t.broker.openNoting = openNoting;
          arrived();
          await go;
          return openNoting.apply(this, args);
        };
        // (under enforce the swapped destination may be refused: either way)
        const copy = t.h('copyFile', ['/data/src', '/data/a', 0]).catch((e) => e);
        await opened;
        fs.promises.lstat = lstat;
        assert.strictEqual(swapped, true, 'the host swapped the destination');
        // (a write through a descriptor on the file the copy noted: answered
        // while the copy is held -- bounded, so a wait fails here)
        const w = t.h('write', [fa, Buffer.alloc(100), 0]).then(() => 'written');
        const bound = new Promise((res) => setTimeout(() => res('held for the copy'), 10000));
        assert.strictEqual(await Promise.race([w, bound]), 'written');
        gate.open();
        gate = null;
        await copy;
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
      } finally {
        fs.promises.lstat = lstat;
        delete t.broker.sizeChange;
        t.broker.openNoting = openNoting;
        if (gate != null) gate.open();
        await t.done();
      }
    });

    it(`a window whose first size read throws has no base: a cut beside gives nothing back, over (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fhA = t.broker.fds.get(fa).fh;
        const statA = fhA.stat;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        // (the append's size read held, then refused)
        fhA.stat = async function() {
          fhA.stat = statA;
          arrived();
          await gate;
          throw Object.assign(new Error('EIO'), {code: 'EIO'});
        };
        const fc = await t.h('open', ['/data/a', 'a']);
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await reached;
        // (the cut waits for the read, then is held at its cut while an
        // append of 500 lands in the same window: no base, so none of it is
        // given back)
        const gateT = held(t.broker.fds.get(fb).fh, 'truncate');
        const cut = t.h('ftruncate', [fb, 0]);
        release();
        await assert.rejects(w, (e) => e.code === 'EIO');
        await gateT.reached;
        await t.h('write', [fc, Buffer.alloc(500), null]);
        gateT.open();
        await cut;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 0);
        assert.deepStrictEqual(t.used(), [2200, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        for (const fd of [fa, fb, fc]) await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    for (const [ino, said] of [[0n, 'ino 0, as on a volume without them'], [-1n, 'an id of all ones, as a stat reads -1']]) it(`a file with no file id (${said}) has no base: a cut beside gives nothing back, over (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        // (both descriptors as on such a volume: their identity, and every
        // status their FileHandles answer, that ino)
        for (const fd of [fa, fb]) {
          const e = t.broker.fds.get(fd);
          e.key = e.key.replace(/:[0-9]+$/, `:${ino}`);
          const fh = e.fh;
          const stat = fh.stat;
          fh.stat = async function(...sa) { const st = await stat.apply(fh, sa); st.ino = typeof st.ino === 'bigint' ? ino : Number(ino); return st; };
        }
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        gate.open();
        await w;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 100);
        assert.deepStrictEqual(t.used(), [1800, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { await t.done(); }
    });

    it(`a change begun while the window's reconcile reads the size extends the window: its end reconciles, once (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fc = await t.h('open', ['/data/a', 'a']);
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        // (the reconcile's read, through the withheld cut's descriptor, held)
        const read = held(t.broker.fds.get(fb).fh, 'stat');
        gate.open();
        await read.reached;
        await t.h('write', [fc, Buffer.alloc(500), null]);
        read.open();
        await w;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 600);
        assert.deepStrictEqual(t.used(), [1300, 2]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        for (const fd of [fa, fb, fc]) await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    // (a change begun while the reconcile reads is beside nothing, so what
    // it gives back it gives at once, and that is in net: the window's end
    // after it reconciles with it, or gives the same bytes back twice)
    const during = {
      'a truncating open': async (t) => { await t.h('close', [await t.h('open', ['/data/a', 'w'])]); },
      'a cut through another descriptor': async (t) => { const fd = await t.h('open', ['/data/a', 'r+']); await t.h('ftruncate', [fd, 50]); await t.h('close', [fd]); },
      'a smaller copy onto it': async (t) => { await t.h('copyFile', ['/data/src', '/data/a', 0]); }
    };
    for (const [name, change] of Object.entries(during)) {
      it(`${name} while the reconcile reads gives back at once, and the window's end counts it (${mode})`, async () => {
        const t = await setup(mode);
        try {
          await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
          await t.h('writeFile', ['/data/src', Buffer.alloc(30), 'w', 0o666]);
          await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
          const fa = await t.h('open', ['/data/a', 'a']);
          const fb = await t.h('open', ['/data/a', 'r+']);
          const gate = held(t.broker.fds.get(fa).fh, 'write');
          const w = t.h('write', [fa, Buffer.alloc(100), null]);
          await gate.reached;
          await t.h('ftruncate', [fb, 0]);
          const read = held(t.broker.fds.get(fb).fh, 'stat');
          gate.open();
          await read.reached;
          await change(t);
          read.open();
          await w;
          assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
          assert.strictEqual(t.broker.sizeChanges.size, 0);
          await t.h('close', [fa]);
          await t.h('close', [fb]);
        } finally { await t.done(); }
      });
    }

    it(`a window on a file a directory's removal gave back, read where no link count says so, gives nothing back again (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        await t.h('writeFile', ['/data/d/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/d/a', 'a']);
        const fb = await t.h('open', ['/data/d/a', 'r+']);
        // (the removal before the window: it marks both descriptors)
        await t.h('rm', ['/data/d', {recursive: true}]);
        assert.deepStrictEqual(t.used(), [700, 1]);
        // (as a system that keeps no link count answers: one link)
        for (const fd of [fa, fb]) {
          const fh = t.broker.fds.get(fd).fh;
          const stat = fh.stat;
          fh.stat = async function(...sa) { const st = await stat.apply(fh, sa); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        }
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        gate.open();
        await w;
        // (the append to the removed file charged: over, never under)
        assert.deepStrictEqual(t.used(), [800, 1]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { await t.done(); }
    });

    it(`a window that ends after the broker closed gives nothing back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        const read = held(t.broker.fds.get(fb).fh, 'stat');
        gate.open();
        await read.reached;
        // (the worker gone: its descriptors' closes held, so the reconcile's
        // read still answers)
        let closesGo;
        const closesHeld = new Promise((res) => { closesGo = res; });
        for (const fd of [fa, fb]) {
          const fh = t.broker.fds.get(fd).fh;
          const close = fh.close;
          fh.close = async function() { await closesHeld; return close.call(fh); };
        }
        const closing = t.broker.closeAll();
        read.open();
        await w;
        closesGo();
        await closing;
        assert.deepStrictEqual(t.used(), [1800, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
      } finally { await t.done(); }
    });

    it(`a window that ends while a directory's removal begun before it still runs gives nothing back (${mode})`, async () => {
      const t = await setup(mode);
      const rm = fs.promises.rm;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        // (the removal held at its rm, after it measured)
        let rmGo;
        let rmAt;
        const rmHeld = new Promise((res) => { rmGo = res; });
        const rmReached = new Promise((res) => { rmAt = res; });
        fs.promises.rm = async function(...args) { fs.promises.rm = rm; rmAt(); await rmHeld; return rm.apply(this, args); };
        const removal = t.h('rm', ['/data/d', {recursive: true}]);
        await rmReached;
        assert.strictEqual(t.broker.dirRemovals.active, 1);
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        gate.open();
        await w;
        rmGo();
        await removal;
        assert.deepStrictEqual(t.used(), [1800, 2]);
        assert.strictEqual(t.broker.sizeChanges.size, 0);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { fs.promises.rm = rm; await t.done(); }
    });

    it(`a window in which a name of the file was removed gives nothing back: over (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        await t.h('link', ['/data/a', '/data/b']);
        const fd = await t.h('open', ['/data/a', 'r+']);
        const gate = held(t.broker.fds.get(fd).fh, 'truncate');
        const cut = t.h('ftruncate', [fd, 0]);
        await gate.reached;
        await t.h('unlink', ['/data/a']);
        gate.open();
        await cut;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'b')).size, 0);
        assert.deepStrictEqual(t.used(), [1700, 2]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a window in which a directory was removed gives nothing back: over (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        await t.h('rm', ['/data/d', {recursive: true}]);
        gate.open();
        await w;
        assert.deepStrictEqual(t.used(), [1800, 2]);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { await t.done(); }
    });

    it(`a file a host process grew in the window is never charged at the reconcile, and nothing is refused (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const gate = held(t.broker.fds.get(fa).fh, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        fs.appendFileSync(path.join(t.dirs.data, 'a'), Buffer.alloc(9000));
        gate.open();
        await w;
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 9100);
        assert.deepStrictEqual(t.used(), [1800, 2]);
        await t.h('close', [fa]);
        await t.h('close', [fb]);
      } finally { await t.done(); }
    });

    it(`the reconcile reads through a descriptor still open on the file, never one closed whose number was reused (${mode})`, async function() {
      const t = await setup(mode);
      let other = null;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        fs.writeFileSync(path.join(t.dirs.tmp, 'h'), Buffer.alloc(3000));
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fhA = t.broker.fds.get(fa).fh;
        const number = t.broker.fds.get(fb).fh.fd;
        const gate = held(fhA, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        // (the withheld cut's descriptor closed, its number another file's;
        // the append's closing behind its write)
        await t.h('close', [fb]);
        other = await fs.promises.open(path.join(t.dirs.tmp, 'h'), 'r');
        // (where the number was reused -- the lowest free one, unless another
        // file in this process took it first -- a read through it would be
        // another file's: the case this test is for. Not reused here, it is
        // pending, never passed)
        if (other.fd !== number) {
          gate.open();
          await w;
          this.skip();
        }
        const closing = t.h('close', [fa]);
        gate.open();
        await w;
        await closing;
        assert.deepStrictEqual(t.used(), [800, 2]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
      } finally { if (other != null) await other.close(); await t.done(); }
    });

    it(`a reconcile with no descriptor left that can read the file gives nothing back: over, never another file's size (${mode})`, async function() {
      const t = await setup(mode);
      let other = null;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/a', Buffer.alloc(1000), 'w', 0o666]);
        fs.writeFileSync(path.join(t.dirs.tmp, 'h'), Buffer.alloc(3000));
        const fa = await t.h('open', ['/data/a', 'a']);
        const fb = await t.h('open', ['/data/a', 'r+']);
        const fhA = t.broker.fds.get(fa).fh;
        const number = t.broker.fds.get(fb).fh.fd;
        const gate = held(fhA, 'write');
        const w = t.h('write', [fa, Buffer.alloc(100), null]);
        await gate.reached;
        await t.h('ftruncate', [fb, 0]);
        await t.h('close', [fb]);
        other = await fs.promises.open(path.join(t.dirs.tmp, 'h'), 'r');
        // (where the number was reused -- the lowest free one, unless another
        // file in this process took it first -- a read through it would be
        // another file's: the case this test is for. Not reused here, it is
        // pending, never passed)
        if (other.fd !== number) {
          gate.open();
          await w;
          this.skip();
        }
        // (the append's descriptor answers no exact status from here on)
        const stat = fhA.stat;
        fhA.stat = function(o) {
          if (o != null && o.bigint === true) return Promise.reject(Object.assign(new Error('EIO'), {code: 'EIO'}));
          return stat.call(fhA, o);
        };
        gate.open();
        await w;
        fhA.stat = stat;
        assert.deepStrictEqual(t.used(), [1800, 2]);
        await t.h('close', [fa]);
      } finally { if (other != null) await other.close(); await t.done(); }
    });

    it(`a length that isn't an integer is refused before any count (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(100), null]);
        for (const bad of ['x', '3', 2.5, NaN, 2 ** 53, {}, 3n]) {
          await assert.rejects(t.h('ftruncate', [fd, bad]), {code: 'EINVAL'});
        }
        assert.deepStrictEqual(t.used(), [100, 1]);
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 100);
      } finally { await t.done(); }
    });

    it(`a write at a position Node takes as none (a string, a fraction, an unsafe number, a bigint) lands at the descriptor's position and is charged there (${mode})`, async () => {
      const t = await setup(mode);
      try {
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(100), null]);
        let size = 100;
        for (const odd of ['utf8', '4', 1.5, NaN, 2 ** 53, 3n]) {
          await t.h('write', [fd, Buffer.alloc(10, 1), odd]);
          size += 10;
          assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, size, `at the position, for ${String(odd)}`);
          assert.deepStrictEqual(t.used(), [size, 1]);
        }
        // (a position of another shape: EINVAL, nothing written, fs-broker 58)
        await assert.rejects(t.h('write', [fd, Buffer.alloc(10, 1), {}]), {code: 'EINVAL'});
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, size);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a read at the descriptor's position (-1, as a number or a bigint) moves the position a later write is charged from (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/a', Buffer.alloc(100), 'w', 0o666]);
        for (const here of [-1, -1n]) {
          const fd = await t.h('open', ['/data/a', 'r+']);
          const size = fs.statSync(path.join(t.dirs.data, 'a')).size;
          await t.h('read', [fd, size, here]);
          await t.h('write', [fd, Buffer.alloc(50), null]);
          const now = fs.statSync(path.join(t.dirs.data, 'a')).size;
          assert.strictEqual(now, size + 50);
          assert.deepStrictEqual(t.used(), [now, 1], `charged after a read at ${String(here)}`);
          await t.h('close', [fd]);
        }
      } finally { await t.done(); }
    });

    it(`a read at an offset (a number or a bigint) leaves the position; any other position is answered with the running Node's code (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/a', Buffer.from('0123456789'), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'r']);
        assert.strictEqual(Buffer.from(await t.h('read', [fd, 2, 3n])).toString(), '34');
        assert.strictEqual(Buffer.from(await t.h('read', [fd, 2, 5])).toString(), '56');
        assert.strictEqual(Buffer.from(await t.h('read', [fd, 2, null])).toString(), '01');
        assert.strictEqual(Buffer.from(await t.h('read', [fd, 2, 2n ** 63n - 3n])).length, 0, 'the last offset Node reads at, for 2 bytes');
        // (Node itself on the same file: what the module's own call would get)
        const own = await fs.promises.open(path.join(t.dirs.data, 'a'), 'r');
        try {
          const answer = (p) => p.then((r) => ({read: r}), (e) => ({code: e.code}));
          for (const at of [-2, 1.5, '4', 2 ** 53, NaN, 2n ** 63n - 2n, 2n ** 64n]) {
            for (const len of [0, 2]) {
              const want = await answer(own.read(Buffer.alloc(2), 0, len, at).then((r) => r.bytesRead));
              const got = await answer(t.h('read', [fd, len, at]).then((b) => Buffer.from(b).length));
              assert.deepStrictEqual(got, want, `a read of ${len} at ${String(at)}`);
            }
          }
        } finally { await own.close(); }
        // (a position of another shape: EINVAL, fs-broker 58)
        for (const len of [0, 2]) await assert.rejects(t.h('read', [fd, len, {}]), {code: 'EINVAL'}, `a read of ${len} at an object`);
        for (const at of [null, 0, 0n]) await assert.rejects(t.h('read', [fd, 1.5, at]), {code: 'EINVAL'}, `a fraction of a length, at ${String(at)}`);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut beside an unlink of a directory, which removes nothing, gives back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        await t.h('writeFile', ['/data/d/x', Buffer.alloc(100), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'unlink') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const refused = t.h('unlink', ['/data/d']).then(() => null, (e) => e);
        try {
          // (bounded: an unlink that never reaches the system answers first)
          await Promise.race([reached, refused]);
          await t.h('ftruncate', [fd, 0]);
        } finally { release(); }
        assert.ok((await refused) != null, 'the unlink of a directory is refused');
        assert.deepStrictEqual(t.used(), [100, 3]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a directory's walk counts a file swapped in at a name after its first read as the file there, not the one gone (${mode})`, async () => {
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      let fh = null;
      let stat = null;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/d/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('writeFile', ['/data/b', Buffer.alloc(300), 'w', 0o666]);
        // (this descriptor's stat answers with a link still there)
        fh = t.broker.fds.get(fd).fh;
        stat = fh.stat;
        fh.stat = async function(...args) { const st = await stat.apply(fh, args); st.nlink = typeof st.nlink === 'bigint' ? 1n : 1; return st; };
        // (a host process renames b over a once the walk has read a's
        // status, as it reads a's identity)
        const at = path.join(t.dirs.data, 'd', 'a');
        let swapped = false;
        fs.promises.lstat = async function(p, o) {
          if (!swapped && p === at && o != null && o.bigint === true) { swapped = true; fs.renameSync(path.join(t.dirs.data, 'b'), at); }
          return lstat.call(this, p, o);
        };
        await t.h('rm', ['/data/d', {recursive: true}]);
        fs.promises.lstat = lstat;
        assert.ok(swapped, 'the walk read the identity of d/a');
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 2]);
        await t.h('close', [fd]);
      } finally {
        fs.promises.lstat = lstat;
        if (fh != null) fh.stat = stat;
        await t.done();
      }
    });

    it(`a directory's walk walks a directory swapped in at a watched name after its first read (${mode})`, async () => {
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        await t.h('mkdir', ['/data/e', {recursive: false}]);
        await t.h('writeFile', ['/data/e/inner', Buffer.alloc(200), 'w', 0o666]);
        const fd = await t.h('open', ['/data/d/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (a host process puts the directory e at d/a once the walk has
        // read a's status, as it reads a's identity)
        const at = path.join(t.dirs.data, 'd', 'a');
        let swapped = false;
        fs.promises.lstat = async function(p, o) {
          if (!swapped && p === at && o != null && o.bigint === true) { swapped = true; fs.unlinkSync(at); fs.renameSync(path.join(t.dirs.data, 'e'), at); }
          return lstat.call(this, p, o);
        };
        await t.h('rm', ['/data/d', {recursive: true}]);
        fs.promises.lstat = lstat;
        assert.ok(swapped, 'the walk read the identity of d/a');
        // (keep, and a, unlinked by the host, which stays counted)
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [1200, 2]);
        await t.h('close', [fd]);
      } finally { fs.promises.lstat = lstat; await t.done(); }
    });

    it(`a directory's walk doesn't count a watched name gone before its identity is read, and the removal answers (${mode})`, async () => {
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/d/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const at = path.join(t.dirs.data, 'd', 'a');
        let gone = false;
        fs.promises.lstat = async function(p, o) {
          if (!gone && p === at && o != null && o.bigint === true) { gone = true; fs.unlinkSync(at); }
          return lstat.call(this, p, o);
        };
        await t.h('rm', ['/data/d', {recursive: true}]);
        fs.promises.lstat = lstat;
        assert.ok(gone, 'the walk read the identity of d/a');
        assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'd')), false);
        assert.deepStrictEqual(t.used(), [1200, 2], 'a, unlinked by the host, stays counted');
        await t.h('close', [fd]);
      } finally { fs.promises.lstat = lstat; await t.done(); }
    });

    it(`a truncating open whose file a cut emptied after the open measured it gives nothing back again (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the open's handle: once its second status read -- the size the
        // open measured on master -- answers, a cut through the other
        // descriptor runs whole, before any note of the open's)
        const openNoting = t.broker.openNoting;
        let fired = false;
        t.broker.openNoting = async function(...args) {
          t.broker.openNoting = openNoting;
          const o = await openNoting.apply(this, args);
          const stat = o.fh.stat;
          let n = 0;
          o.fh.stat = async function(...sa) {
            const st = await stat.apply(o.fh, sa);
            if (++n === 2) {
              o.fh.stat = stat;
              assert.strictEqual(t.broker.sizeChanges.size, 0, 'before the open\'s note');
              await t.h('ftruncate', [fd, 0]);
              fired = true;
            }
            return st;
          };
          return o;
        };
        const fd2 = await t.h('open', ['/data/a', 'w']);
        assert.ok(fired, 'the cut ran in the gap');
        assert.deepStrictEqual(t.used(), [700, 2]);
        await t.h('close', [fd]);
        await t.h('close', [fd2]);
      } finally { await t.done(); }
    });

    it(`a copy onto a file a cut emptied after the copy measured it gives nothing back again (${mode})`, async () => {
      const t = await setup(mode);
      const fsp = fs.promises;
      const lstat = fsp.lstat;
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('writeFile', ['/data/src', Buffer.alloc(10), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (once the copy's second status read of its destination -- the size
        // it measured on master -- answers, a cut through the descriptor
        // runs whole, before the copy's note: a one-shot stub, restored)
        const dst = path.join(t.dirs.data, 'a');
        let n = 0;
        let fired = false;
        fsp.lstat = async function(p, ...rest) {
          const st = await lstat.call(this, p, ...rest);
          if (p === dst && ++n === 2) {
            fsp.lstat = lstat;
            assert.strictEqual(t.broker.sizeChanges.size, 0, 'before the copy\'s note');
            await t.h('ftruncate', [fd, 0]);
            fired = true;
          }
          return st;
        };
        await t.h('copyFile', ['/data/src', '/data/a']);
        fsp.lstat = lstat;
        assert.ok(fired, 'the cut ran in the gap');
        assert.deepStrictEqual(t.used(), [720, 3]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd]);
      } finally {
        fsp.lstat = lstat;
        await t.done();
      }
    });

    it(`a cut of one file beside the removal of another gives back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/log', Buffer.alloc(300), 'w', 0o666]);
        await t.h('writeFile', ['/data/old', Buffer.alloc(200), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (a rotation: the log renamed over the old one, held before it moves)
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'rename') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const moved = t.h('rename', ['/data/log', '/data/old']);
        await reached;
        await t.h('ftruncate', [fd, 0]);
        release();
        await moved;
        assert.deepStrictEqual(t.used(), [300, 2]);
        assert.deepStrictEqual(t.used(), onDisk(t.dirs.data));
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut of a file in a directory whose removal measured it gives nothing back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/d/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        // (the rm held after its walk, before anything goes)
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'rm') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const gone = t.h('rm', ['/data/d', {recursive: true}]);
        await reached;
        await t.h('ftruncate', [fd, 0]);
        release();
        await gone;
        assert.deepStrictEqual(t.used(), [700, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a cut of one file beside the unlink of another gives back (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/old', Buffer.alloc(200), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        const run = t.broker.run;
        let release;
        let arrived;
        const gate = new Promise((res) => { release = res; });
        const reached = new Promise((res) => { arrived = res; });
        t.broker.run = async function(placed, syscall, fn, ...rest) {
          if (syscall === 'unlink') { t.broker.run = run; arrived(); await gate; }
          return run.call(this, placed, syscall, fn, ...rest);
        };
        const gone = t.h('unlink', ['/data/old']);
        await reached;
        await t.h('ftruncate', [fd, 0]);
        release();
        await gone;
        assert.deepStrictEqual(t.used(), [0, 1]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a directory removed leaves counted a descriptor whose file was renamed out of it (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        await t.h('mkdir', ['/data/d', {recursive: false}]);
        const fd = await t.h('open', ['/data/d/x', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('rename', ['/data/d/x', '/data/y']);
        await t.h('rm', ['/data/d', {recursive: true}]);
        await t.h('ftruncate', [fd, 0]);
        assert.deepStrictEqual(t.used(), [700, 2]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });

    it(`a negative length cuts to 0, as Node's does, and gives back only what the file held (${mode})`, async () => {
      const t = await setup(mode);
      try {
        await t.h('writeFile', ['/data/keep', Buffer.alloc(700), 'w', 0o666]);
        const fd = await t.h('open', ['/data/a', 'w']);
        await t.h('write', [fd, Buffer.alloc(500), null]);
        await t.h('ftruncate', [fd, -300]);
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'a')).size, 0);
        assert.deepStrictEqual(t.used(), [700, 2]);
        await t.h('close', [fd]);
      } finally { await t.done(); }
    });
  }

  it('the quota refuses an amount that is not a number and keeps a settle of one counted', () => {
    for (const enforce of [true, false]) {
      const q = new Quota({maxBytes: 1000, maxEntries: 10, enforce});
      q.reserve(100, 1, 'write', '/data/a');
      assert.throws(() => q.reserve(NaN, 0, 'ftruncate', '/data/a'), {code: 'EINVAL'});
      q.settle(100, 1, NaN, 1);
      assert.deepStrictEqual([q.bytes, q.entries], [100, 1]);
      const v = q.viewFor('s1');
      assert.throws(() => v.reserve(Infinity, 0, 'write', '/data/a'), {code: 'EINVAL'});
      v.reserve(50, 0, 'write', '/data/a');
      v.settle(50, 0, NaN, 0);
      assert.ok(Number.isFinite(q.bytes) && q.bytes === 150, `counted ${q.bytes}`);
      assert.strictEqual(q.shareOf('s1').bytes, 50, 'the share keeps what was reserved');
    }
  });

  tmp.hooks();
});
