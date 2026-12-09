'use strict';

// LM1 B2, Task 3 (plan 2026-11-11-lm1-store-and-identity.md, Review Focus
// 1-3): the local store's persisted maps. Several processes may share one
// --storePath (reviewer's ruling, 2026-11-11): every write takes the store
// lock, re-reads the file, applies this process's dirty keys over it and
// renames a temp file into place, so no file is replaced whole.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {openJsonFile, withStoreLock} = require('../../lib/store/json-file');

const ROOT = path.resolve(__dirname, '../..');
const MOD = path.join(ROOT, 'lib', 'store', 'json-file');

function tmpStore() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ch-store-04-'));
}

// A holder whose lock was taken over while it held it (a stall past LIVE_STALE_MS, or the wall clock jumping during the hold)
// never puts its copy down over the taker's committed write: its write fails ELOCKLOST, its dirty keys kept, and update() and
// flush() try it again once with a fresh wait (the stall was past any wait), the file read again
describe('store 04: a write whose lock was taken over before it was put down', function() {
  this.timeout(60000);
  const lostTmp = require('../helpers/test-tmp').forFile(['ch-store04-lost-']);
  const {forTests} = require(MOD);
  afterEach(() => { forTests.clock(); forTests.beforePutDown(null); });
  const sleeper = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
  const takerLock = (pid) => JSON.stringify({pid, startId: 't1', instance: 'taker', n: 1, at: Date.now()});
  const waiting = (dir) => fs.readdirSync(dir).some((n) => n.startsWith('.lock.waiting.'));
  async function until(check, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (check()) return true; await new Promise((resolve) => setTimeout(resolve, 20)); }
    return false;
  }

  it('update(): lost past its deadline, it waits again for the taker, then writes on the taker\'s file: both kept', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    let live = null; let f = null;
    try {
      live = sleeper(); f = openJsonFile(file);
      let runs = 0;
      const done = new Promise((resolve) => f.update('a', () => {
        runs++;
        if (runs === 1) {
          // (inside this hold: it stalled past the update's whole wait, and another process took the lock over and wrote)
          forTests.clock({mono: 30000});
          fs.writeFileSync(lock, takerLock(live.pid)); fs.writeFileSync(file, JSON.stringify({b: 'B'}));
        }
        return 'A';
      }, (err, value) => resolve({err, value})));
      // (the taker lets go once this process is seen waiting for it again)
      assert.ok(await until(() => waiting(dir)), 'it waits for the lock again');
      fs.unlinkSync(lock);
      const got = await done;
      assert.strictEqual(got.err, null, got.err && got.err.message);
      assert.deepStrictEqual([got.value, runs], ['A', 2]);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 'B', a: 'A'}, 'the taker\'s write kept, this one made again on it');
    } finally { if (f != null) f.close(); if (live != null) live.kill('SIGKILL'); }
  });

  it('update(): lost twice, it answers ELOCKLOST, never a throw', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      let runs = 0;
      // (each time: the lock taken over and let go before this write is put down)
      const got = await new Promise((resolve) => f.update('a', () => { runs++; fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: runs})); return 'A'; }, (err, value) => resolve({err, value})));
      assert.strictEqual(got.err && got.err.code, 'ELOCKLOST', got.err && got.err.message);
      assert.strictEqual(got.err.message, `this process could not confirm its hold on the store lock ${lock} before this write completed (another holder may have taken it over)`);
      assert.strictEqual(runs, 2);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 2}, 'never put down over the taker\'s');
    } finally { f.close(); }
  });

  it('flush(): lost past its wait, it takes the lock again and writes on the taker\'s file: both kept', () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      let once = false;
      forTests.beforePutDown(() => {
        if (once) return; once = true;
        // (the hold stalled past flush()'s whole wait; another process took the lock, wrote, and let go)
        forTests.clock({mono: 30000}); fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: 'B'}));
      });
      f.set('a', 'A'); f.flush();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 'B', a: 'A'});
    } finally { f.close(); }
  });

  it('a lock that can\'t be read is not a lost one: the write fails as itself', async function() {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) this.skip();
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      forTests.beforePutDown(() => fs.chmodSync(lock, 0));
      const got = await new Promise((resolve) => f.update('a', () => 'A', (err) => resolve(err)));
      assert.strictEqual(got && got.code, 'EACCES', got && got.message);
      assert.ok(!fs.existsSync(file), 'nothing put down');
    } finally { forTests.beforePutDown(null); try { fs.chmodSync(lock, 0o600); } catch (e) { /* gone */ } f.close(); }
  });

  it('writeNow(): lost once, it takes the lock again at once and writes on the taker\'s file: both kept', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      let once = false;
      forTests.beforePutDown(() => { if (once) return; once = true; fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: 'B'})); });
      f.set('a', 'A');
      const err = await new Promise((resolve) => f.writeNow(resolve));
      assert.strictEqual(err, null, err && err.message);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 'B', a: 'A'});
    } finally { f.close(); }
  });

  it('Windows: a read of the lock refused while a taker\'s release is pending is read again, and the loss is seen', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    const real = fs.readFileSync;
    let refusals = 0;
    forTests.refuseAsWindows(true);
    try {
      let once = false;
      forTests.beforePutDown(() => {
        if (once) return; once = true;
        // (taken over, written and let go; the taker's delete still pending: the next reads of the lock are refused)
        fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: 'B'})); refusals = 3;
      });
      fs.readFileSync = function(p, ...rest) {
        if (refusals > 0 && String(p) === lock) { refusals--; throw Object.assign(new Error(`EPERM: operation not permitted, open '${p}'`), {code: 'EPERM', syscall: 'open', path: String(p)}); }
        return real.call(this, p, ...rest);
      };
      const got = await new Promise((resolve) => f.update('a', () => 'A', (err, value) => resolve({err, value})));
      assert.strictEqual(got.err, null, got.err && got.err.message);
      assert.deepStrictEqual(JSON.parse(real.call(fs, file, 'utf8')), {b: 'B', a: 'A'}, 'never put down over the taker\'s');
    } finally { fs.readFileSync = real; forTests.refuseAsWindows(false); f.close(); }
  });

  it('Windows: a read of the lock refused for the whole check is a lost hold (never taken for held): the write is made again', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    const real = fs.readFileSync;
    let refusing = false;
    let checks = 0;
    forTests.refuseAsWindows(true);
    try {
      // (the first check's read refused, and refused past its 250 ms: a delete pending, a scanner's handle. The monotonic
      // clock moved past the check's window at that refusal stands for the reads refused all that time; the reads after it,
      // the release's included, are not refused)
      forTests.beforePutDown(() => { checks++; refusing = checks === 1; });
      fs.readFileSync = function(p, ...rest) {
        if (refusing && String(p) === lock) {
          refusing = false;
          forTests.clock({mono: 1000});
          throw Object.assign(new Error(`EPERM: operation not permitted, open '${p}'`), {code: 'EPERM', syscall: 'open', path: String(p)});
        }
        return real.call(this, p, ...rest);
      };
      const got = await new Promise((resolve) => f.update('a', () => 'A', (err, value) => resolve({err, value})));
      assert.strictEqual(got.err, null, got.err && got.err.message);
      assert.strictEqual(checks, 2, 'the refused check counts as lost: the write is made again under a new hold');
      assert.deepStrictEqual(JSON.parse(real.call(fs, file, 'utf8')), {a: 'A'});
    } finally { fs.readFileSync = real; forTests.refuseAsWindows(false); f.close(); }
  });

  it('a hold past the cap is lost before its rename, the lock still its own (another process may take it any moment)', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      let checks = 0;
      // (the first hold stalls past the cap by the wall clock; the second is taken after the jump, so is fresh)
      forTests.beforePutDown(() => { checks++; if (checks === 1) forTests.clock({wall: 121000}); });
      const got = await new Promise((resolve) => f.update('a', () => 'A', (err, value) => resolve({err, value})));
      assert.strictEqual(got.err, null, got.err && got.err.message);
      assert.strictEqual(checks, 2, 'past the cap: lost, made again');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {a: 'A'});
    } finally { f.close(); }
  });

  it('the scheduled write (kv.json): lost before its rename, never put down over the taker\'s; made again on it', async () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const file = path.join(dir, 'kv.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      let checks = 0;
      forTests.beforePutDown(() => { checks++; if (checks === 1) { fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: 'B'})); } });
      f.set('a', 'A');
      assert.ok(await until(() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).a === 'A'; } catch (e) { return false; } }), 'the scheduled write was made again');
      assert.ok(checks >= 2);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 'B', a: 'A'}, 'the taker\'s write kept');
    } finally { f.close(); }
  });

  it('a release past the cap, the taker\'s lock in place (wall +121 s): the taker\'s lock is left', () => {
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const lock = path.join(dir, '.lock');
    const live = sleeper();
    try {
      const theirs = takerLock(live.pid);
      // (the past-cap release goes through the takeover's exclusion: its intent file counted, so the path is shown to run)
      const write = fs.writeFileSync;
      let intents = 0;
      fs.writeFileSync = function(target) { if (path.basename(String(target)).startsWith('.lock.takeover.')) intents++; return write.apply(this, arguments); };
      try {
        withStoreLock(dir, () => { forTests.clock({wall: 121000}); write(lock, theirs); });
      } finally { fs.writeFileSync = write; }
      assert.ok(intents >= 1, 'the release past the cap went through the takeover\'s exclusion');
      assert.strictEqual(fs.readFileSync(lock, 'utf8'), theirs, 'the release removed the taker\'s lock');
    } finally { live.kill('SIGKILL'); }
  });

  it('assertHeld: its own hold passes; no hold is ENOHOLD (another spelling too); a hold taken over is ELOCKLOST', () => {
    const {assertHeld} = require(MOD);
    const dir = lostTmp.mkdtemp('ch-store04-lost-'); const lock = path.join(dir, '.lock');
    assert.throws(() => assertHeld(dir), {code: 'ENOHOLD', message: `no hold on the store lock ${lock} in this process`});
    withStoreLock(dir, () => {
      assertHeld(dir);
      assert.throws(() => assertHeld(dir + path.sep), {code: 'ENOHOLD'}, 'the same path string as withStoreLock was given');
      fs.unlinkSync(lock);
      assert.throws(() => assertHeld(dir), {code: 'ELOCKLOST'});
    });
  });

  it('assertHeld: past the cap is ELOCKLOST, except for a store whose live holders are never stale', () => {
    const {assertHeld, tryLock} = require(MOD);
    for (const [liveHolderStale, code] of [[true, 'ELOCKLOST'], [false, null]]) {
      const dir = lostTmp.mkdtemp('ch-store04-lost-');
      const release = tryLock(dir, {liveHolderStale});
      assert.strictEqual(typeof(release), 'function', 'taken');
      try {
        forTests.clock({mono: 121000});
        if (code == null) assertHeld(dir); else assert.throws(() => assertHeld(dir), {code});
      } finally { forTests.clock(); release(); }
    }
  });

  lostTmp.hooks();
});

// A rename refused as Windows refuses one over a file another process has open is tried again for a moment, the temp
// file kept and the hold checked before each try: in update() one event-loop turn apart, in flush() in a short loop;
// at most 50 tries or 50 ms an attempt, then the write backs off as before. Counted, never timed
describe('store 04: a refused rename is tried again for a moment before the write backs off', function() {
  this.timeout(30000);
  const rtTmp = require('../helpers/test-tmp').forFile(['ch-store04-rt-']);
  const {forTests} = require(MOD);
  const realRename = fs.renameSync;
  let refuseNext = 0;
  let tried = 0;
  let onTry = null;
  let only = null;    // (a file whose renames alone are refused and counted; null: every store file's)
  // (the time budget made wide, so the count decides and no runner's timing does; the time bound has its own test, by
  // the store's monotonic clock)
  before(() => { forTests.refuseAsWindows(true); forTests.renameTryMs(60000); });
  after(() => { forTests.refuseAsWindows(false); forTests.renameTryMs(null); forTests.clock(); });
  beforeEach(() => {
    refuseNext = 0; tried = 0; onTry = null; only = null;
    fs.renameSync = function(from, to) {
      if (String(to).endsWith('.json') && String(from).includes('.tmp-') && (only == null || String(to) === only)) {
        tried++;
        if (onTry != null) onTry(tried);
        if (refuseNext > 0) { refuseNext--; throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'rename'}); }
      }
      return realRename.apply(this, arguments);
    };
  });
  afterEach(() => { fs.renameSync = realRename; forTests.beforePutDown(null); });
  const temps = (dir) => fs.readdirSync(dir).filter((n) => n.includes('.tmp-'));

  it('update(): refused 10 times, the 11th try lands in the same attempt (fn run once, the hold checked before each try)', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      let runs = 0; let checks = 0;
      forTests.beforePutDown(() => { checks++; });
      refuseNext = 10;
      const got = await new Promise((resolve) => f.update('k', () => { runs++; return 'v'; }, (err, value) => resolve({err, value})));
      assert.strictEqual(got.err, null, got.err && got.err.message);
      assert.deepStrictEqual([got.value, runs, tried, checks], ['v', 1, 11, 11]);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'v'});
      assert.deepStrictEqual(temps(dir), []);
    } finally { f.close(); }
  });

  // A synchronous taker in this process (a flush, a close, the exit's; writeNow) during a held retry settles it first --
  // the rest of the one budget tried at once, only the rename -- never waits on its own process's hold. The update's
  // answer is queued, given once, never inside the taker's call; the registry is empty after
  const turns = (n) => new Promise((resolve) => { let i = 0; const next = () => (++i >= n ? resolve() : setImmediate(next)); setImmediate(next); });
  for (const [taker, take] of [
    ['flush() of another map in the store', (dir) => { const g = openJsonFile(path.join(dir, 'g.json')); g.set('x', 1); g.flush(); g.close(); return null; }],
    ['writeNow() of another map in the store', (dir) => { const g = openJsonFile(path.join(dir, 'g.json')); g.set('x', 1); let said; g.writeNow((err) => { said = err; }); g.close(); return said; }],
    ['the exit\'s flushAll', () => { forTests.flushAll(); return null; }],
    ['close() of the map itself, nothing else dirty', (dir, f) => { f.close(); return null; }]
  ]) {
    it(`update(): ${taker} during a held retry settles it: the write lands, answered once and after the taker's call`, async () => {
      const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
      const f = openJsonFile(file);
      try {
        let runs = 0;
        let answers = 0;
        let inTaker = false;
        let answeredInTaker = false;
        refuseNext = 4;
        const done = new Promise((resolve) => f.update('k', () => { runs++; return 'v'; }, (err) => { answers++; if (inTaker) answeredInTaker = true; resolve(err); }));
        // (the first try refused: the hold kept, the retry registered)
        assert.strictEqual(forTests.heldRetries(), 1);
        inTaker = true;
        const said = take(dir, f);
        inTaker = false;
        assert.strictEqual(said == null ? null : said.code, null, 'not EBUSY: settled first');
        assert.strictEqual(forTests.heldRetries(), 0, 'its entry removed');
        assert.strictEqual(await done, null);
        await turns(5);
        assert.deepStrictEqual([runs, answers, answeredInTaker], [1, 1, false]);
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).k, 'v');
        assert.deepStrictEqual(temps(dir), []);
      } finally { f.close(); }
    });
  }

  it('update(): a settle never starts a fresh budget: refused to its end, the write backs off as any refused one does, and lands later', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      // (60 refusals of m.json's renames: the hold's 50 tries, shared by the timer's and the settle's, then a later attempt)
      only = file;
      refuseNext = 60;
      let runs = 0;
      const done = new Promise((resolve) => f.update('k', () => { runs++; return 'v'; }, (err) => resolve(err)));
      // (some tries made by the hold's own turns first, bounded on the count seen)
      for (let i = 0; i < 10000 && tried < 3; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.ok(tried >= 3, String(tried));
      const g = openJsonFile(path.join(dir, 'g.json'));
      g.set('x', 1);
      const before = tried;
      g.flush();
      g.close();
      // (the one budget: the hold's 50 tries in all, the timer's and the settle's -- never a fresh count at the settle)
      assert.ok(before >= 3, String(before));
      assert.strictEqual(tried, 50, 'the settle went on with the hold\'s budget, never a fresh one');
      assert.strictEqual(forTests.heldRetries(), 0);
      assert.strictEqual(await done, null);
      assert.ok(runs >= 2, 'made again in a later attempt');
      assert.deepStrictEqual(temps(dir), []);
    } finally { f.close(); }
  });

  it('the time bound: past 50 ms from the first try (the store\'s monotonic clock moved), the hold gives up and the write backs off', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    forTests.renameTryMs(null);
    try {
      refuseNext = 8;
      let runs = 0;
      let firstHold = null;
      // (at the 2nd try the clock is moved past the budget: the 2nd is the hold's last, whatever the runner's timing before it)
      onTry = (n) => { if (n === 2) forTests.clock({mono: 60}); };
      const got = await new Promise((resolve) => f.update('k', () => { runs++; if (runs === 2) firstHold = tried; return 'v'; }, (err) => resolve(err)));
      assert.strictEqual(got, null, got && got.message);
      assert.strictEqual(firstHold, 2, 'the first hold stopped at the try the clock passed its budget');
      assert.ok(runs >= 2);
    } finally { forTests.renameTryMs(60000); forTests.clock(); f.close(); }
  });

  it('withStoreLock taken directly under another spelling of the folder settles the held retry first (the lock\'s own key)', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      refuseNext = 4;
      let answers = 0;
      const done = new Promise((resolve) => f.update('k', () => 'v', (err) => { answers++; resolve(err); }));
      assert.strictEqual(forTests.heldRetries(), 1);
      let ran = false;
      withStoreLock(path.join(dir, '.') + path.sep, () => { ran = true; }, 100);
      assert.ok(ran, 'the lock taken, not waited on as busy');
      assert.strictEqual(forTests.heldRetries(), 0);
      assert.strictEqual(await done, null);
      assert.strictEqual(answers, 1);
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).k, 'v');
    } finally { f.close(); }
  });

  it('the exit\'s flushAll settles a held retry of a map already closed (its own loop, not a flush)', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    f.close();
    refuseNext = 4;
    const done = new Promise((resolve) => f.update('k', () => 'v', (err) => resolve(err)));
    assert.strictEqual(forTests.heldRetries(), 1);
    forTests.flushAll();
    assert.strictEqual(forTests.heldRetries(), 0);
    assert.strictEqual(await done, null);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).k, 'v');
    assert.deepStrictEqual(temps(dir), []);
  });

  it('flush(): the hold checked before every try; the clock past the budget at try 2 ends the hold there', () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    forTests.renameTryMs(null);
    try {
      let checks = 0;
      const checksAt = [];
      forTests.beforePutDown(() => { checks++; });
      // (refused 3 times: the clock moved at try 2, so the first hold makes 2, and a later hold lands)
      refuseNext = 3;
      onTry = (n) => { checksAt.push(checks); if (n === 2) forTests.clock({mono: 60}); };
      f.set('k', 'v');
      f.flush();
      assert.deepStrictEqual(checksAt.slice(0, 2), [1, 2], 'a check before each try');
      assert.strictEqual(tried, 4);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'v'});
    } finally { forTests.renameTryMs(60000); forTests.clock(); f.close(); }
  });

  it('update(): a hold that tries again and gives up keeps its wait\'s since: its next busy attempt announces the same one', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
    const f = openJsonFile(file);
    forTests.renameTries(3);
    // (this process's fresh announcements' sinces: a retired one is not fresh)
    const sinces = () => announcements(dir).filter((w) => w.pid === process.pid && forTests.fresh(w)).map((w) => w.since);
    try {
      // (busy first, so it waits and announces; let go once it has)
      fs.writeFileSync(lock, JSON.stringify({pid: sleeper.pid, startId: 't1', instance: 'other', n: 1, at: Date.now()}));
      refuseNext = 3;
      // (the hold's 3 tries refused: at the 3rd the lock is planted again, so its next attempt is busy and waits again)
      onTry = (n) => { if (n === 3) setImmediate(() => fs.writeFileSync(lock, JSON.stringify({pid: sleeper.pid, startId: 't1', instance: 'other', n: 2, at: Date.now()}))); };
      const done = new Promise((resolve) => f.update('k', () => 'v', (err) => resolve(err)));
      const seen = [];
      for (let i = 0; i < 2000 && seen.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const s = sinces();
        if (s.length > 0 && fs.existsSync(lock)) { seen.push(s[0]); fs.unlinkSync(lock); }
      }
      assert.strictEqual(seen.length, 2, `announced in both busy phases: ${JSON.stringify(seen)}`);
      assert.strictEqual(seen[0], seen[1], 'the same since after the hold gave up');
      assert.strictEqual(await done, null);
    } finally { forTests.renameTries(null); sleeper.kill('SIGKILL'); try { fs.unlinkSync(lock); } catch (e) { /* gone */ } f.close(); }
  });

  it('update(): its own hold record gone between tries is a hold lost (ELOCKLOST), never an answer of success', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      let runs = 0;
      refuseNext = 2;
      // (the record replaced after the 2nd try, the lock file left as it is: a takeover and a new hold of this copy's)
      onTry = (n) => { if (n === 2) forTests.dropHoldRecord(dir); };
      const got = await new Promise((resolve) => f.update('k', () => { runs++; return 'v'; }, (err) => resolve(err)));
      assert.strictEqual(got, null, got && got.message);
      assert.strictEqual(runs, 2, 'made again under a new hold, not answered from the lost one');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).k, 'v');
    } finally { f.close(); }
  });

  it('a write\'s temp whose removal is refused is tried again at a later take, never left for good', () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    const realUnlink = fs.unlinkSync;
    let refuseUnlink = true;
    try {
      // (the rename failing otherwise than refused -- EXDEV -- and the temp's removal refused once)
      fs.renameSync = function(from, to) { if (String(from).includes('.tmp-') && String(to) === file) throw Object.assign(new Error('EXDEV'), {code: 'EXDEV', syscall: 'rename'}); return realRename.apply(this, arguments); };
      fs.unlinkSync = function(p) { if (refuseUnlink && String(p).includes('.tmp-')) { refuseUnlink = false; throw Object.assign(new Error('EBUSY'), {code: 'EBUSY', syscall: 'unlink'}); } return realUnlink.apply(this, arguments); };
      f.set('k', 'v');
      f.flush();
      assert.ok(forTests.leftTmps().some((t) => t.includes('.tmp-')), JSON.stringify(forTests.leftTmps()));
      fs.renameSync = realRename;
      fs.unlinkSync = realUnlink;
      // (another copy's write temp, which this one never made: never removed -- only the names this copy recorded are)
      const theirs = path.join(dir, `m.json.tmp-${process.pid}-${'f'.repeat(16)}-1`);
      fs.writeFileSync(theirs, '{}');
      // (the next take removes this copy's own)
      withStoreLock(dir, () => {});
      assert.deepStrictEqual(temps(dir), [path.basename(theirs)]);
      assert.ok(!forTests.leftTmps().some((t) => t.includes('m.json.tmp-')));
    } finally { fs.unlinkSync = realUnlink; f.close(); }
  });

  it('update(): a hold a taker\'s settle gives up keeps its wait (only the answer, or the exit, ends it)', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
    const f = openJsonFile(file);
    forTests.renameTries(5);
    const sinces = () => announcements(dir).filter((w) => w.pid === process.pid && forTests.fresh(w)).map((w) => w.since);
    try {
      fs.writeFileSync(lock, JSON.stringify({pid: sleeper.pid, startId: 't1', instance: 'other', n: 1, at: Date.now()}));
      only = file;
      refuseNext = 5;
      const done = new Promise((resolve) => f.update('k', () => 'v', (err) => resolve(err)));
      let first = null;
      for (let i = 0; i < 2000 && first == null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const s = sinces();
        if (s.length > 0 && fs.existsSync(lock)) { first = s[0]; fs.unlinkSync(lock); }
      }
      assert.ok(first != null, 'announced while busy');
      // (held, its rename refused: a taker settles it, the rest of the 5 refused; then the lock planted again)
      for (let i = 0; i < 2000 && forTests.heldRetries() === 0; i++) await new Promise((resolve) => setImmediate(resolve));
      const g = openJsonFile(path.join(dir, 'g.json'));
      g.set('x', 1);
      g.flush();
      g.close();
      fs.writeFileSync(lock, JSON.stringify({pid: sleeper.pid, startId: 't1', instance: 'other', n: 2, at: Date.now()}));
      let second = null;
      for (let i = 0; i < 2000 && second == null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const s = sinces();
        if (s.length > 0 && fs.existsSync(lock)) { second = s[0]; fs.unlinkSync(lock); }
      }
      assert.strictEqual(second, first, 'the same since after the settle gave up');
      assert.strictEqual(await done, null);
    } finally { forTests.renameTries(null); sleeper.kill('SIGKILL'); try { fs.unlinkSync(lock); } catch (e) { /* gone */ } f.close(); }
  });

  it('update(): a change made while the rename is tried again stays for the next write, never dropped', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      refuseNext = 3;
      onTry = (n) => { if (n === 2) f.set('later', 9); };
      const got = await new Promise((resolve) => f.update('k', () => 'v', (err) => resolve(err)));
      assert.strictEqual(got, null, got && got.message);
      assert.strictEqual(f.data.later, 9, 'kept in memory');
      f.flush();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'v', later: 9});
    } finally { f.close(); }
  });

  it('update(): refused on every try ends in the refusal it always gave, with its code and the wait; nothing put down, no temp file left', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      refuseNext = Infinity;
      // (the store's clock moved past update()'s 10 s at the first try: the hold makes its 50, then the deadline answers)
      onTry = (n) => { if (n === 1) forTests.clock({mono: 11000}); };
      const got = await new Promise((resolve) => f.update('k', () => 'v', (err) => resolve(err)));
      assert.strictEqual(got && got.code, 'EPERM', got && got.message);
      assert.match(got.message, /the rename over .* was still refused at update\(\)'s deadline, 10000 ms/);
      assert.strictEqual(tried, 50, 'the hold\'s whole count, then the deadline');
      assert.ok(!fs.existsSync(file), 'nothing put down');
      assert.deepStrictEqual(temps(dir), []);
    } finally { refuseNext = 0; forTests.clock(); f.close(); }
  });

  it('update(): a hold lost between tries is ELOCKLOST, never a rename over the taker\'s', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json'); const lock = path.join(dir, '.lock');
    const f = openJsonFile(file);
    try {
      let runs = 0;
      // (refused twice; before the third try the lock is taken over and the taker writes)
      refuseNext = 2;
      let checks = 0;
      forTests.beforePutDown(() => { checks++; if (checks === 3) { fs.unlinkSync(lock); fs.writeFileSync(file, JSON.stringify({b: 'B'})); } });
      const got = await new Promise((resolve) => f.update('k', () => { runs++; return 'v'; }, (err) => resolve(err)));
      assert.strictEqual(got, null, got && got.message);
      assert.strictEqual(runs, 2, 'made again under a new hold');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 'B', k: 'v'}, 'the taker\'s write kept');
      assert.deepStrictEqual(temps(dir), []);
    } finally { f.close(); }
  });

  it('flush(): at most 50 tries a hold, then the backoff; a later hold lands', () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    const realRead = fs.readFileSync;
    try {
      // (each hold reads the file once before its write: the tries counted at each read mark where a hold began)
      const atRead = [];
      fs.readFileSync = function(p, ...rest) { if (String(p) === file) atRead.push(tried); return realRead.call(this, p, ...rest); };
      refuseNext = 60;
      f.set('k', 'v');
      f.flush();
      fs.readFileSync = realRead;
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'v'});
      assert.strictEqual(tried, 61);
      const perHold = atRead.map((n, i) => (i + 1 < atRead.length ? atRead[i + 1] : tried) - n).filter((n) => n > 0);
      assert.ok(perHold.length >= 2 && perHold.every((n) => n <= 50), JSON.stringify(perHold));
      assert.strictEqual(perHold[0], 50, 'the first hold used its whole count');
    } finally { fs.readFileSync = realRead; f.close(); }
  });

  it('flush(): refused 10 times, the 11th try lands in the same hold', () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      refuseNext = 10;
      f.set('k', 'v');
      const realRead = fs.readFileSync;
      let reads = 0;
      fs.readFileSync = function(p, ...rest) { if (String(p) === file) reads++; return realRead.call(this, p, ...rest); };
      try { f.flush(); } finally { fs.readFileSync = realRead; }
      assert.strictEqual(tried, 11);
      assert.strictEqual(reads, 1, 'one hold');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'v'});
      assert.deepStrictEqual(temps(dir), []);
    } finally { f.close(); }
  });

  it('update(): at most 50 tries an attempt, then the backoff; a later attempt lands', async () => {
    const dir = rtTmp.mkdtemp('ch-store04-rt-'); const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    try {
      // (refused 60 times: the first attempt gives up within 50 tries, or sooner at its 50 ms; a later one lands. The tries
      // the first attempt made are those counted when fn runs again)
      refuseNext = 60;
      let runs = 0;
      let firstAttempt = null;
      const got = await new Promise((resolve) => f.update('k', () => { runs++; if (runs === 2) firstAttempt = tried; return 'v'; }, (err) => resolve(err)));
      assert.strictEqual(got, null, got && got.message);
      assert.ok(runs >= 2 && firstAttempt >= 1 && firstAttempt <= 50, `runs ${runs}, the first attempt's tries ${firstAttempt}`);
      assert.strictEqual(tried, 61);
    } finally { f.close(); }
  });

  rtTmp.hooks();
});

// The announcements in a store (#150): each process's own file, all in its
// name, .lock.waiting.<pid>-<startId>-<since>; its freshness, `at`, the
// file's mtime.
const announcements = (dir) => fs.readdirSync(dir).map((n) => /^\.lock\.waiting\.(\d+)-([tm]-?\d+)-(-?\d+)$/.exec(n)).filter((m) => m != null).map((m) => {
  try { return {pid: Number(m[1]), startId: m[2], since: Number(m[3]), at: fs.statSync(path.join(dir, m[0])).mtimeMs}; } catch (e) { return null; }
}).filter((w) => w != null);
const announceAs = (dir, pid, ageMs, startId, since = Date.now() - ageMs) => {
  const file = path.join(dir, `.lock.waiting.${pid}-${startId}-${since}`);
  const at = Date.now() - ageMs;
  fs.writeFileSync(file, '');
  fs.utimesSync(file, at / 1000, at / 1000);
};
// a process's start as an announcement records it: on Linux its start in
// clock ticks since boot (/proc), else a stand-in (only a process's own pid
// is compared there)
const startIdOf = (pid) => {
  if (process.platform !== 'linux') return 'm1';
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return `t${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
};
// a live process, with its startId
async function sleeperProcess() {
  const p = spawn(process.execPath, ['-e', 'process.stdout.write("up"); setTimeout(() => {}, 20000)'], {stdio: ['ignore', 'pipe', 'ignore']});
  await new Promise((resolve) => p.stdout.once('data', resolve));
  return {pid: p.pid, startId: startIdOf(p.pid), kill: () => p.kill()};
}

function child(script) {
  return spawnSync(process.execPath, ['-e', `const {openJsonFile, withStoreLock, flushAllOnExit} = require(${JSON.stringify(MOD)});\n${script}`],
    {cwd: ROOT, encoding: 'utf8', timeout: 30000});
}

describe('store 04: the persisted maps (LM1 B2)', function() {
  this.timeout(60000);

  // (under Node's permission model, --hardened's: a Node whose model refuses
  // fsync (24.21) refused every write of the store; there the store writes
  // its files opened for synchronous writes instead, and a Node that allows
  // fsync keeps it)
  const permDirs = require('../helpers/test-tmp').forFile(['ch-store-04-perm-']);
  it('under the permission model, write granted to the store only: a probe, an update and a flush are written, synced the way that Node allows', () => {
    const dir = permDirs.mkdtemp('ch-store-04-perm-');
    const file = path.join(dir, 'm.json');
    const script = `const fs = require('fs');
      const mod = require(${JSON.stringify(MOD)});
      // (whether this Node's model refuses fsync: the mode the store must take)
      let refused = false;
      const fd = fs.openSync(${JSON.stringify(path.join(dir, 'x'))}, 'w');
      try { fs.fsyncSync(fd); } catch (e) { refused = e.code === 'ERR_ACCESS_DENIED'; }
      fs.closeSync(fd); fs.unlinkSync(${JSON.stringify(path.join(dir, 'x'))});
      let probed = 'unset';
      mod.probeWrite(${JSON.stringify(dir)}, (e) => { probed = e == null ? null : (e.code || e.message); });
      if (probed !== null) { console.log(JSON.stringify({err: 'probe ' + probed})); process.exit(0); }
      const f = mod.openJsonFile(${JSON.stringify(file)});
      f.update('k', (v) => ({n: (v == null ? 0 : v.n) + 1}), (err) => {
        if (err != null) { console.log(JSON.stringify({err: err.code || err.message})); process.exit(0); }
        f.set('j', {m: 2});
        try { f.flush(); } catch (e) { console.log(JSON.stringify({err: e.code || e.message})); process.exit(0); }
        f.close();
        console.log(JSON.stringify({ok: true, mode: mod.syncMode(), refused}));
      });`;
    const r = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', `--allow-fs-write=${dir}`, '-e', script], {cwd: ROOT, encoding: 'utf8', timeout: 30000});
    const out = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() || '{}');
    assert.strictEqual(out.ok, true, r.stdout + r.stderr.slice(-800));
    // (the path that ran: synchronous writes exactly where fsync is refused)
    assert.strictEqual(out.mode, out.refused ? 'open' : 'fsync', JSON.stringify(out));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: {n: 1}, j: {m: 2}});
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-') || f.startsWith('.write-probe-')), []);
  });

  // (a probe file left by a process that ended between its write and its
  // unlink: removed at the next probe in the directory -- a file only, by
  // name, its process gone; never a link, a directory, or a live process's)
  it('probeWrite: proves the directory, leaves nothing; sweeps a gone process\'s probe file, never a link, a directory or a live process\'s', () => {
    const dir = permDirs.mkdtemp('ch-store-04-perm-');
    // (pids above any pid_max: never a live process, whatever the runner reuses)
    const dead = 4194311;
    fs.writeFileSync(path.join(dir, `.write-probe-${dead}`), '{}');
    fs.mkdirSync(path.join(dir, `.write-probe-${dead + 2}`));
    const other = path.join(dir, 'kept.json');
    fs.writeFileSync(other, '{}');
    const linkName = `.write-probe-${dead + 1}`;
    let linked = true;
    try { fs.symlinkSync(other, path.join(dir, linkName)); } catch (e) { linked = false; }
    const live = `.write-probe-${process.ppid}`;
    fs.writeFileSync(path.join(dir, live), '{}');
    let answer = 'unset';
    require(MOD).probeWrite(dir, (e) => { answer = e; });
    assert.strictEqual(answer, null);
    const left = fs.readdirSync(dir).sort();
    assert.ok(!left.includes(`.write-probe-${dead}`), 'the gone process\'s probe file removed');
    assert.ok(!left.includes(`.write-probe-${process.pid}`), 'its own probe file removed');
    assert.ok(fs.statSync(path.join(dir, `.write-probe-${dead + 2}`)).isDirectory(), 'a directory kept');
    assert.ok(left.includes(live), 'a live process\'s kept');
    if (linked) assert.ok(fs.lstatSync(path.join(dir, linkName)).isSymbolicLink(), 'a link kept, never followed');
    assert.strictEqual(fs.readFileSync(other, 'utf8'), '{}', 'the link\'s target untouched');
  });

  // (its own name taken by a link: the probe never follows it -- the target
  // never truncated -- and fails, so the first billed call is refused)
  it('probeWrite: a link at its own probe name is never followed: the probe fails, the target untouched', function() {
    const dir = permDirs.mkdtemp('ch-store-04-perm-');
    const target = path.join(dir, 'kept.json');
    fs.writeFileSync(target, '{"keep": true}');
    try { fs.symlinkSync(target, path.join(dir, `.write-probe-${process.pid}`)); } catch (e) { this.skip(); }
    let answer = 'unset';
    require(MOD).probeWrite(dir, (e) => { answer = e; });
    assert.ok(answer != null && answer.code === 'EEXIST', String(answer && answer.code));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"keep": true}');
    assert.ok(fs.lstatSync(path.join(dir, `.write-probe-${process.pid}`)).isSymbolicLink(), 'the link left as it was');
  });

  it('round-trips, and leaves no temp file', () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const a = openJsonFile(file);
    a.set('k', {n: 1});
    a.flush();
    a.close();
    assert.deepStrictEqual(openJsonFile(file).data, {k: {n: 1}});
    assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp-')), []);
  });

  it('writes once for several changes within the debounce', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const renames = [];
    const rename = fs.renameSync;
    fs.renameSync = (...a) => { renames.push(a[1]); return rename(...a); };
    try {
      const f = openJsonFile(file, {debounceMs: 100});
      f.set('a', 1);
      f.set('b', 2);
      f.delete('a');
      await new Promise((resolve) => setTimeout(resolve, 300));
      f.close();
    } finally {
      fs.renameSync = rename;
    }
    assert.strictEqual(renames.filter((r) => r === file).length, 1);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {b: 2});
  });

  it('a corrupt file at open: the map starts empty, and it holds no copy, so it never replaces the file (R-store-aside-locked)', () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    fs.writeFileSync(file, '{"half": ');
    const f = openJsonFile(file);
    assert.deepStrictEqual(f.data, {});
    f.close();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"half": ', 'neither moved nor replaced');
    assert.strictEqual(fs.readdirSync(dir).filter((e) => e.startsWith('m.json.corrupt-')).length, 0);
  });

  it('two processes writing disjoint keys to one store end with both sets on disk', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const writer = (tag) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', `
        const {openJsonFile} = require(${JSON.stringify(MOD)});
        const f = openJsonFile(${JSON.stringify(file)}, {debounceMs: 1});
        for (let i = 0; i < 200; i++) { f.set('${tag}' + i, i); if (i % 10 === 0) f.flush(); }
        f.flush();
      `], {stdio: ['ignore', 'ignore', 'pipe']});
      let err = '';
      p.stderr.on('data', (c) => { err += c; });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
    await Promise.all([writer('a'), writer('b')]);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(Object.keys(data).length, 400);
  });

  it('a key both processes set ends with the later write, and the other keys stay', () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const a = openJsonFile(file);
    const b = openJsonFile(file);
    a.set('shared', 'a');
    a.set('onlyA', 1);
    a.flush();
    b.set('shared', 'b');
    b.flush();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {shared: 'b', onlyA: 1});
  });

  it('takes over a lock whose process is gone', () => {
    const dir = tmpStore();
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: 999999, startMs: 1}));
    const f = openJsonFile(path.join(dir, 'm.json'));
    f.set('k', 1);
    f.flush();
    assert.strictEqual(fs.existsSync(path.join(dir, '.lock')), false);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')), {k: 1});
  });

  it('waits for a lock another process holds, then writes', async () => {
    const dir = tmpStore();
    const holder = spawn(process.execPath, ['-e', `
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      withStoreLock(${JSON.stringify(dir)}, () => { process.stdout.write('held\\n'); const t = Date.now(); while (Date.now() - t < 400) {} });
    `], {stdio: ['ignore', 'pipe', 'inherit']});
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const f = openJsonFile(path.join(dir, 'm.json'));
    f.set('k', 1);
    const started = Date.now();
    f.flush();
    assert.ok(Date.now() - started >= 100, 'the flush waited for the lock');
    await new Promise((resolve) => holder.on('exit', resolve));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')), {k: 1});
  });

  // On Windows a kill ends the process at once, with no handler run, so the
  // last unflushed writes are lost there (docs/deployment.md, "Local mode");
  // the clean stop below is what flushes on every system.
  (process.platform === 'win32' ? it.skip : it)('flushes on SIGTERM (POSIX)', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const p = spawn(process.execPath, ['-e', `
      const {openJsonFile, flushAllOnExit} = require(${JSON.stringify(MOD)});
      flushAllOnExit();
      const f = openJsonFile(${JSON.stringify(file)}, {debounceMs: 60000});
      f.set('k', 'kept');
      process.stdout.write('set\\n');
      setInterval(() => {}, 1000);
    `], {stdio: ['ignore', 'pipe', 'inherit']});
    await new Promise((resolve) => p.stdout.once('data', resolve));
    p.kill('SIGTERM');
    await new Promise((resolve) => p.on('exit', resolve));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'kept'});
  });

  it('flushes when the process ends on its own (a --stdio server\'s stop when stdin closes)', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const p = spawn(process.execPath, ['-e', `
      const {openJsonFile, flushAllOnExit} = require(${JSON.stringify(MOD)});
      flushAllOnExit();
      const f = openJsonFile(${JSON.stringify(file)}, {debounceMs: 60000});
      f.set('k', 'kept');
      process.stdin.on('end', () => process.exit(0));
      process.stdin.resume();
      process.stdout.write('set\\n');
    `], {stdio: ['pipe', 'pipe', 'inherit']});
    await new Promise((resolve) => p.stdout.once('data', resolve));
    p.stdin.end();
    assert.strictEqual(await new Promise((resolve) => p.on('exit', resolve)), 0);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {k: 'kept'});
  });

  it('writes the files and the store directory for the owner only', () => {
    if (process.platform === 'win32') return;
    const dir = path.join(tmpStore(), 'store');
    const f = openJsonFile(path.join(dir, 'm.json'));
    f.set('k', 1);
    f.flush();
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(dir, 'm.json')).mode & 0o777, 0o600);
  });

  it('withStoreLock runs its function and removes the lock', () => {
    const dir = tmpStore();
    assert.strictEqual(withStoreLock(dir, () => 42), 42);
    assert.strictEqual(fs.existsSync(path.join(dir, '.lock')), false);
    void child;
  });

  permDirs.hooks();
});

// The review of fa3e93f (B2): the lock's takeover and staleness, the event
// loop never blocked by a busy lock, a failed write retried, a corrupt file
// found while writing, and update() for read-modify-write across processes.
describe('store 04: the review of B2', function() {
  this.timeout(60000);

  it('takes over a lock carrying this pid that this module did not write (no start recorded)', () => {
    const dir = tmpStore();
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: process.pid, at: Date.now()}));
    const f = openJsonFile(path.join(dir, 'm.json'));
    f.set('k', 1);
    f.flush();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')), {k: 1});
  });

  // A lock is stale when its holder's process is gone, or when no holder is
  // readable after STALE_MS (one still being written): never by its age
  // alone, so a live writer held up past it (a slow fsync on a loaded
  // machine, a debugger, a long GC pause) never has its lock taken while it
  // writes, and two processes never write the file at once.
  it('takes over an empty lock older than a write can take, and a dead pid\'s lock', () => {
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'});
    for (const content of ['', JSON.stringify({pid: Number(dead.stdout), startMs: 1, at: Date.now()})]) {
      const dir = tmpStore();
      const lock = path.join(dir, '.lock');
      fs.writeFileSync(lock, content);
      const old = (Date.now() - 60000) / 1000;
      fs.utimesSync(lock, old, old);
      const f = openJsonFile(path.join(dir, 'm.json'));
      f.set('k', 1);
      f.flush();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')), {k: 1}, `lock ${JSON.stringify(content)}`);
    }
  });

  // A live holder's lock is taken over only past LIVE_STALE_MS (120 s), which
  // no write reaches: a slow live writer keeps it, a hung one cannot stop
  // the store's writes for good.
  it('a live process\'s lock is not taken at 30 s old; at 121 s it is', async () => {
    const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
    try {
      for (const [ageS, taken] of [[30, false], [121, true]]) {
        const dir = tmpStore();
        const lock = path.join(dir, '.lock');
        const held = JSON.stringify({pid: live.pid, startMs: 1, at: Date.now() - ageS * 1000});
        fs.writeFileSync(lock, held);
        const f = openJsonFile(path.join(dir, 'm.json'));
        f.set('k', 1);
        f.flush(); // a busy lock: waits LOCK_WAIT_MS, then warns and reschedules
        if (taken) {
          assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'm.json'), 'utf8')), {k: 1}, `${ageS} s: taken over and written`);
        } else {
          assert.strictEqual(fs.readFileSync(lock, 'utf8'), held, `${ageS} s: the live holder's lock is still its own`);
          assert.ok(!fs.existsSync(path.join(dir, 'm.json')), `${ageS} s: nothing was written while it held the lock`);
          // released, so the close's flush does not wait the whole wait again
          fs.unlinkSync(lock);
        }
        f.close();
      }
    } finally {
      live.kill('SIGKILL');
    }
  });

  function holdLock(dir, ms) {
    const holder = spawn(process.execPath, ['-e', `
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      withStoreLock(${JSON.stringify(dir)}, () => { process.stdout.write('held\\n'); const t = Date.now(); while (Date.now() - t < ${ms}) {} });
    `], {stdio: ['ignore', 'pipe', 'inherit']});
    return new Promise((resolve) => holder.stdout.once('data', () => resolve(holder)));
  }
  async function eventually(check, ms = 5000) {
    const until = Date.now() + ms;
    while (Date.now() < until) { if (check()) return true; await new Promise((resolve) => setTimeout(resolve, 25)); }
    return false;
  }

  it('a scheduled write does not block the event loop while another process holds the lock, and lands after', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const holder = await holdLock(dir, 800);
    const f = openJsonFile(file, {debounceMs: 10});
    f.set('k', 'late');
    let ticks = 0;
    const tick = setInterval(() => { ticks++; }, 10);
    await new Promise((resolve) => setTimeout(resolve, 500));
    clearInterval(tick);
    assert.ok(ticks >= 25, `the event loop ran ${ticks} ticks in 500 ms`);
    await new Promise((resolve) => holder.on('exit', resolve));
    assert.ok(await eventually(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).k === 'late'), 'written after the lock was free');
    f.close();
  });

  it('a write that failed is retried without another change', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const holder = await holdLock(dir, 2600);
    const f = openJsonFile(file, {debounceMs: 10});
    f.set('k', 'retried');
    await new Promise((resolve) => holder.on('exit', resolve));
    assert.ok(await eventually(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).k === 'retried'), 'retried');
    f.close();
  });

  it('a file found corrupt while writing is rewritten from this process\'s whole map', () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    f.set('a', 1); f.set('b', 2); f.set('c', 3);
    f.flush();
    fs.writeFileSync(file, '{"broken": ');
    f.set('d', 4);
    f.flush();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {a: 1, b: 2, c: 3, d: 4});
  });

  it('update() is a read-modify-write under the lock: two processes counting one key lose nothing', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const counter = () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', `
        const {openJsonFile} = require(${JSON.stringify(MOD)});
        const f = openJsonFile(${JSON.stringify(file)});
        let n = 0;
        const next = () => f.update('n', (v) => (v || 0) + 1, (err) => {
          if (err) { process.stderr.write(err.message); process.exit(1); }
          if (++n < 100) return next();
          f.close();
        });
        next();
      `], {stdio: ['ignore', 'ignore', 'pipe']});
      let err = '';
      p.stderr.on('data', (c) => { err += c; });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
    await Promise.all([counter(), counter()]);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n, 200);
  });

  // Windows: a file being deleted while a handle is open on it (delete
  // pending) refuses opens with EPERM until the handle closes. A lock in that
  // state is busy, not an error; one still refused at the deadline fails with
  // EPERM and the lock's path, as a genuine permission error would (the
  // reviewer's rule: retry only under the deadline, keep the code).
  const winIt = process.platform === 'win32' ? it : it.skip;
  // The lock under `dir` held in delete pending: -> close(), or null where
  // this Windows removes an open file's name at once (POSIX delete
  // semantics), so delete pending cannot be made here.
  function deletePendingLock(dir) {
    const lock = path.join(dir, '.lock');
    const fd = fs.openSync(lock, 'w');
    fs.unlinkSync(lock);
    try {
      fs.writeFileSync(lock, 'probe', {flag: 'wx'});
    } catch (e) {
      if (e.code === 'EPERM') return () => fs.closeSync(fd);
      fs.closeSync(fd);
      throw e;
    }
    fs.unlinkSync(lock);
    fs.closeSync(fd);
    return null;
  }

  winIt('update() waits while the lock is being deleted, then writes (Windows)', async function() {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const close = deletePendingLock(dir);
    if (close == null) return this.skip();   // POSIX delete semantics here: no delete pending to wait on
    const f = openJsonFile(file);
    setTimeout(close, 300);
    const value = await new Promise((resolve, reject) => f.update('n', (v) => (v || 0) + 1, (err, v) => (err ? reject(err) : resolve(v))));
    assert.strictEqual(value, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n, 1);
    f.close();
  });

  winIt('a lock still refused at the deadline fails with EPERM and the lock\'s path, within the deadline (Windows)', function() {
    const dir = tmpStore();
    const close = deletePendingLock(dir);
    if (close == null) return this.skip();   // POSIX delete semantics here: no refusal to hold
    const started = Date.now();
    try {
      assert.throws(() => withStoreLock(dir, () => 'ran'), (e) => {
        assert.strictEqual(e.code, 'EPERM');
        assert.ok(e.message.includes(path.join(dir, '.lock')), e.message);
        return true;
      });
      const took = Date.now() - started;
      assert.ok(took >= 1900 && took < 4000, `failed after ${took} ms (the wait is 2000 ms)`);
    } finally {
      close();
    }
  });

  it('reload() sees what another process wrote', () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const a = openJsonFile(file);
    const b = openJsonFile(file);
    b.set('k', 'from b');
    b.flush();
    assert.strictEqual(a.data.k, undefined);
    a.reload();
    assert.strictEqual(a.data.k, 'from b');
  });
});

// #150: a process that takes the lock again the moment it releases it
// starved one waiting with a 10 ms retry past LOCK_WAIT_MS (seen on Windows
// CI). A waiter announces itself, and the others yield to it, so once it
// has announced the other process takes the lock at most once more before
// the waiter has it (measured in holds, not the wall clock: below).
describe('store 04: a waiter is not starved (#150)', function() {
  this.timeout(60000);
  const annTmp = require('../helpers/test-tmp').forFile(['ch-store04-ann-']);

  // Windows refuses a rename onto a file another process has open (or is
  // deleting), and a busy store's announcement is read on every attempt: an
  // announcement made by renaming over the file could then never land, and
  // nothing kept the waiter's turn (store 04's hammer starved on Windows CI).
  // Here a rename onto an existing file fails as it can on Windows, an old
  // announcement is already there, and the waiter's must land anyway.
  it('a waiter\'s announcement is made and renewed with no rename at all, as Windows needs (a rename onto an existing file fails here)', async () => {
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const sleeper = await sleeperProcess();
    // (a file at the name one shared announcement once had: a rename onto it fails here, as on Windows)
    fs.writeFileSync(path.join(dir, '.lock.waiting'), JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now() - 60000}));
    // the holder keeps the lock until it sees this process's announcement made and then renewed (its mtime
    // advanced), bounded at 10 s; an announcement of the one shared file's kind, by this process, counts too
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('fs'); const path = require('path');
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      const dir = ${JSON.stringify(dir)}; const parent = process.argv[1];
      const oldKind = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.lock.waiting'), 'utf8')).pid === Number(parent); } catch (e) { return false; } };
      withStoreLock(dir, () => {
        process.stdout.write('held\\n');
        let first = null; let renewed = false;
        const until = Date.now() + 10000;
        while (Date.now() < until && !renewed) {
          if (oldKind()) { renewed = true; break; }
          const own = fs.readdirSync(dir).find((n) => n.startsWith('.lock.waiting.' + parent + '-'));
          if (own != null) { try { const m = fs.statSync(path.join(dir, own)).mtimeMs; if (first == null) first = m; else if (m > first) renewed = true; } catch (e) { /* re-made meanwhile */ } }
        }
        process.stdout.write(renewed ? 'seen' : 'not seen');
      });
    `, String(process.pid)], {stdio: ['ignore', 'pipe', 'ignore']});
    let out = '';
    holder.stdout.on('data', (c) => { out += c; });
    // (its output all read: 'close', which follows its last data, where 'exit' may come first)
    const closed = new Promise((resolve) => holder.once('close', resolve));
    const rename = fs.renameSync;
    try {
      await new Promise((resolve, reject) => {
        const until = Date.now() + 10000;
        const check = () => (out.includes('held') ? resolve() : (Date.now() > until ? reject(new Error(`the holder never held the lock (${out})`)) : setTimeout(check, 10)));
        check();
      });
      fs.renameSync = function(from, to) {
        if (fs.existsSync(to)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM'});
        return rename.apply(this, arguments);
      };
      // (the holder keeps the lock past this wait when no announcement lands: then this wait fails, and so does the case)
      try { withStoreLock(dir, () => {}, 12000); } catch (e) { /* its outcome is the holder's */ }
    } finally {
      fs.renameSync = rename;
      sleeper.kill();
      if (holder.exitCode == null) setTimeout(() => holder.kill(), 12000).unref();
    }
    await closed;
    assert.ok(out.endsWith('seen') && !out.endsWith('not seen'), `the waiter's announcement was never made and renewed (${out.trim()})`);
  });

  // The mechanism, deterministically: an announced waiter is yielded to.
  it('a fresh announcement by another live waiter is yielded to; a dead, old or future-dated one is not (on an injected clock)', async () => {
    const {waiterAhead, readWaiters, ANNOUNCE_FRESH_MS} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const sleeper = await sleeperProcess();
    try {
      const t = Date.now();
      announceAs(dir, sleeper.pid, 0, sleeper.startId);
      const at = announcements(dir)[0].at;
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at).pid, sleeper.pid, 'not yielded to while fresh');
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at + ANNOUNCE_FRESH_MS + 1), null, 'yielded to an old announcement');
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at - 1000), null, 'yielded to an announcement from the future');
      // (a file just made, dated a fraction ahead of Date.now()'s whole milliseconds: fresh)
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at - 1).pid, sleeper.pid, 'not yielded to an announcement made just now');
      // a dead process's: gone at the next read, never yielded to
      const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'});
      announceAs(dir, Number(gone.stdout), 0, 'm1', t - 10000);
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at).pid, sleeper.pid, 'the oldest is a dead one');
      assert.ok(!announcements(dir).some((w) => w.pid === Number(gone.stdout)), 'a dead process\'s announcement was left');
    } finally {
      sleeper.kill();
    }
  });

  // Windows (and every system) reuses pids: a new process given a dead
  // waiter's pid is not that waiter. Where its start can be read (Linux),
  // one whose start differs from the announcement's is dead: its file goes,
  // and it is not yielded to; elsewhere it is left, and yielded to only
  // while fresh, as a live one.
  (process.platform === 'linux' ? it : it.skip)('a live process announced with another start time (a reused pid) is dead: its file is removed, never yielded to', async () => {
    const {waiterAhead, readWaiters} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const sleeper = await sleeperProcess();
    try {
      announceAs(dir, sleeper.pid, 0, `t${Number(sleeper.startId.slice(1)) - 100}`);
      assert.deepStrictEqual(readWaiters(dir), [], 'a reused pid was read as its old process');
      assert.deepStrictEqual(announcements(dir), [], 'its file was left');
      // (its own start: alive, yielded to while fresh, its file kept)
      announceAs(dir, sleeper.pid, 0, sleeper.startId);
      const at = announcements(dir)[0].at;
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at).pid, sleeper.pid, 'not yielded to');
      assert.strictEqual(announcements(dir).length, 1, 'a live process\'s file was removed');
    } finally {
      sleeper.kill();
    }
  });

  it('a dead process\'s announcement goes (its pid and start are in its name); this process\'s own pid with another start is dead too', () => {
    const dir = tmpStore();
    const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'});
    announceAs(dir, Number(gone.stdout), 0, 'm1');
    // (this process's pid, recorded by an earlier process given it: another start)
    announceAs(dir, process.pid, 0, process.platform === 'linux' ? 't1' : 'm1');
    withStoreLock(dir, () => {});
    assert.strictEqual(withStoreLock.waited, false, 'yielded to a dead announcement');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('.lock.waiting.')), [], 'a dead announcement was left');
  });

  it('update()\'s failure says what its last attempt found too', () => {
    const {busyError} = require(MOD);
    const dir = tmpStore();
    const err = busyError({busy: true, refused: null, yieldedTo: 4242, heldBy: null}, dir, `the store lock under ${dir} stayed busy for 10000 ms`, 10000);
    assert.strictEqual(err.message, `the store lock under ${dir} stayed busy for 10000 ms (it yielded to a waiting process (pid 4242))`);
  });

  it('a waiter announces itself while the lock is busy, and withdraws once it has the lock', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const holder = spawn(process.execPath, ['-e', `
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      withStoreLock(${JSON.stringify(dir)}, () => { process.stdout.write('held'); const t = Date.now() + 400; while (Date.now() < t) { /* hold */ } });
    `], {stdio: ['ignore', 'pipe', 'ignore']});
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    const f = openJsonFile(file);
    let seen = null;
    const probe = setInterval(() => {
      seen = seen || announcements(dir).find((w) => w.pid === process.pid) || null;
    }, 20);
    await new Promise((resolve, reject) => f.update('k', () => 1, (err) => (err ? reject(err) : resolve())));
    clearInterval(probe);
    f.close();
    assert.ok(seen != null && seen.pid === process.pid, `no announcement seen: ${JSON.stringify(seen)}`);
    assert.deepStrictEqual(announcements(dir).filter((w) => w.pid === process.pid), [], 'the announcement was left behind');
  });

  // the review of #160: an announcement is withdrawn on every way out of a
  // wait, a throw included; a wait that ends yielding says so
  it('a wait that throws withdraws its announcement', async () => {
    const dir = tmpStore();
    const holder = spawn(process.execPath, ['-e', `
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      withStoreLock(${JSON.stringify(dir)}, () => { process.stdout.write('held'); const t = Date.now() + 300; while (Date.now() < t) { /* hold */ } });
    `], {stdio: ['ignore', 'pipe', 'ignore']});
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    let calls = 0;
    const realWrite = fs.writeFileSync;
    fs.writeFileSync = function(file, ...rest) {
      // its first making of the lock, once the holder has let go (none is made while the lock is there), fails with an I/O error
      if (/^\.lock(\..*\.tmp)?$/.test(path.basename(String(file))) && ++calls === 1) throw Object.assign(new Error('EIO: i/o error'), {code: 'EIO'});
      return realWrite.call(this, file, ...rest);
    };
    try {
      assert.throws(() => withStoreLock(dir, () => {}), /EIO/);
    } finally {
      fs.writeFileSync = realWrite;
    }
    assert.deepStrictEqual(announcements(dir).filter((w) => w.pid === process.pid), [], 'the announcement was left behind');
    await new Promise((resolve) => holder.on('exit', resolve));
  });

  // The message a wait ends with, decided where the wait ends (busyError),
  // with no wait and no renewing: a fresh announcement by a live process
  // and no lock held is a yield, named by the waiter's pid. (A wait of
  // LOCK_WAIT_MS against an announcement a child kept renewing depended on
  // the renewal's timing, and on Windows a rename over the file while it
  // is read can fail: flaky on #165's CI.)
  // The failure a wait ends with says what its last attempt found, never a
  // state read again afterwards (store 04's hammer on Windows CI threw "held
  // by pid unknown" after a wait it had spent yielding: by then the waiter
  // had the lock and had withdrawn).
  it('a wait\'s failure names what its last attempt found: the waiter it yielded to, or the lock\'s holder', () => {
    const {busyError} = require(MOD);
    const dir = tmpStore();
    // (nothing in the store any more: no lock, no announcement)
    assert.match(busyError({busy: true, refused: null, yieldedTo: 4242, heldBy: null}, dir).message, /yielded to a waiting process \(pid 4242\)/);
    assert.match(busyError({busy: true, refused: null, yieldedTo: null, heldBy: 4343}, dir).message, /held by pid 4343/);
  });

  // Every sentence a wait's failure can say, word for word.
  it('a wait\'s failure, every form of it, word for word', () => {
    const {busyError} = require(MOD);
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const lockFile = path.join(dir, '.lock');
    const attempt = (why) => Object.assign({busy: true, refused: null, yieldedTo: null, heldBy: null}, why);
    const otherwise = `the store lock under ${dir} stayed busy for 10000 ms`;
    // with update()'s own wording
    assert.strictEqual(busyError(attempt({yieldedTo: 4242}), dir, otherwise, 10000).message, `${otherwise} (it yielded to a waiting process (pid 4242))`);
    assert.strictEqual(busyError(attempt({heldBy: 4343}), dir, otherwise, 10000).message, `${otherwise} (it is held by pid 4343)`);
    assert.strictEqual(busyError(attempt({heldBy: 'unknown'}), dir, otherwise, 10000).message, `${otherwise} (it is held by a process not yet readable in the lock)`);
    assert.strictEqual(busyError(attempt({ownLeft: true}), dir, otherwise, 10000).message, `${otherwise} (it is this process's own lock, left behind because it couldn't be removed)`);
    // without it
    assert.strictEqual(busyError(attempt({yieldedTo: 4242}), dir).message, `the store lock ${lockFile} was yielded to a waiting process (pid 4242) for 2000 ms`);
    assert.strictEqual(busyError(attempt({heldBy: 4343}), dir).message, `the store lock ${lockFile} is held by pid 4343`);
    assert.strictEqual(busyError(attempt({heldBy: 'unknown'}), dir).message, `the store lock ${lockFile} is held by a process not yet readable in it`);
    assert.strictEqual(busyError(attempt({ownLeft: true}), dir).message, `the store lock ${lockFile} is this process's own, left behind because it couldn't be removed (another program may have had it open); any process may take it over 120 s after it was taken: retry after that`);
    // refused (Windows): the refusal's own words and code, the lock named
    const refused = Object.assign(new Error(`EPERM: operation not permitted, open '${lockFile}'`), {code: 'EPERM'});
    const err = busyError(attempt({refused}), dir, otherwise, 500);
    assert.strictEqual(err.message, `EPERM: operation not permitted, open '${lockFile}' (the store lock ${lockFile} was still refused after 500 ms)`);
    assert.strictEqual(err.code, 'EPERM');
    assert.strictEqual(err.path, lockFile);
    assert.strictEqual(busyError(attempt({refused}), dir).message, `EPERM: operation not permitted, open '${lockFile}' (the store lock ${lockFile} was still refused after 2000 ms)`);
  });

  it('a wait that ends yielding to a waiter names the waiter, not a holder', async () => {
    const {busyError} = require(MOD);
    const dir = tmpStore();
    const sleeper = await sleeperProcess();
    try {
      announceAs(dir, sleeper.pid, 0, sleeper.startId);
      const err = busyError({busy: true, refused: null}, dir);
      assert.ok(err.message.includes(String(sleeper.pid)), err.message);
      assert.doesNotMatch(err.message, /held by pid unknown/);
    } finally {
      sleeper.kill();
    }
  });

  // Fairness, measured in the other process's holds, never the wall clock:
  // a loaded runner stalls both processes alike (CI took 13 s for a 3 s
  // hammer, and an update that succeeded took 2697 ms with the yield
  // working), and a late retry timer lets a hammer whose own announcement
  // the waiter yielded to take the lock freely until the waiter's next
  // attempt, as designed. What the announcement promises is load-free: once
  // the waiter has announced (its own announcement file created), the other
  // process begins at most one more hold -- one already past its yield
  // check -- before the waiter has the lock. The hammer logs when each hold
  // begins, the waiter when it announced and when it got the lock (inside
  // fn), on one monotonic timeline; at most 3 holds (slack for the clock's
  // resolution) may begin in between. With the yield disabled an update
  // waited through 177 and 190 holds of its whole wait.
  it('two processes hammering one key both finish, and once a waiter has announced the other takes the lock at most once more', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const run = (script) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['-e', `const {openJsonFile, withStoreLock} = require(${JSON.stringify(MOD)});
        const {performance: perfHooks} = require('perf_hooks');
        const monotonic = () => perfHooks.timeOrigin + perfHooks.now();\n${script}`],
        {stdio: ['ignore', 'pipe', 'pipe']});
      let out = '';
      let err = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { err += c; });
      p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
    });
    // takes the lock again at once, each time holding it about 2 ms, and
    // logs when each hold begins; a wait that ends yielding to a stalled
    // waiter (its announcement still fresh) is counted, not a failure
    const hammer = run(`
      const end = Date.now() + 3000;
      const holds = [];
      let yielded = 0;
      while (Date.now() < end) {
        try {
          withStoreLock(${JSON.stringify(dir)}, () => { holds.push(monotonic()); const t = Date.now() + 2; while (Date.now() < t) { /* hold */ } });
        } catch (e) {
          if (!/yielded to a waiting process/.test(e.message)) throw e;
          yielded++;
        }
      }
      process.stdout.write(JSON.stringify({holds, yielded}));
    `);
    // counts one key with update(), logging when it announced (if it had to)
    // and when it got the lock
    const waiter = run(`
      const fs = require('fs');
      let announced = null;
      // (the moment it announced: its own announcement file created, exclusively)
      const write = fs.writeFileSync;
      fs.writeFileSync = function(file, data, opts) {
        const r = write.apply(this, arguments);
        if (String(file).includes('.lock.waiting.') && opts != null && opts.flag === 'wx' && announced == null) announced = monotonic();
        return r;
      };
      const f = openJsonFile(${JSON.stringify(file)});
      const waits = [];
      const next = () => {
        announced = null;
        let got = null;
        f.update('n', (v) => { got = monotonic(); return (v || 0) + 1; }, (err) => {
          if (err) { process.stderr.write(err.message); process.exit(1); }
          waits.push({announced, got});
          if (waits.length < 40) return next();
          f.close();
          process.stdout.write(JSON.stringify(waits));
        });
      };
      setTimeout(next, 100);
    `);
    const [{holds}, waits] = (await Promise.all([hammer, waiter])).map((out) => JSON.parse(out));
    assert.ok(holds.length > 0, 'the hammer never took the lock');
    // (the two contended: some updates had to announce, so the yield was tested)
    const contended = waits.filter((w) => w.announced != null);
    assert.ok(contended.length > 0, `no update had to announce (${holds.length} holds): nothing was tested`);
    const after = contended.map((w) => holds.filter((h) => h >= w.announced && h < w.got).length);
    assert.ok(Math.max(...after) <= 3, `once announced, an update waited through ${Math.max(...after)} of the other process's holds (${JSON.stringify(after)})`);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n, 40);
  });

  // An announcement left idle (a waiter stopped, or a reused pid's) is
  // outlasted within every synchronous wait: its freshness window is under
  // LOCK_WAIT_MS, so a flush (and so close and the exit's flush) still writes.
  it('an announcement made once and left idle never makes a synchronous wait run out: it outlasts it and gets the lock', async () => {
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const sleeper = await sleeperProcess();
    try {
      const {waiterAhead, readWaiters, ANNOUNCE_FRESH_MS, ANNOUNCE_RENEW_MS, LOCK_WAIT_MS} = require(MOD).forTests;
      // (by the windows: idle, it is ignored well inside any wait, renewing or not)
      assert.ok(ANNOUNCE_FRESH_MS + ANNOUNCE_RENEW_MS < LOCK_WAIT_MS, 'an idle announcement can outlast a synchronous wait');
      announceAs(dir, sleeper.pid, 0, sleeper.startId);
      const at = announcements(dir)[0].at;
      assert.strictEqual(waiterAhead(dir, readWaiters(dir), at + LOCK_WAIT_MS - ANNOUNCE_RENEW_MS), null, 'still yielded to near a wait\'s end');
      // (and end to end: a wait that began with it fresh gets the lock)
      assert.doesNotThrow(() => withStoreLock(dir, () => {}));
      assert.strictEqual(withStoreLock.waited, true, 'it was yielded to first, while fresh');
    } finally {
      sleeper.kill();
    }
  });

  it('a process\'s overlapping waits: its file is made again with the next oldest when the oldest ends, the old one removed', () => {
    const {waitBegan, waitEnded, announce} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const first = waitBegan(dir);
    announce(dir);
    const second = Object.assign(waitBegan(dir), {});
    // (the later wait's start, made later than the first's for sure)
    second.since = first.since + 5;
    announce(dir);
    assert.deepStrictEqual(announcements(dir).map((w) => w.since), [first.since]);
    waitEnded(dir, first);
    assert.deepStrictEqual(announcements(dir).map((w) => w.since), [second.since], 'first place kept past the oldest wait\'s end');
    waitEnded(dir, second);
    assert.deepStrictEqual(announcements(dir), [], 'withdrawn with the last wait');
  });

  it('a file of this process\'s own left at a first wait goes (a leftover of an earlier process given its pid and start)', () => {
    const {waitBegan, waitEnded, START_ID} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    announceAs(dir, process.pid, 0, START_ID, 1);
    assert.strictEqual(announcements(dir).filter((w) => w.pid === process.pid).length, 1);
    const w = waitBegan(dir);
    assert.deepStrictEqual(announcements(dir).filter((x) => x.pid === process.pid), [], 'the leftover kept its place');
    waitEnded(dir, w);
  });

  it('a file of this process\'s own left by a refused withdraw goes when it next starts to wait (never its place reused)', () => {
    const {waitBegan, waitEnded, announce} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    // (a first wait on the store: its leftovers looked for, then a file made)
    const first = waitBegan(dir);
    announce(dir);
    assert.strictEqual(announcements(dir).length, 1);
    // its withdraw refused, as on Windows when another process has the file open
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function(target) {
      if (path.basename(String(target)).startsWith(`.lock.waiting.${process.pid}-`)) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM'});
      return unlink.apply(this, arguments);
    };
    try { waitEnded(dir, first); } finally { fs.unlinkSync = unlink; }
    assert.strictEqual(announcements(dir).length, 1, 'the refusal was not set up');
    const second = waitBegan(dir);
    assert.deepStrictEqual(announcements(dir), [], 'the leftover kept its place at the next wait');
    waitEnded(dir, second);
  });

  it('a wait on a store not made yet is one wait from its start: its announcement is made once the store is (one key, its real path)', () => {
    const {waitBegan, waitEnded, announce} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const link = `${dir}-link`;
    fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const store = path.join(link, 'not-yet');
      const w = waitBegan(store);
      announce(store);
      assert.strictEqual(announcements(path.join(dir, 'not-yet')).length, 1, 'never announced');
      waitEnded(store, w);
      assert.deepStrictEqual(announcements(path.join(dir, 'not-yet')), []);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it('two spellings of one store are one: a wait ending under one spelling never withdraws a wait still running under the other', () => {
    const {waitBegan, waitEnded, announce} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const link = `${dir}-link`;
    fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const a = waitBegan(dir);
      announce(dir);
      const b = waitBegan(link + path.sep);
      waitEnded(link + path.sep, b);
      assert.strictEqual(announcements(dir).filter((w) => w.pid === process.pid).length, 1, 'withdrawn under another spelling');
      waitEnded(dir, a);
      assert.deepStrictEqual(announcements(dir), []);
    } finally {
      fs.unlinkSync(link);
    }
  });

  // A wait backing off from a refused rename (Windows: a reader has the file
  // open) isn't contending for the lock: it keeps its since, but is left out
  // of its process's announcement and renews nothing there, so it reserves
  // nothing while it backs off.
  // (this process's fresh announcements in a store)
  const ownFresh = (dir) => announcements(dir).filter((w) => w.pid === process.pid && require(MOD).forTests.fresh(w));
  it('a backing-off wait is left out of its process\'s announcement: another of its waits still contending announces its own since', () => {
    const {waitBegan, waitEnded, announce, retire} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const a = waitBegan(dir);
    const b = waitBegan(dir);
    b.since = a.since + 5;
    announce(dir, a);
    announce(dir, b);
    assert.deepStrictEqual(ownFresh(dir).map((w) => w.since), [a.since]);
    const aFile = path.join(dir, `.lock.waiting.${process.pid}-${require(MOD).forTests.START_ID}-${a.since}`);
    const aId = fs.lstatSync(aFile, {bigint: true}).ino;
    retire(dir, a);
    assert.deepStrictEqual(ownFresh(dir).map((w) => w.since), [b.since], 'a backing-off wait kept first place, or a contending one lost its announcement');
    assert.ok(fs.existsSync(aFile), 'the backing-off wait\'s file was removed (made again at its next attempt)');
    // (contending again at its next busy attempt: its since back, on the same file)
    announce(dir, a);
    assert.deepStrictEqual(ownFresh(dir).map((w) => w.since), [a.since]);
    assert.strictEqual(fs.lstatSync(aFile, {bigint: true}).ino, aId, 'its file was made again, not touched');
    // (backing off again, then ending while the other contends: its kept file goes)
    retire(dir, a);
    waitEnded(dir, a);
    assert.deepStrictEqual(announcements(dir).map((w) => w.since), [b.since], 'the ended wait\'s kept file was left');
    waitEnded(dir, b);
    assert.deepStrictEqual(announcements(dir), []);
  });

  it('a backing-off wait\'s file is dated in the past and kept, and touched again at its next busy attempt (one name never removed and made again)', () => {
    const {waitBegan, waitEnded, announce, retire} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const a = waitBegan(dir);
    announce(dir, a);
    const name = fs.readdirSync(dir).find((n) => n.startsWith(`.lock.waiting.${process.pid}-`));
    const ino = fs.lstatSync(path.join(dir, name), {bigint: true}).ino;
    retire(dir, a);
    assert.ok(fs.existsSync(path.join(dir, name)), 'its file was removed');
    assert.deepStrictEqual(ownFresh(dir), [], 'its file is still fresh');
    announce(dir, a);
    assert.strictEqual(ownFresh(dir).length, 1, 'not announced again');
    // (its file id: an inode, or on Windows the file index)
    assert.strictEqual(fs.lstatSync(path.join(dir, name), {bigint: true}).ino, ino, 'made again, not touched');
    waitEnded(dir, a);
  });

  it('an ended wait\'s file goes when it ends, while its process\'s other waits all back off', () => {
    const {waitBegan, waitEnded, announce, retire} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const a = waitBegan(dir);
    const b = waitBegan(dir);
    b.since = a.since + 5;
    announce(dir, a);
    retire(dir, b);
    waitEnded(dir, a);
    assert.deepStrictEqual(announcements(dir).map((w) => w.since), [], 'the ended wait\'s file was left');
    waitEnded(dir, b);
  });

  it('the last wait to end removes every file its process made in the store, even with none announced at the end', () => {
    const {waitBegan, waitEnded, announce, retire} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const a = waitBegan(dir);
    const b = waitBegan(dir);
    b.since = a.since + 5;
    announce(dir, a);
    // (a backs off: b announced, a's file kept dated; b ends first: its own file goes, none announced)
    retire(dir, a);
    announce(dir, b);
    waitEnded(dir, b);
    assert.strictEqual(announcements(dir).length, 1, 'a\'s kept file is not there');
    waitEnded(dir, a);
    assert.deepStrictEqual(announcements(dir), [], 'a kept file outlived its process\'s waits');
  });

  it('a backing-off wait whose file was removed from outside: nothing announced, nothing left at the end', () => {
    const {waitBegan, waitEnded, announce, retire, START_ID} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const a = waitBegan(dir);
    let ended = false;
    try {
      announce(dir, a);
      fs.unlinkSync(path.join(dir, `.lock.waiting.${process.pid}-${START_ID}-${a.since}`));
      // (dating it fails: it is gone, and taken as gone)
      retire(dir, a);
      assert.deepStrictEqual(announcements(dir), []);
      // (contending again: made anew, under its own since)
      announce(dir, a);
      assert.deepStrictEqual(ownFresh(dir).map((w) => w.since), [a.since], 'its file was not made anew under its since');
      ended = true;
      waitEnded(dir, a);
      assert.deepStrictEqual(announcements(dir), []);
    } finally {
      if (!ended) waitEnded(dir, a);
    }
  });

  it('a synchronous wait announces its own since alone, never an older one of its process\'s waits that can\'t run meanwhile', async () => {
    const {waitBegan, waitEnded, announce} = require(MOD).forTests;
    const dir = annTmp.mkdtemp('ch-store04-ann-');
    const sleeper = await sleeperProcess();
    const lockFile = path.join(dir, '.lock');
    const readdir = fs.readdirSync;
    const seen = [];
    let older = null;
    try {
      // (another wait of this process, older, announced: an update() that can't run while the synchronous wait blocks)
      older = waitBegan(dir);
      older.since -= 1000;
      announce(dir, older);
      fs.writeFileSync(lockFile, JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now()}));
      // its announcements as each attempt reads them
      let inner = false;
      fs.readdirSync = function(target) {
        const names = readdir.apply(this, arguments);
        if (!inner && String(target) === dir) { inner = true; try { for (const w of ownFresh(dir)) seen.push(w.since); } finally { inner = false; } }
        return names;
      };
      assert.throws(() => withStoreLock(dir, () => {}, 200));
    } finally {
      fs.readdirSync = readdir;
      try { fs.unlinkSync(lockFile); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      sleeper.kill();
      if (older != null) waitEnded(dir, older);
    }
    const during = seen.filter((since) => since !== older.since);
    assert.ok(during.length > 0, 'the synchronous wait never announced its own since');
    assert.ok(seen.slice(seen.indexOf(during[0])).every((since) => since !== older.since), `it announced the older wait's since: ${JSON.stringify(seen)}`);
  });

  describe('the backoff, a rename refused as on Windows (on every system)', () => {
    // (the refusal taken as Windows takes it, and fs.renameSync's stub, set
    // and restored around each case; each case says what is refused)
    const rename = fs.renameSync;
    const refusing = {files: [], refuse: () => false, seen: () => {}};
    // (the backoff itself: one rename try an attempt, so each refusal is an attempt's; the tries again within one
    // attempt are tested in "a refused rename is tried again for a moment")
    before(() => { require(MOD).forTests.refuseAsWindows(true); require(MOD).forTests.renameTries(1); });
    after(() => { require(MOD).forTests.refuseAsWindows(false); require(MOD).forTests.renameTries(null); });
    beforeEach(() => {
      Object.assign(refusing, {files: [], refuse: () => false, seen: () => {}});
      fs.renameSync = (from, to) => {
        if (refusing.files.includes(String(to)) && refusing.refuse()) {
          refusing.seen();
          throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'rename'});
        }
        return rename(from, to);
      };
    });
    afterEach(() => { fs.renameSync = rename; });
    const updated = (f, key) => new Promise((resolve, reject) => f.update(key, (n) => (n || 0) + 1, (err) => (err ? reject(err) : resolve())));
    // A holder of the lock in another process until it sees this process's
    // announcement (so this process's wait announced), bounded at 10 s; it
    // is killed on every way out of the wait for it.
    async function heldTillAnnounced(dir) {
      const holder = spawn(process.execPath, ['-e', `
        const fs = require('fs');
        const {withStoreLock} = require(${JSON.stringify(MOD)});
        withStoreLock(${JSON.stringify(dir)}, () => {
          process.stdout.write('held');
          const until = Date.now() + 10000;
          let seen = false;
          while (Date.now() < until && !seen) seen = fs.readdirSync(${JSON.stringify(dir)}).some((n) => n.startsWith('.lock.waiting.' + process.argv[1] + '-'));
          process.stdout.write(seen ? ';seen' : ';not seen');
        });
      `, String(process.pid)], {stdio: ['ignore', 'pipe', 'ignore']});
      holder.out = '';
      holder.stdout.on('data', (c) => { holder.out += c; });
      // (its output all read: 'close', which follows its last data, where 'exit' may come first)
      holder.closed = new Promise((resolve) => holder.once('close', resolve));
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('the holder never held the lock')), 10000);
          holder.stdout.once('data', () => { clearTimeout(timer); resolve(); });
          holder.once('exit', () => { clearTimeout(timer); reject(new Error('the holder ended before it held the lock')); });
        });
      } catch (e) {
        holder.kill();
        throw e;
      }
      return holder;
    }

    it('update(): a wait that announced, then had its rename refused, leaves no fresh announcement through the backoff; it keeps its since, and its next busy attempt announces that again', async () => {
      const dir = annTmp.mkdtemp('ch-store04-ann-');
      const file = path.join(dir, 'm.json');
      const lockFile = path.join(dir, '.lock');
      const sleeper = await sleeperProcess();
      let holder;
      try { holder = await heldTillAnnounced(dir); } catch (e) { sleeper.kill(); throw e; }
      const f = openJsonFile(file);
      // its announcements as seen, by busy phase: the first while the holder
      // holds; the second while a lock planted at its first refusal (a live
      // process's) holds, let go once it is seen announced again
      const phases = [[], []];
      let planted = false;
      const probe = setInterval(() => {
        const own = ownFresh(dir);
        if (!planted) { for (const w of own) phases[0].push(w.since); return; }
        if (own.length > 0 && fs.existsSync(lockFile)) { for (const w of own) phases[1].push(w.since); fs.unlinkSync(lockFile); }
      }, 1);
      let refusals = 0;
      const freshInBackoff = [];
      Object.assign(refusing, {files: [file], refuse: () => refusals < 4, seen: () => {
        if (++refusals > 1) freshInBackoff.push(ownFresh(dir).length);
        if (refusals === 1) { planted = true; fs.writeFileSync(lockFile, JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now()})); }
      }});
      try {
        await updated(f, 'k');
      } finally {
        clearInterval(probe);
        f.close();
        sleeper.kill();
        if (holder.exitCode == null) holder.kill();
      }
      assert.ok(holder.out.endsWith(';seen'), `it never waited and announced while the holder held (${holder.out})`);
      assert.strictEqual(refusals, 4, 'the rename was not refused as set up');
      assert.ok(phases[0].length > 0 && phases[1].length > 0, `not announced in both busy phases: ${JSON.stringify(phases)}`);
      assert.strictEqual(new Set([...phases[0], ...phases[1]]).size, 1, `its since changed across the backoff: ${JSON.stringify(phases)}`);
      // (refusals 3 and 4 come after the second busy phase: none fresh there either)
      assert.deepStrictEqual(freshInBackoff.slice(1), [0, 0], 'its announcement was fresh through a backoff');
    });

    it('flush(): a wait that announced, then had its rename refused, leaves no fresh announcement through the backoff', async () => {
      const dir = annTmp.mkdtemp('ch-store04-ann-');
      const file = path.join(dir, 'm.json');
      const f = openJsonFile(file);
      // (busy first, so it waits and announces, then takes the lock and is refused)
      const holder = await heldTillAnnounced(dir);
      // (set once the holder holds, so the scheduled write can't take the change before the flush)
      f.set('k', 1);
      let refusals = 0;
      const freshInBackoff = [];
      Object.assign(refusing, {files: [file], refuse: () => refusals < 3, seen: () => { if (++refusals > 1) freshInBackoff.push(ownFresh(dir).length); }});
      try {
        f.flush();
      } finally {
        f.close();
      }
      await holder.closed;
      assert.ok(holder.out.endsWith(';seen'), `it never waited and announced while the holder held (${holder.out})`);
      assert.strictEqual(refusals, 3, 'the rename was not refused as set up');
      assert.deepStrictEqual(freshInBackoff, [0, 0], 'its announcement was fresh through a backoff');
    });

    it('a refused flush() never keeps its process\'s file fresh for its other waits (they can\'t run until it returns): another process\'s synchronous wait gets the lock', async () => {
      const dir = annTmp.mkdtemp('ch-store04-ann-');
      const lockFile = path.join(dir, '.lock');
      const uFile = path.join(dir, 'u.json');
      const mFile = path.join(dir, 'm.json');
      const sleeper = await sleeperProcess();
      const fu = openJsonFile(uFile);
      const fm = openJsonFile(mFile);
      let waiter = null;
      let out = '';
      let done = false;
      let refusals = 0;
      Object.assign(refusing, {files: [mFile], refuse: () => !done, seen: () => { refusals++; }});
      try {
        // the lock held by a live process, so an update() of this process waits and announces
        fs.writeFileSync(lockFile, JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now()}));
        const pending = updated(fu, 'k');
        assert.strictEqual(ownFresh(dir).length, 1, 'the update() did not announce');
        // another process's synchronous wait begins (it yields to that announcement)
        waiter = spawn(process.execPath, ['-e', `
          const {withStoreLock} = require(${JSON.stringify(MOD)});
          process.stdout.write('up;');
          try { withStoreLock(${JSON.stringify(dir)}, () => {}); process.stdout.write('ok'); } catch (e) { process.stdout.write('threw: ' + e.message); }
        `], {stdio: ['ignore', 'pipe', 'ignore']});
        const ended = new Promise((resolve) => waiter.once('close', resolve));
        waiter.stdout.on('data', (c) => { out += c; });
        // (begun and yielding: its own announcement seen, bounded)
        await new Promise((resolve, reject) => {
          const until = Date.now() + 10000;
          const check = () => {
            try {
              if (fs.readdirSync(dir).some((n) => n.startsWith(`.lock.waiting.${waiter.pid}-`))) return resolve();
            } catch (e) {
              return reject(e);
            }
            return Date.now() > until ? reject(new Error(`the waiter never announced (${out})`)) : setTimeout(check, 2);
          };
          check();
        });
        // the lock let go, and at once a flush whose rename is refused for its whole wait, the
        // update() still waiting (its retry can't run until the flush returns)
        fs.unlinkSync(lockFile);
        fm.set('k', 1);
        fm.flush();
        done = true;
        await new Promise((resolve) => { const timer = setTimeout(resolve, 10000); ended.then(() => { clearTimeout(timer); resolve(); }); });
        await pending;
      } finally {
        done = true;
        if (waiter != null && waiter.exitCode == null && waiter.signalCode == null) waiter.kill();
        try { fs.unlinkSync(lockFile); } catch (e) { /* gone */ }
        sleeper.kill();
        fu.close();
        fm.close();
      }
      assert.ok(refusals > 1, `the flush's rename was not refused as set up (${refusals})`);
      assert.strictEqual(out, 'up;ok', `the other process's wait ran out: ${out}`);
    });

    it('overlapping update()s whose renames are refused never keep this process\'s announcement fresh', async () => {
      const dir = annTmp.mkdtemp('ch-store04-ann-');
      const files = ['a.json', 'b.json', 'c.json'].map((n) => path.join(dir, n));
      const maps = files.map((file) => openJsonFile(file));
      // (refused until all three have begun and a dozen refusals were seen: by count, not by a clock)
      let begun = 0;
      let refusals = 0;
      let fresh = 0;
      Object.assign(refusing, {files, refuse: () => begun < files.length || refusals < 12, seen: () => { refusals++; fresh += ownFresh(dir).length; }});
      try {
        const all = [];
        for (const m of maps) { all.push(updated(m, 'k')); begun++; await new Promise((resolve) => setTimeout(resolve, 100)); }
        await Promise.all(all);
      } finally {
        for (const m of maps) m.close();
      }
      assert.ok(refusals >= 12, `the renames were not refused as set up (${refusals})`);
      assert.strictEqual(fresh, 0, 'a backing-off wait kept this process\'s announcement fresh');
    });

    it('update()s backing off from refused renames never make another process\'s synchronous wait run out', async () => {
      const dir = annTmp.mkdtemp('ch-store04-ann-');
      // refused update()s begin every 250 ms (refused charges, as a busy runtime makes them), two before
      // another process's synchronous wait (a flush's, an exit's: its 2 s) and on until it has ended, bounded at 15 s
      const until = Date.now() + 15000;
      const maps = [];
      const all = [];
      let refusals = 0;
      let over = false;
      Object.assign(refusing, {files: [], refuse: () => !over && Date.now() < until, seen: () => { refusals++; }});
      const begin = () => {
        const file = path.join(dir, `m${maps.length}.json`);
        refusing.files.push(file);
        const m = openJsonFile(file);
        maps.push(m);
        all.push(updated(m, 'k'));
        return new Promise((resolve) => setTimeout(resolve, 250));
      };
      await begin();
      await begin();
      const before = refusals;
      const waiter = spawn(process.execPath, ['-e', `
        const {withStoreLock} = require(${JSON.stringify(MOD)});
        process.stdout.write('up;');
        try { withStoreLock(${JSON.stringify(dir)}, () => {}); process.stdout.write('ok'); } catch (e) { process.stdout.write('threw: ' + e.message); }
      `], {stdio: ['ignore', 'pipe', 'ignore']});
      let out = '';
      waiter.stdout.on('data', (c) => { out += c; });
      const ended = new Promise((resolve) => waiter.once('close', resolve));
      ended.then(() => { over = true; });
      try {
        while (!over && Date.now() < until) await begin();
        await ended;
        await Promise.all(all);
      } finally {
        if (waiter.exitCode == null && waiter.signalCode == null) waiter.kill();
        for (const m of maps) m.close();
      }
      assert.ok(before >= 2, `the renames were not refused before the other process's wait (${before})`);
      assert.strictEqual(out, 'up;ok', `the other process's wait ran out: ${out}`);
    });
  });
  annTmp.hooks();
});

// B-storelock: the lock is fair under load (a waiter's longest wait was one
// hold of the other process's, on a loaded Windows runner), but a hold is a
// write and its fsync, and there a hold reached 1.1 s under a disk and CPU
// load; on CI, past update()'s old 2 s, failing a metering charge. update()
// outlasts a live holder's slow hold, and its announcement stays fresh while
// it waits. The holder holds until it is told to let go (a file), so the
// waiter has waited past the old 2 s on every runner: no wall-clock
// assertion, only a bound on what is observable.
describe('store 04: update() outlasts a live holder\'s slow hold (B-storelock)', function() {
  this.timeout(60000);
  const PAST_OLD_WAIT_MS = 2500;
  const children = [];
  after(() => { for (const c of children) if (c.exitCode == null) c.kill(); });
  // a live process holding the lock until <dir>/let-go exists (20 s at
  // most) -> Promise of the child once it holds; rejects if it exits first
  const slowHolder = (dir) => {
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const {withStoreLock} = require(${JSON.stringify(MOD)});
      withStoreLock(${JSON.stringify(dir)}, () => {
        process.stdout.write('held');
        const end = Date.now() + 20000;
        while (Date.now() < end && !fs.existsSync(${JSON.stringify(path.join(dir, 'let-go'))})) { /* a slow write */ }
        fs.writeFileSync(${JSON.stringify(path.join(dir, 'held-until'))}, 'released');
      });
    `], {stdio: ['ignore', 'pipe', 'pipe']});
    children.push(holder);
    let err = '';
    holder.stderr.on('data', (c) => { err += c; });
    return new Promise((resolve, reject) => {
      holder.stdout.once('data', () => resolve(holder));
      holder.once('exit', (code) => reject(new Error(`the holder exited (${code}) before it held the lock: ${err}`)));
    });
  };
  const exited = (p) => new Promise((resolve) => (p.exitCode != null ? resolve() : p.once('exit', resolve)));
  const announcement = (dir) => announcements(dir)[0] || null;
  // until check() holds, polling (bounded)
  async function until(check, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (check()) return true; await new Promise((resolve) => setTimeout(resolve, 20)); }
    return false;
  }

  it('waits past the old 2 s for it, then writes; its announcement stays fresh while it waits', async () => {
    const dir = tmpStore();
    const file = path.join(dir, 'm.json');
    const holder = await slowHolder(dir);
    const f = openJsonFile(file);
    let ranAfterHold = null;
    const done = new Promise((resolve, reject) => f.update('n', (v) => {
      ranAfterHold = fs.existsSync(path.join(dir, 'held-until'));
      return (v || 0) + 1;
    }, (err, v) => (err ? reject(err) : resolve(v))));
    try {
      assert.ok(await until(() => announcement(dir) != null, 5000), 'the waiter never announced');
      // the waiter waits on; past the old wait, and past an announcement's
      // own freshness (ANNOUNCE_FRESH_MS), it has renewed it: another process still yields
      await new Promise((resolve) => setTimeout(resolve, PAST_OLD_WAIT_MS));
      const w = announcement(dir);
      assert.ok(w != null && w.pid === process.pid, `the announcement: ${JSON.stringify(w)}`);
      assert.ok(Date.now() - w.at < require(MOD).forTests.ANNOUNCE_FRESH_MS, `the announcement is ${Date.now() - w.at} ms old: no longer yielded to`);
      fs.writeFileSync(path.join(dir, 'let-go'), '');
      assert.strictEqual(await done, 1);
      assert.strictEqual(ranAfterHold, true, 'update() ran while the lock was held');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).n, 1);
      assert.strictEqual(announcement(dir), null, 'the announcement was withdrawn');
    } finally {
      fs.writeFileSync(path.join(dir, 'let-go'), '');
      f.close();
      await exited(holder);
    }
  });
});

// R-win-ledger-rename: a write renames a new file into place, and on Windows
// a rename over a file another process has open can be refused. The store's
// files are read without the lock (an openJsonFile, a reload(): a balance
// asked for, another runtime starting), so a reader must never cost a write:
// update() is a metering charge's, and a charge it answers with an error is
// not made again.
const openDirs = require('../helpers/test-tmp').forFile(['ch-store-04-open-']);

// a process running `script`, its first line of output awaited (it is then
// doing what the test needs it to), for 30 s at most; ended with its input,
// killed otherwise -- on every path, the failed wait for its first line
// included (it starts nothing of its own: the process is all there is)
async function reader(script) {
  const child = spawn(process.execPath, ['-e', script], {stdio: ['pipe', 'pipe', 'inherit']});
  let out = '';
  child.stdout.setEncoding('utf8');
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({code, signal})));
  let bound = null;
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { out += d; if (out.includes('\n')) resolve(); });
    exited.then((e) => reject(new Error(`the reader ended first: ${JSON.stringify(e)}`)));
    bound = setTimeout(() => reject(new Error(`the reader said nothing in 30 s (${JSON.stringify(out)})`)), 30000);
  });
  child.stdin.on('error', () => undefined);
  try {
    await ready;
  } catch (e) {
    child.kill('SIGKILL');
    await exited;
    throw e;
  } finally {
    clearTimeout(bound);
  }
  return {
    end: () => { child.stdin.end(); return exited; },
    kill: () => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); return exited; },
    said: () => out
  };
}
const update = (f, key, fn) => new Promise((resolve) => f.update(key, fn, (err, value) => resolve({err, value})));
const add = (v) => ({n: ((v != null && v.n) || 0) + 1});
const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('store 04: a reader never costs a write (R-win-ledger-rename)', function() {
  this.timeout(120000);
  const winIt = process.platform === 'win32' ? it : it.skip;
  let file = null;
  let f = null;
  let r = null;
  beforeEach(() => {
    file = path.join(openDirs.mkdtemp('ch-store-04-open-'), 'm.json');
    f = openJsonFile(file);
    f.set('k', {n: 0});
    f.flush();
  });
  afterEach(async () => {
    if (r != null) { await r.kill(); r = null; }
    f.close();
  });

  // The file held open by another process while the change is made, until
  // the test ends its input. On Windows the rename meets the open handle
  // and is refused: update() must try it again without blocking (the test
  // ends the reader's input while the change waits), and make it once the
  // handle is closed. Elsewhere the change is made at once.
  it('a change made while another process has the file open is not refused', async () => {
    r = await reader(`
      const fd = require('fs').openSync(${JSON.stringify(file)}, 'r');
      process.stdout.write('open\\n');
      process.stdin.resume();
      process.stdin.once('end', () => { require('fs').closeSync(fd); });
    `);
    const done = update(f, 'k', add);
    assert.deepStrictEqual(await r.end(), {code: 0, signal: null});
    const {err, value} = await done;
    assert.ok(err == null, `the change was refused: ${err != null ? `${err.code} ${err.message}` : ''}`);
    assert.deepStrictEqual(value, {n: 1});
    assert.deepStrictEqual(onDisk(file), {k: {n: 1}}, 'made once');
  });

  // As it happens: another process reading again and again, whatever the
  // moment. It says how many reads it had made when it was ready and how
  // many when its input ended (before reading on), so the test sees reads
  // made while the changes were; its own refused reads are counted by code
  // and said too (a reader refused costs no write: told, not failed).
  it('every change lands once while another process reads the file again and again', async function() {
    // (each change gives up at update()'s own deadline, UPDATE_WAIT_MS in
    // lib/store/json-file.js, and the loop stops at the first that does: so
    // at most that wait for each change, and a margin for the reader)
    const changes = 50;
    const UPDATE_WAIT_MS = 10000;
    this.timeout(changes * UPDATE_WAIT_MS + 30000);
    r = await reader(`
      const fs = require('fs');
      let stop = false;
      let ready = false;
      let n = 0;
      const refused = {};
      process.stdin.resume();
      process.stdin.once('end', () => { stop = true; });
      const once = () => {
        if (stop) return process.stdout.write(\`read \${n} refused \${JSON.stringify(refused)}\\n\`);
        for (let i = 0; i < 20; i++) {
          try { JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8')); n += 1; } catch (e) { if (e.code == null) throw e; refused[e.code] = (refused[e.code] || 0) + 1; }
        }
        if (!ready && n > 0) { ready = true; process.stdout.write(\`reading \${n}\\n\`); }
        return setImmediate(once);
      };
      once();
    `);
    // each rename the store makes, and each one refused (and so tried
    // again, or failed): said, so a reader of the log can tell the changes
    // met the reader's reads (none elsewhere than Windows)
    const rename = fs.renameSync;
    const renames = {made: 0, refused: 0};
    fs.renameSync = function(...a) {
      try { const out = rename.apply(this, a); renames.made += 1; return out; } catch (e) { renames.refused += 1; throw e; }
    };
    const failed = [];
    try {
      for (let i = 0; i < changes && failed.length === 0; i++) {
        const {err} = await update(f, 'k', add);
        if (err != null) failed.push(`${err.code} ${err.message}`);
      }
    } finally {
      fs.renameSync = rename;
    }
    process.stdout.write(`      (${renames.refused} renames refused, ${renames.made} made)\n`);
    assert.deepStrictEqual(await r.end(), {code: 0, signal: null});
    const atReady = Number((/reading (\d+)/.exec(r.said()) || [])[1]);
    const atEnd = Number((/read (\d+) refused/.exec(r.said()) || [])[1]);
    const refused = (/refused (\{.*\})/.exec(r.said()) || [])[1];
    if (refused !== '{}') process.stdout.write(`      (the reader's own reads refused: ${refused})\n`);
    assert.ok(atEnd > atReady, `the reader read on while the changes were made (${r.said()})`);
    assert.deepStrictEqual(failed, [], `a change refused (the reader: ${r.said()})`);
    assert.deepStrictEqual(onDisk(file), {k: {n: changes}});
  });

  // (Windows) a handle never closed: the refused rename is tried again until
  // update()'s deadline, then the change fails with the refusal's code, the
  // store's file named and the wait said, the file as it was and no new file
  // left beside it -- told to its caller, never lost silently
  winIt('a rename still refused at update()\'s deadline fails the change with its code and the wait, the file as it was (Windows)', async () => {
    r = await reader(`
      const fd = require('fs').openSync(${JSON.stringify(file)}, 'r');
      process.stdout.write('open\\n');
      process.stdin.resume();
      process.stdin.once('end', () => { require('fs').closeSync(fd); });
    `);
    const {err} = await update(f, 'k', add);
    assert.deepStrictEqual(await r.end(), {code: 0, signal: null});
    assert.ok(err != null && (err.code === 'EPERM' || err.code === 'EBUSY'), `refused with its code: ${err != null ? `${err.code} ${err.message}` : 'no error'}`);
    assert.strictEqual(err.path, file, 'the store\'s file named, not the new one');
    assert.match(err.message, /still refused at update\(\)'s deadline, 10000 ms/);
    assert.deepStrictEqual(onDisk(file), {k: {n: 0}}, 'the file as it was');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((e) => e.includes('.tmp-')), [], 'no new file left');
  });

  openDirs.hooks();
});

// R-exit-flush-refused: flush() (close, the exit flush) is synchronous, and
// on Windows its rename is refused while another process has the file open
// (a reader without the lock). It was rescheduled, and at exit that write was
// lost (local-kv's kv.json: modules' data, task tombstones, asks). It tries a
// refused rename again within its one wait (LOCK_WAIT_MS: the lock's and the
// rename's together), the lock released between attempts.
const flushDirs = require('../helpers/test-tmp').forFile(['ch-store-04-flush-']);

describe('store 04: a flush outlasts a reader holding the file (R-exit-flush-refused)', function() {
  this.timeout(60000);
  const winIt = process.platform === 'win32' ? it : it.skip;
  let file = null;
  let f = null;
  let r = null;
  beforeEach(() => {
    file = path.join(flushDirs.mkdtemp('ch-store-04-flush-'), 'kv.json');
    f = openJsonFile(file, {debounceMs: 60000});
    f.set('k', {n: 0});
    f.flush();
  });
  afterEach(async () => {
    if (r != null) { await r.kill(); r = null; }
    f.close();
  });

  // The other process closes its handle on its own (the flush blocks this
  // process, so the test can't tell it to), once it has seen the new file
  // appear a second time: a second attempt, which only a refused rename
  // makes, so the flush is trying again when the handle closes (Windows).
  // Elsewhere the rename is never refused, and the flush writes at once.
  it('a flush while another process has the file open, closing it once the flush tries again, has written the change when it returns', async () => {
    r = await reader(`
      const fs = require('fs');
      const fd = fs.openSync(${JSON.stringify(file)}, 'r');
      let closed = false;
      const close = () => { if (!closed) { closed = true; fs.closeSync(fd); } };
      process.stdout.write('open\\n');
      process.stdin.resume();
      process.stdin.once('end', close);
      const dir = ${JSON.stringify(path.dirname(file))};
      const tmp = ${JSON.stringify(`${path.basename(file)}.tmp-`)};
      let was = false;
      let seen = 0;
      const watch = () => {
        if (closed) return;
        const is = fs.readdirSync(dir).some((e) => e.startsWith(tmp));
        if (is && !was) seen += 1;
        was = is;
        if (seen >= 2) return close();
        setImmediate(watch);
      };
      watch();
    `);
    f.set('k', {n: 1});
    f.flush();
    assert.deepStrictEqual(onDisk(file), {k: {n: 1}}, 'written by the flush itself, not a later retry');
    assert.deepStrictEqual(await r.end(), {code: 0, signal: null});
  });

  // (Windows) a handle never closed: the flush gives up at its one wait, and
  // the change is kept for the scheduled write, which lands it once the
  // other process has closed the file
  winIt('a handle never closed: the flush gives up within its wait, and the change is written once the file is let go (Windows)', async () => {
    r = await reader(`
      const fd = require('fs').openSync(${JSON.stringify(file)}, 'r');
      process.stdout.write('open\\n');
      process.stdin.resume();
      process.stdin.once('end', () => { require('fs').closeSync(fd); });
    `);
    f.set('k', {n: 1});
    f.flush();
    // (it returned: it gave up at its wait, and kept the change)
    assert.deepStrictEqual(onDisk(file), {k: {n: 0}}, 'not written while the handle is held');
    assert.deepStrictEqual(await r.end(), {code: 0, signal: null});
    const until = Date.now() + 15000;
    while (onDisk(file).k.n !== 1 && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
    assert.deepStrictEqual(onDisk(file), {k: {n: 1}}, 'the scheduled write landed it');
  });

  flushDirs.hooks();
});

// R-free-counter-double: a file found corrupt is moved aside, and the write
// then builds from this process's own map. Two paths built from that map
// by mistake: (1, Windows) update() tries a refused rename again, and its
// second attempt found no file (the first had moved it aside), so it built
// from nothing -- the record's free call counted as never there, the other
// keys dropped -- and the first attempt's fn had already changed the map's
// own nested objects (metering's free-call counter); (2, everywhere) a
// reload() that found the file corrupt moved it aside, and the next write
// found no file and wrote only the unwritten keys: the map's other keys
// lost from the file and from memory.
const corruptDirs = require('../helpers/test-tmp').forFile(['ch-store-04-corrupt-']);

describe('store 04: a write after a corrupt file builds from this process\'s map, once (R-free-counter-double)', function() {
  this.timeout(60000);
  const winIt = process.platform === 'win32' ? it : it.skip;
  const {meterId} = require('../../lib/key-fingerprint');
  const LocalMeteringProvider = require('../../lib/metering/local-provider');

  // (Windows: only there is a refused rename tried again -- renameRefused in
  // lib/store/json-file.js -- so the retry this case needs runs nowhere else)
  winIt('a charge whose rename is refused once, on a file found corrupt, spends one free call and keeps the other keys (Windows)', async () => {
    const dir = corruptDirs.mkdtemp('ch-store-04-corrupt-');
    const file = path.join(dir, 'metering.json');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const id = meterId(apiKey);
    const seeded = {other: {balance: 3, toolPriceRecord: {}}};
    seeded[id] = {balance: 10, toolPriceRecord: {t: {count: 2}}};
    fs.writeFileSync(file, JSON.stringify(seeded));
    const provider = new LocalMeteringProvider({meter: true, storePath: dir});
    const rename = fs.renameSync;
    let answer = null;
    try {
      fs.writeFileSync(file, '{"broken": ');
      // the first rename of a new file over the store's file refused, as
      // another process's open handle refuses it; the move-aside goes through
      let refused = 0;
      fs.renameSync = function(from, to) {
        if (refused === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) {
          refused += 1;
          throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'rename'});
        }
        return rename.apply(this, arguments);
      };
      answer = await new Promise((resolve, reject) => provider.recordCall(apiKey, 't', 5, (err, a) => (err != null ? reject(err) : resolve(a))));
      assert.strictEqual(refused, 1, 'the first rename was refused');
    } finally {
      fs.renameSync = rename;
      provider.close();
    }
    assert.ok(fs.renameSync === rename, 'the stub is gone');
    assert.deepStrictEqual(answer, {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1});
    assert.deepStrictEqual(onDisk(file), {other: {balance: 3, toolPriceRecord: {}}, [id]: {balance: 10, toolPriceRecord: {t: {count: 1}}}});
  });

  it('a reload() that finds the file corrupt loses no key: the next write is this process\'s whole map, an own __proto__ key too', () => {
    const file = path.join(corruptDirs.mkdtemp('ch-store-04-corrupt-'), 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', {n: 1});
      f.set('__proto__', {own: true});
      f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.reload();
      f.set('b', {n: 2});
      f.flush();
      const disk = onDisk(file);
      assert.deepStrictEqual(Object.keys(disk).sort(), ['__proto__', 'a', 'b']);
      assert.deepStrictEqual([disk.a, Object.getOwnPropertyDescriptor(disk, '__proto__').value, disk.b], [{n: 1}, {own: true}, {n: 2}]);
      assert.deepStrictEqual(Object.keys(f.data).sort(), ['__proto__', 'a', 'b'], 'the map in memory kept them too');
      assert.deepStrictEqual(Object.getOwnPropertyDescriptor(f.data, '__proto__').value, {own: true});
      assert.ok(Object.getPrototypeOf(f.data) === Object.prototype, 'an own key, not the prototype');
    } finally {
      f.close();
    }
  });

  it('once a write has landed, a file removed later is the file as it is now: only the unwritten keys', () => {
    const file = path.join(corruptDirs.mkdtemp('ch-store-04-corrupt-'), 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1);
      f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.set('b', 2);
      f.flush();
      assert.deepStrictEqual(onDisk(file), {a: 1, b: 2}, 'the corrupt file rewritten from the whole map');
      fs.unlinkSync(file);
      f.set('c', 3);
      f.flush();
      assert.deepStrictEqual(onDisk(file), {c: 3});
    } finally {
      f.close();
    }
  });

  // (the medium on 3a134c1e, 1) local-kv reloads on an interval and a balance
  // check reloads: a second reload() found no file and took {} as the map
  it('reload() again and again after the file was found corrupt keeps the map, and the next write is all of it', () => {
    const file = path.join(corruptDirs.mkdtemp('ch-store-04-corrupt-'), 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1); f.set('z', 9);
      f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.reload(); f.reload(); f.reload();
      assert.deepStrictEqual(f.data, {a: 1, z: 9}, 'the map in memory as it was');
      f.set('b', 2);
      f.flush();
      assert.deepStrictEqual(onDisk(file), {a: 1, z: 9, b: 2});
    } finally {
      f.close();
    }
  });

  // a corrupt file removed before the rewrite, as a whole store reset removes
  // it: the store is gone, not rebuilt from memory
  it('a corrupt file removed before the rewrite: the next write is only the unwritten keys', () => {
    const dir = corruptDirs.mkdtemp('ch-store-04-corrupt-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1);
      f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.reload();
      fs.unlinkSync(file);
      f.set('c', 3);
      f.flush();
      assert.deepStrictEqual(onDisk(file), {c: 3});
    } finally {
      f.close();
    }
  });

  // (the medium on 3a134c1e, 3) a value set and not yet written is the one
  // update()'s fn is handed: it was the map's own object, so a refused rename
  // tried again ran fn on the already-changed record (Windows, as above)
  winIt('a record set and not yet written, then a charge whose rename is refused once, spends one free call (Windows)', async () => {
    const dir = corruptDirs.mkdtemp('ch-store-04-corrupt-');
    const file = path.join(dir, 'metering.json');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const id = meterId(apiKey);
    const provider = new LocalMeteringProvider({meter: true, storePath: dir});
    const rename = fs.renameSync;
    let answer = null;
    try {
      provider.file.set(id, {balance: 10, toolPriceRecord: {t: {count: 2}}});
      let refused = 0;
      fs.renameSync = function(from, to) {
        if (refused === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) {
          refused += 1;
          throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'rename'});
        }
        return rename.apply(this, arguments);
      };
      answer = await new Promise((resolve, reject) => provider.recordCall(apiKey, 't', 5, (err, a) => (err != null ? reject(err) : resolve(a))));
      assert.strictEqual(refused, 1, 'the first rename was refused');
    } finally {
      fs.renameSync = rename;
      provider.close();
    }
    assert.ok(fs.renameSync === rename, 'the stub is gone');
    assert.deepStrictEqual(answer, {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1});
    assert.deepStrictEqual(onDisk(file), {[id]: {balance: 10, toolPriceRecord: {t: {count: 1}}}});
  });

  // (the medium on f66ec188, 3) everywhere: fn is handed a copy, so a fn that
  // changes its value and then throws leaves the map, and the unwritten value
  // the next write takes, as they were
  it('update()\'s fn is handed a copy: one that changes its value and throws changes neither the map nor the next write', async () => {
    const file = path.join(corruptDirs.mkdtemp('ch-store-04-corrupt-'), 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('k', {t: {count: 2}});
      const {err} = await update(f, 'k', (v) => { v.t.count -= 1; throw new Error('fn refused'); });
      assert.strictEqual(err && err.message, 'fn refused');
      assert.deepStrictEqual(f.data.k, {t: {count: 2}}, 'the map as it was');
      f.flush();
      assert.deepStrictEqual(onDisk(file), {k: {t: {count: 2}}}, 'the next write as it was');
    } finally {
      f.close();
    }
  });

  // (the high on 38015155, 2) every OS: a write that failed after its own
  // move-aside (ENOSPC, EIO, any rename error) left no file, and the next
  // charge built from nothing on every OS, not only Windows' retry
  it('a charge whose write fails after the file was found corrupt, then another charge: one free call spent, the other keys kept', async () => {
    const dir = corruptDirs.mkdtemp('ch-store-04-corrupt-');
    const file = path.join(dir, 'metering.json');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const id = meterId(apiKey);
    const seeded = {other: {balance: 3, toolPriceRecord: {}}};
    seeded[id] = {balance: 10, toolPriceRecord: {t: {count: 2}}};
    fs.writeFileSync(file, JSON.stringify(seeded));
    const provider = new LocalMeteringProvider({meter: true, storePath: dir});
    const rename = fs.renameSync;
    const charge = () => new Promise((resolve) => provider.recordCall(apiKey, 't', 5, (err, a) => resolve({err, a})));
    let first = null;
    let second = null;
    try {
      fs.writeFileSync(file, '{"broken": ');
      let failed = 0;
      fs.renameSync = function(from, to) {
        if (failed === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) {
          failed += 1;
          throw Object.assign(new Error(`EIO: i/o error, rename '${from}' -> '${to}'`), {code: 'EIO', syscall: 'rename'});
        }
        return rename.apply(this, arguments);
      };
      first = await charge();
      second = await charge();
      assert.strictEqual(failed, 1, 'the first write failed');
    } finally {
      fs.renameSync = rename;
      provider.close();
    }
    assert.ok(fs.renameSync === rename, 'the stub is gone');
    assert.strictEqual(first.err && first.err.code, 'EIO');
    assert.deepStrictEqual(second, {err: null, a: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1}});
    assert.deepStrictEqual(onDisk(file), {other: {balance: 3, toolPriceRecord: {}}, [id]: {balance: 10, toolPriceRecord: {t: {count: 1}}}});
  });

  // (the high on 38015155, 1) a good file read since the move-aside is the
  // file as it is: once it is removed, the store is gone, even with the aside
  // file still there
  it('a good file read after a corrupt one ends the rewrite: that file removed, the next write is only the unwritten keys', () => {
    const dir = corruptDirs.mkdtemp('ch-store-04-corrupt-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1);
      f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.reload();
      fs.writeFileSync(file, JSON.stringify({x: 1}));
      f.reload();
      assert.deepStrictEqual(f.data, {x: 1});
      fs.unlinkSync(file);
      f.set('c', 3);
      f.flush();
      assert.deepStrictEqual(onDisk(file), {c: 3});
    } finally {
      f.close();
    }
  });

  corruptDirs.hooks();
});

// R-store-aside-locked: a corrupt file is copied aside and replaced under the
// lock, in one hold, by the first writer; nothing else moves it. A write that
// fails leaves it in place (corrupt, never missing), so every process finds it
// so and rebuilds; reload() and open move nothing and ask for that rewrite.
// Only the first writer after a corruption writes its whole map; later ones
// read that file and lay their unwritten keys over it, as always: keys another
// process held only in memory, not unwritten, are not recovered.
const lockedDirs = require('../helpers/test-tmp').forFile(['ch-store-04-locked-']);

describe('store 04: a corrupt file is copied aside and replaced under the lock, never moved without it (R-store-aside-locked)', function() {
  this.timeout(60000);
  const logger = require('../../lib/logger');
  let logged = null;
  let W = null;
  beforeEach(() => { logged = []; W = logger.W; logger.W = (line) => { logged.push(String(line)); }; });
  afterEach(() => { logger.W = W; });
  // (process-wide: the read error last said for each file, cleared when this describe ends)
  after(() => { require('../../lib/store/json-file').forgetReadErrors(); });
  const aside = (dir, base) => fs.readdirSync(dir).filter((e) => e.startsWith(`${base}.corrupt-`));

  it('a write that fails after the file was found corrupt leaves it there: another process writes its whole map, and this one\'s change goes over it', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const a = openJsonFile(file, {debounceMs: 60000});
    a.set('k1', 1); a.set('k2', 2); a.flush();
    const b = openJsonFile(file, {debounceMs: 60000});
    const rename = fs.renameSync;
    try {
      fs.writeFileSync(file, '{"broken": ');
      let failed = 0;
      fs.renameSync = function(from, to) {
        if (failed === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) {
          failed += 1;
          throw Object.assign(new Error(`EIO: i/o error, rename '${from}' -> '${to}'`), {code: 'EIO', syscall: 'rename'});
        }
        return rename.apply(this, arguments);
      };
      const first = await update(a, 'k1', (v) => (v || 0) + 10);
      assert.strictEqual(first.err && first.err.code, 'EIO');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ', 'the corrupt file is still there, not missing');
      b.set('b', 3); b.flush();
      assert.deepStrictEqual(onDisk(file), {k1: 1, k2: 2, b: 3}, 'the other process wrote its whole map');
      const second = await update(a, 'k1', (v) => (v || 0) + 10);
      assert.strictEqual(second.err, null);
    } finally {
      fs.renameSync = rename;
      a.close(); b.close();
    }
    assert.ok(fs.renameSync === rename, 'the stub is gone');
    assert.deepStrictEqual(onDisk(file), {k1: 11, k2: 2, b: 3});
  });

  it('the first writer after a corruption writes its whole map; a later one\'s unwritten keys go over it', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const a = openJsonFile(file, {debounceMs: 60000});
    try {
      a.set('x', 1); a.flush();
      const b = openJsonFile(file, {debounceMs: 60000});
      try {
        fs.writeFileSync(file, '{"broken": ');
        a.reload(); a.flush();
        assert.deepStrictEqual(onDisk(file), {x: 1}, 'the first writer\'s whole map, though nothing of it was unwritten');
        b.set('y', 2); b.flush();
      } finally {
        b.close();
      }
    } finally {
      a.close();
    }
    assert.deepStrictEqual(onDisk(file), {x: 1, y: 2});
    assert.strictEqual(aside(dir, 'm.json').length, 1, 'one copy of the corrupt file, kept');
  });

  it('reload() never moves a file: a good one written between its read and a move stays', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const read = fs.readFileSync;
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, JSON.stringify({good: true}));
      // (the read sees a corrupt file; by the time anything would move it, another process has renamed a good one into place)
      let once = 0;
      fs.readFileSync = function(p) {
        if (once === 0 && p === file) { once += 1; return '{"broken": '; }
        return read.apply(this, arguments);
      };
      f.reload();
      assert.strictEqual(once, 1, 'the read saw the corrupt file');
      fs.readFileSync = read;
      assert.deepStrictEqual(onDisk(file), {good: true}, 'nothing moved it');
    } finally {
      fs.readFileSync = read;
      f.close();
    }
    assert.ok(fs.readFileSync === read, 'the stub is gone');
    assert.deepStrictEqual(onDisk(file), {good: true});
    assert.strictEqual(aside(dir, 'm.json').length, 0, 'nothing copied: the write found a good file');
  });

  it('a corrupt file found by reload(), then a close with nothing unwritten: the file holds the whole map, a copy of the corrupt one kept', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    f.set('a', 1); f.set('b', 2); f.flush();
    fs.writeFileSync(file, '{"broken": ');
    f.reload();
    assert.deepStrictEqual(f.data, {a: 1, b: 2});
    f.close();
    assert.deepStrictEqual(onDisk(file), {a: 1, b: 2});
    const kept = aside(dir, 'm.json');
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), '{"broken": ');
    assert.ok(logged.some((l) => l.includes(file) && l.includes(kept[0])), `the warning names the copy (${JSON.stringify(logged)})`);
  });

  it('a copy aside that can\'t be made never blocks the write: the whole map is written, and the warning says no copy was kept', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const copy = fs.copyFileSync;
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, '{"broken": ');
      fs.copyFileSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), {code: 'ENOSPC', syscall: 'copyfile'}); };
      f.set('b', 2); f.flush();
    } finally {
      fs.copyFileSync = copy;
      f.close();
    }
    assert.ok(fs.copyFileSync === copy, 'the stub is gone');
    assert.deepStrictEqual(onDisk(file), {a: 1, b: 2});
    assert.strictEqual(aside(dir, 'm.json').length, 0);
    assert.ok(logged.some((l) => l.includes(file) && /no copy (of it )?was kept/.test(l) && l.includes('ENOSPC')), `the warning says no copy was kept, and why (${JSON.stringify(logged)})`);
  });

  it('a read error is logged once for its code, and once when the file can be read again', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const read = fs.readFileSync;
    let thrown = 0;
    try {
      f.set('a', 1); f.flush();
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      for (let i = 0; i < 3; i++) { try { f.reload(); } catch (e) { thrown += 1; } }
      fs.readFileSync = read;
      f.reload(); f.reload();
    } finally {
      fs.readFileSync = read;
      f.close();
    }
    assert.strictEqual(thrown, 3, 'each reload still says it could not read');
    const mine = logged.filter((l) => l.includes(file));
    assert.strictEqual(mine.filter((l) => l.includes('EACCES')).length, 1, `once for the code (${JSON.stringify(mine)})`);
    assert.strictEqual(mine.filter((l) => /read again|readable again/.test(l)).length, 1, `once when it clears (${JSON.stringify(mine)})`);
  });

  it('local-kv\'s interval while kv.json can\'t be read: no throw out of it, and one line for the code', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalKv = require('../../lib/local-kv');
    const kv = new LocalKv({storePath: dir});
    const file = path.join(dir, 'kv.json');
    const read = fs.readFileSync;
    try {
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      for (let i = 0; i < 3; i++) kv.tick();
    } finally {
      fs.readFileSync = read;
      kv.close();
    }
    assert.ok(fs.readFileSync === read, 'the stub is gone');
    assert.strictEqual(logged.filter((l) => l.includes(file) && l.includes('EACCES')).length, 1, JSON.stringify(logged));
  });

  it('a balance asked for while the ledger can\'t be read is LEDGER_UNREADABLE (retryable), never a throw', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const provider = new LocalMeteringProvider({meter: true, storePath: dir});
    const file = path.join(dir, 'metering.json');
    const read = fs.readFileSync;
    let got = null;
    try {
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      got = await new Promise((resolve) => {
        try { provider.checkBalance(`k-${require('crypto').randomBytes(8).toString('hex')}`, (err, r) => resolve({err, r})); } catch (e) { resolve({thrown: e}); }
      });
    } finally {
      fs.readFileSync = read;
      provider.close();
    }
    assert.ok(fs.readFileSync === read, 'the stub is gone');
    assert.strictEqual(got.thrown, undefined, 'never thrown');
    assert.deepStrictEqual(got.err && [got.err.code, require('../../lib/error-catalogue').CODES[got.err.code].retryable], ['LEDGER_UNREADABLE', true]);
    assert.strictEqual(got.r, undefined);
  });

  // (the medium on cb7b5528)
  it('a good read ends the copy kept for a corruption: a later corruption gets a copy of its own', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const rename = fs.renameSync;
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, '{"first": ');
      let failed = 0;
      fs.renameSync = function(from, to) {
        if (failed === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) { failed += 1; throw Object.assign(new Error('EIO: i/o error, rename'), {code: 'EIO', syscall: 'rename'}); }
        return rename.apply(this, arguments);
      };
      assert.strictEqual((await update(f, 'a', (v) => v + 1)).err.code, 'EIO');
      fs.renameSync = rename;
      fs.writeFileSync(file, JSON.stringify({a: 1, good: true}));
      f.reload();
      fs.writeFileSync(file, '{"second": ');
      f.set('z', 9); f.flush();
    } finally {
      fs.renameSync = rename;
      f.close();
    }
    const kept = aside(dir, 'm.json').map((e) => fs.readFileSync(path.join(dir, e), 'utf8')).sort();
    assert.deepStrictEqual(kept, ['{"first": ', '{"second": ']);
  });

  it('a corrupt ledger this process saw whole is a balance told from its map (the rewrite pending), never refused', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const file = path.join(dir, 'metering.json');
    fs.writeFileSync(file, JSON.stringify({[require('../../lib/key-fingerprint').meterId(apiKey)]: {balance: 10, toolPriceRecord: {}}}));
    const provider = new LocalMeteringProvider({meter: true, storePath: dir});
    let got = null;
    try {
      fs.writeFileSync(file, '{"broken": ');
      got = await new Promise((resolve) => provider.checkBalance(apiKey, (err, r) => resolve({err, r})));
    } finally {
      provider.close();
    }
    assert.deepStrictEqual(got, {err: null, r: {balance: 10}});
  });

  it('a copy aside whose first name is taken gets another: the copy is kept', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const copy = fs.copyFileSync;
    const names = [];
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, '{"broken": ');
      fs.copyFileSync = function(from, to) {
        names.push(to);
        if (names.length === 1) throw Object.assign(new Error(`EEXIST: file already exists, copyfile '${from}' -> '${to}'`), {code: 'EEXIST', syscall: 'copyfile'});
        return copy.apply(this, arguments);
      };
      f.set('b', 2); f.flush();
    } finally {
      fs.copyFileSync = copy;
      f.close();
    }
    assert.ok(fs.copyFileSync === copy, 'the stub is gone');
    assert.strictEqual(names.length, 2, 'a second name was tried');
    assert.notStrictEqual(names[0], names[1]);
    assert.deepStrictEqual(aside(dir, 'm.json').map((e) => path.join(dir, e)), [names[1]]);
    assert.strictEqual(fs.readFileSync(names[1], 'utf8'), '{"broken": ');
  });

  it('a read error with no code is logged once, and once when it clears', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const read = fs.readFileSync;
    try {
      f.set('a', 1); f.flush();
      fs.readFileSync = function(p) { if (p === file) throw new Error('it broke'); return read.apply(this, arguments); };
      for (let i = 0; i < 2; i++) { try { f.reload(); } catch (e) { /* said */ } }
      fs.readFileSync = read;
      f.reload();
    } finally {
      fs.readFileSync = read;
      f.close();
    }
    const mine = logged.filter((l) => l.includes(file));
    assert.strictEqual(mine.filter((l) => l.includes('it broke')).length, 1, JSON.stringify(mine));
    assert.strictEqual(mine.filter((l) => /can be read again/.test(l)).length, 1, JSON.stringify(mine));
  });

  it('a close with only the corrupt file left to replace says that, not "0 changes"', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const rename = fs.renameSync;
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, '{"broken": ');
      f.reload();
      fs.renameSync = function(from, to) {
        if (to === file && String(from).startsWith(`${file}.tmp-`)) throw Object.assign(new Error('EIO: i/o error, rename'), {code: 'EIO', syscall: 'rename'});
        return rename.apply(this, arguments);
      };
      f.close();
    } finally {
      fs.renameSync = rename;
    }
    const closed = logged.filter((l) => l.includes(file) && l.includes('closed'));
    assert.strictEqual(closed.length, 1, JSON.stringify(logged));
    assert.ok(!/0 change/.test(closed[0]) && /corrupt file not replaced/.test(closed[0]), closed[0]);
  });

  // (the Reviewer's ruling (A) on cb7b5528's medium, 3: only a map that saw
  // a good copy of the file may replace a corrupt one; every store the same)
  it('metering: a map that never saw a good copy refuses to replace the corrupt ledger; a charge is refused until a map that did replaces it', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const id = require('../../lib/key-fingerprint').meterId(apiKey);
    const file = path.join(dir, 'metering.json');
    fs.writeFileSync(file, JSON.stringify({[id]: {balance: 10, toolPriceRecord: {t: {count: 1}}}, other: {balance: 3, toolPriceRecord: {}}}));
    const known = openJsonFile(file, {debounceMs: 60000});
    fs.writeFileSync(file, '{"broken": ');
    const fresh = new LocalMeteringProvider({meter: true, storePath: dir});
    const charge = () => new Promise((resolve) => fresh.recordCall(apiKey, 't', 5, (err, a) => resolve({err, a})));
    let refused = null;
    let after = null;
    try {
      refused = await charge();
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ', 'not replaced by a map that never saw it whole');
      known.reload(); known.flush();
      after = await charge();
    } finally {
      fresh.close(); known.close();
    }
    assert.ok(refused.err != null && refused.err.message.includes(file), String(refused.err && refused.err.message));
    assert.deepStrictEqual(after, {err: null, a: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 0}});
    assert.deepStrictEqual(onDisk(file), {[id]: {balance: 10, toolPriceRecord: {t: {count: 0}}}, other: {balance: 3, toolPriceRecord: {}}});
  });

  it('used nonces: a store that never saw the file whole refuses a use while it is corrupt (fail closed), never a first use', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'used-nonces.json');
    const nonce = require('crypto').randomBytes(16).toString('hex');
    const until = Date.now() + 60000;
    fs.writeFileSync(file, '{"broken": ');
    // (a store of its own, in a process of its own: its exit handlers and open map stay there)
    const r = child(`
      const used = require(${JSON.stringify(path.join(ROOT, 'lib', 'store'))}).createStore({store: 'local', storePath: ${JSON.stringify(dir)}}).usedNonces;
      used.use(${JSON.stringify(nonce)}, ${until}).then((first) => { console.log(JSON.stringify({first})); }, (err) => { console.log(JSON.stringify({err: err.message})); });
    `);
    const got = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.strictEqual(got.first, undefined, 'never answered as a first use');
    assert.ok(got.err != null && got.err.includes(file), r.stdout + r.stderr);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ');
  });

  it('kv: a map that never saw the file whole answers every command with an error, and once one that did replaces it, goes on from what it holds', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalKv = require('../../lib/local-kv');
    const run = (kv, ...a) => new Promise((resolve) => kv[a[0]](...a.slice(1), (e, r) => resolve(e != null ? {err: e} : {r})));
    const a = new LocalKv({storePath: dir});
    const file = path.join(dir, 'kv.json');
    let b = null;
    const got = {};
    try {
      await run(a, 'set', 'counter', '57'); a.file.flush();
      fs.writeFileSync(file, '{"broken": ');
      b = new LocalKv({storePath: dir});
      got.set = await run(b, 'set', 'counter', '1');
      got.get = await run(b, 'get', 'counter');
      b.file.flush();
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ', 'the unknown map wrote nothing');
      a.reload(); a.file.flush();
      got.after = await run(b, 'get', 'counter');
      await run(b, 'set', 'other', 'x'); b.file.flush();
    } finally {
      if (b != null) b.close();
      a.close();
    }
    assert.ok(got.set.err != null && got.get.err != null, JSON.stringify(got));
    assert.deepStrictEqual(got.after, {r: '57'}, 'the real value, not one made against nothing');
    assert.deepStrictEqual([onDisk(file).counter.v, onDisk(file).other.v], ['57', 'x']);
  });

  it('metering: a charged call is refused before it runs while the ledger is corrupt and this process never saw it whole (LEDGER_CORRUPT, not retryable, from the billed gate and from checkBalance); an uncharged one is served', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const file = path.join(dir, 'metering.json');
    fs.writeFileSync(file, JSON.stringify({other: {balance: 3, toolPriceRecord: {}}}));
    const known = openJsonFile(file, {debounceMs: 60000});
    fs.writeFileSync(file, '{"broken": ');
    const fresh = new LocalMeteringProvider({meter: true, storePath: dir});
    const gate = (billed = true) => new Promise((resolve) => fresh.rateLimit(`k-${require('crypto').randomBytes(8).toString('hex')}`, (err, r) => resolve({err, r}), {billed}));
    let before = null;
    let after = null;
    let balance = null;
    let uncharged = null;
    try {
      before = await gate();
      uncharged = await gate(false);
      balance = await new Promise((resolve) => fresh.checkBalance(`k-${require('crypto').randomBytes(8).toString('hex')}`, (err, r) => resolve({err, r})));
      known.reload(); known.flush();
      after = await gate();
    } finally {
      fresh.close(); known.close();
    }
    assert.deepStrictEqual(before.err && [before.err.code, require('../../lib/error-catalogue').CODES[before.err.code].retryable], ['LEDGER_CORRUPT', false]);
    assert.deepStrictEqual(balance.err && balance.err.code, 'LEDGER_CORRUPT', 'checkBalance answers the same');
    assert.deepStrictEqual(uncharged, {err: null, r: {limited: false}}, 'an uncharged call is not refused for the ledger');
    assert.deepStrictEqual(after, {err: null, r: {limited: false}});
  });

  it('a good file read by a write that then fails is taken in: a later corruption is replaced with it, not with the empty map', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    fs.writeFileSync(file, '{"broken": ');
    const b = openJsonFile(file, {debounceMs: 60000});
    const rename = fs.renameSync;
    try {
      fs.writeFileSync(file, JSON.stringify({k1: 1, k2: 2}));
      let failed = 0;
      fs.renameSync = function(from, to) {
        if (failed === 0 && to === file && String(from).startsWith(`${file}.tmp-`)) { failed += 1; throw Object.assign(new Error('EIO: i/o error, rename'), {code: 'EIO', syscall: 'rename'}); }
        return rename.apply(this, arguments);
      };
      assert.strictEqual((await update(b, 'k3', () => 3)).err.code, 'EIO');
      fs.renameSync = rename;
      assert.deepStrictEqual(b.data, {k1: 1, k2: 2}, 'the good file taken in');
      fs.writeFileSync(file, '{"broken again": ');
      b.set('z', 9); b.flush();
    } finally {
      fs.renameSync = rename;
      b.close();
    }
    assert.deepStrictEqual(onDisk(file), {k1: 1, k2: 2, z: 9});
  });

  it('a flush that can\'t write for a corrupt file it holds no copy of says how many changes are not written', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    fs.writeFileSync(file, '{"broken": ');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1); f.set('b', 2); f.flush();
    } finally {
      f.close();
    }
    assert.ok(logged.some((l) => l.includes(file) && /2 change\(s\) not written/.test(l) && /holds no copy/.test(l)), JSON.stringify(logged));
  });

  it('a file this map replaced, corrupt again: said again, and the balance can be told meanwhile', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    try {
      f.set('a', 1); f.flush();
      fs.writeFileSync(file, '{"one": ');
      f.reload(); f.flush();
      fs.writeFileSync(file, '{"two": ');
      f.reload(); f.flush();
    } finally {
      f.close();
    }
    assert.strictEqual(logged.filter((l) => l.includes(file) && /could not be read as a JSON object/.test(l)).length, 2, JSON.stringify(logged));
  });

  it('the user moves the corrupt file away: a map opened on the missing file writes at once, and so does one that never saw it whole', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    fs.writeFileSync(file, '{"broken": ');
    const unknown = openJsonFile(file, {debounceMs: 60000});
    try {
      unknown.set('u', 1); unknown.flush();
      assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ');
      fs.renameSync(file, `${file}.moved-by-the-user`);
      const fresh = openJsonFile(file, {debounceMs: 60000});
      fresh.set('f', 2); fresh.close();
      assert.deepStrictEqual(onDisk(file), {f: 2});
      unknown.flush();
    } finally {
      unknown.close();
    }
    assert.deepStrictEqual(onDisk(file), {f: 2, u: 1});
  });

  // (the medium on the final range, 562c91ab)
  it('kv: the main thread\'s purge and listing refuse on a map that never saw the file whole, and work once it is replaced', async () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalKv = require('../../lib/local-kv');
    const run = (kv, ...a) => new Promise((resolve, reject) => kv[a[0]](...a.slice(1), (e, r) => (e ? reject(e) : resolve(r))));
    const a = new LocalKv({storePath: dir});
    const file = path.join(dir, 'kv.json');
    let b = null;
    const got = {};
    try {
      await run(a, 'set', 'm:mod:x', '1'); await run(a, 'set', 'keep', '2'); a.file.flush();
      fs.writeFileSync(file, '{"broken": ');
      b = new LocalKv({storePath: dir});
      for (const [name, fn] of [['purge', () => b.deletePrefix('m:mod:')], ['list', () => b.keysWithPrefix('m:mod:')]]) {
        try { got[name] = {r: fn()}; } catch (e) { got[name] = {err: e.message}; }
      }
      a.reload(); a.file.flush();
      got.after = b.deletePrefix('m:mod:'); b.file.flush();
    } finally {
      if (b != null) b.close();
      a.close();
    }
    assert.ok(/holds no copy of it/.test(got.purge.err) && /holds no copy of it/.test(got.list.err), JSON.stringify(got));
    assert.strictEqual(got.after, 1);
    assert.deepStrictEqual(Object.keys(onDisk(file)), ['keep']);
  });

  it('a read error at open is said once for its code, however often the store is opened again', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    fs.writeFileSync(file, '{}');
    const read = fs.readFileSync;
    let thrown = 0;
    try {
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      for (let i = 0; i < 3; i++) { try { openJsonFile(file); } catch (e) { thrown += 1; } }
    } finally {
      fs.readFileSync = read;
    }
    const f = openJsonFile(file);
    f.close();
    assert.strictEqual(thrown, 3, 'each open still says it could not read');
    const mine = logged.filter((l) => l.includes(file));
    assert.strictEqual(mine.filter((l) => l.includes('EACCES')).length, 1, JSON.stringify(mine));
    assert.ok(mine.includes(`local store: ${file} could not be read (EACCES)`), `at open there is no map to keep (${JSON.stringify(mine)})`);
    assert.strictEqual(mine.filter((l) => /can be read again/.test(l)).length, 1, JSON.stringify(mine));
  });

  it('a read error is said once for its code, not again by each write that meets it', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file, {debounceMs: 60000});
    const read = fs.readFileSync;
    try {
      f.set('a', 1); f.flush();
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      f.set('b', 2); f.flush(); f.flush(); f.flush();
    } finally {
      fs.readFileSync = read;
      f.close();
    }
    const mine = logged.filter((l) => l.includes(file));
    assert.strictEqual(mine.filter((l) => l.includes('EACCES')).length, 1, JSON.stringify(mine));
    assert.ok(mine.includes(`local store: ${file} could not be read (EACCES); the map is kept as it is: changes made in memory wait until it can be read, and a change that needs it read first (a charge, a nonce's use) fails and is told to its caller`), JSON.stringify(mine));
    assert.ok(!mine.some((l) => /corrupt/.test(l)), `a read error is not a corrupt file (${JSON.stringify(mine)})`);
    assert.ok(mine.some((l) => /change\(s\) not written: the file could not be read/.test(l)), JSON.stringify(mine));
  });

  it('local-kv\'s interval keeps only the store\'s read errors to itself: anything else is thrown', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalKv = require('../../lib/local-kv');
    const kv = new LocalKv({storePath: dir});
    let thrown = null;
    try {
      kv.sweep = () => { throw new Error('a bug in the sweep'); };
      try { kv.tick(); } catch (e) { thrown = e; }
    } finally {
      delete kv.sweep;   // (the prototype's again: close() sweeps)
      kv.close();
    }
    assert.strictEqual(thrown && thrown.message, 'a bug in the sweep');
  });

  it('kv: a purge that meets a read error answers the store\'s own words, never the file\'s path', () => {
    const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
    const LocalKv = require('../../lib/local-kv');
    const kv = new LocalKv({storePath: dir});
    const file = path.join(dir, 'kv.json');
    const read = fs.readFileSync;
    let err = null;
    try {
      kv.file.set('m:mod:x', {t: 'string', v: '1'}); kv.file.flush();
      fs.readFileSync = function(p) {
        if (p === file) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
      try { kv.deletePrefix('m:mod:'); } catch (e) { err = e; }
    } finally {
      fs.readFileSync = read;
      kv.close();
    }
    assert.ok(err != null && /^ERR the store could not be read/.test(err.message), String(err && err.message));
    assert.ok(!err.message.includes(dir), err.message);
  });

  // (the Reviewer's ruling on the delta read, round 8) the ledger's state
  // table, a row a case: whether this runtime saw the file whole (known,
  // unknown) x the file (good, corrupt, unreadable), each path's answer: the
  // per-key gate (rateLimit), a charge (recordCall), a balance (checkBalance)
  describe('the ledger\'s state table', () => {
    const {CODES} = require('../../lib/error-catalogue');
    const {meterId} = require('../../lib/key-fingerprint');
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const apiKey = `k-${require('crypto').randomBytes(8).toString('hex')}`;
    const ask = (p, m, ...a) => new Promise((resolve) => p[m](apiKey, ...a, (err, r) => resolve(err != null ? {err: err.code} : {r})));
    // the gate of a charged call (billed: counted by the limiter, then its charge asked) and of one nothing charges
    const gate = (p, billed = true) => new Promise((resolve) => p.rateLimit(apiKey, (err, r) => resolve(err != null ? {err: err.code} : {r}), {billed}));
    const ledger = (dir) => {
      const file = path.join(dir, 'metering.json');
      fs.writeFileSync(file, JSON.stringify({[meterId(apiKey)]: {balance: 10, toolPriceRecord: {t: {count: 2}}}}));
      return file;
    };
    const read = fs.readFileSync;
    let unreadable = null;
    beforeEach(() => {
      unreadable = null;
      fs.readFileSync = function(p) {
        if (p === unreadable) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), {code: 'EACCES', syscall: 'open'});
        return read.apply(this, arguments);
      };
    });
    afterEach(() => { fs.readFileSync = read; });

    it('the two texts, word for word, with their flags and statuses', () => {
      assert.deepStrictEqual([CODES.LEDGER_CORRUPT.en, CODES.LEDGER_CORRUPT.retryable, CODES.LEDGER_CORRUPT.httpStatus],
        ["The usage ledger can't be read, so charged calls and balance checks are refused until it is repaired; the runtime's log says how", false, 500]);
      assert.deepStrictEqual([CODES.LEDGER_UNREADABLE.en, CODES.LEDGER_UNREADABLE.retryable, CODES.LEDGER_UNREADABLE.httpStatus],
        ["The usage ledger can't be read right now; charged calls and balance checks are refused until it can be read again", true, 503]);
    });

    it('known, good: the gate passes, a charge is made, the balance told', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        assert.deepStrictEqual(await ask(p, 'rateLimit'), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {r: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1}});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}});
      } finally { p.close(); }
    });

    it('known, corrupt (the rewrite pending): nothing refused; the gate passes, a charge is made from the map, the balance told from it', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        fs.writeFileSync(file, '{"broken": ');
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}});
        assert.deepStrictEqual(await ask(p, 'rateLimit'), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {r: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1}});
      } finally { p.close(); }
      assert.deepStrictEqual(onDisk(file), {[meterId(apiKey)]: {balance: 10, toolPriceRecord: {t: {count: 1}}}});
    });

    it('known, corrupt, the rewrite failing (a full disk): nothing refused; the charge answers its write\'s error, and is lost', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      const rename = fs.renameSync;
      try {
        fs.writeFileSync(file, '{"broken": ');
        fs.renameSync = function(from, to) {
          if (to === file && String(from).startsWith(`${file}.tmp-`)) throw Object.assign(new Error('ENOSPC: no space left on device, rename'), {code: 'ENOSPC', syscall: 'rename'});
          return rename.apply(this, arguments);
        };
        assert.deepStrictEqual(await ask(p, 'rateLimit'), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {err: 'ENOSPC'});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}}, 'the lost charge is in no balance');
      } finally {
        fs.renameSync = rename;
        p.close();
      }
      assert.ok(fs.renameSync === rename, 'the stub is gone');
    });

    it('known, unreadable: once a read has failed, the gate and the balance refuse LEDGER_UNREADABLE (read again first); readable again, they go on', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        unreadable = file;
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {err: 'LEDGER_UNREADABLE'});
        assert.deepStrictEqual(await gate(p), {err: 'LEDGER_UNREADABLE'});
        assert.deepStrictEqual(await gate(p, false), {r: {limited: false}}, 'an uncharged call is not refused for the ledger');
        unreadable = null;
        assert.deepStrictEqual(await gate(p), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}});
      } finally { p.close(); }
    });

    it('known, unreadable before any read has failed: every call let through before the first read fails runs; its charge\'s read fails and is told (logged and lost), and the gate then refuses', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        unreadable = file;
        assert.deepStrictEqual(await gate(p), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {err: 'EACCES'});
        assert.deepStrictEqual(await gate(p), {err: 'LEDGER_UNREADABLE'});
      } finally { p.close(); }
    });

    it('unknown, corrupt: the billed gate and the balance refuse LEDGER_CORRUPT, a charge ECORRUPT; an uncharged call is served and its charge of 0 skipped: the file byte for byte as it was', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      fs.writeFileSync(file, '{"broken": ');
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        assert.deepStrictEqual(await gate(p), {err: 'LEDGER_CORRUPT'});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {err: 'LEDGER_CORRUPT'});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {err: 'ECORRUPT'});
        assert.deepStrictEqual(await gate(p, false), {r: {limited: false}}, 'an uncharged call is not refused for the ledger');
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 0), {r: {tool: 't', charged: 0, balance: null}}, 'a charge of 0 is skipped, never attempted');
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', -5), {err: 'ECORRUPT'}, 'a credit is no charge of 0: it fails as it did');
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', null), {err: 'ECORRUPT'}, 'a cost that is not the number 0 fails as it did');
      } finally { p.close(); }
      assert.ok(fs.readFileSync(file).equals(Buffer.from('{"broken": ')), 'the file was changed');
    });

    it('unknown, unreadable: the gate and the balance refuse LEDGER_UNREADABLE', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      fs.writeFileSync(file, '{"broken": ');
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        unreadable = file;
        assert.deepStrictEqual(await gate(p), {err: 'LEDGER_UNREADABLE'});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {err: 'LEDGER_UNREADABLE'});
        assert.deepStrictEqual(await gate(p, false), {r: {limited: false}}, 'an uncharged call is not refused for the ledger');
      } finally { p.close(); }
    });

    it('a charge of 0 reads an unreadable ledger again first: readable again, it is used again (its free-call count taken)', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        unreadable = file;
        // (a read that fails: a balance request's)
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {err: 'LEDGER_UNREADABLE'});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 0), {r: {tool: 't', charged: 0, balance: null}}, 'still unreadable: skipped');
        unreadable = null;
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 0), {r: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1}});
      } finally { p.close(); }
    });

    it('unknown, then good (another process replaced it): everything goes on, read again first', async () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = ledger(dir);
      const good = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, '{"broken": ');
      const p = new LocalMeteringProvider({meter: true, storePath: dir});
      try {
        fs.writeFileSync(file, good);
        assert.deepStrictEqual(await ask(p, 'rateLimit'), {r: {limited: false}});
        assert.deepStrictEqual(await ask(p, 'recordCall', 't', 5), {r: {tool: 't', charged: 0, balance: 10, remainingFreeCalls: 1}});
        assert.deepStrictEqual(await ask(p, 'checkBalance'), {r: {balance: 10}});
      } finally { p.close(); }
    });
  });

  // (the overview) the store files this
  // process can answer nothing from: corrupt, and no map here saw it whole.
  // Read only: never a reload, which would ask for a write.
  describe('heldNoCopy: a corrupt store file this process holds no copy of', () => {
    const {heldNoCopy} = require('../../lib/store/json-file');
    const NAMES = ['metering.json', 'used-nonces.json', 'kv.json'];

    it('none there, or good: none; corrupt with no map open on it: named, in the order asked', () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), []);
      assert.deepStrictEqual(heldNoCopy(path.join(dir, 'none'), NAMES), []);
      fs.writeFileSync(path.join(dir, 'metering.json'), '{}');
      fs.writeFileSync(path.join(dir, 'kv.json'), '[]');
      fs.writeFileSync(path.join(dir, 'used-nonces.json'), '{"broken": ');
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['used-nonces.json', 'kv.json']);
      assert.deepStrictEqual(heldNoCopy(dir, ['kv.json']), ['kv.json'], 'only the names asked');
    });

    it('a map opened on the corrupt file holds no copy: named, until the file is good or moved away; the file never written by asking', () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = path.join(dir, 'kv.json');
      fs.writeFileSync(file, '{"broken": ');
      const unknown = openJsonFile(file, {debounceMs: 60000});
      try {
        assert.ok(unknown.isUnknownCorrupt());
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['kv.json']);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"broken": ');
        fs.renameSync(file, `${file}.moved-by-the-user`);
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), [], 'moved away');
        fs.writeFileSync(file, '{"a": 1}');
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), [], 'good again (another process replaced it)');
      } finally {
        unknown.close();
      }
    });

    it('a map that saw the file whole holds its copy: not named, though the file is corrupt now', () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = path.join(dir, 'metering.json');
      fs.writeFileSync(file, '{"a": 1}');
      const known = openJsonFile(file, {debounceMs: 60000});
      let knownOpen = true;
      const unknownToo = (() => { fs.writeFileSync(file, 'not json'); return openJsonFile(file, {debounceMs: 60000}); })();
      try {
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), [], 'one map here saw it whole');
        known.close();
        knownOpen = false;
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['metering.json'], 'closed, only the one that never saw it is left');
      } finally {
        if (knownOpen) known.close();
        unknownToo.close();
      }
    });

    it('a file is parsed again only when it changed; a change is seen at once, the same size or not', () => {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const file = path.join(dir, 'kv.json');
      fs.writeFileSync(file, '{"broken":}');
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['kv.json']);
      const parse = JSON.parse;
      let parsed = 0;
      JSON.parse = function(...a) { parsed++; return parse.apply(this, a); };
      try {
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['kv.json']);
        assert.strictEqual(parsed, 0, 'unchanged: not parsed again');
        fs.writeFileSync(`${file}.next`, '{"fixed":1}');   // the same size, a new inode, as a writer's rename makes
        fs.renameSync(`${file}.next`, file);
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), []);
        assert.strictEqual(parsed, 1);
      } finally {
        JSON.parse = parse;
      }
      fs.unlinkSync(file);
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), []);
      fs.writeFileSync(file, 'nope');
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), ['kv.json'], 'there again, corrupt');
    });

    it('a map opened under another spelling of its folder (a link) is found: its copy counts', function() {
      if (process.platform === 'win32') this.skip();
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      const real = path.join(dir, 'real');
      fs.mkdirSync(real);
      const link = path.join(dir, 'link');
      fs.symlinkSync(real, link, 'dir');
      fs.writeFileSync(path.join(real, 'kv.json'), '{"a": 1}');
      const known = openJsonFile(path.join(link, 'kv.json'), {debounceMs: 60000});
      try {
        fs.writeFileSync(path.join(real, 'kv.json'), 'broken');
        assert.deepStrictEqual(heldNoCopy(real, NAMES), [], 'the map opened through the link saw it whole');
      } finally {
        known.close();
      }
      assert.deepStrictEqual(heldNoCopy(real, NAMES), ['kv.json']);
    });

    it('a store file that is a folder, or can\'t be read for another reason, is not named', function() {
      const dir = lockedDirs.mkdtemp('ch-store-04-locked-');
      fs.mkdirSync(path.join(dir, 'kv.json'));
      assert.deepStrictEqual(heldNoCopy(dir, NAMES), []);
      if (process.platform === 'win32') return;
      const file = path.join(dir, 'used-nonces.json');
      fs.writeFileSync(file, '{bad');
      fs.chmodSync(file, 0o000);
      try {
        let readable = true;
        try { fs.readFileSync(file); } catch (e) { readable = false; }
        if (readable) this.skip();
        assert.deepStrictEqual(heldNoCopy(dir, NAMES), []);
      } finally {
        fs.chmodSync(file, 0o600);
      }
    });
  });

  lockedDirs.hooks();
});

// writeAtomic once wrote the map with one fs.writeSync and
// never read its count; a short write (a full disk) left a truncated temp
// file, renamed over the good one. Each write is now continued until every
// byte is down, and one that makes no progress fails before the rename.
const shortDirs = require('../helpers/test-tmp').forFile(['ch-store-04-short-']);
describe('store 04: a write that stops short', function() {
  this.timeout(30000);
  const logger = require('../../lib/logger');
  const real = {writeSync: fs.writeSync, openSync: fs.openSync, closeSync: fs.closeSync, W: logger.W};
  let logged = [];
  const restore = () => { fs.writeSync = real.writeSync; fs.openSync = real.openSync; fs.closeSync = real.closeSync; };
  beforeEach(() => { logged = []; logger.W = (line) => { logged.push(String(line)); }; });
  afterEach(() => { restore(); logger.W = real.W; });
  // writes to this store's own temp file only (`<file>.tmp-<pid>`, while it
  // is open) go through `write`; every other write (the log, the lock file,
  // an fd number reused after the temp file closed) is left alone
  function stubTempWrites(file, write) {
    // (the temp file: <file>.tmp-<pid>-<instance>, the instance this copy of the module's own)
    const tempName = `${file}.tmp-${process.pid}-`;
    const temp = new Set();
    fs.openSync = function(p, ...rest) {
      const fd = real.openSync.call(fs, p, ...rest);
      if (String(p).startsWith(tempName)) temp.add(fd);
      return fd;
    };
    fs.closeSync = function(fd) {
      temp.delete(fd);
      return real.closeSync.call(fs, fd);
    };
    fs.writeSync = function(fd, ...rest) {
      return temp.has(fd) ? write(fd, ...rest) : real.writeSync.call(fs, fd, ...rest);
    };
  }

  it('a write that puts down only part of what it was given is continued: the file ends whole', () => {
    const file = path.join(shortDirs.mkdtemp('ch-store-04-short-'), 'm.json');
    const a = openJsonFile(file);
    try {
      a.set('k', 'x'.repeat(5000));
      // (each call writes half of what it is given, at least one byte)
      stubTempWrites(file, (fd, data, ...rest) => {
        if (typeof(data) === 'string') return real.writeSync.call(fs, fd, data.slice(0, Math.ceil(data.length / 2)));
        const off = rest[0] != null ? rest[0] : 0;
        const len = rest[1] != null ? rest[1] : data.length - off;
        return real.writeSync.call(fs, fd, data, off, Math.max(1, Math.ceil(len / 2)));
      });
      a.flush();
      restore();
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).k === 'x'.repeat(5000), 'the file holds the whole map');
      assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')), []);
    } finally {
      restore();
      a.close();
    }
  });

  it('a write that makes no progress fails before the rename: the file keeps what it held, no temp file is left, the failure is logged naming the file and never the map, and the change is written once a write can', () => {
    const file = path.join(shortDirs.mkdtemp('ch-store-04-short-'), 'm.json');
    const a = openJsonFile(file);
    try {
      a.set('a', 1);
      a.flush();
      a.set('b', 'held-value-b');
      stubTempWrites(file, () => 0);
      a.flush();
      restore();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {a: 1});
      assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp-')), []);
      const lines = logged.filter((l) => l.includes('not written'));
      assert.strictEqual(lines.length, 1, JSON.stringify(logged));
      assert.ok(lines[0].includes(`writing ${file}.tmp-${process.pid}-`) && / stopped after 0 of /.test(lines[0]), lines[0]);
      assert.ok(!lines[0].includes('held-value-b'), lines[0]);
      a.close();
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {a: 1, b: 'held-value-b'});
    } finally {
      restore();
      a.close();
    }
  });

  shortDirs.hooks();
});

// A release refused (Windows: another program, an antivirus or an indexer,
// has the lock file open without letting it be deleted) is retried; one
// still refused never leaves this process reading its own lock as held for
// the rest of its life. Another thread's lock in this process is live. A
// wait's deadline is kept by a monotonic clock, never moved by a step of the
// wall clock.
describe('store 04: the lock\'s release, its holder in this process, and its deadlines', function() {
  this.timeout(60000);
  const relTmp = require('../helpers/test-tmp').forFile(['ch-store04-rel-']);
  const unlink = fs.unlinkSync;
  // fs.unlinkSync of a store's .lock refused (EPERM, as Windows refuses it) while refuse() says so
  const refusing = {refuse: () => false, count: 0, refuseRead: () => false, code: 'EPERM'};
  const readFile = fs.readFileSync;
  before(() => require(MOD).forTests.refuseAsWindows(true));
  after(() => require(MOD).forTests.refuseAsWindows(false));
  beforeEach(() => {
    Object.assign(refusing, {refuse: () => false, count: 0, refuseRead: () => false, code: 'EPERM'});
    // (a read of a store's .lock refused as Windows refuses an open of a file another program holds)
    fs.readFileSync = function(target) {
      if (path.basename(String(target)) === '.lock' && refusing.refuseRead()) {
        refusing.count++;
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${target}'`), {code: 'EPERM', syscall: 'open'});
      }
      return readFile.apply(this, arguments);
    };
    fs.unlinkSync = (target) => {
      if (path.basename(String(target)) === '.lock' && refusing.refuse()) {
        refusing.count++;
        throw Object.assign(new Error(`${refusing.code}: refused, unlink '${target}'`), {code: refusing.code, syscall: 'unlink'});
      }
      return unlink(target);
    };
  });
  afterEach(() => { fs.unlinkSync = unlink; fs.readFileSync = readFile; require(MOD).forTests.stopReleases(); require(MOD).forTests.releaseTimes(null); require(MOD).forTests.clock(null); });
  // (attempts at a takeover counted, by its exclusive create, until stop())
  const countTakeovers = () => {
    const write = fs.writeFileSync;
    const c = {count: 0, stop: () => { fs.writeFileSync = write; }};
    fs.writeFileSync = function(target, data, opts) {
      if (path.basename(String(target)).startsWith('.lock.takeover.')) c.count++;
      return write.apply(this, arguments);
    };
    return c;
  };
  // (the event loop blocked for `ms`, as a synchronous stretch of the process blocks it)
  const blockFor = (ms) => { const t = Date.now() + ms; while (Date.now() < t) { /* blocked */ } };
  const gone = async (file, ms = 5000) => {
    const until = Date.now() + ms;
    while (fs.existsSync(file) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    return !fs.existsSync(file);
  };

  it('a release refused once is retried by a timer: the lock goes without another attempt', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let releases = 0;
    refusing.refuse = () => releases === 1 && refusing.count === 0;
    withStoreLock(dir, () => { releases++; });
    assert.strictEqual(refusing.count, 1, 'the release was not refused as set up');
    // (bounded on what is observable: the lock file gone)
    const until = Date.now() + 5000;
    while (fs.existsSync(path.join(dir, '.lock')) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(!fs.existsSync(path.join(dir, '.lock')), 'the refused release was never tried again');
  });

  it('a release refused once is tried again by this process\'s next attempt (a synchronous wait, while which no timer runs): it takes the lock at once', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let releases = 0;
    refusing.refuse = () => releases === 1 && refusing.count === 0;
    withStoreLock(dir, () => { releases++; });
    assert.strictEqual(refusing.count, 1, 'the release was not refused as set up');
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 200));
    assert.strictEqual(withStoreLock.waited, false, 'it waited for its own released lock');
  });

  it('a release refused to the end: never stale while it retries; then no longer held, its own lock is taken over', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    // (while its release still retries: busy, the lock not taken over)
    assert.throws(() => withStoreLock(dir, () => {}, 50), /was still refused/);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'its lock was taken over while its release still retried');
    assert.strictEqual(require(MOD).forTests.holds(dir), true, 'no longer held while its release still retries');
    // (its retries spent: no longer held, bounded on what is observable)
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    assert.ok(refusing.count > 2, `the release was not retried (${refusing.count})`);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the lock went though every removal was refused');
    refuse = false;
    // (its next wait: its own lock, no longer held, stale at once; never read as held for its life)
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
  });

  it('an update()\'s refused release never blocks the event loop', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const f = openJsonFile(path.join(dir, 'm.json'));
    let refuse = true;
    refusing.refuse = () => refuse;
    try {
      // (answered while its release still retries: it never waited for them)
      const heldAtAnswer = await new Promise((resolve, reject) => f.update('k', () => 1, (err) => (err ? reject(err) : resolve(require(MOD).forTests.holds(dir)))));
      assert.ok(refusing.count >= 1, 'the release was not refused as set up');
      assert.strictEqual(heldAtAnswer, true, 'the update answered only once its release\'s retries were over: it waited for them');
    } finally {
      refuse = false;
      f.close();
    }
  });

  it('a lock another copy of the store module in this process holds (another thread\'s) is live: never taken over as an earlier start\'s', () => {
    const {START_ID} = require(MOD).forTests;
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    // (as another thread's copy would write it: its own timeOrigin, this process's start, its own instance)
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: process.pid, startId: START_ID, instance: 'another', at: Date.now()}));
    assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid/);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'another copy\'s live lock was taken over');
  });

  it('a second copy of the store module loaded in this thread finds the first copy\'s held lock busy: never taken over', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    // (a copy loaded again, as clearing require's cache would load it: its own state; it opens no store,
    // and its own test switch is off)
    const key = require.resolve(MOD);
    const saved = require.cache[key];
    delete require.cache[key];
    let other;
    try { other = require(MOD); } finally { require.cache[key] = saved; }
    assert.notStrictEqual(other, require(MOD), 'not a second copy');
    let inside = null;
    withStoreLock(dir, () => {
      try { other.withStoreLock(dir, () => {}, 100); inside = 'taken'; } catch (e) { inside = e.message; }
    });
    assert.match(String(inside), /is held by pid/, `the second copy took the first copy's held lock (${inside})`);
  });

  (process.platform === 'linux' ? it : it.skip)('a lock this process\'s pid held at an earlier start, told exactly (Linux), is stale at once', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: process.pid, startId: 't1', instance: 'earlier', at: Date.now()}));
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 200));
  });

  it('no two of this copy\'s locks are the same content, whatever the clock (each acquisition counted)', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const now = Date.now;
    const frozen = now();
    const seen = [];
    Date.now = () => frozen;
    try {
      withStoreLock(dir, () => { seen.push(fs.readFileSync(path.join(dir, '.lock'), 'utf8')); });
      withStoreLock(dir, () => { seen.push(fs.readFileSync(path.join(dir, '.lock'), 'utf8')); });
    } finally {
      Date.now = now;
    }
    assert.notStrictEqual(seen[0], seen[1], 'two acquisitions in one millisecond wrote the same lock');
  });

  it('the store lock (no option) still takes a live holder\'s lock over once it is older than a live holder\'s may be', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const sleeper = await sleeperProcess();
    try {
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: sleeper.pid, startId: sleeper.startId, instance: 'aa', n: 1, at: Date.now() - 130000}));
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      sleeper.kill();
    }
  });

  it('a lock with this process\'s pid, another copy\'s, whose start is in ms (never trusted to tell an earlier process) is live', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: process.pid, startId: 'm1', instance: 'another', at: Date.now()}));
    assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid/);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'a live lock was taken over by its start in ms');
  });

  it('a release whose read of the lock is refused is retried as a refused removal is', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let releases = 0;
    refusing.refuseRead = () => releases === 1 && refusing.count === 0;
    withStoreLock(dir, () => { releases++; });
    assert.strictEqual(refusing.count, 1, 'the read was not refused as set up');
    assert.ok(await gone(path.join(dir, '.lock')), 'a release whose read was refused was never tried again');
  });

  it('a release refused past its retries: the file still goes once the other program lets go, with no attempt of this process\'s', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    // (its retries spent: no longer held)
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the lock went though every removal was refused');
    refuse = false;
    assert.ok(await gone(path.join(dir, '.lock')), 'the leftover lock stayed for other processes to wait out');
  });

  it('a sharing violation (EBUSY) held through the takeover of its own lock: busy, never thrown', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    refusing.code = 'EBUSY';
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    // (its own lock, no longer held: its takeover's removal refused too)
    assert.throws(() => withStoreLock(dir, () => {}, 100), /was still refused after 100 ms/);
    refuse = false;
  });

  it('the cleanup is armed when an attempt, not the timer, ends the retries: the file goes once the other program lets go', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    // (no timer runs: the retries' time passes, and an attempt ends them)
    blockFor(120);
    assert.throws(() => withStoreLock(dir, () => {}, 30), /was still refused/);
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    refuse = false;
    assert.ok(await gone(path.join(dir, '.lock')), 'the cleanup was never armed: the leftover lock stayed');
  });

  it('the cleanup never removes a lock that is not exactly this acquisition\'s', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    // (another holder's lock in its place)
    const theirs = JSON.stringify({pid: process.pid, startId: 'm1', instance: 'another', n: 1, at: Date.now()});
    fs.writeFileSync(path.join(dir, '.lock'), theirs);
    refuse = false;
    // (several of the cleanup's ticks, backing off to 1 s: 2.5 s)
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.strictEqual(fs.readFileSync(path.join(dir, '.lock'), 'utf8'), theirs, 'the cleanup removed a lock that was not its own');
  });

  it('an access denied creating the lock (EACCES) is thrown as it is, never taken for a busy lock', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const write = fs.writeFileSync;
    fs.writeFileSync = function(target, data, opts) {
      // (making the lock: its temporary file first, or the lock itself where no link is made)
      if (/^\.lock(\..*\.tmp)?$/.test(path.basename(String(target))) && opts != null && opts.flag === 'wx') throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), {code: 'EACCES', syscall: 'open'});
      return write.apply(this, arguments);
    };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 200), (e) => e.code === 'EACCES' && !/was still refused/.test(e.message));
    } finally {
      fs.writeFileSync = write;
    }
  });

  it('a cleanup whose takeover throws tries again at its next tick: the lock goes once it no longer throws', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    // (its takeover's create failing, not a refusal, for three ticks)
    const write = fs.writeFileSync;
    let thrown = 0;
    fs.writeFileSync = function(target, data, opts) {
      if (path.basename(String(target)).startsWith('.lock.takeover.') && thrown < 3) { thrown++; throw Object.assign(new Error(`EIO: i/o error, open '${target}'`), {code: 'EIO', syscall: 'open'}); }
      return write.apply(this, arguments);
    };
    refuse = false;
    try {
      assert.ok(await gone(path.join(dir, '.lock')), `the cleanup stopped at a thrown takeover (${thrown} thrown)`);
    } finally {
      fs.writeFileSync = write;
    }
    assert.strictEqual(thrown, 3, 'the takeover did not throw as set up');
  });

  it('creating the lock refused EPERM (a delete pending, or Windows\' access denied) is a refusal: the wait ends saying it was still refused', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const write = fs.writeFileSync;
    fs.writeFileSync = function(target, data, opts) {
      if (/^\.lock(\..*\.tmp)?$/.test(path.basename(String(target))) && opts != null && opts.flag === 'wx') throw Object.assign(new Error(`EPERM: operation not permitted, open '${target}'`), {code: 'EPERM', syscall: 'open'});
      return write.apply(this, arguments);
    };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), /EPERM: operation not permitted, open .* \(the store lock .* was still refused after 100 ms\)/);
    } finally {
      fs.writeFileSync = write;
    }
  });

  it('the cleanup removes only through the takeover\'s exclusion: another live taker\'s intent in place, it removes nothing', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const sleeper = await sleeperProcess();
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    // (another live taker's intent, in a takeover of its own)
    const takeover = path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${Date.now()}`);
    fs.writeFileSync(takeover, '424242');
    refuse = false;
    try {
      await new Promise((resolve) => setTimeout(resolve, 2500));
    } finally {
      sleeper.kill();
    }
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the cleanup removed the lock past another\'s takeover');
    assert.strictEqual(fs.readFileSync(takeover, 'utf8'), '424242', 'the cleanup touched another\'s takeover');
    // (the cleanup was ticking all along: the other taker gone, the lock goes)
    unlink(takeover);
    assert.ok(await gone(path.join(dir, '.lock')), 'the cleanup was not running');
  });

  it('the cleanup\'s time runs from the release: a lock held long (short of the point others may take it for stale) still gets its cleanup', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 1500});
    let refuse = false;
    refusing.refuse = () => refuse;
    // (held 1.7 s: longer than the cleanup's time, which leaves the cleanup ticks well inside it after the release)
    withStoreLock(dir, () => { refuse = true; blockFor(1700); });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    refuse = false;
    assert.ok(await gone(path.join(dir, '.lock'), 2000), 'no cleanup after a long hold: its time ran from the acquisition');
  });

  it('the cleanup never runs once other processes may take the lock for stale (by the monotonic clock): past that point it removes nothing', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000, staleCapMs: 5000});
    let refuse = false;
    refusing.refuse = () => refuse;
    // (released before the point, refused through its retries: its cleanup armed)
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held after its retries');
    // (the point then passes by the monotonic clock alone)
    require(MOD).forTests.clock({mono: 20000});
    refuse = false;
    const takeovers = countTakeovers();
    const ticked = require(MOD).forTests.ticks();
    try {
      // (bounded on what is observable: a tick of the cleanup's run)
      const until2 = Date.now() + 5000;
      while (require(MOD).forTests.ticks() === ticked && Date.now() < until2) await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      takeovers.stop();
    }
    assert.ok(require(MOD).forTests.ticks() > ticked, 'no tick of the cleanup ran');
    assert.strictEqual(takeovers.count, 0, `the cleanup attempted ${takeovers.count} takeover(s) past the point`);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the cleanup removed a lock other processes may already be taking over');
  });
  it('the point others may take the lock for stale is also told by the wall clock (it runs on through a suspend): past it, the cleanup removes nothing', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    // (the machine slept 200 s: the wall clock moved on, the monotonic one did not)
    require(MOD).forTests.clock({wall: 200000});
    refuse = false;
    const takeovers = countTakeovers();
    const ticked = require(MOD).forTests.ticks();
    try {
      // (bounded on what is observable: a tick of the cleanup's run)
      const until2 = Date.now() + 5000;
      while (require(MOD).forTests.ticks() === ticked && Date.now() < until2) await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      takeovers.stop();
    }
    assert.ok(require(MOD).forTests.ticks() > ticked, 'no tick of the cleanup ran');
    assert.strictEqual(takeovers.count, 0, `the cleanup attempted ${takeovers.count} takeover(s) past the point by the wall clock`);
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the cleanup removed a lock other processes may already be taking over');
  });

  it('this copy\'s own lock, not held, past the point others may take it for stale: judged as theirs, never taken over at once', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    require(MOD).forTests.stopReleases();
    refuse = false;
    // (115 s on: past the point, short of the 120 s every process takes a live holder's lock at)
    require(MOD).forTests.clock({wall: 115000});
    assert.throws(() => withStoreLock(dir, () => {}, 100), {message: `the store lock ${path.join(dir, '.lock')} is this process's own, left behind because it couldn't be removed (another program may have had it open); any process may take it over 120 s after it was taken: retry after that`});
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'its own lock was taken over past the point');
  });

  it('a release\'s retries past the point others may take the lock for stale remove nothing', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    // (the point shortened to 5 s after the acquisition; the retries' time 1 s)
    require(MOD).forTests.releaseTimes({retryMs: 1000, cleanupMs: 60000, staleCapMs: 5000});
    let refuse = false;
    refusing.refuse = () => refuse;
    // (released before the point, refused; the point then passes while it retries)
    withStoreLock(dir, () => { refuse = true; });
    require(MOD).forTests.clock({mono: 20000});
    refuse = false;
    // (bounded on what is observable: no longer held, its retries over)
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held');
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'a retry removed the lock past the point');
  });

  it('a release past the point others may take the lock for stale removes it under the takeover\'s exclusion (it is freed as soon as it can be)', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 500, cleanupMs: 60000, staleCapMs: 5000});
    const takeovers = countTakeovers();
    try {
      // (its release lands past the point, by the monotonic clock moved on inside the hold)
      withStoreLock(dir, () => { require(MOD).forTests.clock({mono: 20000}); });
    } finally {
      takeovers.stop();
    }
    assert.ok(takeovers.count >= 1, 'the release past the point was not done under the takeover\'s exclusion');
    assert.ok(!fs.existsSync(path.join(dir, '.lock')), 'the release past the point left the lock though it could be removed');
  });

  it('a release past the point, refused: the lock stays, and this copy says it is its own, left behind', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 500, cleanupMs: 60000, staleCapMs: 5000});
    refusing.refuse = () => true;
    try {
      withStoreLock(dir, () => { require(MOD).forTests.clock({mono: 20000}); });
      assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the lock went though its removal was refused');
      assert.strictEqual(require(MOD).forTests.holds(dir), false, 'still held');
      assert.throws(() => withStoreLock(dir, () => {}, 50), {message: `the store lock ${path.join(dir, '.lock')} is this process's own, left behind because it couldn't be removed (another program may have had it open); any process may take it over 120 s after it was taken: retry after that`});
    } finally {
      refusing.refuse = () => false;
    }
  });

  it('a lock this copy holds now is never said as left behind (an attempt nested in its hold)', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    let inner = null;
    withStoreLock(dir, () => {
      try { withStoreLock(dir, () => {}, 50); inner = 'taken'; } catch (e) { inner = e.message; }
    });
    assert.strictEqual(inner, `the store lock ${path.join(dir, '.lock')} is held by pid ${process.pid}`);
  });

  it('the point others may take the lock for stale is one test for this copy\'s release and for its own lock left behind (the monotonic clock past it, the wall clock not)', () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000, staleCapMs: 5000});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    refuse = false;
    // (the monotonic clock past the point, the wall clock stepped back 2 s: its age by the wall clock is under it)
    require(MOD).forTests.clock({mono: 20000, wall: -2000});
    assert.throws(() => withStoreLock(dir, () => {}, 50), {message: `the store lock ${path.join(dir, '.lock')} is this process's own, left behind because it couldn't be removed (another program may have had it open); any process may take it over 120 s after it was taken: retry after that`});
    assert.ok(fs.existsSync(path.join(dir, '.lock')), 'its own lock was taken over past the point by the monotonic clock');
  });

  it('the cleanup checks its time before it removes anything: with none left, it makes no attempt', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 0});
    let refuse = false;
    refusing.refuse = () => refuse;
    withStoreLock(dir, () => { refuse = true; });
    const until = Date.now() + 5000;
    while (require(MOD).forTests.holds(dir) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
    const after = refusing.count;
    // (its cleanup's ticks, had it any: past a second, backing off from where its retries left)
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.strictEqual(refusing.count, after, `the cleanup tried a removal past its time (${after} -> ${refusing.count})`);
    refuse = false;
  });
  // update()'s deadlines, busy and refused, under a wall clock stepped back 12 s
  const steppedBack12 = (fn) => {
    const now = Date.now;
    let calls = 0;
    Date.now = () => now() - (++calls > 1 ? 12000 : 0);
    return fn().finally(() => { Date.now = now; });
  };
  it('update() waiting for a busy lock ends at its deadline though the wall clock steps back meanwhile', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const sleeper = await sleeperProcess();
    const f = openJsonFile(path.join(dir, 'm.json'));
    try {
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: sleeper.pid, startId: 'm1', instance: 'x', n: 1, at: Date.now()}));
      const began = performance.now();
      const err = await steppedBack12(() => new Promise((resolve) => f.update('k', () => 1, resolve)));
      const took = performance.now() - began;
      assert.ok(err instanceof Error, 'it never failed');
      assert.ok(took > 8000 && took < 16000, `update()'s 10 s wait took ${Math.round(took)} ms: moved by the wall clock`);
    } finally {
      try { unlink(path.join(dir, '.lock')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      f.close();
      sleeper.kill();
    }
  });

  it('update() whose rename is refused ends at its deadline though the wall clock steps back meanwhile', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const file = path.join(dir, 'm.json');
    const f = openJsonFile(file);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to) === file) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'rename'});
      return rename(from, to);
    };
    try {
      const began = performance.now();
      const err = await steppedBack12(() => new Promise((resolve) => f.update('k', () => 1, resolve)));
      const took = performance.now() - began;
      assert.ok(err instanceof Error && err.code === 'EPERM', `it never failed with the refusal (${err})`);
      assert.ok(took > 8000 && took < 16000, `update()'s 10 s wait took ${Math.round(took)} ms: moved by the wall clock`);
    } finally {
      fs.renameSync = rename;
      f.close();
    }
  });

  // (the wall clock stepped back 3 s after the wait began; the wait still ends on time)
  const steppedBack = (fn) => {
    const now = Date.now;
    let calls = 0;
    Date.now = () => now() - (++calls > 1 ? 3000 : 0);
    try { return fn(); } finally { Date.now = now; }
  };
  it('a synchronous wait ends at its deadline though the wall clock steps back meanwhile', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const sleeper = await sleeperProcess();
    try {
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now()}));
      const began = performance.now();
      assert.throws(() => steppedBack(() => withStoreLock(dir, () => {}, 300)), /is held by pid/);
      const took = performance.now() - began;
      assert.ok(took < 2000, `the wait took ${Math.round(took)} ms for a 300 ms deadline: moved by the wall clock`);
    } finally {
      sleeper.kill();
    }
  });

  it('a flush ends its wait at its deadline though the wall clock steps back meanwhile', async () => {
    const dir = relTmp.mkdtemp('ch-store04-rel-');
    const sleeper = await sleeperProcess();
    const f = openJsonFile(path.join(dir, 'm.json'));
    try {
      f.set('k', 1);
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: sleeper.pid, startMs: 1, at: Date.now()}));
      const began = performance.now();
      steppedBack(() => f.flush());
      const took = performance.now() - began;
      assert.ok(took < 4000, `the flush waited ${Math.round(took)} ms for its 2000 ms: moved by the wall clock`);
    } finally {
      try { unlink(path.join(dir, '.lock')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      f.close();
      sleeper.kill();
    }
  });
  relTmp.hooks();
});

// The takeover's own exclusion (E): two processes must never both be in a
// takeover at once, so never both hold the lock. Before, a takeover file
// left behind was broken by its path (stat, then unlink), and a process
// stalled between those two calls could remove another's fresh one. Here
// the original interleaving, with unmodified store code in real processes:
// the only change is a stall (a pause between two consecutive filesystem
// calls of one process, as preemption or a GC pause makes) at each point,
// waited for only where the code reaches it.
describe('store 04: the takeover\'s exclusion', function() {
  this.timeout(60000);
  const exTmp = require('../helpers/test-tmp').forFile(['ch-store04-ex-']);
  const ROLE = `
    const fs = require('fs'); const path = require('path');
    const [MOD, DIR, ROLE] = process.argv.slice(1);
    const sig = (n) => path.join(DIR, 'sig.' + n);
    const sl = new Int32Array(new SharedArrayBuffer(4));
    const waitFor = (n, ms = 20000) => { const t = Date.now() + ms; while (!fs.existsSync(sig(n))) { if (Date.now() > t) throw new Error('timed out waiting for ' + n); Atomics.wait(sl, 0, 0, 2); } };
    const say = (n) => fs.writeFileSync(sig(n), String(process.pid));
    const realUnlink = fs.unlinkSync, realWrite = fs.writeFileSync, realRead = fs.readFileSync;
    let paused = false, inSection = false;
    const takeoverName = (t) => path.basename(String(t)).startsWith('.lock.takeover');
    if (ROLE === 'B') {
      // B: a stall between its judgement of a takeover file left behind and its removal of one
      fs.unlinkSync = function(t) { if (!paused && takeoverName(t)) { paused = true; say('B-paused'); waitFor('B-go'); } return realUnlink.apply(this, arguments); };
    } else {
      // A: a stall inside its takeover, after it has read the lock it found stale
      fs.writeFileSync = function(t, d, o) { const r = realWrite.apply(this, arguments); if (takeoverName(t) && o && o.flag === 'wx') inSection = true; return r; };
      fs.readFileSync = function(t) { const r = realRead.apply(this, arguments); if (inSection && !paused && path.basename(String(t)) === '.lock') { paused = true; say('A-paused'); waitFor('A-go'); } return r; };
    }
    const {withStoreLock} = require(MOD);
    const marker = path.join(DIR, 'holder.marker');
    let result = 'alone';
    withStoreLock(DIR, () => {
      try { realWrite(marker, String(process.pid), {flag: 'wx'}); } catch (e) { if (e.code === 'EEXIST') result = 'two holders'; else throw e; }
      say(ROLE + '-holding');
      if (ROLE === 'B') waitFor('B-release');
      if (result === 'alone') realUnlink(marker);
    }, 30000);
    say(ROLE + '-done');
    process.stdout.write(result);
  `;
  const sigOf = (dir, n) => path.join(dir, `sig.${n}`);
  const seen = (dir, ...names) => names.some((n) => fs.existsSync(sigOf(dir, n)));
  const until = async (dir, names, ms = 15000) => {
    const end = Date.now() + ms;
    while (!seen(dir, ...names) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
    return seen(dir, ...names);
  };

  it('a takeover left behind, two stalls at the points that broke it: never two holders', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout);
    // (a holder that died, and a takeover a taker left 20 s ago: it crashed, or its removal was refused)
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: dead, at: Date.now()}));
    fs.writeFileSync(path.join(dir, '.lock.takeover'), '1');
    const old = (Date.now() - 20000) / 1000;
    fs.utimesSync(path.join(dir, '.lock.takeover'), old, old);
    const kids = [];
    const run = (role) => {
      const k = spawn(process.execPath, ['-e', ROLE, MOD, dir, role], {stdio: ['ignore', 'pipe', 'pipe']});
      kids.push(k);
      let out = '', err = '';
      k.stdout.on('data', (c) => { out += c; });
      k.stderr.on('data', (c) => { err += c; });
      return new Promise((resolve) => k.on('close', (code) => resolve({role, code, out, err})));
    };
    const say = (n) => fs.writeFileSync(sigOf(dir, n), 'go');
    try {
      const b = run('B');
      await until(dir, ['B-paused', 'B-holding', 'B-done']);
      const a = run('A');
      await until(dir, ['A-paused', 'A-holding', 'A-done'], 5000);
      say('B-go');
      await until(dir, ['B-holding', 'B-done']);
      say('A-go');
      // (A holds now, or waits for B's hold)
      await until(dir, ['A-holding', 'A-done'], 2000);
      say('B-release');
      const results = await Promise.all([b, a]);
      for (const r of results) assert.strictEqual(r.code, 0, `${r.role} failed: ${r.err}`);
      assert.deepStrictEqual(results.map((r) => `${r.role}: ${r.out}`), ['B: alone', 'A: alone'], 'two processes held the store lock at once');
    } finally {
      for (const k of kids) if (k.exitCode == null && k.signalCode == null) k.kill();
    }
  });

  // Two takers, each stalled after making its intent and after listing:
  // whatever the order of their steps, at most one goes on into a takeover.
  const TAKER = `
    const fs = require('fs'); const path = require('path');
    const [MOD, DIR, ROLE] = process.argv.slice(1);
    const sig = (n) => path.join(DIR, 'sig.' + n);
    const sl = new Int32Array(new SharedArrayBuffer(4));
    const waitFor = (n, ms = 20000) => { const t = Date.now() + ms; while (!fs.existsSync(sig(n))) { if (Date.now() > t) throw new Error('timed out waiting for ' + n); Atomics.wait(sl, 0, 0, 2); } };
    const say = (n) => fs.writeFileSync(sig(n), String(process.pid));
    const realWrite = fs.writeFileSync, realReaddir = fs.readdirSync, realRead = fs.readFileSync, realUnlink = fs.unlinkSync;
    let made = false, listed = false, first = true, own = null;
    // (its own first intent withdrawn without going on -- never another's removed: what it did there is over)
    fs.unlinkSync = function(t) { if (first && own != null && path.basename(String(t)) === own) { first = false; say(ROLE + '-backed'); } return realUnlink.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { const r = realWrite.apply(this, arguments); if (first && own == null && path.basename(String(t)).startsWith('.lock.takeover.') && o && o.flag === 'wx') { own = path.basename(String(t)); made = true; say(ROLE + '-made'); waitFor(ROLE + '-list'); } return r; };
    fs.readdirSync = function(t) { const r = realReaddir.apply(this, arguments); if (first && made && !listed) { listed = true; say(ROLE + '-listed'); waitFor(ROLE + '-enter'); } return r; };
    // (in its takeover: held there until let go, so two entries can only be two inside at once)
    fs.readFileSync = function(t) { const r = realRead.apply(this, arguments); if (first && listed && path.basename(String(t)) === '.lock') { first = false; say(ROLE + '-entered'); try { waitFor(ROLE + '-leave', 5000); } catch (e) { /* let go by its bound */ } } return r; };
    const {withStoreLock} = require(MOD);
    try { withStoreLock(DIR, () => {}, 3000); } catch (e) { /* busy: what it did on its first intent is what counts */ }
    first = false;
    say(ROLE + '-done');
  `;
  const orders = {
    'X makes, Y makes, X lists, Y lists': ['X-make', 'Y-make', 'X-list', 'Y-list'],
    'X makes, X lists, Y makes, Y lists': ['X-make', 'X-list', 'Y-make', 'Y-list'],
    'X makes, Y makes, Y lists, X lists': ['X-make', 'Y-make', 'Y-list', 'X-list']
  };
  for (const [label, steps] of Object.entries(orders)) {
    it(`two takers (${label}): at most one goes on into a takeover`, async () => {
      const dir = exTmp.mkdtemp('ch-store04-ex-');
      const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout);
      fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: dead, at: Date.now()}));
      const kids = {};
      const done = [];
      const start = (role) => {
        const k = spawn(process.execPath, ['-e', TAKER, MOD, dir, role], {stdio: ['ignore', 'ignore', 'pipe']});
        let err = '';
        k.stderr.on('data', (c) => { err += c; });
        kids[role] = k;
        done.push(new Promise((resolve) => k.on('close', (code) => resolve({role, code, err}))));
      };
      const say = (n) => fs.writeFileSync(sigOf(dir, n), 'go');
      try {
        for (const step of steps) {
          const [role, what] = step.split('-');
          if (what === 'make') { start(role); assert.ok(await until(dir, [`${role}-made`]), `${role} never made its intent`); }
          else { say(`${role}-list`); assert.ok(await until(dir, [`${role}-listed`]), `${role} never listed`); }
        }
        say('X-enter');
        say('Y-enter');
        // (each, its first intent over: in its takeover, held there, or backed off -- a bounded wait on what each says)
        for (const r of ['X', 'Y']) assert.ok(await until(dir, [`${r}-entered`, `${r}-backed`], 10000), `${r} neither went on nor backed off`);
        const inside = ['X', 'Y'].filter((r) => fs.existsSync(sigOf(dir, `${r}-entered`)));
        say('X-leave');
        say('Y-leave');
        const results = await Promise.all(done);
        for (const r of results) assert.strictEqual(r.code, 0, `${r.role} failed: ${r.err}`);
        assert.ok(inside.length <= 1, `both were in a takeover at once: ${inside}`);
        if (label === 'X makes, X lists, Y makes, Y lists') assert.deepStrictEqual(inside, ['X'], 'the taker that listed first, alone, did not go on');
      } finally {
        for (const k of Object.values(kids)) if (k.exitCode == null && k.signalCode == null) k.kill();
      }
    });
  }

  const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout);
  const plantDeadLock = (dir) => fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({pid: deadPid(), at: Date.now()}));
  const intents = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.lock.takeover.'));

  it('a dead taker\'s intent is ignored, and removed', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    fs.writeFileSync(path.join(dir, `.lock.takeover.${deadPid()}-${process.platform === 'linux' ? 't1' : 'm1'}-aa-1-${Date.now()}`), '');
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    assert.deepStrictEqual(intents(dir), [], 'a dead taker\'s intent was left');
  });

  it('a live taker\'s intent is respected (busy) until it is older than a live holder\'s lock may be; then ignored', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      fs.writeFileSync(path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${Date.now()}`), '');
      assert.throws(() => withStoreLock(dir, () => {}, 200), /held by a process not yet readable|is held by pid|yielded/);
      assert.ok(fs.existsSync(path.join(dir, '.lock')), 'taken over past a live taker\'s intent');
      require(MOD).forTests.clock({wall: 121000});
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      require(MOD).forTests.clock(null);
      sleeper.kill();
    }
  });

  it('an intent dated further in the future than a live holder\'s time (a clock stepped back that far) does not count', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      // (made before the clock stepped back 200 s: its at and its mtime both that far ahead)
      const ahead = Date.now() + 200000;
      const file = path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${ahead}`);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, ahead / 1000, ahead / 1000);
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      sleeper.kill();
    }
  });

  it('a live taker\'s intent dated in the past still counts while its name says it is fresh (a date never stands for a withdrawal)', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      const file = path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${Date.now()}`);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, 0, 0);
      assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/);
      assert.ok(fs.existsSync(file), 'a live intent dated in the past was removed');
    } finally {
      sleeper.kill();
    }
  });
  // (a second copy of the module, its own instance: another taker in this process)
  const otherCopy = () => {
    const key = require.resolve(MOD);
    const saved = require.cache[key];
    delete require.cache[key];
    try { return require(MOD); } finally { require.cache[key] = saved; }
  };
  it('a withdrawal refused: the intent counts, and another taker waits (never two takers)', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function(t) { if (path.basename(String(t)).startsWith('.lock.takeover.')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {}, 500);
    } finally {
      fs.unlinkSync = unlink;
    }
    assert.strictEqual(intents(dir).length, 1, 'the refused withdrawal was not set up');
    // (another copy, another taker, on a stale lock again)
    try {
      plantDeadLock(dir);
      assert.throws(() => otherCopy().withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'another taker went on past a live intent');
    } finally {
      require(MOD).forTests.stopReleases();
    }
  });
  it('a withdrawal refused: this copy removes the intent at its next takeover', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    const unlink = fs.unlinkSync;
    fs.unlinkSync = function(t) { if (path.basename(String(t)).startsWith('.lock.takeover.')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {}, 500);
    } finally {
      fs.unlinkSync = unlink;
    }
    assert.strictEqual(intents(dir).length, 1, 'the refusal was not set up');
    try {
      plantDeadLock(dir);
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
      assert.deepStrictEqual(intents(dir), [], 'this copy\'s leftover intent stayed');
    } finally {
      require(MOD).forTests.stopReleases();
    }
  });
  it('making the intent refused (Windows) is a refusal: the wait ends saying it was still refused', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    require(MOD).forTests.refuseAsWindows(true);
    const write = fs.writeFileSync;
    fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)).startsWith('.lock.takeover.') && o && o.flag === 'wx') throw Object.assign(new Error(`EPERM: operation not permitted, open '${t}'`), {code: 'EPERM', syscall: 'open'}); return write.apply(this, arguments); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), /was still refused after 100 ms/);
    } finally {
      fs.writeFileSync = write;
      require(MOD).forTests.refuseAsWindows(false);
    }
  });

  it('another copy\'s intent in this process counts, whatever its start in ms (never read as an earlier process\'s)', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    fs.writeFileSync(path.join(dir, `.lock.takeover.${process.pid}-m1-bb-1-${Date.now()}`), '');
    assert.throws(() => withStoreLock(dir, () => {}, 200));
    assert.strictEqual(intents(dir).length, 1, 'another copy\'s live intent was removed');
  });

  it('an intent dated in the future (up to a live holder\'s time ahead) counts; one whose stat fails for any reason but its being gone counts', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      // (made before the clock stepped back 60 s: its at and its mtime both ahead)
      const ahead = Date.now() + 60000;
      const future = `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${ahead}`;
      fs.writeFileSync(path.join(dir, future), '');
      fs.utimesSync(path.join(dir, future), ahead / 1000, ahead / 1000);
      assert.throws(() => withStoreLock(dir, () => {}, 200), 'went on past an intent dated in the future');
      fs.unlinkSync(path.join(dir, future));
      const unsure = `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-2-${Date.now()}`;
      fs.writeFileSync(path.join(dir, unsure), '');
      const lstat = fs.lstatSync;
      fs.lstatSync = function(t) { if (path.basename(String(t)) === unsure) throw Object.assign(new Error('EPERM: operation not permitted, lstat'), {code: 'EPERM'}); return lstat.apply(this, arguments); };
      try {
        assert.throws(() => withStoreLock(dir, () => {}, 200), 'went on past an intent it could not stat');
      } finally {
        fs.lstatSync = lstat;
      }
    } finally {
      sleeper.kill();
    }
  });

  it('a withdrawal refused: a timer removes the intent once it can, with no takeover of this copy\'s', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    let refuse = true;
    const unlink2 = fs.unlinkSync;
    fs.unlinkSync = function(t) { if (refuse && path.basename(String(t)).startsWith('.lock.takeover.')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink2.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {}, 500);
      assert.strictEqual(intents(dir).length, 1, 'the refusal was not set up');
      refuse = false;
      const end = Date.now() + 5000;
      while (intents(dir).length > 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepStrictEqual(intents(dir), [], 'the intent left behind was never tried again');
    } finally {
      fs.unlinkSync = unlink2;
      require(MOD).forTests.stopReleases();
    }
  });
  it('a taker in its takeover past the point others may take its intent for gone removes nothing', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    const before = fs.readFileSync(path.join(dir, '.lock'), 'utf8');
    // (stalled in its takeover, after reading the lock again: the clock moves past the point)
    const read = fs.readFileSync;
    let inTakeover = false, stalled = false;
    const write = fs.writeFileSync;
    // (only the stalled taker's own takeover: none after it, so what it did is all that happened)
    fs.writeFileSync = function(t, d, o) {
      const intent = path.basename(String(t)).startsWith('.lock.takeover.') && o && o.flag === 'wx';
      if (intent && stalled) throw Object.assign(new Error('no takeover after the stalled one, in this case'), {code: 'ECASE'});
      const r = write.apply(this, arguments);
      if (intent) inTakeover = true;
      return r;
    };
    fs.readFileSync = function(t) { const r = read.apply(this, arguments); if (inTakeover && path.basename(String(t)) === '.lock') { inTakeover = false; stalled = true; require(MOD).forTests.clock({mono: 200000}); } return r; };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100));
    } finally {
      fs.readFileSync = read;
      fs.writeFileSync = write;
      require(MOD).forTests.clock(null);
    }
    assert.strictEqual(fs.readFileSync(path.join(dir, '.lock'), 'utf8'), before, 'a taker stalled past the point removed the lock');
  });

  // (stalled in its takeover after reading the lock again, while `move` moves a clock; no takeover after)
  const stalledTakeover = (dir, move) => {
    const read = fs.readFileSync, write = fs.writeFileSync;
    let inTakeover = false, stalled = false;
    fs.writeFileSync = function(t, d, o) {
      const intent = path.basename(String(t)).startsWith('.lock.takeover.') && o && o.flag === 'wx';
      if (intent && stalled) throw Object.assign(new Error('no takeover after the stalled one, in this case'), {code: 'ECASE'});
      const r = write.apply(this, arguments);
      if (intent) inTakeover = true;
      return r;
    };
    fs.readFileSync = function(t) { const r = read.apply(this, arguments); if (inTakeover && path.basename(String(t)) === '.lock') { inTakeover = false; stalled = true; move(); } return r; };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100));
    } finally {
      fs.readFileSync = read;
      fs.writeFileSync = write;
      require(MOD).forTests.clock(null);
    }
  };
  for (const [label, wall] of [['stepped back', -200000], ['stepped on', 200000]]) {
    it(`a taker in its takeover while the wall clock is ${label} past the point removes nothing`, () => {
      const dir = exTmp.mkdtemp('ch-store04-ex-');
      plantDeadLock(dir);
      const before = fs.readFileSync(path.join(dir, '.lock'), 'utf8');
      stalledTakeover(dir, () => require(MOD).forTests.clock({wall}));
      assert.strictEqual(fs.readFileSync(path.join(dir, '.lock'), 'utf8'), before, `a taker with the wall clock ${label} removed the lock`);
    });
  }

  (process.platform === 'linux' ? it : it.skip)('an intent with this process\'s pid and another start, told exactly (Linux), is an earlier process\'s: dead, ignored, removed', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    fs.writeFileSync(path.join(dir, `.lock.takeover.${process.pid}-t1-bb-1-${Date.now()}`), '');
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    assert.deepStrictEqual(intents(dir), [], 'an earlier process\'s intent was left');
  });

  it('a release past the point backs off behind another live taker\'s intent: the lock stays, removed by nothing of this copy\'s', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    require(MOD).forTests.releaseTimes({retryMs: 50, cleanupMs: 60000, staleCapMs: 5000});
    try {
      fs.writeFileSync(path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${Date.now()}`), '');
      // (its release lands past the point, by the monotonic clock moved on inside the hold)
      withStoreLock(dir, () => { require(MOD).forTests.clock({mono: 20000}); });
      assert.ok(fs.existsSync(path.join(dir, '.lock')), 'the release past the point removed the lock past another\'s live intent');
    } finally {
      require(MOD).forTests.clock(null);
      require(MOD).forTests.releaseTimes(null);
      require(MOD).forTests.stopReleases();
      sleeper.kill();
    }
  });

  it('an intent whose name this copy can\'t read counts while its file is a live holder\'s age, and not after', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    const odd = path.join(dir, '.lock.takeover.v2-another-format');
    fs.writeFileSync(odd, '');
    assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'went on past an intent it could not read');
    const hourAgo = (Date.now() - 3600 * 1000) / 1000;
    fs.utimesSync(odd, hourAgo, hourAgo);
    assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
  });

  it('an intent made on a machine whose clock reads before 2000 (no clock yet set) is never read as withdrawn', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    // (this machine's clock at 1985, the taker's too: its at and its mtime both then)
    const shift = Date.parse('1985-06-01T00:00:00Z') - Date.now();
    require(MOD).forTests.clock({wall: shift});
    try {
      plantDeadLock(dir);
      const at = Date.now() + shift;
      const file = path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${at}`);
      fs.writeFileSync(file, '');
      fs.utimesSync(file, at / 1000, at / 1000);
      assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'took a live intent made before 2000 for withdrawn');
      assert.ok(fs.existsSync(file) && fs.existsSync(path.join(dir, '.lock')), 'the live intent or the lock went');
      fs.unlinkSync(file);
    } finally {
      require(MOD).forTests.clock(null);
      require(MOD).forTests.stopReleases();
      sleeper.kill();
    }
  });

  it('on a clock before 1970 a stale lock is still taken over (the intent\'s time in its name as read, signed)', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    require(MOD).forTests.clock({wall: -Date.now() - 1000000});
    try {
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      require(MOD).forTests.clock(null);
    }
  });

  it('on a clock before 1970 another live taker\'s intent still keeps a taker out (its time, signed, judged as read)', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    const shift = -Date.now() - 1000000;
    require(MOD).forTests.clock({wall: shift});
    try {
      plantDeadLock(dir);
      const at = Math.round(Date.now() + shift);
      fs.writeFileSync(path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${at}`), '');
      assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'another taker\'s live intent was not counted on a clock before 1970');
      assert.strictEqual(intents(dir).length, 1, 'another taker\'s live intent was removed');
    } finally {
      require(MOD).forTests.clock(null);
      require(MOD).forTests.stopReleases();
      sleeper.kill();
    }
  });

  it('an intent whose taker\'s start is in ms before 1970 (its start negative) is still read: a live one counts', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      // (another process, its start in ms and negative, as off Linux on a clock before 1970: alive by its pid;
      // its file dated past a live holder's age, so only its name, read, can make it count)
      const file = path.join(dir, `.lock.takeover.${sleeper.pid}-m-5000-aa-1-${Date.now()}`);
      fs.writeFileSync(file, '');
      const old = (Date.now() - 3600 * 1000) / 1000;
      fs.utimesSync(file, old, old);
      assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'a live intent with a negative start was not counted');
    } finally {
      sleeper.kill();
    }
  });

  it('a listing that lacks the taker\'s own intent (a stale listing) is not trusted: no takeover on it', () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    plantDeadLock(dir);
    const before = fs.readFileSync(path.join(dir, '.lock'), 'utf8');
    const readdir = fs.readdirSync;
    // (the store's listings, every one, made without any takeover intent in them)
    fs.readdirSync = function(t) { const r = readdir.apply(this, arguments); return String(t) === dir ? r.filter((n) => !n.startsWith('.lock.takeover.')) : r; };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100));
    } finally {
      fs.readdirSync = readdir;
    }
    assert.strictEqual(fs.readFileSync(path.join(dir, '.lock'), 'utf8'), before, 'a takeover went on from a listing without its own intent');
  });

  it('a waiter\'s announcement made on a clock before 1970 (its since negative) is still read', async () => {
    const {readWaiters} = require(MOD).forTests;
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      fs.writeFileSync(path.join(dir, `.lock.waiting.${sleeper.pid}-${sleeper.startId}--5000`), '');
      assert.deepStrictEqual(readWaiters(dir).map((w) => [w.pid, w.since]), [[sleeper.pid, -5000]]);
    } finally {
      sleeper.kill();
    }
  });

  it('an intent stamped behind this process\'s clock (a network or shared mount) still counts', async () => {
    const dir = exTmp.mkdtemp('ch-store04-ex-');
    const sleeper = await sleeperProcess();
    try {
      plantDeadLock(dir);
      const file = path.join(dir, `.lock.takeover.${sleeper.pid}-${sleeper.startId}-aa-1-${Date.now()}`);
      fs.writeFileSync(file, '');
      const behind = (Date.now() - 30000) / 1000;
      fs.utimesSync(file, behind, behind);
      assert.throws(() => withStoreLock(dir, () => {}, 200), /is held by pid|not yet readable/, 'took a live intent stamped behind for withdrawn');
    } finally {
      sleeper.kill();
    }
  });
  exTmp.hooks();
});

// The lock's creation: a lock is never seen empty. Before, it was made by an
// exclusive open and then a write, and an empty lock older than STALE_MS is
// stale: a creator stalled between the two was taken over, then wrote its
// content into the file removed under it and went on holding. Here that
// interleaving, with real processes: the creator's create made of the same
// two system calls with a stall between them (its effect, the empty file's
// age, made at once), waited for only where the code reaches it.
describe('store 04: the lock\'s creation', function() {
  this.timeout(60000);
  const crTmp = require('../helpers/test-tmp').forFile(['ch-store04-cr-']);
  const CREATOR = `
    const fs = require('fs'); const path = require('path');
    const [MOD, DIR] = process.argv.slice(1);
    const sig = (n) => path.join(DIR, 'sig.' + n);
    const sl = new Int32Array(new SharedArrayBuffer(4));
    const waitFor = (n, ms = 20000) => { const t = Date.now() + ms; while (!fs.existsSync(sig(n))) { if (Date.now() > t) throw new Error('timed out waiting for ' + n); Atomics.wait(sl, 0, 0, 2); } };
    const say = (n) => fs.writeFileSync(sig(n), String(process.pid));
    const realWrite = fs.writeFileSync;
    let stalled = false;
    // (its exclusive create of the lock: the open, a stall, then the write)
    fs.writeFileSync = function(t, d, o) {
      if (!stalled && path.basename(String(t)) === '.lock' && o && o.flag === 'wx') {
        stalled = true;
        const fd = fs.openSync(t, 'wx', o.mode);
        say('C-opened'); waitFor('C-go');
        try { fs.writeSync(fd, d); } finally { fs.closeSync(fd); }
        return;
      }
      return realWrite.apply(this, arguments);
    };
    // (found the lock there, after its stall: says so, so the test needn't wait a fixed time)
    const realLstat = fs.lstatSync;
    fs.lstatSync = function(t) { const r = realLstat.apply(this, arguments); if (stalled && path.basename(String(t)) === '.lock') say('C-busy'); return r; };
    const {withStoreLock} = require(MOD);
    const marker = path.join(DIR, 'holder.marker');
    let result = 'alone';
    withStoreLock(DIR, () => {
      try { realWrite(marker, String(process.pid), {flag: 'wx'}); } catch (e) { if (e.code === 'EEXIST') result = 'two holders'; else throw e; }
      say('C-holding');
      waitFor('C-release');
      if (result === 'alone') fs.unlinkSync(marker);
    }, 30000);
    process.stdout.write(result);
  `;
  const TAKER = `
    const fs = require('fs'); const path = require('path');
    const [MOD, DIR] = process.argv.slice(1);
    const sig = (n) => path.join(DIR, 'sig.' + n);
    const sl = new Int32Array(new SharedArrayBuffer(4));
    const waitFor = (n, ms = 20000) => { const t = Date.now() + ms; while (!fs.existsSync(sig(n))) { if (Date.now() > t) throw new Error('timed out waiting for ' + n); Atomics.wait(sl, 0, 0, 2); } };
    const say = (n) => fs.writeFileSync(sig(n), String(process.pid));
    // (found the lock there: says so)
    const realLstat = fs.lstatSync;
    fs.lstatSync = function(t) { const r = realLstat.apply(this, arguments); if (path.basename(String(t)) === '.lock') say('T-busy'); return r; };
    const {withStoreLock} = require(MOD);
    const marker = path.join(DIR, 'holder.marker');
    let result = 'alone';
    withStoreLock(DIR, () => {
      try { fs.writeFileSync(marker, String(process.pid), {flag: 'wx'}); } catch (e) { if (e.code === 'EEXIST') result = 'two holders'; else throw e; }
      say('T-holding');
      waitFor('T-release');
      if (result === 'alone') fs.unlinkSync(marker);
    }, 30000);
    process.stdout.write(result);
  `;
  const sigOf = (dir, n) => path.join(dir, `sig.${n}`);
  const until = async (dir, names, ms = 15000) => {
    const end = Date.now() + ms;
    const seen = () => names.some((n) => fs.existsSync(sigOf(dir, n)));
    while (!seen() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
    return seen();
  };

  it('a creator stalled between making the lock and writing it: never two holders', async () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const kids = [];
    const run = (role, script) => {
      const k = spawn(process.execPath, ['-e', script, MOD, dir], {stdio: ['ignore', 'pipe', 'pipe']});
      kids.push(k);
      let out = '', err = '';
      k.stdout.on('data', (c) => { out += c; });
      k.stderr.on('data', (c) => { err += c; });
      return new Promise((resolve) => k.on('close', (code) => resolve({role, code, out, err})));
    };
    const say = (n) => fs.writeFileSync(sigOf(dir, n), 'go');
    try {
      const c = run('C', CREATOR);
      const opened = await until(dir, ['C-opened', 'C-holding']);
      assert.ok(opened, 'the creator never made the lock');
      // (its stall, 20 s, made at once: the empty lock as old as that stall would leave it)
      if (fs.existsSync(sigOf(dir, 'C-opened')) && !fs.existsSync(sigOf(dir, 'C-holding'))) {
        const old = (Date.now() - 20000) / 1000;
        fs.utimesSync(path.join(dir, '.lock'), old, old);
      }
      const t = run('T', TAKER);
      assert.ok(await until(dir, ['T-holding', 'T-busy']), 'the taker neither held nor found the lock held');
      // (the creator resumes while the taker holds: it holds too, or waits)
      say('C-go');
      assert.ok(await until(dir, ['C-holding', 'C-busy']), 'the creator neither held nor found the lock held');
      say('T-release');
      await until(dir, ['C-holding']);
      say('C-release');
      const results = await Promise.all([c, t]);
      for (const r of results) assert.strictEqual(r.code, 0, `${r.role} failed: ${r.err}`);
      assert.deepStrictEqual(results.map((r) => `${r.role}: ${r.out}`), ['C: alone', 'T: alone'], 'two processes held the store lock at once');
    } finally {
      for (const k of kids) if (k.exitCode == null && k.signalCode == null) k.kill();
    }
  });

  const crIntents = (dir, re) => fs.readdirSync(dir).filter((n) => re.test(n));
  const TMP = /^\.lock\..*\.tmp$/;

  it('the lock is made with its content whole: its temporary file goes, and nothing empty is ever the lock', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const seen = [];
    const link = fs.linkSync;
    fs.linkSync = function(from, to) { seen.push(fs.readFileSync(from, 'utf8')); return link.apply(this, arguments); };
    try {
      withStoreLock(dir, () => { assert.ok(JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid === process.pid, 'the lock is not this process\'s'); });
    } finally {
      fs.linkSync = link;
    }
    assert.strictEqual(seen.length, 1, 'the lock was not linked into place');
    assert.ok(seen[0].length > 0, 'an empty file was linked as the lock');
    assert.deepStrictEqual(crIntents(dir, TMP), [], 'its temporary file stayed');
  });

  it('where the filesystem makes no hard links (ENOTSUP), the lock is made as before', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('ENOTSUP: operation not supported on socket, link'), {code: 'ENOTSUP', syscall: 'link'}); };
    try {
      let held = null;
      withStoreLock(dir, () => { held = JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid; });
      assert.strictEqual(held, process.pid);
    } finally {
      fs.linkSync = link;
    }
    assert.deepStrictEqual(crIntents(dir, TMP), [], 'its temporary file stayed');
  });

  it('a temporary file whose removal was refused is removed at the next attempt', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const unlink = fs.unlinkSync;
    let refused = 0;
    fs.unlinkSync = function(t) { if (TMP.test(path.basename(String(t))) && refused === 0) { refused++; throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); } return unlink.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {});
      assert.strictEqual(refused, 1, 'the removal was not refused as set up');
      assert.strictEqual(crIntents(dir, TMP).length, 1, 'no temporary file was left');
      withStoreLock(dir, () => {});
      assert.deepStrictEqual(crIntents(dir, TMP), [], 'the left temporary file was never removed');
    } finally {
      fs.unlinkSync = unlink;
    }
  });

  it('a dead process\'s temporary lock file is removed by the next reader', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding: 'utf8'}).stdout);
    const name = `.lock.${dead}-${process.platform === 'linux' ? 't1' : 'm1'}-aa-1.tmp`;
    fs.writeFileSync(path.join(dir, name), '{}');
    withStoreLock(dir, () => {});
    assert.ok(!fs.existsSync(path.join(dir, name)), 'a dead process\'s temporary lock file stayed');
  });

  it('a link refused (Windows: a lock name still being deleted) is a refusal: the wait ends saying it was still refused, never the old create', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const link = fs.linkSync;
    let fellBack = false;
    const write = fs.writeFileSync;
    // (a link to the lock's name refused, as a name still being deleted; a link elsewhere, the probe's, made)
    fs.linkSync = function(from, to) { if (path.basename(String(to)) === '.lock') throw Object.assign(new Error(`EPERM: operation not permitted, link '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'link'}); return link.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)) === '.lock' && o && o.flag === 'wx') fellBack = true; return write.apply(this, arguments); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), /EPERM: operation not permitted, link .* \(the store lock .* was still refused after 100 ms\)/);
    } finally {
      fs.linkSync = link;
      fs.writeFileSync = write;
      store.refuseAsWindows(false);
    }
    assert.strictEqual(fellBack, false, 'a refused link fell back to the create that can leave an empty lock');
  });

  it('a link that fails for another reason is thrown, never the old create', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('EIO: i/o error, link'), {code: 'EIO', syscall: 'link'}); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), /EIO/);
    } finally {
      fs.linkSync = link;
    }
    assert.ok(!fs.existsSync(path.join(dir, '.lock')), 'the old create made the lock');
  });

  it('a temporary file gone before its link (another reader removed it) is made again once', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync;
    let gone = 0;
    let fellBack = false;
    const write = fs.writeFileSync;
    fs.linkSync = function(from, to) { if (gone === 0) { gone++; fs.unlinkSync(from); } return link.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)) === '.lock' && o && o.flag === 'wx') fellBack = true; return write.apply(this, arguments); };
    try {
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      fs.linkSync = link;
      fs.writeFileSync = write;
    }
    assert.strictEqual(gone, 1);
    assert.strictEqual(fellBack, false, 'a vanished temporary file fell back to the old create');
  });

  it('a creator stalled between writing its content and linking it into place: never two holders', async () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const STALLED = CREATOR.replace(`fs.writeFileSync = function(t, d, o) {`, `const realLink = fs.linkSync;
    fs.linkSync = function(from, to) { if (!stalled) { stalled = true; say('C-opened'); waitFor('C-go'); } return realLink.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) {`);
    assert.notStrictEqual(STALLED, CREATOR, 'the stall at the link was not set up');
    const kids = [];
    const run = (role, script) => {
      const k = spawn(process.execPath, ['-e', script, MOD, dir], {stdio: ['ignore', 'pipe', 'pipe']});
      kids.push(k);
      let out = '', err = '';
      k.stdout.on('data', (c) => { out += c; });
      k.stderr.on('data', (c) => { err += c; });
      return new Promise((resolve) => k.on('close', (code) => resolve({role, code, out, err})));
    };
    const say = (n) => fs.writeFileSync(sigOf(dir, n), 'go');
    try {
      const c = run('C', STALLED);
      assert.ok(await until(dir, ['C-opened']), 'the creator never reached its link');
      const t = run('T', TAKER);
      assert.ok(await until(dir, ['T-holding', 'T-busy']), 'the taker neither held nor found the lock held');
      say('C-go');
      assert.ok(await until(dir, ['C-holding', 'C-busy']), 'the creator neither held nor found the lock held');
      say('T-release');
      await until(dir, ['C-holding']);
      say('C-release');
      const results = await Promise.all([c, t]);
      for (const r of results) assert.strictEqual(r.code, 0, `${r.role} failed: ${r.err}`);
      assert.deepStrictEqual(results.map((r) => `${r.role}: ${r.out}`), ['C: alone', 'T: alone'], 'two processes held the store lock at once');
    } finally {
      for (const k of kids) if (k.exitCode == null && k.signalCode == null) k.kill();
    }
  });

  it('on a store made read-only, a temporary file never made is never tracked (no growing list to retry)', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const write = fs.writeFileSync, unlink = fs.unlinkSync;
    fs.writeFileSync = function(t, d, o) { if (TMP.test(path.basename(String(t)))) throw Object.assign(new Error(`EROFS: read-only file system, open '${t}'`), {code: 'EROFS', syscall: 'open'}); return write.apply(this, arguments); };
    fs.unlinkSync = function(t) { if (TMP.test(path.basename(String(t)))) throw Object.assign(new Error('EROFS: read-only file system, unlink'), {code: 'EROFS', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    try {
      for (let k = 0; k < 3; k++) assert.throws(() => withStoreLock(dir, () => {}, 50), /EROFS/);
    } finally {
      fs.writeFileSync = write;
      fs.unlinkSync = unlink;
    }
    assert.deepStrictEqual(require(MOD).forTests.leftTmps(), [], 'a temporary file never made was tracked');
  });

  it('a temporary file made and then not written is removed, nothing left', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const write = fs.writeFileSync;
    fs.writeFileSync = function(t, d, o) { if (TMP.test(path.basename(String(t)))) { write.call(this, t, '', o); throw Object.assign(new Error('ENOSPC: no space left on device, write'), {code: 'ENOSPC', syscall: 'write'}); } return write.apply(this, arguments); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 50), /ENOSPC/);
    } finally {
      fs.writeFileSync = write;
    }
    assert.deepStrictEqual(crIntents(dir, TMP), [], 'a temporary file stayed');
  });

  it('once a link has been made in a store, a link answered "unsupported" there is thrown, never the old create', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    withStoreLock(dir, () => {});
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('EOPNOTSUPP: operation not supported, link'), {code: 'EOPNOTSUPP', syscall: 'link'}); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 50), /EOPNOTSUPP/);
    } finally {
      fs.linkSync = link;
    }
  });

  for (const code of ['EPERM', 'EISDIR']) {
    it(`a filesystem that makes no hard links, answering ${code} (${code === 'EPERM' ? 'FAT, off Windows' : 'FAT, as Windows says it'}), gets the lock made as before`, () => {
      const dir = crTmp.mkdtemp('ch-store04-cr-');
      const link = fs.linkSync;
      fs.linkSync = () => { throw Object.assign(new Error(`${code}: link`), {code, syscall: 'link'}); };
      try {
        let held = null;
        withStoreLock(dir, () => { held = JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid; });
        assert.strictEqual(held, process.pid);
      } finally {
        fs.linkSync = link;
      }
    });
  }

  it('on Windows, a link refused EPERM where links can\'t be made at all (the probe refused too): the lock made as before', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const link = fs.linkSync;
    fs.linkSync = (from, to) => { throw Object.assign(new Error(`EPERM: operation not permitted, link '${from}' -> '${to}'`), {code: 'EPERM', syscall: 'link'}); };
    try {
      let held = null;
      withStoreLock(dir, () => { held = JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid; });
      assert.strictEqual(held, process.pid);
    } finally {
      fs.linkSync = link;
      store.refuseAsWindows(false);
    }
  });

  it('a link made but answered "exists" (a network filesystem\'s lost reply): taken back under the exclusion, never read as another\'s', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync;
    let lost = 0;
    fs.linkSync = function(from, to) { const r = link.apply(this, arguments); if (lost === 0 && path.basename(String(to)) === '.lock') { lost++; throw Object.assign(new Error('EEXIST: file already exists, link'), {code: 'EEXIST', syscall: 'link'}); } return r; };
    try {
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 500));
    } finally {
      fs.linkSync = link;
    }
    assert.strictEqual(lost, 1);
  });

  it('a busy lock costs one call: no temporary file is made while the lock is there', async () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const sleeper = await sleeperProcess();
    const write = fs.writeFileSync;
    let made = 0;
    fs.writeFileSync = function(t, d, o) { if (TMP.test(path.basename(String(t)))) made++; return write.apply(this, arguments); };
    try {
      write(path.join(dir, '.lock'), JSON.stringify({pid: sleeper.pid, startId: sleeper.startId, instance: 'aa', n: 1, at: Date.now()}));
      assert.throws(() => withStoreLock(dir, () => {}, 100), /is held by pid/);
    } finally {
      fs.writeFileSync = write;
      sleeper.kill();
    }
    assert.strictEqual(made, 0, `${made} temporary file(s) made while the lock was there`);
  });

  it('a lock already stale when it is linked (its maker stalled past the point) is removed under the takeover\'s exclusion, and a later attempt makes a fresh one', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync, write = fs.writeFileSync;
    let links = 0, takeovers = 0;
    // (its maker stalled past the point at its first link: the wall clock moved on 200 s there)
    fs.linkSync = function(from, to) { if (path.basename(String(to)) === '.lock' && ++links === 1) require(MOD).forTests.clock({wall: 200000}); return link.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)).startsWith('.lock.takeover.')) takeovers++; return write.apply(this, arguments); };
    try {
      assert.doesNotThrow(() => withStoreLock(dir, () => {}, 2000));
    } finally {
      fs.linkSync = link;
      fs.writeFileSync = write;
      require(MOD).forTests.clock(null);
    }
    assert.ok(links >= 2, 'a lock stale at its birth was kept');
    assert.ok(takeovers >= 1, 'the stale lock was removed outside the takeover\'s exclusion');
  });

  it('a live process\'s temporary lock file survives a reader', async () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const sleeper = await sleeperProcess();
    try {
      const name = `.lock.${sleeper.pid}-${sleeper.startId}-aa-1.tmp`;
      fs.writeFileSync(path.join(dir, name), '{}');
      withStoreLock(dir, () => {});
      assert.ok(fs.existsSync(path.join(dir, name)), 'a live process\'s temporary lock file was removed');
    } finally {
      sleeper.kill();
    }
  });

  it('a store found to make no links is tried again after a while: until then no temporary file is made; a link that works moves it back', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const link = fs.linkSync, write = fs.writeFileSync;
    let unsupported = true, made = 0, links = 0;
    fs.linkSync = function(from, to) { links++; if (unsupported) throw Object.assign(new Error('ENOTSUP: link'), {code: 'ENOTSUP', syscall: 'link'}); return link.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { if (TMP.test(path.basename(String(t)))) made++; return write.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {});
      const madeFirst = made;
      withStoreLock(dir, () => {});
      assert.strictEqual(made, madeFirst, 'a temporary file was made in a store found to make no links');
      unsupported = false;
      require(MOD).forTests.clock({mono: 61000});
      const linksBefore = links;
      withStoreLock(dir, () => {});
      assert.ok(links > linksBefore, 'no link was tried again after a while');
    } finally {
      fs.linkSync = link;
      fs.writeFileSync = write;
      require(MOD).forTests.clock(null);
    }
  });

  it('a temporary name found taken twice in a row fails saying so, word for word', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const write = fs.writeFileSync;
    let last = null;
    fs.writeFileSync = function(t, d, o) { if (TMP.test(path.basename(String(t))) && o && o.flag === 'wx') { last = String(t); throw Object.assign(new Error(`EEXIST: file already exists, open '${t}'`), {code: 'EEXIST', syscall: 'open'}); } return write.apply(this, arguments); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), (e) => e.code === 'ELOCKTMP' && e.message === `the store lock's temporary file ${last} was already there twice in a row; if no countinghouse process is running, remove it and try again`);
    } finally {
      fs.writeFileSync = write;
    }
  });

  it('the probe\'s file, its removal refused, is tracked and removed later', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const link = fs.linkSync, unlink = fs.unlinkSync;
    let refuseProbe = true;
    fs.linkSync = function(from, to) { if (path.basename(String(to)) === '.lock') throw Object.assign(new Error('EPERM: operation not permitted, link'), {code: 'EPERM', syscall: 'link'}); return link.apply(this, arguments); };
    fs.unlinkSync = function(t) { if (refuseProbe && String(t).endsWith('.probe')) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 50), /was still refused/);
      assert.ok(store.leftTmps().some((f) => f.endsWith('.probe')), 'the probe\'s file was not tracked');
      refuseProbe = false;
      fs.linkSync = link;
      withStoreLock(dir, () => {});
      assert.ok(!store.leftTmps().some((f) => f.endsWith('.probe')) && !fs.readdirSync(dir).some((n) => n.endsWith('.probe')), 'the probe\'s file stayed');
    } finally {
      fs.linkSync = link;
      fs.unlinkSync = unlink;
      store.refuseAsWindows(false);
      store.stopReleases();
    }
  });

  it('a link refused as a sharing violation (EBUSY: a scanner has the temporary file open) is a refusal: busy, tried again', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('EBUSY: resource busy or locked, link'), {code: 'EBUSY', syscall: 'link'}); };
    try {
      assert.throws(() => withStoreLock(dir, () => {}, 100), /EBUSY: resource busy or locked, link \(the store lock .* was still refused after 100 ms\)/);
    } finally {
      fs.linkSync = link;
      store.refuseAsWindows(false);
    }
  });

  it('a store found to make no links is said once, word for word, and not again when its link is tried again', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const logger = require(path.join(ROOT, 'lib', 'logger'));
    const realW = logger.W;
    const logged = [];
    logger.W = (line) => { logged.push(String(line)); };
    const link = fs.linkSync;
    fs.linkSync = () => { throw Object.assign(new Error('ENOTSUP: link'), {code: 'ENOTSUP', syscall: 'link'}); };
    try {
      withStoreLock(dir, () => {});
      withStoreLock(dir, () => {});
      require(MOD).forTests.clock({mono: 61000});
      withStoreLock(dir, () => {});
    } finally {
      fs.linkSync = link;
      logger.W = realW;
      require(MOD).forTests.clock(null);
    }
    const said = logged.filter((l) => l.includes('hard links'));
    assert.deepStrictEqual(said, [`local store: ${dir} is on a filesystem that can't make hard links, so its lock is taken the old way there: if a process stalls for more than 10 s while taking it, another process can take the lock while it is still held, and a stored tool result written then can be lost; move the store to a filesystem that supports hard links (NTFS, ext4, APFS)`]);
  });

  it('a store that links at the minute\'s retry and then says "unsupported" again: thrown, never the old create, no lock left; said once', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const logger = require(path.join(ROOT, 'lib', 'logger'));
    const realW = logger.W; const logged = [];
    logger.W = (line) => { logged.push(String(line)); };
    const link = fs.linkSync, write = fs.writeFileSync;
    let unsupported = true; let fellBack = 0;
    fs.linkSync = function(a, b) { if (unsupported) throw Object.assign(new Error('ENOTSUP: link'), {code: 'ENOTSUP', syscall: 'link'}); return link.apply(this, arguments); };
    fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)) === '.lock' && o && o.flag === 'wx') fellBack++; return write.apply(this, arguments); };
    try {
      withStoreLock(dir, () => {});                       // (no links: the old create, said)
      assert.strictEqual(fellBack, 1);
      require(MOD).forTests.clock({mono: 61000});
      unsupported = false;
      withStoreLock(dir, () => {});                       // (the minute's retry: a link made)
      assert.strictEqual(fellBack, 1, 'taken by its link');
      unsupported = true;
      assert.throws(() => withStoreLock(dir, () => {}, 100), (e) => e.code === 'ENOTSUP');
      assert.strictEqual(fellBack, 1, 'never the old create once a link was made');
      assert.ok(!fs.existsSync(path.join(dir, '.lock')), 'no lock left');
    } finally {
      fs.linkSync = link; fs.writeFileSync = write; logger.W = realW;
      require(MOD).forTests.clock(null);
    }
    assert.strictEqual(logged.filter((l) => l.includes('hard links')).length, 1);
  });

  it('this copy\'s temporary files past the cap of 64 whose removal was refused are removed at a later take', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const unlink = fs.unlinkSync;
    let refuse = true;
    fs.unlinkSync = function(t) { if (refuse && TMP.test(path.basename(String(t)))) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    const mine = () => fs.readdirSync(dir).filter((n) => TMP.test(n));
    try {
      for (let i = 0; i < 70; i++) withStoreLock(dir, () => {});
      assert.strictEqual(store.leftTmps().length, 64, 'tracked to the cap');
      assert.strictEqual(mine().length, 70, 'every one still there');
      refuse = false;
      withStoreLock(dir, () => {});
      assert.deepStrictEqual(mine(), [], 'the ones past the cap removed too');
      assert.deepStrictEqual(store.leftTmps(), []);
    } finally {
      fs.unlinkSync = unlink;
      store.refuseAsWindows(false);
      store.stopReleases();
    }
  });

  it('the sweep past the cap: another folder\'s take sweeps it, another spelling of it is the same folder, and another copy\'s temporary file is left', () => {
    const dir = crTmp.mkdtemp('ch-store04-cr-');
    const other = crTmp.mkdtemp('ch-store04-cr-');
    const store = require(MOD).forTests;
    store.refuseAsWindows(true);
    const unlink = fs.unlinkSync;
    let refuse = true;
    fs.unlinkSync = function(t) { if (refuse && TMP.test(path.basename(String(t)))) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), {code: 'EPERM', syscall: 'unlink'}); return unlink.apply(this, arguments); };
    // (another copy's: the same pid and start, another instance -- never this copy's to remove)
    const theirs = `.lock.${process.pid}-${store.START_ID}-${'e'.repeat(16)}-1.tmp`;
    const mine = () => fs.readdirSync(dir).filter((n) => TMP.test(n) && n !== theirs);
    try {
      // (taken by another spelling of the folder: its own path with a "." after it)
      for (let i = 0; i < 70; i++) withStoreLock(path.join(dir, '.') + path.sep, () => {});
      fs.writeFileSync(path.join(dir, theirs), '');
      assert.strictEqual(mine().length, 70);
      refuse = false;
      withStoreLock(other, () => {});
      assert.deepStrictEqual(mine().filter((n) => !store.leftTmps().some((f) => path.basename(f) === n)), [], 'the ones past the cap swept, from another folder\'s take');
      assert.ok(fs.existsSync(path.join(dir, theirs)), 'another copy\'s temporary file left');
    } finally {
      fs.unlinkSync = unlink;
      store.refuseAsWindows(false);
      store.stopReleases();
    }
  });

  for (const code of ['EXDEV', 'EACCES']) {
    it(`a link refused ${code} (${code === 'EXDEV' ? 'some union filesystems' : 'a security profile'}) fails with that error: never the old create, no lock left`, () => {
      const dir = crTmp.mkdtemp('ch-store04-cr-');
      const link = fs.linkSync, write = fs.writeFileSync;
      let fellBack = false;
      fs.linkSync = () => { throw Object.assign(new Error(`${code}: link`), {code, syscall: 'link'}); };
      fs.writeFileSync = function(t, d, o) { if (path.basename(String(t)) === '.lock' && o && o.flag === 'wx') fellBack = true; return write.apply(this, arguments); };
      try {
        assert.throws(() => withStoreLock(dir, () => {}, 100), (e) => e.code === code);
      } finally {
        fs.linkSync = link;
        fs.writeFileSync = write;
      }
      assert.strictEqual(fellBack, false, `a link refused ${code} fell back to the old create`);
      assert.ok(!fs.existsSync(path.join(dir, '.lock')), 'a lock was left');
    });
  }
  crTmp.hooks();
});
