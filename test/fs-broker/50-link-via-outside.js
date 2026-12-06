'use strict';

// An operator's link whose text goes out of every root by a name and comes
// back by "..", as /data/via -> ../side/../decl: the system resolves "side"
// before the "..", so what is there (nothing, a folder, a file, a folder it
// can't search, a link) would decide the answer, and a module would learn
// it. A ".." applied to a name entered outside every root is an escape,
// whatever is there. The forms with no such ".." are untouched: an absolute
// link, one through a system link (macOS's /tmp, emulated), and on Windows
// the drive-letter and "\" forms, which Windows takes as text -- followed,
// a recursive mkdir past them included, where that text lands in a root.

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, winLinkTarget} = require('../../lib/fs-broker/broker');
const tmp = require('../helpers/test-tmp').forFile(['via-outside-']);

const WIN = process.platform === 'win32';
// (a declared folder as a module declares it: on Windows without its drive
// letter; the folders on the cwd's drive)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();
const answer = (pr) => pr.then(() => 'ok', (e) => e.code || String(e));

// base holds app, data, tmp, decl (declared rw, holding x); `make` makes
// the operator's files (side, links) in base before the namespace is
// prepared; `decl` names the declared folder's host path, base/decl unless
// given.
async function setup(ctx, mode, make, decl) {
  const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
  if (!sameDrive(base)) { ctx.skip(); return null; }
  const dirs = {base, app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
  for (const k of ['app', 'data', 'tmp', 'decl']) fs.mkdirSync(dirs[k]);
  fs.writeFileSync(path.join(dirs.decl, 'x'), 'in decl');
  try { if (make(dirs) === false) return null; } catch (e) {
    if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) { ctx.skip(); return null; }
    throw e;
  }
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
    declared: [{path: declaredAs(decl != null ? decl(dirs) : dirs.decl), access: 'rw'}], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  // (said: each report with its path)
  const said = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => { reports.push(rule); said.push(`${rule} ${target}`); }});
  return {dirs, namespace, broker, reports, said, done: () => broker.closeAll()};
}

// Every op through /data/<name>: each answer, the rules reported, and each
// op's own reports with their paths (per).
async function through(t, name, more = []) {
  const got = {};
  const per = {};
  for (const [label, op, args] of more.concat([
    ['stat', 'stat', [`/data/${name}/x`]],
    ['readFile', 'readFile', [`/data/${name}/x`]],
    ['readdir', 'readdir', [`/data/${name}`]],
    ['writeFile', 'writeFile', [`/data/${name}/w`, 'module', 'w', 0o666]],
    ['mkdir -p', 'mkdir', [`/data/${name}/n/m`, {recursive: true}]],
    // (a link of the module's own through the operator's: symlinkLandsInRoot)
    ['symlink', 'symlink', [`${name}/x`, '/data/m']]
  ])) {
    const from = t.said.length;
    got[label] = await answer(t.broker.handle(op, args));
    per[label] = t.said.slice(from);
  }
  return {got, reports: [...new Set(t.reports)].sort(), per};
}

const sideStates = {
  absent: () => {},
  folder: (side) => fs.mkdirSync(side),
  file: (side) => fs.writeFileSync(side, 'a file'),
  // (a folder the module's process can't search: POSIX only)
  unsearchable: (side) => {
    if (WIN || (process.getuid && process.getuid() === 0)) return false;
    fs.mkdirSync(side);
    fs.chmodSync(side, 0o000);
  },
  // (a link to the declared folder itself)
  link: (side, dirs) => fs.symlinkSync(dirs.decl, side, 'dir')
};

describe('fs-broker 50: an operator\'s link that comes back by ".." from a name outside every root', function() {
  this.timeout(20000);
  tmp.hooks();

  for (const mode of ['enforce', 'audit']) {
    describe(mode, () => {
      // (the answers through ../side/../decl, by side's state)
      const via = async(ctx, state) => {
        const t = await setup(ctx, mode, (dirs) => {
          const side = path.join(dirs.base, 'side');
          if (sideStates[state](side, dirs) === false) return false;
          fs.symlinkSync(WIN ? '..\\side\\..\\decl' : '../side/../decl', path.join(dirs.data, 'via'), 'dir');
          // (one back into /data itself, for a link of the module's own
          // that would land in its own root through it)
          fs.symlinkSync(WIN ? '..\\side\\..\\data' : '../side/../data', path.join(dirs.data, 'back'), 'dir');
          // (a link of the module's own in /data, l -> x, and a file to copy:
          // a call that answers a link at its leaf before it resolves the
          // path -- leafLink -- reaches l through back)
          for (const l of ['l', 'l2', 'l3']) fs.symlinkSync('x', path.join(dirs.data, l));
          fs.writeFileSync(path.join(dirs.data, 's'), 'module');
        });
        if (t == null) return null;
        let seen;
        try {
          seen = await through(t, 'via', [
            ['symlink back', 'symlink', ['back/x', '/data/m2']],
            // (a call on a link itself: the walk of the folder holding it)
            ['lstat', 'lstat', ['/data/via/y']],
            ['open wx', 'open', ['/data/back/l', 'wx']],
            ['copyFile excl', 'copyFile', ['/data/s', '/data/back/l2', fs.constants.COPYFILE_EXCL]]
          ].concat(fs.constants.O_NOFOLLOW === undefined ? [] :
            [['open nofollow', 'open', ['/data/back/l3', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW]]]));
        } finally {
          if (state === 'unsearchable') fs.chmodSync(path.join(t.dirs.base, 'side'), 0o755);
          await t.done();
        }
        if (!WIN) assert.deepStrictEqual(fs.readdirSync(t.dirs.decl), ['x'], 'nothing written in decl');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.decl, 'x'), 'utf8'), 'in decl');
        return seen;
      };
      for (const state of Object.keys(sideStates)) {
        it(`through ../side/../decl, with side ${state}: answered as outside, nothing written, as with nothing there`, async function() {
          if (WIN) {
            // (Windows takes the ".." as text before any link: side is
            // never looked at, and the "\\" form is the system's to resolve;
            // the answers with side absent, got in this test, are the same)
            if (state === 'absent') return this.skip();
            const there = await via(this, state);
            if (there == null) return this.skip();
            const absent = await via(this, 'absent');
            assert.deepStrictEqual(there, absent, 'the same answers whatever side is');
            // (and the link works, a recursive mkdir past it included: the
            // walk for a path that fails to resolve takes the target as
            // Windows does, as text -- winLinkTarget)
            assert.deepStrictEqual([there.got.stat, there.got.readFile, there.got.readdir, there.got.writeFile, there.got['mkdir -p']],
              ['ok', 'ok', 'ok', 'ok', 'ok']);
            return;
          }
          const seen = await via(this, state);
          if (seen == null) return this.skip();
          // (under enforce one answer whatever is there; under audit a read
          // through a path outside gets the errno the system gives it, as any
          // read outside does -- documented -- and a write is refused)
          const read = mode === 'enforce' ? 'ENOENT' : {file: 'ENOTDIR', unsearchable: 'EACCES'}[state] || 'ENOENT';
          const write = mode === 'enforce' ? 'ENOENT' : 'EACCES';
          const nofollow = fs.constants.O_NOFOLLOW === undefined ? {} : {'open nofollow': read};
          assert.deepStrictEqual(seen.got, Object.assign({'symlink back': 'EPERM', 'lstat': read, 'open wx': write, 'copyFile excl': write,
            'stat': read, 'readFile': read, 'readdir': read, 'writeFile': write, 'mkdir -p': write, 'symlink': 'EPERM'}, nofollow));
          // (each refusal's own reports, at its own path: escape, and under
          // audit a write's denied after it; a link the link rules refuse
          // reports nothing. The broker reports a rule at a path once, so a
          // later op at a path already reported adds nothing)
          const readSaid = ['escape'];
          const writeSaid = mode === 'enforce' ? ['escape'] : ['escape', 'denied'];
          const ops = [['symlink back', null, []], ['lstat', '/data/via/y', readSaid], ['open wx', '/data/back/l', writeSaid],
            ['copyFile excl', '/data/back/l2', writeSaid]].concat(fs.constants.O_NOFOLLOW === undefined ? [] : [['open nofollow', '/data/back/l3', readSaid]],
            // (with nothing at side, via itself is a link to nothing: a read
            // of it finds nothing, unreported, as any such read)
            [['stat', '/data/via/x', readSaid], ['readFile', '/data/via/x', readSaid], ['readdir', '/data/via', state === 'absent' ? [] : readSaid],
              ['writeFile', '/data/via/w', writeSaid], ['mkdir -p', '/data/via/n/m', writeSaid], ['symlink', null, []]]);
          const before = new Set();
          const per = {};
          for (const [label, at, rules] of ops) per[label] = rules.map((r) => `${r} ${at}`).filter((k) => !before.has(k) && before.add(k));
          assert.deepStrictEqual(seen.per, per);
        });
      }

      // (the forms with no ".." after a name outside: untouched)
      it('an absolute link to the declared folder is followed as before', async function() {
        const t = await setup(this, mode, (dirs) => fs.symlinkSync(dirs.decl, path.join(dirs.data, 'abs'), 'dir'));
        if (t == null) return this.skip();
        try {
          const {got, reports} = await through(t, 'abs');
          assert.deepStrictEqual(got, {'stat': 'ok', 'readFile': 'ok', 'readdir': 'ok', 'writeFile': 'ok', 'mkdir -p': 'ok', 'symlink': 'EPERM'});
          assert.deepStrictEqual(reports, []);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['n', 'w', 'x']);
        } finally { await t.done(); }
      });

      // (a ".." that applies to a name in a root, after an absolute link:
      // the folder the link names, and a link of the module's own landing
      // in its own root through one)
      it('an absolute link with a ".." inside a root is followed as before', async function() {
        if (WIN) return this.skip();
        const t = await setup(this, mode, (dirs) => {
          fs.mkdirSync(path.join(dirs.decl, 'sub'));
          fs.mkdirSync(path.join(dirs.data, 'sub'));
          fs.symlinkSync(`${dirs.decl}/sub/..`, path.join(dirs.data, 'abs'));
          fs.symlinkSync(`${dirs.data}/sub/..`, path.join(dirs.data, 'back'));
        });
        if (t == null) return this.skip();
        try {
          const {got, reports} = await through(t, 'abs', [['symlink back', 'symlink', ['back/y', '/data/m2']]]);
          assert.deepStrictEqual(got, {'symlink back': 'ok', 'stat': 'ok', 'readFile': 'ok', 'readdir': 'ok', 'writeFile': 'ok', 'mkdir -p': 'ok', 'symlink': 'EPERM'});
          assert.deepStrictEqual(reports, []);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['n', 'sub', 'w', 'x']);
        } finally { await t.done(); }
      });

      // (base/sys -> private, as /tmp -> private/tmp: the folder declared by
      // its path through sys, its real path in private; the operator's link
      // written through sys too, with or without a ".." inside the folder)
      for (const [form, text] of [
        ['an absolute', (dirs) => path.join(dirs.base, 'sys', 'decl')],
        ['an absolute, with a ".." inside the folder,', (dirs) => `${dirs.base}/sys/decl/sub/..`],
        ['a relative, with a ".." inside the folder,', () => '../sys/decl/sub/..']
      ]) {
        it(`${form} link through a system link outside every root (macOS's /tmp, emulated) is followed as before`, async function() {
          if (WIN) return this.skip();
          const t = await setup(this, mode, (dirs) => {
            fs.mkdirSync(path.join(dirs.base, 'private'));
            fs.mkdirSync(path.join(dirs.decl, 'sub'));
            fs.renameSync(dirs.decl, path.join(dirs.base, 'private', 'decl'));
            fs.symlinkSync('private', path.join(dirs.base, 'sys'));
            fs.symlinkSync(text(dirs), path.join(dirs.data, 'abs'));
            dirs.decl = path.join(dirs.base, 'private', 'decl');
          }, (dirs) => path.join(dirs.base, 'sys', 'decl'));
          if (t == null) return this.skip();
          try {
            const {got, reports} = await through(t, 'abs');
            // (a folder to make past an absolute link whose text isn't a
            // root's real path is answered as outside, as before: the walk
            // can't place it without looking outside)
            const make = mode === 'enforce' ? 'ENOENT' : 'EACCES';
            assert.deepStrictEqual(got, {'stat': 'ok', 'readFile': 'ok', 'readdir': 'ok', 'writeFile': 'ok', 'mkdir -p': make, 'symlink': 'EPERM'});
            assert.deepStrictEqual(reports, mode === 'enforce' ? ['escape'] : ['denied', 'escape']);
            assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['sub', 'w', 'x']);
          } finally { await t.done(); }
        });
      }

      // (a target that climbs past the folder holding the roots and comes
      // back by its name, ../../<base>/decl: where the folder that holds the
      // path's last name is there, the names out there are taken as text and
      // it leads back in; where a folder on the way isn't there yet, only a
      // target whose very next name out there is a folder's own path leads
      // back in, so this one is refused -- failsWhere)
      it('a link back by a name past the folder holding the roots leads back in only where the folder holding its last name is there', async function() {
        if (WIN) return this.skip();
        const t = await setup(this, mode, (dirs) => fs.symlinkSync(`../../${path.basename(dirs.base)}/decl`, path.join(dirs.data, 'up')));
        if (t == null) return this.skip();
        try {
          // (mkdir -p /data/up/n/m: n, on the way, not there yet)
          const {got, per} = await through(t, 'up');
          const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
          assert.deepStrictEqual(got, {'stat': 'ok', 'readFile': 'ok', 'readdir': 'ok', 'writeFile': 'ok', 'mkdir -p': refused, 'symlink': 'EPERM'});
          assert.deepStrictEqual(per['mkdir -p'], mode === 'enforce' ? ['escape /data/up/n/m'] : ['escape /data/up/n/m', 'denied /data/up/n/m']);
          // (n alone, its parent there: made)
          assert.strictEqual(await answer(t.broker.handle('mkdir', ['/data/up/n'])), 'ok');
          assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['n', 'w', 'x']);
        } finally { await t.done(); }
      });

      // (the walk starts from the root the virtual path names, only where
      // it is in place: out of place, the path answers as outside -- the
      // root itself and, for a call on a link, a name in it too, while the
      // root is there; not there yet, nothing on the way to learn, as the
      // walk for a path that fails to resolve places it -- rootPlace, stubbed
      // for /data alone)
      it('the walk answers as outside from a root out of place, and leaves a root not there yet to the resolution', async function() {
        if (WIN) return this.skip();
        const t = await setup(this, mode, (dirs) => {
          fs.mkdirSync(path.join(dirs.base, 'side'));
          fs.symlinkSync('../side/../decl', path.join(dirs.data, 'via'));
          fs.symlinkSync(dirs.decl, path.join(dirs.data, 'abs'));
        });
        if (t == null) return this.skip();
        const rootPlace = t.broker.rootPlace;
        const at = (v) => ({res: t.namespace.resolve(v, '/')});
        try {
          const as = async(place, v, parentOnly = false) => {
            t.broker.rootPlace = async(r) => (r.name === 'data' ? place : rootPlace.call(t.broker, r));
            try { return await t.broker.dotDotOutside(at(v), parentOnly); } finally { t.broker.rootPlace = rootPlace; }
          };
          assert.strictEqual(await as('in', '/data/abs/x'), false, 'an absolute link, its root in place');
          assert.strictEqual(await as('out', '/data/abs/x'), true, 'the same, its root out of place');
          assert.strictEqual(await as('out', '/data'), true, 'the root itself, there, out of place');
          assert.strictEqual(await as('out', '/data/f', true), true, 'a name in it, for a call on a link, its root there out of place');
          assert.strictEqual(await as('in', '/data/f', true), false, 'the same, its root in place');
          assert.strictEqual(await as('in', '/data/via/x'), true, 'a ".." past a name outside, its root in place');
          assert.strictEqual(await as('missing', '/data/via/x'), false, 'the same, its root not there yet');
        } finally { await t.done(); }
      });

      // (a check the walk can't make -- here a link on the way it can't
      // read, the host's answer stubbed -- is refused, as the path outside
      // is: one answer, whatever it would have found)
      describe('a link on the way the walk can\'t read', () => {
        let readlink;
        before(() => { readlink = fsp.readlink; });
        afterEach(() => { fsp.readlink = readlink; });
        it('is answered as outside', async function() {
          const t = await setup(this, mode, (dirs) => fs.symlinkSync(WIN ? '..\\decl' : '../decl', path.join(dirs.data, 'rel'), 'dir'));
          if (t == null) return this.skip();
          // (lstat, under the hood of readlink, still answers: only the
          // link's text is refused)
          fsp.readlink = async(p, ...rest) => {
            if (String(p) === path.join(t.dirs.data, 'rel')) throw Object.assign(new Error('refused'), {code: 'EIO'});
            return readlink(p, ...rest);
          };
          try {
            const {got, reports} = await through(t, 'rel');
            const write = mode === 'enforce' ? 'ENOENT' : 'EACCES';
            assert.deepStrictEqual(got, {'stat': 'ENOENT', 'readFile': 'ENOENT', 'readdir': 'ENOENT', 'writeFile': write, 'mkdir -p': write, 'symlink': 'EPERM'});
            // (the module's link: its own walk can't read the link either,
            // and says so under its own rule, as before)
            assert.deepStrictEqual(reports, (mode === 'enforce' ? ['escape'] : ['denied', 'escape']).concat('link-unreadable'));
            assert.deepStrictEqual(fs.readdirSync(t.dirs.decl), ['x']);
          } finally {
            fsp.readlink = readlink;
            await t.done();
          }
        });
      });

      // (a target whose text lands outside every root: a recursive mkdir
      // past it is refused, as a write outside is, and nothing is made there)
      it('on Windows, a link whose text lands outside every root is outside for a recursive mkdir', async function() {
        if (!WIN) return this.skip();
        const t = await setup(this, mode, (dirs) => {
          fs.mkdirSync(path.join(dirs.base, 'side'));
          fs.symlinkSync('..\\side', path.join(dirs.data, 'win'), 'dir');
        });
        if (t == null) return this.skip();
        try {
          const got = await answer(t.broker.handle('mkdir', ['/data/win/n/m', {recursive: true}]));
          assert.strictEqual(got, mode === 'enforce' ? 'ENOENT' : 'EACCES');
          assert.deepStrictEqual(t.said, mode === 'enforce' ? ['escape /data/win/n/m'] : ['escape /data/win/n/m', 'denied /data/win/n/m']);
          assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.base, 'side')), [], 'nothing made outside');
        } finally { await t.done(); }
      });

      for (const [form, target] of [
        ['a drive-letter', (dirs) => dirs.decl],
        ['a "\\"-rooted', (dirs) => dirs.decl.slice(2)],
        ['a relative "\\"', () => '..\\decl']
      ]) {
        it(`on Windows, ${form} link to the declared folder is followed, a recursive mkdir past it included`, async function() {
          if (!WIN) return this.skip();
          const t = await setup(this, mode, (dirs) => fs.symlinkSync(target(dirs), path.join(dirs.data, 'win'), 'dir'));
          if (t == null) return this.skip();
          try {
            const {got, reports} = await through(t, 'win');
            assert.deepStrictEqual([got.stat, got.readFile, got.readdir, got.writeFile, got['mkdir -p']], ['ok', 'ok', 'ok', 'ok', 'ok']);
            assert.deepStrictEqual(reports, []);
            assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), ['n', 'w', 'x']);
          } finally { await t.done(); }
        });
      }
    });
  }
});

// (a Windows link's target as Windows takes it: text, its ".." included,
// from the folder holding the link; null for a form it reads by more than
// its text -- pure, so every platform runs it)
describe('fs-broker 50: a Windows link target as Windows takes it (winLinkTarget)', () => {
  const at = 'C:\\srv\\m\\data\\l';
  const cwd = 'C:\\work';
  it('a drive-letter, a relative and a "\\"-rooted target: the absolute path the text gives', () => {
    for (const [link, want] of [
      ['C:\\srv\\m\\decl', 'C:\\srv\\m\\decl'],
      ['c:/srv/m/decl/', 'c:\\srv\\m\\decl'],
      ['..\\decl', 'C:\\srv\\m\\decl'],
      ['..\\..\\decl', 'C:\\srv\\decl'],
      ['..\\..\\m\\decl', 'C:\\srv\\m\\decl'],
      ['..\\side\\..\\decl', 'C:\\srv\\m\\decl'],
      ['../decl', 'C:\\srv\\m\\decl'],
      ['\\srv\\m\\decl', 'C:\\srv\\m\\decl'],
      ['\\\\?\\C:\\srv\\m\\decl', 'C:\\srv\\m\\decl'],
      ['D:\\x', 'D:\\x'],
      // (a ".." past the drive's root stays at the root, as Windows takes it)
      ['C:\\..\\..\\x', 'C:\\x'],
      ['..\\..\\..\\..\\..\\x', 'C:\\x'],
      ['\\..\\x', 'C:\\x'],
      // (both separators in one target)
      ['..\\side/../decl', 'C:\\srv\\m\\decl']
    ]) assert.strictEqual(winLinkTarget(at, link, cwd), want, link);
  });
  it('a form the system reads by more than its text: none', () => {
    for (const link of ['\\\\server\\share\\decl', '\\\\.\\C:\\decl', '\\\\?\\UNC\\server\\share', '//server/share', 'C:decl',
      '..\\decl:s', 'C:\\srv\\m\\decl:s', '..\\decl.', '..\\decl ', '..\\con', '..\\NUL.txt']) {
      assert.strictEqual(winLinkTarget(at, link, cwd), null, link);
    }
    assert.strictEqual(winLinkTarget(at, '\\srv\\m\\decl', 'D:\\work'), null, 'a "\\"-rooted target, the process on another drive');
    assert.strictEqual(winLinkTarget(at, '\\srv\\m\\decl', ''), null, 'a "\\"-rooted target, no current folder');
    for (const here of ['\\\\srvB\\x', '\\\\srvA\\share\\w']) {
      assert.strictEqual(winLinkTarget('\\\\srvA\\share\\m\\data\\l', '\\m\\decl', here), null, `a "\\"-rooted target from a link on a share (${here})`);
    }
    for (const link of ['\\\\?\\C:\\srv\\m\\data\\..\\decl', '\\\\?\\C:\\srv\\.\\m\\decl', '\\\\?\\C:\\srv\\\\m\\decl']) {
      assert.strictEqual(winLinkTarget(at, link, cwd), null, `a \\\\?\\ path Windows doesn't normalize: ${link}`);
    }
  });
});
