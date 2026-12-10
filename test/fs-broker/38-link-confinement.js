// A file broker that never lets
// a link take a module past its roots, nor tells it what is out there.
// - F1: a hard link's source that is a symbolic link is refused (EPERM) on
//   every platform: macOS link(2) and Windows CreateHardLinkW follow a link
//   in its last component, so the new name would be its target's.
// - F2: an open's numeric flags hold only the bits a string flag maps to; any
//   other is EINVAL (Windows maps 0x40 to delete-on-close, 0x10000000 to an
//   exclusive lock: judged by POSIX bits alone they passed as a read), as are
//   O_DIRECTORY with O_CREAT and a string that is no flag's name.
// - F5: under enforce an exclusive create at any link leaf answers EEXIST,
//   whether its target exists or not, and the module's own O_NOFOLLOW ELOOP
//   (ENOTDIR with O_DIRECTORY, as Linux's and macOS's kernels answer there);
//   a write at a dangling link in a root it can't write answers ENOENT, as one
//   at a link that leaves the root; a copy judges each end's link before
//   anything of the other end, the quota or the source's open answers.
//   Each exists/missing pair is alike in code, syscall, path, dest and
//   message (alike).
// - F6: for the broker's own checks, two identities are the same file only
//   when both are known: bigint dev and ino, the ino not 0; every call site
//   asks that check (a stub of it is seen at each).
// - F7: the following check's identity is the resolved path's own, never a
//   link that appeared there; truncate goes through a checked descriptor.
// - The kernel's real path decides (fsp.realpath is libuv's, as
//   fs.realpathSync.native): a link whose JS resolution stays in the root
//   but whose real path leaves it is outside.
// Each case runs under both modes: enforce refuses; audit answers as its
// rule says (reads outside pass, no write leaves the module's own area) and
// reports what enforce would refuse.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, OPS, flagsAllowed, MAX_FDS, sameKnownFile: sameFile, differentKnownFile: differentFile, identity} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['broker-links-']);

const POSIX = process.platform !== 'win32';

async function setup(mode = 'enforce', quota) {
  const base = tmp.mkdtemp('broker-links-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), out: path.join(base, 'outside')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  fs.writeFileSync(path.join(dirs.out, 'there'), 'outside the roots');
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', quota, report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {base, dirs, broker, reports, done: () => broker.closeAll()};
}
const code = (c) => (e) => e.code === c;

describe('fs-broker 38: links never take a module past its roots', function() {
  this.timeout(60000);
  const MODES = ['enforce', 'audit'];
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
  // Each leaf's answer code, the answers asserted alike in shape: code,
  // syscall, path, dest and message, each leaf's own name read as <leaf>
  // (an exists/missing pair that differs in any of them tells which it is)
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

  for (const mode of MODES) {
    it(`F1 (${mode}): a hard link's source that is a symbolic link is refused and reported, on every platform`, async function() {
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'secrets.env'))) return;
        await assert.rejects(t.broker.handle('link', ['/data/secrets.env', '/data/s2']), code('EPERM'));
        assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 's2')), false, 'no second name made');
        assert.ok(t.reports.includes('link-source /data/secrets.env'), t.reports.join(', '));
        // (a plain file is linked as before)
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
        await t.broker.handle('link', ['/data/f', '/data/g']);
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'own');
      } finally { await t.done(); }
    });

    it(`F1 (${mode}): a hard link's source that can't be looked at is refused as it answered, never linked unjudged`, async function() {
      if (process.platform !== 'linux') return this.skip(); // (Linux's link(2) names a symbolic link itself: unjudged, it was linked)
      const t = await setup(mode);
      const saved = fsp.lstat;
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'lnk'))) return;
        const at = path.join(t.dirs.data, 'lnk');
        fsp.lstat = async(p, o) => {
          if (p === at) throw Object.assign(new Error('EIO: staged'), {code: 'EIO'});
          return saved(p, o);
        };
        await assert.rejects(t.broker.handle('link', ['/data/lnk', '/data/l2']), (e) => e.code === 'EIO' && e.path === '/data/lnk');
        assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'l2')), false, 'no second name made');
      } finally {
        fsp.lstat = saved;
        await t.done();
      }
    });

    it(`F1 (${mode}): a hard link's source under a folder link out answers alike whatever is out there`, async function() {
      if (!POSIX) return this.skip(); // (a path through a file: POSIX's ENOTDIR)
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.out, 'file'), 'f');
        if (!linkOrSkip(this, path.join(t.dirs.out, 'file', 'sub'), path.join(t.dirs.data, 'via-file'), 'dir')) return;
        fs.symlinkSync(path.join(t.dirs.out, 'nothing', 'sub'), path.join(t.dirs.data, 'via-nothing'), 'dir');
        // (a source that fails to resolve outside answers as one that leads
        // outside, whatever is out there: ENOENT under enforce, EACCES under
        // audit, a source outside its area, before the destination's answer
        // -- test 39)
        const got = await alike(['/data/via-file/x', '/data/via-nothing/x'], (from) => t.broker.handle('link', [from, '/app/y']));
        assert.deepStrictEqual(got, Array(2).fill(mode === 'enforce' ? 'ENOENT' : 'EACCES'));
      } finally { await t.done(); }
    });

    it(`F2 (${mode}): an open's numeric flags with a bit no string flag maps to is EINVAL and reported; the POSIX read bits pass`, async () => {
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
        const unknown = POSIX ? 0x40000000 : 0x40;
        await assert.rejects(t.broker.handle('open', ['/data/f', unknown]), code('EINVAL'));
        assert.ok(fs.existsSync(path.join(t.dirs.data, 'f')), 'the file is still there');
        assert.ok(t.reports.includes(`flags 0x${unknown.toString(16)} /data/f`), t.reports.join(', '));
        // (and through readFile, which opens as open does)
        await assert.rejects(t.broker.handle('readFile', ['/data/f', unknown]), code('EINVAL'));
        if (POSIX) {
          const c = fs.constants;
          for (const flags of [c.O_RDONLY | c.O_NONBLOCK, c.O_RDONLY | c.O_NOCTTY]) {
            const fd = await t.broker.handle('open', ['/data/f', flags]);
            await t.broker.handle('close', [fd]);
          }
          const dir = await t.broker.handle('open', ['/data', c.O_RDONLY | c.O_DIRECTORY]);
          await t.broker.handle('close', [dir]);
        }
      } finally { await t.done(); }
    });

    it(`F5 (${mode}): an exclusive create at any link leaf answers EEXIST; a write at a link in a read-only root answers alike whether its target exists`, async function() {
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'to-there'))) return;
        fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.data, 'to-missing'));
        fs.symlinkSync(path.join(t.dirs.out, 'there'), path.join(t.dirs.app, 'to-there'));
        fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.app, 'to-missing'));
        assert.deepStrictEqual(await alike(['/data/to-there', '/data/to-missing'], (leaf) => t.broker.handle('open', [leaf, 'wx'])), ['EEXIST', 'EEXIST']);
        // (the exclusive copy's answer is the same for both: EEXIST at the leaf)
        fs.writeFileSync(path.join(t.dirs.data, 'src'), 'own');
        const answers = await alike(['/data/to-there', '/data/to-missing'], (leaf) => t.broker.handle('copyFile', ['/data/src', leaf, fs.constants.COPYFILE_EXCL]));
        assert.deepStrictEqual(answers, ['EEXIST', 'EEXIST']);
        // (a write in /app: one answer whether the target exists -- ENOENT
        // under enforce, as a link leaving the root; EACCES under audit, as
        // any write in /app -- and reported)
        const ro = await alike(['/app/to-there', '/app/to-missing'], (leaf) => t.broker.handle('open', [leaf, 'w']));
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        assert.deepStrictEqual(ro, [refused, refused]);
        const said = mode === 'enforce' ? ['escape /app/to-there', 'link-dangling ENOENT /app/to-missing'] : ['denied /app/to-there', 'denied /app/to-missing'];
        for (const r of said) assert.ok(t.reports.includes(r), `${r}: ${t.reports.join(', ')}`);
        assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'missing')), false, 'nothing made outside');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
      } finally { await t.done(); }
    });

    it(`F5, a guard (${mode}): the leaf check never looks past a directory link out: an exclusive create there answers as before, alike whether the name out there is a link`, async function() {
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, t.dirs.out, path.join(t.dirs.data, 'd'), 'dir')) return;
        fs.symlinkSync(path.join(t.dirs.out, 'there'), path.join(t.dirs.out, 'is-link'));
        fs.writeFileSync(path.join(t.dirs.data, 'src'), 'own');
        for (const [op, args] of [['open', (leaf) => [leaf, 'wx']], ['copyFile', (leaf) => ['/data/src', leaf, fs.constants.COPYFILE_EXCL]]]) {
          const answers = await alike(['/data/d/is-link', '/data/d/is-nothing'], (leaf) => t.broker.handle(op, args(leaf)));
          assert.notStrictEqual(answers[0], 'ok', op);
        }
        assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'is-nothing')), false, 'nothing made outside');
        // (and reported: past the root under enforce, a write outside under audit)
        const said = mode === 'enforce' ? 'escape' : 'denied';
        for (const leaf of ['/data/d/is-link', '/data/d/is-nothing']) assert.ok(t.reports.includes(`${said} ${leaf}`), `${leaf}: ${t.reports.join(', ')}`);
      } finally { await t.done(); }
    });

    it(`F5 (${mode}): the module's own O_NOFOLLOW at a link out answers ELOOP whether its target exists, in /data and in /app (with O_DIRECTORY as the kernel answers); audit reports`, async function() {
      if (fs.constants.O_NOFOLLOW === undefined) return this.skip(); // (Windows has none)
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'to-there'))) return;
        fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.data, 'to-missing'));
        fs.symlinkSync(path.join(t.dirs.out, 'there'), path.join(t.dirs.app, 'to-there'));
        fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.app, 'to-missing'));
        fs.writeFileSync(path.join(t.dirs.data, 'own'), 'own');
        fs.symlinkSync(path.join(t.dirs.data, 'own'), path.join(t.dirs.data, 'to-own'));
        const c = fs.constants;
        const leaves = ['/data/to-there', '/data/to-missing', '/app/to-there', '/app/to-missing'];
        // (O_DIRECTORY too: what the kernel itself answers at a link, asked
        // natively here -- ENOTDIR on Linux and macOS -- for a link out and one
        // in the root)
        const dirFlags = c.O_RDONLY | c.O_NOFOLLOW | c.O_DIRECTORY;
        const kernel = await answer(fsp.open(path.join(t.dirs.data, 'to-own'), dirFlags));
        assert.notStrictEqual(kernel, 'ok');
        if (process.platform === 'linux' || process.platform === 'darwin') assert.strictEqual(kernel, 'ENOTDIR');
        // (with O_EXCL too: EEXIST, the kernel's answer to an exclusive create at a link)
        for (const [flags, want] of [[c.O_RDONLY | c.O_NOFOLLOW, 'ELOOP'], [c.O_WRONLY | c.O_NOFOLLOW, 'ELOOP'],
          [c.O_WRONLY | c.O_CREAT | c.O_NOFOLLOW, 'ELOOP'], [c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 'EEXIST'],
          [dirFlags, kernel]]) {
          const got = await alike(leaves, (leaf) => t.broker.handle('open', [leaf, flags]));
          assert.deepStrictEqual(got, Array(leaves.length).fill(want), `0x${flags.toString(16)}`);
          assert.strictEqual(await answer(t.broker.handle('open', ['/data/to-own', flags])), want, `0x${flags.toString(16)}, a link in the root`);
        }
        assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'missing')), false, 'nothing made outside');
        assert.strictEqual(t.broker.fds.size, 0);
        // (audit loads and reports: answered before the link is resolved, a
        // write is still reported as place reports it -- a write in /app, or
        // out, denied; a link out, escape)
        if (mode === 'audit') {
          for (const r of ['escape /data/to-there', 'denied /data/to-there', 'escape /app/to-there', 'denied /app/to-there', 'denied /app/to-missing']) {
            assert.ok(t.reports.includes(r), `${r}: ${t.reports.join(', ')}`);
          }
        }
      } finally { await t.done(); }
    });

    it(`F5 (${mode}): truncate and chmod at a link in /app answer alike whether its target exists`, async function() {
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.app, 'to-there'))) return;
        fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.app, 'to-missing'));
        const before = fs.statSync(path.join(t.dirs.out, 'there')).mode;
        const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';
        for (const [op, args] of [['truncate', (leaf) => [leaf, 0]], ['chmod', (leaf) => [leaf, 0o600]]]) {
          const got = await alike(['/app/to-there', '/app/to-missing'], (leaf) => t.broker.handle(op, args(leaf)));
          assert.deepStrictEqual(got, [refused, refused], op);
        }
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.strictEqual(fs.statSync(path.join(t.dirs.out, 'there')).mode, before);
        assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'missing')), false, 'nothing made outside');
      } finally { await t.done(); }
    });

    it(`F2 (${mode}): O_NOATIME and O_DIRECT reach a real open; O_DIRECTORY with O_CREAT, and a string that is no flag's name, are EINVAL`, async () => {
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
        const c = fs.constants;
        if (process.platform === 'linux') {
          const fd = await t.broker.handle('open', ['/data/f', c.O_RDONLY | c.O_NOATIME]);
          await t.broker.handle('close', [fd]);
          // (the kernel's own answer: a volume without direct I/O says EINVAL
          // itself, unreported; never the broker's refusal)
          const direct = await t.broker.handle('open', ['/data/f', c.O_RDONLY | c.O_DIRECT])
            .then(async(d) => { await t.broker.handle('close', [d]); return 'ok'; }, (e) => e.code);
          assert.ok(direct === 'ok' || direct === 'EINVAL', direct);
          assert.ok(!t.reports.some((r) => r.startsWith('flags ')), t.reports.join(', '));
        }
        if (typeof(c.O_DIRECTORY) === 'number') {
          const flags = c.O_RDONLY | c.O_DIRECTORY | c.O_CREAT;
          await assert.rejects(t.broker.handle('open', ['/data/d', flags]), code('EINVAL'));
          assert.ok(t.reports.includes(`flags 0x${flags.toString(16)} /data/d`), t.reports.join(', '));
          assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'd')), false, 'nothing made');
        }
        for (const name of ['constructor', 'toString', '__proto__']) await assert.rejects(t.broker.handle('open', ['/data/f', name]), code('EINVAL'), name);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    it(`truncate (${mode}): a write-only file is cut, and with every descriptor of the module's taken`, async () => {
      const t = await setup(mode);
      const held = [];
      try {
        const f = path.join(t.dirs.data, 'f');
        fs.writeFileSync(f, '0123456789');
        if (POSIX && process.getuid() !== 0) {
          const wo = path.join(t.dirs.data, 'wo');
          fs.writeFileSync(wo, '0123456789');
          fs.chmodSync(wo, 0o200);
          await t.broker.handle('truncate', ['/data/wo', 2]);
          fs.chmodSync(wo, 0o600);
          assert.strictEqual(fs.readFileSync(wo, 'utf8'), '01');
        }
        for (let i = 0; i < MAX_FDS; i++) held.push(await t.broker.handle('open', ['/data/f', 'r']));
        await assert.rejects(t.broker.handle('open', ['/data/f', 'r']), code('EMFILE'));
        // (an open takes three arguments; a fourth is answered EINVAL: fs-broker 58)
        await assert.rejects(t.broker.handle('open', ['/data/f', 'r', undefined, 'internal']), code('EINVAL'));
        await t.broker.handle('truncate', ['/data/f', 4]);
        assert.strictEqual(fs.readFileSync(f, 'utf8'), '0123');
        // (its descriptor closed on every path: a cut, a cut that fails, a
        // file that isn't there, a directory)
        const fds = t.broker.fds.size;
        await t.broker.handle('truncate', ['/data/f', 2]);
        const cut = OPS.ftruncate.run;
        OPS.ftruncate.run = async () => { throw Object.assign(new Error('EIO: staged'), {code: 'EIO'}); };
        try {
          // (its error with the virtual path, as a path's truncate answered)
          await assert.rejects(t.broker.handle('truncate', ['/data/f', 0]), (e) => e.code === 'EIO' && e.path === '/data/f' && e.syscall === 'open');
        } finally { OPS.ftruncate.run = cut; }
        assert.strictEqual(fs.readFileSync(f, 'utf8'), '01', 'not cut');
        await assert.rejects(t.broker.handle('truncate', ['/data/none', 0]), code('ENOENT'));
        await assert.rejects(t.broker.handle('truncate', ['/data', 0]), code('EISDIR'));
        assert.strictEqual(t.broker.fds.size, fds, 'no descriptor left behind');
      } finally {
        for (const fd of held) await t.broker.handle('close', [fd]).catch(() => {});
        await t.done();
      }
    });

    it(`truncate (${mode}): its descriptor is the broker's own: a module's close or write of a number near the next is EBADF meanwhile`, async () => {
      const t = await setup(mode);
      const cut = OPS.ftruncate.run;
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'f'), '0123456789');
        const guesses = [];
        OPS.ftruncate.run = async function(args) {
          const n = this.nextFd;
          for (const g of [n - 1, n, n + 1]) {
            guesses.push(await answer(this.handle('close', [g])));
            guesses.push(await answer(this.handle('write', [g, 'X'])));
          }
          return cut.call(this, args);
        };
        await t.broker.handle('truncate', ['/data/f', 4]);
        assert.deepStrictEqual(guesses, Array(6).fill('EBADF'));
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), '0123');
      } finally {
        OPS.ftruncate.run = cut;
        await t.done();
      }
    });

    it(`F1/F5 (${mode}): a link source outside, and an exclusive create at a link in /app, are refused as before (audit: EACCES, denied)`, async function() {
      if (!POSIX) return this.skip(); // (an outside source named by its host path: POSIX)
      const t = await setup(mode);
      try {
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.out, 'lnk'))) return;
        fs.symlinkSync(path.join(t.dirs.out, 'there'), path.join(t.dirs.app, 'lnk'));
        const outside = path.join(t.dirs.out, 'lnk');
        const linked = await answer(t.broker.handle('link', [outside, '/data/x']));
        const excl = await answer(t.broker.handle('open', ['/app/lnk', 'wx']));
        assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'x')), false, 'no second name made');
        if (mode === 'audit') {
          assert.deepStrictEqual([linked, excl], ['EACCES', 'EACCES']);
          for (const r of [`denied ${outside}`, 'denied /app/lnk']) assert.ok(t.reports.includes(r), `${r}: ${t.reports.join(', ')}`);
          assert.ok(!t.reports.some((r) => r.startsWith('link-source ')), t.reports.join(', '));
        } else {
          assert.deepStrictEqual([linked, excl], ['ENOENT', 'ENOENT']);
        }
      } finally { await t.done(); }
    });

    it(`F7 (${mode}): a link that appears at the resolved path is never the file judged`, async function() {
      if (!POSIX) return this.skip(); // (the race is staged with a symlink and a stub)
      const t = await setup(mode);
      const saved = fsp.realpath;
      try {
        // (an in-root link, followed: realpath answers its target's path, which
        // by the following check is a link out -- staged by the stub)
        fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
        fs.symlinkSync(path.join(t.dirs.data, 'f'), path.join(t.dirs.data, 'inlink'));
        fs.symlinkSync(path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'swapped'));
        assert.strictEqual((await t.broker.handle('stat', ['/data/inlink'])).fields.size, 3, 'followed in the root');
        fsp.realpath = async (p, o) => (String(p).endsWith(`${path.sep}inlink`) ? path.join(t.dirs.data, 'swapped') : saved(p, o));
        await assert.rejects(t.broker.handle('stat', ['/data/inlink']), code('ENOENT'));
        assert.ok(t.reports.includes('link-appeared /data/inlink'), t.reports.join(', '));
      } finally {
        fsp.realpath = saved;
        await t.done();
      }
    });

    it(`F7 (${mode}): truncate goes through a checked descriptor: an outward file is never cut`, async function() {
      const t = await setup(mode);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'f'), '0123456789');
        await t.broker.handle('truncate', ['/data/f', 4]);
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'f'), 'utf8'), '0123');
        if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'out-link'))) return;
        // (ENOENT under enforce, as a link leaving the root; EACCES under
        // audit, a write that leaves the module's own area)
        await assert.rejects(t.broker.handle('truncate', ['/data/out-link', 0]), code(mode === 'enforce' ? 'ENOENT' : 'EACCES'));
        assert.ok(t.reports.includes(mode === 'enforce' ? 'escape /data/out-link' : 'denied /data/out-link'), t.reports.join(', '));
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        // (a hook between the check and the cut swaps the name for a link out:
        // the open passes O_NOFOLLOW and refuses it, as any open that writes,
        // under audit as under enforce -- test 43; Windows has none, and the
        // checks after the open refuse what it reached)
        let swapped = false;
        t.broker.hooks.afterCheck = async (syscall, host) => {
          if (swapped || !String(host).endsWith(`${path.sep}g`)) return;
          swapped = true;
          fs.rmSync(host);
          fs.symlinkSync(path.join(t.dirs.out, 'there'), host);
        };
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        await assert.rejects(t.broker.handle('truncate', ['/data/g', 0]), code('ENOENT'));
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots', 'the outside file is uncut');
        // (where the system has an O_NOFOLLOW the open refuses the link,
        // reported link-appeared; Windows has none, so the open follows it
        // and the checks after the open refuse what it reached, reported
        // escape -- openNoting. That assumes the temp folder's volume gives
        // file ids, as NTFS does: on one that doesn't, audit's look at the
        // name reports link-appeared instead -- test 43)
        assert.ok(t.reports.includes(fs.constants.O_NOFOLLOW !== undefined ? 'link-appeared /data/g' : 'escape /data/g'), t.reports.join(', '));
      } finally { await t.done(); }
    });

    it(`the kernel's real path decides (${mode}): x -> ".", y -> "x/.." leaves /data, though JS before Node 26.14 resolves it inside`, async function() {
      if (!POSIX) return this.skip(); // (relative links to "." and "..": staged on POSIX)
      const t = await setup(mode);
      try {
        fs.symlinkSync('.', path.join(t.dirs.data, 'x'));
        fs.symlinkSync('x/..', path.join(t.dirs.data, 'y'));
        // (the kernel leaves /data; JS stays in it, but from Node 26.14, where
        // JS resolves a ".." after a link from the path walked to it, as the
        // kernel does)
        const js = fs.realpathSync(path.join(t.dirs.data, 'y'));
        if (js !== fs.realpathSync.native(t.base)) assert.strictEqual(js, fs.realpathSync.native(t.dirs.data));
        assert.strictEqual(fs.realpathSync.native(path.join(t.dirs.data, 'y')), fs.realpathSync.native(t.base));
        const got = await answer(t.broker.handle('readdir', ['/data/y']));
        assert.strictEqual(got, mode === 'enforce' ? 'ENOENT' : 'ok');
        assert.ok(t.reports.includes('escape /data/y'), t.reports.join(', '));
      } finally { await t.done(); }
    });
  }

  it('off: an open\'s numeric flags pass as given, unreported (off decides nothing about files)', async function() {
    if (process.platform !== 'linux') return this.skip(); // (a bit Linux's open ignores)
    const t = await setup('off');
    try {
      fs.writeFileSync(path.join(t.dirs.data, 'f'), 'own');
      const fd = await t.broker.handle('open', ['/data/f', fs.constants.O_RDONLY | 0x40000000]);
      await t.broker.handle('close', [fd]);
      assert.ok(!t.reports.some((r) => r.startsWith('flags ')), t.reports.join(', '));
    } finally { await t.done(); }
  });

  it('F2: flagsAllowed by a platform\'s own table (Windows\' on every OS, and this host\'s)', () => {
    // (libuv's Windows values: UV_FS_O_*; Windows has no O_NONBLOCK,
    // O_DIRECTORY, O_NOATIME, O_NOCTTY or O_DIRECT)
    const win = {O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_APPEND: 0x8, O_CREAT: 0x100, O_TRUNC: 0x200, O_EXCL: 0x400, O_SYNC: 0x08000000, O_DSYNC: 0x04000000,
      UV_FS_O_FILEMAP: 0x20000000, UV_FS_O_TEMPORARY: 0x40, UV_FS_O_SHORT_LIVED: 0x1000, UV_FS_O_EXLOCK: 0x10000000, UV_FS_O_RANDOM: 0x10, UV_FS_O_SEQUENTIAL: 0x20};
    for (const bad of [0x40, 0x10000000, 0x1000, 0x10, 0x20, 0x40 | 0x2]) assert.strictEqual(flagsAllowed(bad, win), false, `0x${bad.toString(16)}`);
    for (const good of [0, 1, 2, 0x100 | 0x200 | 0x1, 0x100 | 0x400 | 0x1, 0x8 | 0x100 | 0x1, 0x08000000 | 0x2, 0x20000000]) assert.strictEqual(flagsAllowed(good, win), true, `0x${good.toString(16)}`);
    // (Linux's: the read bits pass; O_TMPFILE's own bit does not)
    const linux = {O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 0x40, O_EXCL: 0x80, O_NOCTTY: 0x100, O_TRUNC: 0x200, O_APPEND: 0x400, O_NONBLOCK: 0x800,
      O_DSYNC: 0x1000, O_DIRECT: 0x4000, O_DIRECTORY: 0x10000, O_NOFOLLOW: 0x20000, O_NOATIME: 0x40000, O_SYNC: 0x101000};
    for (const good of [0x800, 0x10000, 0x40000, 0x4000, 0x100, 0x20000 | 0x2]) assert.strictEqual(flagsAllowed(good, linux), true, `0x${good.toString(16)}`);
    for (const bad of [0x400000 | 0x10000 | 0x2, 0x80000, 0x200000, 0x10000 | 0x40, 0x10000 | 0x40 | 0x2]) assert.strictEqual(flagsAllowed(bad, linux), false, `0x${bad.toString(16)}`);
    // (this host's own: every string flag passes)
    const c = fs.constants;
    for (const good of [c.O_RDONLY, c.O_WRONLY | c.O_CREAT | c.O_TRUNC, c.O_RDWR | c.O_APPEND | c.O_CREAT, c.O_WRONLY | c.O_CREAT | c.O_EXCL]) assert.strictEqual(flagsAllowed(good, c), true);
  });

  it('F6: for the broker\'s checks, two identities are one file only when both are known (bigint dev and ino, ino not 0 or all ones)', () => {
    assert.strictEqual(sameFile({}, {}), false);
    assert.strictEqual(sameFile({dev: 0n, ino: 0n}, {dev: 0n, ino: 0n}), false);
    assert.strictEqual(sameFile({dev: 1, ino: 5}, {dev: 1, ino: 5}), false, 'Numbers: not exact');
    assert.strictEqual(sameFile({dev: 1n, ino: 5n}, {dev: 1n, ino: 5n}), true);
    assert.strictEqual(sameFile({dev: 1n, ino: 5n}, {dev: 1n, ino: 6n}), false);
    // (different when both are known and differ, when one is known and the
    // other not on the same device, or on two devices whatever the ids; cannot
    // tell, both unknown on one device, is neither)
    assert.strictEqual(differentFile({dev: 1n, ino: 5n}, {dev: 1n, ino: 6n}), true);
    assert.strictEqual(differentFile({dev: 1n, ino: 5n}, {dev: 1n, ino: 5n}), false);
    assert.strictEqual(differentFile({}, {dev: 1n, ino: 5n}), false);
    assert.strictEqual(differentFile({dev: 0n, ino: 0n}, {dev: 1n, ino: 5n}), true, 'ino 0 on another device: two files');
    assert.strictEqual(differentFile({dev: 0n, ino: -1n}, {dev: 1n, ino: 5n}), true, 'ino all ones on another device: two files');
    assert.strictEqual(differentFile({dev: 0n, ino: 0n}, {dev: 1n, ino: 0n}), true, 'ino 0 both, on two devices: two files');
    assert.strictEqual(differentFile({dev: 0n, ino: -1n}, {dev: 1n, ino: -1n}), true, 'ino all ones both, on two devices: two files');
    assert.strictEqual(differentFile({dev: 1, ino: 5}, {dev: 2, ino: 6}), false, 'Numbers: not exact');
    // (all ones, as a bigint stat reads an id of -1: not known either)
    assert.strictEqual(sameFile({dev: 1n, ino: -1n}, {dev: 1n, ino: -1n}), false, 'ino all ones');
    assert.strictEqual(differentFile({dev: 1n, ino: -1n}, {dev: 1n, ino: -1n}), false, 'ino all ones both');
    assert.strictEqual(differentFile({dev: 1n, ino: -1n}, {dev: 1n, ino: 5n}), true, 'ino all ones against a known id on one device: two files');
    assert.strictEqual(differentFile({dev: 1n, ino: 0n}, {dev: 1n, ino: 5n}), true, 'ino 0 against a known id on one device: two files');
  });

  it('F6: a file id is known only as a bigint other than 0 and all ones', () => {
    const {idKnown} = require('../../lib/file-identity');
    assert.strictEqual(idKnown({dev: 1n, ino: 5n}), true);
    assert.strictEqual(idKnown({dev: 1n, ino: 2n ** 63n - 1n}), true);
    assert.strictEqual(idKnown({dev: 1n, ino: 0n}), false);
    assert.strictEqual(idKnown({dev: 1n, ino: -1n}), false);
    assert.strictEqual(idKnown({dev: 1, ino: 5}), false, 'a Number: not exact');
    assert.strictEqual(idKnown({dev: 1n}), false);
    assert.strictEqual(idKnown(null), false);
  });

  it('F6: every identity check of the broker\'s goes through that one test (a stub of it is seen at each call site)', async() => {
    const saved = {...identity};
    const quota = new Quota({maxBytes: 1 << 20, maxEntries: 100, enforce: true, report: () => {}});
    const t = await setup('enforce', quota);
    try {
      const f = (n) => path.join(t.dirs.data, n);
      for (const [n, text] of [['a', 'aaaa'], ['b', 'bb'], ['c', 'cc']]) await t.broker.handle('writeFile', [`/data/${n}`, text]);
      // (an open of a file that is there: the name's identity)
      identity.sameKnownFile = () => false;
      await assert.rejects(t.broker.handle('open', ['/data/a', 'r']), code('ENOENT'));
      // (a creating open: the parent's case; on Linux its file is removed
      // only when the name still holds it, by the same test: kept here)
      await assert.rejects(t.broker.handle('open', ['/data/new', 'wx']), code('ENOENT'));
      if (process.platform === 'linux') assert.ok(fs.existsSync(f('new')), 'the removal asked the stub');
      // (a copy onto another name of its own file changes nothing)
      identity.sameKnownFile = () => true;
      await t.broker.handle('copyFile', ['/data/a', '/data/b']);
      assert.strictEqual(fs.readFileSync(f('b'), 'utf8'), 'bb', 'the copy asked the stub');
      // (a rename gives back what it replaced only when that is a different file)
      identity.sameKnownFile = saved.sameKnownFile;
      identity.differentKnownFile = () => false;
      const entries = quota.entries;
      await t.broker.handle('rename', ['/data/b', '/data/c']);
      assert.strictEqual(quota.entries, entries, 'the rename asked the stub');
    } finally {
      Object.assign(identity, saved);
      await t.done();
    }
    // (audit's open for writing whose file can't be told: an existing file
    // and a create, each asking the stub)
    const u = await setup('audit');
    try {
      fs.writeFileSync(path.join(u.dirs.data, 'a'), 'aaaa');
      identity.sameKnownFile = () => false;
      identity.differentKnownFile = () => false;
      for (const [told, want] of [[false, 'ENOENT'], [true, 'ok']]) {
        identity.untoldFile = () => told;
        for (const n of ['a', `new-${told}`]) {
          const got = await u.broker.handle('writeFile', [`/data/${n}`, 'x', 'w']).then(() => 'ok', (e) => e.code);
          assert.strictEqual(got, want, `${n}: the untold check asked the stub`);
        }
      }
    } finally {
      Object.assign(identity, saved);
      await u.done();
    }
  });

  it('F5 (enforce): a copy judges the link at each end before the other end, the quota or the source\'s open answers', async function() {
    const quota = new Quota({maxBytes: 4, maxEntries: 100, enforce: true, report: () => {}});
    const t = await setup('enforce', quota);
    try {
      if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'to-there'))) return;
      fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.data, 'to-missing'));
      fs.writeFileSync(path.join(t.dirs.data, 'exists'), 'e');
      fs.writeFileSync(path.join(t.dirs.data, 'big'), '0123456789');
      fs.mkdirSync(path.join(t.dirs.data, 'dir'));
      fs.symlinkSync(path.join(t.dirs.data, 'exists'), path.join(t.dirs.data, 'to-exists'));
      const both = (call) => alike(['/data/to-there', '/data/to-missing'], call);
      // (the source: to a destination in /app, read-only; exclusively onto a
      // file there, and onto a link, whose own EEXIST waits for the source)
      for (const [to, flags] of [['/app/copy', 0], ['/data/exists', fs.constants.COPYFILE_EXCL], ['/data/to-exists', fs.constants.COPYFILE_EXCL]]) {
        assert.deepStrictEqual(await both((leaf) => t.broker.handle('copyFile', [leaf, to, flags])), ['ENOENT', 'ENOENT'], to);
      }
      // (the destination: from a directory, EPERM once opened; from a file over the quota, ENOSPC)
      for (const from of ['/data/dir', '/data/big']) {
        assert.deepStrictEqual(await both((leaf) => t.broker.handle('copyFile', [from, leaf])), ['ENOENT', 'ENOENT'], from);
      }
      assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'missing')), false, 'nothing made outside');
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
      assert.ok(!fs.existsSync(path.join(t.dirs.app, 'copy')));
    } finally { await t.done(); }
  });

  it('F5 (audit): a copy\'s destination at a link to nothing answers ENOENT before the quota; at a link out, EACCES, reported', async function() {
    const quota = new Quota({maxBytes: 4, maxEntries: 100, enforce: true, report: () => {}});
    const t = await setup('audit', quota);
    try {
      if (!linkOrSkip(this, path.join(t.dirs.out, 'there'), path.join(t.dirs.data, 'to-there'))) return;
      fs.symlinkSync(path.join(t.dirs.out, 'missing'), path.join(t.dirs.data, 'to-missing'));
      fs.writeFileSync(path.join(t.dirs.data, 'big'), '0123456789');
      fs.mkdirSync(path.join(t.dirs.data, 'dir'));
      for (const from of ['/data/dir', '/data/big']) {
        const got = [];
        for (const leaf of ['/data/to-there', '/data/to-missing']) got.push(await answer(t.broker.handle('copyFile', [from, leaf])));
        assert.deepStrictEqual(got, ['EACCES', 'ENOENT'], from);
      }
      for (const r of ['escape /data/to-there', 'denied /data/to-there', 'link-dangling ENOENT /data/to-missing']) {
        assert.ok(t.reports.includes(r), `${r}: ${t.reports.join(', ')}`);
      }
      assert.strictEqual(fs.existsSync(path.join(t.dirs.out, 'missing')), false, 'nothing made outside');
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
    } finally { await t.done(); }
  });

  tmp.hooks();
});
