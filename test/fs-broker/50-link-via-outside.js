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
const {PinRegistry} = require('../../lib/fs-broker/pin-registry');
const tmp = require('../helpers/test-tmp').forFile(['via-outside-']);
// (a spawn's declared folders, outside countinghouse's own)
const outTmp = require('../helpers/test-tmp').forFile(['link-via-ro-'], {base: require('os').tmpdir()});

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
        // (on Windows, where the writes went: decl, as the text reads)
        if (WIN) seen.made = {decl: fs.readdirSync(t.dirs.decl).sort(), n: fs.existsSync(path.join(t.dirs.decl, 'n')) ? fs.readdirSync(path.join(t.dirs.decl, 'n')) : null};
        return seen;
      };
      for (const state of Object.keys(sideStates)) {
        it(WIN ? `through a target that steps up into side and back into decl, with side ${state}: followed into decl as Windows reads the text, as with nothing there`
          : `through ../side/../decl, with side ${state}: answered as outside, nothing written, as with nothing there`, async function() {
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
            assert.deepStrictEqual(there.made, {decl: ['n', 'w', 'x'], n: ['m']}, 'made in decl');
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
              assert.strictEqual(namespace.roots.find((r) => r.vroot === cache).real, cache, 'kept as written');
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
            const row = {kept: namespace.roots.find((r) => r.vroot === x).real === x};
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
        // (one answer in both modes, whatever is out there: a read ENOENT,
        // a write refused)
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        assert.deepStrictEqual(got.absent, {stat: 'ENOENT', statRoot: 'ENOENT', readdir: 'ENOENT', writeIn: refused, decl: ['f']}, JSON.stringify(got));
        for (const state of ['folder', 'file']) assert.deepStrictEqual(got[state], got.absent, `${state}: ${JSON.stringify(got)}`);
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
            got[state] = {looks: looks > 0, real: namespace.roots.find((r) => r.vroot === d.cache).real,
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
            got[k.target] = {kept: namespace.roots.find((r) => r.vroot === cache).real === cache,
              writeIn: await answer(c.handle('writeFile', [path.join(cache, 'w'), 'module', 'w', 0o666])),
              stat: await answer(c.handle('stat', [cache])),
              decl: fs.readdirSync(path.join(d.decl, 'cache'))};
            want[k.target] = {kept: true, writeIn: refused, stat: 'ENOENT', decl: []};
          } finally {
            await c.closeAll();
          }
          fs.rmSync(path.join(d.decl, 'cache', 'w'), {force: true});
        }
        assert.deepStrictEqual(got, want);
      });

      // (the system's look at start and the walk's are two: a way changed
      // between them, by what this process holds nothing of, is emulated --
      // fsp.realpath, or fsp.stat, answers for the root, then the link W/l
      // is moved away and in its place: nothing, a folder (W/l/cache), a
      // loop of links (W/l -> m, W/m -> l), a link to a folder in W that
      // can't be read (W/l -> q, q mode 000), a folder that can't be read
      // (W/l mode 000, W/l/cache in it), or a file; or the root's stat is
      // refused, the link left, or with a folder put in its place. W/l ->
      // <base>/R2/side, R2 a read-only root, the root W/l/cache. After the
      // start the link is put back, as it was: a root followed would now
      // write into R2. Whichever look the change follows, kept as written,
      // and answered as every kept folder is)
      it('a writable root there to the system, whose way is changed before the walk: kept as written at start', async function() {
        if (WIN) return this.skip();
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const got = {};
        const want = {};
        const shapes = [['realpath', 'nothing'], ['stat', 'nothing'], ['stat', 'folder'], ['realpath', 'loop'], ['realpath', 'file'],
          ['stat', 'refused'], ['stat', 'refused folder']];
        // (a folder that can't be read: as root it can be)
        if (!unreadableSkips()) shapes.push(['realpath', 'link to unreadable'], ['realpath', 'unreadable folder']);
        for (const [after, put] of shapes) {
          const d = lay('absent');
          const R2 = path.join(d.base, 'R2');
          const side = path.join(R2, 'side');
          const l = path.join(d.W, 'l');
          const away = path.join(d.W, 'l-moved');
          fs.mkdirSync(path.join(side, 'cache'), {recursive: true});
          fs.unlinkSync(l);
          fs.symlinkSync(side, l);
          const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.cache, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          let moved = false;
          const move = () => {
            if (moved) return;
            moved = true;
            if (put === 'refused') return;
            fs.renameSync(l, away);
            if (put === 'folder' || put === 'refused folder' || put === 'unreadable folder') fs.mkdirSync(d.cache, {recursive: true});
            if (put === 'unreadable folder') fs.chmodSync(l, 0);
            if (put === 'file') fs.writeFileSync(l, 'a file');
            if (put === 'loop') {
              fs.symlinkSync('m', l);
              fs.symlinkSync('l', path.join(d.W, 'm'));
            }
            if (put === 'link to unreadable') {
              fs.mkdirSync(path.join(d.W, 'q', 'cache'), {recursive: true});
              fs.symlinkSync('q', l);
              fs.chmodSync(path.join(d.W, 'q'), 0);
            }
          };
          // (the link put back, as it was before the start)
          const putBack = () => {
            for (const x of [l, path.join(d.W, 'q')]) {
              const st = fs.lstatSync(x, {throwIfNoEntry: false});
              if (st != null && st.isDirectory()) fs.chmodSync(x, 0o755);
            }
            if (fs.lstatSync(away, {throwIfNoEntry: false}) == null) return;
            fs.rmSync(l, {recursive: true, force: true});
            fs.rmSync(path.join(d.W, 'm'), {force: true});
            fs.renameSync(away, l);
          };
          const {realpath, stat} = fsp;
          // (the root's own realpath is asked twice, for the clash check and
          // then for its place: the change follows the second, or its stat)
          const asked = {realpath: 0, stat: 0};
          const then = (look, name) => async(q, ...a) => {
            const hit = String(q) === d.cache && ++asked[name] === (name === 'realpath' ? 2 : 1) && after === name;
            if (hit && put.startsWith('refused')) {
              move();
              throw Object.assign(new Error('refused'), {code: 'EACCES'});
            }
            const r = await look(q, ...a);
            if (hit) move();
            return r;
          };
          try {
            fsp.realpath = then(realpath, 'realpath');
            fsp.stat = then(stat, 'stat');
            await namespace.prepare();
          } finally {
            Object.assign(fsp, {realpath, stat});
            putBack();
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          const k = `${after} ${put}`;
          try {
            const root = namespace.roots.find((r) => r.vroot === d.cache);
            got[k] = {moved, kept: root.real === d.cache, closed: root.closed === true,
              stat: await answer(c.handle('stat', [d.cache])),
              writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
              written: fs.readdirSync(path.join(side, 'cache'))};
            want[k] = {moved: true, kept: true, closed: true, stat: 'ENOENT', writeIn: refused, written: []};
          } finally {
            await c.closeAll();
          }
        }
        assert.deepStrictEqual(got, want);
      });

      // (the same for a root not there at start, placed past the link: the
      // link moved before the walk and a folder put in its place -- the
      // walk finds W/l/cache missing in W, not where the place was chosen.
      // After the start the link is put back: a root placed in R2 would be
      // made and written there)
      it('a writable root not there to the system, placed past a link whose way is changed before the walk: kept as written at start', async function() {
        if (WIN) return this.skip();
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const d = lay('absent');
        const R2 = path.join(d.base, 'R2');
        const side = path.join(R2, 'side');
        const l = path.join(d.W, 'l');
        const away = path.join(d.W, 'l-moved');
        fs.mkdirSync(side, {recursive: true});
        fs.unlinkSync(l);
        fs.symlinkSync(side, l);
        const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.cache, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        const realpath = fsp.realpath;
        let asked = 0;
        let moved = false;
        try {
          // (W/l's realpath, asked for the root's place: twice, as above)
          fsp.realpath = async(q, ...a) => {
            const r = await realpath(q, ...a);
            if (String(q) === l && ++asked === 2) {
              moved = true;
              fs.renameSync(l, away);
              fs.mkdirSync(l);
            }
            return r;
          };
          await namespace.prepare();
        } finally {
          fsp.realpath = realpath;
          if (moved) {
            fs.rmSync(l, {recursive: true, force: true});
            fs.renameSync(away, l);
          }
        }
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const root = namespace.roots.find((r) => r.vroot === d.cache);
          const got = {moved, kept: root.real === d.cache, closed: root.closed === true,
            mkdir: await answer(c.handle('mkdir', [d.cache, {recursive: true}])),
            writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
            inR2: fs.readdirSync(side)};
          assert.deepStrictEqual(got, {moved: true, kept: true, closed: true, mkdir: refused, writeIn: refused, inR2: []});
        } finally {
          await c.closeAll();
        }
      });

      // (a name the walk can't look at is taken where realpath puts it --
      // as one Node's permission model refuses under --hardened -- or, where
      // realpath can't say, as written; the walk stops at, or is led into, a
      // name in a writable root that it didn't take as one of its names:
      // kept too. Emulated, the looks refused only to the walk: W/d/cache a
      // link to <base>/R2/side/cache at the system's look, a folder by the
      // walk, put back after the start. With "realpath answers" the root
      // X/cache, X -> W/d, X's lstat refused (ERR_ACCESS_DENIED) and its
      // realpath giving W/d; with "taken as written" its realpath refused
      // too, X/cache then found in W; with "in it" the root W/d/cache, W's
      // own lstat refused. Past <base> taken as written (its lstat and
      // realpath refused), the root W/d/cache, and W: with "missing" not
      // there, with "not a folder" a file on its way (ENOTDIR), with
      // "realpath refused" its realpath refused; with "a link" W declared
      // by an operator's link <base>/Wl -> W, the root Wl/d/cache. W
      // itself is not kept, but with "a link": declared through Wl past
      // <base>, a name the walk can't look at, which the system followed --
      // a folder granted by hand under node --permission by its link's
      // spelling -- W is kept as written too)
      it('a writable root whose walk stops at, or is led into, a writable root by a name it can\'t look at, the way changed before the walk: kept as written at start', async function() {
        if (WIN) return this.skip();
        const checked = require('../../lib/fs-broker/checked-fs');
        const no = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
        const refuse = (code) => Promise.reject(Object.assign(new Error('refused'), {code}));
        const got = {};
        const want = {};
        const shapes = ['realpath answers', 'taken as written', 'in it', 'past base: missing', 'past base: not a folder', 'past base: realpath refused',
          'past base: a link'];
        for (const how of shapes) {
          const d = lay('absent');
          const R2 = path.join(d.base, 'R2');
          const side = path.join(R2, 'side');
          const dd = path.join(d.W, 'd');
          const at = path.join(dd, 'cache');
          const away = path.join(dd, 'cache-moved');
          fs.mkdirSync(path.join(side, 'cache'), {recursive: true});
          fs.mkdirSync(dd);
          fs.symlinkSync(path.join(side, 'cache'), at);
          const X = path.join(d.base, 'X');
          fs.symlinkSync(dd, X);
          const viaX = how === 'realpath answers' || how === 'taken as written';
          const Wl = path.join(d.base, 'Wl');
          if (how === 'past base: a link') fs.symlinkSync(d.W, Wl);
          const wHost = how === 'past base: a link' ? Wl : d.W;
          const root = viaX ? path.join(X, 'cache') : path.join(wHost, 'd', 'cache');
          const declared = [{path: wHost, access: 'rw'}, {path: R2, access: 'r'}, {path: root, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const {realpath} = fsp;
          const {identStat} = checked;
          // (what the walk is refused: {path: code} for its lstat, and for
          // its realpath)
          const look = {};
          const real = {};
          if (viaX) look[X] = 'ERR_ACCESS_DENIED';
          if (how === 'taken as written') real[X] = 'ERR_ACCESS_DENIED';
          if (how === 'in it') look[d.W] = 'EACCES';
          if (how.startsWith('past base')) {
            look[d.base] = 'ERR_ACCESS_DENIED';
            real[d.base] = 'ERR_ACCESS_DENIED';
          }
          if (how === 'past base: missing') look[d.W] = 'ENOENT';
          if (how === 'past base: not a folder') look[d.W] = 'ENOTDIR';
          if (how === 'past base: realpath refused') real[d.W] = 'EACCES';
          // (the shape's own stop: the look refused there, or with "a link"
          // the link looked at; and every name a walk looked at, none of
          // which may be past it, in W/d -- a walk that went on past its
          // stop would look there)
          const own = {'realpath answers': `look ${X}`, 'taken as written': `real ${X}`, 'in it': `look ${d.W}`, 'past base: missing': `look ${d.W}`,
            'past base: not a folder': `look ${d.W}`, 'past base: realpath refused': `real ${d.W}`, 'past base: a link': `seen ${Wl}`}[how];
          const fired = new Set();
          const seen = [];
          let asked = 0;
          let moved = false;
          try {
            checked.identStat = (q, ...a) => {
              if (inWalk()) {
                seen.push(String(q));
                fired.add(`seen ${q}`);
              }
              if (look[String(q)] == null || !inWalk()) return identStat(q, ...a);
              fired.add(`look ${q}`);
              return refuse(look[String(q)]);
            };
            // (the root's realpath, asked twice as above: the change follows
            // the second)
            fsp.realpath = async(q, ...a) => {
              if (real[String(q)] != null && inWalk()) {
                fired.add(`real ${q}`);
                return refuse(real[String(q)]);
              }
              const r = await realpath(q, ...a);
              if (String(q) === root && ++asked === 2) {
                moved = true;
                fs.renameSync(at, away);
                fs.mkdirSync(at);
              }
              return r;
            };
            await namespace.prepare();
          } finally {
            Object.assign(fsp, {realpath});
            checked.identStat = identStat;
            if (moved) {
              fs.rmdirSync(at);
              fs.renameSync(away, at);
            }
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const r = namespace.roots.find((x) => x.vroot === root);
            const w = namespace.roots.find((x) => x.vroot === wHost);
            const past = seen.filter((q) => [dd, path.join(Wl, 'd')].some((f) => q === f || q.startsWith(f + path.sep)));
            got[how] = {stopped: fired.has(own), past, moved, kept: r.real === root, closed: r.closed === true, wClosed: w.closed === true,
              writeIn: await answer(c.handle('writeFile', [path.join(root, 'w'), 'module', 'w', 0o666])),
              inR2: fs.readdirSync(path.join(side, 'cache'))};
            want[how] = {stopped: true, past: [], moved: true, kept: true, closed: true, wClosed: how === 'past base: a link', writeIn: no, inR2: []};
          } finally {
            await c.closeAll();
          }
        }
        assert.deepStrictEqual(got, want);
      });

      // (a ".." past a name taken as written -- one the permission model
      // refuses (--hardened), emulated: its lstat and realpath refused to
      // the walk -- applies to wherever that name leads, which the walk
      // can't know: an operator's link <base>/op -> A/../Bx, A an operator's
      // link to W/d, and W/d the module's link to <base>/R2/side, R2
      // read-only. The system places the root op/c, not there yet, in
      // R2/Bx; a <base>/Bx there too, which A/.. read as text would reach.
      // Kept as written: neither made nor written, nothing in R2)
      it('a writable root not there yet whose way applies ".." past a name the walk can\'t look at: kept as written at start', async function() {
        if (WIN) return this.skip();
        const checked = require('../../lib/fs-broker/checked-fs');
        const no = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const d = lay('absent');
        const R2 = path.join(d.base, 'R2');
        fs.mkdirSync(path.join(R2, 'side'), {recursive: true});
        fs.mkdirSync(path.join(R2, 'Bx'));
        fs.mkdirSync(path.join(d.base, 'Bx'));
        const dd = path.join(d.W, 'd');
        fs.symlinkSync(path.join(R2, 'side'), dd);
        const A = path.join(d.base, 'A');
        fs.symlinkSync(dd, A);
        const op = path.join(d.base, 'op');
        fs.symlinkSync('A/../Bx', op);
        const root = path.join(op, 'c');
        const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: root, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        const {realpath} = fsp;
        const {identStat} = checked;
        const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
        let stubbed = 0;
        const refuse = () => { stubbed++; return Promise.reject(Object.assign(new Error('refused'), {code: 'ERR_ACCESS_DENIED'})); };
        try {
          checked.identStat = (q, ...a) => (String(q) === A && inWalk() ? refuse() : identStat(q, ...a));
          fsp.realpath = (q, ...a) => (String(q) === A && inWalk() ? refuse() : realpath(q, ...a));
          await namespace.prepare();
        } finally {
          fsp.realpath = realpath;
          checked.identStat = identStat;
        }
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const r = namespace.roots.find((x) => x.vroot === root);
          const got = {stubbed: stubbed > 0, refusedAtStart: namespace.refusedAtStart, closed: r.closed === true,
            mkdir: await answer(c.handle('mkdir', [root])),
            writeIn: await answer(c.handle('writeFile', [path.join(root, 'w'), 'module', 'w', 0o666])),
            inR2: fs.readdirSync(path.join(R2, 'Bx')), inBx: fs.readdirSync(path.join(d.base, 'Bx'))};
          assert.deepStrictEqual(got, {stubbed: true, refusedAtStart: [], closed: true, mkdir: no, writeIn: no, inR2: [], inBx: []});
        } finally {
          await c.closeAll();
        }
      });

      // (the same way for a read-only folder, outside every root the module
      // can write: an operator's link <base>/op -> A/../Bx, A refused to the
      // walk (ERR_ACCESS_DENIED, emulated) and an operator's link to
      // <base>/far/near, the folder op/c in <base>/far/Bx; a <base>/Bx/c too,
      // which A/.. read as text would reach. Where A leads is unknown to the
      // walk, so where ".." goes is too: the spawn is refused under enforce,
      // saying why; under audit it starts and says it)
      it('a read-only folder whose way applies ".." past a name the walk can\'t look at: the spawn refused under enforce, said under audit', async function() {
        if (WIN) return this.skip();
        const checked = require('../../lib/fs-broker/checked-fs');
        const {createForWorker} = require('../../lib/fs-broker');
        const base = fs.realpathSync(outTmp.mkdtemp('link-via-ro-'));
        const mod = path.join(base, 'modules', 'mod');
        const W = path.join(base, 'W');
        fs.mkdirSync(mod, {recursive: true});
        fs.mkdirSync(W);
        fs.writeFileSync(path.join(mod, 'package.json'), '{"name": "m"}');
        fs.mkdirSync(path.join(base, 'far', 'near'), {recursive: true});
        fs.mkdirSync(path.join(base, 'far', 'Bx', 'c'), {recursive: true});
        fs.mkdirSync(path.join(base, 'Bx', 'c'), {recursive: true});
        const A = path.join(base, 'A');
        fs.symlinkSync(path.join(base, 'far', 'near'), A);
        fs.symlinkSync('A/../Bx', path.join(base, 'op'));
        const ro = path.join(base, 'op', 'c');
        const reason = `can't be checked, and its path may pass through a folder the module can write`;
        const {realpath} = fsp;
        const {identStat} = checked;
        const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
        let stubbed = 0;
        const refuse = () => { stubbed++; return Promise.reject(Object.assign(new Error('refused'), {code: 'ERR_ACCESS_DENIED'})); };
        const said = [];
        let fsb = null;
        let threw = null;
        try {
          checked.identStat = (q, ...a) => (String(q) === A && inWalk() ? refuse() : identStat(q, ...a));
          fsp.realpath = (q, ...a) => (String(q) === A && inWalk() ? refuse() : realpath(q, ...a));
          fsb = await createForWorker({name: 'm', mode, modulePath: mod, declared: [{path: W, access: 'rw'}, {path: ro, access: 'r'}],
            options: {moduleDataPath: path.join(base, 'store'), modulePath: path.join(base, 'modules')}, report: (rule, text) => said.push([rule, text])})
            .catch((e) => { threw = e; return null; });
        } finally {
          fsp.realpath = realpath;
          checked.identStat = identStat;
        }
        try {
          const got = {stubbed: stubbed > 0, refused: threw == null ? null : [threw.code, threw.message],
            said: said.filter(([rule]) => rule === 'declared'), readOnly: fsb == null ? null : fsb.namespace.roots.some((r) => r.vroot === ro && !r.writable)};
          assert.deepStrictEqual(got, mode === 'enforce'
            ? {stubbed: true, refused: ['MODULE_SANDBOX_REFUSED', `the declared folder ${ro} ${reason}`], said: [], readOnly: null}
            : {stubbed: true, refused: null, said: [['declared', `${ro} (${reason}; refused under enforce)`]], readOnly: true});
        } finally {
          if (fsb != null) await fsb.bridge.close();
        }
      });

      // (a root taken as written by the system's look -- its realpath
      // failing, with "loop" a loop of links at W/d then (W/d -> e, W/e ->
      // d), with "file" a file at W/d -- and restored before the walk,
      // reached by an operator's link outside every writable root
      // (<base>/op -> W/d): not kept, it follows no answer from that look;
      // its place is its path as written, through a link, so a call
      // through it answers as outside, and nothing is written anywhere)
      it('a writable root taken as written at start, its way through a writable root restored before the walk: follows nothing, answers as outside', async function() {
        if (WIN) return this.skip();
        const got = {};
        const want = {};
        for (const [put, code] of [['loop', 'ELOOP'], ['file', 'ENOTDIR']]) {
          const d = lay('absent');
          const dd = path.join(d.W, 'd');
          const e = path.join(d.W, 'e');
          if (put === 'loop') {
            fs.symlinkSync('e', dd);
            fs.symlinkSync('d', e);
          } else fs.writeFileSync(dd, 'a file');
          const op = path.join(d.base, 'op');
          fs.symlinkSync(dd, op);
          const root = path.join(op, 'x');
          const declared = [{path: d.W, access: 'rw'}, {path: root, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const {realpath} = fsp;
          let asked = 0;
          let failed = null;
          try {
            // (the root's place asked on its second realpath: the loop or
            // the file then, restored as the look ends)
            fsp.realpath = async(q, ...a) => {
              if (String(q) !== root || ++asked !== 2) return realpath(q, ...a);
              try { return await realpath(q, ...a); } catch (err) {
                failed = err.code;
                throw err;
              } finally {
                fs.unlinkSync(dd);
                if (put === 'loop') fs.unlinkSync(e);
                fs.mkdirSync(path.join(dd, 'x'), {recursive: true});
              }
            };
            await namespace.prepare();
          } finally {
            fsp.realpath = realpath;
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const r = namespace.roots.find((x) => x.vroot === root);
            got[put] = {failed, closed: r.closed === true,
              writeIn: await answer(c.handle('writeFile', [path.join(root, 'w'), 'module', 'w', 0o666])),
              inX: fs.readdirSync(path.join(dd, 'x')), inW: fs.readdirSync(d.W).sort(), inBase: fs.readdirSync(d.base).sort(),
              // (W/d/x, the folder the way now leads to, is no root's, yet is
              // held as a name on the way: busy. Over-refused, not a leak --
              // a follow-up)
              renameX: await answer(c.handle('rename', [path.join(dd, 'x'), path.join(dd, 'y')]))};
            want[put] = {failed: code, closed: false, writeIn: mode === 'enforce' ? 'ENOENT' : 'EACCES', inX: [],
              inW: ['d', 'l', 'real', 'via'], inBase: ['W', 'app', 'data', 'decl', 'op', 'tmp'], renameX: 'EBUSY'};
          } finally {
            await c.closeAll();
          }
        }
        assert.deepStrictEqual(got, want);
      });

      // (the --hardened record places only the paths it holds, resolved
      // before the server started: a root it doesn't hold is walked as
      // anywhere, and a way moved before the walk keeps it -- emulated: the
      // record holds the module's own folder, the root's realpath answers
      // and the way is moved after its stat)
      it('under the --hardened record, a writable root it doesn\'t hold, whose way is moved before the walk: kept as written at start', async function() {
        if (WIN) return this.skip();
        const known = require('../../lib/hardened-realpaths');
        const was = {has: known.has, realpathSync: known.realpathSync};
        const d = lay('absent');
        const R2 = path.join(d.base, 'R2');
        const side = path.join(R2, 'side');
        fs.mkdirSync(path.join(side, 'cache'), {recursive: true});
        fs.unlinkSync(path.join(d.W, 'l'));
        fs.symlinkSync(side, path.join(d.W, 'l'));
        const record = {[d.app]: d.app};
        const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.cache, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        const stat = fsp.stat;
        let moved = false;
        let asked = 0;
        try {
          known.has = (q) => Object.prototype.hasOwnProperty.call(record, q);
          known.realpathSync = (q) => { asked++; return record[q]; };
          fsp.stat = async(q, ...a) => {
            const r = await stat(q, ...a);
            if (!moved && String(q) === d.cache) {
              moved = true;
              fs.renameSync(path.join(d.W, 'l'), path.join(d.W, 'l-moved'));
            }
            return r;
          };
          await namespace.prepare();
        } finally {
          fsp.stat = stat;
          Object.assign(known, was);
        }
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const root = namespace.roots.find((r) => r.vroot === d.cache);
          const got = {asked: asked > 0, moved, kept: root.real === d.cache, closed: root.closed === true,
            writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
            written: fs.readdirSync(path.join(side, 'cache'))};
          assert.deepStrictEqual(got, {asked: true, moved: true, kept: true, closed: true, writeIn: mode === 'enforce' ? 'ENOENT' : 'EACCES', written: []});
        } finally {
          await c.closeAll();
        }
      });

      // (a root the --hardened record holds is placed by it, and its way is
      // looked at only by the link rule: past a link in a writable root, a
      // name missing keeps it -- emulated: the record gives W/l/cache ->
      // <base>/R2/side/cache, gone by the start)
      it('under the --hardened record, a writable root it holds, whose way past a link in a writable root has a name missing at start: kept as written', async function() {
        if (WIN) return this.skip();
        const known = require('../../lib/hardened-realpaths');
        const was = {has: known.has, realpathSync: known.realpathSync};
        const d = lay('absent');
        const R2 = path.join(d.base, 'R2');
        const side = path.join(R2, 'side');
        fs.mkdirSync(side, {recursive: true});
        fs.unlinkSync(path.join(d.W, 'l'));
        fs.symlinkSync(side, path.join(d.W, 'l'));
        const record = {[d.app]: d.app, [d.cache]: path.join(side, 'cache')};
        const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.cache, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        let asked = 0;
        try {
          known.has = (q) => Object.prototype.hasOwnProperty.call(record, q);
          known.realpathSync = (q) => { if (q === d.cache) asked++; return record[q]; };
          await namespace.prepare();
        } finally {
          Object.assign(known, was);
        }
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const root = namespace.roots.find((r) => r.vroot === d.cache);
          const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
          const got = {asked: asked > 0, kept: root.real === d.cache, closed: root.closed === true,
            mkdir: await answer(c.handle('mkdir', [d.cache, {recursive: true}])),
            writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
            inR2: fs.readdirSync(side)};
          assert.deepStrictEqual(got, {asked: true, kept: true, closed: true, mkdir: refused, writeIn: refused, inR2: []});
        } finally {
          await c.closeAll();
        }
      });

      // (no link in a writable root on the way, and the walk stopped with
      // names left it couldn't see past, which the system's look followed:
      // an operator's link the walk doesn't follow -- a share's link on
      // Windows, whose target is in a form the walk doesn't read --,
      // emulated by its readlink refused; or a name of the operator's the
      // walk can't look at at all, its lstat and realpath refused; or the
      // root's stat failing otherwise than "not there", emulated: kept as
      // written, nothing written where the link leads)
      it('a writable root whose walk stops at a name it can\'t see past, or whose stat fails otherwise than not there, where the system found it elsewhere than as written: kept as written at start', async function() {
        if (WIN) return this.skip();
        const got = {};
        const no = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const checked = require('../../lib/fs-broker/checked-fs');
        const hows = ['operator link not followed', 'operator name unlooked', 'stat refused'];
        for (const how of hows) {
          const d = lay('absent');
          fs.mkdirSync(path.join(d.decl, 'cache'));
          const op = path.join(d.base, 'op');
          fs.symlinkSync(d.decl, op);
          const root = path.join(op, 'cache');
          const declared = [{path: d.W, access: 'rw'}, {path: root, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const {readlink, stat, realpath} = fsp;
          const {identStat} = checked;
          const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
          let stubbed = 0;
          const refuse = () => { stubbed++; return Promise.reject(Object.assign(new Error('refused'), {code: 'EACCES'})); };
          try {
            if (how === 'operator link not followed') fsp.readlink = (q, ...a) => (String(q) === op ? refuse() : readlink(q, ...a));
            else if (how === 'operator name unlooked') {
              checked.identStat = (q, ...a) => (String(q) === op && inWalk() ? refuse() : identStat(q, ...a));
              fsp.realpath = (q, ...a) => (String(q) === op && inWalk() ? refuse() : realpath(q, ...a));
            } else fsp.stat = (q, ...a) => (String(q) === root ? refuse() : stat(q, ...a));
            await namespace.prepare();
          } finally {
            Object.assign(fsp, {readlink, stat, realpath});
            checked.identStat = identStat;
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const r = namespace.roots.find((x) => x.vroot === root);
            got[how] = {stubbed: stubbed > 0, closed: r.closed === true,
              writeIn: await answer(c.handle('writeFile', [path.join(root, 'w'), 'module', 'w', 0o666])),
              inDecl: fs.readdirSync(path.join(d.decl, 'cache'))};
          } finally {
            await c.closeAll();
          }
        }
        assert.deepStrictEqual(got, Object.fromEntries(hows.map((h) => [h, {stubbed: true, closed: true, writeIn: no, inDecl: []}])));
      });

      // (on Windows, a link to a share -- the runner's own admin share of
      // its system drive, \\localhost\C$ -- a target in a form the walk
      // doesn't follow: the system follows it, the walk stops there, so a
      // writable root past it is kept as written, nothing written where it
      // leads. (A share's own path can't be declared: a declared folder is a
      // normalized POSIX path, module-permissions parseFs, and "//" before a
      // server's name normalizes away.) One declared in another case than
      // its folders', which the system's look gives in theirs, is placed
      // and written: the case alone keeps nothing)
      it('on Windows, a writable root past a link to a share is kept as written at start; one in another case is written', async function() {
        if (!WIN) return this.skip();
        const no = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const base = fs.realpathSync(tmp.mkdtemp('via-share-'));
        if (!sameDrive(base)) return this.skip();
        const d = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
        Object.values(d).forEach((x) => fs.mkdirSync(x));
        for (const n of ['a', 'c']) fs.mkdirSync(path.join(d.decl, n));
        // (C:\x\y as the share gives it: \\localhost\C$\x\y)
        const share = path.win32.join('\\\\localhost', `${base[0]}$`, base.slice(2));
        assert.ok(fs.existsSync(path.join(share, 'decl')), `the admin share isn't reachable here: ${share}`);
        const nas = path.join(base, 'nas');
        fs.symlinkSync(path.join(share, 'decl'), nas, 'dir');
        const via = path.join(nas, 'a');
        const cased = path.join(base, 'DECL', 'c');
        // (as a module declares and reaches them: a path with a drive letter
        // is outside every root)
        const as = declaredAs;
        const declared = [via, cased].map((x) => ({path: as(x), access: 'rw'}));
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        await namespace.prepare();
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const got = {};
          for (const [k, root, n] of [['via', via, 'a'], ['cased', cased, 'c']]) {
            const r = namespace.roots.find((x) => x.vroot === as(root));
            got[k] = {found: r != null, refused: namespace.refusedAtStart.filter((x) => x.path === as(root)).length, closed: r != null && r.closed === true,
              writeIn: await answer(c.handle('writeFile', [as(path.join(root, 'w')), 'module', 'w', 0o666])),
              there: fs.readdirSync(path.join(d.decl, n))};
          }
          assert.deepStrictEqual(got, {via: {found: true, refused: 0, closed: true, writeIn: no, there: []},
            cased: {found: true, refused: 0, closed: false, writeIn: 'ok', there: ['w']}});
        } finally {
          await c.closeAll();
        }
      });

      // (W/d/cache, at its place to the system, nothing on its way changed:
      // its walk is refused <base> (ERR_ACCESS_DENIED, the permission model
      // emulated), takes it as written, and stops at W -- missing to it, or
      // its realpath refused -- having passed no name in W. Where it
      // stopped, the module could have changed the way since the system's
      // look: kept, though the system found it as written; W itself isn't)
      it('a writable root at its place, whose walk is led into a writable root by a name it can\'t look at and stops there: kept as written at start', async function() {
        if (WIN) return this.skip();
        const got = {};
        const no = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const checked = require('../../lib/fs-broker/checked-fs');
        const hows = ['missing to the walk', 'realpath refused'];
        for (const how of hows) {
          const d = lay('absent');
          const root = path.join(d.W, 'd', 'cache');
          fs.mkdirSync(root, {recursive: true});
          const declared = [{path: d.W, access: 'rw'}, {path: root, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const {realpath} = fsp;
          const {identStat} = checked;
          const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
          const fired = new Set();
          const refuse = (q, code) => { fired.add(`${code} ${q}`); return Promise.reject(Object.assign(new Error('refused'), {code})); };
          try {
            checked.identStat = (q, ...a) => {
              if (inWalk() && String(q) === d.base) return refuse(q, 'ERR_ACCESS_DENIED');
              if (inWalk() && String(q) === d.W && how === 'missing to the walk') return refuse(q, 'ENOENT');
              return identStat(q, ...a);
            };
            fsp.realpath = (q, ...a) => {
              if (inWalk() && String(q) === d.base) return refuse(q, 'ERR_ACCESS_DENIED');
              if (inWalk() && String(q) === d.W && how === 'realpath refused') return refuse(q, 'EACCES');
              return realpath(q, ...a);
            };
            await namespace.prepare();
          } finally {
            fsp.realpath = realpath;
            checked.identStat = identStat;
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const r = namespace.roots.find((x) => x.vroot === root);
            const w = namespace.roots.find((x) => x.vroot === d.W);
            got[how] = {stopped: fired.has(how === 'missing to the walk' ? `ENOENT ${d.W}` : `EACCES ${d.W}`), real: r.real === root,
              closed: r.closed === true, wClosed: w.closed === true,
              writeIn: await answer(c.handle('writeFile', [path.join(root, 'w'), 'module', 'w', 0o666])),
              inRoot: fs.readdirSync(root)};
          } finally {
            await c.closeAll();
          }
        }
        assert.deepStrictEqual(got, Object.fromEntries(hows.map((h) => [h, {stopped: true, real: true, closed: true, wClosed: false, writeIn: no, inRoot: []}])));
      });

      // (the same stops where the system found the root at its path as
      // written, no link on its way: nothing past them it could follow
      // that the walk couldn't; opens as before, not kept)
      it('a writable root whose walk stops at a name it can\'t look at, or whose stat fails otherwise than not there, found by the system as written: not kept', async function() {
        if (WIN) return this.skip();
        const got = {};
        const checked = require('../../lib/fs-broker/checked-fs');
        const hows = ['name unlooked', 'stat refused'];
        for (const how of hows) {
          const d = lay('absent');
          const root = path.join(d.decl, 'cache');
          fs.mkdirSync(root);
          const declared = [{path: d.W, access: 'rw'}, {path: root, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const {stat, realpath} = fsp;
          const {identStat} = checked;
          const inWalk = () => /\bnamesOf\b/.test(new Error().stack);
          let stubbed = 0;
          const refuse = () => { stubbed++; return Promise.reject(Object.assign(new Error('refused'), {code: 'EACCES'})); };
          try {
            if (how === 'name unlooked') {
              checked.identStat = (q, ...a) => (String(q) === d.decl && inWalk() ? refuse() : identStat(q, ...a));
              fsp.realpath = (q, ...a) => (String(q) === d.decl && inWalk() ? refuse() : realpath(q, ...a));
            } else fsp.stat = (q, ...a) => (String(q) === root ? refuse() : stat(q, ...a));
            await namespace.prepare();
          } finally {
            Object.assign(fsp, {stat, realpath});
            checked.identStat = identStat;
          }
          const r = namespace.roots.find((x) => x.vroot === root);
          got[how] = {stubbed: stubbed > 0, closed: r.closed === true, real: r.real === root};
        }
        assert.deepStrictEqual(got, Object.fromEntries(hows.map((h) => [h, {stubbed: true, closed: false, real: true}])));
      });

      // (a writable root not there at start, with no link and no ".." on its
      // way: not kept -- made after the start, it is written as any root)
      it('a writable root not there at start, with no link on its way, is made and written after the start', async function() {
        const d = lay('absent');
        if (!sameDrive(d.base)) return this.skip();
        const host = path.join(d.base, 'plain', 'cache');
        // (as the module declares and reaches it)
        const plain = declaredAs(host);
        fs.mkdirSync(path.dirname(host));
        const declared = [{path: declaredAs(d.W), access: 'rw'}, {path: plain, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        await namespace.prepare();
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const root = namespace.roots.find((r) => r.vroot === plain);
          const got = {found: root != null, closed: root != null && root.closed === true, before: await answer(c.handle('stat', [plain]))};
          fs.mkdirSync(host);
          got.writeIn = await answer(c.handle('writeFile', [`${plain}/w`, 'module', 'w', 0o666]));
          got.read = await c.handle('readFile', [`${plain}/w`, 'r']).then((x) => String(x), (e) => e.code);
          got.onDisk = fs.readFileSync(path.join(host, 'w'), 'utf8');
          assert.deepStrictEqual(got, {found: true, closed: false, before: 'ENOENT', writeIn: 'ok', read: 'module', onDisk: 'module'});
        } finally {
          await c.closeAll();
        }
      });

      // (a writable root not there at start, declared through an operator's
      // link to a writable root (<base>/Wl -> W, the root Wl/sub): the walk
      // stops at its first missing name, W/sub, in a folder the module can
      // write, the very place the system chose: not kept -- made after the
      // start, it is written as any root)
      it('a writable root not there at start, declared through an operator\'s link to a writable root, its missing name where the system places it: made and written after the start', async function() {
        const d = lay('absent');
        if (!sameDrive(d.base)) return this.skip();
        const Wl = path.join(d.base, 'Wl');
        fs.symlinkSync(d.W, Wl, 'dir');
        // (as the module declares and reaches it)
        const root = declaredAs(path.join(Wl, 'sub'));
        const declared = [{path: declaredAs(d.W), access: 'rw'}, {path: root, access: 'rw'}];
        const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
        await namespace.prepare();
        const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
        try {
          const r = namespace.roots.find((x) => x.vroot === root);
          const got = {found: r != null, closed: r != null && r.closed === true, placed: r != null && r.real === path.join(d.W, 'sub'), before: await answer(c.handle('stat', [root]))};
          got.mkdir = await answer(c.handle('mkdir', [root]));
          got.writeIn = await answer(c.handle('writeFile', [`${root}/w`, 'module', 'w', 0o666]));
          got.onDisk = fs.readFileSync(path.join(d.W, 'sub', 'w'), 'utf8');
          assert.deepStrictEqual(got, {found: true, closed: false, placed: true, before: 'ENOENT', mkdir: 'ok', writeIn: 'ok', onDisk: 'module'});
        } finally {
          await c.closeAll();
        }
      });

      // (a way past a link in a writable root that can't be read to its end
      // in other ways than a name missing: a link that can't be read -- its
      // readlink refused, emulated --, a loop of links, a file on the way;
      // and a ".." in a later link's text, or in an absolute target. Each
      // kept as written, one answer)
      it('a writable root whose way past a link in a writable root can\'t be read to its end, or has a ".." in a later or absolute target: kept as written at start', async function() {
        if (WIN) return this.skip();
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        const got = {};
        const want = {};
        for (const shape of ['unreadable link', 'loop', 'file', 'later link', 'absolute']) {
          const d = lay('absent');
          const R2 = path.join(d.base, 'R2');
          fs.mkdirSync(path.join(R2, 'side', 'cache'), {recursive: true});
          fs.writeFileSync(path.join(R2, 'f'), 'a file');
          fs.mkdirSync(path.join(d.decl, 'cache'));
          fs.mkdirSync(path.join(d.base, 'X'));
          fs.symlinkSync('../decl', path.join(d.base, 'X', 'm'));
          fs.unlinkSync(path.join(d.W, 'l'));
          const target = {'unreadable link': path.join(R2, 'side'), loop: 'l2', file: path.join(R2, 'f'),
            'later link': path.join(d.base, 'X', 'm'), absolute: `${d.base}/X/../decl`}[shape];
          fs.symlinkSync(target, path.join(d.W, 'l'));
          if (shape === 'loop') fs.symlinkSync('l', path.join(d.W, 'l2'));
          const declared = [{path: d.W, access: 'rw'}, {path: R2, access: 'r'}, {path: d.decl, access: 'rw'}, {path: d.cache, access: 'rw'}];
          const namespace = createNamespace({moduleRoot: d.app, dataDir: d.data, tmpDir: d.tmp, mode, declared, protectedPaths: []});
          const readlink = fsp.readlink;
          let refusedRead = 0;
          try {
            if (shape === 'unreadable link') {
              fsp.readlink = (q, ...a) => (String(q) === path.join(d.W, 'l') ? (refusedRead++, Promise.reject(Object.assign(new Error('refused'), {code: 'EACCES'}))) : readlink(q, ...a));
            }
            await namespace.prepare();
          } finally {
            fsp.readlink = readlink;
          }
          const c = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}});
          try {
            const root = namespace.roots.find((r) => r.vroot === d.cache);
            got[shape] = {kept: root.real === d.cache, closed: root.closed === true,
              stat: await answer(c.handle('stat', [d.cache])),
              statIn: await answer(c.handle('stat', [path.join(d.cache, 'f')])),
              writeIn: await answer(c.handle('writeFile', [path.join(d.cache, 'w'), 'module', 'w', 0o666])),
              written: fs.readdirSync(path.join(R2, 'side', 'cache')).concat(fs.readdirSync(path.join(d.decl, 'cache'))),
              readlinkRefused: shape === 'unreadable link' ? refusedRead > 0 : null};
            want[shape] = {kept: true, closed: true, stat: 'ENOENT', statIn: 'ENOENT', writeIn: refused, written: [], readlinkRefused: shape === 'unreadable link' ? true : null};
          } finally {
            await c.closeAll();
          }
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

      // (the walk asks the broker's own volumeOf for each folder a ".."
      // climbs through: one on another volume, and the link is outside)
      it('on Windows, a link whose parent steps climb through a folder on another volume is outside for a recursive mkdir', async function() {
        if (!WIN) return this.skip();
        const t = await setup(this, mode, (dirs) => fs.symlinkSync('..\\decl', path.join(dirs.data, 'win'), 'dir'));
        if (t == null) return this.skip();
        const asked = [];
        t.broker.volumeOf = async(p) => { asked.push(p); return p.toLowerCase() === t.dirs.base.toLowerCase() ? 2n : 1n; };
        try {
          const got = await answer(t.broker.handle('mkdir', ['/data/win/n/m', {recursive: true}]));
          assert.strictEqual(got, mode === 'enforce' ? 'ENOENT' : 'EACCES');
          assert.ok(asked.some((p) => p.toLowerCase() === t.dirs.base.toLowerCase()), `the climbed folder asked: ${JSON.stringify(asked)}`);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.decl), ['x'], 'nothing made in decl');
        } finally { await t.done(); }
      });

      // (the names below the root as the text spells them, a dotted capital
      // I in the root's path and below it -- one whose lower case is longer)
      it('on Windows, a link into the declared folder with a dotted capital I in its path is followed, a recursive mkdir past it included', async function() {
        if (!WIN) return this.skip();
        const I = '\u0130';
        const t = await setup(this, mode, (dirs) => {
          fs.mkdirSync(path.join(dirs.base, `d${I}cl`, `${I}sub`), {recursive: true});
          fs.symlinkSync(`..\\d${I}cl\\${I}sub`, path.join(dirs.data, 'win'), 'dir');
        }, (dirs) => path.join(dirs.base, `d${I}cl`));
        if (t == null) return this.skip();
        try {
          const got = await answer(t.broker.handle('mkdir', ['/data/win/n/m', {recursive: true}]));
          assert.strictEqual(got, 'ok');
          assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.base, `d${I}cl`, `${I}sub`, 'n')), ['m']);
        } finally { await t.done(); }
      });

      // (the forms Node writes: a drive-letter target as \\?\C:\..., a
      // relative one with "\"; and a junction, which needs no privilege)
      for (const [form, target, type] of [
        ['a drive-letter', (dirs) => dirs.decl, 'dir'],
        ['a relative "\\"', () => '..\\decl', 'dir'],
        ['a junction', (dirs) => dirs.decl, 'junction']
      ]) {
        it(`on Windows, ${form} link to the declared folder is followed, a recursive mkdir past it included`, async function() {
          if (!WIN) return this.skip();
          const t = await setup(this, mode, (dirs) => fs.symlinkSync(target(dirs), path.join(dirs.data, 'win'), type));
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

  tmp.hooks();
  outTmp.hooks();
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

// (on Windows, a link reached by a mapped drive: the drive mapped to this
// machine's own share of the test's drive (\\localhost\C$) for this test
// alone, and unmapped after it on every path. A runner that can't map
// fails the row: the refusal stands on the system's answer for such a
// folder, which only a mapped drive shows)
describe('fs-broker 50: on Windows, a link on a mapped drive is outside (winLinkTarget)', function() {
  this.timeout(60000);
  let letter = null;
  // (net is bounded: a sync call the row's own timeout can't stop)
  const net = (args) => require('child_process').execFileSync('net', args, {stdio: 'pipe', timeout: 30000, windowsHide: true});
  after(() => {
    if (letter != null) {
      try { net(['use', `${letter}:`, '/delete', '/y']); } catch (e) { /* reported by the row */ }
      letter = null;
    }
  });
  it('the same link and target answer the text\'s place by the drive\'s own letter, and none by the mapped one', async function() {
    if (!WIN) return this.skip();
    const base = fs.realpathSync(tmp.mkdtemp('via-outside-'));
    fs.mkdirSync(path.join(base, 'data'));
    fs.mkdirSync(path.join(base, 'decl'));
    const share = `\\\\localhost\\${base[0].toUpperCase()}$`;
    // (the first letter that maps: one that looks free can be held by a
    // remembered connection; never remembered itself; unmapped in after()
    // whatever the call did)
    const failed = [];
    for (const l of 'ZYXWVUTSRQPONMLKJIHG'.split('').filter((x) => !fs.existsSync(`${x}:\\`)).slice(0, 4)) {
      letter = l;
      try { net(['use', `${l}:`, share, '/persistent:no']); break; } catch (e) {
        failed.push(`${l}: ${String(e.stderr || e.message).trim()}`);
        try { net(['use', `${l}:`, '/delete', '/y']); } catch (x) { /* not mapped */ }
        letter = null;
      }
    }
    if (letter == null) assert.fail(`net use ${share} failed: ${failed.join('; ') || 'no free drive letter'}`);
    const free = letter;
    const mapped = `${free}:${base.slice(2)}`;
    assert.ok(fs.existsSync(path.join(mapped, 'decl')), 'the mapped drive shows the folders');
    const native = await new Promise((resolve) => fs.realpath.native(path.join(mapped, 'data'), (e, r) => resolve(e ? `error ${e.code}` : r)));
    assert.ok(native.startsWith('\\\\'), `the system's real path for the mapped folder: ${native}`);
    assert.strictEqual(await winLinkTarget(path.join(base, 'data', 'l'), '..\\decl', undefined, () => true), path.join(base, 'decl'), 'by the drive\'s own letter');
    for (const link of ['..\\decl', path.join(base, 'decl')]) {
      assert.strictEqual(await winLinkTarget(path.join(mapped, 'data', 'l'), link, undefined, () => true), null, `by the mapped letter: ${link}`);
    }
  });
  tmp.hooks();
});

// (a Windows link's target as Windows takes it, for the forms it takes as
// text alone; null for any other -- pure, so every platform runs it)
describe('fs-broker 50: a Windows link target as Windows takes it (winLinkTarget)', () => {
  const at = 'C:\\srv\\m\\data\\l';
  // (every folder on one volume, unless a row says otherwise)
  const one = async() => 1n;
  // (the link's folder on this machine -- its real path the folder's own --
  // unless a row says otherwise)
  const wlt = (from, link, devOf, inRoot = () => true, nativeOf = async(p) => p) => winLinkTarget(from, link, devOf, inRoot, nativeOf);
  it('a drive-letter and a relative target: the absolute path the text gives', async() => {
    for (const [link, want] of [
      ['C:\\srv\\m\\decl', 'C:\\srv\\m\\decl'],
      ['\\\\?\\C:\\srv\\m\\decl', 'C:\\srv\\m\\decl'],
      ['D:\\x', 'D:\\x'],
      ['..\\decl', 'C:\\srv\\m\\decl'],
      ['.\\x', 'C:\\srv\\m\\data\\x'],
      ['..\\..\\decl', 'C:\\srv\\decl'],
      ['..\\..\\m\\decl', 'C:\\srv\\m\\decl'],
      ['..\\side\\..\\decl', 'C:\\srv\\m\\decl'],
      ['..\\..\\..\\x', 'C:\\x']
    ]) assert.strictEqual(await wlt(at, link, one), want, link);
  });
  it('a form the system takes by more than its text, or not at all: none', async() => {
    for (const link of [
      // ("\"-rooted: on the link's volume, which the text doesn't name)
      '\\srv\\m\\decl', '\\..\\x', '\\Device\\HarddiskVolume1\\x', '\\SystemRoot\\x',
      // (UNC and device paths)
      '\\\\server.invalid\\share\\decl', '\\\\.\\C:\\decl', '\\\\.\\pipe\\x', '\\\\?\\UNC\\server.invalid\\share', '//server.invalid/share',
      // (a drive with no "\" after it; a stream; names Windows trims or
      // reads as a device, at the end or in the middle)
      'C:decl', '..\\decl:s', 'C:\\srv\\m\\decl:s', '..\\decl.', '..\\decl ', '..\\con', '..\\NUL.txt', '..\\con\\x', '..\\a.\\x',
      // (a name that may be a short one: Windows matches it to a long name)
      '..\\DECL~1', '..\\..\\m\\DATA~1\\x', 'C:\\srv\\m\\RO~12\\x', '..\\a~1.txt',
      // ("/" anywhere; an empty name)
      '../decl', 'c:/srv/m/decl', '..\\side/../decl', '..\\\\decl', '..\\decl\\',
      // (".", ".." or an empty name in an absolute path, either form)
      'C:\\..\\..\\x', 'C:\\srv\\.\\m\\decl', 'C:\\srv\\\\m\\decl',
      '\\\\?\\C:\\srv\\m\\data\\..\\decl', '\\\\?\\C:\\srv\\.\\m\\decl', '\\\\?\\C:\\srv\\\\m\\decl',
      // (a ".." past the drive's root)
      '..\\..\\..\\..\\x', '..\\..\\..\\..\\..\\x'
    ]) assert.strictEqual(await wlt(at, link, one), null, link);
    // (a link on a share: its folder has no drive letter)
    assert.strictEqual(await wlt('\\\\srvA.invalid\\share\\m\\data\\l', '..\\decl', one), null, 'a link on a share');
  });
  it('a link in a folder on a network share, by a mapped drive letter too: none', async() => {
    // (the system gives the folder's real path as \\server.invalid\share\...)
    const share = async(p) => `\\\\server.invalid\\share${p.slice(2)}`;
    for (const link of ['..\\decl', 'x\\y', 'C:\\srv\\m\\decl', 'D:\\x']) {
      assert.strictEqual(await wlt('Z:\\srv\\m\\data\\l', link, one, () => true, share), null, link);
    }
    // (a folder whose real path can't be had: none)
    assert.strictEqual(await wlt(at, '..\\decl', one, () => true, async() => null), null, 'no real path');
    // (on this machine: the text's place)
    assert.strictEqual(await wlt(at, '..\\decl', one, () => true, async(p) => p), 'C:\\srv\\m\\decl');
    // (with no inRoot given: no place is in a root)
    assert.strictEqual(await winLinkTarget(at, '..\\decl', one, undefined, async(p) => p), null, 'no inRoot');
  });
  it('on Windows, a target whose climbed folder can\'t be asked for its volume counts as outside', async() => {
    // (the broker's own look at a volume, refused at the folder a ".."
    // climbs to, as the permission model refuses one it isn't granted)
    const checked = require('../../lib/fs-broker/checked-fs');
    const stat = checked.stat;
    const asked = [];
    let refuse = true;
    checked.stat = async(p) => {
      asked.push(p);
      if (refuse && p === 'C:\\srv\\m') throw Object.assign(new Error('refused'), {code: 'ERR_ACCESS_DENIED'});
      return {dev: 1n};
    };
    try {
      assert.strictEqual(await winLinkTarget(at, '..\\decl', undefined, () => true, async(p) => p), null);
      assert.ok(asked.includes('C:\\srv\\m'), `the climbed folder asked: ${JSON.stringify(asked)}`);
      assert.strictEqual(await winLinkTarget(at, '.\\x', undefined, () => true, async(p) => p), 'C:\\srv\\m\\data\\x', 'no folder climbed');
      // (the same look answering: the target)
      refuse = false;
      assert.strictEqual(await winLinkTarget(at, '..\\decl', undefined, () => true, async(p) => p), 'C:\\srv\\m\\decl', 'the look answering');
    } finally {
      checked.stat = stat;
    }
  });
  it('a ".." that climbs out of the link\'s volume: none', async() => {
    // (the link's folder on a volume mounted at C:\srv\m, every folder above
    // it on another)
    const mounted = async(p) => (p.toLowerCase().startsWith('c:\\srv\\m') ? 2n : 1n);
    const asked = [];
    const noting = async(p) => { asked.push(p); return mounted(p); };
    assert.strictEqual(await wlt(at, '..\\decl', noting), 'C:\\srv\\m\\decl', 'climbs to C:\\srv\\m, on the link\'s volume');
    assert.deepStrictEqual(asked.sort(), ['C:\\srv\\m', 'C:\\srv\\m\\data']);
    assert.strictEqual(await wlt(at, '..\\..\\m\\decl', mounted), null, 'climbs to C:\\srv, another volume');
    assert.strictEqual(await wlt(at, '..\\..\\..\\x', mounted), null, 'climbs to C:\\, another volume');
    // (every folder climbed through: C:\srv on the link's volume again, as
    // a volume mounted at two folders gives, but C:\srv\m between on another)
    const between = async(p) => (p === 'C:\\srv\\m' ? 3n : 1n);
    assert.strictEqual(await wlt(at, '..\\..\\m\\decl', between), null, 'a folder climbed through on another volume');
    asked.length = 0;
    assert.strictEqual(await wlt(at, '..\\..\\m\\decl', async(p) => { asked.push(p); return 1n; }), 'C:\\srv\\m\\decl');
    assert.deepStrictEqual(asked.sort(), ['C:\\srv', 'C:\\srv\\m', 'C:\\srv\\m\\data'], 'each folder climbed through asked');
    // (a stat that fails: none)
    assert.strictEqual(await wlt(at, '..\\decl', async(p) => (p === 'C:\\srv\\m' ? null : 1n)), null, 'a volume that can\'t be read');
    // (no climb, or an absolute target: no volume asked)
    asked.length = 0;
    assert.strictEqual(await wlt(at, 'x\\y', noting), 'C:\\srv\\m\\data\\x\\y');
    assert.strictEqual(await wlt(at, 'D:\\decl', noting), 'D:\\decl');
    assert.deepStrictEqual(asked, []);
    // (a short name in the root's own real path, as the path it was given
    // by keeps it: followed; one below it: none)
    const inRunner = (p) => (p.startsWith('C:\\Users\\RUNNER~1\\m') ? 'C:\\Users\\RUNNER~1\\m' : null);
    assert.strictEqual(await wlt('C:\\Users\\RUNNER~1\\m\\data\\l', 'C:\\Users\\RUNNER~1\\m\\decl', one, inRunner), 'C:\\Users\\RUNNER~1\\m\\decl');
    assert.strictEqual(await wlt('C:\\Users\\RUNNER~1\\m\\data\\l', '..\\decl', one, inRunner), 'C:\\Users\\RUNNER~1\\m\\decl');
    assert.strictEqual(await wlt('C:\\Users\\RUNNER~1\\m\\data\\l', 'C:\\Users\\RUNNER~1\\m\\DECL~1', one, inRunner), null);
    assert.strictEqual(await wlt('C:\\Users\\RUNNER~1\\m\\data\\l', '..\\DECL~1\\x', one, inRunner), null);
    // (a climb whose text lands in no root: none, and no volume asked)
    assert.strictEqual(await wlt(at, '..\\..\\..\\x', noting, (p) => p.startsWith('C:\\srv\\m\\')), null, 'lands in no root');
    assert.deepStrictEqual(asked, []);
    assert.strictEqual(await wlt(at, '..\\decl', noting, (p) => p.startsWith('C:\\srv\\m\\')), 'C:\\srv\\m\\decl', 'lands in a root');
    assert.deepStrictEqual(asked.sort(), ['C:\\srv\\m', 'C:\\srv\\m\\data']);
  });
});
