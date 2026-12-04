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

// outer: 'data' (the module's /data) or 'proj' (a declared rw folder);
// inner: declared inside it, with its access; missing: not made at spawn;
// sub: a rw root declared inside the inner one (subMissing: not made at
// spawn); cased: the half that runs where cases are told apart; quota: the
// module's disk quota, counted; anyVolume: runs whether cases are told
// apart or not
async function setup(ctx, mode, {outer, access = 'r', missing = false, sub = false, subMissing = false, cased = false, quota = false, anyVolume = false}) {
  const base = tmp.mkdtemp('caseless-');
  if (!anyVolume && caseless(base) === cased) { ctx.skip(); return null; }
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), proj: path.join(base, 'proj')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  dirs.inner = path.join(dirs[outer], 'vendor');
  if (!missing) {
    fs.mkdirSync(dirs.inner);
    fs.writeFileSync(path.join(dirs.inner, 'keep'), 'k');
  }
  fs.writeFileSync(path.join(dirs[outer], 'a'), 'a');
  const reports = [];
  const report = (rule, target) => reports.push(`${rule} ${target}`);
  const declared = [{path: dirs.inner, access}];
  if (sub) {
    dirs.sub = path.join(dirs.inner, 'sub');
    if (!subMissing) fs.mkdirSync(dirs.sub);
    declared.push({path: dirs.sub, access: 'rw'});
  }
  if (outer === 'proj') declared.unshift({path: dirs.proj, access: 'rw'});
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared, protectedPaths: [], mode});
  await namespace.prepare();
  assert.deepStrictEqual(namespace.refused || [], [], 'every root kept');
  const q = quota ? new Quota({maxBytes: 1e6, maxEntries: 1000, enforce: mode === 'enforce', report}) : undefined;
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota: q});
  // the module's names: the outer root by its own spelling, the inner by
  // its own and by another case
  const at = outer === 'data' ? '/data' : dirs.proj.split(path.sep).join('/');
  return {dirs, broker, reports, quota: q, own: `${at}/vendor`, other: `${at}/VENDOR`, at, done: () => broker.closeAll()};
}

const outers = WIN ? ['data'] : ['data', 'proj'];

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
    // inside /data isn't told apart from /data by name alone, so a write in it
    // by another case is taken as /data's: counted against /data's quota --
    // too much, never uncounted -- or, on Linux under enforce, refused, where
    // the opened file's own path (/proc/self/fd) is the root's, not /data's)
    const refusedThere = mode === 'enforce' && process.platform === 'linux';
    it(`where a volume gives no file ids, a write in a writable root by another case is taken as /data's: ${refusedThere ? 'refused' : "counted against /data's quota"} (${mode})`, async function() {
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
          assert.deepStrictEqual([t.quota.bytes, t.quota.entries], [500, 1], "counted against /data's quota");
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
    // cases apart a folder by another case is refused too)
    it(`a read-only root not there at spawn: a folder by another case is refused, another name isn't (${mode})`, async function() {
      const t = await setup(this, mode, {outer: 'data', missing: true, cased: true});
      if (t == null) return;
      try {
        assert.strictEqual(await call(t, 'mkdir', [t.other]), refused, 'by another case');
        assert.strictEqual(await call(t, 'mkdir', ['/data/other']), 'ok', 'another name');
        assert.deepStrictEqual(fs.readdirSync(t.dirs.data).sort(), ['a', 'other']);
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
        assert.strictEqual(await t.broker.isInnerRoot(n, at, ['VENDOR'], ['vendor']), false);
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

  tmp.hooks();
});
