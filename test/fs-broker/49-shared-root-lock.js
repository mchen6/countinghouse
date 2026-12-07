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
// (extra: more of the spawn's own settings, options among them)
async function spawnOne(base, mode, declared, name, extra) {
  const {createForWorker} = require('../../lib/fs-broker');
  const mod = path.join(base, 'modules', name);
  fs.mkdirSync(mod, {recursive: true});
  fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({name}));
  const said = [];
  const more = extra || {};
  const options = Object.assign({moduleDataPath: path.join(base, 'store'), modulePath: path.join(base, 'modules')}, more.options);
  const fsb = await createForWorker(Object.assign({}, more, {name, mode, modulePath: mod, declared, options,
    report: (rule, text) => said.push([rule, text])}));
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

// Two modules declaring the same W and R
async function pair(ctx, mode) {
  const t = await tree(ctx);
  if (t == null) return null;
  const declared = [{path: declaredAs(t.W), access: 'rw'}, {path: declaredAs(t.R), access: 'r'}];
  const [a, b] = await spawnAll(t.base, mode, [[declared, 'shared-a'], [declared, 'shared-b']]);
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

// The roots' locks every broker here shares (lib/fs-broker/index.js)
const sharedLocks = () => require('../../lib/fs-broker').sharedRootLocks();

// p (started): 'settled' once it has, 'waits' once a call or a spawn waits
// for a root's lock -- one waiting now, or the next the locks say queued:
// what is observable, never time. 'neither' when nothing of either came
// within a bound, so a case that would hang fails instead.
async function settledOrWaiting(p) {
  const locks = sharedLocks();
  let timer = null;
  const bound = new Promise((resolve) => { timer = setTimeout(() => resolve('neither'), 20000); });
  const done = p.then(() => 'settled', () => 'settled');
  const queued = (locks.waiting() > 0) ? Promise.resolve('waits') : locks.queued().then(() => 'waits');
  try {
    return await Promise.race([done, queued, bound]);
  } finally { clearTimeout(timer); }
}

// A promise's state after the turn it was looked at: its value (or error
// code) once settled, else 'waits' (a lock grants within that turn)
async function turnState(p) {
  const wait = new Promise((resolve) => setImmediate(() => resolve('waits')));
  return Promise.race([p.then((v) => (v === undefined ? 'granted' : v), (e) => e.code || String(e)), wait]);
}

// A change held at its act (op on host) until released: {reached, release}
function stuckAt(op, host) {
  let reached = null;
  let release = null;
  const at = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  atAct = {op, host, fn: async() => { reached(); await gate; }};
  return {reached: at, release};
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
      // (past the walk's bound: under audit the start goes on, under enforce it is refused, retryable, in the
      // catalogue's words, saying why only in the operator's log, and whether the runtime tries it again: a
      // module's load or restart, `retried`; a session's worker or a validate is its caller's to retry)
      const cutTail = (ended, retried = false) => (mode === 'enforce'
        ? `under enforce the start is refused${retried ? ' (tried again after its backoff; the wait ends when the call returns, or when the runtime\'s process is killed)' : ''}`
        : (ended ? 'the module starts without waiting longer, and its calls there wait for it' : 'the module starts without waiting longer'));
      // -> the started worker (audit), or null once the refusal is checked (enforce)
      const cutStart = async(p) => {
        const got = await p.then((w) => ({w}), (e) => ({e}));
        if (mode !== 'enforce') {
          if (got.e != null) throw got.e;
          return got.w;
        }
        if (got.w != null) {
          await closeAll([got.w]);
          assert.fail('the start went on under enforce');
        }
        assert.strictEqual(got.e.code, 'MODULE_START_WAITING');
        assert.strictEqual(got.e.message, 'The module could not start yet; retry shortly.');
        return null;
      };
      it('a rename checked through a link lands where it was checked: another broker\'s change of the link waits', async function() {
        const t = await pair(this, mode);
        if (t == null) return;
        try {
          let during = null;
          let swapped = null;
          atAct = {op: 'rename', host: path.join(t.W, 'L', 'vendor', 'file'), fn: async() => {
            swapped = swap(t, t.a, 'x');
            during = await settledOrWaiting(swapped);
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
            during = await settledOrWaiting(swapped);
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
            during = await settledOrWaiting(swapped);
          }};
          const got = await t.b.call('rename', [path.join(t.W, 'L', 'x'), path.join(t.W, 'y')]);
          assert.strictEqual(during, 'waits', 'the link changed between the pin\'s check and the rename');
          assert.strictEqual(got, 'ok');
          assert.ok(fs.lstatSync(x, {bigint: true}).ino === was, 'the pinned folder stays where it is');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'q', 'x')), false, 'the folder checked was the one moved');
          assert.strictEqual(await swapped, 'ok');
        } finally { await closeAll(t.all); }
      });

      // (under enforce only: its readonly answer is what shows the open was
      // judged where the link leads now)
      it('a real path one broker cached is dropped when another broker changes a link under it', async function() {
        if (mode !== 'enforce') return this.skip();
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
          assert.strictEqual(opened.code, 'EROFS', 'refused as the read-only root it is');
          const said = t.b.said.map(([rule]) => rule);
          assert.ok(said.includes('readonly'), JSON.stringify(said));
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
            during = await settledOrWaiting(spawning);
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
            during = await settledOrWaiting(y.call('stat', [path.join(t.R, 'file')]));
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
            during = await settledOrWaiting(q.call('mkdir', [path.join(other.W, 'made')]));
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
            during = await settledOrWaiting(q.call('stat', [path.join(t.R, 'file')]));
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
          assert.strictEqual(fs.readFileSync(path.join(other.W, 'from-one'), 'utf8'), 'evil\n');
          assert.strictEqual(fs.readFileSync(path.join(one.W, 'from-other'), 'utf8'), 'evil\n');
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
            during = [await settledOrWaiting(q.call('stat', [path.join(t.R, 'file')])),
              await settledOrWaiting(x.call('stat', [path.join(t.R, 'file')]))];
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
            during = await settledOrWaiting(made);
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
            during = await settledOrWaiting(spawning);
          }};
          assert.strictEqual(await t.b.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'L', 'vendor', 'file')]), 'ok');
          const got = await spawning;
          assert.ok(c != null, `the spawn started: ${got && got.message}`);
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
              during = await settledOrWaiting(made);
            }};
            assert.strictEqual(await x.call('rename', [path.join(shared, 'm', 'evil'), path.join(shared, 'moved')]), 'ok');
            // (made through the operator's link, in the folder it leads to,
            // where its root is placed: made, once the change was done)
            assert.strictEqual(await made, 'ok');
            assert.ok(!y.said.some(([rule]) => rule === 'escape'), JSON.stringify(y.said));
            assert.strictEqual(fs.statSync(path.join(shared, 'later')).isDirectory(), true, 'made where the link leads');
            assert.strictEqual(during, 'waits', 'the folder made while the shared one changed');
          } finally { await closeAll([x, y]); }
        });
      }

      // (a worker that shares its folder with another ends while its
      // change, which holds the folder's lock alone, is stuck at its act in
      // the host: the other's calls there wait until it returns, though its
      // broker has closed -- the closed broker stays registered until its
      // last hold is let go)
      it('a change still running when its worker ends keeps the other sharer\'s calls waiting until it returns', async function() {
        const t = await tree(this);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}];
        const [x, z] = await spawnAll(t.base, mode, [[declared, 'ended-x'], [declared, 'ended-z']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        try {
          const changing = x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          await closeAll([x]);
          const made = z.call('mkdir', [path.join(t.W, 'made')]);
          assert.strictEqual(await settledOrWaiting(made), 'waits', 'the other sharer ran beside the ended worker\'s change');
          stuck.release();
          assert.strictEqual(await changing, 'ok');
          assert.strictEqual(await made, 'ok');
          await closeAll([z]);
          assert.strictEqual(sharedLocks().keysUnder(t.base).length, 0, 'the ended worker\'s registration outlived its last hold');
        } finally {
          stuck.release();
          await closeAll([z]);
        }
      });

      // (a module whose declared folder no other worker shares: its worker
      // ended while a change of its broker is stuck in the host, and it is
      // started again. Its walk waits for the change, within its bound --
      // here none -- then the start goes on, saying in the operator's log
      // which folder an ended worker's call still runs over; the new
      // worker's calls there wait for it, and run as soon as it returns:
      // nothing waits for countinghouse to restart)
      it('a restart of a module that shares no folder waits for a change still running in its ended worker, then runs at once when it returns', async function() {
        const t = await tree(this);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}];
        const [x] = await spawnAll(t.base, mode, [[declared, 'alone-x']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        const logged = [];
        let c = null;
        try {
          const changing = x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          await closeAll([x]);
          c = await cutStart(spawnOne(t.base, mode, declared, 'alone-x', {walkBoundMs: 0, log: (line) => logged.push(line)}));
          assert.deepStrictEqual(logged, [`file broker: alone-x: an ended worker that shares ${declaredAs(t.W)} still has a call running, past the start's 0 s bound; ${cutTail(true)}`]);
          if (mode === 'enforce') {
            // (refused while the call runs; once it returns, the next start goes on, logging nothing, and its
            // calls run)
            stuck.release();
            assert.strictEqual(await changing, 'ok');
            c = await spawnOne(t.base, mode, declared, 'alone-x', {walkBoundMs: 0, log: (line) => logged.push(line)});
            assert.strictEqual(logged.length, 1, JSON.stringify(logged));
            assert.strictEqual(await c.call('mkdir', [path.join(t.W, 'made')]), 'ok');
            return;
          }
          const made = c.call('mkdir', [path.join(t.W, 'made')]);
          assert.strictEqual(await settledOrWaiting(made), 'waits', 'the new worker ran beside its ended worker\'s change');
          stuck.release();
          assert.strictEqual(await changing, 'ok');
          assert.strictEqual(await made, 'ok');
        } finally {
          stuck.release();
          await closeAll(c != null ? [c] : []);
        }
      });

      // (the same, where another module declares the folder too: the walk
      // waits its own bound, from when it begins, whatever the start spent
      // before it; past it the start goes on, and logs it)
      for (const bound of [0, 30]) {
        it(`a restart in a folder it shares goes on past its walk's bound (${bound} ms), and logs it`, async function() {
          const t = await tree(this);
          if (t == null) return;
          const declared = [{path: declaredAs(t.W), access: 'rw'}];
          const [x, z] = await spawnAll(t.base, mode, [[declared, 'bound-x'], [declared, 'bound-z']]);
          const stuck = stuckAt('rename', path.join(t.W, 'moved'));
          const logged = [];
          let spawning = null;
          let c = null;
          try {
            const changing = x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
            await stuck.reached;
            await closeAll([x]);
            spawning = spawnOne(t.base, mode, declared, 'bound-x', {walkBoundMs: bound, log: (line) => logged.push(line)}).then((w) => { c = w; return 'started'; }, (e) => e);
            let timer = null;
            const got = await Promise.race([spawning, new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), 10000); })]);
            clearTimeout(timer);
            if (mode === 'enforce') assert.strictEqual(got != null ? got.code : got, 'MODULE_START_WAITING');
            else assert.strictEqual(got, 'started');
            assert.deepStrictEqual(logged, [`file broker: bound-x: an ended worker that shares ${declaredAs(t.W)} still has a call running, past the start's ${bound / 1000} s bound; ${cutTail(true)}`]);
            stuck.release();
            await changing;
          } finally {
            stuck.release();
            if (spawning != null) await spawning;
            await closeAll([z].concat(c != null ? [c] : []));
          }
        });
      }

      // (another worker's call, not an ended one's, holding the folder past
      // the walk's bound: logged as that, naming no folder)
      it('a start whose walk is held past its bound by another live worker\'s call goes on, and logs it', async function() {
        const t = await tree(this);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}];
        const [z] = await spawnAll(t.base, mode, [[declared, 'held-z']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        const logged = [];
        let c = null;
        try {
          const changing = z.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          c = await cutStart(spawnOne(t.base, mode, declared, 'held-x', {walkBoundMs: 0, retried: true, log: (line) => logged.push(line)}));
          assert.deepStrictEqual(logged, [`file broker: held-x: an operation still under way in a folder it shares with another worker outlasted the start's 0 s bound; ${cutTail(false, true)}`]);
          stuck.release();
          assert.strictEqual(await changing, 'ok');
        } finally {
          stuck.release();
          await closeAll([z].concat(c != null ? [c] : []));
        }
      });

      // (the walk's bound starts at the walk: a start whose wait for its
      // ended worker spent the whole of the start's time still waits for a
      // moment's hold by another worker -- here, a session's worker, as the
      // module manager starts it, its clock jumped past the bound while it
      // waited for its lifecycle)
      it('a session worker\'s walk waits its own bound, whatever the wait before it spent', async function() {
        const t = await tree(this);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}];
        const [z] = await spawnAll(t.base, mode, [[declared, 'walk-z']]);
        const mod = path.join(t.base, 'modules', 'walk-s');
        fs.mkdirSync(mod, {recursive: true});
        fs.writeFileSync(path.join(mod, 'package.json'), JSON.stringify({name: 'walk-s'}));
        const kept = require('../helpers/options-scope').snapshot();
        const realNow = Date.now;
        let jump = 0;
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        let started = null;
        let starting = null;
        // (the walk's log, the operator's: a cut walk says so there)
        const logger = require('../../lib/logger');
        const realE = logger.E;
        const logged = [];
        try {
          logger.E = (e) => { logged.push(String(e && e.message != null ? e.message : e)); };
          require('../../lib/cli-options').setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: path.join(t.base, 'store'), modulePath: path.join(t.base, 'modules')});
          Date.now = () => realNow() + jump;
          const changing = z.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          const ModuleManager = require('../../lib/module-manager');
          const mm = new ModuleManager();
          mm.lifecycle = {settled: async() => { jump = require('../../lib/module-lifecycle').IDLE_BOUND_MS + 1000; }};
          mm.emptySessionTmp = async() => {};
          const sess = {sid: '5'.repeat(32), record: {moduleSpec: null}};
          starting = mm.startSessionWorker('walk-s', mod, {fs: declared, limits: null}, sess, {take: async() => null}, `walk-s\0${sess.sid}`, (fsb) => { started = fsb; }, null);
          const state = await settledOrWaiting(starting);
          if (state !== 'waits') assert.fail(`the walk was cut at once, the wait before it having spent its bound: the start ${await starting.then(() => (started != null ? 'started its worker' : 'settled'), (e) => `failed: ${e && e.stack}`)}`);
          Date.now = realNow;
          stuck.release();
          assert.strictEqual(await changing, 'ok');
          await starting;
          assert.ok(started != null, 'the session\'s worker started');
          assert.deepStrictEqual(logged.filter((l) => l.startsWith('file broker: walk-s')), [], 'the walk was cut');
        } finally {
          logger.E = realE;
          Date.now = realNow;
          stuck.release();
          if (starting != null) await starting.catch(() => {});
          if (started != null) await started.bridge.close();
          require('../helpers/options-scope').restore(kept);
          await closeAll([z]);
        }
      });

      // (an operator log that throws where the walk is cut lets go of what
      // the walk took: here the free key after the one it was cut at, W2,
      // which two other workers share, so a change there takes its lock)
      it('a walk whose cut log throws lets go of the folders it took', async function() {
        const t = await tree(this);
        if (t == null) return;
        const W2 = path.join(t.base, 'W2');
        fs.mkdirSync(W2);
        const [h, z, z2] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'leak-h'], [[{path: declaredAs(W2), access: 'rw'}], 'leak-z'],
          [[{path: declaredAs(W2), access: 'rw'}], 'leak-z2']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        try {
          const changing = h.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          const spawned = await answer(spawnOne(t.base, mode, [{path: declaredAs(t.W), access: 'rw'}, {path: declaredAs(W2), access: 'rw'}], 'leak-x',
            {walkBoundMs: 0, log: () => { throw Object.assign(new Error('the log failed'), {code: 'TEST_LOG'}); }}));
          assert.strictEqual(spawned, 'TEST_LOG');
          const made = z.call('mkdir', [path.join(W2, 'made')]);
          assert.strictEqual(await settledOrWaiting(made), 'settled', 'the walk kept a hold on W2');
          assert.strictEqual(await made, 'ok');
          stuck.release();
          assert.strictEqual(await changing, 'ok');
        } finally {
          stuck.release();
          await closeAll([h, z, z2]);
        }
      });

      // (a call that holds its locks but is still queued for the broker's
      // scheduler when its deadline passes never runs: ETIMEDOUT, nothing
      // made, its locks let go)
      it('a call still queued for the scheduler at its deadline never runs: ETIMEDOUT, nothing made', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'queued-x']]);
        let open = null;
        let queuedFor = null;
        const queued = new Promise((resolve) => { queuedFor = resolve; });
        const gate = new Promise((resolve) => { open = resolve; });
        x.fsb.broker.schedule = (fn) => { queuedFor(); return gate.then(fn); };
        try {
          const ac = new AbortController();
          const made = answer(x.fsb.broker.handle('mkdir', [path.join(t.W, 'made')], ac.signal));
          await queued;
          ac.abort();
          open();
          assert.strictEqual(await made, 'ETIMEDOUT');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'made')), false, 'the call ran past its deadline');
          x.fsb.broker.schedule = (fn) => fn();
          assert.strictEqual(await x.call('mkdir', [path.join(t.W, 'next')]), 'ok', 'its locks were let go');
        } finally {
          open();
          await closeAll([x]);
        }
      });

      it('a call that gives up waiting for another broker\'s lock never runs when it frees: ETIMEDOUT, nothing made', async function() {
        const t = await tree(this);
        if (t == null) return;
        const declared = [{path: declaredAs(t.W), access: 'rw'}];
        const [x, y] = await spawnAll(t.base, mode, [[declared, 'cut-x'], [declared, 'cut-y']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        try {
          const changing = x.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          const ac = new AbortController();
          const made = answer(y.fsb.broker.handle('mkdir', [path.join(t.W, 'made')], ac.signal));
          assert.strictEqual(await settledOrWaiting(made), 'waits');
          ac.abort();
          stuck.release();
          assert.strictEqual(await changing, 'ok');
          assert.strictEqual(await made, 'ETIMEDOUT');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'made')), false, 'the call ran after it gave up');
          assert.strictEqual(await y.call('mkdir', [path.join(t.W, 'next')]), 'ok', 'its broker serves the next call');
        } finally {
          stuck.release();
          await closeAll([x, y]);
        }
      });

      // (the registrations moved while a call waited for its locks so that
      // its own keys changed: it takes the keys worked out again; changing
      // each time, it gives up, EIO. Moved with its own keys the same -- any
      // other worker's start or end -- it runs as it is)
      for (const [what, moves, ownKeys, expected, takes] of [['its keys changed once: it takes the new keys and runs', 1, true, 'ok', 2],
        ['its keys changed at every look: it gives up, EIO, and never loops', Infinity, true, 'EIO', null],
        ['at every look, its own keys the same: it runs, taking them once', Infinity, false, 'ok', 1]]) {
        it(`a call whose roots' registrations moved while it waited, ${what}`, async function() {
          const t = await tree(this);
          if (t == null) return;
          const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'moving-x']]);
          const locks = x.fsb.broker.rootLocks;
          let moved = 0;
          let acquired = 0;
          // (a key no root has: passed by acquire, but a change in the set)
          x.fsb.broker.rootLocks = Object.create(locks, {
            version: {get: () => locks.version + moved},
            keysOver: {value: (paths) => locks.keysOver(paths).concat(ownKeys && moved > 0 ? [`/moved-${moved}`] : [])},
            acquire: {value: async(keys, alone, signal) => {
              const held = await locks.acquire(keys, alone, signal);
              acquired++;
              if (moved < moves) moved++;
              return held;
            }}});
          try {
            assert.strictEqual(await x.call('stat', [t.W]), expected);
            if (takes != null) assert.strictEqual(acquired, takes);
            else assert.ok(acquired > 1 && acquired < 10, `taken ${acquired} times`);
          } finally {
            x.fsb.broker.rootLocks = locks;
            await closeAll([x]);
          }
        });
      }

      // (the cut log names the declared folder the walk was cut at: the
      // deepest at the key, not the first declared folder over it)
      it('a walk cut at a folder declared inside another one it declares names that inner folder', async function() {
        const t = await tree(this);
        if (t == null) return;
        const inner = path.join(t.W, 'q');
        const [z] = await spawnAll(t.base, mode, [[[{path: declaredAs(inner), access: 'rw'}], 'inner-z']]);
        const stuck = stuckAt('rename', path.join(inner, 'moved'));
        const logged = [];
        let c = null;
        try {
          const changing = z.call('rename', [path.join(inner, 'vendor', 'file'), path.join(inner, 'moved')]);
          await stuck.reached;
          await closeAll([z]);
          c = await cutStart(spawnOne(t.base, mode, [{path: declaredAs(t.W), access: 'r'}, {path: declaredAs(inner), access: 'rw'}], 'inner-x', {walkBoundMs: 0, log: (line) => logged.push(line)}));
          assert.deepStrictEqual(logged, [`file broker: inner-x: an ended worker that shares ${declaredAs(inner)} still has a call running, past the start's 0 s bound; ${cutTail(true)}`]);
          stuck.release();
          assert.strictEqual(await changing, 'ok');
        } finally {
          stuck.release();
          await closeAll(c != null ? [c] : []);
        }
      });

      // (a call holding its locks, still queued for the scheduler when its
      // broker closes -- its worker ended -- never runs: EIO, nothing made)
      it('a call still queued for the scheduler when its broker closes never runs: EIO, nothing made', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'closing-x']]);
        let open = null;
        let queuedFor = null;
        const queued = new Promise((resolve) => { queuedFor = resolve; });
        const gate = new Promise((resolve) => { open = resolve; });
        x.fsb.broker.schedule = (fn) => { queuedFor(); return gate.then(fn); };
        try {
          const made = x.call('mkdir', [path.join(t.W, 'made')]);
          await queued;
          const closing = x.fsb.broker.closeAll();
          open();
          await closing;
          assert.strictEqual(await made, 'EIO');
          assert.strictEqual(fs.existsSync(path.join(t.W, 'made')), false, 'the call ran after its broker closed');
        } finally {
          open();
          await closeAll([x]);
        }
      });

      // (the key cut at holds several declared folders: the nearest is named,
      // the shortest inside it)
      it('a walk cut at a folder that holds several it declares names the nearest of them', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [z] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'outer-z']]);
        const stuck = stuckAt('rename', path.join(t.W, 'moved'));
        const logged = [];
        let c = null;
        try {
          const changing = z.call('rename', [path.join(t.W, 'm', 'evil'), path.join(t.W, 'moved')]);
          await stuck.reached;
          await closeAll([z]);
          const near = path.join(t.W, 'q');
          c = await cutStart(spawnOne(t.base, mode, [{path: declaredAs(near), access: 'r'}, {path: declaredAs(path.join(near, 'vendor')), access: 'rw'}], 'outer-x', {walkBoundMs: 0, log: (line) => logged.push(line)}));
          assert.deepStrictEqual(logged, [`file broker: outer-x: an ended worker that shares ${declaredAs(near)} still has a call running, past the start's 0 s bound; ${cutTail(true)}`]);
          stuck.release();
          assert.strictEqual(await changing, 'ok');
        } finally {
          stuck.release();
          await closeAll(c != null ? [c] : []);
        }
      });

      // (a descriptor call, which takes no lock, still queued for the
      // scheduler when its broker closes: the same answer, EIO, never run)
      it('a descriptor call still queued for the scheduler when its broker closes answers EIO', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'closing-fd-x']]);
        const fd = await x.fsb.broker.handle('open', [path.join(t.W, 'm', 'evil'), 'r', 0o666]);
        let open = null;
        let queuedFor = null;
        const queued = new Promise((resolve) => { queuedFor = resolve; });
        const gate = new Promise((resolve) => { open = resolve; });
        x.fsb.broker.schedule = (fn) => { queuedFor(); return gate.then(fn); };
        try {
          const looked = x.call('fstat', [fd]);
          await queued;
          const closing = x.fsb.broker.closeAll();
          open();
          await closing;
          assert.strictEqual(await looked, 'EIO');
        } finally {
          open();
          await closeAll([x]);
        }
      });

      // (a call whose broker closed while it waited, and whose keys then
      // moved, answers EIO without taking them again)
      it('a call whose broker closed while it waited never takes its keys again: EIO', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'closed-retry-x']]);
        const locks = x.fsb.broker.rootLocks;
        let moved = 0;
        let acquired = 0;
        x.fsb.broker.rootLocks = Object.create(locks, {
          version: {get: () => locks.version + moved},
          keysOver: {value: (paths) => locks.keysOver(paths).concat(moved > 0 ? [`/moved-${moved}`] : [])},
          acquire: {value: async(keys, alone, signal) => {
            const held = await locks.acquire(keys, alone, signal);
            acquired++;
            if (acquired === 1) {
              moved++;
              await x.fsb.broker.closeAll();
            }
            return held;
          }}});
        try {
          assert.strictEqual(await x.call('stat', [t.W]), 'EIO');
          assert.strictEqual(acquired, 1, 'the closed broker\'s call took its keys again');
        } finally {
          x.fsb.broker.rootLocks = locks;
          await closeAll([x]);
        }
      });

      // (a call whose keys moved while it waited, where a sibling call of
      // its broker worked out the new keys meanwhile: it still takes them
      // again, never going on with the keys it took before)
      it('a call whose keys a sibling call worked out again while it waited takes the new keys', async function() {
        const t = await tree(this);
        if (t == null) return;
        const [x] = await spawnAll(t.base, mode, [[[{path: declaredAs(t.W), access: 'rw'}], 'sibling-x']]);
        const locks = x.fsb.broker.rootLocks;
        let moved = 0;
        const takes = [];
        let sibling = null;
        x.fsb.broker.rootLocks = Object.create(locks, {
          version: {get: () => locks.version + moved},
          keysOver: {value: (paths) => locks.keysOver(paths).concat(moved > 0 ? ['/moved'] : [])},
          acquire: {value: async(keys, alone, signal) => {
            const held = await locks.acquire(keys, alone, signal);
            takes.push(keys.includes('/moved'));
            if (moved === 0) {
              moved = 1;
              sibling = x.call('stat', [t.W]);
              await sibling;
            }
            return held;
          }}});
        try {
          assert.strictEqual(await x.call('stat', [t.W]), 'ok');
          assert.strictEqual(await sibling, 'ok');
          assert.deepStrictEqual(takes, [false, true, true], 'the first call went on with the keys it took before they moved');
        } finally {
          x.fsb.broker.rootLocks = locks;
          await closeAll([x]);
        }
      });

      // (a worker's /data and /tmp are never a lock's key: no other worker
      // can write there, because a folder declared inside --moduleDataPath,
      // or around it, is refused -- lib/fs-broker/namespace.js, protected
      // paths; pinned here, as the locks rest on it)
      it('a folder declared inside --moduleDataPath or around it is refused, so no lock is ever over a worker\'s own /data or /tmp', async function() {
        const t = await tree(this);
        if (t == null) return;
        const store = path.join(t.base, 'd', 'store');
        const inside = path.join(store, 'other', 'data');
        fs.mkdirSync(inside, {recursive: true});
        const w = await spawnOne(t.base, mode, [{path: declaredAs(inside), access: 'rw'}, {path: declaredAs(path.join(t.base, 'd')), access: 'rw'}],
          'pin-data', {options: {moduleDataPath: store}});
        try {
          assert.deepStrictEqual(w.fsb.namespace.refused.map((r) => r.reason), [`overlaps countinghouse's ${store}`, `overlaps countinghouse's ${store}`]);
          assert.strictEqual(w.fsb.namespace.roots.filter((r) => r.name === 'declared').length, 0);
          assert.strictEqual(sharedLocks().keysUnder(t.base).length, 0);
        } finally { await closeAll([w]); }
      });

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

  it('a writer that gives up its place at the head of a lock\'s queue lets the readers behind it in', async () => {
    const {RwLock} = require('../../lib/fs-broker/rwlock');
    const lock = new RwLock();
    await lock.acquire(false);
    const ac = new AbortController();
    const writer = lock.acquire(true, ac.signal);
    const reader = lock.acquire(false);
    assert.strictEqual(await turnState(reader), 'waits', 'the reader queued behind the writer');
    ac.abort();
    assert.strictEqual(await turnState(writer), 'ECANCELED');
    assert.strictEqual(await turnState(reader), 'granted');
    assert.strictEqual(lock.queue.length, 0);
    lock.release(false);
    lock.release(false);
    assert.ok(lock.readers === 0 && lock.writer === false);
  });

  // (a wait past its bound or deadline, its signal aborted already: a free
  // lock is still taken at once; a held one is refused, nothing queued)
  it('a lock asked for with its signal aborted already is taken if free, and refused without queuing if not', async () => {
    const {RwLock} = require('../../lib/fs-broker/rwlock');
    const lock = new RwLock();
    const ac = new AbortController();
    ac.abort();
    assert.strictEqual(await turnState(lock.acquire(false, ac.signal)), 'granted');
    await lock.acquire(false);
    assert.strictEqual(await turnState(lock.acquire(true, ac.signal)), 'ECANCELED');
    assert.strictEqual(lock.queue.length, 0);
    lock.release(false);
    lock.release(false);
    assert.ok(lock.readers === 0 && lock.writer === false);
  });

  // (a spawn's walk cut at one shared key still takes the free ones after
  // it, without waiting, so it doesn't walk them unheld)
  it('a wait cut at one key still takes each later key that is free, without waiting', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const roots = [{real: '/srv/a', host: '/srv/a', writable: true}, {real: '/srv/b', host: '/srv/b', writable: true}];
    const drops = [locks.register(roots), locks.register(roots)];
    const a = locks.keysOver(['/srv/a']);
    const both = locks.keysOver(['/srv/a', '/srv/b']);
    const stuck = await locks.acquire(a, new Set(a));
    const ac = new AbortController();
    // (asked for first: the walk's wait queues as it is asked for)
    const queued = locks.queued();
    const walking = locks.acquire(both, null, ac.signal);
    await queued;
    ac.abort();
    const walked = await walking;
    assert.strictEqual(walked.cut, true);
    assert.deepStrictEqual(walked.map(([key, , , loose]) => [key, loose]), [[both[1], false]]);
    const other = locks.acquire(locks.keysOver(['/srv/b']), new Set(locks.keysOver(['/srv/b'])));
    assert.strictEqual(await turnState(other.then(() => undefined)), 'waits', 'a change in b ran while the walk held it');
    locks.release(walked, false);
    locks.release(await other);
    locks.release(stuck);
    drops.forEach((d) => d());
    assert.strictEqual(locks.keysUnder('/srv').length, 0);
  });

  // (a key passed because its entry was gone when the call came to it, then
  // registered again before the call's check: the call holds nothing there,
  // so the check fails and the call takes its keys again)
  it('a key passed as gone, registered again before the check, fails the check', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const writer = {real: '/srv/w', host: '/srv/w', writable: true};
    const dropY = locks.register([writer]);
    const dropX = locks.register([{real: '/srv/w/q', host: '/srv/w/q', writable: false}]);
    const keys = locks.keysOver(['/srv/w/q']);
    assert.strictEqual(keys.length, 1);
    dropY();
    const held = await locks.acquire(keys, null);
    assert.strictEqual(held.length, 0, 'the key had no entry');
    const dropY2 = locks.register([writer]);
    try {
      assert.strictEqual(locks.stillHolds(held, keys, ['/srv/w/q']), false, 'the call held nothing over the writer registered again, and went on');
      const again = await locks.acquire(locks.keysOver(['/srv/w/q']), null);
      assert.strictEqual(again.length, 1);
      assert.strictEqual(locks.stillHolds(again, locks.keysOver(['/srv/w/q']), ['/srv/w/q']), true);
      locks.release(again);
    } finally {
      locks.release(held);
      dropX();
      dropY2();
    }
  });

  // (a change that never ran -- a wait cut, keys taken again, a closed
  // broker -- doesn't move the count, so no sharer drops its caches)
  it('a hold let go without its act running leaves the change count as it was', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const drop = locks.register([{real: '/srv/w', host: '/srv/w', writable: true}]);
    const keys = locks.keysOver(['/srv/w']);
    const seen = new Map();
    locks.changed(await locks.acquire(keys, null).then((h) => { locks.release(h); return h; }), seen);
    const unrun = await locks.acquire(keys, new Set(keys));
    locks.release(unrun, false);
    const look = await locks.acquire(keys, null);
    assert.strictEqual(locks.changed(look, seen), false, 'a hold whose act never ran seen as a change');
    locks.release(look);
    const ran = await locks.acquire(keys, new Set(keys));
    locks.release(ran);
    const after = await locks.acquire(keys, null);
    assert.strictEqual(locks.changed(after, seen), true);
    locks.release(after);
    drop();
  });

  // (a failure other than a wait given up, part way through: what was
  // taken is let go, so a key's counted calls still drain)
  it('an unexpected failure part way through taking the keys lets go of the ones taken', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const dropA = locks.register([{real: '/srv/a', host: '/srv/a', writable: true}]);
    const roots = [{real: '/srv/b', host: '/srv/b', writable: true}];
    const dropsB = [locks.register(roots), locks.register(roots)];
    const both = locks.keysOver(['/srv/a', '/srv/b']);
    assert.strictEqual(both.length, 2);
    const b = locks.entries.get(both[1]);
    b.lock.acquire = () => Promise.reject(new Error('the lock broke'));
    await assert.rejects(locks.acquire(both, null), /the lock broke/);
    assert.strictEqual(locks.entries.get(both[0]).loose, 0, 'the key taken first still counted');
    assert.strictEqual(locks.entries.get(both[0]).users, 1);
    dropA();
    dropsB.forEach((d) => d());
    assert.strictEqual(locks.keysUnder('/srv').length, 0);
  });

  it('a root only one broker has registered is held by none: its calls never wait for each other', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const drop = locks.register([{real: '/srv/w', host: '/srv/w', writable: true}]);
    const keys = locks.keysOver(['/srv/w']);
    const a = await locks.acquire(keys, new Set(keys));
    const b = locks.acquire(keys, new Set(keys));
    assert.strictEqual(await turnState(b.then(() => undefined)), 'granted');
    locks.release(a);
    locks.release(await b);
    drop();
    assert.strictEqual(locks.keysUnder('/srv').length, 0);
  });

  // (x's change under way while W was x's alone; y registers, then walks:
  // the walk waits for x's change, and x's next change, started meanwhile,
  // waits for the walk)
  it('a root a second registration shares waits for the calls made while it was one broker\'s; a call started meanwhile waits behind them', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const root = [{real: '/srv/w', host: '/srv/w', writable: true}];
    const dropX = locks.register(root);
    const keys = locks.keysOver(['/srv/w']);
    const first = await locks.acquire(keys, new Set(keys));
    const dropY = locks.register(root);
    const walk = locks.acquire(locks.keysOver(['/srv/w']), null);
    assert.strictEqual(await turnState(walk.then(() => undefined)), 'waits', 'the walk ran during x\'s change');
    const next = locks.acquire(keys, new Set(keys));
    assert.strictEqual(await turnState(next.then(() => undefined)), 'waits', 'a change started during the drain ran beside the first');
    locks.release(first);
    assert.strictEqual(await turnState(walk.then(() => undefined)), 'granted');
    assert.strictEqual(await turnState(next.then(() => undefined)), 'waits', 'x\'s next change ran during the walk');
    locks.release(await walk);
    assert.strictEqual(await turnState(next.then(() => undefined)), 'granted');
    locks.release(await next);
    dropX();
    dropY();
    assert.strictEqual(locks.keysUnder('/srv').length, 0);
  });

  it('a root registered again, with no change made under it since, is seen as moved', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const seen = new Map();
    const once = async() => {
      const drop = locks.register([{real: '/srv/w', host: '/srv/w', writable: true}]);
      const held = await locks.acquire(locks.keysOver(['/srv/w']), null);
      const moved = locks.changed(held, seen);
      locks.release(held);
      drop();
      return moved;
    };
    assert.strictEqual(await once(), true);
    assert.strictEqual(await once(), true, 'the second registration seen as the first');
  });

  // (a key whose last broker closed, registered again: its last change is
  // never a value a broker already saw)
  it('a root\'s lock dropped and registered again never repeats a change count a broker saw', async () => {
    const {RootLocks} = require('../../lib/fs-broker/root-locks');
    const locks = new RootLocks('linux');
    const seen = new Map();
    const once = async() => {
      const drop = locks.register([{real: '/srv/w', host: '/srv/w', writable: true}]);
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
