// A resolution that fails tells a module nothing of what is outside its
// roots. When a path through a link fails to resolve with anything but
// ENOENT -- ENOTDIR through a file, EACCES on a folder it can't search,
// ELOOP -- the errno is the module's only where the failing component is
// provably inside a root: a walk from the root's real path finds it there,
// and answers with its own errno. Out of every root the walk looks only at
// a root's own real path and that path's parent (rootPlace: is the root
// where the operator put it); it never looks at any other path whose
// parent is in no root. Any other failure answers as a path leading outside does
// (place's escape: ENOENT under enforce; under audit a read gets the
// errno the system gives it, never looked for past the name the check took
// -- lib/fs-broker/broker.js lookErrno -- and is reported escape, a write is
// EACCES, denied).
// - Through a link out: to a file, a folder it can't search, a loop, or
//   nothing: one answer under enforce, alike in shape.
// - Inside: an own file on the way, an own folder it can't search, a loop
//   of its own links (40 hops resolve, 41 are ELOOP), an absolute link to
//   its own real path: the errno stands.
// - A relative link whose ".." climbs out of a root is walked as text: a
//   name it reaches that is a root's own real path is entered as the walk
//   enters the root it starts from; any other name out there is outside,
//   never looked at.
// - Known limit: an absolute link that reaches a root through a link above
//   it, a relative one whose ".." leaves the root and goes on through a
//   name outside, and on Windows a target with "\" or ":" answer as
//   outside (ENOENT under enforce), the cautious answer.
// - The walk never lstats a path whose parent is in no root.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {madeHere, virtualUnder} = require('../../lib/fs-broker/errors');
const tmp = require('../helpers/test-tmp').forFile(['broker-resolve-']);

const WIN = process.platform === 'win32';
// (the system's own bound on links in one path: Linux's MAXSYMLINKS 40,
// macOS's and the BSDs' 32)
const HOPS = process.platform === 'linux' ? 40 : 32;
const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0;

async function setup(mode, withDenied, withQuota) {
  const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), out: path.join(base, 'outside')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  // (withDenied: a denied set, as a server's broker always has one)
  const denied = withDenied ? new (require('../../lib/fs-broker/denied').DeniedSet)([path.join(base, 'elsewhere', 'secret')]) : undefined;
  // (withQuota: the module's folders counted, as a server's are)
  const quota = withQuota ? new (require('../../lib/fs-broker/quota').Quota)({maxBytes: 1e6, maxEntries: 1000, enforce: mode === 'enforce', report: () => {}}) : undefined;
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`), denied, quota});
  return {base, dirs, broker, reports, done: () => broker.closeAll()};
}

describe('fs-broker 39: a failed resolution tells nothing of what is outside', function() {
  this.timeout(60000);
  // (a symbolic link, or a skip: Windows without the symlink privilege)
  const linkOrSkip = (ctx, target, at, type) => {
    try {
      fs.symlinkSync(target, at, type);
      return true;
    } catch (e) {
      if (e.code === 'EPERM') { ctx.skip(); return false; }
      throw e;
    }
  };
  const answer = (p) => p.then(() => 'ok', (e) => e.code);
  const native = (p) => fsp.stat(p).then(() => 'ok', (e) => e.code);
  // Each leaf's answer code, the answers asserted alike in shape: code,
  // syscall, path, dest and message, each leaf's own name read as <leaf>
  const alike = async(leaves, call) => {
    const got = [];
    for (const leaf of leaves) {
      const named = (x) => (x == null ? x : String(x).split(leaf).join('<leaf>'));
      got.push(await call(leaf).then(() => ({code: 'ok', shape: 'ok'}), (e) => ({code: e.code,
        shape: JSON.stringify({code: e.code, syscall: e.syscall, path: named(e.path), dest: named(e.dest), message: named(e.message)})})));
    }
    for (const g of got.slice(1)) assert.strictEqual(g.shape, got[0].shape, `${leaves.join(', ')}: alike`);
    return got.map((g) => g.code);
  };
  // the calls, each through a path below the link: reads (following and
  // not), and writes
  const READS = {
    stat: (p) => ['stat', [p]],
    lstat: (p) => ['lstat', [p]],
    readlink: (p) => ['readlink', [p]],
    readFile: (p) => ['readFile', [p]],
    open: (p) => ['open', [p, 'r']],
    readdir: (p) => ['readdir', [p]]
  };
  const WRITES = {
    writeFile: (p) => ['writeFile', [p, 'x']],
    unlink: (p) => ['unlink', [p]],
    rename: (p) => ['rename', [p, '/data/renamed']]
  };

  // The links out: each /data/<name> leads outside, and <name>/x fails there
  // in its own way. (outside: a file; a folder no one can search; a link
  // to itself; nothing.)
  const outLinks = (t) => {
    fs.writeFileSync(path.join(t.dirs.out, 'file'), 'outside the roots');
    const rows = [['via-file', path.join(t.dirs.out, 'file')], ['via-loop', path.join(t.dirs.out, 'loop')], ['via-nothing', path.join(t.dirs.out, 'nothing')]];
    fs.symlinkSync(path.join(t.dirs.out, 'loop'), path.join(t.dirs.out, 'loop'));
    if (!WIN && !ROOT_USER) {
      fs.mkdirSync(path.join(t.dirs.out, 'locked'));
      fs.mkdirSync(path.join(t.dirs.out, 'locked', 'sub'));
      fs.chmodSync(path.join(t.dirs.out, 'locked'), 0o000);
      rows.push(['via-locked', path.join(t.dirs.out, 'locked', 'sub')]);
    }
    return rows;
  };
  const unlock = (t) => { try { fs.chmodSync(path.join(t.dirs.out, 'locked'), 0o755); } catch (e) { /* (none made) */ } };

  for (const mode of ['enforce', 'audit']) {
    it(`through a link out (${mode}): a file, a folder it can't search, a loop or nothing on the way answer alike; reported`, async function() {
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'file'), path.join(t.dirs.data, 'probe'))) return;
        fs.unlinkSync(path.join(t.dirs.data, 'probe'));
        const rows = outLinks(t);
        for (const [name, target] of rows) fs.symlinkSync(target, path.join(t.dirs.data, name), WIN ? 'dir' : undefined);
        const leaves = rows.map(([name]) => `/data/${name}/x`);
        const hosts = rows.map(([name]) => path.join(t.dirs.data, name, 'x'));
        // (the kernel's answer to a read: its own kind of look at the name,
        // a stat for the reads that follow it, an lstat for those that act
        // on a link itself. An audit read that fails to resolve, the call
        // never run, answers that errno: lookErrno, and the place's own
        // case below)
        const kernelFor = async(op) => {
          const look = (op === 'lstat' || op === 'readlink') ? fsp.lstat : fsp.stat;
          const kernel = [];
          for (const h of hosts) kernel.push(await look(h).then(() => 'ok', (e) => e.code));
          return kernel;
        };
        for (const [op, args] of Object.entries(READS)) {
          if (mode === 'enforce') {
            const got = await alike(leaves, (leaf) => t.broker.handle(...args(leaf)));
            assert.deepStrictEqual(got, Array(leaves.length).fill('ENOENT'), op);
          } else {
            // (audit reads outside: the kernel's own answer, reported)
            const got = [];
            for (const leaf of leaves) got.push(await answer(t.broker.handle(...args(leaf))));
            assert.deepStrictEqual(got, await kernelFor(op), op);
          }
        }
        for (const [op, args] of Object.entries(WRITES)) {
          const got = await alike(leaves, (leaf) => t.broker.handle(...args(leaf)));
          assert.deepStrictEqual(got, Array(leaves.length).fill(mode === 'enforce' ? 'ENOENT' : 'EACCES'), op);
        }
        // (reported: each past the roots as escape, nothing on the way
        // included; under audit a write is denied too)
        for (const leaf of leaves) {
          assert.ok(t.reports.includes(`escape ${leaf}`), `escape ${leaf}: ${t.reports.join(', ')}`);
          if (mode === 'audit') assert.ok(t.reports.includes(`denied ${leaf}`), `denied ${leaf}: ${t.reports.join(', ')}`);
        }
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'file'), 'utf8'), 'outside the roots');
      } finally {
        unlock(t);
        await t.done();
      }
    });

    // (with a denied set, as on a server: under audit a path out whose walk
    // can't tell where it leads -- a loop, a folder it can't search, a link
    // to nothing -- is refused, reported denied; one through a file is
    // placed, and answers as the kernel does. Enforce: outside, alike)
    it(`through a link out with a denied set (${mode}): a loop, a folder it can't search or nothing on the way are refused alike`, async function() {
      const t = await setup(mode, true);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'file'), path.join(t.dirs.data, 'probe'))) return;
        fs.unlinkSync(path.join(t.dirs.data, 'probe'));
        const rows = outLinks(t);
        for (const [name, target] of rows) fs.symlinkSync(target, path.join(t.dirs.data, name), WIN ? 'dir' : undefined);
        const closed = rows.filter(([name]) => name !== 'via-file').map(([name]) => `/data/${name}/x`);
        for (const op of ['stat', 'lstat', 'readFile']) {
          const got = await alike(closed, (leaf) => t.broker.handle(...READS[op](leaf)));
          assert.deepStrictEqual(got, Array(closed.length).fill(mode === 'enforce' ? 'ENOENT' : 'EACCES'), op);
          const viaFile = mode === 'enforce' ? 'ENOENT' : await native(path.join(t.dirs.data, 'via-file', 'x'));
          assert.strictEqual(await answer(t.broker.handle(...READS[op]('/data/via-file/x'))), viaFile, `${op} via-file`);
        }
        for (const leaf of closed) {
          const rule = mode === 'enforce' ? 'escape' : 'denied';
          assert.ok(t.reports.includes(`${rule} ${leaf}`), `${rule} ${leaf}: ${t.reports.join(', ')}`);
        }
      } finally {
        unlock(t);
        await t.done();
      }
    });

    it(`inside (${mode}): an own file, an own folder it can't search, an own loop, an absolute link to its own real path: the errno stands`, async function() {
      if (WIN) return this.skip(); // (Windows' links with "\\" or ":" are taken as outside: the cross-OS case)
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
        if (!linkOrSkip(this, path.join(t.dirs.data, 'own-file'), path.join(t.dirs.data, 'abs-file'))) return;
        fs.symlinkSync('iloop', path.join(t.dirs.data, 'iloop'));
        fs.symlinkSync('own-file', path.join(t.dirs.data, 'rel-file'));
        const leaves = ['/data/own-file/x', '/data/abs-file/x', '/data/rel-file/x', '/data/iloop/x'];
        if (!WIN && !ROOT_USER) {
          fs.mkdirSync(path.join(t.dirs.data, 'own-locked'));
          fs.mkdirSync(path.join(t.dirs.data, 'own-locked', 'sub'));
          fs.symlinkSync('own-locked/sub', path.join(t.dirs.data, 'via-own-locked'));
          fs.chmodSync(path.join(t.dirs.data, 'own-locked'), 0o000);
          leaves.push('/data/via-own-locked/x');
        }
        try {
          for (const leaf of leaves) {
            const kernel = await native(path.join(t.dirs.data, leaf.slice('/data/'.length)));
            assert.notStrictEqual(kernel, 'ENOENT', leaf);
            for (const [op, args] of Object.entries(READS)) {
              assert.strictEqual(await answer(t.broker.handle(...args(leaf))), kernel, `${op} ${leaf}`);
            }
          }
          assert.strictEqual(await answer(t.broker.handle('stat', ['/data/own-file/x'])), 'ENOTDIR');
          assert.strictEqual(await answer(t.broker.handle('stat', ['/data/iloop/x'])), 'ELOOP');
          // (a copy's destination: in a copy's shape, the source as its path)
          fs.writeFileSync(path.join(t.dirs.data, 'src'), 'own');
          await assert.rejects(t.broker.handle('copyFile', ['/data/src', '/data/rel-file/x']),
            (e) => e.code === 'ENOTDIR' && e.path === '/data/src' && e.dest === '/data/rel-file/x');
          assert.ok(!t.reports.some((r) => r.startsWith('escape ')), t.reports.join(', '));
        } finally {
          try { fs.chmodSync(path.join(t.dirs.data, 'own-locked'), 0o755); } catch (e) { /* (none made) */ }
        }
      } finally { await t.done(); }
    });

    it(`the hop bound (${mode}): a chain of the system's bound of its own links resolves as the kernel's; one more is ELOOP`, async function() {
      if (WIN) return this.skip(); // (Windows' links are taken as outside: the cross-OS case)
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
        const chain = (prefix, n) => {
          for (let i = 0; i < n; i++) fs.symlinkSync(i === n - 1 ? 'own-file' : `${prefix}${i + 1}`, path.join(t.dirs.data, `${prefix}${i}`));
          return `/data/${prefix}0/x`;
        };
        const got = [];
        const kernel = [];
        for (const [prefix, n] of [['a', HOPS], ['b', HOPS + 1]]) {
          const leaf = chain(prefix, n);
          got.push(await answer(t.broker.handle('stat', [leaf])));
          kernel.push(await native(path.join(t.dirs.data, `${prefix}0`, 'x')));
        }
        assert.deepStrictEqual(got, kernel);
        if (process.platform === 'linux') assert.deepStrictEqual(got, ['ENOTDIR', 'ELOOP']);
      } finally { await t.done(); }
    });

    it(`known limit (${mode}): a link that reaches a root only through a link above it, or whose ".." leaves the root and goes on through a name outside, answers as outside`, async function() {
      if (WIN) return this.skip(); // (Windows' own rows: the cross-OS case below)
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
        fs.symlinkSync(t.dirs.data, path.join(t.dirs.out, 'to-data'));
        fs.symlinkSync(path.join(t.dirs.out, 'to-data', 'own-file'), path.join(t.dirs.data, 'via-up'));
        // (literal: path.join would fold the "outside/.." away)
        fs.symlinkSync('../outside/../data/own-file', path.join(t.dirs.data, 'round-out'));
        fs.writeFileSync(path.join(t.dirs.out, 'file'), 'outside the roots');
        fs.symlinkSync(path.join('..', 'outside', 'file'), path.join(t.dirs.data, 'rel-out'));
        const leaves = ['/data/via-up/x', '/data/round-out/x', '/data/rel-out/x'];
        for (const leaf of leaves) {
          const want = mode === 'enforce' ? 'ENOENT' : await native(path.join(t.dirs.data, leaf.slice('/data/'.length)));
          assert.strictEqual(await answer(t.broker.handle('stat', [leaf])), want, leaf);
          assert.ok(t.reports.includes(`escape ${leaf}`), `escape ${leaf}: ${t.reports.join(', ')}`);
        }
        if (mode === 'enforce') await alike(leaves, (leaf) => t.broker.handle('stat', [leaf]));
      } finally { await t.done(); }
    });
  }

  it('cross-OS (enforce): an absolute link to its own real path and the link forms Windows resolves itself', async function() {
    const t = await setup('enforce');
    try {
      fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
      fs.writeFileSync(path.join(t.dirs.out, 'file'), 'outside the roots');
      if (!linkOrSkip(this, path.join(t.dirs.data, 'own-file'), path.join(t.dirs.data, 'abs-own'))) return;
      // [name, target, the answer under enforce: on POSIX, on Windows]
      // (Windows: a target with "\" or ":" -- every absolute one -- is the
      // OS's to resolve: taken as outside, ENOENT; on POSIX the absolute
      // link to its own real path is inside, the kernel's errno)
      const rows = [
        ['abs-own', null, 'kernel', 'ENOENT'],
        ['abs-out', path.join(t.dirs.out, 'file'), 'ENOENT', 'ENOENT'],
        ['bs-out', '..\\outside\\file', 'ENOENT', 'ENOENT'],
        ['bs-own', 'own-file', 'kernel', 'ENOENT']
      ];
      if (WIN) rows[3][1] = '.\\own-file';
      for (const [name, target] of rows) if (target != null) fs.symlinkSync(target, path.join(t.dirs.data, name), WIN ? 'file' : undefined);
      for (const [name, , posixWant, winWant] of rows) {
        const leaf = `/data/${name}/x`;
        let want = WIN ? winWant : posixWant;
        if (want === 'kernel') want = await native(path.join(t.dirs.data, name, 'x'));
        assert.strictEqual(await answer(t.broker.handle('stat', [leaf])), want, leaf);
      }
    } finally { await t.done(); }
  });

  // An operator's link from /data into the read-only /app, absolute or
  // relative: a write through a folder missing past it is a write in /app
  // (a recursive mkdir made its folders there, in both modes: placed in the
  // root its virtual path names, /data, and no descriptor for the check
  // after an open to see). Placed where the walk failed: /app, read-only
  // (EROFS under enforce, EACCES and denied under audit), through the
  // relative link as through the absolute one: its ".." climbs out of /data
  // and straight back into /app by /app's own real path.
  for (const mode of ['enforce', 'audit']) {
    it(`a write through a folder missing past an operator's link into /app is a write in /app (${mode}): nothing made there`, async function() {
      if (WIN) return this.skip(); // (a relative "../app" and the absolute real path: POSIX link forms)
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, t.dirs.app, path.join(t.dirs.data, 'abs-app'))) return;
        fs.symlinkSync(path.join('..', 'app'), path.join(t.dirs.data, 'rel-app'));
        fs.writeFileSync(path.join(t.dirs.data, 'src'), 'own');
        const WRITES_PAST = {
          'mkdir -p': (p) => ['mkdir', [p, {recursive: true}]],
          mkdir: (p) => ['mkdir', [p]],
          writeFile: (p) => ['writeFile', [p, 'x']],
          open: (p) => ['open', [p, 'w']],
          'rename to': (p) => ['rename', ['/data/src', p]],
          symlink: (p) => ['symlink', ['src', p]],
          'link to': (p) => ['link', ['/data/src', p]],
          'copyFile to': (p) => ['copyFile', ['/data/src', p]],
          utimes: (p) => ['utimes', [p, 1, 1]],
          chmod: (p) => ['chmod', [p, 0o600]],
          truncate: (p) => ['truncate', [p, 0]],
          'rm -r': (p) => ['rm', [p, {recursive: true}]],
          mkdtemp: (p) => ['mkdtemp', [p]]
        };
        // (one operator link by both spellings, its absolute real path and a
        // relative "../app" whose ".." climbs out of /data: one answer --
        // the missing folder is in /app, read-only, and nothing is made)
        const said = {};
        for (const [link, want, rules] of [
          ['abs-app', mode === 'enforce' ? 'EROFS' : 'EACCES', mode === 'enforce' ? ['readonly'] : ['denied']],
          ['rel-app', mode === 'enforce' ? 'EROFS' : 'EACCES', mode === 'enforce' ? ['readonly'] : ['denied']]]) {
          said[link] = [];
          for (const [i, [op, args]] of Object.entries(WRITES_PAST).entries()) {
            // (a folder of its own per call: a report is made once per path)
            const p = `/data/${link}/missing-${i}/x`;
            t.reports.length = 0;
            const got = await answer(t.broker.handle(...args(p)));
            assert.strictEqual(got, want, `${op} ${p}`);
            assert.deepStrictEqual(fs.readdirSync(t.dirs.app), [], `${op} ${p}: nothing made in /app`);
            // (mkdtemp's folder is made in the one holding its prefix: that
            // folder is the one judged, and reported)
            const at = op === 'mkdtemp' ? path.posix.dirname(p) : p;
            for (const r of rules) assert.ok(t.reports.includes(`${r} ${at}`), `${op} ${r} ${at}: ${t.reports.join(', ')}`);
            said[link].push(`${op} ${got} ${t.reports.map((r) => r.split(' ')[0]).join('+')}`);
          }
        }
        assert.deepStrictEqual(said['rel-app'], said['abs-app'], 'both spellings of the link answer alike');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'src'), 'utf8'), 'own');
      } finally { await t.done(); }
    });
  }

  it('audit: a read through a link out re-pointed after its check answers the check\'s errno, never what a look finds there now; the call never run', async function() {
    if (WIN) return this.skip(); // (a path through a file: POSIX's ENOTDIR)
    const t = await setup('audit');
    try {
      fs.writeFileSync(path.join(t.dirs.out, 'file'), 'outside the roots');
      fs.mkdirSync(path.join(t.dirs.out, 'dir'));
      fs.writeFileSync(path.join(t.dirs.out, 'dir', 'x'), 'pointed at after the check');
      if (!linkOrSkip(this, path.join(t.dirs.out, 'file'), path.join(t.dirs.data, 'l'))) return;
      // (pointed elsewhere right after the check, before the call would run)
      const check = t.broker.checkHost;
      t.broker.checkHost = async function(...a) {
        const r = await check.apply(this, a);
        fs.unlinkSync(path.join(t.dirs.data, 'l'));
        fs.symlinkSync(path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'l'));
        return r;
      };
      assert.strictEqual(await answer(t.broker.handle('readFile', ['/data/l/x'])), 'ENOTDIR');
      assert.ok(t.reports.includes('escape /data/l/x'), t.reports.join(', '));
    } finally { await t.done(); }
  });

  for (const mode of ['enforce', 'audit']) {
    it(`a missing folder in the root is walked once for the names probed under it (${mode})`, async() => {
      const t = await setup(mode);
      try {
        let walks = 0;
        const walk = t.broker.failsWhere;
        t.broker.failsWhere = async function(...a) {
          walks++;
          return walk.apply(this, a);
        };
        // (the broker's clock held still: the cache's second, whatever the
        // runner's pace)
        let at = 1e6;
        t.broker.now = () => at;
        for (const name of ['a', 'b', 'c']) assert.strictEqual(await answer(t.broker.handle('stat', [`/data/missing/${name}`])), 'ENOENT');
        assert.strictEqual(walks, 1);
        // (a second past: walked again)
        at += 1001;
        assert.strictEqual(await answer(t.broker.handle('stat', ['/data/missing/d'])), 'ENOENT');
        assert.strictEqual(walks, 2);
        assert.ok(!t.reports.some((r) => r.startsWith('escape ')), t.reports.join(', '));
        // (only an answer that leads outside, or a missing name, is kept: a
        // file of its own on the way is walked each time)
        if (!WIN) {
          fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
          for (const name of ['a', 'b']) assert.strictEqual(await answer(t.broker.handle('stat', [`/data/f/x/${name}`])), 'ENOTDIR');
          assert.strictEqual(walks, 4);
        }
      } finally { await t.done(); }
    });
  }

  // (a link to a folder outside that exists: a name there, a name not
  // there, a folder not there on the way -- one answer under enforce; a
  // write alike under both; a mkdir -p makes nothing out there)
  for (const mode of ['enforce', 'audit']) {
    it(`a link to a folder outside that exists: present, absent and a missing folder on the way answer alike (${mode})`, async function() {
      const t = await setup(mode);
      try {
        fs.mkdirSync(path.join(t.dirs.out, 'dir'));
        fs.writeFileSync(path.join(t.dirs.out, 'dir', 'x'), 'outside the roots');
        if (!linkOrSkip(this, path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'via-dir'), 'dir')) return;
        const leaves = ['/data/via-dir/x', '/data/via-dir/absent', '/data/via-dir/absent-folder/x'];
        const MORE = {
          'rm force': (p) => ['rm', [p, {force: true}]],
          symlink: (p) => ['symlink', ['y', p]],
          'mkdir -p': (p) => ['mkdir', [p, {recursive: true}]]
        };
        const calls = Object.assign({}, mode === 'enforce' ? READS : {}, WRITES, MORE);
        for (const [op, args] of Object.entries(calls)) {
          const got = await alike(leaves, (leaf) => t.broker.handle(...args(leaf)));
          assert.strictEqual(got[0], mode === 'enforce' ? 'ENOENT' : 'EACCES', op);
        }
        await answer(t.broker.handle('mkdir', ['/data/via-dir/absent-folder/a/b', {recursive: true}]));
        assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.out, 'dir')), ['x'], 'nothing made out there');
        for (const leaf of leaves) assert.ok(t.reports.includes(`escape ${leaf}`), `${leaf}: ${t.reports.join(', ')}`);
      } finally { await t.done(); }
    });
  }

  // (a root the walk starts from, or jumps into, that is no longer at its
  // real path -- a declared root inside another, its parent moved on the
  // host, which the module can't do (test/fs-broker/48), and an operator's
  // link put in its place: the walk never looks through it)
  for (const mode of ['enforce', 'audit']) {
    it(`a declared root whose real path now leads elsewhere is outside to the walk (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), out: path.join(base, 'outside'), proj: path.join(base, 'proj')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      fs.mkdirSync(path.join(dirs.proj, 'sub', 'inner'), {recursive: true});
      const inner = path.join(dirs.proj, 'sub', 'inner');
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: dirs.proj, access: 'rw'}, {path: inner, access: 'r'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      try {
        // (outside: the inner root's name under the operator's link, a file
        // there and nothing there)
        fs.mkdirSync(path.join(dirs.out, 'dir', 'inner'), {recursive: true});
        fs.writeFileSync(path.join(dirs.out, 'dir', 'inner', 'file-there'), 'outside the roots');
        if (!linkOrSkip(this, path.join(dirs.out, 'dir'), path.join(dirs.proj, 'hl'), 'dir')) return;
        fs.renameSync(path.join(dirs.proj, 'sub'), path.join(dirs.proj, 'sub-moved'));
        fs.renameSync(path.join(dirs.proj, 'hl'), path.join(dirs.proj, 'sub'));
        const leaves = [`${inner}/file-there/x`, `${inner}/nothing-there/x`];
        // (under enforce one answer; under audit a read gets the check's own
        // answer, reported as one that leads outside)
        if (mode === 'enforce') {
          const got = await alike(leaves, (leaf) => broker.handle('stat', [leaf]));
          assert.strictEqual(got[0], 'ENOENT');
        } else {
          for (const leaf of leaves) await answer(broker.handle('stat', [leaf]));
        }
        for (const leaf of leaves) assert.ok(reports.includes(`escape ${leaf}`), `${leaf}: ${reports.join(', ')}`);
      } finally { await broker.closeAll(); }
    });
  }

  // (a declared root not there at spawn, a supported case: missing inside
  // it, as the kernel says -- mkdir -p makes it when it is writable, and a
  // read-only one refuses as /app does. One displaced by a link stays
  // outside: the pin above)
  for (const mode of ['enforce', 'audit']) {
    it(`a declared root missing at spawn is missing inside it: mkdir -p makes it, a read-only one refuses (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const rw = path.join(base, 'later-rw');
      const ro = path.join(base, 'later-r');
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: rw, access: 'rw'}, {path: ro, access: 'r'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      try {
        assert.strictEqual(await answer(broker.handle('stat', [`${rw}/x`])), 'ENOENT');
        await broker.handle('mkdir', [`${rw}/sub/deeper`, {recursive: true}]);
        assert.ok(fs.statSync(path.join(rw, 'sub', 'deeper')).isDirectory(), 'made');
        assert.deepStrictEqual(reports, [], 'nothing reported');
        assert.strictEqual(await answer(broker.handle('mkdir', [`${ro}/sub`, {recursive: true}])), mode === 'enforce' ? 'EROFS' : 'EACCES');
        assert.ok(!fs.existsSync(ro), 'nothing made');
        assert.deepStrictEqual(reports, [`${mode === 'enforce' ? 'readonly' : 'denied'} ${ro}/sub`]);
      } finally { await broker.closeAll(); }
    });

    it(`a declared root missing with its parent is outside: making its parent would be a write outside every root (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const deep = path.join(base, 'not-yet', 'later');
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: deep, access: 'rw'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      try {
        assert.strictEqual(await answer(broker.handle('mkdir', [`${deep}/a`, {recursive: true}])), mode === 'enforce' ? 'ENOENT' : 'EACCES');
        assert.ok(!fs.existsSync(path.join(base, 'not-yet')), 'nothing made');
        assert.ok(reports.includes(`escape ${deep}/a`), reports.join(', '));
      } finally { await broker.closeAll(); }
    });

    // (a missing name is placed by its own path, as a missing leaf is: a
    // read-only root not there yet, reached through a link of the module's
    // own in the root around it, is still read-only -- under audit, where
    // such a root is said and kept (under enforce the spawn is refused:
    // test/fs-broker/48), and at the broker under either)
    it(`a read-only root missing at spawn, reached through an own link in the writable root around it, stays read-only (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), proj: path.join(base, 'proj')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const ro = path.join(dirs.proj, 'ro');
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode, protectedPaths: [],
        declared: [{path: dirs.proj, access: 'rw'}, {path: ro, access: 'r'}]});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      try {
        assert.deepStrictEqual(namespace.refusedAtStart, [{path: ro, reason: `is inside ${dirs.proj}, which the module can write, and isn't there yet: create it before starting`}]);
        await broker.handle('symlink', ['.', `${dirs.proj}/l`]);
        const want = mode === 'enforce' ? 'EROFS' : 'EACCES';
        for (const p of [`${dirs.proj}/l/ro/a`, `${dirs.proj}/l/ro`]) {
          assert.strictEqual(await answer(broker.handle('mkdir', [p, {recursive: p.endsWith('/a')}])), want, p);
          assert.ok(reports.includes(`${mode === 'enforce' ? 'readonly' : 'denied'} ${p}`), `${p}: ${reports.join(', ')}`);
        }
        assert.ok(!fs.existsSync(ro), 'nothing made');
      } finally { await broker.closeAll(); }
    });
  }

  // (Node's permission model refusing to look at a path -- under
  // --hardened, a granted directory whose name another grant extends,
  // nodejs/node#66812; test/fs-broker/10 runs it for real. Stubbed here:
  // the module can't make the change below where Node refuses it, but an
  // operator's grants can differ from --hardened's)
  const refusing = (paths, call) => async(p, ...rest) => {
    if (paths.includes(String(p))) throw Object.assign(new Error(`Access to this API has been restricted: ${p}`), {code: 'ERR_ACCESS_DENIED'});
    return call(p, ...rest);
  };
  for (const mode of ['enforce', 'audit']) {
    it(`a root Node refuses to look at, inside a root the module can write: never moved or replaced by the module, outside once its parent is displaced (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), out: path.join(base, 'outside'), proj: path.join(base, 'proj')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const inner = path.join(dirs.proj, 'sub', 'inner');
      fs.mkdirSync(inner, {recursive: true});
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: dirs.proj, access: 'rw'}, {path: inner, access: 'rw'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      const realpath = fsp.realpath;
      try {
        fs.mkdirSync(path.join(dirs.out, 'dir'));
        if (!linkOrSkip(this, path.join(dirs.out, 'dir'), path.join(dirs.proj, 'hl'), 'dir')) return;
        fs.mkdirSync(path.join(dirs.out, 'dir', 'inner'));
        fs.writeFileSync(path.join(dirs.out, 'dir', 'inner', 'file-there'), 'outside the roots');
        fsp.realpath = refusing([inner], realpath);
        // (the root itself, by its name or as the name a rename lands on:
        // its own check answers as outside -- Node refuses to look at it,
        // and a root the module can write holds its parent -- so the call
        // never runs; a root is busy to a rename besides)
        const out = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        await assert.rejects(broker.handle('rename', [inner, `${dirs.proj}/inner-moved`]), (e) => e.code === out);
        await assert.rejects(broker.handle('rename', [`${dirs.proj}/hl`, inner]), (e) => e.code === out);
        assert.ok(fs.statSync(inner).isDirectory() && !fs.lstatSync(inner).isSymbolicLink(), 'the root as it was');
        // (its parent, on its way, busy to the module; displaced by a host
        // process, for the operator's link: outside)
        await assert.rejects(broker.handle('rename', [`${dirs.proj}/sub`, `${dirs.proj}/sub-moved`]), (e) => e.code === 'EBUSY');
        fs.renameSync(`${dirs.proj}/sub`, `${dirs.proj}/sub-moved`);
        fs.renameSync(`${dirs.proj}/hl`, `${dirs.proj}/sub`);
        const leaves = [`${inner}/file-there/x`, `${inner}/nothing-there/x`];
        // (the root's held way moved -- its parent displaced: outside, one
        // answer, under audit too, never a look past the way. Under enforce
        // any path outside answers ENOENT: that half pins the one answer;
        // the audit half is the one that shows the way held)
        const got = await alike(leaves, (leaf) => broker.handle('stat', [leaf]));
        assert.strictEqual(got[0], 'ENOENT');
        for (const leaf of leaves) assert.ok(reports.includes(`escape ${leaf}`), `${leaf}: ${reports.join(', ')}`);
      } finally {
        fsp.realpath = realpath;
        await broker.closeAll();
      }
    });

    // (the climb: a refused root under a read-only root, itself inside one
    // the module can write, is outside too; under a read-only root in no
    // writable one it is in place)
    it(`a root Node refuses to look at, under a read-only root inside a writable one, is outside; with no writable root above, in place (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('broker-resolve-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), proj: path.join(base, 'proj'), lone: path.join(base, 'lone')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const held = path.join(dirs.proj, 'mid', 'inner');
      const free = path.join(dirs.lone, 'inner');
      for (const d of [held, free]) fs.mkdirSync(d, {recursive: true});
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode, protectedPaths: [],
        declared: [{path: dirs.proj, access: 'rw'}, {path: path.dirname(held), access: 'r'}, {path: held, access: 'rw'}, {path: dirs.lone, access: 'r'}, {path: free, access: 'rw'}]});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      const realpath = fsp.realpath;
      try {
        fsp.realpath = refusing([held, free], realpath);
        assert.strictEqual(await answer(broker.handle('mkdir', [`${held}/a/b`, {recursive: true}])), mode === 'enforce' ? 'ENOENT' : 'EACCES');
        assert.ok(!fs.existsSync(path.join(held, 'a')), 'nothing made');
        assert.ok(reports.includes(`escape ${held}/a/b`), reports.join(', '));
        await broker.handle('mkdir', [`${free}/a/b`, {recursive: true}]);
        assert.ok(fs.statSync(path.join(free, 'a', 'b')).isDirectory(), 'made');
        assert.ok(!reports.some((r) => r.includes(free)), reports.join(', '));
      } finally {
        fsp.realpath = realpath;
        await broker.closeAll();
      }
    });

    it(`Node's refusal is never an answer: a resolution or a look it refuses answers ENOENT, as outside (${mode})`, async function() {
      const t = await setup(mode);
      const realpath = fsp.realpath;
      const lstat = fsp.lstat;
      try {
        fs.mkdirSync(path.join(t.dirs.out, 'dir'));
        if (!linkOrSkip(this, path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'l'), 'dir')) return;
        fsp.realpath = refusing([path.join(t.dirs.data, 'l', 'x'), path.join(t.dirs.data, 'l')], realpath);
        fsp.lstat = refusing([path.join(t.dirs.data, 'gated')], lstat);
        for (const leaf of ['/data/l/x', '/data/gated/x']) {
          assert.strictEqual(await answer(t.broker.handle('stat', [leaf])), 'ENOENT', leaf);
          assert.ok(t.reports.includes(`escape ${leaf}`), `${leaf}: ${t.reports.join(', ')}`);
        }
      } finally {
        fsp.realpath = realpath;
        fsp.lstat = lstat;
        await t.done();
      }
    });
  }

  // (a failure with no errno -- a code the system doesn't know, or none:
  // never taken for a missing name, so never placed)
  for (const mode of ['enforce', 'audit']) {
    it(`a resolution that failed with no errno is outside: nothing made (${mode})`, async() => {
      const t = await setup(mode);
      const realpath = fsp.realpath;
      try {
        fsp.realpath = async(p, ...rest) => {
          if (String(p) === path.join(t.dirs.data, 'missing')) throw Object.assign(new Error('something else'), {code: 'ERR_SOMETHING_ELSE'});
          return realpath(p, ...rest);
        };
        assert.strictEqual(await answer(t.broker.handle('mkdir', ['/data/missing/a', {recursive: true}])), mode === 'enforce' ? 'ENOENT' : 'EACCES');
        assert.ok(!fs.existsSync(path.join(t.dirs.data, 'missing')), 'nothing made');
        assert.ok(t.reports.includes('escape /data/missing/a'), t.reports.join(', '));
      } finally {
        fsp.realpath = realpath;
        await t.done();
      }
    });
  }

  // (a walk's answer is cleared by every mutation: a link out replaced by
  // a folder of its own is walked again, inside, the clock held still)
  for (const mode of ['enforce', 'audit']) {
    it(`a walk's kept answer goes with any change: a link out replaced by an own folder (${mode})`, async function() {
      const t = await setup(mode);
      try {
        fs.mkdirSync(path.join(t.dirs.out, 'dir'));
        if (!linkOrSkip(this, path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'l'), 'dir')) return;
        t.broker.now = () => 1e6;
        let walks = 0;
        const walk = t.broker.failsWhere;
        t.broker.failsWhere = async function(...a) {
          walks++;
          return walk.apply(this, a);
        };
        for (const leaf of ['/data/l/m/x', '/data/l/m/x2']) {
          await answer(t.broker.handle('stat', [leaf]));
          assert.ok(t.reports.includes(`escape ${leaf}`), t.reports.join(', '));
        }
        assert.strictEqual(walks, 1, 'the answer kept');
        await t.broker.handle('unlink', ['/data/l']);
        await t.broker.handle('mkdir', ['/data/l']);
        assert.strictEqual(await answer(t.broker.handle('stat', ['/data/l/m/y'])), 'ENOENT');
        assert.strictEqual(walks, 2, 'walked again after the change');
        assert.ok(!t.reports.includes('escape /data/l/m/y'), t.reports.join(', '));
      } finally { await t.done(); }
    });
  }

  for (const mode of ['enforce', 'audit']) {
    it(`a resolution that failed though nothing on the way fails now answers the kernel's errno: the call never run (${mode})`, async function() {
      if (WIN) return this.skip(); // (a link of its own: POSIX's symlink)
      const t = await setup(mode);
      const realpath = fsp.realpath;
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
        fs.symlinkSync('f', path.join(t.dirs.data, 'l'));
        fs.symlinkSync('f', path.join(t.dirs.data, 'swapped'));
        // (a realpath that fails as the pool can -- EIO, EMFILE -- where every
        // lstat on the way passes: never taken for a missing name. One that
        // failed on a path, ENOTDIR, maybe through a link swapped since for
        // one that stays inside, says nothing the walk can stand behind:
        // ENOENT)
        fsp.realpath = async(p, ...rest) => {
          if (String(p) === path.join(t.dirs.data, 'l')) throw Object.assign(new Error('EIO: i/o error'), {code: 'EIO'});
          if (String(p) === path.join(t.dirs.data, 'swapped')) throw Object.assign(new Error('ENOTDIR: not a directory'), {code: 'ENOTDIR'});
          return realpath(p, ...rest);
        };
        assert.strictEqual(await answer(t.broker.handle('readFile', ['/data/l'])), 'EIO');
        assert.strictEqual(await answer(t.broker.handle('readFile', ['/data/swapped'])), 'ENOENT');
        assert.strictEqual(await answer(t.broker.handle('unlink', ['/data/l'])), 'ok');
      } finally {
        fsp.realpath = realpath;
        await t.done();
      }
    });
  }

  for (const mode of ['enforce', 'audit']) {
    it(`a ".." after a file of its own answers as the kernel does, though it would climb out (${mode})`, async function() {
      if (WIN) return this.skip(); // (a path through a file: POSIX's ENOTDIR)
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
        fs.symlinkSync('own-file/../..', path.join(t.dirs.data, 'l'));
        let kernel = 'ok';
        try { fs.statSync(path.join(t.dirs.data, 'l', 'x')); } catch (e) { kernel = e.code; }
        assert.strictEqual(kernel, 'ENOTDIR');
        assert.strictEqual(await answer(t.broker.handle('stat', ['/data/l/x'])), kernel);
        assert.ok(!t.reports.some((r) => r.startsWith('escape ')), t.reports.join(', '));
      } finally { await t.done(); }
    });
  }

  // An audit read whose path fails to resolve outside the roots answers the
  // errno the system gives that read -- a stat of the name the check took;
  // for a read on a link itself, a stat of its folder, and the name's lstat
  // only when the folder fails with an errno of the path -- not the check's
  // realpath's, where the two differ (on
  // Windows a path through a link to itself is ELOOP to a realpath, ENOENT
  // to a stat). The check's realpath of the name and of its folder is made
  // here to answer ELOOP: the look's ENOENT is the answer; a look that
  // succeeds now (a race) keeps the check's ELOOP; enforce's one answer
  // stands. (fsp.realpath replaced in before(), put back in after())
  describe('an audit read that fails to resolve answers its own look\'s errno', () => {
    let realpath = null;
    let looped = new Set();
    let broken = new Set();
    // (Node's permission model refusing the check's realpath; a folder whose
    // stat fails with no errno of the path)
    let refused = new Set();
    let statFails = new Map();
    let hits = 0;
    // (the looks the broker takes, at the names a case watches)
    let looks = null;
    let watched = new Set();
    let stat = null;
    let lstat = null;
    before(() => {
      realpath = fsp.realpath;
      stat = fsp.stat;
      lstat = fsp.lstat;
      fsp.stat = function(p) {
        if (watched.has(String(p))) looks.push(`stat ${p}`);
        if (statFails.has(String(p))) return Promise.reject(Object.assign(new Error(`${statFails.get(String(p))}: stat '${p}'`), {code: statFails.get(String(p)), syscall: 'stat', path: String(p)}));
        return stat.apply(this, arguments);
      };
      fsp.lstat = function(p) {
        if (watched.has(String(p))) looks.push(`lstat ${p}`);
        return lstat.apply(this, arguments);
      };
      fsp.realpath = function(p) {
        if (looped.has(String(p))) hits++;
        if (looped.has(String(p))) return Promise.reject(Object.assign(new Error(`ELOOP: too many symbolic links encountered, realpath '${p}'`), {code: 'ELOOP', syscall: 'realpath', path: String(p)}));
        if (refused.has(String(p))) return Promise.reject(Object.assign(new Error(`Access to this API has been restricted: ${p}`), {code: 'ERR_ACCESS_DENIED'}));
        if (broken.has(String(p))) return Promise.reject(Object.assign(new Error(`EIO: i/o error, realpath '${p}'`), {code: 'EIO', syscall: 'realpath', path: String(p)}));
        return realpath.apply(this, arguments);
      };
    });
    after(() => {
      fsp.realpath = realpath;
      fsp.stat = stat;
      fsp.lstat = lstat;
    });
    for (const mode of ['audit', 'enforce']) {
      it(`${mode}: the check's realpath says ELOOP, a stat ENOENT`, async function() {
        const t = await setup(mode);
        try {
          if (!linkOrSkip(this, path.join(t.dirs.out, 'nothing'), path.join(t.dirs.data, 'via-nothing'), WIN ? 'dir' : undefined)) return;
          fs.mkdirSync(path.join(t.dirs.out, 'dir'));
          fs.writeFileSync(path.join(t.dirs.out, 'dir', 'x'), 'outside the roots');
          fs.symlinkSync(path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'via-dir'), WIN ? 'dir' : undefined);
          const missing = path.join(t.dirs.data, 'via-nothing', 'x');
          const there = path.join(t.dirs.data, 'via-dir', 'x');
          looped = new Set([missing, path.dirname(missing), there, path.dirname(there)]);
          hits = 0;
          // (the check sees ELOOP; the system answers ENOENT, and the
          // file through via-dir is there)
          assert.strictEqual(await answer(fsp.realpath(missing)), 'ELOOP');
          assert.strictEqual(await native(missing), 'ENOENT');
          assert.strictEqual(await fsp.lstat(missing).then(() => 'ok', (e) => e.code), 'ENOENT');
          assert.strictEqual(await native(there), 'ok');
          looks = [];
          watched = new Set([there, missing, path.dirname(missing), path.dirname(there)]);
          // (a realpath's answer is the check's own: the look would say
          // ENOENT)
          assert.strictEqual(await answer(t.broker.handle('realpath', ['/data/via-nothing/x'])), mode === 'audit' ? 'ELOOP' : 'ENOENT', 'realpath /data/via-nothing/x');
          for (const [op, args] of Object.entries(READS)) {
            assert.strictEqual(await answer(t.broker.handle(...args('/data/via-nothing/x'))), 'ENOENT', `${op} /data/via-nothing/x`);
            // (audit: the look found the file, a race -- the check's code;
            // enforce: the one answer)
            assert.strictEqual(await answer(t.broker.handle(...args('/data/via-dir/x'))), mode === 'audit' ? 'ELOOP' : 'ENOENT', `${op} /data/via-dir/x`);
          }
          for (const leaf of ['/data/via-nothing/x', '/data/via-dir/x']) assert.ok(t.reports.includes(`escape ${leaf}`), `escape ${leaf}: ${t.reports.join(', ')}`);
          // (the check's realpath was the stub's, under enforce too: past the
          // one look the test took itself)
          assert.ok(hits > 1, `the check's realpath answered ELOOP (${hits})`);
          // (audit: the look at via-dir's file ran and found it -- so the
          // check's ELOOP stood; enforce: no look)
          // (lookErrno's looks are a stat, and an lstat of the name under
          // the folder; the walk's own lstat of a link in /data is inside
          // the root, and no look)
          if (mode === 'audit') assert.ok(looks.includes(`stat ${there}`), looks.join(', '));
          else assert.deepStrictEqual(looks.filter((l) => l.startsWith('stat ') || l === `lstat ${missing}` || l === `lstat ${there}`), [], looks.join(', '));
        } finally {
          looped = new Set();
          watched = new Set();
          await t.done();
        }
      });
    }
    // (a read that acts on a link itself: the check took its folder's real
    // path, and the first look is of that folder -- one that opens keeps
    // the check's code, the name under it never looked at -- so a folder
    // whose realpath failed though it opens answers one errno for a name
    // there and a name not there)
    it('audit: a read on a link itself looks at the folder the check took, never past it', async function() {
      const t = await setup('audit');
      try {
        fs.mkdirSync(path.join(t.dirs.out, 'dir'));
        fs.writeFileSync(path.join(t.dirs.out, 'dir', 'x'), 'outside the roots');
        if (!linkOrSkip(this, path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'via-held'), WIN ? 'dir' : undefined)) return;
        const folder = path.join(t.dirs.data, 'via-held');
        const names = [path.join(folder, 'x'), path.join(folder, 'nope')];
        broken = new Set([folder]);
        assert.strictEqual(await native(names[0]), 'ok');
        looks = [];
        watched = new Set([folder, ...names]);
        for (const op of ['lstat', 'readlink']) {
          for (const leaf of ['/data/via-held/x', '/data/via-held/nope']) {
            assert.strictEqual(await answer(t.broker.handle(...READS[op](leaf))), 'EIO', `${op} ${leaf}`);
            assert.ok(t.reports.includes(`escape ${leaf}`), `escape ${leaf}: ${t.reports.join(', ')}`);
          }
        }
        // (the folder looked at, and it opened; neither name under it)
        assert.ok(looks.includes(`stat ${folder}`), looks.join(', '));
        assert.ok(!looks.some((l) => names.some((n) => l.endsWith(` ${n}`))), looks.join(', '));
      } finally {
        broken = new Set();
        watched = new Set();
        await t.done();
      }
    });
    // (a folder whose stat fails with no errno of the path -- busy, an I/O
    // error -- keeps the check's code: the name under it is never looked
    // at; one that fails with EPERM, Windows' access denied, is the path's)
    it('audit: a read on a link itself whose folder fails with no errno of the path keeps the check\'s code', async function() {
      const t = await setup('audit');
      try {
        fs.mkdirSync(path.join(t.dirs.out, 'dir'));
        if (!linkOrSkip(this, path.join(t.dirs.out, 'dir'), path.join(t.dirs.data, 'via-busy'), WIN ? 'dir' : undefined)) return;
        const folder = path.join(t.dirs.data, 'via-busy');
        const name = path.join(folder, 'nope');
        assert.strictEqual(await fsp.lstat(name).then(() => 'ok', (e) => e.code), 'ENOENT');
        broken = new Set([folder]);
        statFails = new Map([[folder, 'EBUSY']]);
        looks = [];
        watched = new Set([folder, name]);
        for (const op of ['lstat', 'readlink']) {
          assert.strictEqual(await answer(t.broker.handle(...READS[op]('/data/via-busy/nope'))), 'EIO', `${op} /data/via-busy/nope`);
        }
        assert.ok(t.reports.includes('escape /data/via-busy/nope'), t.reports.join(', '));
        assert.ok(looks.includes(`stat ${folder}`), looks.join(', '));
        assert.ok(!looks.includes(`lstat ${name}`), looks.join(', '));
        // (EPERM, Windows' access denied: an errno of the path, so the
        // read's own lstat is taken, and answers)
        statFails = new Map([[folder, 'EPERM']]);
        looks = [];
        assert.strictEqual(await answer(t.broker.handle('lstat', ['/data/via-busy/nope'])), 'ENOENT', 'lstat /data/via-busy/nope, the folder EPERM');
        assert.ok(looks.includes(`lstat ${name}`), looks.join(', '));
      } finally {
        broken = new Set();
        statFails = new Map();
        watched = new Set();
        await t.done();
      }
    });
    // (a code said for the failure -- Node's permission model refusing the
    // check's realpath, ENOENT -- is the answer as it is, never looked
    // past: here a look would say ENOTDIR, through a file out there)
    it('audit: a check refused by Node\'s permission model answers ENOENT, never a look\'s errno', async function() {
      if (WIN) return this.skip(); // (a path through a file: POSIX's ENOTDIR)
      const t = await setup('audit');
      try {
        fs.writeFileSync(path.join(t.dirs.out, 'file'), 'outside the roots');
        if (!linkOrSkip(this, path.join(t.dirs.out, 'file'), path.join(t.dirs.data, 'via-file'))) return;
        const name = path.join(t.dirs.data, 'via-file', 'x');
        assert.strictEqual(await native(name), 'ENOTDIR');
        refused = new Set([name]);
        looks = [];
        watched = new Set([name, path.dirname(name)]);
        for (const op of ['stat', 'readFile']) {
          assert.strictEqual(await answer(t.broker.handle(...READS[op]('/data/via-file/x'))), 'ENOENT', `${op} /data/via-file/x`);
        }
        assert.ok(t.reports.includes('escape /data/via-file/x'), t.reports.join(', '));
        assert.ok(!looks.some((l) => l.startsWith('stat ')), looks.join(', '));
      } finally {
        refused = new Set();
        watched = new Set();
        await t.done();
      }
    });
  });

  // (the walk's own lstats: checkHost's look at a leaf under a parent it
  // resolved, outside too, for the denied set, is not the walk's; nor is
  // rootPlace's look at a root's own real path and its parent)
  for (const mode of ['enforce', 'audit']) {
    it(`the walk never lstats a path whose parent is in no root (${mode})`, async function() {
      const t = await setup(mode);
      const saved = fsp.lstat;
      const seen = [];
      let walking = 0;
      const walk = t.broker.failsWhere;
      assert.strictEqual(typeof walk, 'function', 'the walk');
      t.broker.failsWhere = async function(...a) {
        walking++;
        try { return await walk.apply(this, a); } finally { walking--; }
      };
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'nothing'), path.join(t.dirs.data, 'probe'))) return;
        fs.unlinkSync(path.join(t.dirs.data, 'probe'));
        const rows = outLinks(t);
        for (const [name, target] of rows) fs.symlinkSync(target, path.join(t.dirs.data, name), WIN ? 'dir' : undefined);
        fs.symlinkSync(path.join('..', 'outside', 'file'), path.join(t.dirs.data, 'rel-out'));
        fsp.lstat = async(p, o) => {
          if (walking > 0) seen.push(String(p));
          return saved(p, o);
        };
        for (const leaf of [...rows.map(([name]) => `/data/${name}/x`), '/data/rel-out/x']) {
          for (const op of ['stat', 'lstat']) await answer(t.broker.handle(op, [leaf]));
        }
        fsp.lstat = saved;
        const outside = seen.filter((p) => t.broker.ns.rootForReal(path.dirname(p)) == null);
        assert.deepStrictEqual(outside, [], `looked at: ${outside.join(', ')}`);
        assert.ok(seen.length > 0, 'the walk ran');
      } finally {
        fsp.lstat = saved;
        unlock(t);
        await t.done();
      }
    });
  }

  // (a relative link whose ".." climbs out of /data and straight back into
  // a root: a declared folder beside /data, or /data itself)
  async function setupBeside(mode) {
    const t = await setup(mode);
    await t.done();
    const decl = path.join(t.base, 'decl');
    fs.mkdirSync(decl);
    const namespace = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, declared: [{path: decl, access: 'rw'}], protectedPaths: []});
    await namespace.prepare();
    t.reports.length = 0;
    t.broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => t.reports.push(`${rule} ${target}`)});
    t.dirs.decl = decl;
    t.done = () => t.broker.closeAll();
    return t;
  }
  // (every look the walk takes: lstat, readlink, realpath and stat; each
  // must be at a name whose folder is in a root, or at a root's own path --
  // rootPlace's, the names the operator gave)
  const spyWalk = (t) => {
    const names = ['lstat', 'readlink', 'realpath', 'stat'];
    const saved = Object.fromEntries(names.map((n) => [n, fsp[n]]));
    const seen = [];
    let walking = 0;
    const walk = t.broker.failsWhere;
    t.broker.failsWhere = async function(...a) {
      walking++;
      try { return await walk.apply(this, a); } finally { walking--; }
    };
    for (const n of names) {
      fsp[n] = async(p, ...o) => {
        if (walking > 0) seen.push(String(p));
        return saved[n](p, ...o);
      };
    }
    return {
      seen,
      outside: () => seen.filter((p) => t.broker.ns.rootForReal(path.dirname(p)) == null && !t.broker.ns.roots.some((r) => r.real === p)),
      restore: () => {
        for (const n of names) fsp[n] = saved[n];
        t.broker.failsWhere = walk;
      }
    };
  };

  for (const mode of ['enforce', 'audit']) {
    it(`a relative link whose ".." climbs out of /data and straight back into a root is walked as the kernel walks it (${mode})`, async function() {
      if (WIN) return this.skip(); // (Windows' own rows: the cross-OS case above)
      const t = await setupBeside(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'own-file'), 'own');
        fs.symlinkSync(path.join('..', 'decl'), path.join(t.dirs.data, 'to-decl'));
        fs.symlinkSync(path.join('..', 'data'), path.join(t.dirs.data, 'round'));
        fs.symlinkSync(path.join('..', 'data', 'own-file'), path.join(t.dirs.data, 'round-trip'));
        const spy = spyWalk(t);
        try {
          // (a folder not there yet, past the climb: the walk places it)
          await t.broker.handle('mkdir', ['/data/to-decl/a/b', {recursive: true}]);
          await t.broker.handle('mkdir', ['/data/round/m/n', {recursive: true}]);
          await t.broker.handle('writeFile', ['/data/to-decl/a/b/f', 'x']);
          // (a file of its own on the way: the kernel's ENOTDIR, inside --
          // the leaf #696 listed as answering outside)
          t.reports.length = 0;
          for (const op of ['stat', 'lstat', 'readFile']) {
            assert.strictEqual(await answer(t.broker.handle(op, ['/data/round-trip/x'])), 'ENOTDIR', op);
          }
          assert.strictEqual(await native(path.join(t.dirs.data, 'round-trip', 'x')), 'ENOTDIR', 'the kernel\'s');
          assert.deepStrictEqual(t.reports, [], 'inside: nothing reported');
          assert.strictEqual(await answer(t.broker.handle('mkdir', ['/data/round-trip/x/y', {recursive: true}])), 'ENOTDIR', 'mkdir -p past a file of its own');
        } finally { spy.restore(); }
        assert.ok(fs.existsSync(path.join(t.dirs.decl, 'a', 'b', 'f')), 'made in the declared folder');
        assert.ok(fs.existsSync(path.join(t.dirs.data, 'm', 'n')), 'made in /data');
        // (besides names in a root and roots' own paths, only a declared
        // folder's parent, a folder the operator named: where it is held,
        // rootIdMoved)
        const looked = spy.outside().filter((p) => !t.broker.ns.roots.some((r) => r.name === 'declared' && path.dirname(r.real) === p));
        assert.deepStrictEqual(looked, [], `looked at: ${looked.join(', ')}`);
        assert.ok(spy.seen.length > 0, 'the walk ran');
        assert.deepStrictEqual(t.reports.filter((r) => !r.startsWith('outside ')), [], 'nothing refused or reported');
      } finally { await t.done(); }
    });

    // (the way back in is the root as rootPlace finds it now: a declared
    // folder gone since spawn, or replaced by a link, is placed as the walk
    // places the root it starts from)
    it(`a ".." that climbs back into a declared folder gone, or now a link elsewhere: placed as the walk's own root would be (${mode})`, async function() {
      if (WIN) return this.skip(); // (Windows' own rows: the cross-OS case above)
      for (const state of ['gone', 'link']) {
        const got = {};
        for (const form of ['relative', 'absolute']) {
          const t = await setupBeside(mode);
          try {
            fs.symlinkSync(form === 'relative' ? path.join('..', 'decl') : t.dirs.decl, path.join(t.dirs.data, 'to-decl'));
            const elsewhere = path.join(t.base, 'elsewhere');
            fs.mkdirSync(elsewhere);
            fs.rmdirSync(t.dirs.decl);
            if (state === 'link') fs.symlinkSync(elsewhere, t.dirs.decl);
            got[form] = {};
            const spy = spyWalk(t);
            try {
              for (const [op, args] of [['mkdir -p', ['mkdir', ['/data/to-decl/a/b', {recursive: true}]]], ['writeFile', ['writeFile', ['/data/to-decl/a/f', 'x']]]]) {
                t.reports.length = 0;
                got[form][op] = [await answer(t.broker.handle(...args)), t.reports.slice()];
              }
            } finally { spy.restore(); }
            assert.ok(spy.seen.length > 0, `${state}, ${form}: the walk ran`);
            // (besides names in a root and roots' own paths, only a root's
            // parent, a folder the operator named: rootPlace)
            const looked = spy.outside().filter((p) => !t.broker.ns.roots.some((r) => path.dirname(r.real) === p));
            assert.deepStrictEqual(looked, [], `${state}, ${form}: looked at ${looked.join(', ')}`);
            assert.deepStrictEqual(fs.readdirSync(elsewhere), [], `${state}, ${form}: nothing made where the link now leads`);
            if (state === 'gone') assert.ok(!fs.existsSync(t.dirs.decl), `${form}: the declared folder isn't made again`);
            assert.deepStrictEqual(fs.readdirSync(t.dirs.data), ['to-decl'], `${state}, ${form}: nothing made in /data`);
          } finally { await t.done(); }
        }
        assert.deepStrictEqual(got.relative, got.absolute, `${state}: the relative link answers as the absolute one`);
        if (state === 'gone') {
          // (missing inside the declared folder: past a folder not there, a
          // recursive mkdir meets no folder to make its own in -- the root is
          // the operator's to make -- and a write the system's ENOENT)
          assert.deepStrictEqual(got.relative, {'mkdir -p': ['ENOTDIR', []], writeFile: ['ENOENT', []]}, 'gone');
        } else {
          for (const [op, [code, reports]] of Object.entries(got.relative)) {
            assert.strictEqual(code, mode === 'enforce' ? 'ENOENT' : 'EACCES', op);
            assert.ok(reports.some((r) => r.startsWith('escape ')), `${op}: reported (${reports})`);
          }
        }
      }
    });

    // (only the very next name after the climb: a way back in that is a
    // root's real path more than one name down is outside, the cautious
    // answer; and a write past a folder not there yet gets the system's own
    // answer where the link leads, as through the same link made absolute)
    it(`a ".." whose way back in is more than one name down answers as outside; a write past a missing folder answers as through the absolute link (${mode})`, async function() {
      if (WIN) return this.skip(); // (Windows' own rows: the cross-OS case above)
      const t = await setup(mode);
      await t.done();
      const deep = path.join(t.base, 'mnt', 'decl');
      const decl = path.join(t.base, 'decl');
      fs.mkdirSync(deep, {recursive: true});
      fs.mkdirSync(decl);
      const namespace = createNamespace({moduleRoot: t.dirs.app, dataDir: t.dirs.data, tmpDir: t.dirs.tmp, declared: [{path: deep, access: 'rw'}, {path: decl, access: 'rw'}], protectedPaths: []});
      await namespace.prepare();
      t.reports.length = 0;
      t.broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => t.reports.push(`${rule} ${target}`)});
      try {
        fs.symlinkSync('../mnt/decl', path.join(t.dirs.data, 'deep'));
        fs.symlinkSync('../decl', path.join(t.dirs.data, 'rel'));
        fs.symlinkSync(decl, path.join(t.dirs.data, 'abs'));
        assert.strictEqual(fs.realpathSync(path.join(t.dirs.data, 'deep')), deep, 'the kernel would land in the declared folder');
        for (const [op, args] of [['mkdir', ['/data/deep/a/b', {recursive: true}]], ['writeFile', ['/data/deep/missing/f', 'x']]]) {
          t.reports.length = 0;
          assert.strictEqual(await answer(t.broker.handle(op, args)), mode === 'enforce' ? 'ENOENT' : 'EACCES', op);
          assert.ok(t.reports.includes(`escape ${args[0]}`), `${op}: ${t.reports.join(', ')}`);
        }
        assert.deepStrictEqual(fs.readdirSync(deep), [], 'nothing made two names down');
        const past = {};
        for (const link of ['rel', 'abs']) {
          t.reports.length = 0;
          past[link] = [await answer(t.broker.handle('writeFile', [`/data/${link}/missing/f`, 'x'])), t.reports.length];
        }
        assert.deepStrictEqual(past.rel, ['ENOENT', 0], 'the system\'s own answer, inside: nothing reported');
        assert.deepStrictEqual(past.rel, past.abs, 'as through the link made absolute');
        assert.deepStrictEqual(fs.readdirSync(decl), [], 'nothing made');
      } finally { await t.broker.closeAll(); }
    });

    it(`a ".." that climbs out and goes on through a name outside: one answer whether a file is there or nothing; never looked at by the walk (${mode})`, async function() {
      if (WIN) return this.skip(); // (Windows' own rows: the cross-OS case above)
      const t = await setupBeside(mode);
      try {
        // (literal: path.join would fold the "side/.." away)
        fs.symlinkSync('../side/../decl', path.join(t.dirs.data, 'via-side'));
        const side = path.join(t.base, 'side');
        // (the states the walk decides: where the folder out there is a
        // searchable folder the kernel resolves the whole link itself,
        // before any walk)
        const states = {
          nothing: () => {},
          file: () => fs.writeFileSync(side, 'outside')
        };
        const calls = Object.assign({}, mode === 'enforce' ? READS : {}, WRITES, {
          'mkdir -p': (p) => ['mkdir', [p, {recursive: true}]],
          symlink: (p) => ['symlink', ['y', p]]
        });
        const by = {};
        const spy = spyWalk(t);
        try {
          for (const [state, make] of Object.entries(states)) {
            make();
            // (each state's answers fresh: the walk's kept answer cleared
            // as a mutating call clears it)
            t.broker.walkCache.clear();
            by[state] = {};
            for (const [op, args] of Object.entries(calls)) {
              by[state][op] = await t.broker.handle(...args('/data/via-side/a/x')).then(() => 'ok', (e) => JSON.stringify({code: e.code, syscall: e.syscall, path: e.path, message: e.message}));
            }
          }
        } finally { spy.restore(); }
        assert.deepStrictEqual(by.file, by.nothing, 'a file there answers as nothing there');
        for (const [op, got] of Object.entries(by.nothing)) {
          assert.notStrictEqual(got, 'ok', `${op}: refused`);
          assert.strictEqual(JSON.parse(got).code, mode === 'enforce' ? 'ENOENT' : 'EACCES', op);
        }
        assert.deepStrictEqual(fs.readdirSync(t.dirs.decl), [], 'nothing made in the declared folder');
        assert.ok(spy.seen.length > 0, 'the walk ran');
        assert.deepStrictEqual(spy.outside(), [], `looked at: ${spy.outside().join(', ')}`);
      } finally { await t.done(); }
    });
  }

  // (what a call is answered with: an error the broker made, or one by its
  // code alone)
  for (const mode of ['enforce', 'audit']) {
    const answer = (p) => p.then(() => null, (e) => e);
    const opened = async(broker, name) => {
      const fd = await broker.handle('open', [`/data/${name}`, 'w']);
      return {fd, e: broker.fds.get(fd)};
    };

    it(`${mode}: an error the broker did not make is answered by its code alone`, async() => {
      const s = await setup(mode);
      try {
        const {fd, e} = await opened(s.broker, 'f');
        e.fh.sync = async() => { throw Object.assign(new Error(`EIO: i/o error, fsync '${path.join(s.dirs.data, 'f')}'`), {code: 'EIO', errno: -5, syscall: 'fsync', path: path.join(s.dirs.data, 'f')}); };
        const io = await answer(s.broker.handle('fsync', [fd]));
        assert.ok(madeHere(io), String(io));
        assert.strictEqual(io.code, 'EIO');
        assert.strictEqual(io.path, undefined);
        assert.strictEqual(io.message, 'EIO: i/o error, fsync');
        const arg = await answer(s.broker.handle('futimes', [fd, 'x', 'x']));
        assert.ok(madeHere(arg), String(arg));
        assert.strictEqual(arg.code, 'ERR_INVALID_ARG_TYPE');
        assert.strictEqual(arg.message, 'ERR_INVALID_ARG_TYPE');
        assert.strictEqual(arg.syscall, undefined);
        // (the call named as the system names it, where that is a call's
        // name; a system error with no system code, an i/o error, the
        // operator told nothing)
        for (const [syscall, said] of [['fdatasync', 'fdatasync'], ['f sync', 'fsync']]) {
          e.fh.sync = async() => { throw Object.assign(new Error('EIO: i/o error'), {code: 'EIO', errno: -5, syscall}); };
          const got = await answer(s.broker.handle('fsync', [fd]));
          assert.ok(madeHere(got), String(got));
          assert.strictEqual(got.syscall, said);
        }
        e.fh.sync = async() => { throw Object.assign(new Error(`UNKNOWN: unknown error, fsync '${path.join(s.dirs.data, 'f')}'`), {code: 'UNKNOWN', errno: -4094, syscall: 'fsync'}); };
        const unknown = await answer(s.broker.handle('fsync', [fd]));
        assert.ok(madeHere(unknown), String(unknown));
        assert.strictEqual(unknown.code, 'EIO');
        assert.strictEqual(unknown.message, 'EIO: i/o error, fsync');
        const checked = require('../../lib/fs-broker/checked-fs');
        const mkdtemp = checked.mkdtemp;
        checked.mkdtemp = async(prefix) => { throw Object.assign(new Error(`UNKNOWN: unknown error, mkdtemp '${prefix}XXXXXX'`), {code: 'UNKNOWN', errno: -4094, syscall: 'mkdtemp', path: `${prefix}XXXXXX`}); };
        let made;
        try { made = await answer(s.broker.handle('mkdtemp', ['/data/t-'])); } finally { checked.mkdtemp = mkdtemp; }
        assert.ok(madeHere(made), String(made));
        assert.strictEqual(made.code, 'EIO');
        assert.ok(!made.message.includes(s.base), made.message);
        assert.deepStrictEqual(s.reports.filter((r) => r.startsWith('internal-error')), []);
      } finally { await s.done(); }
    });

    it(`${mode}: an error with no code is answered as a refusal, and the operator is told`, async() => {
      const s = await setup(mode);
      try {
        const {fd, e} = await opened(s.broker, 'f');
        let text = `broke at ${s.base}`;
        e.fh.sync = async() => { throw new Error(text); };
        const got = await answer(s.broker.handle('fsync', [fd]));
        assert.ok(madeHere(got), String(got));
        assert.strictEqual(got.code, 'EACCES');
        assert.ok(!got.message.includes(s.base), got.message);
        // (from the same place with other text: told once)
        text = `broke again at ${s.base}`;
        assert.strictEqual((await answer(s.broker.handle('fsync', [fd]))).code, 'EACCES');
        assert.deepStrictEqual(s.reports.filter((r) => r.startsWith('internal-error')), ['internal-error Error']);
        // (one name from two places: told for each)
        for (const f of [() => { throw new RangeError('one'); }, () => { throw new RangeError('two'); }]) {
          e.fh.sync = async() => f();
          assert.strictEqual((await answer(s.broker.handle('fsync', [fd]))).code, 'EACCES');
        }
        assert.deepStrictEqual(s.reports.filter((r) => r === 'internal-error RangeError').length, 2);
      } finally { await s.done(); }
    });

    it(`${mode}: a path that is not text is answered as an invalid argument, naming no path`, async() => {
      const s = await setup(mode);
      try {
        for (const op of ['stat', 'rename', 'open']) {
          const got = await answer(s.broker.handle(op, op === 'rename' ? ['/data/a', {p: '/data/b'}] : [{p: '/data/b'}]));
          assert.ok(madeHere(got), `${op}: ${got}`);
          assert.strictEqual(got.code, 'EINVAL', `${op}: ${got.code}`);
          assert.strictEqual(got.message, `EINVAL: invalid argument, ${op}`, op);
          assert.strictEqual(got.path, undefined, op);
          assert.strictEqual(got.dest, undefined, op);
          assert.ok(!got.message.includes('/'), op);
        }
      } finally { await s.done(); }
    });

    it(`${mode}: an answer names no path but the module's own`, async function() {
      // (a folder it can't search: POSIX modes, as no superuser)
      if (WIN || ROOT_USER) return this.skip();
      const s = await setup(mode, false, true);
      const sub = path.join(s.dirs.data, 'd', 'sub');
      try {
        fs.mkdirSync(sub, {recursive: true});
        fs.writeFileSync(path.join(sub, 'x'), 'y');
        fs.chmodSync(sub, 0o000);
        const got = await answer(s.broker.handle('rm', ['/data/d', {recursive: true}]));
        assert.ok(madeHere(got), String(got));
        assert.strictEqual(got.code, 'EACCES');
        assert.strictEqual(got.path, '/data/d/sub');
        assert.ok(!got.message.includes(s.base), got.message);
        const placed = {host: path.join(s.dirs.data, 'd'), virtual: '/data/d'};
        assert.strictEqual(virtualUnder(path.join(s.base, 'outside', 'x'), placed), undefined);
        assert.strictEqual(virtualUnder(`${placed.host}-other/x`, placed), undefined);
        assert.strictEqual(virtualUnder(`${placed.host}/../outside`, placed), undefined);
      } finally {
        if (fs.existsSync(sub)) fs.chmodSync(sub, 0o755);
        await s.done();
      }
    });

    it(`${mode}: a copy whose writing fails is answered with the system's code`, async() => {
      const s = await setup(mode);
      const checked = require('../../lib/fs-broker/checked-fs');
      const open = checked.open;
      try {
        fs.writeFileSync(path.join(s.dirs.data, 'from'), 'y'.repeat(1000));
        let wrote = 0;
        // (the copy's own destination handle fails its writes; no other)
        checked.open = async(q, ...rest) => {
          const fh = await open(q, ...rest);
          if (path.basename(String(q)) === 'to') fh.write = async function() { wrote++; throw Object.assign(new Error(`ENOSPC: no space left on device, write`), {code: 'ENOSPC', errno: -28, syscall: 'write'}); };
          return fh;
        };
        const got = await answer(s.broker.handle('copyFile', ['/data/from', '/data/to']));
        assert.ok(wrote > 0);
        assert.ok(madeHere(got), String(got));
        assert.strictEqual(got.code, 'ENOSPC');
      } finally {
        checked.open = open;
        await s.done();
      }
    });

    it(`${mode}: a refusal names no path but the module's own`, async() => {
      const s = await setup(mode);
      try {
        const {fd, e} = await opened(s.broker, 'f');
        const host = path.join(s.dirs.data, 'f');
        e.fh.sync = async() => { throw Object.assign(new Error(`Access to this API has been restricted. Use --allow-fs-write to manage permissions. '${host}'`), {code: 'ERR_ACCESS_DENIED', permission: 'FileSystemWrite', resource: host}); };
        const got = await answer(s.broker.handle('fsync', [fd]));
        assert.ok(madeHere(got), String(got));
        // (no read granted by the permission model here: a path the broker
        // can't place, in either mode)
        assert.strictEqual(got.code, 'ENOENT');
        assert.strictEqual(got.path, undefined);
        assert.deepStrictEqual(s.reports.filter((r) => r.startsWith('internal-error')), []);
        assert.ok(!got.message.includes(s.base), got.message);
      } finally { await s.done(); }
    });

    it(`${mode}: a system error names no path but the module's own`, async() => {
      const s = await setup(mode, false, true);
      const checked = require('../../lib/fs-broker/checked-fs');
      const lstat = checked.lstat;
      const d = path.join(s.dirs.data, 'd');
      try {
        fs.mkdirSync(d);
        // (the folder a file by the time the walk looks at it)
        checked.lstat = async(q, ...rest) => (q === d ? Object.assign(await lstat(q, ...rest), {isDirectory: () => false}) : lstat(q, ...rest));
        const got = await answer(s.broker.handle('rm', ['/data/d', {recursive: true}]));
        assert.ok(madeHere(got), String(got));
        assert.strictEqual(got.code, 'ENOTDIR');
        assert.strictEqual(got.path, '/data/d');
        assert.ok(!got.message.includes(s.base), got.message);
        // (and an entry inside it that fails its look, named as the module
        // names that entry, not the folder)
        const e = path.join(d, 'e');
        fs.mkdirSync(e);
        checked.lstat = async(q, ...rest) => {
          if (q === e) throw Object.assign(new Error(`EIO: i/o error, lstat '${e}'`), {code: 'EIO', errno: -5, syscall: 'lstat', path: e});
          return lstat(q, ...rest);
        };
        const inner = await answer(s.broker.handle('rm', ['/data/d', {recursive: true}]));
        assert.ok(madeHere(inner), String(inner));
        assert.strictEqual(inner.code, 'EIO');
        assert.strictEqual(inner.syscall, 'lstat');
        assert.strictEqual(inner.path, '/data/d/e');
        assert.ok(!inner.message.includes(s.base), inner.message);
        assert.ok(fs.existsSync(e));
      } finally {
        checked.lstat = lstat;
        await s.done();
      }
    });

    it(`${mode}: a look that fails is answered as not checked, with nothing more`, async function() {
      // (the target pinned and looked at: Linux's O_PATH)
      if (process.platform !== 'linux') return this.skip();
      const s = await setup(mode);
      const checked = require('../../lib/fs-broker/checked-fs');
      const open = checked.open;
      try {
        const sock = path.join(s.dirs.data, 'sock');
        fs.writeFileSync(sock, '');
        s.broker.deniedSockets = () => [path.join(s.dirs.data, 'other')];
        let looked = 0;
        // (the look on the broker's own handle on the target fails; no other)
        checked.open = async(q, ...rest) => {
          const fh = await open(q, ...rest);
          if (q === sock) fh.stat = async function() { looked++; throw Object.assign(new Error(`EIO: i/o error, fstat '${sock}'`), {code: 'EIO', errno: -5, syscall: 'fstat', path: sock}); };
          return fh;
        };
        const got = await s.broker.handle('connectTarget', [sock]).then((v) => v, (err) => err);
        // (a check not made holds one file while the connect is made, the
        // module's app folder, as any answer outside the module's folders
        // does: let go of here, as the worker does)
        assert.ok(typeof(got) === 'string' && /^unchecked#[0-9]+$/.test(got), String(got));
        await s.broker.handle('connectDone', [`/proc/self/fd/${got.slice('unchecked#'.length)}`]);
        // (the look that failed is the one answered: it ran, once, and left
        // no pin)
        assert.strictEqual(looked, 1);
        assert.strictEqual(s.broker.pins.size, 0);
      } finally {
        checked.open = open;
        await s.done();
      }
    });
  }

  it('a removal whose count fails is answered by the call that failed, naming the end that failed', async() => {
    const s = await setup('enforce');
    try {
      const at = (name) => ({host: path.join(s.dirs.data, name), virtual: `/data/${name}`});
      const failing = (e) => () => Promise.reject(Object.assign(new Error(`EACCES: permission denied, ${e.syscall || 'x'} '${e.path}'`), {code: 'EACCES', errno: -13}, e));
      const removed = [];
      const remove = async() => { removed.push(1); };
      const got = async(measure, kind, syscall, other) => s.broker.removing(at('to'), measure, remove, kind, syscall, other).then(() => null, (err) => err);
      // (a rename's other end, named as its own, by the call that failed)
      let e = await got(failing({syscall: 'lstat', path: path.join(s.dirs.data, 'from')}), 'rename', 'rename', at('from'));
      assert.ok(madeHere(e), String(e));
      assert.deepStrictEqual([e.code, e.syscall, e.path], ['EACCES', 'lstat', '/data/from']);
      // (a path under this end, as its own; no call named, the op's own)
      e = await got(failing({path: path.join(s.dirs.data, 'to', 'x')}), undefined, 'rmdir');
      assert.deepStrictEqual([e.code, e.syscall, e.path], ['EACCES', 'rmdir', '/data/to/x']);
      // (no path: this place)
      e = await got(failing({syscall: 'scandir'}), undefined, 'rm');
      assert.deepStrictEqual([e.code, e.syscall, e.path], ['EACCES', 'scandir', '/data/to']);
      // (a path under neither end: no path)
      e = await got(failing({syscall: 'lstat', path: s.dirs.out}), 'rename', 'rename', at('from'));
      assert.deepStrictEqual([e.code, e.syscall, e.path], ['EACCES', 'lstat', undefined]);
      assert.ok(!e.message.includes(s.base), e.message);
      assert.deepStrictEqual(removed, []);
    } finally { await s.done(); }
  });

  it('a path under a placed one is named as the module names it, by the host\'s own separators', () => {
    const posix = {host: '/h/d', virtual: '/data/d'};
    assert.strictEqual(virtualUnder('/h/d', posix, path.posix), '/data/d');
    assert.strictEqual(virtualUnder('/h/d/x/y', posix, path.posix), '/data/d/x/y');
    assert.strictEqual(virtualUnder('/h/d/a\\b', posix, path.posix), '/data/d/a\\b');
    assert.strictEqual(virtualUnder('/h/d/x', {host: '/h/d/', virtual: '/data/d'}, path.posix), '/data/d/x');
    assert.strictEqual(virtualUnder('/h/d/', posix, path.posix), '/data/d');
    assert.strictEqual(virtualUnder('/h/r/x', {host: '/h/r', virtual: '/'}, path.posix), '/x');
    assert.strictEqual(virtualUnder('/h/d-other/x', posix, path.posix), undefined);
    assert.strictEqual(virtualUnder('/h/d/../o', posix, path.posix), undefined);
    assert.strictEqual(virtualUnder('/h/d/x', {host: '', virtual: '/data/d'}, path.posix), undefined);
    const win = {host: 'C:\\h\\d', virtual: '/data/d'};
    assert.strictEqual(virtualUnder('C:\\h\\d', win, path.win32), '/data/d');
    assert.strictEqual(virtualUnder('C:\\h\\d\\x\\y', win, path.win32), '/data/d/x/y');
    assert.strictEqual(virtualUnder('C:\\h\\d/x', win, path.win32), '/data/d/x');
    assert.strictEqual(virtualUnder('C:\\h\\d\\x', {host: 'C:\\h\\d\\', virtual: '/data/d'}, path.win32), '/data/d/x');
    assert.strictEqual(virtualUnder('C:\\h\\d\\..\\o', win, path.win32), undefined);
    assert.strictEqual(virtualUnder('C:\\h\\dx', win, path.win32), undefined);
  });

  tmp.hooks();
});

