'use strict';
// A copy onto its own source never truncates it, where the volume gives no
// file ids too. The broker skips the copy where the two ends are one file;
// on a volume that gives no file ids that check can't tell, and under audit
// (where an open whose file can't be told goes ahead) the destination's
// truncate landed on the source: the source's content was lost. The stub
// stands for such a volume, as in test 38 (F6): no identity known, every
// open untold.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, identity} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['broker-copyself-']);

async function setup(mode, quota, declareFile) {
  const base = tmp.mkdtemp('broker-copyself-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), side: path.join(base, 'side')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  // (declareFile: a file the operator declared read-write, in a folder that
  // isn't the module's)
  const declared = [];
  if (declareFile) {
    dirs.file = path.join(dirs.side, 'cfg');
    fs.writeFileSync(dirs.file, 'the declared file');
    declared.push({path: dirs.file, access: 'rw'});
  }
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared, protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', quota, report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {dirs, broker, reports, done: () => broker.closeAll()};
}
// (a staged source's name, should one be left in the folder)
const leftovers = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.countinghouse-copy-'));

describe('fs-broker 51: a copy onto its own source on a volume with no file ids', function() {
  this.timeout(30000);
  let saved;
  let savedOpen;
  let savedStatfs;
  let FileHandle;
  let own;
  let t;
  let quota;
  // (FileHandle's own methods, taken once before any test stubs them)
  before(async () => {
    const fh = await fsp.open(__filename, 'r');
    FileHandle = fh.constructor;
    await fh.close();
    own = {truncate: FileHandle.prototype.truncate, read: FileHandle.prototype.read, sync: FileHandle.prototype.sync, stat: FileHandle.prototype.stat};
  });
  // (the stub for a volume with no file ids, set in the hooks; a quota
  // with the source's 10 bytes and 1 entry counted already)
  beforeEach(async () => {
    t = null;
    saved = {...identity};
    savedOpen = fsp.open;
    savedStatfs = fsp.statfs;
    // (as the runtime builds it under audit: counting, never refusing)
    quota = new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1});
    t = await setup('audit', quota);
    identity.sameKnownFile = () => false;
    identity.differentKnownFile = () => false;
    identity.untoldFile = () => true;
  });
  afterEach(async () => {
    // (a stub of a check the broker may not have, taken away too)
    for (const k of Object.keys(identity)) if (!(k in saved)) delete identity[k];
    Object.assign(identity, saved);
    fsp.open = savedOpen;
    fsp.statfs = savedStatfs;
    Object.assign(FileHandle.prototype, own);
    if (t != null) await t.done();
  });

  it('a copy of a file onto its own name leaves it whole, with nothing staged', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    await t.broker.handle('copyFile', ['/data/f', '/data/f']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    // (the same real path: nothing to do, no staged file made or counted)
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  it('a copy of a file onto a hard link of it leaves it whole', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    assert.deepStrictEqual(leftovers(t.dirs.data), [], 'no staged file left');
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1], 'the staged file counted only while it was there');
  });

  it('a stage that can\'t be made fails the copy as a write in that folder would, before anything is cut', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    fsp.open = (p, ...rest) => (path.basename(String(p)).startsWith('.countinghouse-copy-')
      ? Promise.reject(Object.assign(new Error('refused'), {code: 'EACCES'})) : savedOpen(p, ...rest));
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EACCES' && e.path === '/data/f' && e.dest === '/data/g');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    // (onto another file, the same: refused, that file unchanged)
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/h']), (e) => e.code === 'EACCES' && e.dest === '/data/h');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), 'another');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  it('a copy back that fails once the destination is cut keeps the staged file, holding the source', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    // (any read after the destination's cut fails: the copy back)
    let cut = false;
    FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
    FileHandle.prototype.read = function(...a) {
      return cut ? Promise.reject(Object.assign(new Error('read failed'), {code: 'EIO'})) : own.read.apply(this, a);
    };
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO');
    Object.assign(FileHandle.prototype, own);
    const kept = leftovers(t.dirs.data);
    assert.strictEqual(kept.length, 1, 'the staged file is kept');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, kept[0]), 'utf8'), 'the source');
    // (counted as the files are now: the cut source's 0 bytes and the
    // staged file's 10, one entry each)
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 2]);
  });

  it('under audit a stage past the disk limit is counted, not refused: the copy goes through', async () => {
    quota.maxBytes = 15;
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  it('no room on the disk for the copy back, or a volume that can\'t say, fails the copy before anything is cut', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    const asked = [];
    fsp.statfs = async(p, o) => { asked.push(String(p)); const st = await savedStatfs(p, o); st.bavail = 0n; return st; };
    for (const to of ['g', 'h']) {
      await assert.rejects(t.broker.handle('copyFile', ['/data/f', `/data/${to}`]), (e) => e.code === 'ENOSPC' && e.path === '/data/f' && e.dest === `/data/${to}`);
    }
    fsp.statfs = () => Promise.reject(Object.assign(new Error('no answer'), {code: 'ENOSYS'}));
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/h']), (e) => e.code === 'ENOSYS' && e.dest === '/data/h');
    // (asked on the destination's volume; nothing changed, no stage left,
    // nothing counted)
    assert.ok(asked.length === 2 && asked.every((p) => fs.realpathSync(p) === fs.realpathSync(t.dirs.data)), asked.join(', '));
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), 'another');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  it('a stage that can\'t be synced fails the copy before anything is cut', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    FileHandle.prototype.sync = () => Promise.reject(Object.assign(new Error('sync failed'), {code: 'EIO'}));
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO' && e.dest === '/data/g');
    Object.assign(FileHandle.prototype, own);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  it('a copy back the destination can\'t sync, or a truncate that fails once it took effect, keeps the staged file', async () => {
    for (const how of ['sync', 'truncate']) {
      fs.rmSync(t.dirs.data, {recursive: true});
      fs.mkdirSync(t.dirs.data);
      fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
      fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
      const before = [quota.bytes, quota.entries];
      let cut = false;
      FileHandle.prototype.truncate = async function(...a) {
        await own.truncate.apply(this, a);
        cut = true;
        if (how === 'truncate') throw Object.assign(new Error('truncate failed'), {code: 'EIO'});
      };
      FileHandle.prototype.sync = function(...a) {
        return (cut && how === 'sync') ? Promise.reject(Object.assign(new Error('sync failed'), {code: 'EIO'})) : own.sync.apply(this, a);
      };
      await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO', how);
      Object.assign(FileHandle.prototype, own);
      const kept = leftovers(t.dirs.data);
      assert.strictEqual(kept.length, 1, `${how}: the staged file is kept`);
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, kept[0]), 'utf8'), 'the source', how);
      // (counted as the disk has it: the staged file kept; the destination
      // copied back whole, or, its truncate failed once it took effect,
      // counted as cut)
      const grew = how === 'sync' ? 10 : 0;
      assert.deepStrictEqual([quota.bytes - before[0], quota.entries - before[1]], [grew, 1], how);
    }
  });

  it('a truncate that fails without taking effect removes the staged file, the destination left whole', async () => {
    fs.rmSync(t.dirs.data, {recursive: true});
    fs.mkdirSync(t.dirs.data);
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    const before = [quota.bytes, quota.entries];
    FileHandle.prototype.truncate = async function() {
      throw Object.assign(new Error('truncate failed'), {code: 'EIO'});
    };
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO');
    Object.assign(FileHandle.prototype, own);
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'the source');
    assert.deepStrictEqual([quota.bytes - before[0], quota.entries - before[1]], [0, 0]);
  });

  it('a copy onto a declared file stages the source in the module\'s /tmp, reporting nothing of the stage', async () => {
    const d = await setup('audit', new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1}), true);
    try {
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      let at = null;
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) at = path.dirname(String(p));
        return savedOpen(p, ...rest);
      };
      await d.broker.handle('copyFile', ['/data/f', d.dirs.file]);
      assert.strictEqual(fs.readFileSync(d.dirs.file, 'utf8'), 'the source');
      assert.strictEqual(at != null && fs.realpathSync(at), fs.realpathSync(d.dirs.tmp));
      assert.deepStrictEqual([leftovers(d.dirs.tmp), leftovers(d.dirs.side)], [[], []]);
      // (the one report: the destination's -- the declared file opened by
      // its name, on a volume with no file ids, said once for that volume;
      // the stage, on the same volume here, adds none)
      assert.deepStrictEqual(d.reports, [`unverified ${d.dirs.file}`]);
    } finally {
      await d.done();
    }
  });

  // (a stage's open refused: a copy that goes through made none)
  const noStage = () => {
    fsp.open = (p, ...rest) => (path.basename(String(p)).startsWith('.countinghouse-copy-')
      ? Promise.reject(Object.assign(new Error('a stage was made'), {code: 'EPROTO'})) : savedOpen(p, ...rest));
  };

  it('a copy onto the same file whose two names give two device ids (two mounts of one share) leaves it whole', async () => {
    // (each descriptor's status gives its own device id, and no file id: a
    // check that skipped the stage across volumes would lose the source)
    const devs = new Set();
    FileHandle.prototype.stat = async function(...a) {
      const st = await own.stat.apply(this, a);
      const big = typeof(st.dev) === 'bigint';
      st.dev = big ? BigInt(this.fd) + 1000n : this.fd + 1000;
      st.ino = big ? 0n : 0;
      devs.add(String(st.dev));
      return st;
    };
    let staged = 0;
    fsp.open = (p, ...rest) => {
      if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged++;
      return savedOpen(p, ...rest);
    };
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    Object.assign(FileHandle.prototype, own);
    assert.ok(devs.size >= 2, 'two device ids read');
    assert.strictEqual(staged, 1, 'the source was staged');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
  });

  it('under enforce such a copy is refused, at the source, before anything is cut or staged', async () => {
    const q = new Quota({maxBytes: 100, maxEntries: 100, enforce: true, bytes: 10, entries: 1});
    const e = await setup('enforce', q);
    try {
      fs.writeFileSync(path.join(e.dirs.data, 'f'), 'the source');
      fs.linkSync(path.join(e.dirs.data, 'f'), path.join(e.dirs.data, 'g'));
      await assert.rejects(e.broker.handle('copyFile', ['/data/f', '/data/g']), (x) => x.code === 'ENOENT' && x.path === '/data/f');
      assert.strictEqual(fs.readFileSync(path.join(e.dirs.data, 'f'), 'utf8'), 'the source');
      assert.deepStrictEqual(leftovers(e.dirs.data), []);
      assert.deepStrictEqual([q.bytes, q.entries], [10, 1]);
    } finally {
      await e.done();
    }
  });

  it('under off a copy stages nothing, to a new name or onto another file', async () => {
    const o = await setup('off', new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1}));
    try {
      noStage();
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      fs.writeFileSync(path.join(o.dirs.data, 'h'), 'something else, longer');
      await o.broker.handle('copyFile', ['/data/f', '/data/n']);
      await o.broker.handle('copyFile', ['/data/f', '/data/h']);
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'n'), 'utf8'), 'the source');
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'h'), 'utf8'), 'the source');
    } finally {
      await o.done();
    }
  });

  it('a copy onto another file there still copies', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'something else, longer');
    await t.broker.handle('copyFile', ['/data/f', '/data/h']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), 'the source');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
  });
});
