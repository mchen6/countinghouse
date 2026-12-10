// A recursive mkdir that fails part-way keeps counted the folders it made:
// Node's makes each missing folder in turn, so one refused at its leaf (a
// name too long) leaves its parents there, and they are entries.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['quota-mkdirp-']);

async function setup(mode, maxEntries = 1000) {
  const base = fs.realpathSync(tmp.mkdtemp('quota-mkdirp-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const report = () => {};
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: [], mode});
  await namespace.prepare();
  const quota = new Quota({maxBytes: 1e6, maxEntries, enforce: mode === 'enforce', report});
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota});
  return {dirs, broker, quota, h: (op, args) => broker.handle(op, args), used: () => [quota.bytes, quota.entries], done: () => broker.closeAll()};
}

// every name under dir, at any depth
function entriesUnder(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
    n++;
    if (e.isDirectory()) n += entriesUnder(path.join(dir, e.name));
  }
  return n;
}

// (one name the broker takes -- 128 UTF-16 units -- but the volume doesn't:
// 256 bytes, past the 255 a name holds on ext4: ENAMETOOLONG at the leaf,
// after the folders above it are made. NTFS holds it, and so did APFS on a
// macOS runner: those rows run on Linux only)
const LONG = '\u00e9'.repeat(128);
const VOLUME_REFUSES_LONG = process.platform === 'linux';

describe('fs-broker 44: a recursive mkdir that fails part-way keeps what it made counted', function() {
  this.timeout(20000);

  for (const mode of ['enforce', 'audit']) {
    it(`a mkdir -p refused at its leaf counts the folders it made (${mode})`, async function() {
      if (!VOLUME_REFUSES_LONG) this.skip();
      const t = await setup(mode);
      try {
        await assert.rejects(t.h('mkdir', [`/data/a/b/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        assert.ok(fs.statSync(path.join(t.dirs.data, 'a', 'b')).isDirectory(), 'a and a/b were made');
        assert.deepStrictEqual(t.used(), [0, entriesUnder(t.dirs.data)]);
        assert.deepStrictEqual(t.used(), [0, 2]);
      } finally { await t.done(); }
    });

    it(`repeated, it never frees an entry: the count stays at what is there (${mode})`, async function() {
      if (!VOLUME_REFUSES_LONG) this.skip();
      const t = await setup(mode);
      try {
        for (let i = 0; i < 5; i++) {
          await assert.rejects(t.h('mkdir', [`/data/d${i}/e/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        }
        assert.deepStrictEqual(t.used(), [0, entriesUnder(t.dirs.data)]);
        assert.deepStrictEqual(t.used(), [0, 10]);
      } finally { await t.done(); }
    });

    it(`the folders a failed mkdir -p made count against diskEntries: the next new name past it is refused under enforce (${mode})`, async function() {
      if (!VOLUME_REFUSES_LONG) this.skip();
      const t = await setup(mode, 3);
      try {
        await assert.rejects(t.h('mkdir', [`/data/a/b/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        await t.h('writeFile', ['/data/f', Buffer.alloc(1), 'w', 0o666]);
        const past = t.h('writeFile', ['/data/g', Buffer.alloc(1), 'w', 0o666]);
        if (mode === 'enforce') await assert.rejects(past, {code: 'ENOSPC'});
        else { await past; assert.deepStrictEqual(t.used(), [2, 4], 'audit counts past the limit'); }
      } finally { await t.done(); }
    });

    it(`a mkdir -p refused before it makes anything frees its whole reservation (${mode})`, async() => {
      const t = await setup(mode);
      try {
        // (a file where a folder is asked: ENOTDIR or EEXIST at once, nothing made)
        await t.h('writeFile', ['/data/f', Buffer.alloc(1), 'w', 0o666]);
        await assert.rejects(t.h('mkdir', ['/data/f/a/b', {recursive: true}]), {code: 'ENOTDIR'});
        assert.deepStrictEqual(t.used(), [1, 1]);
        assert.deepStrictEqual(t.used(), [1, entriesUnder(t.dirs.data)]);
      } finally { await t.done(); }
    });

    it(`a mkdir -p whose first folder it can't search counts that folder alone (${mode})`, async function() {
      // (POSIX, not as root: root searches any folder. Mode 0: the mkdir
      // makes m, then can't make m/n in it, and m/n can't be read)
      if (process.platform === 'win32' || process.getuid() === 0) this.skip();
      const t = await setup(mode);
      const m = path.join(t.dirs.data, 'm');
      try {
        await assert.rejects(t.h('mkdir', ['/data/m/n/y', {recursive: true, mode: 0}]), {code: 'EACCES'});
        assert.deepStrictEqual(t.used(), [0, 1]);
      } finally { if (fs.existsSync(m)) fs.chmodSync(m, 0o755); await t.done(); }
    });

    it(`a name a failed mkdir -p was to make that holds a file now is not counted (${mode})`, async() => {
      const t = await setup(mode);
      const mkdir = fs.promises.mkdir;
      try {
        // (another writer puts a file at r, and the mkdir is refused there)
        fs.promises.mkdir = async function(p, o) {
          fs.writeFileSync(path.join(t.dirs.data, 'r'), 'x');
          const e = new Error('ENOTDIR'); e.code = 'ENOTDIR'; throw e;
        };
        await assert.rejects(t.h('mkdir', ['/data/r/s', {recursive: true}]), {code: 'ENOTDIR'});
        fs.promises.mkdir = mkdir;
        assert.deepStrictEqual(t.used(), [0, 0]);
      } finally { fs.promises.mkdir = mkdir; await t.done(); }
    });

    it(`a folder whose status can't be read counts, with every one past it: over, never under (${mode})`, async function() {
      if (!VOLUME_REFUSES_LONG) this.skip();
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      const x = path.join(t.dirs.data, 'q', 'x');
      try {
        // (q/x answers EIO to every status read: the mkdir makes q and q/x
        // and is refused at its leaf)
        fs.promises.lstat = async function(p, o) {
          if (p === x) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
          return lstat.call(this, p, o);
        };
        await assert.rejects(t.h('mkdir', [`/data/q/x/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        fs.promises.lstat = lstat;
        // (q, q/x, and the leaf it may have made: one over)
        assert.deepStrictEqual(t.used(), [0, 3]);
      } finally { fs.promises.lstat = lstat; await t.done(); }
    });

    it(`a folder in the middle whose status can't be read counts those past it, which it made (${mode})`, async function() {
      if (!VOLUME_REFUSES_LONG) this.skip();
      const t = await setup(mode);
      const lstat = fs.promises.lstat;
      const x = path.join(t.dirs.data, 'q', 'x');
      try {
        // (the mkdir makes q, q/x and q/x/y, and is refused at its leaf;
        // q/x answers EIO to every status read)
        fs.promises.lstat = async function(p, o) {
          if (p === x) { const e = new Error('EIO'); e.code = 'EIO'; throw e; }
          return lstat.call(this, p, o);
        };
        await assert.rejects(t.h('mkdir', [`/data/q/x/y/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        fs.promises.lstat = lstat;
        assert.ok(fs.statSync(path.join(t.dirs.data, 'q', 'x', 'y')).isDirectory());
        // (q, q/x, q/x/y, and the leaf: never under the three made)
        assert.deepStrictEqual(t.used(), [0, 4]);
      } finally { fs.promises.lstat = lstat; await t.done(); }
    });
  }

  tmp.hooks();
});
