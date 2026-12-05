'use strict';
// The roots' locks, one set for every file broker in the process (each lives
// on the main thread: lib/fs-broker/index.js createForWorker). A broker
// checks a path, then acts on it by its name; its own lock kept the module
// from changing a link in between, but two brokers over the same folder --
// two workers of one module, or two modules declaring it -- could: one
// changed a link the other had just checked through, and the other's rename
// or removal landed in a read-only folder declared inside, or moved a
// folder the namespace pins.
//
// So each broker registers the roots it can write (its /data and /tmp, and
// each folder declared rw), each by its real path and the path as given,
// and every operation holds, from its check through its act, the lock of
// each registered root that overlaps any of its own, read-only ones too --
// the same, inside it, or holding it, by either spelling: alone for one
// that changes a name, where the key overlaps a root its broker can write;
// shared otherwise. Two brokers where a root one can write overlaps any root
// of the other's therefore always hold that root's lock in common, and the
// writer's changes there exclude every other's operation; a broker that only
// reads the folder never holds its lock alone, so two such never wait for
// each other. Taken in one order,
// the keys sorted, all before the operation runs and none while it does
// (an operation calls another's run directly, never handle), so no two wait
// on each other.
//
// Each lock records the last change made under it (gen: as each operation
// that held it alone ends, the next value of one count for the whole set,
// so a key dropped and registered again never repeats a value a broker
// saw): a broker whose roots' values moved since it last looked drops the
// real paths it cached, and so does one that lost a key (its last other
// broker closed, perhaps after a change), so none outlives another
// broker's change.
//
// Spellings are compared folded (upper case, NFD, and on Windows its own
// rule) on every platform: folding more than a volume does only makes more
// roots overlap, so more operations wait, never fewer.
const {RwLock} = require('./rwlock');

// A path's real path, placed: a folder not there (yet) by the real path of
// its nearest folder that is, and the names below it, so a folder declared
// before it is made, through a link, takes the lock of the folder it will be
// made in. Each folder resolved as the namespace's roots are: by the real
// path the relaunching parent handed over under --hardened
// (lib/hardened-realpaths.js), else natively; one that can't be resolved
// at all is taken as given, resolved.
function placedReal(p) {
  const path = require('path');
  const known = require('../hardened-realpaths');
  let at = path.resolve(p);
  const below = [];
  for (;;) {
    try {
      return path.join(known.realpathSync(at), ...below);
    } catch (e) { /* not there, or not to be looked at: the folder above */ }
    const up = path.dirname(at);
    if (up === at) return path.resolve(p);
    below.unshift(path.basename(at));
    at = up;
  }
}

function folder(platform) {
  const win32 = platform === 'win32';
  const sep = win32 ? '\\' : '/';
  const winKey = win32 ? require('./denied').hostRules({platform}).key : null;
  const fold = (p) => (win32 ? winKey(p) : p).normalize('NFD').toUpperCase();
  const under = (s, r) => s === r || s.startsWith(r.endsWith(sep) ? r : r + sep);
  return {fold, overlap: (a, b) => under(a, b) || under(b, a)};
}

class RootLocks {
  constructor(platform = process.platform) {
    this.paths = folder(platform);
    // key (a root's folded real path) -> {lock, gen, users, spellings}
    this.entries = new Map();
    // one more at each registration and each drop: a broker's set of keys
    // is worked out again when it moved
    this.version = 0;
    // the changes made under any key, counted (each entry's gen is a value
    // of it)
    this.clock = 0;
  }

  // A broker's writable roots, [{real, host, placed}]: registered until it closes
  // (the function returned). Its key for each is the folded real path.
  register(roots) {
    const keys = [];
    for (const r of roots) {
      const spellings = [r.real, r.host, r.placed].filter((p) => typeof(p) === 'string' && p !== '').map(this.paths.fold);
      if (spellings.length === 0) continue;
      const key = spellings[0];
      let e = this.entries.get(key);
      if (e == null) { e = {lock: new RwLock(), gen: 0, users: 0, spellings: []}; this.entries.set(key, e); }
      for (const s of spellings) if (!e.spellings.includes(s)) e.spellings.push(s);
      e.users++;
      keys.push(key);
    }
    this.version++;
    let dropped = false;
    return () => {
      if (dropped) return;
      dropped = true;
      for (const key of keys) {
        const e = this.entries.get(key);
        if (e == null) continue;
        e.users--;
        this.dropIdle(key, e);
      }
      this.version++;
    };
  }

  // The keys that overlap any of these paths (each folded here), sorted:
  // the order every holder takes them in
  keysOver(paths) {
    const mine = paths.filter((p) => typeof(p) === 'string' && p !== '').map(this.paths.fold);
    const keys = [];
    for (const [key, e] of this.entries) {
      if (e.spellings.some((s) => mine.some((m) => this.paths.overlap(s, m)))) keys.push(key);
    }
    return keys.sort();
  }

  // Each key's lock, in order, alone for a key in alone (a Set, or null:
  // none), shared otherwise (a key dropped meanwhile -- its last broker
  // closed -- is passed: no broker under it is left to change anything);
  // the entries taken, for release
  async acquire(keys, alone) {
    const held = [];
    for (const key of keys) {
      const e = this.entries.get(key);
      if (e == null) continue;
      const exclusive = alone != null && alone.has(key);
      // (held while waiting: not dropped under its waiter)
      e.users++;
      await e.lock.acquire(exclusive);
      held.push([key, e, exclusive]);
    }
    return held;
  }

  release(held) {
    for (let i = held.length - 1; i >= 0; i--) {
      const [key, e, exclusive] = held[i];
      if (exclusive) e.gen = ++this.clock;
      e.lock.release(exclusive);
      e.users--;
      this.dropIdle(key, e);
    }
  }

  // Whether any held entry's count moved since seen (key -> gen) last
  // recorded it; seen is brought up to date
  changed(held, seen) {
    let moved = false;
    for (const [key, e] of held) {
      if (seen.get(key) !== e.gen) moved = true;
      seen.set(key, e.gen);
    }
    return moved;
  }

  dropIdle(key, e) {
    if (e.users === 0 && this.entries.get(key) === e) this.entries.delete(key);
  }

  // How many lock requests wait now, across every root (a test sees a
  // broker's operation wait for another's)
  waiting() {
    let n = 0;
    for (const e of this.entries.values()) n += e.lock.queue.length;
    return n;
  }

  // The registered keys at or under a folder (a test sees closed brokers
  // leave none)
  keysUnder(dir) {
    const d = this.paths.fold(dir);
    return Array.from(this.entries.keys()).filter((k) => this.paths.overlap(k, d) && k.length >= d.length);
  }
}

module.exports = {RootLocks, placedReal};
