// The disk quota counts a write where it lands: an operator's link between
// a declared folder (never counted) and /data (counted) never moves a
// write out of the count, nor a declared folder's files into it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['quota-root-']);

const WIN = process.platform === 'win32';

async function setup(mode) {
  const base = fs.realpathSync(tmp.mkdtemp('quota-root-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const reports = [];
  const report = (rule, target) => reports.push(`${rule} ${target}`);
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [{path: dirs.decl, access: 'rw'}], protectedPaths: [], mode});
  await namespace.prepare();
  const quota = new Quota({maxBytes: 1e6, maxEntries: 1000, enforce: mode === 'enforce', report});
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota});
  return {base, dirs, broker, reports, quota, done: () => broker.closeAll()};
}

// (the operator's link, made on the host: a module can't make one that
// leaves its own folder -- symlink's rules)
const hostLink = (ctx, target, at) => {
  try { fs.symlinkSync(target, at, 'dir'); return true; } catch (e) {
    if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) { ctx.skip(); return false; }
    throw e;
  }
};

describe('fs-broker 40: the quota counts a write where it lands', function() {
  this.timeout(20000);

  for (const mode of ['enforce', 'audit']) {
    // (an operator's link in either form, absolute or relative; through the
    // relative one, whose ".." climbs out of the folder holding it, a
    // mkdir -p of a folder not there yet isn't tried here: the walk that
    // places it answers as outside, a follow-up)
    for (const form of ['absolute', 'relative']) it(`a write through a declared folder's ${form} link into /data is counted (${mode})`, async function() {
      if (WIN) return this.skip(); // (a declared folder by its drive-letter path: the namespace's Windows cases)
      const t = await setup(mode);
      try {
        if (!hostLink(this, form === 'absolute' ? t.dirs.data : path.join('..', 'data'), path.join(t.dirs.decl, 'to-data'))) return;
        assert.strictEqual(fs.realpathSync(path.join(t.dirs.decl, 'to-data')), t.dirs.data);
        const via = path.posix.join(t.dirs.decl.split(path.sep).join('/'), 'to-data');
        await t.broker.handle('writeFile', [`${via}/f`, Buffer.alloc(500), 'w', 0o666]);
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [500, 1], 'writeFile');
        const fd = await t.broker.handle('open', [`${via}/g`, 'w']);
        await t.broker.handle('write', [fd, Buffer.alloc(300), null]);
        await t.broker.handle('close', [fd]);
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [800, 2], 'open and write');
        if (form === 'absolute') {
          await t.broker.handle('mkdir', [`${via}/a/b`, {recursive: true}]);
          assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [800, 4], 'mkdir -p');
          assert.ok(fs.existsSync(path.join(t.dirs.data, 'a', 'b')));
        }
        await t.broker.handle('unlink', [`${via}/f`]);
        await t.broker.handle('unlink', [`${via}/g`]);
        if (form === 'absolute') await t.broker.handle('rm', [`${via}/a`, {recursive: true}]);
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [0, 0], 'given back');
      } finally { await t.done(); }
    });

    for (const form of ['absolute', 'relative']) it(`a copy through a declared folder's ${form} link onto a file in /data counts the file it replaced (${mode})`, async function() {
      if (WIN) return this.skip(); // (a declared folder by its drive-letter path: the namespace's Windows cases)
      const t = await setup(mode);
      try {
        const decl = t.dirs.decl.split(path.sep).join('/');
        fs.writeFileSync(path.join(t.dirs.data, 'f'), Buffer.alloc(400));
        t.quota.settle(0, 0, 400, 1);
        fs.writeFileSync(path.join(t.dirs.decl, 'src'), Buffer.alloc(100));
        if (!hostLink(this, form === 'absolute' ? path.join(t.dirs.data, 'f') : path.join('..', 'data', 'f'), path.join(t.dirs.decl, 'lnk'))) return;
        await t.broker.handle('copyFile', [`${decl}/src`, `${decl}/lnk`]);
        assert.strictEqual(fs.statSync(path.join(t.dirs.data, 'f')).size, 100, 'the copy landed in /data');
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [100, 1], 'the 400 it replaced given back, no new name');
        await t.broker.handle('copyFile', [`${decl}/src`, `${decl}/lnk`]);
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [100, 1], 'again: as it was');
      } finally { await t.done(); }
    });

    // (made by one name, removed by the other, both ways: the count and its
    // release always on one side -- what counting by the path named kept,
    // through three layouts the attribution before it got wrong; the last
    // a mkdir -p through a linked folder whose parent wasn't there yet,
    // now placed where the link leads)
    for (const form of ['absolute', 'relative']) it(`made through the ${form} link and removed by the direct path, and the reverse: the count comes back, never below (${mode})`, async function() {
      if (WIN) return this.skip(); // (a declared folder by its drive-letter path: the namespace's Windows cases)
      const t = await setup(mode);
      try {
        const decl = t.dirs.decl.split(path.sep).join('/');
        const via = `${decl}/to-data`;
        if (!hostLink(this, form === 'absolute' ? t.dirs.data : path.join('..', 'data'), path.join(t.dirs.decl, 'to-data'))) return;
        if (!hostLink(this, path.join(t.dirs.data, 'gone'), path.join(t.dirs.decl, 'to-gone'))) return;
        fs.writeFileSync(path.join(t.dirs.decl, 'src'), Buffer.alloc(100));
        // (from a count of /data's own file, never from nothing: the quota
        // never goes below nothing, so from nothing a release given twice
        // would be lost there and still match each step's count; from this
        // one, the comparison sees it)
        fs.writeFileSync(path.join(t.dirs.data, 'own'), Buffer.alloc(1000));
        t.quota.settle(0, 0, 1000, 1);
        const BASE = [1000, 1];
        const counts = () => [t.quota.bytes - BASE[0], t.quota.entries - BASE[1]];
        const step = async(label, op, args, want) => {
          const out = await t.broker.handle(op, args);
          assert.deepStrictEqual(counts(), want, label);
          return out;
        };
        const pairs = {
          'mkdir -p, its parent missing past the link; rm -r direct': [
            ['mkdir', [`${via}/m1/a/b`, {recursive: true}], [0, 3]], ['rm', ['/data/m1', {recursive: true}], [0, 0]]],
          'mkdir -p direct; rm -r through the link': [
            ['mkdir', ['/data/m2/a/b', {recursive: true}], [0, 3]], ['rm', [`${via}/m2`, {recursive: true}], [0, 0]]],
          'writeFile through the link; unlink direct': [
            ['writeFile', [`${via}/w1`, Buffer.alloc(300), 'w', 0o666], [300, 1]], ['unlink', ['/data/w1'], [0, 0]]],
          'writeFile direct; unlink through the link': [
            ['writeFile', ['/data/w2', Buffer.alloc(300), 'w', 0o666], [300, 1]], ['unlink', [`${via}/w2`], [0, 0]]],
          'copyFile onto a file through the link; unlink direct': [
            ['writeFile', ['/data/c1', Buffer.alloc(400), 'w', 0o666], [400, 1]],
            ['copyFile', [`${decl}/src`, `${via}/c1`], [100, 1]], ['unlink', ['/data/c1'], [0, 0]]],
          'copyFile onto a file direct; unlink through the link': [
            ['writeFile', [`${via}/c2`, Buffer.alloc(400), 'w', 0o666], [400, 1]],
            ['copyFile', [`${decl}/src`, '/data/c2'], [100, 1]], ['unlink', [`${via}/c2`], [0, 0]]],
          'rename within /data by both names, onto a file; unlink': [
            ['writeFile', ['/data/r1', Buffer.alloc(200), 'w', 0o666], [200, 1]],
            ['rename', [`${via}/r1`, '/data/r2'], [200, 1]],
            ['rename', ['/data/r2', `${via}/r3`], [200, 1]],
            ['writeFile', ['/data/r4', Buffer.alloc(50), 'w', 0o666], [250, 2]],
            ['rename', [`${via}/r3`, '/data/r4'], [200, 1]],
            ['unlink', [`${via}/r4`], [0, 0]]],
          'rename onto a file named through the link; unlink direct': [
            ['writeFile', ['/data/t1', Buffer.alloc(200), 'w', 0o666], [200, 1]],
            ['writeFile', ['/data/t2', Buffer.alloc(50), 'w', 0o666], [250, 2]],
            ['rename', ['/data/t1', `${via}/t2`], [200, 1]],
            ['unlink', ['/data/t2'], [0, 0]]],
          'truncate through the link; unlink direct': [
            ['writeFile', ['/data/u1', Buffer.alloc(400), 'w', 0o666], [400, 1]],
            ['truncate', [`${via}/u1`, 100], [100, 1]],
            ['unlink', ['/data/u1'], [0, 0]]]
        };
        // (through the relative link no mkdir -p of a folder not there yet:
        // the follow-up above)
        const through = (args) => typeof(args[0]) === 'string' && args[0].startsWith(via);
        for (const [label, steps] of Object.entries(pairs)) {
          if (form === 'relative' && steps.some(([op, args]) => op === 'mkdir' && through(args))) continue;
          for (const [op, args, want] of steps) await step(`${label}: ${op} ${args[0]}`, op, args, want);
        }
        // (by a descriptor opened through the link: an open that truncates,
        // then a write and an ftruncate on it)
        await step('open w through the link: setup', 'writeFile', ['/data/o1', Buffer.alloc(400), 'w', 0o666], [400, 1]);
        const fd = await step('open w through the link onto a file: truncated', 'open', [`${via}/o1`, 'w'], [0, 1]);
        await step('a write on it', 'write', [fd, Buffer.alloc(300), null], [300, 1]);
        await step('ftruncate on it', 'ftruncate', [fd, 100], [100, 1]);
        await step('close', 'close', [fd], [100, 1]);
        await step('unlink direct', 'unlink', ['/data/o1'], [0, 0]);
        // (a mkdir -p through the declared folder's link to a folder of
        // /data not there: the kernel's own refusal, nothing left counted)
        await assert.rejects(t.broker.handle('mkdir', [`${decl}/to-gone/a`, {recursive: true}]));
        assert.deepStrictEqual(counts(), [0, 0], 'a refused mkdir -p through a link to nothing');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data), ['own'], 'nothing left in /data but its own file');
      } finally { await t.done(); }
    });

    // (both forms of the operator's link: a relative one, which an enforce
    // spawn starts with, and an absolute one, which it refuses to start with
    // (lib/fs-broker/index.js's walk) -- kept under enforce too, as the
    // broker's own check, for a link made while the module runs)
    for (const form of ['absolute', 'relative']) it(`a write through /data's ${form} link into a declared folder is not counted (${mode})`, async function() {
      const t = await setup(mode);
      try {
        if (!hostLink(this, form === 'absolute' ? t.dirs.decl : path.join('..', 'decl'), path.join(t.dirs.data, 'to-decl'))) return;
        assert.strictEqual(fs.realpathSync(path.join(t.dirs.data, 'to-decl')), t.dirs.decl);
        await t.broker.handle('writeFile', ['/data/to-decl/f', Buffer.alloc(500), 'w', 0o666]);
        const fd = await t.broker.handle('open', ['/data/to-decl/g', 'w']);
        await t.broker.handle('write', [fd, Buffer.alloc(300), null]);
        await t.broker.handle('close', [fd]);
        // (a mkdir -p through the absolute form only: through the relative
        // one, whose ".." climbs out of /data on the way, the walk that
        // places a path not there yet answers as outside -- a follow-up)
        if (form === 'absolute') {
          await t.broker.handle('mkdir', ['/data/to-decl/a/b', {recursive: true}]);
          assert.ok(fs.existsSync(path.join(t.dirs.decl, 'a', 'b')));
        }
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [0, 0], 'nothing landed in /data');
        // (and its removal gives nothing back that wasn't counted)
        fs.writeFileSync(path.join(t.dirs.data, 'own'), Buffer.alloc(100));
        t.quota.settle(0, 0, 100, 1);
        await t.broker.handle('unlink', ['/data/to-decl/f']);
        if (form === 'absolute') await t.broker.handle('rm', ['/data/to-decl/a', {recursive: true}]);
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [100, 1], 'the count of /data\'s own file stands');
      } finally { await t.done(); }
    });

    // (a module can move a link the operator made, and a relative one then
    // leads elsewhere: a write through it is counted where it now lands)
    it(`a write through an operator's relative link the module moved is counted where it now leads (${mode})`, async function() {
      if (WIN) return this.skip(); // (a declared folder by its drive-letter path: the namespace's Windows cases)
      const t = await setup(mode);
      try {
        const decl = t.dirs.decl.split(path.sep).join('/');
        fs.writeFileSync(path.join(t.dirs.data, 'own'), Buffer.alloc(1000));
        t.quota.settle(0, 0, 1000, 1);
        const counts = () => [t.quota.bytes, t.quota.entries];
        // /data/a/l -> ../decl leads to /data/decl (not there); moved to
        // /data/l, it leads to the declared folder
        fs.mkdirSync(path.join(t.dirs.data, 'a'));
        if (!hostLink(this, path.join('..', 'decl'), path.join(t.dirs.data, 'a', 'l'))) return;
        // the declared folder's b/l -> ../data leads to decl/data (not
        // there); moved to decl/l, it leads to /data
        fs.mkdirSync(path.join(t.dirs.decl, 'b'));
        if (!hostLink(this, path.join('..', 'data'), path.join(t.dirs.decl, 'b', 'l'))) return;
        t.quota.settle(0, 0, 0, 1); // (/data/a)
        await t.broker.handle('rename', ['/data/a/l', '/data/l']);
        await t.broker.handle('rename', [`${decl}/b/l`, `${decl}/l`]);
        assert.strictEqual(fs.realpathSync(path.join(t.dirs.data, 'l')), t.dirs.decl);
        assert.strictEqual(fs.realpathSync(path.join(t.dirs.decl, 'l')), t.dirs.data);
        assert.deepStrictEqual(counts(), [1000, 2], 'moving the links counts nothing');
        await t.broker.handle('writeFile', ['/data/l/into-decl', Buffer.alloc(300), 'w', 0o666]);
        assert.ok(fs.existsSync(path.join(t.dirs.decl, 'into-decl')));
        assert.deepStrictEqual(counts(), [1000, 2], 'landed in the declared folder: not counted');
        await t.broker.handle('writeFile', [`${decl}/l/into-data`, Buffer.alloc(200), 'w', 0o666]);
        assert.ok(fs.existsSync(path.join(t.dirs.data, 'into-data')));
        assert.deepStrictEqual(counts(), [1200, 3], 'landed in /data: counted');
        await t.broker.handle('unlink', ['/data/l/into-decl']);
        assert.deepStrictEqual(counts(), [1200, 3], 'removed from the declared folder: nothing given back');
        await t.broker.handle('unlink', [`${decl}/l/into-data`]);
        assert.deepStrictEqual(counts(), [1000, 2], 'removed from /data: given back');
        assert.deepStrictEqual(t.reports, [], 'nothing refused or reported');
      } finally { await t.done(); }
    });

    // (an operator's link to nothing yet, between a declared folder and
    // /data, either way: no write goes through it in either mode -- refused
    // before the open, link-dangling -- so nothing is made at its target and
    // neither side's count moves; the name holding it never decides where a
    // file lands)
    it(`a write through an operator's link to nothing, either way, is refused and counted nowhere (${mode})`, async function() {
      if (WIN) return this.skip(); // (a create-new through a link to nothing on Windows: danglingLeaf's own cases)
      const t = await setup(mode);
      try {
        const decl = t.dirs.decl.split(path.sep).join('/');
        fs.writeFileSync(path.join(t.dirs.data, 'src'), Buffer.alloc(100));
        t.quota.settle(0, 0, 100, 1);
        const ways = {
          'a declared folder\'s link into /data': {at: path.join(t.dirs.decl, 'new'), to: path.join(t.dirs.data, 'nf'), v: `${decl}/new`},
          '/data\'s link into a declared folder': {at: path.join(t.dirs.data, 'new'), to: path.join(t.dirs.decl, 'nf'), v: '/data/new'}
        };
        for (const [way, {at, to, v}] of Object.entries(ways)) {
          if (!hostLink(this, to, at)) return;
          const ops = [
            ['writeFile', [v, Buffer.alloc(300), 'w', 0o666]],
            ['writeFile', [v, Buffer.alloc(300), 'a', 0o666]],
            ['open', [v, 'w']],
            ['open', [v, 'a']],
            ['copyFile', ['/data/src', v]]
          ];
          t.reports.length = 0;
          for (const [op, args] of ops) {
            await assert.rejects(t.broker.handle(op, args), (e) => e.code === 'ENOENT', `${way}: ${op} ${args[1]}`);
            assert.strictEqual(fs.existsSync(to), false, `${way}: ${op} made nothing at the target`);
            assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [100, 1], `${way}: ${op} counted nowhere`);
          }
          // (reported once: the broker reports a rule at a name once)
          assert.deepStrictEqual(t.reports.map((r) => r.split(' ')[0]), ['link-dangling'], `${way}: reported`);
        }
      } finally { await t.done(); }
    });

    // (a module's own links stay in the folder that holds them -- no "..",
    // no absolute target -- and a folder holding them never moves to
    // another root: a rename across roots is EXDEV, both ways)
    it(`a folder holding the module's own links never moves between /data and a declared folder (${mode})`, async function() {
      if (WIN) return this.skip(); // (a module's symlink on Windows: the cross-OS cases of 38)
      const t = await setup(mode);
      try {
        const decl = t.dirs.decl.split(path.sep).join('/');
        await t.broker.handle('mkdir', ['/data/d']);
        await t.broker.handle('writeFile', ['/data/d/x', 'own', 'w', 0o666]);
        await t.broker.handle('symlink', ['x', '/data/d/l']);
        await assert.rejects(t.broker.handle('rename', ['/data/d', `${decl}/d`]), (e) => e.code === 'EXDEV');
        await t.broker.handle('mkdir', [`${decl}/e`]);
        await t.broker.handle('symlink', ['y', `${decl}/e/l`]);
        await assert.rejects(t.broker.handle('rename', [`${decl}/e`, '/data/e']), (e) => e.code === 'EXDEV');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['e']);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['d']);
        // (nor can a link of its own climb out of the folder that holds it)
        for (const target of ['../x', `${t.dirs.data}/d/x`]) {
          await assert.rejects(t.broker.handle('symlink', [target, `${decl}/e/up`]), (e) => e.code === 'EPERM', target);
        }
      } finally { await t.done(); }
    });
  }

  tmp.hooks();
});
