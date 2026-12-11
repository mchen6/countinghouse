// A read-only root inside a root the module can write: the folders and links
// on the way between them, and the inner root itself, are busy to a rename,
// a removal or a replacement, by any spelling, so the inner root's name
// always leads to the folder declared; and an inner root that isn't there at
// start, or whose path can't be checked, is refused, since the module could
// make its folders through a link of its own.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const util = require('util');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, identity} = require('../../lib/fs-broker/broker');
const tmp = require('../helpers/test-tmp').forFile(['nested-pinned-']);
// (a spawn's folders outside the install, which no module may declare)
const outTmp = require('../helpers/test-tmp').forFile(['nested-spawn-'], {base: require('os').tmpdir()});

const WIN = process.platform === 'win32';
// (a declared folder as a module declares it: on Windows without its drive
// letter, so a namespace path; the folders on the cwd's drive)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();
const vjoin = (...parts) => path.posix.join(...parts);

// (a link read or a look refused by the test: the stubs are the file's,
// installed and restored in its hooks; a test only says which paths they
// refuse, or that file ids are none, cleared after it)
const refuse = {readlink: null, readlinkTo: null, lstat: null, ids: false, realpath: null, realpathTo: null, stat: null, fold: null, ino: null, code: 'EACCES'};
// (refuse.fold: a volume that folds names, emulated -- the path a name in
// another case is looked at by, or null)
const folded = (p) => {
  const q = refuse.fold != null ? refuse.fold(String(p)) : null;
  return q != null ? q : p;
};
// (the host paths symlink and link were asked of the system at, this test)
const reached = [];

const answer = (pr) => pr.then(() => 'ok', (e) => e.code || String(e));

// W, declared writable; the folders `inner` declares, each by a path
// relative to W and its access; `before` makes the host's files in W.
async function setup(ctx, mode, inner, before) {
  const base = fs.realpathSync(tmp.mkdtemp('nested-pinned-'));
  if (!sameDrive(base)) { ctx.skip(); return null; }
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), w: path.join(base, 'W')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  if (before != null && before(dirs.w) === false) return null;
  const V = declaredAs(dirs.w);
  const declared = [{path: V, access: 'rw'}].concat(inner.map(([at, access]) => ({path: vjoin(V, at), access})));
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared, protectedPaths: [], mode});
  await namespace.prepare();
  const reports = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {W: dirs.w, V, dirs, namespace, broker, reports, done: () => broker.closeAll()};
}

// (an operator's link, made on the host)
const hostLink = (ctx, target, at) => {
  try { fs.symlinkSync(target, at, 'dir'); return true; } catch (e) {
    if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) { ctx.skip(); return false; }
    throw e;
  }
};

describe('fs-broker 48: a read-only root inside a writable root is pinned there', function() {
  this.timeout(20000);

  let real = null;
  before(() => {
    real = {readlink: fsp.readlink, lstat: fsp.lstat, known: identity.known, symlink: fsp.symlink, link: fsp.link, realpath: fsp.realpath, stat: fsp.stat};
    // (refuse.realpath: refused; refuse.realpathTo: another answer, or null)
    fsp.realpath = async(p, ...rest) => {
      const at = String(p);
      if (refuse.realpath != null && refuse.realpath(at)) throw Object.assign(new Error(`refused by the test: ${at}`), {code: refuse.code});
      const to = refuse.realpathTo != null ? refuse.realpathTo(at) : null;
      return to != null ? to : real.realpath.call(fsp, folded(p), ...rest);
    };
    fsp.stat = async(p, ...rest) => {
      if (refuse.stat != null && refuse.stat(String(p))) throw Object.assign(new Error(`refused by the test: ${p}`), {code: 'EACCES'});
      return real.stat.call(fsp, folded(p), ...rest);
    };
    fsp.symlink = (target, p, ...rest) => { reached.push(String(p)); return real.symlink.call(fsp, target, p, ...rest); };
    fsp.link = (from, p, ...rest) => { reached.push(String(p)); return real.link.call(fsp, from, p, ...rest); };
    // (refuse.ids: a volume that gives no file ids)
    identity.known = (st) => !refuse.ids && real.known(st);
    fsp.readlink = async(p, ...rest) => {
      if (refuse.readlink != null && refuse.readlink(String(p))) throw Object.assign(new Error(`refused by the test: ${p}`), {code: 'EIO'});
      // (refuse.readlinkTo: another answer, or null)
      const to = refuse.readlinkTo != null ? refuse.readlinkTo(String(p)) : null;
      return to != null ? to : real.readlink.call(fsp, p, ...rest);
    };
    fsp.lstat = async(p, ...rest) => {
      if (refuse.lstat != null && refuse.lstat(String(p))) throw Object.assign(new Error(`refused by the test: ${p}`), {code: refuse.code});
      const st = await real.lstat.call(fsp, folded(p), ...rest);
      // (refuse.ino: the file id a path's bigint stat gives instead, or null)
      const ino = refuse.ino != null && rest[0] != null && rest[0].bigint === true ? refuse.ino(String(p)) : null;
      return ino != null ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino}) : st;
    };
  });
  afterEach(() => {
    refuse.readlink = null;
    refuse.readlinkTo = null;
    refuse.lstat = null;
    refuse.ids = false;
    refuse.realpath = null;
    refuse.realpathTo = null;
    refuse.stat = null;
    refuse.fold = null;
    refuse.ino = null;
    refuse.code = 'EACCES';
    reached.length = 0;
  });
  after(() => {
    fsp.readlink = real.readlink;
    fsp.lstat = real.lstat;
    identity.known = real.known;
    fsp.symlink = real.symlink;
    fsp.link = real.link;
    fsp.realpath = real.realpath;
    fsp.stat = real.stat;
  });

  for (const mode of ['enforce', 'audit']) {
    describe(mode, () => {
      // (the probe's first route)
      it('a folder between them can\'t be renamed away and back, so the inner root\'s files stay the host\'s', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          fs.writeFileSync(path.join(W, 'x', 'vendor', 'file'), 'host');
        });
        if (t == null) return;
        try {
          assert.deepStrictEqual(t.namespace.refused, []);
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x`, `${t.V}/x2`])), 'EBUSY');
          assert.strictEqual(await answer(t.broker.handle('writeFile', [`${t.V}/x2/vendor/file`, 'module', 'w', 0o666])), 'ENOENT');
          assert.strictEqual(fs.readFileSync(path.join(t.W, 'x', 'vendor', 'file'), 'utf8'), 'host');
          assert.ok(!fs.existsSync(path.join(t.W, 'x2')));
        } finally { await t.done(); }
      });

      it('a folder between them can\'t be removed or replaced: rmdir, rm, and a rename onto it', async function() {
        const t = await setup(this, mode, [['x/y/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'y', 'vendor'), {recursive: true});
          fs.writeFileSync(path.join(W, 'x', 'y', 'vendor', 'file'), 'host');
          fs.mkdirSync(path.join(W, 'empty'));
        });
        if (t == null) return;
        try {
          assert.strictEqual(await answer(t.broker.handle('rmdir', [`${t.V}/x/y`])), 'EBUSY', 'rmdir');
          assert.strictEqual(await answer(t.broker.handle('rmdir', [`${t.V}/x`, {recursive: true}])), 'EBUSY', 'rmdir recursive');
          assert.strictEqual(await answer(t.broker.handle('rm', [`${t.V}/x/y`, {recursive: true, force: true}])), 'EBUSY', 'rm');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/empty`, `${t.V}/x/y`])), 'EBUSY', 'rename onto');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x/y`, `${t.V}/empty`])), 'EBUSY', 'rename away');
          assert.strictEqual(fs.readFileSync(path.join(t.W, 'x', 'y', 'vendor', 'file'), 'utf8'), 'host');
        } finally { await t.done(); }
      });

      // (the broker's answer, the name being there, in both modes and on
      // every platform: never asked of the system, which on Windows answers
      // EPERM for a link made at a folder)
      it('a link or a hard link made at a pinned name answers EEXIST, never asked of the system', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          fs.writeFileSync(path.join(W, 'f'), 'module');
        });
        if (t == null) return;
        try {
          // (the inner root itself is read-only, as before: refused first)
          const ro = mode === 'enforce' ? 'EROFS' : 'EACCES';
          for (const [at, want] of [['x', 'EEXIST'], ['x/vendor', ro]]) {
            assert.strictEqual(await answer(t.broker.handle('symlink', ['f', `${t.V}/${at}`])), want, `symlink at ${at}`);
            assert.strictEqual(await answer(t.broker.handle('link', [`${t.V}/f`, `${t.V}/${at}`])), want, `link at ${at}`);
          }
          assert.deepStrictEqual(reached, [], 'no link asked of the system at a pinned name');
          assert.ok(fs.statSync(path.join(t.W, 'x', 'vendor')).isDirectory());
        } finally { await t.done(); }
      });

      it('on a volume with no file ids, a pinned place is busy whatever is there now', async function() {
        const t = await setup(this, mode, [['ln/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          if (!hostLink(this, 'real', path.join(W, 'ln'))) return false;
        });
        if (t == null) return;
        try {
          // (the host puts a folder where the pinned link was)
          fs.unlinkSync(path.join(t.W, 'ln'));
          fs.mkdirSync(path.join(t.W, 'ln'));
          refuse.ids = true;
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/ln`, `${t.V}/ln2`])), 'EBUSY');
          assert.strictEqual(await answer(t.broker.handle('rmdir', [`${t.V}/ln`])), 'EBUSY');
        } finally { await t.done(); }
      });

      it('a name that can\'t be looked at, while any name is pinned, is busy', async function() {
        if (WIN) return this.skip(); // (a look refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          fs.mkdirSync(path.join(W, 'a', 'other'), {recursive: true});
        });
        if (t == null) return;
        try {
          // (in a folder that holds no pinned name)
          const other = path.join(t.W, 'a', 'other');
          refuse.lstat = (p) => p === other;
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/a/other`, `${t.V}/a/other2`])), 'EBUSY');
          refuse.lstat = null;
          assert.ok(fs.statSync(other).isDirectory());
        } finally { await t.done(); }
      });

      it('what isn\'t on the way stays the module\'s: a sibling, a file beside, a folder below W', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          fs.mkdirSync(path.join(W, 'x', 'other'));
          fs.mkdirSync(path.join(W, 'a'));
        });
        if (t == null) return;
        try {
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x/other`, `${t.V}/x/other2`])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('writeFile', [`${t.V}/x/f`, 'module', 'w', 0o666])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x/f`, `${t.V}/x/g`])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('unlink', [`${t.V}/x/g`])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/a`, `${t.V}/b`])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('rmdir', [`${t.V}/b`])), 'ok');
        } finally { await t.done(); }
      });

      it('a link on the way, as the inner root was declared, can\'t be removed, moved or replaced; nor can any link it goes through', async function() {
        const t = await setup(this, mode, [['ln/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          fs.writeFileSync(path.join(W, 'real', 'vendor', 'file'), 'host');
          if (!hostLink(this, 'ln2', path.join(W, 'ln')) || !hostLink(this, 'real', path.join(W, 'ln2'))) return false;
          fs.writeFileSync(path.join(W, 'f'), 'module');
        });
        if (t == null) return;
        try {
          assert.deepStrictEqual(t.namespace.refused, []);
          for (const name of ['ln', 'ln2']) {
            assert.strictEqual(await answer(t.broker.handle('unlink', [`${t.V}/${name}`])), 'EBUSY', `unlink ${name}`);
            assert.strictEqual(await answer(t.broker.handle('rm', [`${t.V}/${name}`])), 'EBUSY', `rm ${name}`);
            assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/${name}`, `${t.V}/moved`])), 'EBUSY', `rename ${name}`);
            assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/f`, `${t.V}/${name}`])), 'EBUSY', `rename onto ${name}`);
          }
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/real`, `${t.V}/moved`])), 'EBUSY', 'rename real');
          assert.strictEqual(fs.readlinkSync(path.join(t.W, 'ln')), 'ln2');
          assert.strictEqual(fs.readFileSync(path.join(t.W, 'real', 'vendor', 'file'), 'utf8'), 'host');
        } finally { await t.done(); }
      });

      it('a folder between them is busy by another case of its name, where the volume folds names', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          if (!fs.existsSync(path.join(t.W, 'X'))) return this.skip(); // (a volume that tells cases apart)
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/X`, `${t.V}/x2`])), 'EBUSY');
          assert.ok(fs.existsSync(path.join(t.W, 'x', 'vendor')));
        } finally { await t.done(); }
      });

      // (the probe's second route: with the root missing, a link of the
      // module's at W/x and the folders made where it leads make the
      // declared name lead where the module wrote)
      it('an inner root that isn\'t there at start refuses the start, says why, and stays read-only', async function() {
        const t = await setup(this, mode, [['x/y/vendor', 'r']]);
        if (t == null) return;
        try {
          const vendor = vjoin(t.V, 'x/y/vendor');
          assert.deepStrictEqual(t.namespace.refusedAtStart, [{path: vendor, reason: `is inside ${t.V}, which the module can write, and isn't there yet: create it before starting`}]);
          assert.deepStrictEqual(t.namespace.refused, []);
          assert.ok(t.namespace.roots.some((r) => r.vroot === vendor && !r.writable), 'kept, read-only');
          // (its folders not there either: outside, as on master)
          assert.strictEqual(await answer(t.broker.handle('mkdir', [`${vendor}/a`, {recursive: true}])), mode === 'enforce' ? 'ENOENT' : 'EACCES');
          assert.ok(!fs.existsSync(path.join(t.W, 'x', 'y', 'vendor')), 'nothing made');
        } finally { await t.done(); }
      });

      it('an inner root declared through a link to nothing yet is refused where the link stands and where it leads', async function() {
        const outside = fs.realpathSync(tmp.mkdtemp('nested-pinned-'));
        const t = await setup(this, mode, [], (W) => {
          if (!hostLink(this, path.join(W, 'later'), path.join(outside, 'into-w'))) return false;
          if (!hostLink(this, 'later', path.join(W, 'ln'))) return false;
        });
        if (t == null) return;
        try {
          const viaOutside = vjoin(declaredAs(outside), 'into-w/vendor');
          const viaW = vjoin(t.V, 'ln/vendor');
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: viaOutside, access: 'r'}, {path: viaW, access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart.map((r) => r.path), [viaOutside, viaW]);
        } finally { await t.done(); }
      });

      it('an inner root inside a writable root that isn\'t there yet either is refused', async function() {
        const base = fs.realpathSync(tmp.mkdtemp('nested-pinned-'));
        if (!sameDrive(base)) return this.skip();
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
        Object.values(dirs).forEach((d) => fs.mkdirSync(d));
        const V = declaredAs(path.join(base, 'W'));
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
          declared: [{path: V, access: 'rw'}, {path: vjoin(V, 'vendor'), access: 'r'}], protectedPaths: []});
        await ns.prepare();
        assert.deepStrictEqual(ns.refusedAtStart.map((r) => r.path), [vjoin(V, 'vendor')]);
      });

      it('an inner root with a file on its way is refused as one that can\'t be checked, not one to create', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => { fs.writeFileSync(path.join(W, 'x'), 'a file'); });
        if (t == null) return;
        try {
          const vendor = vjoin(t.V, 'x/vendor');
          assert.deepStrictEqual(t.namespace.refusedAtStart, [{path: vendor,
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked: ${path.join(t.W, 'x', 'vendor')} can't be checked (ENOTDIR)`}]);
        } finally { await t.done(); }
      });

      it('an inner root whose path can\'t be checked is refused, and says what failed', async function() {
        if (WIN) return this.skip(); // (a link read refused by a stub: the POSIX walk)
        const t0 = await setup(this, mode, [], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          fs.symlinkSync('real', path.join(W, 'ln'));
        });
        const ln = path.join(t0.W, 'ln');
        refuse.readlink = (p) => p === ln;
        try {
          const ns = createNamespace({moduleRoot: t0.dirs.app, dataDir: t0.dirs.data, tmpDir: t0.dirs.tmp, mode,
            declared: [{path: t0.W, access: 'rw'}, {path: path.join(ln, 'vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: path.join(ln, 'vendor'),
            reason: `is inside ${t0.W}, which the module can write, and its path can't be checked: the link ${ln} can't be read (EIO)`}]);
        } finally { await t0.done(); }
      });

      // (on a restart the links in W can be the module's own: past one, the
      // refusal names no path, nor any link's target)
      it('a refusal past a link of the module\'s own says nothing it chose', async function() {
        if (WIN) return this.skip(); // (a look refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'odd-TEXT-dir', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          await t.broker.handle('symlink', ['odd-TEXT-dir', `${t.V}/ln`]);
          refuse.lstat = (p) => p.includes('odd-TEXT');
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: vjoin(t.V, 'ln/vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vjoin(t.V, 'ln/vendor'),
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked`}]);
        } finally { await t.done(); }
      });

      // (a name outside every writable root that can't be looked at is
      // taken where realpath puts it; landing in W, that would skip the
      // folders on the way there, left unpinned)
      it('an inner root reached through a name outside W that can\'t be looked at, landing in W, is refused', async function() {
        if (WIN) return this.skip(); // (a look refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'a', 'b', 'vendor'), {recursive: true}); });
        if (t == null) return;
        const out = path.join(path.dirname(t.W), 'out');
        const ln = path.join(out, 'ln');
        try {
          fs.mkdirSync(out);
          fs.symlinkSync(path.join(t.W, 'a', 'b'), ln);
          refuse.lstat = (p) => p === ln;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: path.join(ln, 'vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.lstat = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: path.join(ln, 'vendor'),
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked: ${ln} can't be checked (EACCES)`}]);
        } finally { await t.done(); }
      });

      // (the operator's link to W itself, or to a link of the module's own
      // to '.': realpath can't tell them apart)
      for (const via of ['by the operator\'s link', 'through a link of the module\'s']) {
        it(`an inner root reached through a name outside W that can't be looked at, landing on W itself ${via}, is refused`, async function() {
          if (WIN) return this.skip(); // (a look refused by a stub: the POSIX walk)
          const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'a', 'vendor'), {recursive: true}); });
          if (t == null) return;
          const out = path.join(path.dirname(t.W), 'out');
          const ln = path.join(out, 'ln');
          try {
            fs.mkdirSync(out);
            if (via === 'by the operator\'s link') fs.symlinkSync(t.W, ln);
            else {
              assert.strictEqual(await answer(t.broker.handle('symlink', ['.', `${t.V}/l1`])), 'ok', 'the module\'s link');
              assert.strictEqual(fs.readlinkSync(path.join(t.W, 'l1')), '.', 'a link to W itself');
              fs.symlinkSync(path.join(t.W, 'l1'), ln);
            }
            refuse.lstat = (p) => p === ln;
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
              declared: [{path: t.V, access: 'rw'}, {path: path.join(ln, 'a', 'vendor'), access: 'r'}], protectedPaths: []});
            await ns.prepare();
            refuse.lstat = null;
            assert.deepStrictEqual(ns.refusedAtStart, [{path: path.join(ln, 'a', 'vendor'),
              reason: `is inside ${t.V}, which the module can write, and its path can't be checked: ${ln} can't be checked (EACCES)`}]);
          } finally { await t.done(); }
        });
      }

      // (the writable root not there yet either, reached through an
      // operator's link: the walk ends at it)
      it('an inner root reached through a link to a writable root not there yet is refused', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const ow = path.join(base, 'ow');
        const ol = path.join(base, 'ol');
        try {
          if (!hostLink(this, ow, ol)) return;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: declaredAs(ow), access: 'rw'}, {path: vjoin(declaredAs(ol), 'x/vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vjoin(declaredAs(ol), 'x/vendor'),
            reason: `is inside ${declaredAs(ow)}, which the module can write, and isn't there yet: create it before starting`}]);
        } finally { await t.done(); }
      });

      // (the writable root not there declared by a spelling the walk doesn't
      // use: its real path is then that spelling, as on Windows one without
      // a drive is, while the walk's places are resolved)
      it('an inner root reached through a link to a writable root not there yet, declared by another spelling, is refused', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const ow = path.join(base, 'ow');
        const ol = path.join(base, 'ol');
        const owSpelled = `${declaredAs(base)}/./ow`;
        try {
          if (!hostLink(this, ow, ol)) return;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owSpelled, access: 'rw'}, {path: vjoin(declaredAs(ol), 'x/vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vjoin(declaredAs(ol), 'x/vendor'),
            reason: `is inside ${owSpelled}, which the module can write, and isn't there yet: create it before starting`}]);
        } finally { await t.done(); }
      });

      // (a writable root not there at start, declared through an operator's
      // link or, where the volume folds names, in another case than its
      // folders': placed where it would be made, by the real path of its
      // nearest folder that is there, so it holds an inner root there, and
      // the module can make it and write in it by its name)
      it('a writable root not there yet, declared through an operator\'s link, holds an inner root where it would be made', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const ol = path.join(base, 'ol');
        const owVia = vjoin(declaredAs(ol), 'ow');
        const vendor = vjoin(declaredAs(base), 'ow/x/vendor');
        try {
          if (!hostLink(this, base, ol)) return;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owVia, access: 'rw'}, {path: vendor, access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vendor,
            reason: `is inside ${owVia}, which the module can write, and isn't there yet: create it before starting`}]);
        } finally { await t.done(); }
      });

      it('a writable root not there yet, declared through an operator\'s link, can be made and written by its name', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const ol = path.join(base, 'ol');
        const owVia = vjoin(declaredAs(ol), 'ow');
        let broker = null;
        try {
          if (!hostLink(this, base, ol)) return;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owVia, access: 'rw'}], protectedPaths: []});
          await ns.prepare();
          const reports = [];
          broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
          assert.deepStrictEqual([await answer(broker.handle('mkdir', [owVia])), await answer(broker.handle('writeFile', [`${owVia}/f`, 'module', 'w', 0o666]))], ['ok', 'ok']);
          assert.strictEqual(fs.readFileSync(path.join(base, 'ow', 'f'), 'utf8'), 'module');
          assert.deepStrictEqual(reports, []);
        } finally {
          if (broker != null) await broker.closeAll();
          await t.done();
        }
      });

      // (W/l -> ro, a link in W: one the module could have made in W/a and
      // moved to W/l before this start. Placed through it, the writable
      // root would be W/ro/cache, in the read-only root: kept as written, it
      // stays closed)
      it('a writable root not there yet, declared through a link in a root the module can write, stays closed: nothing lands in the read-only root it leads to', async function() {
        const t = await setup(this, mode, [['ro', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'ro'));
          fs.writeFileSync(path.join(W, 'ro', 'keep'), 'operator');
          try { fs.symlinkSync('ro', path.join(W, 'l'), 'dir'); } catch (e) { if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) return false; throw e; }
        });
        if (t == null) return this.skip();
        const cache = vjoin(t.V, 'l/cache');
        let broker = null;
        try {
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: vjoin(t.V, 'ro'), access: 'r'}, {path: cache, access: 'rw'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual([ns.refused, ns.refusedAtStart], [[], []]);
          assert.strictEqual(ns.roots.find((r) => r.vroot === cache).real, path.join(t.W, 'l', 'cache'), 'kept as written');
          const reports = [];
          broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
          const got = {mkdir: await answer(broker.handle('mkdir', [cache, {recursive: true}])), writeFile: await answer(broker.handle('writeFile', [`${cache}/f`, 'module', 'w', 0o666])), reports};
          // (the root kept as written holds nothing: by its own name, outside
          // -- ENOENT, and under audit EACCES for the write)
          assert.deepStrictEqual(got, mode === 'enforce' ?
            {mkdir: 'ENOENT', writeFile: 'ENOENT', reports: [`escape ${cache}`, `escape ${cache}/f`]} :
            {mkdir: 'EACCES', writeFile: 'EACCES', reports: [`escape ${cache}`, `denied ${cache}`, `escape ${cache}/f`, `denied ${cache}/f`]});
          assert.deepStrictEqual(fs.readdirSync(path.join(t.W, 'ro')), ['keep'], 'nothing made in the read-only root');
        } finally {
          if (broker != null) await broker.closeAll();
          await t.done();
        }
      });

      // (through a link to nothing: where it would be made is past the
      // link, which only a walk says, and the module makes nothing there)
      // (a protected path is placed the same way: one not there, named
      // through an operator's link, overlaps a writable root where it would
      // be made; one with a ".." after a link is where the kernel takes it)
      it('a protected path not there, named through an operator\'s link, overlaps a writable root where it would be made', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const ol = path.join(base, 'ol');
        try {
          if (!hostLink(this, t.W, ol)) return;
          const keys = path.join(ol, 'keys');
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}], protectedPaths: [keys]});
          await ns.prepare();
          assert.deepStrictEqual(ns.refused, [{path: t.V, reason: `overlaps countinghouse's ${keys}`}]);
        } finally { await t.done(); }
      });

      // (POSIX takes a ".." after the link it follows: W/deep/keys, in W.
      // Windows takes it as text before any link, as Node hands the system
      // the path: base\keys, beside W -- so there the folder declared at
      // base/keys overlaps it, and W doesn't)
      it('a protected path with a ".." after a link is placed where the system takes it', async function() {
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'deep', 'x'), {recursive: true}); });
        if (t == null) return;
        const base = path.dirname(t.W);
        const ln = path.join(base, 'ln');
        try {
          if (!hostLink(this, path.join(t.W, 'deep', 'x'), ln)) return;
          fs.mkdirSync(path.join(t.W, 'deep', 'keys'));
          fs.mkdirSync(path.join(base, 'keys'));
          const keys = `${ln}${path.sep}..${path.sep}keys`;
          const beside = vjoin(declaredAs(base), 'keys');
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: beside, access: 'rw'}], protectedPaths: [keys]});
          await ns.prepare();
          assert.deepStrictEqual(ns.refused, [{path: WIN ? beside : t.V, reason: `overlaps countinghouse's ${keys}`}]);
        } finally { await t.done(); }
      });

      // (a path not there, placed past a link, clashes where it is written
      // too: lib -> usr/lib, and usr/lib/ssl/certs -> etc/ssl/certs, as on
      // a merged-usr host)
      it('a path not there, placed past a link, still overlaps a protected path, or a declared folder, by its spelling: either way round', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        try {
          fs.mkdirSync(path.join(base, 'usr', 'lib', 'ssl'), {recursive: true});
          fs.mkdirSync(path.join(base, 'etc', 'ssl', 'certs'), {recursive: true});
          if (!hostLink(this, path.join(base, 'usr', 'lib'), path.join(base, 'lib'))) return;
          if (!hostLink(this, path.join(base, 'etc', 'ssl', 'certs'), path.join(base, 'usr', 'lib', 'ssl', 'certs'))) return;
          const lib = path.join(base, 'lib');
          const zz = path.join(base, 'usr', 'lib', 'ssl', 'certs', 'zz-missing');
          const got = [];
          for (const [protectedPath, declared] of [[lib, {path: declaredAs(zz), access: 'rw'}], [zz, {path: vjoin(declaredAs(lib), 'ssl'), access: 'r'}]]) {
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode, declared: [declared], protectedPaths: [protectedPath]});
            await ns.prepare();
            got.push(ns.refused);
          }
          assert.deepStrictEqual(got, [[{path: declaredAs(zz), reason: `overlaps countinghouse's ${lib}`}],
            [{path: vjoin(declaredAs(lib), 'ssl'), reason: `overlaps countinghouse's ${zz}`}]]);
        } finally { await t.done(); }
      });

      it('a writable root not there yet, declared through a link to nothing or as one, stays closed: neither made nor written', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const dl = path.join(base, 'dl');
        const owVia = vjoin(declaredAs(dl), 'ow');
        const owLink = vjoin(declaredAs(base), 'owl');
        let broker = null;
        try {
          if (!hostLink(this, path.join(base, 'nowhere'), dl)) return;
          if (!hostLink(this, path.join(base, 'nowhere2'), path.join(base, 'owl'))) return;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owVia, access: 'rw'}, {path: owLink, access: 'rw'}], protectedPaths: []});
          await ns.prepare();
          broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', report: () => {}});
          // (refused, or the kernel's own failure through the link: never made)
          const got = {};
          for (const at of [owVia, owLink]) {
            got[at] = [await answer(broker.handle('mkdir', [at, {recursive: true}])), await answer(broker.handle('writeFile', [`${at}/f`, 'module', 'w', 0o666]))];
          }
          assert.ok(Object.values(got).every((a) => a.every((x) => x === 'ENOENT' || x === 'EACCES')), JSON.stringify(got));
          assert.ok(!fs.existsSync(path.join(base, 'nowhere')) && !fs.existsSync(path.join(base, 'nowhere2')), 'nothing made');
        } finally {
          if (broker != null) await broker.closeAll();
          await t.done();
        }
      });

      it('a writable root not there yet, declared in another case than its folder\'s where the volume folds names, holds an inner root and can be made', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        if (!fs.existsSync(path.join(base, 'w'))) return this.skip(); // (a volume that tells cases apart: emulated below)
        const owOther = vjoin(declaredAs(base), 'w/ow');
        const vendor = vjoin(t.V, 'ow/x/vendor');
        let broker = null;
        try {
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owOther, access: 'rw'}, {path: vendor, access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vendor,
            reason: `is inside ${owOther}, which the module can write, and isn't there yet: create it before starting`}]);
          const alone = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owOther, access: 'rw'}], protectedPaths: []});
          await alone.prepare();
          broker = new FsBroker({name: 'm', mode, namespace: alone, cwd: '/', report: () => {}});
          assert.strictEqual(await answer(broker.handle('mkdir', [owOther])), 'ok');
          assert.ok(fs.existsSync(path.join(t.W, 'ow')), 'made in W');
        } finally {
          if (broker != null) await broker.closeAll();
          await t.done();
        }
      });

      // (the same, on any volume: W's name in another case looked at as W)
      it('a writable root not there yet, declared in another case than its folder\'s, holds an inner root where it would be made (a folding volume, emulated)', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const base = path.dirname(t.W);
        const other = path.join(base, 'w');
        const owOther = vjoin(declaredAs(base), 'w/ow');
        const vendor = vjoin(t.V, 'ow/x/vendor');
        try {
          refuse.fold = (p) => ((p === other || p.startsWith(`${other}${path.sep}`)) ? t.W + p.slice(other.length) : null);
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: owOther, access: 'rw'}, {path: vendor, access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.fold = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vendor,
            reason: `is inside ${owOther}, which the module can write, and isn't there yet: create it before starting`}]);
          // (placed by W's real path, the folded name's)
          assert.deepStrictEqual(ns.roots.filter((r) => r.vroot === owOther).map((r) => r.real), [path.join(t.W, 'ow')]);
        } finally { await t.done(); }
      });

      // (a path resolved on a drive written in lower case, as the working
      // directory's can be: the walk goes on in the case realpath gives, so
      // names the permission model refuses above a writable root don't make
      // the root look reached by another way)
      it('an inner root below names the permission model refuses, on a drive written in lower case, is walked on and pinned (Windows)', async function() {
        if (!WIN) return this.skip(); // (drives: Windows' rules)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        const lower = (p) => p[0].toLowerCase() + p.slice(1);
        const W = t.W.toUpperCase();
        const above = (p) => {
          const q = p.toUpperCase();
          return q !== W && W.startsWith(q.endsWith('\\') ? q : `${q}\\`);
        };
        try {
          refuse.code = 'ERR_ACCESS_DENIED';
          refuse.lstat = above;
          refuse.realpath = above;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: lower(t.W), access: 'rw'}, {path: lower(path.join(t.W, 'x', 'vendor')), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.lstat = null;
          refuse.realpath = null;
          assert.deepStrictEqual(ns.refusedAtStart, []);
          assert.ok(ns.pinned.some((n) => n.place.toUpperCase() === path.join(t.W, 'x').toUpperCase()), 'x pinned');
        } finally { await t.done(); }
      });

      // (the --hardened record keeps a path as it was handed over: a root
      // written with the drive in the other case finds it too -- Windows'
      // rules emulated, the record stubbed, so this runs everywhere)
      describe('the --hardened record, stubbed', () => {
        const known = require('../../lib/hardened-realpaths');
        const record = {'C:\\srv\\w': 'C:\\real\\w', 'd:\\srv\\v': 'D:\\real\\v'};
        let was = null;
        before(() => {
          was = {has: known.has, realpathSync: known.realpathSync};
          known.has = (p) => Object.prototype.hasOwnProperty.call(record, p);
          known.realpathSync = (p) => record[p];
        });
        after(() => {
          known.has = was.has;
          known.realpathSync = was.realpathSync;
        });

        it('a root the --hardened record holds is found there by either case of its drive letter (Windows\' rules, emulated)', async() => {
          const ns = createNamespace({moduleRoot: 'C:\\srv\\app', dataDir: 'C:\\srv\\data', tmpDir: 'C:\\srv\\tmp', mode, platform: 'win32',
            declared: [{path: 'c:\\srv\\w', access: 'rw'}, {path: 'D:\\srv\\v', access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(['c:\\srv\\w', 'D:\\srv\\v'].map((h) => ns.roots.find((r) => r.vroot === h).real), ['C:\\real\\w', 'D:\\real\\v']);
        });
      });

      // (a namespace whose paths are in another form than the host's, as the tests build:
      // the host answers in its own form, which is no place for a path in
      // the other's, so a path not there is kept as written, as before --
      // the host's answers emulated, so this runs everywhere)
      describe('a namespace for another system than the host\'s, the host\'s answers stubbed', () => {
        const other = WIN ? {platform: 'linux', top: '/', base: '/m/', answer: 'C:\\'} : {platform: 'win32', top: 'D:\\', base: 'D:\\m\\', answer: '/'};
        const at = (n) => other.base + n;
        let was = null;
        before(() => {
          was = {realpath: fsp.realpath, lstat: fsp.lstat};
          const gone = (q) => Promise.reject(Object.assign(new Error(`ENOENT, stubbed: ${q}`), {code: 'ENOENT'}));
          const ours = (q) => typeof(q) === 'string' && (q.startsWith(other.base) || q === other.base.slice(0, -1));
          fsp.realpath = (q, ...rest) => (q === other.top ? Promise.resolve(other.answer) : ours(q) ? gone(q) : was.realpath(q, ...rest));
          fsp.lstat = (q, ...rest) => (ours(q) ? gone(q) : was.lstat(q, ...rest));
        });
        after(() => {
          fsp.realpath = was.realpath;
          fsp.lstat = was.lstat;
        });

        it('a root not there is kept as written, not placed by the host\'s answer for a folder above it', async() => {
          const ns = createNamespace({moduleRoot: at('mod'), dataDir: at('data'), tmpDir: at('tmp'), mode, platform: other.platform,
            declared: [{path: at('w'), access: 'rw'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual([ns.refused, ns.refusedAtStart, ns.pinned], [[], [], []]);
          assert.deepStrictEqual(ns.roots.map((r) => r.real), [at('mod'), at('data'), at('tmp'), at('w')]);
          assert.strictEqual((ns.rootForReal(`${at('data')}${other.base.slice(-1)}x`) || {}).name, 'data');
        });
      });

      // (outside every writable root, a walk that couldn't be finished may
      // lead into one; past a file, it can't)
      it('an inner root whose path can\'t be checked, inside no writable root, is refused; one past a file is not', async function() {
        if (WIN) return this.skip(); // (a link read refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const out = path.join(path.dirname(t.W), 'out');
        const ln = path.join(out, 'ln');
        try {
          fs.mkdirSync(path.join(out, 'real', 'vendor'), {recursive: true});
          fs.writeFileSync(path.join(out, 'file'), 'a file');
          fs.symlinkSync('real', ln);
          refuse.readlink = (p) => p === ln;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: path.join(ln, 'vendor'), access: 'r'}, {path: path.join(out, 'file', 'vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.readlink = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: path.join(ln, 'vendor'),
            reason: `can't be checked (the link ${ln} can't be read (EIO)), and its path may pass through a folder the module can write`}]);
        } finally { await t.done(); }
      });

      it('an inner root reached through a name outside W that neither lstat nor realpath can look at is refused', async function() {
        if (WIN) return this.skip(); // (a look refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'a', 'vendor'), {recursive: true}); });
        if (t == null) return;
        const out = path.join(path.dirname(t.W), 'out');
        const ln = path.join(out, 'ln');
        try {
          fs.mkdirSync(out);
          fs.symlinkSync(path.join(t.W, 'a'), ln);
          refuse.lstat = (p) => p === ln;
          refuse.realpath = (p) => p === ln;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: path.join(ln, 'vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.lstat = null;
          refuse.realpath = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: path.join(ln, 'vendor'),
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked: ${ln} can't be checked (EACCES)`}]);
        } finally { await t.done(); }
      });

      it('an inner root inside a writable root that can\'t be looked at, other than not there, is refused', async function() {
        if (WIN) return this.skip(); // (a look refused by a stub)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          refuse.stat = (p) => p === t.W;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: vjoin(t.V, 'x/vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.stat = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: vjoin(t.V, 'x/vendor'),
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked: ${t.V} can't be checked (EACCES)`}]);
        } finally { await t.done(); }
      });

      // (Node's permission model refuses every name outside its grants,
      // the folders above a declared one included: outside every folder the
      // module can write, which are all granted)
      it('an inner root below names the permission model refuses is walked on; one found then in W, one not there and a link are refused', async function() {
        if (WIN) return this.skip(); // (looks refused by a stub: the POSIX walk)
        const t = await setup(this, mode, [], (W) => {
          fs.mkdirSync(path.join(W, 'a', 'vendor'), {recursive: true});
          fs.mkdirSync(path.join(W, 'b'));
          fs.symlinkSync('../b', path.join(W, 'a', 'lk'));
        });
        if (t == null) return;
        const out = path.join(path.dirname(t.W), 'out');
        const ln = path.join(out, 'ln');
        try {
          fs.mkdirSync(path.join(out, 'ro'), {recursive: true});
          fs.mkdirSync(path.join(out, 'else'));
          fs.symlinkSync(path.join(t.W, 'a'), ln);
          fs.symlinkSync('else', path.join(out, 'olk'));
          refuse.code = 'ERR_ACCESS_DENIED';
          refuse.lstat = (p) => p === out || p === ln;
          refuse.realpath = (p) => p === out || p === ln;
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: path.join(out, 'ro'), access: 'r'}, {path: path.join(ln, 'vendor'), access: 'r'},
              {path: path.join(ln, 'none'), access: 'r'}, {path: path.join(ln, 'lk'), access: 'r'},
              {path: path.join(out, 'ro', 'later'), access: 'r'}, {path: path.join(out, 'olk'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.lstat = null;
          refuse.realpath = null;
          // (a folder found in W; one not there, whose place is unknown; a
          // link, whose own place is unknown, into W or not. Not one not there
          // below a folder realpath gave, out/ro)
          assert.deepStrictEqual(ns.refusedAtStart, [
            {path: path.join(ln, 'vendor'), reason: `is inside ${t.V}, which the module can write, and its path can't be checked`},
            {path: path.join(ln, 'none'), reason: 'can\'t be checked, and its path may pass through a folder the module can write'},
            {path: path.join(ln, 'lk'), reason: `is inside ${t.V}, which the module can write, and its path can't be checked`},
            {path: path.join(out, 'olk'), reason: 'can\'t be checked, and its path may pass through a folder the module can write'}]);
        } finally { await t.done(); }
      });

      // (Windows follows 63 links, so past 40 the rest could lead anywhere)
      it('an inner root through more than 40 links outside every writable root is refused on Windows only', async function() {
        const t = await setup(this, mode, [], () => {});
        if (t == null) return;
        const out = path.join(path.dirname(t.W), 'out');
        try {
          fs.mkdirSync(path.join(out, 'x', 'vendor'), {recursive: true});
          for (let i = 1; i <= 41; i++) {
            if (!hostLink(this, i === 41 ? 'x' : `l${i + 1}`, path.join(out, `l${i}`))) return;
          }
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: path.join(out, 'l1', 'vendor'), access: 'r'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual(ns.refusedAtStart, WIN ? [{path: path.join(out, 'l1', 'vendor'),
            reason: 'can\'t be checked (more than 40 links along the way), and its path may pass through a folder the module can write'}] : []);
        } finally { await t.done(); }
      });

      // (with ids, a place by its exact spelling: where the volume tells
      // cases apart, a folder by another case is another, the module's own)
      it('with file ids, a folder by another case than a pinned one, another folder, is free', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          try { fs.mkdirSync(path.join(t.W, 'X')); } catch (e) {
            if (e.code === 'EEXIST') return this.skip(); // (a volume that folds case)
            throw e;
          }
          // (as the darwin and Windows rules fold names)
          t.broker.homeRules = Object.assign({}, t.broker.homeRules, {key: (q) => q.toUpperCase()});
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/X`, `${t.V}/y`])), 'ok');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x`, `${t.V}/z`])), 'EBUSY');
        } finally { await t.done(); }
      });

      // (a walk that ends elsewhere than the root's real path, as realpath
      // gave it at start)
      it('an inner root whose walk ends elsewhere than its real path is refused, saying nothing more', async function() {
        if (WIN) return this.skip(); // (a realpath answered by a stub)
        const t = await setup(this, mode, [], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          fs.mkdirSync(path.join(W, 'other'));
          fs.symlinkSync('x', path.join(W, 'ln'));
        });
        if (t == null) return;
        try {
          const declared = path.join(t.W, 'ln', 'vendor');
          refuse.realpathTo = (p) => (p === declared ? path.join(t.W, 'other') : null);
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: declared, access: 'r'}], protectedPaths: []});
          await ns.prepare();
          refuse.realpathTo = null;
          assert.deepStrictEqual(ns.refusedAtStart, [{path: declared,
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked`}]);
        } finally { await t.done(); }
      });

      // (the same where the two folders' file ids can't tell them apart: 0,
      // or all ones, as a bigint stat reads an id of -1; then by their paths)
      for (const [ino, ids] of [[0n, '0'], [-1n, 'all ones']]) {
        it(`an inner root whose walk ends elsewhere than its real path, both giving file id ${ids}, is refused`, async function() {
          if (WIN) return this.skip(); // (a realpath answered by a stub)
          const t = await setup(this, mode, [], (W) => {
            fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
            fs.mkdirSync(path.join(W, 'other'));
            fs.symlinkSync('x', path.join(W, 'ln'));
          });
          if (t == null) return;
          try {
            const declared = path.join(t.W, 'ln', 'vendor');
            const alike = [path.join(t.W, 'x', 'vendor'), path.join(t.W, 'other')];
            refuse.realpathTo = (p) => (p === declared ? path.join(t.W, 'other') : null);
            const asked = new Set();
            refuse.ino = (p) => (alike.includes(p) ? (asked.add(p), ino) : null);
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
              declared: [{path: t.V, access: 'rw'}, {path: declared, access: 'r'}], protectedPaths: []});
            await ns.prepare();
            refuse.realpathTo = null;
            refuse.ino = null;
            assert.deepStrictEqual(ns.refusedAtStart, [{path: declared,
              reason: `is inside ${t.V}, which the module can write, and its path can't be checked`}]);
            assert.deepStrictEqual([...asked].sort(), [...alike].sort(), 'both folders\' ids read as given');
          } finally { await t.done(); }
        });
      }

      // (a writable root whose walk ends elsewhere than the system's look
      // found it holds nothing; where the two folders' file ids can't tell
      // them apart, by their paths)
      for (const [ino, ids] of [[null, 'their own'], [0n, '0'], [-1n, 'all ones']]) {
        it(`a writable root whose walk ends elsewhere than its real path, both giving file id ${ids}, holds nothing`, async function() {
          if (WIN) return this.skip(); // (a realpath answered by a stub)
          // (declared through an operator's link, W itself not declared)
          const t = await setup(this, mode, [], (W) => {
            fs.mkdirSync(path.join(W, 'x', 'w'), {recursive: true});
            fs.mkdirSync(path.join(W, 'other'));
            fs.symlinkSync('x', path.join(W, 'ln'));
          });
          if (t == null) return;
          try {
            const declared = path.join(t.W, 'ln', 'w');
            const alike = [path.join(t.W, 'x', 'w'), path.join(t.W, 'other')];
            refuse.realpathTo = (p) => (p === declared ? path.join(t.W, 'other') : null);
            const asked = new Set();
            refuse.ino = (p) => (ino != null && alike.includes(p) ? (asked.add(p), ino) : null);
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
              declared: [{path: declared, access: 'rw'}], protectedPaths: []});
            await ns.prepare();
            refuse.realpathTo = null;
            refuse.ino = null;
            const r = ns.roots.find((x) => x.vroot === declared);
            assert.strictEqual(r.closed, true, JSON.stringify({real: r.real, written: r.written, closed: r.closed}));
            assert.deepStrictEqual([...asked].sort(), ino == null ? [] : [...alike].sort(), 'both folders\' ids read as given');
          } finally { await t.done(); }
        });
      }

      // (a walk that ends at the root's real path, the two stats of it there
      // giving one a known file id and the other not -- 0, or all ones: two
      // files, as the broker takes them, never the same by that path. The
      // two are the only stats of that path made together, so a first start
      // finds them; then only one of them is changed. With both known or both
      // not, the same: by its id, or by its path)
      const startCounted = async(t, declared, at) => {
        const lstat = fsp.lstat;
        let pair = null;
        const start = async(idAt) => {
          let entered = 0;
          let inFlight = 0;
          const together = [];
          // (each stat of that path by the order it was made in, and its id
          // changed by that same number)
          fsp.lstat = async(p, ...rest) => {
            if (String(p) !== at || rest[0] == null || rest[0].bigint !== true) return lstat.call(fsp, p, ...rest);
            const k = ++entered;
            if (inFlight > 0) together.push(k);
            inFlight++;
            let st = null;
            try { st = await lstat.call(fsp, p, ...rest); } finally { inFlight--; }
            const ino = idAt(k);
            return ino != null ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino}) : st;
          };
          try {
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode, declared, protectedPaths: []});
            await ns.prepare();
            return {ns, together, n: entered};
          } finally {
            fsp.lstat = lstat;
          }
        };
        const first = await start(() => null);
        assert.strictEqual(first.together.length, 1, `one pair of stats of ${at} made together: ${first.together}`);
        pair = first.together[0];
        const starts = [];
        for (const none of [0n, -1n]) {
          for (const [row, idAt] of [['known both', () => null], ['unknown both', () => none],
            ['the first of the two unknown', (i) => (i === pair - 1 ? none : null)], ['the second of the two unknown', (i) => (i === pair ? none : null)]]) {
            const got = await start(idAt);
            // (the same pair, both made; a root closed there isn't walked
            // again for its held names, so fewer may follow)
            assert.deepStrictEqual([got.together, got.n >= pair], [[pair], true], `${row}: the same pair of stats as the first start`);
            starts.push([`${none} ${row}`, got.ns]);
          }
        }
        return starts;
      };

      it('a writable root whose walk ends at its real path, one stat there giving a known file id and the other 0 or all ones, holds nothing', async function() {
        if (WIN) return this.skip(); // (paths as the start stats them)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'x', 'w'), {recursive: true}); });
        if (t == null) return;
        try {
          const declared = path.join(t.W, 'x', 'w');
          const starts = await startCounted(t, [{path: declared, access: 'rw'}], declared);
          const rows = starts.map(([row, ns]) => [row, ns.roots.find((x) => x.vroot === declared).closed === true]);
          assert.deepStrictEqual(rows, [['0 known both', false], ['0 unknown both', false], ['0 the first of the two unknown', true], ['0 the second of the two unknown', true],
            ['-1 known both', false], ['-1 unknown both', false], ['-1 the first of the two unknown', true], ['-1 the second of the two unknown', true]]);
        } finally { await t.done(); }
      });

      it('an inner root whose walk ends at its real path, one stat there giving a known file id and the other 0 or all ones, is refused', async function() {
        if (WIN) return this.skip(); // (paths as the start stats them)
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          const declared = path.join(t.W, 'x', 'vendor');
          const starts = await startCounted(t, [{path: t.V, access: 'rw'}, {path: declared, access: 'r'}], declared);
          const refused = [{path: declared, reason: `is inside ${t.V}, which the module can write, and its path can't be checked`}];
          const rows = starts.map(([row, ns]) => [row, ns.refusedAtStart.length === 0 ? 'started' : JSON.stringify(ns.refusedAtStart) === JSON.stringify(refused) ? 'refused' : JSON.stringify(ns.refusedAtStart)]);
          assert.deepStrictEqual(rows, [['0 known both', 'started'], ['0 unknown both', 'started'], ['0 the first of the two unknown', 'refused'], ['0 the second of the two unknown', 'refused'],
            ['-1 known both', 'started'], ['-1 unknown both', 'started'], ['-1 the first of the two unknown', 'refused'], ['-1 the second of the two unknown', 'refused']]);
        } finally { await t.done(); }
      });

      it('an inner root through more than 40 links is refused', async function() {
        const t = await setup(this, mode, [['l1/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true});
          for (let i = 1; i <= 41; i++) {
            if (!hostLink(this, i === 41 ? 'x' : `l${i + 1}`, path.join(W, `l${i}`))) return false;
          }
        });
        if (t == null) return;
        try {
          assert.deepStrictEqual(t.namespace.refusedAtStart, [{path: vjoin(t.V, 'l1/vendor'),
            reason: `is inside ${t.V}, which the module can write, and its path can't be checked: more than 40 links along the way`}]);
        } finally { await t.done(); }
      });

      // (ids can change -- a remount, FUSE, vfat -- so the place decides too)
      it('with file ids, a pinned place is busy whatever is there now', async function() {
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          // (the host puts another folder where the pinned one was)
          fs.renameSync(path.join(t.W, 'x'), path.join(t.W, 'x-old'));
          fs.mkdirSync(path.join(t.W, 'x'));
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x`, `${t.V}/y`])), 'EBUSY');
          assert.strictEqual(await answer(t.broker.handle('rmdir', [`${t.V}/x`])), 'EBUSY');
          assert.ok(fs.statSync(path.join(t.W, 'x')).isDirectory());
        } finally { await t.done(); }
      });

      // (a pinned link's place is a spelling of its name: compared folded,
      // with ids too, whatever is there by another case now)
      it('with file ids, a name by another case than a pinned link is busy, a link or a folder', async function() {
        const t = await setup(this, mode, [['ln/vendor', 'r']], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          if (!hostLink(this, 'real', path.join(W, 'ln'))) return false;
        });
        if (t == null) return;
        try {
          try {
            fs.symlinkSync('real', path.join(t.W, 'LN'));
            fs.mkdirSync(path.join(t.W, 'Ln'));
          } catch (e) {
            if (e.code === 'EEXIST') return this.skip(); // (a volume that folds case)
            throw e;
          }
          // (the ids branch: a volume that gives them)
          if (!identity.known(await require('../../lib/file-identity').identStat(path.join(t.W, 'ln')))) return this.skip();
          // (as the darwin and Windows rules fold names)
          t.broker.homeRules = Object.assign({}, t.broker.homeRules, {key: (q) => q.toUpperCase()});
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/LN`, `${t.V}/y`])), 'EBUSY');
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/Ln`, `${t.V}/z`])), 'EBUSY');
        } finally { await t.done(); }
      });

      // (Windows: an NTFS stream name of a pinned folder is the folder)
      it('a pinned folder named by its directory stream is busy (Windows)', async function() {
        if (!WIN) return this.skip();
        const t = await setup(this, mode, [['x/vendor', 'r']], (W) => { fs.mkdirSync(path.join(W, 'x', 'vendor'), {recursive: true}); });
        if (t == null) return;
        try {
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x::$INDEX_ALLOCATION`, `${t.V}/y`])), 'EBUSY');
          assert.ok(fs.statSync(path.join(t.W, 'x', 'vendor')).isDirectory());
        } finally { await t.done(); }
      });

      // (Windows: the link target forms the walk follows, and those it
      // refuses, as readlink gives them. Node (toNamespacedPath) gives
      // CreateSymbolicLinkW a drive-qualified or root-relative target as
      // \\?\C:\ ("\x" resolved on the working drive), a UNC one as
      // \\?\UNC\, a \\?\ or \\.\ one as given, a relative or drive-relative
      // one as it is; Windows stores an absolute one as \??\, resolving a
      // drive-relative "C:x" from the drive's working directory; readlink
      // (libuv) takes \??\ off before a drive, and gives \??\UNC\ as \\.
      // Every form is checked, and every mismatch said at once)
      it('a link on the way in a form the walk doesn\'t follow is refused; the forms it follows are pinned (Windows)', async function() {
        if (!WIN) return this.skip();
        const t = await setup(this, mode, [], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          fs.mkdirSync(path.join(W, 'via'));
        });
        if (t == null) return;
        const drive = t.W.slice(0, 2);
        const real = path.join(t.W, 'real');
        const share = '\\\\127.0.0.1\\no-such-share\\x';
        // [target asked for, what readlink gives back, followed]
        const forms = {
          relative: ['real', 'real', true],
          'from a drive': [real, real, true],
          // (resolved on the working drive, W's: never stored from the root)
          'from the root': [real.slice(2), real, true],
          long: [`\\\\?\\${real}`, real, true],
          device: [`\\\\.\\${real}`, real, true],
          // (made in W/via while the drive's working directory is W: read
          // back as W\real, from the working directory, not the link's folder)
          'drive-relative': [`${drive}real`, real, true],
          UNC: [share, share, false],
          'long UNC': ['\\\\?\\UNC\\127.0.0.1\\no-such-share\\x', share, false],
          // (Node resolves it from the drive's root: C:\??\C:\x, refused by its "?")
          'NT namespace': [`\\??\\${real}`, `${drive}\\??\\${real}`, false],
        };
        const wrong = [];
        try {
          for (const [form, [target, back, follows]] of Object.entries(forms)) {
            const name = `ln-${form.replace(/ /g, '-')}`;
            const under = form === 'drive-relative' ? 'via/' : '';
            const ln = path.join(t.W, under, name);
            const inner = vjoin(t.V, `${under}${name}/vendor`);
            try {
              const cwd = process.cwd();
              if (form === 'drive-relative') process.chdir(t.W);
              // (hostLink skips the test where links can't be made)
              try { hostLink(this, target, ln); } finally { process.chdir(cwd); }
              const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
                declared: [{path: t.V, access: 'rw'}, {path: inner, access: 'r'}], protectedPaths: []});
              await ns.prepare();
              const read = fs.readlinkSync(ln);
              const said = `${form} (${target}, read back as ${read})`;
              if (read.toLowerCase() !== back.toLowerCase()) wrong.push(`${said}: read back expected as ${back}`);
              const refusal = follows ? [] : [{path: inner,
                reason: `is inside ${t.V}, which the module can write, and its path can't be checked: the link ${ln} leads somewhere in a form that isn't followed`}];
              if (!util.isDeepStrictEqual(ns.refusedAtStart, refusal)) wrong.push(`${said}: refused ${JSON.stringify(ns.refusedAtStart)}, expected ${JSON.stringify(refusal)}`);
              if (follows && !ns.pinned.some((a) => a.link && a.place.toLowerCase() === ln.toLowerCase())) wrong.push(`${said}: the link not pinned`);
            } catch (e) {
              // (a skip before any mismatch is the test's skip; else every
              // form is still said)
              if (e != null && e.constructor != null && e.constructor.name === 'Pending' && wrong.length === 0) throw e;
              wrong.push(`${form} (${target}): ${e != null && e.code != null ? e.code : String(e)}`);
            }
          }
          assert.deepStrictEqual(wrong, []);
        } finally { await t.done(); }
      });

      // (Windows' rules on any host, for targets read back that the forms
      // row can't make there: Node makes a link asked to lead to \??\C:\x
      // one to C:\??\C:\x, read back so, and a "?" no name holds, so the
      // target is a form that isn't followed wherever the "?" is -- never
      // followed to a place not there, which an operator could only be told
      // to create. A drive-relative "C:x" and an NT-namespace target not
      // before a drive or UNC are read back as stored, so a link made by
      // other means than CreateSymbolicLinkW can have them. Every "\??\"
      // target holds a "?", so the "?" check refuses that one too)
      it('a link read back with a "?" in its target, drive-relative, or NT-namespace is a form that isn\'t followed (Windows\' rules)', async function() {
        const t = await setup(this, mode, [], (W) => {
          fs.mkdirSync(path.join(W, 'real', 'vendor'), {recursive: true});
          if (!hostLink(this, 'real', path.join(W, 'ln'))) return false;
        });
        if (t == null) return;
        const ln = path.join(t.W, 'ln');
        const refusal = [{path: vjoin(t.V, 'ln/vendor'),
          reason: `is inside ${t.V}, which the module can write, and its path can't be checked: the link ${ln} leads somewhere in a form that isn't followed`}];
        // (the "??" partway, from W's parent: one from the root, "/??/...",
        // is refused by the NT-namespace form already, never reaching the
        // "?" check)
        const targets = {'"?" partway': path.join(path.dirname(t.W), '??', t.W, 'real'), 'drive-relative': 'C:real',
          'NT namespace, a volume': '\\??\\Volume{00000000-0000-0000-0000-000000000000}\\real'};
        const got = {};
        try {
          for (const [form, target] of Object.entries(targets)) {
            refuse.readlinkTo = (p) => (p === ln ? target : null);
            const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode, platform: 'win32',
              declared: [{path: t.V, access: 'rw'}, {path: vjoin(t.V, 'ln/vendor'), access: 'r'}], protectedPaths: []});
            ns.hostPath = path;
            await ns.prepare();
            got[form] = ns.refusedAtStart;
          }
          assert.deepStrictEqual(got, Object.fromEntries(Object.keys(targets).map((f) => [f, refusal])));
        } finally { await t.done(); }
      });

      // (one that is there has the names on its way pinned, as a read-only
      // root's are: the module can't move a link with a ".." onto it; one
      // not there yet is kept as written, and nothing is pinned for it)
      it('a writable root inside a writable one isn\'t refused; the names on its way are pinned once it is there', async function() {
        const t = await setup(this, mode, [['x/own', 'rw'], ['later', 'rw']], (W) => { fs.mkdirSync(path.join(W, 'x', 'own'), {recursive: true}); });
        if (t == null) return;
        try {
          assert.deepStrictEqual(t.namespace.refused, []);
          assert.deepStrictEqual(t.namespace.pinned.map((a) => path.basename(a.place)), ['x']);
          assert.strictEqual(await answer(t.broker.handle('rename', [`${t.V}/x`, `${t.V}/x2`])), 'EBUSY');
        } finally { await t.done(); }
      });

      // (a root is the root itself by its real path, whatever name reaches
      // it: busy, as by the name it was declared by)
      const busy = async(t, at, label) => {
        fs.mkdirSync(path.join(t.dirs.data, 'e'), {recursive: true});
        const got = {};
        const ops = [['rmdir', 'rmdir', [at]], ['rmdir -r', 'rmdir', [at, {recursive: true}]], ['rm', 'rm', [at, {recursive: true}]], ['unlink', 'unlink', [at]],
          ['rename', 'rename', [at, '/data/moved']], ['rename onto', 'rename', ['/data/e', at]]];
        for (const [name, op, args] of ops) got[name] = await answer(t.broker.handle(op, args));
        assert.deepStrictEqual(got, Object.fromEntries(ops.map(([name]) => [name, 'EBUSY'])), label);
      };

      it('a writable root inside a writable one, reached through an operator\'s link, is still a root: busy to a removal and a rename', async function() {
        const t = await setup(this, mode, [['own', 'rw']], (W) => { fs.mkdirSync(path.join(W, 'own')); });
        if (t == null) return;
        try {
          if (!hostLink(this, t.W, path.join(t.dirs.data, 'lp'))) return;
          await busy(t, `${t.V}/own`, 'by the name it was declared by');
          await busy(t, '/data/lp/own', 'through the operator\'s link');
          // (and through a link of the module's own)
          assert.strictEqual(await answer(t.broker.handle('symlink', ['.', `${t.V}/l`])), 'ok');
          await busy(t, `${t.V}/l/own`, 'through the module\'s own link');
          assert.ok(fs.statSync(path.join(t.W, 'own')).isDirectory(), 'the root stays where it was declared');
          assert.ok(fs.existsSync(path.join(t.dirs.data, 'e')), 'the folder a rename would have put there stays');
          assert.deepStrictEqual(t.reports, []);
          // (and in it, through the link, the module writes as ever)
          assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/lp/own/f', 'x', 'w', 0o666])), 'ok');
          assert.deepStrictEqual(fs.readdirSync(path.join(t.W, 'own')), ['f']);
        } finally { await t.done(); }
      });

      it('a writable root declared through an operator\'s link is still a root by its real path, through the writable root holding it', async function() {
        const t = await setup(this, mode, [], (W) => { fs.mkdirSync(path.join(W, 'own')); });
        if (t == null) return;
        const base = path.dirname(t.W);
        let broker = null;
        try {
          if (!hostLink(this, t.W, path.join(base, 'lw'))) return;
          const viaLink = vjoin(declaredAs(base), 'lw/own');
          const ns = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, mode,
            declared: [{path: t.V, access: 'rw'}, {path: viaLink, access: 'rw'}], protectedPaths: []});
          await ns.prepare();
          assert.deepStrictEqual([ns.refused, ns.refusedAtStart], [[], []]);
          const reports = [];
          broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
          await busy({broker, dirs: t.dirs}, viaLink, 'by the name it was declared by');
          await busy({broker, dirs: t.dirs}, `${t.V}/own`, 'by its real path, through W');
          assert.ok(fs.statSync(path.join(t.W, 'own')).isDirectory(), 'the root stays');
          // (the folder a rename onto it would have taken stays, writable)
          assert.strictEqual(await answer(broker.handle('writeFile', ['/data/e/f', 'x', 'w', 0o666])), 'ok');
          assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.data, 'e')), ['f']);
          assert.deepStrictEqual(reports, []);
        } finally {
          if (broker != null) await broker.closeAll();
          await t.done();
        }
      });

      it('a module with no root inside a writable one pins nothing', async function() {
        const t = await setup(this, mode, []);
        if (t == null) return;
        try {
          assert.deepStrictEqual(t.namespace.pinned, []);
          assert.deepStrictEqual(t.namespace.refused, []);
        } finally { await t.done(); }
      });
    });
  }

  // (the spawn: lib/fs-broker/index.js createForWorker)
  const spawn = async(ctx, mode, before, hardened = false) => {
    const {createForWorker} = require('../../lib/fs-broker');
    const base = fs.realpathSync(outTmp.mkdtemp('nested-spawn-'));
    if (!sameDrive(base)) { ctx.skip(); return null; }
    // (the modules' folder and the store are countinghouse's: W beside them)
    const mod = path.join(base, 'modules', 'mod');
    const w = path.join(base, 'W');
    fs.mkdirSync(mod, {recursive: true});
    fs.mkdirSync(w);
    fs.writeFileSync(path.join(mod, 'package.json'), '{"name": "m"}');
    const inner = before(w);
    const said = [];
    const run = createForWorker({name: 'm', mode, modulePath: mod, declared: [{path: declaredAs(w), access: 'rw'}, {path: declaredAs(inner), access: 'r'}],
      options: {moduleDataPath: path.join(base, 'store'), modulePath: path.join(base, 'modules'), hardened}, report: (rule, text) => said.push([rule, text])});
    return {run, said, W: declaredAs(w), inner: declaredAs(inner)};
  };
  const kinds = {
    'isn\'t there yet': (w) => path.join(w, 'x', 'vendor'),
    'can\'t be checked': (w) => {
      fs.mkdirSync(path.join(w, 'real', 'vendor'), {recursive: true});
      fs.symlinkSync('real', path.join(w, 'ln'));
      return path.join(w, 'ln', 'vendor');
    }
  };
  for (const [kind, before] of Object.entries(kinds)) {
    const reason = (t) => (kind === 'isn\'t there yet' ? `is inside ${t.W}, which the module can write, and isn't there yet: create it before starting`
      : `is inside ${t.W}, which the module can write, and its path can't be checked: the link ${path.join(t.W, 'ln')} can't be read (EIO)`);
    // (a link read refused by a stub, for the second)
    const stubbed = async(ctx, mode, fn) => {
      if (kind !== 'isn\'t there yet' && WIN) return ctx.skip(); // (the POSIX walk)
      refuse.readlink = (p) => p.endsWith(`${path.sep}ln`);
      return fn();
    };
    it(`enforce: a read-only folder inside a writable one that ${kind} refuses the spawn, saying why`, async function() {
      await stubbed(this, 'enforce', async() => {
        const t = await spawn(this, 'enforce', before);
        if (t == null) return;
        await assert.rejects(t.run, (e) => e.code === 'MODULE_SANDBOX_REFUSED' && e.message === `the declared folder ${t.inner} ${reason(t)}`);
      });
    });
    // (audit under --hardened refuses it, as enforce does: under audit the
    // module can still reach the folder through a link of its own)
    it(`audit with --hardened: a read-only folder inside a writable one that ${kind} refuses the spawn, as under enforce`, async function() {
      await stubbed(this, 'audit', async() => {
        const t = await spawn(this, 'audit', before, true);
        if (t == null) return;
        await assert.rejects(t.run, (e) => e.code === 'MODULE_SANDBOX_REFUSED' && e.message === `the declared folder ${t.inner} ${reason(t)}`);
      });
    });
    it(`audit: a read-only folder inside a writable one that ${kind} loads, said, and stays read-only`, async function() {
      await stubbed(this, 'audit', async() => {
        const t = await spawn(this, 'audit', before);
        if (t == null) return;
        const fsb = await t.run;
        try {
          assert.deepStrictEqual(t.said.filter(([rule]) => rule === 'declared'), [['declared', `${t.inner} (${reason(t)}; refused under enforce)`]]);
          assert.ok(fsb.namespace.roots.some((r) => r.vroot === t.inner && !r.writable), 'kept, read-only');
        } finally { await fsb.bridge.close(); }
      });
    });
  }

  // (Node's permission model, as --hardened runs the server: a folder above
  // a declared one, not granted, is refused to the walk's lstat and
  // realpath, checked-fs's, on every Node; a child granted what --hardened
  // grants, and the folders)
  it('under Node\'s permission model, a read-only folder below refused names starts; one whose path leads into W, one not there, and a link are refused', async function() {
    if (WIN) return this.skip(); // (the POSIX walk, as the stubbed rows)
    if (!process.allowedNodeEnvironmentFlags.has('--permission')) return this.skip();
    const {permissionFlags} = require('../../lib/hardened-launch');
    const {execFileSync} = require('child_process');
    const base = fs.realpathSync(outTmp.mkdtemp('nested-spawn-'));
    const w = path.join(base, 'W');
    const ro = path.join(base, 'out', 'ro');
    const ln = path.join(base, 'out', 'ln');
    const through = path.join(ln, 'vendor');
    const none = path.join(ln, 'none');
    const lk = path.join(ln, 'lk');
    const dirs = {moduleRoot: path.join(base, 'app'), dataDir: path.join(base, 'data'), tmpDir: path.join(base, 'tmp')};
    fs.mkdirSync(path.join(w, 'a', 'vendor'), {recursive: true});
    fs.mkdirSync(path.join(w, 'b'));
    fs.symlinkSync('../b', path.join(w, 'a', 'lk'));
    fs.mkdirSync(ro, {recursive: true});
    fs.mkdirSync(path.join(base, 'out', 'else'));
    const later = path.join(ro, 'later');
    const olk = path.join(base, 'out', 'olk');
    fs.symlinkSync('else', olk);
    Object.values(dirs).forEach((d) => fs.mkdirSync(d));
    // (the operator's link, outside W and not granted, into W)
    if (!hostLink(this, path.join(w, 'a'), ln)) return;
    const install = path.resolve(__dirname, '..', '..');
    const flags = permissionFlags({modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'store')}, install, base)
      .concat([w, ro, olk, through, none, lk].concat(Object.values(dirs)).map((p) => `--allow-fs-read=${p}`));
    const child = 'const [lib, cfg] = process.argv.slice(1); const ns = require(lib).createNamespace(JSON.parse(cfg));' +
      ' ns.prepare().then(() => process.stdout.write(JSON.stringify(ns.refusedAtStart)));';
    const refused = (mode, declared) => JSON.parse(execFileSync(process.execPath, flags.concat(['-e', child, path.join(install, 'lib', 'fs-broker', 'namespace.js'),
      JSON.stringify(Object.assign({mode, declared, protectedPaths: []}, dirs))]), {encoding: 'utf8', timeout: 30000}));
    // (the operator's link, not granted, asked as the walk asks, by
    // checked-fs: lstat and realpath refused)
    const look = 'const fsp = require(process.argv[2]); const p = process.argv[1];' +
      ' const code = (f) => f(p).then(() => "seen", (e) => e.code);' +
      ' Promise.all([code(fsp.lstat), code(fsp.realpath)]).then((r) => process.stdout.write(JSON.stringify(r)));';
    const seen = JSON.parse(execFileSync(process.execPath, flags.concat(['-e', look, ln, path.join(install, 'lib', 'fs-broker', 'checked-fs.js')]), {encoding: 'utf8', timeout: 30000}));
    const blind = 'can\'t be checked, and its path may pass through a folder the module can write';
    assert.deepStrictEqual(seen, ['ERR_ACCESS_DENIED', 'ERR_ACCESS_DENIED'], 'lstat and realpath of the operator\'s link');
    // (the folders above it refused to the walk, as written: nothing in W,
    // nor one not there below a folder realpath gave; then through the
    // operator's link into W: a folder, one not there, a link; and a link
    // past refused names, wherever it leads)
    const inW = `is inside ${w}, which the module can write, and its path can't be checked`;
    const expected = [{path: through, reason: inW}, {path: none, reason: blind}, {path: lk, reason: inW}, {path: olk, reason: blind}];
    // (in both modes, audit saying what enforce refuses)
    for (const mode of ['enforce', 'audit']) {
      assert.deepStrictEqual([refused(mode, [{path: w, access: 'rw'}, {path: ro, access: 'r'}, {path: later, access: 'r'}]),
        refused(mode, [{path: w, access: 'rw'}, {path: through, access: 'r'}, {path: none, access: 'r'}, {path: lk, access: 'r'}, {path: olk, access: 'r'}])],
      [[], expected], `${mode} (Node ${process.versions.node})`);
    }
  });

  it('off decides nothing: an inner root that isn\'t there is kept, and nothing is pinned', async function() {
    const t = await setup(this, 'off', [['x/vendor', 'r'], ['p/q', 'r']], (W) => { fs.mkdirSync(path.join(W, 'p', 'q'), {recursive: true}); });
    if (t == null) return;
    try {
      assert.deepStrictEqual(t.namespace.refused, []);
      assert.deepStrictEqual(t.namespace.pinned, []);
    } finally { await t.done(); }
  });

  tmp.hooks();
  outTmp.hooks();
});
