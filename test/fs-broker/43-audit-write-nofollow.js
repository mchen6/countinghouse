'use strict';
// A write open under audit takes enforce's own path: never following a link
// at the name the check didn't approve. A host process that swaps a file in
// the module's writable folder for a link out, between the broker's check
// and its open, gets nothing written or cut outside, in either mode, and the
// swap is reported as link-appeared. A link the check did approve -- the
// module's own inside its root, an operator's into a declared folder -- is
// opened at the real path the check found, and still written through.
// Windows has no O_NOFOLLOW: there the checks after the open
// (verifyOpened) refuse a descriptor that landed through a link the check
// didn't see, before anything is written or cut, under audit as under
// enforce.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker, identity} = require('../../lib/fs-broker/broker');
const {createForWorker} = require('../../lib/fs-broker');
const {DeniedSet} = require('../../lib/fs-broker/denied');
const tmp = require('../helpers/test-tmp').forFile(['audit-nofollow-']);

const WIN = process.platform === 'win32';

// (Windows makes a symlink only with the privilege for it: without it, the
// case can't be staged)
function canLink(ctx) {
  const at = path.join(tmp.mkdtemp('audit-nofollow-'), 'l');
  try { fs.symlinkSync('x', at); return true; } catch (e) {
    if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) { ctx.skip(); return false; }
    throw e;
  }
}

async function setup(mode, swapAt, hardened) {
  const base = tmp.mkdtemp('audit-nofollow-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'),
    rw: path.join(base, 'rw'), out: path.join(base, 'outside')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  fs.writeFileSync(path.join(dirs.out, 'there'), 'outside the roots');
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp,
    declared: [{path: dirs.rw, access: 'rw'}], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  let swapped = false;
  // (swapAt: the name in /data swapped for a link to outside/there; or
  // {parent}: a folder in /data missing at the check, made then as a link
  // to the outside folder)
  const hooks = {afterCheck: async(syscall, host) => {
    if (swapAt == null || swapped) return;
    if (typeof(swapAt) === 'string') {
      if (String(host) !== path.join(dirs.data, swapAt)) return;
      swapped = true;
      fs.rmSync(host, {force: true});
      fs.symlinkSync(path.join(dirs.out, 'there'), host);
    } else {
      if (path.dirname(String(host)) !== path.join(dirs.data, swapAt.parent)) return;
      swapped = true;
      fs.symlinkSync(dirs.out, path.join(dirs.data, swapAt.parent));
    }
  }};
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', hooks, hardened: hardened === true,
    report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {base, dirs, broker, reports, swapped: () => swapped, done: () => broker.closeAll()};
}

const answer = (p) => p.then(() => 'ok', (e) => e.code);

// Every way a module writes a file by its path: writeFile (appendFile is
// writeFile with 'a', lib/fs-broker/patch.js; a write stream opens by path
// with its flags), open with each write flag, truncate by path, and
// copyFile's destination. `there`: whether /data/g is a file at the check.
const WRITES = [
  ['writeFile r+', true, (b) => b.handle('writeFile', ['/data/g', 'X', 'r+'])],
  ['writeFile w', true, (b) => b.handle('writeFile', ['/data/g', 'X', 'w'])],
  ['writeFile a', true, (b) => b.handle('writeFile', ['/data/g', 'X', 'a'])],
  ['writeFile w, missing at the check', false, (b) => b.handle('writeFile', ['/data/g', 'X', 'w'])],
  ['writeFile a, missing at the check', false, (b) => b.handle('writeFile', ['/data/g', 'X', 'a'])],
  ['open r+', true, (b) => b.handle('open', ['/data/g', 'r+'])],
  ['open a', true, (b) => b.handle('open', ['/data/g', 'a'])],
  ['open w', true, (b) => b.handle('open', ['/data/g', 'w'])],
  ['open w, missing at the check', false, (b) => b.handle('open', ['/data/g', 'w'])],
  ['truncate', true, (b) => b.handle('truncate', ['/data/g', 0])],
  ['copyFile onto it', true, (b) => b.handle('copyFile', ['/data/src', '/data/g'])],
  ['copyFile, missing at the check', false, (b) => b.handle('copyFile', ['/data/src', '/data/g'])]
];

describe('fs-broker 43: a write open under audit never follows a link the check did not approve', function() {
  this.timeout(10000);
  tmp.hooks();
  // (a case's stubs of process-wide state -- identity's compares, fsp.open,
  // fsp.readlink -- put back after it, pass or fail)
  const stubbed = [];
  const stub = (obj, key, fn) => { stubbed.push([obj, key, obj[key]]); obj[key] = fn; };
  const unstub = () => { while (stubbed.length > 0) { const [obj, key, was] = stubbed.pop(); obj[key] = was; } };
  afterEach(unstub);

  it('which identities can\'t be told apart: only an unknown one at the check, against an unknown one on its volume', () => {
    const u = identity.untoldFile;
    assert.strictEqual(u({dev: 7n, ino: 0n}, {dev: 7n, ino: 0n}), true, 'a volume with no file ids');
    assert.strictEqual(u({dev: 7n, ino: 0n}, {dev: 7n, ino: 9n}), false, 'unknown at the check, known opened: two files');
    assert.strictEqual(u({dev: 7n, ino: -1n}, {dev: 7n, ino: 9n}), false, 'all ones at the check, known opened: two files');
    assert.strictEqual(u({dev: 7n, ino: 0n}, {dev: 7n, ino: -1n}), true, 'unknown both: none either');
    assert.strictEqual(u({dev: 7n, ino: 5n}, {dev: 7n, ino: 0n}), false, 'known at the check, unknown opened: a difference');
    assert.strictEqual(u({dev: 7n, ino: 0n}, {dev: 8n, ino: 0n}), false, 'another volume: a difference');
    assert.strictEqual(u(null, {dev: 7n, ino: 0n}), false);
    assert.strictEqual(u({dev: 7n, ino: -1n}, {dev: 7n, ino: -1n}), true, 'ids all ones: none either');
  });

  // (one file's id doesn't change between two stats: a known id against an
  // unknown one on the same device is two files, as two known ids that
  // differ are; unknown both is "cannot tell", neither the same nor two)
  it('a known file id against an unknown one on the same device is two files: different, never the same or untold', () => {
    const rows = [];
    for (const none of [0n, -1n]) {
      for (const [a, b] of [[{dev: 7n, ino: none}, {dev: 7n, ino: 9n}], [{dev: 7n, ino: 9n}, {dev: 7n, ino: none}]]) {
        rows.push([`${a.ino}/${b.ino}`, identity.differentKnownFile(a, b), identity.sameKnownFile(a, b)]);
      }
      rows.push([`${none}/${none}`, identity.differentKnownFile({dev: 7n, ino: none}, {dev: 7n, ino: none}), identity.sameKnownFile({dev: 7n, ino: none}, {dev: 7n, ino: none})]);
    }
    assert.deepStrictEqual(rows, [['0/9', true, false], ['9/0', true, false], ['0/0', false, false], ['-1/9', true, false], ['9/-1', true, false], ['-1/-1', false, false]]);
  });

  // (a folder held at start whose id was unknown, now giving a known one:
  // another folder, so a held way and a declared root read as moved)
  for (const none of [0n, -1n]) {
    it(`a folder held at start with the file id ${none === 0n ? '0' : 'all ones'}, now giving a known id: its way and its root read as moved`, async() => {
      const t = await setup('audit', null);
      try {
        const dir = fs.realpathSync(t.dirs.data);
        const st = fs.statSync(dir, {bigint: true});
        const held = {place: dir, link: false, dir: true, dev: st.dev, ino: none};
        const root = {host: dir, real: dir, placeId: {dev: st.dev, ino: none, above: null}};
        assert.deepStrictEqual([await t.broker.heldWayMoved({held: [held]}), await t.broker.rootIdMoved(root)], [true, true]);
        // (and as it was, the same id: neither moved)
        held.ino = st.ino;
        root.placeId.ino = st.ino;
        assert.deepStrictEqual([await t.broker.heldWayMoved({held: [held]}), await t.broker.rootIdMoved(root)], [false, false]);
      } finally { await t.done(); }
    });
  }

  // (a folder held at start, now at its name on another device: a mount or
  // a move, whatever either side's file id says, so its way and its root
  // read as moved -- recorded with an id that names no file, now giving one;
  // recorded with one, now giving none; or none either time)
  for (const [mode, none] of [['enforce', 0n], ['enforce', -1n], ['audit', 0n], ['audit', -1n]]) {
    it(`under ${mode}, a folder held at start, now at its name on another device with the file id ${none === 0n ? '0' : 'all ones'} on either side: its way and its root read as moved`, async() => {
      const t = await setup(mode, null);
      try {
        const dir = fs.realpathSync(t.dirs.data);
        const st = fs.statSync(dir, {bigint: true});
        let now = null;
        let asked = 0;
        // (the folder's bigint stats, lstat and stat, give now as its id)
        for (const key of ['lstat', 'stat']) {
          const was = fsp[key];
          stub(fsp, key, async(p, o) => {
            const got = await was.call(fsp, p, o);
            if (now != null && o != null && o.bigint === true && String(p) === dir) { asked++; got.ino = now; }
            return got;
          });
        }
        const rows = [];
        for (const [at, then] of [[none, null], [st.ino, none], [none, none]]) {
          now = then;
          asked = 0;
          const held = {place: dir, link: false, dir: true, dev: st.dev + 1n, ino: at};
          const root = {host: dir, real: dir, placeId: {dev: st.dev + 1n, ino: at, above: null}};
          rows.push([`${at}/${then == null ? 'own' : then}`, await t.broker.heldWayMoved({held: [held]}), await t.broker.rootIdMoved(root), then == null || asked >= 2]);
        }
        const id = String(st.ino);
        assert.deepStrictEqual(rows, [[`${none}/own`, true, true, true], [`${id}/${none}`, true, true, true], [`${none}/${none}`, true, true, true]]);
      } finally { await t.done(); }
    });
  }

  // (a declared root with a folder above it, found on another device than
  // the one its own stat gave at start: a mount over it, or one unmounted
  // from it, whatever the folder above says -- moved; on its own device
  // still, not)
  for (const mode of ['enforce', 'audit']) {
    it(`under ${mode}, a declared root found on another device than at start, the folder above it unchanged, reads as moved`, async() => {
      const t = await setup(mode, null);
      try {
        const dir = fs.realpathSync(t.dirs.data);
        const up = path.dirname(dir);
        const st = fs.statSync(dir, {bigint: true});
        const ust = fs.statSync(up, {bigint: true});
        const rootAt = (dev) => ({host: dir, real: dir, placeId: {at: dir, dev, ino: st.ino, missing: false, code: null, real: null,
          above: {at: up, dev: ust.dev, ino: ust.ino, real: up}}});
        assert.deepStrictEqual([await t.broker.rootIdMoved(rootAt(st.dev + 1n)), await t.broker.rootIdMoved(rootAt(st.dev))], [true, false]);
      } finally { await t.done(); }
    });
  }

  // (under plain audit, the check's file giving no file id and the opened
  // one a known id on the same volume: another file was opened, refused as
  // a known mismatch is, never handed out as untold)
  for (const none of [0n, -1n]) {
    it(`under audit, a file whose id at the check is ${none === 0n ? '0' : 'all ones'} and known once opened: refused, nothing written`, async() => {
      const t = await setup('audit', null);
      try {
        const g = path.join(t.dirs.data, 'g');
        fs.writeFileSync(g, 'abcdef');
        const real = fs.realpathSync(g);
        const lstat = fsp.lstat;
        let asked = 0;
        stub(fsp, 'lstat', async(p, o) => {
          const st = await lstat.call(fsp, p, o);
          if (o != null && o.bigint === true && p === real) { asked++; st.ino = none; }
          return st;
        });
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT');
        assert.ok(asked > 0, 'the check read the stubbed id');
        assert.strictEqual(fs.readFileSync(g, 'utf8'), 'abcdef', 'nothing written');
        assert.deepStrictEqual(t.reports, ['escape /data/g']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });
  }

  // (--hardened: audit refuses a write whose file can't be told, as enforce
  // does -- the maintainer's decision; a write that can be told still
  // writes, so the rule can't quietly become a refusal of every write)
  it('under audit with --hardened, a write where the file\'s identity can\'t be told is refused as enforce refuses it; a told one writes', async() => {
    const t = await setup('audit', null, true);
    try {
      fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
      assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ok', 'a told write');
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'Xbcdef', 'a told write: written');
      assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/told-new', 'Y', 'w'])), 'ok', 'a told create');
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'told-new'), 'utf8'), 'Y', 'a told create: written');
      assert.deepStrictEqual(t.reports, [], 'a told write: nothing reported');
      stub(identity, 'sameKnownFile', () => false);
      stub(identity, 'differentKnownFile', () => false);
      stub(identity, 'untoldFile', () => true);
      assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'Z', 'r+'])), 'ENOENT', 'untold');
      assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'Xbcdef', 'untold: nothing written');
      assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/new', 'Z', 'w'])), 'ENOENT', 'untold, a create');
      // (the create's empty file stays: it is removed only where the file
      // at its name is told to be the very one opened, and here sameKnownFile
      // is stubbed false; on a real volume that gives no file ids that compare
      // can't pass either, so it stays there too, as under enforce)
      assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'new')), true, 'untold, a create: its empty file stays');
      assert.deepStrictEqual(t.reports, ['escape /data/g', 'escape /data/new'], 'untold: reported as enforce reports it');
      assert.strictEqual(t.broker.fds.size, 0);
    } finally {
      unstub();
      await t.done();
    }
  });

  // (every write above, under audit with --hardened, where the file can't
  // be told: each refused as enforce refuses it, nothing written, reported
  // once each -- truncate and copyFile's destination as well as writeFile)
  it('under audit with --hardened, every write where the file\'s identity can\'t be told is refused, nothing written', async() => {
    for (const [name, there, op] of WRITES) {
      const t = await setup('audit', null, true);
      try {
        if (there) fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        fs.writeFileSync(path.join(t.dirs.data, 'src'), 'copied');
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        const got = await answer(op(t.broker).then(async(fd) => {
          if (typeof(fd) === 'number') await t.broker.handle('close', [fd]);
        }));
        unstub();
        assert.strictEqual(got, 'ENOENT', name);
        // (a file there keeps what it held; one made by the refused create
        // stays empty)
        const g = path.join(t.dirs.data, 'g');
        assert.strictEqual(fs.existsSync(g) ? fs.readFileSync(g, 'utf8') : null, there ? 'abcdef' : '', `${name}: nothing written`);
        assert.deepStrictEqual(t.reports, ['escape /data/g'], `${name}: reported as enforce reports it`);
        assert.strictEqual(t.broker.fds.size, 0, `${name}: no descriptor handed out`);
      } finally {
        unstub();
        await t.done();
      }
    }
  });

  // (the broker a spawn makes takes --hardened from the server's options,
  // as every spawn passes them)
  it('a spawn\'s broker under audit refuses a write it can\'t tell with the server\'s --hardened, and writes it without', async() => {
    for (const hardened of [true, false]) {
      const base = tmp.mkdtemp('audit-nofollow-');
      const mod = path.join(base, 'm');
      fs.mkdirSync(mod);
      fs.writeFileSync(path.join(mod, 'package.json'), '{"name": "m"}');
      fs.mkdirSync(path.join(base, 'store'));
      const reports = [];
      const fsb = await createForWorker({name: 'm', mode: 'audit', modulePath: mod, declared: [],
        options: {moduleDataPath: path.join(base, 'store'), modulePath: base, hardened}, report: (rule, p) => reports.push(`${rule} ${p}`)});
      try {
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        assert.strictEqual(await answer(fsb.broker.handle('writeFile', ['/data/new', 'X', 'w'])), hardened ? 'ENOENT' : 'ok', `hardened ${hardened}`);
        // (the rule that answered: refused as an escape with --hardened,
        // handed out as unverified without it)
        assert.deepStrictEqual(reports, [hardened ? 'escape /data/new' : 'unverified /data/new'], `hardened ${hardened}: reported`);
      } finally {
        unstub();
        await fsb.broker.closeAll();
        await fsb.bridge.close();
      }
    }
  });

  for (const mode of ['enforce', 'audit']) {
    for (const [name, there, op] of WRITES) {
      it(`${name}: a file swapped for a link out after the check writes nothing outside, reported (${mode})`, async function() {
        if (!canLink(this)) return;
        const t = await setup(mode, 'g');
        try {
          if (there) fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
          fs.writeFileSync(path.join(t.dirs.data, 'src'), 'copied');
          const got = await answer(op(t.broker));
          assert.ok(t.swapped(), 'the swap ran');
          assert.strictEqual(got, 'ENOENT', name);
          assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots', 'nothing written or cut outside');
          // (Windows, which has no O_NOFOLLOW: the checks after the open,
          // whose rule names what they found -- the link's file where a file
          // was at the name at the check, the link itself where none was)
          assert.deepStrictEqual(t.reports, [WIN && there ? 'escape /data/g' : 'link-appeared /data/g'], 'reported as what it is');
          assert.strictEqual(t.broker.fds.size, 0, 'no descriptor handed out');
        } finally { await t.done(); }
      });
    }

    // (the module's own O_NOFOLLOW: the kernel's ELOOP is its answer,
    // still reported as the link that appeared)
    it(`open with the module's own O_NOFOLLOW: a link swapped in after the check is the kernel's ELOOP, reported (${mode})`, async function() {
      if (fs.constants.O_NOFOLLOW === undefined) return this.skip(); // (Windows has none)
      if (!canLink(this)) return;
      const t = await setup(mode, 'g');
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        assert.strictEqual(await answer(t.broker.handle('open', ['/data/g', fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW])), 'ELOOP');
        assert.ok(t.swapped(), 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.deepStrictEqual(t.reports, ['link-appeared /data/g']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (an exclusive create never follows a link at all: the kernel's EEXIST,
    // as ever)
    it(`open wx: a link put at the name after the check is the kernel's EEXIST, nothing outside (${mode})`, async function() {
      if (!canLink(this)) return;
      const t = await setup(mode, 'g');
      try {
        assert.strictEqual(await answer(t.broker.handle('open', ['/data/g', 'wx'])), 'EEXIST');
        assert.ok(t.swapped(), 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (a folder missing at the check, made then as a link to the outside:
    // the open is decided on where it really landed)
    it(`a write past a folder missing at the check, made then as a link out, makes nothing outside (${mode})`, async function() {
      if (!canLink(this)) return;
      for (const [name, op] of [['writeFile w', ['writeFile', ['/data/late/new', 'X', 'w']]], ['open w', ['open', ['/data/late/new', 'w']]],
        ['writeFile r+ onto a file there', ['writeFile', ['/data/late/there', 'X', 'r+']]], ['copyFile', ['copyFile', ['/data/src', '/data/late/new']]]]) {
        const t = await setup(mode, {parent: 'late'});
        try {
          fs.writeFileSync(path.join(t.dirs.data, 'src'), 'copied');
          const got = await answer(t.broker.handle(...op));
          assert.ok(t.swapped(), `${name}: the swap ran`);
          assert.strictEqual(got, 'ENOENT', name);
          assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots', `${name}: nothing written outside`);
          for (const f of fs.readdirSync(t.dirs.out).filter((f) => f !== 'there')) {
            assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, f), 'utf8'), '', `${name}: nothing written in ${f}`);
          }
          // (the file a refused creating open made is removed where /proc
          // says the descriptor is: Linux; elsewhere it stays, empty, never
          // removed by a path a host process could swap -- test 21)
          if (process.platform === 'linux') assert.deepStrictEqual(fs.readdirSync(t.dirs.out), ['there'], `${name}: nothing made outside`);
          // (landed outside every root: an escape, on every OS)
          assert.deepStrictEqual(t.reports, [`escape ${op[1][op[0] === 'copyFile' ? 1 : 0]}`], name);
          assert.strictEqual(t.broker.fds.size, 0);
        } finally { await t.done(); }
      }
    });

    // (races with another process that follow no link, answered as under
    // enforce: both fail closed)
    it(`a file removed between the check and a w or a open is not made again: ENOENT (${mode})`, async() => {
      for (const fl of ['w', 'a']) {
        const t = await setup(mode, null);
        try {
          let removed = false;
          t.broker.hooks.afterCheck = async(syscall, host) => {
            if (!removed && String(host) === path.join(t.dirs.data, 'g')) { removed = true; fs.rmSync(host); }
          };
          fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abc');
          assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', fl])), 'ENOENT', fl);
          assert.ok(removed, `${fl}: the removal ran`);
          assert.strictEqual(fs.existsSync(path.join(t.dirs.data, 'g')), false, `${fl}: not made again`);
          assert.deepStrictEqual(t.reports, [], `${fl}: nothing reported`);
        } finally { await t.done(); }
      }
    });

    // (a volume that gives no file id: a file's identity can't be told.
    // enforce refuses the open; audit reports it as enforce refuses it and
    // writes, as before -- refusing would take every write away there. A
    // known mismatch refuses in both, and a link swapped in is still never
    // followed)
    it(`a write where the file's identity can't be told: enforce refuses, audit reports it and writes; a known mismatch refuses in both (${mode})`, async() => {
      const t = await setup(mode, null);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        const got = await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+']));
        assert.strictEqual(got, mode === 'enforce' ? 'ENOENT' : 'ok', 'untold');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), mode === 'enforce' ? 'abcdef' : 'Xbcdef', 'untold: written under audit only');
        // (audit: once for the volume, as unverified -- not once a file)
        assert.deepStrictEqual(t.reports, [mode === 'enforce' ? 'escape /data/g' : 'unverified /data/g'], 'untold: reported in both');
        t.reports.length = 0;
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/new', 'X', 'w'])), mode === 'enforce' ? 'ENOENT' : 'ok', 'untold, a create');
        assert.deepStrictEqual(t.reports, mode === 'enforce' ? ['escape /data/new'] : [], 'untold, a create: enforce reports its refusal; audit has reported the volume');
        assert.strictEqual(t.broker.fds.size, 0);
      } finally {
        unstub();
        await t.done();
      }
      // (a known mismatch: ids that can be told, the file replaced by
      // another after the check)
      const u = await setup(mode, null);
      try {
        fs.writeFileSync(path.join(u.dirs.data, 'g'), 'abcdef');
        let replaced = false;
        u.broker.hooks.afterCheck = async(syscall, host) => {
          if (replaced || String(host) !== path.join(u.dirs.data, 'g')) return;
          replaced = true;
          fs.writeFileSync(path.join(u.dirs.data, 'other'), 'other!');
          fs.renameSync(path.join(u.dirs.data, 'other'), host);
        };
        assert.strictEqual(await answer(u.broker.handle('writeFile', ['/data/g', 'Y', 'r+'])), 'ENOENT', 'a known mismatch');
        assert.ok(replaced, 'the replacement ran');
        assert.strictEqual(fs.readFileSync(path.join(u.dirs.data, 'g'), 'utf8'), 'other!', 'a known mismatch: nothing written');
        assert.deepStrictEqual(u.reports, ['escape /data/g'], 'a known mismatch: reported');
        assert.strictEqual(u.broker.fds.size, 0);
      } finally { await u.done(); }
    });

    // (under audit, untold writes on one volume spend one report, not the
    // broker's budget: a refusal after many of them is still reported --
    // enforce refuses each, every refusal its own report)
    if (mode === 'audit') it(`many writes whose identity can't be told report their volume once; a refusal after them is still reported (${mode})`, async() => {
      const t = await setup(mode, null);
      try {
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        for (let i = 0; i < 120; i++) assert.strictEqual(await answer(t.broker.handle('writeFile', [`/data/n${i}`, 'X', 'w'])), 'ok', `/data/n${i}`);
        unstub();
        assert.deepStrictEqual(t.reports, ['unverified /data/n0']);
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        t.broker.hooks.afterCheck = async(syscall, host) => {
          if (String(host) !== path.join(t.dirs.data, 'g')) return;
          t.broker.hooks.afterCheck = null;
          fs.writeFileSync(path.join(t.dirs.data, 'other'), 'other!');
          fs.renameSync(path.join(t.dirs.data, 'other'), host);
        };
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'Y', 'r+'])), 'ENOENT');
        assert.ok(t.reports.includes('escape /data/g'), `reported (${t.reports.length} reports)`);
      } finally { await t.done(); }
    });

    // (once for each volume, by its device id: writes on two volumes report
    // both, each once)
    if (mode === 'audit') it(`writes whose identity can't be told on two volumes report each volume once (${mode})`, async() => {
      const open = fsp.open;
      const t = await setup(mode, null);
      try {
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        // (the opened file's volume: one for the names starting with a,
        // another for those with b)
        stub(fsp, 'open', async(...a) => {
          const fh = await open.apply(fsp, a);
          const stat = fh.stat;
          const dev = path.basename(String(a[0])).startsWith('b') ? 2n : 1n;
          fh.stat = async(o) => {
            const st = await stat.call(fh, o);
            if (o != null && o.bigint === true) st.dev = dev;
            return st;
          };
          return fh;
        });
        for (const n of ['a1', 'a2', 'b1', 'a3', 'b2']) assert.strictEqual(await answer(t.broker.handle('writeFile', [`/data/${n}`, 'X', 'w'])), 'ok', n);
        assert.deepStrictEqual(t.reports, ['unverified /data/a1', 'unverified /data/b1']);
      } finally { await t.done(); }
    });

    // (and the other way round: another kind's budget already spent still
    // lets a volume's one report through)
    if (mode === 'audit') it(`a volume whose writes can't be told is reported after another kind's budget is spent (${mode})`, async() => {
      const t = await setup(mode, null);
      try {
        for (let i = 0; i < 200; i++) t.broker.report('escape', `/data/spent-${i}`);
        assert.strictEqual(t.reports[t.reports.length - 1], 'not-shown /data/spent-199', 'the budget is spent');
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/n', 'X', 'w'])), 'ok');
        assert.strictEqual(t.reports[t.reports.length - 1], 'unverified /data/n');
      } finally { await t.done(); }
    });

    // Each kind of report has its own budget: past one kind's, its reports
    // aren't shown, how many is said at the first, the tenth and the
    // hundredth and when the broker closes, and another kind's still show.
    it(`a report of one kind still shows after another kind passes its budget (${mode})`, async() => {
      const t = await setup(mode, null);
      const counts = [];
      const reportFn = t.broker.reportFn;
      t.broker.reportFn = (rule, target, n) => {
        if (rule === 'not-shown') counts.push(`${n.kind} ${n.count} ${target}`);
        return reportFn(rule, target, n);
      };
      try {
        for (let i = 0; i < 205; i++) t.broker.report('escape', `/data/spent-${i}`);
        t.broker.report('denied', '/data/other');
        t.broker.tellOnce('check-failed', 'TypeError: a check went wrong');
        assert.strictEqual(t.reports.filter((r) => r.startsWith('escape ')).length, 100);
        assert.deepStrictEqual(t.reports.slice(-2), ['denied /data/other', 'check-failed TypeError: a check went wrong']);
        assert.deepStrictEqual(counts, ['escape 1 /data/spent-100', 'escape 10 /data/spent-109', 'escape 100 /data/spent-199']);
      } finally { await t.done(); }
      assert.deepStrictEqual(counts.slice(3), ['escape 105 /data/spent-204'], 'the rest, said as it closes');
    });

    // (a file the check saw with a known identity, opened as one whose
    // volume gives none -- a link swapped in to a share that reports file
    // index 0, say, and a plain file swapped back before any look at the
    // name: what was opened can't be shown to be what was checked, so it
    // refuses, in both modes. The same where nothing was at the name at the
    // check: the name's own known identity after the open against the
    // opened file's unknown one)
    it(`a known identity at the check, an unknown one opened: refused, nothing written (${mode})`, async() => {
      const open = fsp.open;
      const t = await setup(mode, null);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        stub(fsp, 'open', async(...a) => {
          const fh = await open.apply(fsp, a);
          const stat = fh.stat;
          fh.stat = async(o) => {
            const st = await stat.call(fh, o);
            if (o != null && o.bigint === true) st.ino = 0n;
            return st;
          };
          return fh;
        });
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT', 'a file there');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'g'), 'utf8'), 'abcdef', 'nothing written');
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/new', 'X', 'w'])), 'ENOENT', 'nothing there at the check');
        // (the file the refused create made is removed only when it can be
        // told to be that very file: here it stays, empty, as the security
        // model's no-file-ids item says)
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'new'), 'utf8'), '', 'the new, empty file stays');
        assert.deepStrictEqual(t.reports, ['escape /data/g', 'escape /data/new']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (a file in the missing name's place, landed there in the race, is
    // refused by its own identity in both modes: a hard link to a denied
    // file, a file with more than one link, and a folder on the way made a
    // link to a read-only root -- under audit as test 21 pins under enforce)
    it(`a write where nothing was at the check, a denied file, a hard link or a read-only folder landed in its place: refused (${mode})`, async function() {
      if (!canLink(this)) return;
      const base = tmp.mkdtemp('audit-nofollow-');
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), ro: path.join(base, 'ro')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d));
      fs.writeFileSync(path.join(dirs.data, 'denied-secret'), 'denied');
      fs.writeFileSync(path.join(dirs.data, 'plain'), 'plain');
      fs.writeFileSync(path.join(dirs.ro, 'config'), 'ro');
      const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp,
        declared: [{path: dirs.ro, access: 'r'}], protectedPaths: []});
      await namespace.prepare();
      const reports = [];
      let landed = null;
      const hooks = {afterCheck: async(syscall, host) => {
        if (landed == null) return;
        const l = landed;
        landed = null;
        l(String(host));
      }};
      const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', hooks, report: (rule, target) => reports.push(`${rule} ${target}`),
        denied: new DeniedSet([path.join(dirs.data, 'denied-secret')])});
      try {
        landed = (host) => fs.linkSync(path.join(dirs.data, 'denied-secret'), host);
        assert.strictEqual(await answer(broker.handle('writeFile', ['/data/hard', 'X', 'w'])), 'EACCES', 'a denied file');
        assert.strictEqual(fs.readFileSync(path.join(dirs.data, 'denied-secret'), 'utf8'), 'denied');
        landed = (host) => fs.linkSync(path.join(dirs.data, 'plain'), host);
        assert.strictEqual(await answer(broker.handle('writeFile', ['/data/hl', 'X', 'a'])), 'EACCES', 'a hard link');
        assert.strictEqual(fs.readFileSync(path.join(dirs.data, 'plain'), 'utf8'), 'plain');
        landed = (host) => fs.symlinkSync(dirs.ro, path.dirname(host), 'dir');
        assert.strictEqual(await answer(broker.handle('writeFile', ['/data/late/config', 'X', 'r+'])), 'ENOENT', 'a read-only folder');
        assert.strictEqual(fs.readFileSync(path.join(dirs.ro, 'config'), 'utf8'), 'ro');
        assert.deepStrictEqual(reports, ['denied /data/hard', 'denied /data/hl', 'escape /data/late/config']);
        assert.strictEqual(broker.fds.size, 0);
      } finally { await broker.closeAll(); }
    });

    it(`a file swapped for a link out after the check, where identities can't be told, is still not followed (${mode})`, async function() {
      if (fs.constants.O_NOFOLLOW === undefined) return this.skip(); // (Windows: the checks after the open alone, which can't tell here -- a stated limit)
      if (!canLink(this)) return;
      const t = await setup(mode, 'g');
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT');
        assert.ok(t.swapped(), 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.deepStrictEqual(t.reports, ['link-appeared /data/g']);
      } finally { await t.done(); }
    });

    // (where the open can't refuse a link -- no O_NOFOLLOW, as on Windows,
    // here by taking it off every open -- and identities can't be told:
    // under audit the name is looked at before the descriptor is handed
    // out, a link there refused as link-appeared; enforce refuses an untold
    // identity outright)
    it(`without O_NOFOLLOW, a file swapped for a link out where identities can't be told: refused, nothing written (${mode})`, async function() {
      if (!canLink(this)) return;
      const open = fsp.open;
      const NF = fs.constants.O_NOFOLLOW || 0;
      const t = await setup(mode, 'g');
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abcdef');
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        stub(fsp, 'open', (p, fl, m) => open.call(fsp, p, typeof fl === 'number' ? fl & ~NF : fl, m));
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT');
        assert.ok(t.swapped(), 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.deepStrictEqual(t.reports, [mode === 'enforce' ? 'escape /data/g' : 'link-appeared /data/g']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (the same where nothing was at the name at the check: a create, its
    // open with no O_NOFOLLOW following a link swapped in -- the checks
    // after it look at the name under the folder the check judged, in both
    // modes, a link there refused as link-appeared)
    it(`without O_NOFOLLOW, a create where nothing was at the check, a link swapped in, identities untold: refused, nothing written (${mode})`, async function() {
      if (!canLink(this)) return;
      const open = fsp.open;
      const NF = fs.constants.O_NOFOLLOW || 0;
      const t = await setup(mode, 'g');
      try {
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        stub(fsp, 'open', (p, fl, m) => open.call(fsp, p, typeof fl === 'number' ? fl & ~NF : fl, m));
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'w'])), 'ENOENT');
        assert.ok(t.swapped(), 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
        assert.deepStrictEqual(t.reports, ['link-appeared /data/g']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (a folder on the way swapped for a link out after the check: the
    // open's O_NOFOLLOW is the name's alone, and where identities can't be
    // told and no /proc says where the descriptor is -- macOS, Windows,
    // here by refusing that look -- the folder's real path is looked at
    // again; enforce refuses an untold identity outright)
    it(`a folder on the way swapped for a link out, identities untold, no /proc look: refused, nothing written (${mode})`, async function() {
      if (!canLink(this)) return;
      const readlink = fsp.readlink;
      const t = await setup(mode, null);
      try {
        const sub = path.join(t.dirs.data, 'sub');
        fs.mkdirSync(sub);
        fs.writeFileSync(path.join(sub, 'f'), 'abcdef');
        fs.writeFileSync(path.join(t.dirs.out, 'f'), 'outside the roots');
        let swapped = false;
        t.broker.hooks.afterCheck = async(syscall, host) => {
          if (swapped || String(host) !== path.join(sub, 'f')) return;
          swapped = true;
          fs.renameSync(sub, path.join(t.dirs.data, 'sub-away'));
          fs.symlinkSync(t.dirs.out, sub, 'dir');
        };
        stub(identity, 'sameKnownFile', () => false);
        stub(identity, 'differentKnownFile', () => false);
        stub(identity, 'untoldFile', () => true);
        stub(fsp, 'readlink', (p, ...a) => (String(p).startsWith('/proc/self/fd/') ? Promise.reject(Object.assign(new Error('ENOENT'), {code: 'ENOENT'})) : readlink.call(fsp, p, ...a)));
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/sub/f', 'X', 'r+'])), 'ENOENT');
        assert.ok(swapped, 'the swap ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'f'), 'utf8'), 'outside the roots', 'nothing written outside');
        assert.deepStrictEqual(t.reports, ['escape /data/sub/f']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // (a link to nothing at the check is no link that appeared: refused up
    // front for any write, a target made in the race never written)
    it(`a write that doesn't create, through a link to nothing whose target is made after the check: refused, link-dangling (${mode})`, async function() {
      if (!canLink(this)) return;
      const t = await setup(mode, null);
      try {
        fs.symlinkSync('real', path.join(t.dirs.data, 'g'));
        let made = false;
        t.broker.hooks.afterCheck = async(syscall, host) => {
          if (made || String(host) !== path.join(t.dirs.data, 'g')) return;
          made = true;
          fs.writeFileSync(path.join(t.dirs.data, 'real'), 'abc');
        };
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT');
        assert.ok(made, 'the target was made after the check');
        assert.deepStrictEqual(t.reports, ['link-dangling ENOENT /data/g']);
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.data, 'real'), 'utf8'), 'abc', 'not written');
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    it(`a file renamed into another root just after a write open is refused as an escape (${mode})`, async function() {
      if (process.platform !== 'linux') return this.skip(); // (where the descriptor really is: /proc/self/fd)
      const t = await setup(mode, null);
      try {
        fs.writeFileSync(path.join(t.dirs.data, 'g'), 'abc');
        const verify = t.broker.verifyOpened;
        let moved = false;
        t.broker.verifyOpened = async(...a) => {
          if (!moved) { moved = true; fs.renameSync(path.join(t.dirs.data, 'g'), path.join(t.dirs.tmp, 'g')); }
          return verify.apply(t.broker, a);
        };
        assert.strictEqual(await answer(t.broker.handle('writeFile', ['/data/g', 'X', 'r+'])), 'ENOENT');
        assert.ok(moved, 'the rename ran');
        assert.strictEqual(fs.readFileSync(path.join(t.dirs.tmp, 'g'), 'utf8'), 'abc', 'nothing written where it went');
        assert.deepStrictEqual(t.reports, ['escape /data/g']);
        assert.strictEqual(t.broker.fds.size, 0);
      } finally { await t.done(); }
    });

    // A link the check approved is opened at the real path it found: the
    // module's own link inside /data, and an operator's link from /data into
    // the declared folder, each written through by every write above.
    for (const kind of ['own', 'operator']) {
      it(`a write through ${kind === 'own' ? 'the module\'s own link in /data' : 'an operator\'s link into a declared folder'} still lands there, unreported (${mode})`, async function() {
        if (!canLink(this)) return;
        for (const [name, there, op] of WRITES) {
          const t = await setup(mode, null);
          try {
            const target = kind === 'own' ? path.join(t.dirs.data, 'real') : path.join(t.dirs.rw, 'real');
            if (there) fs.writeFileSync(target, 'abcdef');
            fs.symlinkSync(kind === 'own' ? 'real' : target, path.join(t.dirs.data, 'g'));
            fs.writeFileSync(path.join(t.dirs.data, 'src'), 'copied');
            const got = await answer(op(t.broker).then(async(fd) => {
              if (typeof(fd) === 'number') await t.broker.handle('close', [fd]);
            }));
            if (!there) {
              // (a link to nothing is never written through, in either mode:
              // test 40's link-dangling pin)
              assert.strictEqual(got, 'ENOENT', name);
              assert.strictEqual(fs.existsSync(target), false, `${name}: nothing made at its target`);
              continue;
            }
            assert.strictEqual(got, 'ok', name);
            const want = {'writeFile r+': 'Xbcdef', 'writeFile w': 'X', 'writeFile a': 'abcdefX', 'open r+': 'abcdef', 'open a': 'abcdef', 'open w': '', truncate: '', 'copyFile onto it': 'copied'}[name];
            assert.strictEqual(fs.readFileSync(target, 'utf8'), want, `${name}: written at the link's target`);
            assert.ok(fs.lstatSync(path.join(t.dirs.data, 'g')).isSymbolicLink(), `${name}: the link stays a link`);
            assert.strictEqual(fs.readFileSync(path.join(t.dirs.out, 'there'), 'utf8'), 'outside the roots');
            assert.deepStrictEqual(t.reports, [], `${name}: nothing reported`);
          } finally { await t.done(); }
        }
      });
    }
  }
});
