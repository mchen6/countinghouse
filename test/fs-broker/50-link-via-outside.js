'use strict';

// An operator's link whose text goes out of every root by a name and comes
// back by "..", as /data/via -> ../side/../decl: the system resolves "side"
// before the "..", so what is there (nothing, a folder, a file, a folder it
// can't search, a link) would decide the answer, and a module would learn
// it. A ".." applied to a name entered outside every root is an escape,
// whatever is there. The forms with no such ".." are untouched: an absolute
// link, one through a system link (macOS's /tmp, emulated), and on Windows
// the drive-letter and "\" forms, which are the system's to resolve.

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {PinRegistry} = require('../../lib/fs-broker/pin-registry');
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
      // (on Windows a recursive mkdir past an operator's link, its parent
      // not there yet, is refused, as it was before this change: the walk
      // that judges a path that fails to resolve (failsWhere) takes a link
      // target with a "\" or a ":", or a leading "/", as outside, and
      // Windows gives every link it makes such a target. The answer and the
      // reports are a refused write's)
      const madePast = WIN ? (mode === 'enforce' ? 'ENOENT' : 'EACCES') : 'ok';
      const madePastReports = !WIN ? [] : mode === 'enforce' ? ['escape'] : ['denied', 'escape'];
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
            // (and the link works, as before)
            assert.deepStrictEqual([there.got.stat, there.got.readFile, there.got.readdir, there.got.writeFile], ['ok', 'ok', 'ok', 'ok']);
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
          assert.deepStrictEqual(got, {'stat': 'ok', 'readFile': 'ok', 'readdir': 'ok', 'writeFile': 'ok', 'mkdir -p': madePast, 'symlink': 'EPERM'});
          assert.deepStrictEqual(reports, madePastReports);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.decl).sort(), WIN ? ['w', 'x'] : ['n', 'w', 'x']);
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

      // (a writable root not there yet, declared through an operator's link
      // with a ".." on its own way -- W/via -> ../side/../decl, the root
      // W/via/cache -- or with such a link moved by the module into the
      // place of one on a root's way that the namespace kept as written
      // (W/l -> ro, the root W/l/cache): its own way is read as text, so
      // the root itself answers one way whatever side is, and nothing is
      // made in decl. With a link of the module's at decl/cache, an
      // exclusive create by the root's name answers the same too)
      for (const form of ['declared', 'renamed']) {
        it(`a root not there yet with a ".." link on its own way (${form}) answers one way, whatever is out there`, async function() {
          if (WIN) return this.skip();
          const got = {};
          // (a folder the process can't search: POSIX, not as root)
          const states = ['absent', 'folder', 'file'].concat(process.getuid && process.getuid() === 0 ? [] : ['unsearchable']);
          for (const state of states) {
            for (const leaf of [false, true]) {
              const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
              const d = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), W: path.join(base, 'W'), decl: path.join(base, 'decl')};
              Object.values(d).forEach((x) => fs.mkdirSync(x));
              fs.writeFileSync(path.join(d.decl, 'x'), 'in decl');
              if (state === 'folder' || state === 'unsearchable') fs.mkdirSync(path.join(base, 'side'));
              if (state === 'file') fs.writeFileSync(path.join(base, 'side'), 'a file');
              fs.symlinkSync('../side/../decl', path.join(d.W, 'via'));
              const declared = [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}];
              let cache;
              if (form === 'declared') {
                cache = path.join(d.W, 'via', 'cache');
              } else {
                fs.mkdirSync(path.join(d.W, 'ro'));
                fs.symlinkSync('ro', path.join(d.W, 'l'));
                declared.push({path: path.join(d.W, 'ro'), access: 'r'});
                cache = path.join(d.W, 'l', 'cache');
              }
              declared.push({path: cache, access: 'rw'});
              const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
              await namespace.prepare();
              assert.strictEqual(namespace.roots.find((r) => r.host === cache).real, cache, 'kept as written');
              // (a link the module makes in decl since)
              if (leaf) fs.symlinkSync('x', path.join(d.decl, 'cache'));
              const rules = [];
              const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule) => rules.push(rule)});
              if (state === 'unsearchable') fs.chmodSync(path.join(base, 'side'), 0o000);
              try {
                if (form === 'renamed') assert.strictEqual(await answer(broker.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')])), 'ok', 'the module moves the link');
                const row = leaf ?
                  {wx: await answer(broker.handle('open', [cache, 'wx']))} :
                  {mkdir: await answer(broker.handle('mkdir', [cache, {recursive: true}])), writeFile: await answer(broker.handle('writeFile', [cache, 'module', 'w', 0o666]))};
                row.decl = fs.readdirSync(d.decl).sort();
                row.reports = rules;
                got[`${state}${leaf ? ' with a leaf link' : ''}`] = row;
              } finally {
                if (state === 'unsearchable') fs.chmodSync(path.join(base, 'side'), 0o755);
                await broker.closeAll();
              }
            }
          }
          // (the answers, and what is reported, the same whatever side is)
          const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
          const one = got.absent;
          const oneLeaf = got['absent with a leaf link'];
          assert.deepStrictEqual([one.mkdir, one.writeFile, one.decl, oneLeaf.wx, oneLeaf.decl], [refused, refused, ['x'], refused, ['cache', 'x']], JSON.stringify(got));
          assert.ok(one.reports.length > 0, `reported: ${JSON.stringify(got)}`);
          for (const state of states) {
            assert.deepStrictEqual(got[state], one, `${state}: ${JSON.stringify(got)}`);
            assert.deepStrictEqual(got[`${state} with a leaf link`], oneLeaf, `${state} with a leaf link: ${JSON.stringify(got)}`);
          }
        });
      }

      // (a writable root that is there, declared through a link in a root
      // the module can write (W/l -> real, the root W/l/cache): the names on
      // its way are busy, as a read-only root's are, so the module can't
      // move a link with a ".." onto that way, and a path under the root
      // answers one way whatever is out there)
      it('a writable root there, declared through a link in a writable root: the names on its way are busy, and it answers one way, whatever is out there', async function() {
        if (WIN) return this.skip();
        const got = {};
        for (const state of ['absent', 'folder', 'file']) {
          const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
          const d = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), W: path.join(base, 'W'), decl: path.join(base, 'decl')};
          Object.values(d).forEach((x) => fs.mkdirSync(x));
          if (state === 'folder') fs.mkdirSync(path.join(base, 'side'));
          if (state === 'file') fs.writeFileSync(path.join(base, 'side'), 'a file');
          fs.mkdirSync(path.join(d.W, 'real', 'cache'), {recursive: true});
          fs.symlinkSync('real', path.join(d.W, 'l'));
          fs.symlinkSync('../side/../decl', path.join(d.W, 'via'));
          const cache = path.join(d.W, 'l', 'cache');
          const declared = [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: cache, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          await namespace.prepare();
          const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const row = {};
            row.rename = await answer(broker.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')]));
            row.unlinkWay = await answer(broker.handle('unlink', [path.join(d.W, 'l')]));
            row.renameWay = await answer(broker.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
            row.mkdir = await answer(broker.handle('mkdir', [path.join(d.decl, 'cache')]));
            row.write = await answer(broker.handle('writeFile', [path.join(d.decl, 'cache', 'f'), 'module', 'w', 0o666]));
            row.stat = await answer(broker.handle('stat', [path.join(cache, 'f')]));
            row.wx = await answer(broker.handle('open', [path.join(cache, 'f'), 'wx']));
            row.real = fs.readdirSync(path.join(d.W, 'real', 'cache')).sort();
            got[state] = row;
          } finally {
            await broker.closeAll();
          }
        }
        assert.deepStrictEqual(got.absent, {rename: 'EBUSY', unlinkWay: 'EBUSY', renameWay: 'EBUSY', mkdir: 'ok', write: 'ok', stat: 'ENOENT', wx: 'ok', real: ['f']}, JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(got[state], got.absent, `${state}: ${JSON.stringify(got)}`);
      });

      // (one declared by a link of the operator's in a root the module can
      // write (W/lnk -> target): that link is held too, by another name of
      // the module's as well, so a link with a ".." can't take its place)
      it('a writable root there, declared by a link in a writable root: that link is busy by any name, and it answers one way, whatever is out there', async function() {
        if (WIN) return this.skip();
        const got = {};
        for (const state of ['absent', 'folder', 'file']) {
          const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
          const d = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), W: path.join(base, 'W'), decl: path.join(base, 'decl')};
          Object.values(d).forEach((x) => fs.mkdirSync(x));
          if (state === 'folder') fs.mkdirSync(path.join(base, 'side'));
          if (state === 'file') fs.writeFileSync(path.join(base, 'side'), 'a file');
          fs.mkdirSync(path.join(d.W, 'target'));
          fs.symlinkSync('target', path.join(d.W, 'lnk'));
          fs.symlinkSync('../side/../decl', path.join(d.W, 'via'));
          const lnk = path.join(d.W, 'lnk');
          const declared = [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: lnk, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          await namespace.prepare();
          const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const row = {};
            row.alias = await answer(broker.handle('symlink', ['.', path.join(d.W, 'alias')]));
            row.renameByAlias = await answer(broker.handle('rename', [path.join(d.W, 'alias', 'lnk'), path.join(d.W, 'old')]));
            row.unlinkByAlias = await answer(broker.handle('unlink', [path.join(d.W, 'alias', 'lnk')]));
            row.renameOnto = await answer(broker.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'alias', 'lnk')]));
            row.mkdir = await answer(broker.handle('mkdir', [path.join(d.decl, 'x')]));
            row.write = await answer(broker.handle('writeFile', [path.join(d.decl, 'x', 'f'), 'module', 'w', 0o666]));
            row.stat = await answer(broker.handle('stat', [path.join(lnk, 'x', 'f')]));
            row.link = fs.readlinkSync(lnk);
            got[state] = row;
          } finally {
            await broker.closeAll();
          }
        }
        assert.deepStrictEqual(got.absent, {alias: 'ok', renameByAlias: 'EBUSY', unlinkByAlias: 'EBUSY', renameOnto: 'EBUSY', mkdir: 'ok', write: 'ok', stat: 'ENOENT', link: 'target'}, JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(got[state], got.absent, `${state}: ${JSON.stringify(got)}`);
      });

      // (a way that passes through a folder inside the root's own folder
      // before a ".." brings it back (W/x -> r/s/.., the root W/x): a ".."
      // past a link in a writable root, so kept as written, and nothing on
      // its way held)
      it('a writable root there whose way dips into its own folder and comes back by "..": kept as written at start, nothing on its way held', async function() {
        if (WIN) return this.skip();
        {
          const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
          const d = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), W: path.join(base, 'W'), decl: path.join(base, 'decl')};
          Object.values(d).forEach((x) => fs.mkdirSync(x));
          fs.mkdirSync(path.join(d.W, 'r', 's'), {recursive: true});
          fs.symlinkSync('r/s/..', path.join(d.W, 'x'));
          const x = path.join(d.W, 'x');
          const declared = [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: x, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          await namespace.prepare();
          const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const row = {kept: namespace.roots.find((r) => r.host === x).real === x};
            row.write = await answer(broker.handle('writeFile', [path.join(x, 'f'), 'module', 'w', 0o666]));
            row.renameDip = await answer(broker.handle('rename', [path.join(d.W, 'r', 's'), path.join(d.W, 'r', 's2')]));
            row.rmdirDip = await answer(broker.handle('rmdir', [path.join(d.W, 'r', 's2')]));
            row.real = fs.readdirSync(path.join(d.W, 'r')).sort();
            assert.deepStrictEqual(row, {kept: true, write: mode === 'enforce' ? 'ENOENT' : 'EACCES', renameDip: 'ok', rmdirDip: 'ok', real: []});
          } finally {
            await broker.closeAll();
          }
        }
      });

      // The held way across workers and starts. The layout of the first
      // row above: W/l -> real, the root W/l/cache, W/via -> ../side/../decl.
      // (lay: the folders and links, side as asked; prep: a namespace and a
      // broker over them, given the registry of held names it shares)
      const lay = (state) => {
        const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
        const d = {base, app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), W: path.join(base, 'W'), decl: path.join(base, 'decl')};
        Object.values(d).forEach((x) => { if (x !== base) fs.mkdirSync(x); });
        if (state === 'folder') fs.mkdirSync(path.join(base, 'side'));
        if (state === 'file') fs.writeFileSync(path.join(base, 'side'), 'a file');
        fs.mkdirSync(path.join(d.W, 'real', 'cache'), {recursive: true});
        fs.symlinkSync('real', path.join(d.W, 'l'));
        fs.symlinkSync('../side/../decl', path.join(d.W, 'via'));
        d.cache = path.join(d.W, 'l', 'cache');
        return d;
      };
      const prep = async(d, pinRegistry) => {
        const declared = [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: d.cache, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        await namespace.prepare();
        return new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}, pinRegistry});
      };
      // (a worker whose own start held nothing: the root not there then --
      // removed by the host and made again after -- or, as a second form,
      // its folder unreadable then)
      const pinless = async(d, how, pinRegistry) => {
        if (how === 'removed') {
          fs.rmSync(path.join(d.W, 'real', 'cache'), {recursive: true});
          try { return await prep(d, pinRegistry); } finally { fs.mkdirSync(path.join(d.W, 'real', 'cache')); }
        }
        fs.chmodSync(d.W, 0);
        try { return await prep(d, pinRegistry); } finally { fs.chmodSync(d.W, 0o755); }
      };
      const unreadableSkips = () => WIN || (typeof(process.getuid) === 'function' && process.getuid() === 0);

      for (const how of ['removed', 'unreadable']) {
        it(`two workers in one process: a name on the way the first holds is busy to the second, whose own start held nothing (${how}), while the first lives`, async function() {
          if (WIN || (how === 'unreadable' && unreadableSkips())) return this.skip();
          const d = lay('absent');
          const shared = new PinRegistry();
          const a = await prep(d, shared);
          const b = await pinless(d, how, shared);
          try {
            assert.deepStrictEqual(b.ns.pinned, [], 'the second worker holds nothing of its own');
            const row = {};
            row.renameOnto = await answer(b.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')]));
            row.unlinkWay = await answer(b.handle('unlink', [path.join(d.W, 'l')]));
            row.renameWay = await answer(b.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
            await a.closeAll();
            row.afterRename = await answer(b.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
            assert.deepStrictEqual(row, {renameOnto: 'EBUSY', unlinkWay: 'EBUSY', renameWay: 'EBUSY', afterRename: 'ok'});
          } finally {
            await a.closeAll();
            await b.closeAll();
          }
        });
      }

      // (a worker that ends with a call still in flight, stuck in the host:
      // its bridge closes it at once, and its holds go with it. The host's
      // lstat stubbed in the test, restored in the hooks)
      describe('a worker closed with a call still in flight', () => {
        let lstat;
        before(() => { lstat = fsp.lstat; });
        afterEach(() => { fsp.lstat = lstat; });
        it('drops its holds', async function() {
          if (WIN) return this.skip();
          const d = lay('absent');
          const shared = new PinRegistry();
          const a = await prep(d, shared);
          const b = await pinless(d, 'removed', shared);
          let release;
          const stuck = new Promise((resolve) => { release = resolve; });
          let entered;
          const inHost = new Promise((resolve) => { entered = resolve; });
          let once = false;
          fsp.lstat = async(p, ...rest) => {
            if (!once && String(p) === path.join(d.W, 'l')) { once = true; entered(); await stuck; }
            return lstat(p, ...rest);
          };
          try {
            const call = answer(a.handle('stat', [path.join(d.cache, 'x')]));
            // (the call stuck on the held way's look, or this fails here)
            await Promise.race([inHost, call.then(() => { throw new Error('the call ended before it looked at the held way'); })]);
            const before = await answer(b.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
            await a.closeAll();
            const after = await answer(b.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
            release();
            await call;
            assert.deepStrictEqual({before, after}, {before: 'EBUSY', after: 'ok'});
          } finally {
            fsp.lstat = lstat;
            release();
            await a.closeAll();
            await b.closeAll();
          }
        });
      });

      // (a read-only folder declared through the same link: its held way is
      // shared too, with a worker of another module that can write W and
      // declared nothing inside it; and, shared with none -- another runtime
      // process -- a way moved onto it and left answers as outside, whatever
      // is out there)
      const roLay = (state) => {
        const d = lay(state);
        fs.mkdirSync(path.join(d.W, 'real', 'ro'));
        fs.writeFileSync(path.join(d.W, 'real', 'ro', 'x'), 'read-only');
        d.ro = path.join(d.W, 'l', 'ro');
        return d;
      };
      const roPrep = async(d, decls, pinRegistry) => {
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared: decls, protectedPaths: []});
        await namespace.prepare();
        return new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}, pinRegistry});
      };
      const withRo = (d) => [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: d.ro, access: 'r'}];
      const writerOnly = (d) => [{path: d.W, access: 'rw'}, {path: d.decl, access: 'rw'}];

      it('a read-only folder declared through a link in a writable root: its way is busy to another worker that holds nothing of it, while the first lives', async function() {
        if (WIN) return this.skip();
        const d = roLay('absent');
        const shared = new PinRegistry();
        const a = await roPrep(d, withRo(d), shared);
        const b = await roPrep(d, writerOnly(d), shared);
        try {
          assert.deepStrictEqual(b.ns.pinned, [], 'the second worker holds nothing of its own');
          const row = {};
          row.renameOnto = await answer(b.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')]));
          row.read = await answer(a.handle('readFile', [path.join(d.ro, 'x')]));
          await a.closeAll();
          row.afterRename = await answer(b.handle('rename', [path.join(d.W, 'real'), path.join(d.W, 'moved')]));
          assert.deepStrictEqual(row, {renameOnto: 'EBUSY', read: 'ok', afterRename: 'ok'});
        } finally {
          await a.closeAll();
          await b.closeAll();
        }
      });

      it('a read-only folder whose held way is moved by what this process holds nothing of, and left, answers as outside, whatever is out there', async function() {
        if (WIN) return this.skip();
        const got = {};
        for (const state of ['absent', 'folder', 'file']) {
          const d = roLay(state);
          fs.mkdirSync(path.join(d.decl, 'ro'));
          fs.writeFileSync(path.join(d.decl, 'ro', 'x'), 'in decl');
          const a = await roPrep(d, withRo(d), new PinRegistry());
          const b = await roPrep(d, writerOnly(d), new PinRegistry());
          try {
            const row = {};
            row.moved = await answer(b.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')]));
            row.stat = await answer(a.handle('stat', [path.join(d.ro, 'x')]));
            row.statRoot = await answer(a.handle('stat', [d.ro]));
            row.read = await answer(a.handle('readFile', [path.join(d.ro, 'x')]));
            row.readdir = await answer(a.handle('readdir', [d.ro]));
            got[state] = row;
          } finally {
            await a.closeAll();
            await b.closeAll();
          }
        }
        assert.deepStrictEqual(got.absent, {moved: 'ok', stat: 'ENOENT', statRoot: 'ENOENT', read: 'ENOENT', readdir: 'ENOENT'}, JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(got[state], got.absent, `${state}: ${JSON.stringify(got)}`);
      });

      // (another runtime process on the same folders shares no held names:
      // a worker there moves a link with a ".." onto the way and leaves it.
      // The first worker's calls into the root answer one way, whatever is
      // out there, and write nothing)
      it('a held way moved by what this process holds nothing of, and left, answers as outside, whatever is out there', async function() {
        if (WIN) return this.skip();
        const got = {};
        for (const state of ['absent', 'folder', 'file']) {
          const d = lay(state);
          const a = await prep(d, new PinRegistry());
          const b = await pinless(d, 'removed', new PinRegistry());
          try {
            const row = {};
            row.mkdir = await answer(b.handle('mkdir', [path.join(d.decl, 'cache')]));
            row.write = await answer(b.handle('writeFile', [path.join(d.decl, 'cache', 'f'), 'module', 'w', 0o666]));
            row.moved = await answer(b.handle('rename', [path.join(d.W, 'via'), path.join(d.W, 'l')]));
            row.stat = await answer(a.handle('stat', [path.join(d.cache, 'f')]));
            row.statRoot = await answer(a.handle('stat', [d.cache]));
            row.readdir = await answer(a.handle('readdir', [d.cache]));
            row.writeIn = await answer(a.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666]));
            row.mkdirIn = await answer(a.handle('mkdir', [path.join(d.cache, 'n')]));
            row.decl = fs.readdirSync(path.join(d.decl, 'cache')).sort();
            got[state] = row;
          } finally {
            await a.closeAll();
            await b.closeAll();
          }
        }
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        assert.deepStrictEqual(got.absent, {mkdir: 'ok', write: 'ok', moved: 'ok', stat: 'ENOENT', statRoot: 'ENOENT', readdir: 'ENOENT', writeIn: refused, mkdirIn: refused, decl: ['f']}, JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(got[state], got.absent, `${state}: ${JSON.stringify(got)}`);
      });

      // (a start after such a move: the root's way, past a link in a
      // writable root, applies a ".." to a name outside every root. It is
      // kept as written, and answers one way whatever is out there)
      it('a writable root there whose way, past a link in a writable root, applies ".." to a name outside every root: kept as written at start, one answer whatever is out there', async function() {
        if (WIN) return this.skip();
        const got = {};
        for (const state of ['absent', 'folder', 'file']) {
          const d = lay(state);
          fs.unlinkSync(path.join(d.W, 'l'));
          fs.renameSync(path.join(d.W, 'via'), path.join(d.W, 'l'));
          fs.mkdirSync(path.join(d.decl, 'cache'));
          fs.writeFileSync(path.join(d.decl, 'cache', 'f'), 'in decl');
          const c = await prep(d);
          try {
            const row = {};
            row.stat = await answer(c.handle('stat', [path.join(d.cache, 'f')]));
            row.statRoot = await answer(c.handle('stat', [d.cache]));
            row.readdir = await answer(c.handle('readdir', [d.cache]));
            row.writeIn = await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666]));
            row.decl = fs.readdirSync(path.join(d.decl, 'cache')).sort();
            got[state] = row;
          } finally {
            await c.closeAll();
          }
        }
        // (under audit a read outside gets the errno the system gives it, as
        // any read outside does: only the writes, refused, and what is in
        // decl are one answer there)
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const shown = (row) => (mode === 'enforce' ? row : {writeIn: row.writeIn, decl: row.decl});
        assert.deepStrictEqual(shown(got.absent), shown({stat: 'ENOENT', statRoot: 'ENOENT', readdir: 'ENOENT', writeIn: refused, decl: ['f']}), JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(shown(got[state]), shown(got.absent), `${state}: ${JSON.stringify(got)}`);
      });

      // (a start whose walk, past a link in a writable root, finds a name
      // missing that the system found -- removed by a host process between
      // the two looks, emulated: the walk's lstat of it stubbed to ENOENT.
      // The way has no "..": W/l -> <base>/R2/side, R2 a read-only root,
      // the root W/l/cache. With side there to both, followed: the write
      // lands in R2/side/cache. Missing to the walk: kept as written, and
      // answered as every kept folder is)
      it('a writable root there whose walk, past a link in a writable root, finds a name missing that the system found: kept as written at start', async function() {
        if (WIN) return this.skip();
        const d = lay('absent');
        const R2 = path.join(d.base, 'R2');
        const side = path.join(R2, 'side');
        fs.mkdirSync(path.join(side, 'cache'), {recursive: true});
        fs.unlinkSync(path.join(d.W, 'l'));
        fs.symlinkSync(side, path.join(d.W, 'l'));
        const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.cache, access: 'rw'}];
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const got = {};
        for (const state of ['there', 'vanishing']) {
          let looks = 0;
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const lstat = fsp.lstat;
          try {
            if (state === 'vanishing') fsp.lstat = (q, ...rest) => (String(q) === side ? (looks++, Promise.reject(Object.assign(new Error('gone'), {code: 'ENOENT'}))) : lstat(q, ...rest));
            await namespace.prepare();
          } finally {
            fsp.lstat = lstat;
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            got[state] = {looks: looks > 0, real: namespace.roots.find((r) => r.host === d.cache).real,
              stat: await answer(c.handle('stat', [d.cache])),
              writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
              written: fs.readdirSync(path.join(side, 'cache'))};
          } finally {
            await c.closeAll();
            fs.rmSync(path.join(side, 'cache', 'w'), {force: true});
          }
        }
        assert.deepStrictEqual(got, {
          there: {looks: false, real: path.join(side, 'cache'), stat: 'ok', writeIn: 'ok', written: ['w']},
          vanishing: {looks: true, real: d.cache, stat: 'ENOENT', writeIn: refused, written: []}});
      });

      // (a way with a ".." anywhere past such a link is kept as written,
      // wherever the ".." climbs from: out of a folder outside every root,
      // a link there whose target is ".", a folder left by a dip into a root
      // below it, above the root the link is in and back down by its name,
      // or to the folder beside it)
      it('a writable root there whose way has a ".." anywhere past a link in a writable root: kept as written at start', async function() {
        if (WIN) return this.skip();
        const d = lay('folder');
        // (decl/cache there from the start: each way leads to it, so the
        // root is there and only the rule on its way decides)
        fs.mkdirSync(path.join(d.decl, 'cache'));
        const b = path.basename(d.base);
        const inner = path.join(d.base, 'inner');
        fs.mkdirSync(path.join(inner, 'W2'), {recursive: true});
        fs.symlinkSync('.', path.join(inner, 'o'));
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const shapes = [
          {W: d.W, name: 'back', target: `../../${b}/side/../decl`},
          {W: path.join(inner, 'W2'), name: 'x', target: '../o/../decl'},
          {W: d.W, name: 'dip', target: `../../${b}/data/../../${b}/decl`},
          {W: d.W, name: 'up', target: `../../${b}/decl`},
          {W: d.W, name: 'sibling', target: '../decl'},
        ];
        const got = {};
        const want = {};
        for (const k of shapes) {
          fs.symlinkSync(k.target, path.join(k.W, k.name));
          const cache = path.join(k.W, k.name, 'cache');
          assert.strictEqual(fs.realpathSync.native(cache), path.join(d.decl, 'cache'), `${k.target}: leads to decl/cache, as the system resolves it`);
          const declared = [{path: k.W, access: 'rw'}, {path: d.decl, access: 'rw'}, {path: cache, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          await namespace.prepare();
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            got[k.target] = {kept: namespace.roots.find((r) => r.host === cache).real === cache,
              writeIn: await answer(c.handle('writeFile', [path.join(cache, 'w'), 'module', 'w', 0o666])),
              stat: mode === 'enforce' ? await answer(c.handle('stat', [cache])) : null,
              decl: fs.readdirSync(path.join(d.decl, 'cache'))};
            want[k.target] = {kept: true, writeIn: refused, stat: mode === 'enforce' ? 'ENOENT' : null, decl: []};
          } finally {
            await c.closeAll();
          }
          fs.rmSync(path.join(d.decl, 'cache', 'w'), {force: true});
        }
        assert.deepStrictEqual(got, want);
      });

      // (the other calls that remove or make a name at a held one)
      it('a writable root there, declared through a link in a writable root: rm -r, symlink and link at a name on its way are refused', async function() {
        if (WIN) return this.skip();
        const d = lay('absent');
        fs.writeFileSync(path.join(d.W, 'f'), 'a file');
        const a = await prep(d, new PinRegistry());
        try {
          const row = {};
          row.rmWay = await answer(a.handle('rm', [path.join(d.W, 'real'), {recursive: true, force: true}]));
          row.rmLink = await answer(a.handle('rm', [path.join(d.W, 'l'), {force: true}]));
          row.symlink = await answer(a.handle('symlink', ['real', path.join(d.W, 'l')]));
          row.link = await answer(a.handle('link', [path.join(d.W, 'f'), path.join(d.W, 'l')]));
          row.real = fs.readdirSync(path.join(d.W, 'real'));
          row.l = fs.readlinkSync(path.join(d.W, 'l'));
          assert.deepStrictEqual(row, {rmWay: 'EBUSY', rmLink: 'EBUSY', symlink: 'EEXIST', link: 'EEXIST', real: ['cache'], l: 'real'});
        } finally {
          await a.closeAll();
        }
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

      for (const [form, target] of [
        ['a drive-letter', (dirs) => dirs.decl],
        ['a "\\"-rooted', (dirs) => dirs.decl.slice(2)],
        ['a relative "\\"', () => '..\\decl']
      ]) {
        it(`on Windows, ${form} link to the declared folder is the system's to resolve, as before`, async function() {
          if (!WIN) return this.skip();
          const t = await setup(this, mode, (dirs) => fs.symlinkSync(target(dirs), path.join(dirs.data, 'win'), 'dir'));
          if (t == null) return this.skip();
          try {
            const {got, reports} = await through(t, 'win');
            assert.deepStrictEqual([got.stat, got.readFile, got.readdir, got.writeFile, got['mkdir -p']], ['ok', 'ok', 'ok', 'ok', madePast]);
            assert.deepStrictEqual(reports, madePastReports);
          } finally { await t.done(); }
        });
      }
    });
  }
});

// A root's own way read as text (rootChain), with the platform given: on
// Windows a name of dots and spaces counts as "..", a drive's path as Node
// writes it (\\?\C:\...) is read as that drive's, and any other absolute or
// drive-relative form counts as a way that can't be read: answered as
// outside. The looks are stubbed, in the hooks.
describe('fs-broker 50: a root\'s own way read as text, by platform (rootChain)', () => {
  let own;
  let tree;
  before(() => {
    own = {lstat: fsp.lstat, readlink: fsp.readlink};
    const look = (p) => {
      const at = tree[p];
      if (at == null) return Promise.reject(Object.assign(new Error('not there'), {code: 'ENOENT'}));
      return Promise.resolve(at);
    };
    fsp.lstat = (p) => look(String(p)).then((at) => ({isSymbolicLink: () => at.link != null, isDirectory: () => at.dir === true}));
    fsp.readlink = (p) => look(String(p)).then((at) => (at.link != null ? at.link : Promise.reject(Object.assign(new Error('not a link'), {code: 'EINVAL'}))));
  });
  after(() => Object.assign(fsp, own));
  const chain = (win32, real, links) => {
    const dir = {dir: true};
    tree = win32 ?
      {'C:\\W': dir, 'C:\\W\\real': dir, 'C:\\W\\real\\cache': dir, 'C:\\real': dir, 'C:\\real\\cache': dir, 'C:\\decl': dir, 'C:\\decl\\cache': dir} :
      {'/W': dir, '/W/real': dir, '/W/real/cache': dir, '/decl': dir, '/decl/cache': dir};
    for (const [at, link] of Object.entries(links)) tree[at] = {link};
    const self = {ns: {win32, hostPath: win32 ? path.win32 : path.posix}};
    return FsBroker.prototype.rootChain.call(self, {real});
  };
  const outside = {lands: null, dotDot: true};

  it('on Windows, a name of dots and spaces counts as ".."', async () => {
    for (const link of ['.. \\decl', '...\\decl', '. .\\decl', 'real\\..\\..\\decl']) {
      assert.deepStrictEqual(await chain(true, 'C:\\W\\l\\cache', {'C:\\W\\l': link}), outside, link);
    }
    // (on POSIX such a name is a name: not there, the way ends)
    assert.deepStrictEqual(await chain(false, '/W/l/cache', {'/W/l': '.. /decl'}), {lands: null, dotDot: false});
  });

  it('on Windows, a drive\'s path as Node writes it is read as that drive\'s', async () => {
    assert.deepStrictEqual(await chain(true, 'C:\\W\\l\\cache', {'C:\\W\\l': '\\\\?\\C:\\real'}), {lands: 'C:\\real\\cache', dotDot: false});
    assert.deepStrictEqual(await chain(true, 'C:\\W\\l\\cache', {'C:\\W\\l': 'C:\\real'}), {lands: 'C:\\real\\cache', dotDot: false});
    assert.deepStrictEqual(await chain(true, 'C:\\W\\l\\cache', {'C:\\W\\l': 'real'}), {lands: 'C:\\W\\real\\cache', dotDot: false});
  });

  it('on Windows, any other absolute or drive-relative form is a way that can\'t be read: outside', async () => {
    for (const link of ['\\real', '\\\\?\\UNC\\server\\share', '\\\\server\\share\\real', '\\\\.\\C:\\real', 'D:real', 'real\\x:y']) {
      assert.deepStrictEqual(await chain(true, 'C:\\W\\l\\cache', {'C:\\W\\l': link}), outside, link);
    }
  });
});
