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

async function setup(mode, quota) {
  const base = tmp.mkdtemp('broker-copyself-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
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
  let t;
  let quota;
  // (the stub for a volume with no file ids, set in the hooks; a quota
  // with the source's 10 bytes and 1 entry counted already)
  beforeEach(async () => {
    saved = {...identity};
    savedOpen = fsp.open;
    quota = new Quota({maxBytes: 100, maxEntries: 100, enforce: true, bytes: 10, entries: 1});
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
    const fh = await savedOpen(path.join(t.dirs.data, 'f'), 'r');
    const FileHandle = fh.constructor;
    await fh.close();
    const own = {truncate: FileHandle.prototype.truncate, read: FileHandle.prototype.read};
    let cut = false;
    try {
      FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
      FileHandle.prototype.read = function(...a) {
        return cut ? Promise.reject(Object.assign(new Error('read failed'), {code: 'EIO'})) : own.read.apply(this, a);
      };
      await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO');
    } finally {
      Object.assign(FileHandle.prototype, own);
    }
    const kept = leftovers(t.dirs.data);
    assert.strictEqual(kept.length, 1, 'the staged file is kept');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, kept[0]), 'utf8'), 'the source');
    // (counted as the files are now: the cut source's 0 bytes and the
    // staged file's 10, one entry each)
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 2]);
  });

  it('a stage over the quota fails the copy before anything is cut', async () => {
    quota.maxBytes = 15;
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'ENOSPC' && e.dest === '/data/g');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    // (onto another file, the same: refused, that file unchanged -- written
    // on the host, so counted outside this quota)
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/h']), (e) => e.code === 'ENOSPC' && e.dest === '/data/h');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), 'another');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
    assert.deepStrictEqual([quota.bytes, quota.entries], [10, 1]);
  });

  // (a stage's open refused: a copy that goes through made none)
  const noStage = () => {
    fsp.open = (p, ...rest) => (path.basename(String(p)).startsWith('.countinghouse-copy-')
      ? Promise.reject(Object.assign(new Error('a stage was made'), {code: 'EPROTO'})) : savedOpen(p, ...rest));
  };

  it('a copy onto the same file whose two names give two device ids (two mounts of one share) leaves it whole', async () => {
    // (the device ids taken as two volumes', were anything to read them so:
    // a check that skipped the stage across volumes would lose the source)
    identity.otherVolume = () => true;
    let staged = 0;
    fsp.open = (p, ...rest) => {
      if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged++;
      return savedOpen(p, ...rest);
    };
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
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
