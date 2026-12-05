// Two brokers over the same writable root -- two workers of one module (its
// sessions, say), or two modules declaring the same folder -- each check a
// path and then act on it by its name. Each broker's own lock kept a module
// from racing itself; nothing kept another broker's change of a link out of
// that gap. So the roots' locks are shared by every broker in the process:
// each operation holds, from its check through its act, the lock of every
// registered root that overlaps one of its own, and a broker's cached real
// paths are dropped when another broker changed something under them.
//
// Each case here puts the other broker's change exactly in that gap: the
// act itself (fs/promises' rename or unlink, wrapped for the one path the
// case names) starts it and waits until it has either run or is seen waiting
// for a lock, a bound on what is observable, never on time. Before the
// shared locks every case below that says "waits" saw the change run there.
// Server-free; both modes, enforce and audit.
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const outTmp = require('../helpers/test-tmp').forFile(['shared-root-'], {base: require('os').tmpdir()});

const WIN = process.platform === 'win32';
// (a declared folder as a module declares it: on Windows without its drive
// letter, so a namespace path; the folders on the cwd's drive)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();

const ORIGINAL = 'the read-only root\'s own file\n';
const answer = (pr) => pr.then(() => 'ok', (e) => e.code || String(e));

// (the act a case wraps: fs/promises' own functions, restored after each
// case; one target path each, so another call -- the other broker's own
// rename among them -- passes as it is)
const real = {rename: fsp.rename, unlink: fsp.unlink};
// {op, host, from, fn}: run fn, once, before the call of op on host (a
// rename's target, or with from its source)
let atAct = null;
function wrapped(op) {
  return async function(...args) {
    const w = atAct;
    const named = (w == null) ? null : (op === 'rename' && w.from !== true) ? args[1] : args[0];
    if (w != null && w.op === op && named === w.host) {
      atAct = null;
      await w.fn();
    }
    return real[op].apply(this, args);
  };
}

// The brokers of one spawn (lib/fs-broker/index.js createForWorker), with
// the given declared folders; each serves its calls at once (the scheduler's
// own room for two at a time, whatever this process's thread pool).
async function spawnOne(base, mode, declared, name) {
  const {createForWorker} = require('../../lib/fs-broker');
  const mod = path.join(base, 'modules', name);
  fs.mkdirSync(mod, {recursive: true});
  fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({name}));
  const said = [];
  const fsb = await createForWorker({name, mode, modulePath: mod, declared,
    options: {moduleDataPath: path.join(base, 'store'), modulePath: path.join(base, 'modules')}, report: (rule, text) => said.push([rule, text])});
  fsb.broker.schedule = (fn) => fn();
  return {fsb, said, call: (op, args) => answer(fsb.broker.handle(op, args))};
}

// W (writable), R = W/x/vendor (read-only) inside it, W/q/vendor and W/q/x
// the module's own, W/L a link to q, W/m/evil a file of the module's
async function tree(ctx) {
  const base = fs.realpathSync(outTmp.mkdtemp('shared-root-'));
  if (!sameDrive(base)) { ctx.skip(); return null; }
  const W = path.join(base, 'W');
  const R = path.join(W, 'x', 'vendor');
  for (const d of [path.join(W, 'q', 'vendor'), path.join(W, 'q', 'x'), R, path.join(W, 'm')]) fs.mkdirSync(d, {recursive: true});
  fs.writeFileSync(path.join(R, 'file'), ORIGINAL);
  fs.writeFileSync(path.join(W, 'q', 'vendor', 'file'), 'q\n');
  fs.writeFileSync(path.join(W, 'm', 'evil'), 'evil\n');
  fs.symlinkSync('q', path.join(W, 'L'));
  return {base, W, R};
}

// Two workers of one module: the same declared W and R
async function pair(ctx, mode) {
  const t = await tree(ctx);
  if (t == null) return null;
  const declared = [{path: declaredAs(t.W), access: 'rw'}, {path: declaredAs(t.R), access: 'r'}];
  const [a, b] = await spawnAll(t.base, mode, [[declared, 'shared-a'], [declared, 'shared-a']]);
  return Object.assign(t, {a, b, all: [a, b]});
}

// Several spawns, [[declared, name]]: each closed again when a later one
// fails (no broker left registered in the process's shared locks)
async function spawnAll(base, mode, list) {
  const made = [];
  try {
    for (const [declared, name] of list) made.push(await spawnOne(base, mode, declared, name));
  } catch (e) {
    await closeAll(made);
    throw e;
  }
  return made;
}

// A's change of the link W/L, through its own broker: a new link renamed
// over it
async function swap(t, w, target) {
  const s = path.join(t.W, 'S');
  const made = await w.call('symlink', [target, s]);
  if (made !== 'ok') return made;
  return w.call('rename', [s, path.join(t.W, 'L')]);
}

// Whether any broker's call waits for a root's lock now (the shared locks'
// own count; none before them)
const waiting = (w) => (w.fsb.broker.rootLocks != null ? w.fsb.broker.rootLocks.waiting() : 0);

// Run p; wait until it has settled or a call waits for a lock -- bounded by
// turns of the event loop, never by time. 'settled', 'waits' or 'neither'.
async function settledOrWaiting(p, w) {
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 200000; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (settled) return 'settled';
    if (waiting(w) > 0) return 'waits';
  }
  return 'neither';
}

async function closeAll(ws) {
  for (const w of ws) await w.fsb.bridge.close();
}

describe('fs-broker 49: brokers sharing a writable root share its lock', function() {
  this.timeout(60000);
  before(() => {
    fsp.rename = wrapped('rename');
    fsp.unlink = wrapped('unlink');
  });
  after(() => {
    fsp.rename = real.rename;
    fsp.unlink = real.unlink;
  });
  afterEach(() => { atAct = null; });

  for (const mode of ['enforce', 'audit']) {
    describe(mode, () => {
      it('a rename checked through a link lands where it was checked: another broker\'s change of the link waits', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        try {
          let during = null;
          let swapped = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            swapped = swap(t, t.a, 'x');
            during = await settledOrWaiting(swapped, t.a);
          }};
          const got = await t.b.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]);
          assert.strictEqual(during, 'waits', 'the link changed between the check and the rename');
          assert.strictEqual(got, 'ok');
          assert.strictEqual(fs.readFileSync(path.join(t.R, 'file'), 'utf8'), ORIGINAL, 'the read-only root\'s file kept');
          assert.strictEqual(fs.readFileSync(path.join(t.W, 'q', 'vendor', 'file'), 'utf8'), 'evil\n', 'renamed where it was checked');
          assert.strictEqual(await swapped, 'ok');
          assert.strictEqual(fs.readlinkSync(path.join(t.W, 'L')), 'x', 'the change ran after');
        } finally { await closeAll(t.all); }
      });

      it('an unlink checked through a link removes what was checked: another broker\'s change of the link waits', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        try {
          let during = null;
          let swapped = null;
          atAct = {op: 'unlink', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            swapped = swap(t, t.a, 'x');
            during = await settledOrWaiting(swapped, t.a);
          }};
          const got = await t.b.call('unlink', [path.join(t.W, 'L', 'vendor', 'file')]);
          assert.strictEqual(during, 'waits', 'the link changed between the check and the unlink');
          assert.strictEqual(got, 'ok');
          assert.strictEqual(fs.readFileSync(path.join(t.R, 'file'), 'utf8'), ORIGINAL, 'the read-only root\'s file kept');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'q', 'vendor', 'file')), false, 'removed where it was checked');
          assert.strictEqual(await swapped, 'ok');
        } finally { await closeAll(t.all); }
      });

      it('a rename through a link never moves a pinned folder: another broker\'s change of the link waits', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        try {
          const x = path.join(t.W, 'x');
          const was = fs.lstatSync(x, {bigint: true}).ino;
          let during = null;
          let swapped = null;
          atAct = {op: 'rename', from: true, host: path.join(t.W, 'L', 'x'), fn: async() => {
            swapped = swap(t, t.a, '.');
            during = await settledOrWaiting(swapped, t.a);
          }};
          const got = await t.b.call('rename', [path.join(t.W, 'L', 'x'), path.join(t.W, 'y')]);
          assert.strictEqual(during, 'waits', 'the link changed between the pin\'s check and the rename');
          assert.strictEqual(got, 'ok');
          assert.ok(fs.lstatSync(x, {bigint: true}).ino === was, 'the pinned folder stays where it is');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'q', 'x')), false, 'the folder checked was the one moved');
          assert.strictEqual(await swapped, 'ok');
        } finally { await closeAll(t.all); }
      });

      it('a real path one broker cached is dropped when another broker changes a link under it', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        try {
          const through = path.join(t.W, 'L', 'vendor', 'file');
          // (B looks through L -> q, caching its folder's real path; A points
          // L at x; B's open for writing, which changes no name, is then
          // judged where L leads now: the read-only root)
          assert.strictEqual(await t.b.call('stat', [through]), 'ok');
          assert.strictEqual(await swap(t, t.a, 'x'), 'ok');
          const opened = await t.b.fsb.broker.handle('open', [through, 'r+']).then((fd) => fd, (e) => e);
          if (typeof(opened) === 'number') {
            await t.b.call('write', [opened, Buffer.from('evil\n'), 0]);
            await t.b.call('close', [opened]);
          }
          assert.strictEqual(fs.readFileSync(path.join(t.R, 'file'), 'utf8'), ORIGINAL, 'the read-only root\'s file kept');
          assert.strictEqual(opened.code, mode === 'enforce' ? 'EROFS' : 'EACCES', 'refused as the read-only root it is');
          const said = t.b.said.map(([rule]) => rule);
          assert.ok(said.includes(mode === 'enforce' ? 'readonly' : 'denied'), JSON.stringify(said));
        } finally { await closeAll(t.all); }
      });

      it('a new worker\'s spawn reads its pins after a sibling\'s change, not during it', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}, {path: declaredAs(t.R), access: 'r'}];
        let c = null;
        try {
          let during = null;
          let spawning = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            spawning = spawnOne(t.base, mode, declared, 'shared-a');
            during = await settledOrWaiting(spawning, t.a);
          }};
          const got = await t.b.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]);
          c = await spawning;
          assert.strictEqual(during, 'waits', 'the spawn walked W while a sibling changed it');
          assert.strictEqual(got, 'ok');
        } finally { await closeAll(t.all.concat(c != null ? [c] : [])); }
      });

      it('a broker whose read-only root is inside another\'s writable one waits for that one\'s change', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x, y] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'shared-w'], [[{path: declaredAs(t.R), access: 'r'}], 'shared-r']]);
        try {
          let during = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            during = await settledOrWaiting(y.call('stat', [path.join(t.R, 'file')]), y);
          }};
          assert.strictEqual(await x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]), 'ok');
          assert.strictEqual(during, 'waits');
        } finally { await closeAll([x, y]); }
      });

      it('brokers sharing no root never wait for each other', async function() {
        const one = await tree(this);
        if (one == null) return;
        const other = await tree(this);
        const [p] = await spawnAll(one.base, mode, [[[{path: declaredAs(one.W), access: 'rw'}], 'apart-p']]);
        let q;
        try {
          [q] = await spawnAll(other.base, mode, [[[{path: declaredAs(other.W), access: 'rw'}], 'apart-q']]);
        } catch (e) {
          await closeAll([p]);
          throw e;
        }
        try {
          let during = null;
          atAct = {op: 'rename', host: path.join(one.W, 'L', 'vendor', 'file'), fn: async() => {
            during = await settledOrWaiting(q.call('mkdir', [path.join(other.W, 'made')]), q);
          }};
          assert.strictEqual(await p.call('rename', [path.join(one.W, 'm', 'evil'), path.join(one.W, 'L', 'vendor', 'file')]), 'ok');
          assert.strictEqual(during, 'settled');
          assert.strictEqual(fs.existsSync(path.join(other.W, 'made')), true);
        } finally { await closeAll([p, q]); }
      });

      it('brokers that only read the same folder never wait for each other', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [p, q] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.R), access: 'r'}], 'reads-p'], [[{path: declaredAs(t.R), access: 'r'}], 'reads-q']]);
        try {
          // (p's own change, in its own /data, under way: q's look in the
          // folder both only read goes on)
          let during = null;
          atAct = {op: 'rename', host: path.join(p.fsb.dirs.data, 'two'), fn: async() => {
            during = await settledOrWaiting(q.call('stat', [path.join(t.R, 'file')]), q);
          }};
          assert.strictEqual(await p.call('writeFile', ['/data/one', 'x']), 'ok');
          assert.strictEqual(await p.call('rename', ['/data/one', '/data/two']), 'ok');
          assert.strictEqual(during, 'settled');
        } finally { await closeAll([p, q]); }
      });

      it('two brokers copying between two shared roots, each the other way at once, both finish', async function() {
        const one = await tree(this);
        if (one == null) return;
        const other = await tree(this);
        const declared = [{path: declaredAs(one.W), access: 'rw'}, {path: declaredAs(other.W), access: 'rw'}];
        const [a, b] = await spawnAll(one.base, mode, [[declared, 'both-a'], [declared, 'both-b']]);
        try {
          const got = await Promise.all([
            a.call('copyFile', [path.join(one.W, 'm', 'evil'), path.join(other.W, 'from-one')]),
            b.call('copyFile', [path.join(other.W, 'm', 'evil'), path.join(one.W, 'from-other')])]);
          assert.deepStrictEqual(got, ['ok', 'ok']);
        } finally { await closeAll([a, b]); }
      });

      // (a broker that can only read a folder another can write never holds
      // its lock alone: its change in its own /data excludes neither the
      // writer's nor another reader's look there)
      it('a reader\'s own change elsewhere never holds a folder it only reads alone: the writer\'s and another reader\'s looks there go on', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x, p, q] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'reads-w'],
          [[{path: declaredAs(t.R), access: 'r'}], 'reads-p'], [[{path: declaredAs(t.R), access: 'r'}], 'reads-q']]);
        try {
          let during = null;
          atAct = {op: 'rename', host: path.join(p.fsb.dirs.data, 'two'), fn: async() => {
            during = [await settledOrWaiting(q.call('stat', [path.join(t.R, 'file')]), q),
              await settledOrWaiting(x.call('stat', [path.join(t.R, 'file')]), x)];
          }};
          assert.strictEqual(await p.call('writeFile', ['/data/one', 'x']), 'ok');
          assert.strictEqual(await p.call('rename', ['/data/one', '/data/two']), 'ok');
          assert.deepStrictEqual(during, ['settled', 'settled']);
        } finally { await closeAll([x, p, q]); }
      });

      // (the writer's change made, then the writer closed, so the folder's
      // lock is gone: the reader's next call still looks again)
      it('a real path a reader cached is dropped when the writer that changed it has closed since', async function() {
        const t = await tree(this);
        if (t == null) return;
        for (const [d, text] of [['one', '1\n'], ['two', '2\n']]) {
          fs.mkdirSync(path.join(t.R, d));
          fs.writeFileSync(path.join(t.R, d, 'f'), text);
        }
        fs.symlinkSync('one', path.join(t.R, 'cur'));
        const [x, y] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'cache-w'], [[{path: declaredAs(t.R), access: 'r'}], 'cache-r']]);
        let closed = false;
        try {
          const through = path.join(t.R, 'cur', 'f');
          assert.strictEqual(String(await y.fsb.broker.handle('readFile', [through])), '1\n');
          assert.strictEqual(await x.call('symlink', ['two', path.join(t.R, 'next')]), 'ok');
          assert.strictEqual(await x.call('rename', [path.join(t.R, 'next'), path.join(t.R, 'cur')]), 'ok');
          await closeAll([x]);
          closed = true;
          assert.strictEqual(String(await y.fsb.broker.handle('readFile', [through])), '2\n', 'read where the link leads now');
        } finally { await closeAll(closed ? [y] : [x, y]); }
      });

      it('a call that waited for another broker\'s lock while its own broker closed never runs', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x, y] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'gone-x'], [[{path: declaredAs(t.W), access: 'rw'}], 'gone-y']]);
        try {
          let during = null;
          let made = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            made = y.call('mkdir', [path.join(t.W, 'made')]);
            during = await settledOrWaiting(made, y);
            // (y's worker ends while its call waits)
            y.fsb.broker.closeAll();
          }};
          assert.strictEqual(await x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]), 'ok');
          assert.strictEqual(during, 'waits');
          assert.strictEqual(await made, 'EIO');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'made')), false, 'nothing made for a broker that closed');
        } finally { await closeAll([x, y]); }
      });

      // (under --hardened the namespace resolves a declared folder by the
      // real path its parent handed over: lib/hardened-realpaths.js; here a
      // path that isn't there, handed over as leading into W)
      it('a spawn whose folder reaches a shared one by a real path handed over waits for a change there', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        const known = require('../../lib/hardened-realpaths');
        const saved = {has: known.has, realpathSync: known.realpathSync};
        const alias = path.join(t.base, 'alias', 'vendor');
        let c = null;
        try {
          const isAlias = (p) => p === alias || p === declaredAs(alias);
          known.has = (p) => isAlias(p) || saved.has(p);
          known.realpathSync = (p) => (isAlias(p) ? t.R : saved.realpathSync(p));
          let during = null;
          let spawning = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            spawning = spawnOne(t.base, mode, [{path: declaredAs(alias), access: 'r'}], 'shared-alias').then((w) => { c = w; }, (e) => e);
            during = await settledOrWaiting(spawning, t.a);
          }};
          assert.strictEqual(await t.b.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]), 'ok');
          await spawning;
          assert.strictEqual(during, 'waits', 'the spawn walked a folder handed over as inside W while a sibling changed W');
        } finally {
          known.has = saved.has;
          known.realpathSync = saved.realpathSync;
          await closeAll(t.all.concat(c != null ? [c] : []));
        }
      });

      // (a writable folder declared before it is there, through an
      // operator's link outside the shared folder (to it) or inside it (out
      // of it): it takes the lock of the folder it will be made in, placed
      // by its nearest folder that is there)
      for (const [where, link, held] of [['outside, leading to the shared folder', (t) => path.join(t.base, 'toW'), (t) => t.W],
        ['inside the shared folder, leading out of it', (t) => path.join(t.W, 'out'), (t) => path.join(t.base, 'O')]]) {
        it(`a writable folder not there yet, declared through an operator's link ${where}, waits for a change in the folder it will be made in`, async function() {
          const t = await tree(this);
          if (t == null) return;
          fs.mkdirSync(path.join(t.base, 'O', 'm'), {recursive: true});
          fs.writeFileSync(path.join(t.base, 'O', 'm', 'evil'), 'evil\n');
          fs.symlinkSync(path.join(t.base, 'O'), path.join(t.W, 'out'));
          fs.symlinkSync(t.W, path.join(t.base, 'toW'));
          const shared = held(t);
          const later = path.join(link(t), 'later');
          const [x, y] = await spawnAll(t.base, mode, [[[{path: declaredAs(shared), access: 'rw'}], 'placed-x'], [[{path: declaredAs(later), access: 'rw'}], 'placed-y']]);
          try {
            let during = null;
            let made = null;
            atAct = {op: 'rename', host: path.join(shared, 'moved'), fn: async() => {
              made = y.call('mkdir', [later]);
              during = await settledOrWaiting(made, y);
            }};
            assert.strictEqual(await x.call('rename', [path.join(shared, 'm', 'evil'), path.join(shared, 'moved')]), 'ok');
            await made;
            assert.strictEqual(during, 'waits', 'the folder made while the shared one changed');
          } finally { await closeAll([x, y]); }
        });
      }

      it('closed brokers leave none of their roots\' locks behind', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        const locks = t.a.fsb.broker.rootLocks;
        await closeAll(t.all);
        assert.ok(locks != null, 'the brokers share the roots\' locks');
        assert.strictEqual(locks.keysUnder(t.base).length, 0);
      });
    });
  }

  // (a key whose last broker closed, registered again: its last change is
  // never a value a broker already saw)
  it('a root\'s lock dropped and registered again never repeats a change count a broker saw', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const seen = new Map();
    const once = async() => {
      const drop = locks.register([{real: '/srv/w', host: '/srv/w'}]);
      const keys = locks.keysOver(['/srv/w']);
      const held = await locks.acquire(keys, new Set(keys));
      locks.release(held);
      const after = await locks.acquire(keys, null);
      const moved = locks.changed(after, seen);
      locks.release(after);
      drop();
      return moved;
    };
    assert.strictEqual(await once(), true);
    assert.strictEqual(await once(), true, 'the second registration\'s change seen as one');
  });

  outTmp.hooks();
});
