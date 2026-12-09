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
const {FsBroker, identity, roomForCopyBack} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['broker-copyself-']);
// (a validation's store and declared file, outside countinghouse's own tree,
// as a runtime's are)
const outTmp = require('../helpers/test-tmp').forFile(['copyself-validate-'], {base: require('os').tmpdir()});

const WIN = process.platform === 'win32';

async function setup(mode, quota, declareFile, dataEnds, hardened) {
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
  // (dataEnds: a per-session or validating worker's broker, its /data
  // ending with it; hardened: the server's --hardened)
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', quota, dataEnds, hardened: hardened === true, report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {dirs, broker, reports, done: () => broker.closeAll()};
}
// (a staged source's name, should one be left in the folder)
const leftovers = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.countinghouse-copy-'));

describe('fs-broker 51: a copy onto its own source on a volume with no file ids', function() {
  this.timeout(30000);
  let saved;
  let savedOpen;
  let savedStatfs;
  let savedLstat;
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
    savedLstat = fsp.lstat;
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
    fsp.lstat = savedLstat;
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
    // (as the destination is cut: the stage there, counted past the limit)
    let staged = null;
    FileHandle.prototype.truncate = function(...a) { staged = [quota.bytes, quota.entries]; return own.truncate.apply(this, a); };
    await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    Object.assign(FileHandle.prototype, own);
    assert.deepStrictEqual(staged, [20, 2], 'counted while staged');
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

  it('a room check that throws fails the copy before anything is cut, the stage removed', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    // (a throw, not a rejection: past the look's own catch)
    fsp.statfs = () => { throw new TypeError('not a look'); };
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/g']), (e) => e.code === 'EIO' && e.path === '/data/f' && e.dest === '/data/g');
    assert.deepStrictEqual({f: fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), left: leftovers(t.dirs.data), counted: [quota.bytes, quota.entries]},
      {f: 'the source', left: [], counted: [10, 1]});
  });

  it('the room for the copy back is asked of the destination\'s folder by the host\'s own path rules', async () => {
    const asked = [];
    fsp.statfs = async(p) => { asked.push(String(p)); return {bsize: 4096n, bavail: 100n}; };
    const got = [await roomForCopyBack(path.win32, 'C:\\d\\e\\f', 10, 0), await roomForCopyBack(path.posix, '/d/e/f', 10, 0)];
    assert.deepStrictEqual({got, asked}, {got: [true, true], asked: ['C:\\d\\e', '/d/e']});
  });

  it('the room asked for is in the volume\'s blocks: enough goes through, one block short fails before anything is cut', async () => {
    // (a source of 10000 bytes onto a file of 10, in 4096-byte blocks: 3
    // blocks for the copy back, less the 1 the cut frees, and 1 more)
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'x'.repeat(10000));
    const got = {};
    for (const avail of [3n, 2n]) {
      fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
      fsp.statfs = async(p, o) => { const st = await savedStatfs(p, o); st.bsize = 4096n; st.bavail = avail; return st; };
      got[avail] = await t.broker.handle('copyFile', ['/data/f', '/data/h']).then(() => 'ok', (e) => e.code);
      got[`${avail} h`] = fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8').length;
    }
    assert.deepStrictEqual(got, {'3': 'ok', '3 h': 10000, '2': 'ENOSPC', '2 h': 7});
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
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

  it('a truncate that fails without taking effect keeps the staged file too, the destination left whole', async () => {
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
    // (a failed truncate is never taken as not having cut: a volume's
    // status after it may be an old one)
    const kept = leftovers(t.dirs.data);
    assert.strictEqual(kept.length, 1, 'the staged file is kept');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, kept[0]), 'utf8'), 'the source');
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'the source');
    assert.deepStrictEqual([quota.bytes - before[0], quota.entries - before[1]], [10, 1]);
  });

  it('a copy onto a declared file stages the source in the module\'s /data, reporting nothing of the stage', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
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
      assert.strictEqual(at != null && fs.realpathSync(at), fs.realpathSync(d.dirs.data));
      assert.deepStrictEqual([leftovers(d.dirs.data), leftovers(d.dirs.tmp), leftovers(d.dirs.side)], [[], [], []]);
      // (the one report: the destination's -- the declared file opened by
      // its name, on a volume with no file ids, said once for that volume;
      // the stage, on the same volume here, adds none)
      assert.deepStrictEqual(d.reports, [`unverified ${d.dirs.file}`]);
    } finally {
      await d.done();
    }
  });

  it('a copy onto a declared file that fails once it is cut keeps its stage where a new start leaves it', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const d = await setup('audit', new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1}), true);
    try {
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      let cut = false;
      FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
      FileHandle.prototype.read = function(...a) {
        return cut ? Promise.reject(Object.assign(new Error('read failed'), {code: 'EIO'})) : own.read.apply(this, a);
      };
      await assert.rejects(d.broker.handle('copyFile', ['/data/f', d.dirs.file]), (e) => e.code === 'EIO');
      Object.assign(FileHandle.prototype, own);
      // (a worker's start empties /tmp, as emptyTmp does: the stage is
      // elsewhere, still holding the source)
      for (const n of fs.readdirSync(d.dirs.tmp)) fs.rmSync(path.join(d.dirs.tmp, n), {recursive: true, force: true});
      const kept = leftovers(d.dirs.data);
      assert.strictEqual(kept.length, 1, 'the staged file is kept');
      assert.strictEqual(fs.readFileSync(path.join(d.dirs.data, kept[0]), 'utf8'), 'the source');
    } finally {
      await d.done();
    }
  });

  // (a stage's open refused: a copy that goes through made none)
  const noStage = () => {
    fsp.open = (p, ...rest) => (path.basename(String(p)).startsWith('.countinghouse-copy-')
      ? Promise.reject(Object.assign(new Error('a stage was made'), {code: 'EPROTO'})) : savedOpen(p, ...rest));
  };

  // (a per-session worker: its /data, where a declared file's stage would
  // go, is removed when the session ends -- a stage kept there would go
  // with it. Refused, as enforce refuses this open: nothing staged, counted
  // or cut, the destination whole, reported as denied)
  it('in a per-session worker, a copy onto a declared file whose two ends can\'t be told apart is refused before anything is staged', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const q = new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1});
    const d = await setup('audit', q, true, true);
    try {
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      let staged = 0;
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged++;
        return savedOpen(p, ...rest);
      };
      let cut = false;
      FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
      await assert.rejects(d.broker.handle('copyFile', ['/data/f', d.dirs.file]), (e) => e.code === 'ENOENT' && e.path === '/data/f' && e.dest === d.dirs.file);
      assert.deepStrictEqual({staged, cut, file: fs.readFileSync(d.dirs.file, 'utf8'), counted: [q.bytes, q.entries],
        left: [leftovers(d.dirs.data), leftovers(d.dirs.tmp), leftovers(d.dirs.side)]},
      {staged: 0, cut: false, file: 'the declared file', counted: [10, 1], left: [[], [], []]});
      // (the kind of report a refusal makes, with the copy's destination;
      // the destination's open said once for its volume, as before)
      assert.deepStrictEqual(d.reports, [`unverified ${d.dirs.file}`, `denied ${d.dirs.file}`]);
      assert.ok(!d.reports.some((r) => /allowed/.test(r)));
    } finally {
      await d.done();
    }
  });

  // (a validation's worker: its /data, the validation's own folder, is
  // removed when it ends. Driven through the runtime's validation of a
  // probe module, in-process, as sandbox 75 does: the broker it makes, with
  // a declared file given, refuses the same copy while the validation runs)
  for (const mode of ['audit', 'enforce']) {
  describe(`a validation (${mode})`, () => {
    const options = require('../../lib/cli-options');
    const fsBroker = require('../../lib/fs-broker');
    const LOG = require('../../lib/logger');
    let was = null;
    let createForWorker = null;
    let file = null;
    let said = null;
    let got = null;
    before(() => {
      was = {workerThread: options.workerThread, moduleSandbox: options.moduleSandbox, moduleDataPath: options.moduleDataPath, logger: LOG.logger};
      createForWorker = fsBroker.createForWorker;
      if (WIN) return;
      // (the validator's log lines need the main thread's logger, as sandbox 75's)
      LOG.createLogger();
      const base = fs.realpathSync(outTmp.mkdtemp('copyself-validate-'));
      options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(base, 'store')});
      const side = path.join(base, 'side');
      fs.mkdirSync(side);
      file = path.join(side, 'cfg');
      fs.writeFileSync(file, 'the declared file');
      said = [];
      // (the validating worker's broker, given the declared file, drives the
      // copy once it is made)
      fsBroker.createForWorker = function(cfg) {
        const report = cfg.report;
        const given = Object.assign({}, cfg, {declared: [{path: file, access: 'rw'}], report: (rule, text) => { said.push(`${rule} ${text}`); return report(rule, text); }});
        return createForWorker.call(this, given).then(async(fsb) => {
          fs.writeFileSync(path.join(fsb.dirs.data, 'f'), 'the source');
          let staged = 0;
          fsp.open = (q, ...rest) => {
            if (path.basename(String(q)).startsWith('.countinghouse-copy-')) staged++;
            return savedOpen(q, ...rest);
          };
          let refused = null;
          try {
            await fsb.broker.handle('copyFile', ['/data/f', file]);
          } catch (e) {
            refused = [e.code, e.path, e.dest];
          } finally {
            fsp.open = savedOpen;
          }
          // (the source there, so the ENOENT is the refusal's, not a missing /data/f)
          got = {dataEnds: cfg.dataEnds, source: fs.readFileSync(path.join(fsb.dirs.data, 'f'), 'utf8'), refused, staged, file: fs.readFileSync(file, 'utf8'), left: leftovers(fsb.dirs.data), denied: said.filter((r) => r.startsWith('denied ')), escape: said.filter((r) => r.startsWith('escape '))};
          return fsb;
        });
      };
    });
    after(() => {
      LOG.logger = was.logger;
      fsBroker.createForWorker = createForWorker;
      options.setOptions({workerThread: was.workerThread, moduleSandbox: was.moduleSandbox, moduleDataPath: was.moduleDataPath});
    });
    it(`in a validating worker, a copy onto a declared file whose two ends can't be told apart is refused before anything is staged (${mode}${mode === 'enforce' ? ': at the source' : ''})`, function(done) {
      if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
      const ModuleManager = require('../../lib/module-manager');
      new ModuleManager().validateModuleSandboxed(path.join(__dirname, '..', 'fixtures', 'validate-probe'), 20000, (err) => {
        if (err) return done(err);
        try {
          // (audit: the validating worker's own refusal, denied; enforce:
          // the source's open, as any worker's, escape)
          // (a refused open names its own path only: the source's, under enforce)
          assert.deepStrictEqual(got, {dataEnds: true, source: 'the source', refused: mode === 'audit' ? ['ENOENT', '/data/f', file] : ['ENOENT', '/data/f', undefined], staged: 0, file: 'the declared file', left: [],
            denied: mode === 'audit' ? [`denied ${file}`] : [], escape: mode === 'enforce' ? ['escape /data/f'] : []});
          return done();
        } catch (e) { return done(e); }
      });
    });
  });
  }

  it('in a per-session worker, a copy onto a declared file whose two ends can be told apart still goes through', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const d = await setup('audit', new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1}), true, true);
    try {
      // (a volume that gives file ids: the checks as they are)
      Object.assign(identity, saved);
      noStage();
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      await d.broker.handle('copyFile', ['/data/f', d.dirs.file]);
      assert.strictEqual(fs.readFileSync(d.dirs.file, 'utf8'), 'the source');
      assert.deepStrictEqual(d.reports, []);
    } finally {
      await d.done();
    }
  });

  it('in a per-session worker, a copy onto a file in its own /data whose two ends can\'t be told apart is staged beside it, as before', async () => {
    const d = await setup('audit', new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1}), false, true);
    try {
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      fs.linkSync(path.join(d.dirs.data, 'f'), path.join(d.dirs.data, 'g'));
      let at = null;
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) at = path.dirname(String(p));
        return savedOpen(p, ...rest);
      };
      await d.broker.handle('copyFile', ['/data/f', '/data/g']);
      assert.strictEqual(fs.readFileSync(path.join(d.dirs.data, 'f'), 'utf8'), 'the source');
      assert.strictEqual(at != null && fs.realpathSync(at), fs.realpathSync(d.dirs.data));
      assert.deepStrictEqual(leftovers(d.dirs.data), []);
    } finally {
      await d.done();
    }
  });

  it('a copy onto the same file whose two names give two device ids (two mounts of one share) leaves it whole', async () => {
    // (the runtime's own identity checks, not the stub's. Each name is on
    // its own mount: looked at by its path, or through a descriptor opened
    // by it, it gives that mount's device id and no file id; a check that
    // skipped the stage across volumes would lose the source)
    Object.assign(identity, saved);
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    const mounts = new Map();
    for (const [name, dev] of [['f', 2001], ['g', 2002]]) {
      mounts.set(path.join(t.dirs.data, name), dev);
      mounts.set(path.join(fs.realpathSync(t.dirs.data), name), dev);
    }
    const devs = new Set();
    const asMounted = (st, dev) => {
      if (dev == null) return st;
      const big = typeof(st.dev) === 'bigint';
      st.dev = big ? BigInt(dev) : dev;
      st.ino = big ? 0n : 0;
      devs.add(String(dev));
      return st;
    };
    const byHandle = new WeakMap();
    const {lstat, stat} = fsp;
    let staged = 0;
    try {
      fsp.lstat = async(q, ...a) => asMounted(await lstat(q, ...a), mounts.get(String(q)));
      fsp.stat = async(q, ...a) => asMounted(await stat(q, ...a), mounts.get(String(q)));
      fsp.open = async(q, ...rest) => {
        if (path.basename(String(q)).startsWith('.countinghouse-copy-')) staged++;
        const fh = await savedOpen(q, ...rest);
        if (mounts.has(String(q))) byHandle.set(fh, mounts.get(String(q)));
        return fh;
      };
      FileHandle.prototype.stat = async function(...a) { return asMounted(await own.stat.apply(this, a), byHandle.get(this)); };
      await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    } finally {
      Object.assign(fsp, {lstat, stat, open: savedOpen});
      Object.assign(FileHandle.prototype, own);
    }
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), 'the source');
    assert.deepStrictEqual([...devs].sort(), ['2001', '2002'], 'each name its own device id');
    assert.strictEqual(staged, 1, 'the source was staged');
    assert.deepStrictEqual(leftovers(t.dirs.data), []);
  });

  // (as the destination is synced, after the copy back: something acts on
  // the stage's name)
  const atSync = (act) => {
    let cut = false;
    let done = false;
    FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
    FileHandle.prototype.sync = async function(...a) {
      if (cut && !done) { done = true; await act(); }
      return own.sync.apply(this, a);
    };
  };

  it('a stage another worker of the module removes during the copy, a file put at the name its descriptor then reads: that file left alone, counted once', async function() {
    if (process.platform !== 'linux') return this.skip(); // (a descriptor's path: /proc, Linux)
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
    // (the module's second worker: its own broker, the same folders and count)
    const w2 = new FsBroker({name: 'm', mode: 'audit', namespace: t.broker.ns, cwd: '/', quota, report: () => {}});
    let other = null;
    const read = [];
    const readlink = fsp.readlink;
    try {
      fsp.readlink = async(q, ...a) => {
        const r = await readlink(q, ...a);
        if (String(q).startsWith('/proc/self/fd/')) read.push(String(r));
        return r;
      };
      atSync(async() => {
        const [stage] = leftovers(t.dirs.data);
        await w2.handle('unlink', [`/data/${stage}`]);
        other = `${stage} (deleted)`;
        await w2.handle('writeFile', [`/data/${other}`, 'not the stage', 'w', 0o666]);
      });
      await t.broker.handle('copyFile', ['/data/f', '/data/g']);
    } finally {
      fsp.readlink = readlink;
      Object.assign(FileHandle.prototype, own);
      await w2.closeAll();
    }
    assert.ok(read.some((r) => r.endsWith(' (deleted)')), `the descriptor's path, read: ${JSON.stringify(read)}`);
    assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'the source');
    assert.strictEqual(other != null && fs.readFileSync(path.join(t.dirs.data, other), 'utf8'), 'not the stage');
    // (the source's 10 bytes and the second worker's file: the stage
    // counted once and released once)
    assert.deepStrictEqual([quota.bytes, quota.entries], [10 + 'not the stage'.length, 2]);
  });

  // (with the descriptor's path, Linux: the stage is removed where it
  // really is now; without it -- off Linux, or /proc not there -- what is at
  // its name is looked at, and a link or a folder there is not a file it
  // made: nothing is removed, the stage left where it was moved. A file put
  // there: with the descriptor's path, left; without it, on a volume with
  // no file ids, it can't be told from the stage and is removed by its
  // name: the module racing itself in its own folder, on a volume that
  // gives no ids, a stated limit)
  it('a stage renamed away during the copy, and a link, a folder or a file put at its name: a link or a folder is never removed, a file only where it can\'t be told from the stage', async () => {
    const got = {};
    const want = {};
    const readlink = fsp.readlink;
    for (const proc of (process.platform === 'linux' ? ['proc', 'none'] : ['none'])) {
      for (const put of ['link', 'folder', 'file']) {
        fs.rmSync(t.dirs.data, {recursive: true});
        fs.mkdirSync(t.dirs.data);
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
        fs.linkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'g'));
        fs.writeFileSync(path.join(t.dirs.data, 'target'), 'the link\'s target');
        let at = null;
        let asked = 0;
        atSync(() => {
          const [stage] = leftovers(t.dirs.data);
          at = path.join(t.dirs.data, stage);
          fs.renameSync(at, path.join(t.dirs.data, 'moved'));
          if (put === 'link') fs.symlinkSync('target', at);
          else if (put === 'folder') fs.mkdirSync(at);
          else fs.writeFileSync(at, 'put there');
        });
        try {
          if (proc === 'none') {
            fsp.readlink = (q, ...a) => (String(q).startsWith('/proc/self/fd/')
              ? (asked++, Promise.reject(Object.assign(new Error('no /proc'), {code: 'ENOENT'}))) : readlink(q, ...a));
          }
          await t.broker.handle('copyFile', ['/data/f', '/data/g']);
        } finally {
          fsp.readlink = readlink;
          Object.assign(FileHandle.prototype, own);
        }
        const st = at == null ? null : fs.lstatSync(at, {throwIfNoEntry: false});
        const moved = path.join(t.dirs.data, 'moved');
        got[`${proc} ${put}`] = {g: fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), there: st == null ? null : (st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'folder' : st.isFile() ? 'file' : 'other'),
          target: fs.readFileSync(path.join(t.dirs.data, 'target'), 'utf8'), moved: fs.existsSync(moved) ? fs.readFileSync(moved, 'utf8') : null,
          asked: proc === 'none' && process.platform === 'linux' ? asked > 0 : null};
        want[`${proc} ${put}`] = {g: 'the source', there: put === 'file' && proc === 'none' ? null : put, target: 'the link\'s target', moved: proc === 'proc' ? null : 'the source',
          asked: proc === 'none' && process.platform === 'linux' ? true : null};
      }
    }
    assert.deepStrictEqual(got, want);
  });

  // (where the two can't be told by their ids, what is at the stage's name
  // at the end is removed only on the stage's own volume: a file there with
  // another device id is left, and the stage with it)
  it('at the end of a copy, a file at the stage\'s name on another volume is left alone, the stage kept, holding the source', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    const lstat = fsp.lstat;
    let looked = 0;
    fsp.lstat = async(q, ...a) => {
      const st = await lstat(q, ...a);
      // (the removal's look: the copy back done, the destination holding
      // the source; what is at the name then, on another device)
      if (path.basename(String(q)).startsWith('.countinghouse-copy-') && fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8') === 'the source') {
        looked++;
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {dev: st.dev + 1n});
      }
      return st;
    };
    try {
      await t.broker.handle('copyFile', ['/data/f', '/data/h']);
    } finally {
      fsp.lstat = lstat;
    }
    const left = leftovers(t.dirs.data);
    assert.deepStrictEqual({h: fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), looked: looked > 0, left: left.map((n) => fs.readFileSync(path.join(t.dirs.data, n), 'utf8'))},
      {h: 'the source', looked: true, left: ['the source']});
  });

  // (a stage whose own id can't be read, at its open nor again at its
  // removal, is never removed by its name: it is kept; one read again is
  // removed as any other)
  const stageStats = (failing) => {
    const n = {failed: 0};
    fsp.open = async(p, ...rest) => {
      const fh = await savedOpen(p, ...rest);
      if (path.basename(String(p)).startsWith('.countinghouse-copy-')) {
        const stat = fh.stat.bind(fh);
        let calls = 0;
        fh.stat = (...a) => {
          if (!failing(calls++)) return stat(...a);
          n.failed++;
          return Promise.reject(Object.assign(new Error('no id'), {code: 'EIO'}));
        };
      }
      return fh;
    };
    return n;
  };

  it('a stage whose own file id can\'t be read is kept at the end of the copy, holding the source', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    // (its open's read, and the removal's, the copy back done)
    const n = stageStats((call) => call === 0 || fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8') === 'the source');
    await t.broker.handle('copyFile', ['/data/f', '/data/h']);
    const left = leftovers(t.dirs.data);
    assert.deepStrictEqual({h: fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), failed: n.failed, left: left.map((n) => fs.readFileSync(path.join(t.dirs.data, n), 'utf8'))},
      {h: 'the source', failed: 2, left: ['the source']});
  });

  it('a stage whose own file id is read again at its removal is removed at the end of the copy', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    const n = stageStats((call) => call === 0);
    await t.broker.handle('copyFile', ['/data/f', '/data/h']);
    assert.deepStrictEqual({h: fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), failed: n.failed, left: leftovers(t.dirs.data)},
      {h: 'the source', failed: 1, left: []});
  });

  // (before the destination is cut: the destination as it was, the stage
  // whose id can't be read kept, whatever it holds)
  it('a stage whose own file id can\'t be read is kept where the copy fails before the destination is cut, the destination as it was', async () => {
    fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
    fs.writeFileSync(path.join(t.dirs.data, 'h'), 'another');
    // (its open's read, and the removal's, after the stage's sync failed)
    let synced = false;
    const n = stageStats((call) => call === 0 || synced);
    FileHandle.prototype.sync = function() { synced = true; return Promise.reject(Object.assign(new Error('sync'), {code: 'EIO'})); };
    await assert.rejects(t.broker.handle('copyFile', ['/data/f', '/data/h']), (e) => e.code === 'EIO');
    assert.deepStrictEqual({h: fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), failed: n.failed, left: leftovers(t.dirs.data).length}, {h: 'another', failed: 2, left: 1});
  });

  // (a per-session worker under enforce: such a copy onto a declared file
  // is refused as any such copy is, at the source's open, before the
  // per-session refusal is reached)
  it('in a per-session worker under enforce, a copy onto a declared file is refused at the source', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const q = new Quota({maxBytes: 100, maxEntries: 100, enforce: true, bytes: 10, entries: 1});
    const e = await setup('enforce', q, true, true);
    try {
      fs.writeFileSync(path.join(e.dirs.data, 'f'), 'the source');
      await assert.rejects(e.broker.handle('copyFile', ['/data/f', e.dirs.file]), (x) => x.code === 'ENOENT' && x.path === '/data/f');
      assert.deepStrictEqual({file: fs.readFileSync(e.dirs.file, 'utf8'), left: [leftovers(e.dirs.data), leftovers(e.dirs.side)], counted: [q.bytes, q.entries], reports: e.reports},
        {file: 'the declared file', left: [[], []], counted: [10, 1], reports: ['escape /data/f']});
    } finally {
      await e.done();
    }
  });

  // (under audit with --hardened a write whose file can't be told is
  // refused as enforce refuses it: the destination's open, which names that
  // path only, before the stage and before the per-session refusal)
  it('in a per-session worker under audit with --hardened, a copy onto a declared file is refused at its open, before anything is staged', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const q = new Quota({maxBytes: 100, maxEntries: 100, enforce: false, bytes: 10, entries: 1});
    const h = await setup('audit', q, true, true, true);
    let staged = 0;
    fsp.open = (p, ...rest) => {
      if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged++;
      return savedOpen(p, ...rest);
    };
    try {
      fs.writeFileSync(path.join(h.dirs.data, 'f'), 'the source');
      const refused = await h.broker.handle('copyFile', ['/data/f', h.dirs.file]).then(() => null, (x) => [x.code, x.path, x.dest]);
      assert.deepStrictEqual({refused, staged, file: fs.readFileSync(h.dirs.file, 'utf8'), left: [leftovers(h.dirs.data), leftovers(h.dirs.side)], counted: [q.bytes, q.entries], reports: h.reports},
        {refused: ['ENOENT', h.dirs.file, undefined], staged: 0, file: 'the declared file', left: [[], []], counted: [10, 1], reports: [`escape ${h.dirs.file}`]});
    } finally {
      await h.done();
    }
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

  it('under off a copy of a file onto its own name leaves it whole, with nothing staged', async () => {
    const o = await setup('off', null);
    try {
      noStage();
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      await o.broker.handle('copyFile', ['/data/f', '/data/f']);
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'), 'the source');
      assert.deepStrictEqual(leftovers(o.dirs.data), []);
    } finally {
      await o.done();
    }
  });

  it('under off a copy of a file onto a hard link of it leaves it whole', async () => {
    const o = await setup('off', null);
    try {
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      fs.linkSync(path.join(o.dirs.data, 'f'), path.join(o.dirs.data, 'g'));
      await o.broker.handle('copyFile', ['/data/f', '/data/g']);
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'), 'the source');
      assert.deepStrictEqual(leftovers(o.dirs.data), [], 'no staged file left');
    } finally {
      await o.done();
    }
  });

  it('under off a copy to a new name stages nothing', async () => {
    const o = await setup('off', null);
    try {
      noStage();
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      await o.broker.handle('copyFile', ['/data/f', '/data/n']);
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'n'), 'utf8'), 'the source');
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'), 'the source');
    } finally {
      await o.done();
    }
  });

  it('under off a copy onto another file it can\'t tell from the source stages the source first, and copies', async () => {
    const o = await setup('off', null);
    try {
      const staged = [];
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged.push(p);
        return savedOpen(p, ...rest);
      };
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      fs.writeFileSync(path.join(o.dirs.data, 'h'), 'something else, longer');
      await o.broker.handle('copyFile', ['/data/f', '/data/h']);
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'h'), 'utf8'), 'the source');
      assert.strictEqual(fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'), 'the source');
      assert.strictEqual(staged.length, 1, 'the source staged once');
      assert.deepStrictEqual(leftovers(o.dirs.data), [], 'the stage removed');
    } finally {
      await o.done();
    }
  });

  it('under off a copy onto a file outside its folders that it can\'t tell from the source stages the source beside it, and copies', async () => {
    const o = await setup('off', null);
    try {
      const staged = [];
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged.push(String(p));
        return savedOpen(p, ...rest);
      };
      const h = path.join(o.dirs.side, 'h');
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      fs.writeFileSync(h, 'something else, longer');
      await o.broker.handle('copyFile', ['/data/f', h]);
      assert.deepStrictEqual({h: fs.readFileSync(h, 'utf8'), f: fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'),
        stagedIn: staged.map((p) => path.dirname(p)), left: [leftovers(o.dirs.side), leftovers(o.dirs.data)]},
      {h: 'the source', f: 'the source', stagedIn: [o.dirs.side], left: [[], []]});
    } finally {
      await o.done();
    }
  });

  it('under off, in a per-session worker, a copy onto a declared file whose two ends can\'t be told apart is refused before anything is staged', async function() {
    if (WIN) return this.skip(); // (a declared file by its drive-letter path: the namespace's Windows cases)
    const d = await setup('off', null, true, true);
    try {
      fs.writeFileSync(path.join(d.dirs.data, 'f'), 'the source');
      let staged = 0;
      fsp.open = (p, ...rest) => {
        if (path.basename(String(p)).startsWith('.countinghouse-copy-')) staged++;
        return savedOpen(p, ...rest);
      };
      let cut = false;
      FileHandle.prototype.truncate = function(...a) { cut = true; return own.truncate.apply(this, a); };
      await assert.rejects(d.broker.handle('copyFile', ['/data/f', d.dirs.file]), (e) => e.code === 'ENOENT' && e.path === '/data/f' && e.dest === d.dirs.file);
      assert.deepStrictEqual({staged, cut, file: fs.readFileSync(d.dirs.file, 'utf8'),
        left: [leftovers(d.dirs.data), leftovers(d.dirs.tmp), leftovers(d.dirs.side)]},
      {staged: 0, cut: false, file: 'the declared file', left: [[], [], []]});
    } finally {
      await d.done();
    }
  });

  it('under off no room on the disk for the copy back, or a volume that can\'t say, fails the copy before anything is cut', async () => {
    const o = await setup('off', null);
    try {
      fs.writeFileSync(path.join(o.dirs.data, 'f'), 'the source');
      fs.linkSync(path.join(o.dirs.data, 'f'), path.join(o.dirs.data, 'g'));
      fs.writeFileSync(path.join(o.dirs.data, 'h'), 'another');
      fsp.statfs = async(p, opt) => { const st = await savedStatfs(p, opt); st.bavail = 0n; return st; };
      for (const to of ['g', 'h']) {
        await assert.rejects(o.broker.handle('copyFile', ['/data/f', `/data/${to}`]), (e) => e.code === 'ENOSPC' && e.path === '/data/f' && e.dest === `/data/${to}`);
      }
      fsp.statfs = () => Promise.reject(Object.assign(new Error('no answer'), {code: 'ENOSYS'}));
      await assert.rejects(o.broker.handle('copyFile', ['/data/f', '/data/h']), (e) => e.code === 'ENOSYS' && e.dest === '/data/h');
      assert.deepStrictEqual({f: fs.readFileSync(path.join(o.dirs.data, 'f'), 'utf8'), h: fs.readFileSync(path.join(o.dirs.data, 'h'), 'utf8'), left: leftovers(o.dirs.data)},
        {f: 'the source', h: 'another', left: []});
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

  // (one file's id known and the other's not, on one volume: "cannot tell"
  // where "different" would let the call through -- a copy is staged, and a
  // rename over a file gives nothing back -- as where neither is known)
  for (const none of [0n, -1n]) {
    const ids = none === 0n ? '0' : 'all ones';
    it(`a copy onto a file whose id is ${ids}, from one whose id is known, is staged`, async () => {
      Object.assign(identity, saved);
      fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
      fs.writeFileSync(path.join(t.dirs.data, 'h'), 'something else, longer');
      const dstIno = fs.statSync(path.join(t.dirs.data, 'h'), {bigint: true}).ino;
      let asked = 0;
      // (its id as the check reads it, and as its open file reads it)
      fsp.lstat = async(p, o) => {
        const st = await savedLstat(p, o);
        if (o != null && o.bigint === true && st.ino === dstIno) st.ino = none;
        return st;
      };
      FileHandle.prototype.stat = async function(o) {
        const st = await own.stat.call(this, o);
        if (o != null && o.bigint === true && st.ino === dstIno) { asked++; st.ino = none; }
        return st;
      };
      let staged = null;
      FileHandle.prototype.truncate = function(...a) { if (staged == null) staged = leftovers(t.dirs.data).length; return own.truncate.apply(this, a); };
      await t.broker.handle('copyFile', ['/data/f', '/data/h']);
      assert.ok(asked > 0, 'the destination\'s id read as given');
      assert.deepStrictEqual({staged, h: fs.readFileSync(path.join(t.dirs.data, 'h'), 'utf8'), left: leftovers(t.dirs.data)}, {staged: 1, h: 'the source', left: []});
    });

    it(`a rename over a file whose id is ${ids}, from one whose id is known, gives none of its count back`, async () => {
      Object.assign(identity, saved);
      fs.writeFileSync(path.join(t.dirs.data, 'f'), 'the source');
      await t.broker.handle('writeFile', ['/data/h', 'something else, longer', 'w']);
      const counted = [quota.bytes, quota.entries];
      const h = fs.realpathSync(path.join(t.dirs.data, 'h'));
      let asked = 0;
      fsp.lstat = async(p, o) => {
        const st = await savedLstat(p, o);
        if (o != null && o.bigint === true && String(p) === h) { asked++; st.ino = none; }
        return st;
      };
      await t.broker.handle('rename', ['/data/f', '/data/h']);
      assert.ok(asked > 0, 'the destination\'s id read as given');
      assert.strictEqual(fs.readFileSync(h, 'utf8'), 'the source');
      assert.deepStrictEqual([quota.bytes, quota.entries], counted, 'nothing given back');
    });
  }

  tmp.hooks();
  outTmp.hooks();
});
