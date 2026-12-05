// A root declared inside a root the module can write, on a volume that
// finds a name by any case: the inner root is the one a path lands in by
// any spelling. Placement compares the file at the inner root's depth with
// the inner root itself, so a path spelled otherwise is judged where the
// kernel puts it.
// (the first half runs where this file's temporary folder is
// case-insensitive -- the macOS and Windows legs; on Linux, a casefold
// folder bound over test/.tmp -- the second where it tells cases apart)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, identity} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['caseless-']);

const WIN = process.platform === 'win32';

// (whether a folder finds a name by another case: made, then looked for)
const caseless = (dir) => {
  const made = path.join(dir, 'Case-Probe');
  fs.writeFileSync(made, '');
  try { return fs.existsSync(path.join(dir, 'CASE-PROBE')); } finally { fs.unlinkSync(made); }
};

// (a folder as a module declares it: on Windows POSIX-absolute, naming that
// path on the runtime's current drive -- docs/security-model.md, #204)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();

// outer: 'data' (the module's /data) or 'proj' (a declared rw folder);
// inner: declared inside it, with its access; missing: not made at spawn;
// sub: a rw root declared inside the inner one (subMissing: not made at
// spawn); cased: the half that runs where cases are told apart; quota: the
// module's disk quota, counted; anyVolume: runs whether cases are told
// apart or not; name: the inner root's
async function setup(ctx, mode, {outer, access = 'r', missing = false, sub = false, subMissing = false, cased = false, quota = false, anyVolume = false, name = 'vendor'}) {
  const base = tmp.mkdtemp('caseless-');
  if (!anyVolume && caseless(base) === cased) { ctx.skip(); return null; }
  // (on Windows a declared folder is on the runtime's current drive)
  if (outer === 'proj' && !sameDrive(base)) { ctx.skip(); return null; }
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), proj: path.join(base, 'proj')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  dirs.inner = path.join(dirs[outer], name);
  if (!missing) {
    fs.mkdirSync(dirs.inner);
    fs.writeFileSync(path.join(dirs.inner, 'keep'), 'k');
  }
  fs.writeFileSync(path.join(dirs[outer], 'a'), 'a');
  const reports = [];
  const report = (rule, target) => reports.push(`${rule} ${target}`);
  // (with /data the outer root, every folder by its host path, as before)
  const as = outer === 'proj' ? declaredAs : (p) => p;
  const declared = [{path: as(dirs.inner), access}];
  if (sub) {
    dirs.sub = path.join(dirs.inner, 'sub');
    if (!subMissing) fs.mkdirSync(dirs.sub);
    declared.push({path: as(dirs.sub), access: 'rw'});
  }
  if (outer === 'proj') declared.unshift({path: declaredAs(dirs.proj), access: 'rw'});
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared, protectedPaths: [], mode});
  await namespace.prepare();
  assert.deepStrictEqual(namespace.refused || [], [], 'every root kept');
  const q = quota ? new Quota({maxBytes: 1e6, maxEntries: 1000, enforce: mode === 'enforce', report}) : undefined;
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota: q});
  // the module's names: the outer root by its own spelling, the inner by
  // its own and by another case
  const at = outer === 'data' ? '/data' : declaredAs(dirs.proj).split(path.sep).join('/');
  return {dirs, broker, reports, quota: q, own: `${at}/${name}`, other: `${at}/${name.toUpperCase()}`, at, done: () => broker.closeAll()};
}

// ('data' stands for a writable root the namespace holds roots in; a
// module can't declare a folder inside its own /data -- under
// --moduleDataPath, a protected path -- so 'proj', one declared inside
// another, is the layout a module meets)
const outers = ['data', 'proj'];

describe('fs-broker 41: a root declared inside a writable one, on a case-insensitive volume', function() {
  this.timeout(20000);

  for (const mode of ['enforce', 'audit']) {
    const refused = mode === 'enforce' ? 'EROFS' : 'EACCES';
    const rule = mode === 'enforce' ? 'readonly' : 'denied';
    for (const outer of outers) {
      it(`a write into a read-only root by another case is refused as one by its own (${outer}, ${mode})`, async function() {
        const t = await setup(this, mode, {outer});
        if (t == null) return;
        try {
          const own = await t.broker.handle('writeFile', [`${t.own}/f0`, 'x', 'w', 0o666]).then(() => 'ok', (e) => e.code);
          assert.strictEqual(own, refused, 'by its own spelling');
          const ops = [
            ['mkdir -p through a missing folder', 'mkdir', [`${t.other}/missing/x`, {recursive: true}]],
            ['mkdir', 'mkdir', [`${t.other}/m`]],
            ['writeFile', 'writeFile', [`${t.other}/f1`, 'x', 'w', 0o666]],
            ['open w', 'open', [`${t.other}/g`, 'w']],
            ['unlink', 'unlink', [`${t.other}/keep`]],
            ['rename into it', 'rename', [`${t.at}/a`, `${t.other}/a`]],
            ['symlink', 'symlink', ['keep', `${t.other}/l`]]
          ];
          for (const [label, op, args] of ops) {
            t.reports.length = 0;
            const got = await t.broker.handle(op, args).then(() => 'ok', (e) => e.code);
            assert.strictEqual(got, refused, label);
            assert.ok(t.reports.some((r) => r.startsWith(`${rule} `)), `${label}: reported ${rule} (${t.reports})`);
          }
          assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'nothing made, moved or removed in the read-only root');
          assert.ok(fs.existsSync(path.join(t.dirs[outer], 'a')), 'the file a rename would have moved stays');
        } finally { await t.done(); }
      });
    }

    it(`a writable root inside a writable one, named by another case, is still a root: busy to a rename and a removal (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'rw'});
      if (t == null) return;
      try {
        fs.unlinkSync(path.join(t.dirs.inner, 'keep'));
        for (const [op, args] of [['rename', [t.other, '/data/moved']], ['rmdir', [t.other]], ['rm', [t.other, {recursive: true}]]]) {
          const got = await t.broker.handle(op, args).then(() => 'ok', (e) => e.code);
          assert.strictEqual(got, 'EBUSY', op);
        }
        assert.ok(fs.existsSync(t.dirs.inner), 'the inner root stays where it was declared');
        // (and a write in it by another case is a write in it)
        await t.broker.handle('writeFile', [`${t.other}/w`, 'x', 'w', 0o666]);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['w']);
      } finally { await t.done(); }
    });

    it(`a writable root inside a read-only one inside /data is written by another case as by its own (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', sub: true});
      if (t == null) return;
      try {
        await t.broker.handle('writeFile', ['/data/vendor/sub/f0', 'x', 'w', 0o666]);
        await t.broker.handle('writeFile', ['/data/VENDOR/SUB/f1', 'x', 'w', 0o666]);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.sub).sort(), ['f0', 'f1']);
        const got = await t.broker.handle('rename', ['/data/VENDOR/SUB', '/data/moved']).then(() => 'ok', (e) => e.code);
        assert.strictEqual(got, 'EBUSY', 'the writable root itself, by another case');
      } finally { await t.done(); }
    });

    it(`a read-only root not there at spawn isn't made by another case (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true});
      if (t == null) return;
      try {
        for (const [op, args] of [['mkdir', [t.other]], ['mkdir', [`${t.other}/a`, {recursive: true}]]]) {
          const got = await t.broker.handle(op, args).then(() => 'ok', (e) => e.code);
          assert.strictEqual(got, refused, `${op} ${args[0]}`);
        }
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a'], 'nothing made');
      } finally { await t.done(); }
    });

    // (a default-ignorable code point in the name -- U+200B, which a
    // casefolded folder or HFS+ skips when it compares names -- is the
    // root's name too)
    it(`a read-only root not there at spawn isn't made by a name with an ignorable code point in it (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true});
      if (t == null) return;
      try {
        for (const p of ['/data/ven\u200Bdor', '/data/VEN\u200Bdor/a']) {
          const got = await t.broker.handle('mkdir', [p, {recursive: true}]).then(() => 'ok', (e) => e.code);
          assert.strictEqual(got, refused, JSON.stringify(p));
        }
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a'], 'nothing made');
      } finally { await t.done(); }
    });

    // (judged by name alone only to refuse more: never into a writable root)
    it(`a writable root not there at spawn inside a read-only one isn't made by another case (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', sub: true, subMissing: true});
      if (t == null) return;
      try {
        assert.strictEqual(await t.broker.handle('mkdir', ['/data/vendor/SUB']).then(() => 'ok', (e) => e.code), refused);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'nothing made in the read-only root');
      } finally { await t.done(); }
    });

    // (the stated limit: where a volume gives no file ids, a writable root
    // inside /data isn't told apart from /data by name alone. On Linux the
    // real path keeps the module's spelling, so a write in it by another case
    // is taken as /data's: counted against /data's quota -- too much, never
    // uncounted -- or under enforce refused, where the opened file's own path
    // (/proc/self/fd) is the root's, not /data's. On macOS and Windows the
    // native real path gives the name as it is on disk, which is the root's:
    // the write is the root's own, uncounted)
    const LINUX = process.platform === 'linux';
    const refusedThere = mode === 'enforce' && LINUX;
    it(`where a volume gives no file ids, a write in a writable root by another case is ${LINUX ? `taken as /data's: ${refusedThere ? 'refused' : "counted against /data's quota"}` : "the root's by its real path: uncounted"} (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'rw', quota: true});
      if (t == null) return;
      const saved = identity.known;
      identity.known = () => false;
      try {
        const got = await t.broker.handle('writeFile', [`${t.other}/f`, 'x'.repeat(500), 'w', 0o666]).then(() => 'ok', (e) => e.code);
        if (refusedThere) {
          assert.strictEqual(got, 'ENOENT');
          assert.ok(t.reports.some((r) => r.startsWith('escape ')), `reported (${t.reports})`);
          assert.ok(!fs.existsSync(path.join(t.dirs.inner, 'f')), 'what the open made is gone');
          assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [0, 0], 'nothing counted');
        } else {
          assert.strictEqual(got, 'ok');
          assert.ok(fs.existsSync(path.join(t.dirs.inner, 'f')), 'it landed in the writable root');
          assert.deepStrictEqual([t.quota.bytes, t.quota.entries], LINUX ? [500, 1] : [0, 0], LINUX ? "counted against /data's quota" : 'the root\'s own, uncounted');
        }
      } finally {
        identity.known = saved;
        await t.done();
      }
    });

    // (a declared folder named by its own path: another case of an inner
    // root's name reaches it through the holder as declared; the holder by
    // another spelling of its path is outside, the inner root with it)
    if (!WIN) {
      it(`a folder declared inside a declared one is reached by another case only through the holder as declared (${mode})`, async function() {
        const t = await setup(this, mode, {outer: 'proj', access: 'rw'});
        if (t == null) return;
        try {
          await t.broker.handle('writeFile', [`${t.other}/f`, 'x', 'w', 0o666]);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.inner).sort(), ['f', 'keep'], 'the inner root, by another case through the holder as declared');
          const holder = t.at.replace(/proj$/, 'PROJ');
          for (const p of [`${holder}/g`, `${holder}/vendor/h`]) {
            t.reports.length = 0;
            const got = await t.broker.handle('writeFile', [p, 'x', 'w', 0o666]).then(() => 'ok', (e) => e.code);
            assert.strictEqual(got, mode === 'enforce' ? 'ENOENT' : 'EACCES', p);
            assert.ok(t.reports.length > 0, `${p}: reported`);
          }
          // (a read there: refused, or under audit passed and reported)
          t.reports.length = 0;
          const read = await t.broker.handle('readFile', [`${holder}/a`]).then(() => 'ok', (e) => e.code);
          assert.strictEqual(read, mode === 'enforce' ? 'ENOENT' : 'ok', 'a read');
          assert.ok(t.reports.some((r) => r.startsWith('outside ')), `a read: reported outside (${t.reports})`);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.inner).sort(), ['f', 'keep']);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.proj).sort(), ['a', 'vendor']);
        } finally { await t.done(); }
      });
    }

    // (a prefix naming a root by another case names a folder beside it, in
    // the root holding it: judged and counted there)
    it(`mkdtemp with a writable root's name by another case as its prefix makes a folder in /data, counted against /data (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'rw', quota: true});
      if (t == null) return;
      try {
        const made = await t.broker.handle('mkdtemp', ['/data/VENDOR']);
        assert.match(made, /^\/data\/VENDOR.{6}$/);
        assert.ok(fs.statSync(path.join(t.dirs.data, path.basename(made))).isDirectory());
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [0, 1], "counted against /data's quota");
      } finally { await t.done(); }
    });

    for (const spelling of ['SUB', 'sub']) {
      it(`mkdtemp with a writable root's name (${spelling === 'sub' ? 'its own' : 'another case'}) as its prefix, inside a read-only root, is refused: nothing made there (${mode})`, async function() {
        // (its own spelling on any volume: the folder is made in the
        // read-only root wherever cases are told apart or not)
        const t = await setup(this, mode, {outer: 'data', access: 'r', sub: true, anyVolume: spelling === 'sub'});
        if (t == null) return;
        try {
          t.reports.length = 0;
          const got = await t.broker.handle('mkdtemp', [`${t.own}/${spelling}`]).then(() => ({code: 'ok'}), (e) => e);
          assert.strictEqual(got.code, mode === 'enforce' ? 'EROFS' : 'EACCES');
          assert.strictEqual(got.path, `${t.own}/${spelling}`, 'the error names the prefix');
          assert.ok(t.reports.some((r) => r === `${mode === 'enforce' ? 'readonly' : 'denied'} ${t.own}`), `reported where it'd be made (${t.reports})`);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.inner).sort(), ['keep', 'sub'], 'nothing made in the read-only root');
        } finally { await t.done(); }
      });
    }

    it(`mkdtemp with a read-only root's name by another case as its prefix makes a folder in /data (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'r'});
      if (t == null) return;
      try {
        const made = await t.broker.handle('mkdtemp', ['/data/VENDOR']);
        assert.match(made, /^\/data\/VENDOR.{6}$/);
        assert.ok(fs.statSync(path.join(t.dirs.data, path.basename(made))).isDirectory());
      } finally { await t.done(); }
    });

    // (a last name of "." or "..", as Node appends to it: a name in the
    // folder before it -- here the read-only root, refused there)
    it(`mkdtemp with "." or ".." after a read-only root's name is judged in that root: refused, nothing made (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'r', anyVolume: true});
      if (t == null) return;
      try {
        for (const last of ['.', '..']) {
          const got = await t.broker.handle('mkdtemp', [`${t.own}/${last}`]).then(() => ['ok'], (e) => [e.code, e.path]);
          // (named as the module gave it, the last name kept)
          assert.deepStrictEqual(got, [mode === 'enforce' ? 'EROFS' : 'EACCES', `${t.own}/${last}`], last);
        }
        // (one report: the broker says each rule and name once)
        assert.deepStrictEqual(t.reports, [`${mode === 'enforce' ? 'readonly' : 'denied'} ${t.own}`]);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'nothing made in the read-only root');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a', 'vendor'], 'nor beside it');
        // (and in a writable root, right after its own name too: made there,
        // as Node names it)
        for (const [prefix, dir] of [['/tmp/.', 'tmp'], ['/tmp/..', 'tmp'], ['/data/..', 'data']]) {
          const made = await t.broker.handle('mkdtemp', [prefix]);
          assert.ok(made.startsWith(prefix) && made.length === prefix.length + 6, `${prefix}: ${made}`);
          assert.ok(fs.statSync(path.join(t.dirs[dir], path.posix.basename(made))).isDirectory(), made);
        }
      } finally { await t.done(); }
    });

    // (a root inside another, by its own name as declared: its folder is
    // made beside it, in the root holding it, by either spelling -- the
    // outer root's own path or /data's)
    for (const outer of outers) {
      it(`mkdtemp with a nested root's own declared name makes a folder beside it, in ${outer} (${mode})`, async function() {
        const t = await setup(this, mode, {outer, access: 'r', anyVolume: true});
        if (t == null) return;
        try {
          const made = await t.broker.handle('mkdtemp', [t.own]);
          assert.ok(made.startsWith(t.own) && made.length === t.own.length + 6, made);
          assert.ok(fs.statSync(path.join(t.dirs[outer], path.posix.basename(made))).isDirectory(), made);
          assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'nothing in the nested root');
        } finally { await t.done(); }
      });
    }

    // (its own spelling, on any volume: made beside it, in /data, counted
    // there)
    it(`mkdtemp with a writable root's own name as its prefix makes a folder in /data, counted against /data (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', access: 'rw', quota: true, anyVolume: true});
      if (t == null) return;
      try {
        const made = await t.broker.handle('mkdtemp', [t.own]);
        assert.match(made, /^\/data\/vendor.{6}$/);
        assert.ok(fs.statSync(path.join(t.dirs.data, path.basename(made))).isDirectory());
        assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [0, 1], "counted against /data's quota");
      } finally { await t.done(); }
    });
  }

  tmp.hooks();
});

describe('fs-broker 41: a root declared inside a writable one, where cases are told apart', function() {
  this.timeout(20000);

  for (const mode of ['enforce', 'audit']) {
    const refused = mode === 'enforce' ? 'EROFS' : 'EACCES';
    const call = (t, op, args) => t.broker.handle(op, args).then(() => 'ok', (e) => e.code);

    it(`a folder named like a read-only root by another case is a folder of /data's own (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', cased: true});
      if (t == null) return;
      try {
        assert.strictEqual(await call(t, 'writeFile', [`${t.own}/f`, 'x', 'w', 0o666]), refused, 'the root by its own spelling');
        assert.strictEqual(await call(t, 'mkdir', [t.other]), 'ok', 'mkdir');
        assert.strictEqual(await call(t, 'writeFile', [`${t.other}/f`, 'x', 'w', 0o666]), 'ok', 'a write in it');
        assert.strictEqual(await call(t, 'rename', [t.other, '/data/moved']), 'ok', 'a rename of it: not busy');
        assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.data, 'moved')), ['f']);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'the read-only root untouched');
      } finally { await t.done(); }
    });

    // (the stated limit: an inner root that can't be read is judged by the
    // name, folded as broadly as any volume folds, so on a volume that tells
    // cases apart a folder by another case, or with an ignorable code point
    // in its name, is refused too)
    it(`a read-only root not there at spawn: a folder by another case is refused, another name isn't (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true, cased: true});
      if (t == null) return;
      try {
        assert.strictEqual(await call(t, 'mkdir', [t.other]), refused, 'by another case');
        // (and one with a default-ignorable code point in it, U+00AD or
        // U+200B, which a casefolded folder skips)
        assert.strictEqual(await call(t, 'mkdir', ['/data/ven\u00ADdor']), refused, 'with an ignorable code point');
        assert.strictEqual(await call(t, 'mkdir', ['/data/VEN\u200Bdor/a', {recursive: true}]), refused, 'with a zero-width space');
        assert.strictEqual(await call(t, 'mkdir', ['/data/other']), 'ok', 'another name');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a', 'other']);
      } finally { await t.done(); }
    });

    // ("ẞ" for "ss": lowered to "ß", which uppercases to "SS", as Linux
    // casefold folds it)
    it(`a read-only root not there at spawn: a folder with "\u1E9E" for its "ss" is refused (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true, cased: true, name: 'assets'});
      if (t == null) return;
      try {
        assert.strictEqual(await call(t, 'mkdir', ['/data/a\u1E9Eets']), refused);
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a'], 'nothing made');
      } finally { await t.done(); }
    });

    it(`where a volume gives no file ids, only a name that folds like the inner root's is judged in it (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', cased: true});
      if (t == null) return;
      // (both there: ids that can't tell them apart, so the names decide)
      fs.mkdirSync(path.join(t.dirs.data, 'VENDOR'));
      const saved = identity.known;
      identity.known = () => false;
      try {
        assert.strictEqual(await call(t, 'writeFile', ['/data/other', 'x', 'w', 0o666]), 'ok', 'another name stays in /data');
        assert.strictEqual(await call(t, 'mkdir', ['/data/elsewhere']), 'ok', 'a folder by another name');
        assert.strictEqual(await call(t, 'writeFile', [`${t.other}/f`, 'x', 'w', 0o666]), refused, 'a name that folds alike');
      } finally {
        identity.known = saved;
        await t.done();
      }
      assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep']);
      assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.data, 'VENDOR')), []);
      assert.ok(fs.existsSync(path.join(t.dirs.data, 'other')));
    });

    // (asked directly: a call's own walk stops at the file before it asks)
    it(`a present inner root isn't reached by a spelling whose look fails on the way (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', cased: true});
      if (t == null) return;
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'V'), 'a file');
        const data = t.broker.ns.roots.find((r) => r.name === 'data');
        const [n] = t.broker.innerRoots(data);
        assert.strictEqual(n.real, fs.realpathSync(t.dirs.inner));
        // a name that folds like the root's, looked up through the file
        // /data/V (ENOTDIR): whatever stopped the look, not the root
        const at = [data.real, 'V', '..', 'VENDOR'].join(path.sep);
        await assert.rejects(fs.promises.lstat(at), {code: 'ENOTDIR'});
        // (the read-only root inside the writable /data, whose names fold
        // alike: only the failed look keeps it from being reached)
        assert.strictEqual(await t.broker.isInnerRoot(n, at, ['VENDOR'], ['vendor'], data), false);
      } finally { await t.done(); }
    });
    // (asked directly: a folder there by another case, the root itself
    // missing: two names on this volume, so not the root)
    it(`a missing inner root isn't reached by a folder of another case (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true, cased: true});
      if (t == null) return;
      try {
        fs.mkdirSync(path.join(t.dirs.data, 'VENDOR'));
        const data = t.broker.ns.roots.find((r) => r.name === 'data');
        const [n] = t.broker.innerRoots(data);
        await assert.rejects(fs.promises.lstat(n.real), {code: 'ENOENT'});
        const at = [data.real, 'VENDOR'].join(path.sep);
        assert.strictEqual(await t.broker.isInnerRoot(n, at, ['VENDOR'], ['vendor'], data), false);
      } finally { await t.done(); }
    });

    // (judged by name alone only to refuse more: a writable root missing at
    // spawn inside a read-only one, or one beside a folder by another case on
    // a volume with no ids, never takes in a name that folds like its own)
    it(`a writable root inside a read-only one: a folder by another case stays in the read-only root (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', sub: true, subMissing: true, cased: true});
      if (t == null) return;
      try {
        assert.strictEqual(await call(t, 'mkdir', ['/data/vendor/SUB']), refused, 'missing at spawn');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.inner), ['keep'], 'nothing made');
      } finally { await t.done(); }
    });

    it(`where a volume gives no file ids, a writable root inside a read-only one doesn't take in a name that folds like its own (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', sub: true, cased: true});
      if (t == null) return;
      fs.mkdirSync(path.join(t.dirs.inner, 'SUB'));
      const saved = identity.known;
      identity.known = () => false;
      try {
        assert.strictEqual(await call(t, 'writeFile', ['/data/vendor/SUB/f', 'x', 'w', 0o666]), refused, 'a name that folds alike');
        assert.strictEqual(await call(t, 'writeFile', ['/data/vendor/sub/f', 'x', 'w', 0o666]), 'ok', 'the root by its own spelling');
      } finally {
        identity.known = saved;
        await t.done();
      }
      assert.deepStrictEqual(fs.readdirSync(path.join(t.dirs.inner, 'SUB')), []);
      assert.deepStrictEqual(fs.readdirSync(t.dirs.sub), ['f']);
    });
  }

  // (a win32 namespace on every OS, this machine's disk under it: a folder
  // whose namespace path holds a "\" is refused, and a last ".." can take
  // the whole prefix back to a root's own name -- refused, as one named
  // plainly is, where the folder holding that name is in no root; nothing
  // is made on the host, beside the root or in the read-only root above it.
  // The same for the inner root's name by another case or with a trailing
  // dot: on a volume that finds it by that name, the root itself, and
  // never made as a new folder in the read-only root holding it; on one
  // that doesn't, a new name in that read-only root. Declared as a module
  // declares them: on Windows without the drive letter, so the module's
  // drive-less names reach them)
  for (const mode of ['enforce', 'audit']) {
    it(`mkdtemp back to a root's own name past a folder the namespace refuses (${mode}, a win32 namespace on every OS)`, async function() {
      const base = tmp.mkdtemp('caseless-');
      if (!sameDrive(base)) return this.skip();
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), srv: path.join(base, 'srv')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      dirs.proj = path.join(dirs.srv, 'proj');
      fs.mkdirSync(dirs.proj);
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp,
        declared: [{path: declaredAs(dirs.srv), access: 'r'}, {path: declaredAs(dirs.proj), access: 'rw'}], protectedPaths: [], platform: 'win32', mode});
      await namespace.prepare();
      namespace.hostPath = path;
      assert.deepStrictEqual(namespace.refused || [], [], 'every root kept');
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/app', report: () => {}});
      const fsp = require('fs/promises');
      const mkdtemp = fsp.mkdtemp;
      const made = [];
      fsp.mkdtemp = function(p) { made.push(p); return mkdtemp.apply(this, arguments); };
      try {
        const proj = declaredAs(dirs.proj);
        const srv = declaredAs(dirs.srv);
        // (the last two as a module can give them: the worker keeps a path
        // that starts "\\" as given, and the namespace resolves it by
        // its text)
        for (const prefix of ['\\x/../../data/y\\z/..', `${proj}/y\\z/..`, `\\\\x/../..${srv}/PROJ/y\\z/..`, `\\\\x/../..${srv}/proj./y\\z/..`]) {
          const got = await broker.handle('mkdtemp', [prefix]).then((r) => `made ${r}`, (e) => e.code);
          assert.strictEqual(got, mode === 'enforce' ? 'EROFS' : 'EACCES', prefix);
        }
        assert.deepStrictEqual(made, [], 'nothing made on the host');
        assert.deepStrictEqual(fs.readdirSync(base).sort(), ['app', 'data', 'srv', 'tmp']);
        assert.deepStrictEqual(fs.readdirSync(dirs.srv), ['proj']);
      } finally {
        fsp.mkdtemp = mkdtemp;
        await broker.closeAll();
      }
    });
  }

  // (the control: in a POSIX namespace, mkdtemp in a writable root inside a
  // read-only one, by a prefix there, by the root itself with a trailing
  // separator, or relative to the cwd in /data, makes its folder where the
  // prefix puts it: refused only where the folder holding the prefix is in
  // no root)
  for (const mode of ['enforce', 'audit']) {
    it(`mkdtemp in a writable root inside a read-only one makes its folder there (${mode}, a POSIX namespace)`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the win32 namespace's case above)
      const base = fs.realpathSync(tmp.mkdtemp('caseless-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), srv: path.join(base, 'srv')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      dirs.proj = path.join(dirs.srv, 'proj');
      fs.mkdirSync(dirs.proj);
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: dirs.srv, access: 'r'}, {path: dirs.proj, access: 'rw'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/data', report: (r, v) => reports.push(`${r} ${v}`)});
      try {
        const got = [];
        for (const prefix of [`${dirs.proj}/job-`, `${dirs.proj}/`, 'job-']) got.push(await broker.handle('mkdtemp', [prefix]).then(() => 'made', (e) => e.code));
        assert.deepStrictEqual({got, reports}, {got: ['made', 'made', 'made'], reports: []});
        assert.strictEqual(fs.readdirSync(dirs.proj).length, 2, 'two made in the writable root');
        assert.deepStrictEqual(fs.readdirSync(dirs.srv), ['proj'], 'none in the read-only root');
        assert.ok(fs.readdirSync(dirs.data).every((n) => n.startsWith('job-')) && fs.readdirSync(dirs.data).length === 1, 'one in /data');
      } finally { await broker.closeAll(); }
    });
  }

  // (an inner root no longer at its real path -- its parent moved and an
  // operator's link put in its place -- is never looked at
  // through that link: what is or isn't at the link's target can't change
  // an answer. A missing name, on a volume with no file ids, where names
  // decide; and a folder the module made by the name, before the move,
  // with file ids, which would decide were the link's target compared)
  for (const [mode, present] of [['enforce', false], ['audit', false], ['enforce', true], ['audit', true]]) {
    it(`an inner root whose real path now leads elsewhere: the answer is the same whatever is there (${mode}, ${present ? 'a folder by its name there, file ids' : 'no file ids'})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const answers = [];
      for (const there of [true, false]) {
        const base = fs.realpathSync(tmp.mkdtemp('caseless-'));
        if (caseless(base)) return this.skip(); // (proj/SUB beside proj/sub: a volume that tells cases apart)
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), out: path.join(base, 'outside'), proj: path.join(base, 'proj')};
        Object.values(dirs).forEach((d) => fs.mkdirSync(d));
        const inner = path.join(dirs.proj, 'sub', 'inner');
        fs.mkdirSync(inner, {recursive: true});
        const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
          declared: [{path: dirs.proj, access: 'rw'}, {path: inner, access: 'r'}], protectedPaths: []});
        await namespace.prepare();
        const reports = [];
        const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (r, v) => reports.push(`${r} ${v.replace(dirs.proj.split(path.sep).join('/'), '<proj>')}`)});
        const saved = identity.known;
        try {
          // (made while the inner root is in place: a folder of /proj's own)
          if (present) {
            for (const p of [`${dirs.proj}/SUB`, `${dirs.proj}/SUB/inner`]) {
              assert.strictEqual(await broker.handle('mkdir', [p]).then(() => 'ok', (e) => e.code), 'ok', `made while the root is in place: ${p}`);
            }
          }
          fs.mkdirSync(path.join(dirs.out, 'dir', there ? 'inner' : 'else'), {recursive: true});
          fs.symlinkSync(path.join(dirs.out, 'dir'), path.join(dirs.proj, 'hl'), 'dir');
          // (the inner root's parent moved away and the link put in its
          // place -- by the host: the module's own rename of a folder on the
          // way is busy, test/fs-broker/48 -- and a folder by another case
          // made beside it by the module)
          fs.renameSync(path.join(dirs.proj, 'sub'), path.join(dirs.proj, 'sub-moved'));
          fs.renameSync(path.join(dirs.proj, 'hl'), path.join(dirs.proj, 'sub'));
          if (!present) await broker.handle('mkdir', [`${dirs.proj}/SUB`]);
          assert.ok(fs.lstatSync(path.join(dirs.proj, 'sub')).isSymbolicLink(), 'a link where the parent was');
          assert.ok(fs.statSync(path.join(dirs.proj, 'SUB')).isDirectory(), 'the folder by another case');
          reports.length = 0;
          if (!present) identity.known = () => false;
          const got = await (present ? broker.handle('writeFile', [`${dirs.proj}/SUB/inner/f`, 'x', 'w', 0o666])
            : broker.handle('mkdir', [`${dirs.proj}/SUB/inner`])).then(() => 'made', (e) => e.code);
          answers.push(`${got} ${reports.join(', ')}`);
        } finally {
          identity.known = saved;
          await broker.closeAll();
        }
      }
      assert.strictEqual(answers[0], answers[1], `with the name there: ${answers[0]}; without: ${answers[1]}`);
      // (judged in the read-only root by its folded name, never past it)
      const asked = present ? '<proj>/SUB/inner/f' : '<proj>/SUB/inner';
      assert.strictEqual(answers[0], mode === 'enforce' ? `EROFS readonly ${asked}` : `EACCES denied ${asked}`);
    });
  }

  // (a root Node's permission model refuses to look at itself -- nodejs/
  // node#66812, its realpath answering ERR_ACCESS_DENIED, stubbed here as
  // test 10 can't reach it: a directory inside another grant is no grant of
  // its own -- is in place only where no writable root holds its parent.
  // mkdtemp right in it, with or without a trailing separator: inside a
  // writable root, refused as outside (under audit reported), nothing made;
  // inside a read-only one, made by its real path from spawn)
  for (const [outerAccess, mode] of [['rw', 'enforce'], ['rw', 'audit'], ['r', 'enforce'], ['r', 'audit']]) {
    it(`mkdtemp right in a root Node refuses to look at, inside a${outerAccess === 'rw' ? ' writable' : ' read-only'} root (${mode})`, async function() {
      if (WIN) return this.skip(); // (declared folders by their drive-letter paths: the namespace's Windows cases)
      const base = fs.realpathSync(tmp.mkdtemp('caseless-'));
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), w: path.join(base, 'w')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      const inner = path.join(dirs.w, 'inner');
      fs.mkdirSync(inner);
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
        declared: [{path: dirs.w, access: outerAccess}, {path: inner, access: 'rw'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (r, v) => reports.push(`${r} ${v.replace(inner, '<inner>')}`)});
      const fsp = require('fs/promises');
      const realpath = fsp.realpath;
      fsp.realpath = function(p) {
        if (p === inner) return Promise.reject(Object.assign(new Error(`Access to this API has been restricted: ${p}`), {code: 'ERR_ACCESS_DENIED'}));
        return realpath.apply(this, arguments);
      };
      try {
        const got = [];
        for (const prefix of [`${inner}/job-`, `${inner}/`]) got.push(await broker.handle('mkdtemp', [prefix]).then(() => 'ok', (e) => e.code));
        if (outerAccess === 'rw') {
          // (under audit an outside write is reported and never made)
          assert.deepStrictEqual({got, reports}, mode === 'enforce' ?
            {got: ['ENOENT', 'ENOENT'], reports: ['escape <inner>']} :
            {got: ['EACCES', 'EACCES'], reports: ['escape <inner>', 'denied <inner>']});
          assert.deepStrictEqual(fs.readdirSync(inner), []);
        } else {
          assert.deepStrictEqual({got, reports}, {got: ['ok', 'ok'], reports: []});
          assert.strictEqual(fs.readdirSync(inner).length, 2);
        }
      } finally {
        fsp.realpath = realpath;
        await broker.closeAll();
      }
    });
  }

  tmp.hooks();
});
