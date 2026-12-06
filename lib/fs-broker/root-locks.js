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
// So each broker registers its declared folders, and every operation holds,
// from its check through its act, the lock of each registered folder it can
// write that overlaps any of its broker's own -- the same, inside it, or
// holding it, by either spelling: alone for one that changes a name, where
// the key overlaps a folder its broker can write; shared otherwise. Two
// brokers where a folder one can write overlaps any folder of the other's
// therefore always hold that folder's lock in common, and the writer's
// changes there exclude every other's operation; a broker that only reads
// the folder never holds its lock alone, so two such never wait for each
// other. Taken in one order, the keys sorted, all before the operation runs
// and none while it does (an operation calls another's run directly, never
// handle), so no two wait on each other.
//
// A worker's /data and /tmp are never keys: no other worker can write
// there, as a folder declared inside --moduleDataPath or around it is
// refused (lib/fs-broker/namespace.js, protected paths), and a worker's
// folders are its own (lib/module-data.js; a session's under its module's).
// Nor is a key held while only one registered broker overlaps it (live:
// two or more): a call over it counts itself on the key, without waiting
// (its own broker's lock keeps it from racing itself). So a module whose
// folders no other worker shares waits for no other broker's calls. A
// broker that closes stays registered until the last of its holds is let go
// (ended): a call of its that is still running -- stuck in the host, say --
// keeps every other broker over its folders waiting, a new worker of its own
// module included, until it returns. When a registration makes a key live,
// an operation over it first waits until the calls counted there have ended
// (drained), then takes its lock: a spawn registers before its walk, so no
// call can count itself on a key once the walk waits for it.
//
// A wait can be given up (the operation's signal aborted): it leaves the
// queue and holds nothing; the caller is told what it did not get (cut).
//
// Each lock records the last change made under it (gen: as each operation
// that held it alone ends, the next value of one count for the whole set,
// so a key dropped and registered again never repeats a value a broker
// saw; a key starts at one too): a broker whose roots' values moved since
// it last looked drops the real paths it cached, and so does one that lost
// a key (its last other broker closed, perhaps after a change), so none
// outlives another broker's change.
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
    // key (a writable root's folded real path) -> {lock, gen, users,
    // spellings, loose (calls counted while not live), drainers (waits for
    // them to end), liveAt/live (whether live, as of a version)}
    this.entries = new Map();
    // the registrations, each {spellings, ended}: every root of one broker
    // (ended: closed, with holds still running), or of one spawn's walk
    this.regs = new Set();
    // one more at each registration and each drop: a broker's set of keys
    // is worked out again when it moved
    this.version = 0;
    // the changes made under any key, counted (each entry's gen is a value
    // of it)
    this.clock = 0;
    // (who waits for the next request left waiting: queued())
    this.queueWatchers = [];
  }

  // A broker's declared roots, [{real, host, placed, writable}]: registered
  // until it closes (the function returned; its ended() marks a broker
  // closed whose holds still run, so registered until they are let go).
  // Each writable one is a key, by its folded real path; every one counts
  // towards a key it overlaps being live.
  register(roots) {
    const keys = [];
    const reg = {spellings: [], ended: false};
    for (const r of roots) {
      const spellings = [r.real, r.host, r.placed].filter((p) => typeof(p) === 'string' && p !== '').map(this.paths.fold);
      if (spellings.length === 0) continue;
      for (const s of spellings) if (!reg.spellings.includes(s)) reg.spellings.push(s);
      if (r.writable !== true) continue;
      const key = spellings[0];
      let e = this.entries.get(key);
      if (e == null) {
        e = {lock: new RwLock(() => this.noteQueued()), gen: ++this.clock, users: 0, spellings: [], loose: 0, drainers: [], liveAt: -1, live: false};
        this.entries.set(key, e);
      }
      for (const s of spellings) if (!e.spellings.includes(s)) e.spellings.push(s);
      e.users++;
      keys.push(key);
    }
    this.regs.add(reg);
    this.version++;
    let dropped = false;
    const drop = () => {
      if (dropped) return;
      dropped = true;
      this.regs.delete(reg);
      for (const key of keys) {
        const e = this.entries.get(key);
        if (e == null) continue;
        e.users--;
        this.dropIdle(key, e);
      }
      this.version++;
    };
    drop.ended = () => { reg.ended = true; };
    return drop;
  }

  // Whether a broker that closed, with a hold of its still running, is
  // registered over a key (the walk's log says so)
  endedOver(key) {
    for (const reg of this.regs) {
      if (reg.ended && reg.spellings.some((s) => this.paths.overlap(s, key))) return true;
    }
    return false;
  }

  // Whether two or more registrations overlap the key
  isLive(e) {
    if (e.liveAt === this.version) return e.live;
    let n = 0;
    for (const reg of this.regs) {
      if (reg.spellings.some((s) => e.spellings.some((k) => this.paths.overlap(s, k)))) n++;
      if (n >= 2) break;
    }
    e.live = n >= 2;
    e.liveAt = this.version;
    return e.live;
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

  // Each key, in order: counted on, while it isn't live; once live, after
  // the calls counted there have ended, its lock -- alone for a key in alone
  // (a Set, or null: none), shared otherwise. A key dropped meanwhile (its
  // last broker closed) is passed: no broker under it is left to change
  // anything. The entries taken, for release. When signal (an AbortSignal,
  // or none) aborts during a wait, that key is passed, and each key after it
  // is taken only if it needs no wait (counted on, or its lock free now):
  // the entries taken, marked cut (cutAt: the first key passed). Any other
  // failure lets go of what was taken and throws.
  async acquire(keys, alone, signal) {
    const held = [];
    held.cut = false;
    for (const key of keys) {
      const e = this.entries.get(key);
      if (e == null) continue;
      const exclusive = alone != null && alone.has(key);
      // (held while waiting: not dropped under its waiter)
      e.users++;
      if (!this.isLive(e)) {
        e.loose++;
        held.push([key, e, exclusive, true]);
        continue;
      }
      try {
        while (e.loose > 0 && this.isLive(e)) await this.drained(e, signal);
        await e.lock.acquire(exclusive, signal);
      } catch (err) {
        e.users--;
        this.dropIdle(key, e);
        if (err == null || err.code !== 'ECANCELED') {
          this.release(held, false);
          throw err;
        }
        if (!held.cut) held.cutAt = key;
        held.cut = true;
        continue;
      }
      held.push([key, e, exclusive, false]);
    }
    return held;
  }

  // -> Promise, resolved when the calls counted on e have ended; rejected
  // ECANCELED when signal aborts first
  drained(e, signal) {
    return new Promise((resolve, reject) => {
      if (signal != null && signal.aborted) return reject(cancelledWait());
      const d = {resolve, signal: signal || null, onAbort: null};
      if (d.signal != null) {
        d.onAbort = () => {
          const i = e.drainers.indexOf(d);
          if (i < 0) return;
          e.drainers.splice(i, 1);
          reject(cancelledWait());
        };
        d.signal.addEventListener('abort', d.onAbort, {once: true});
      }
      e.drainers.push(d);
      this.noteQueued();
    });
  }

  // What acquire took, let go. ran: false when the act it was held for
  // never ran (a wait cut, keys taken again, a broker closed meanwhile): its
  // keys' change counts stay as they were, so no other broker drops its
  // caches for it
  release(held, ran) {
    for (let i = held.length - 1; i >= 0; i--) {
      const [key, e, exclusive, loose] = held[i];
      if (exclusive && ran !== false) e.gen = ++this.clock;
      if (loose) {
        e.loose--;
        if (e.loose === 0) {
          for (const d of e.drainers.splice(0)) {
            if (d.onAbort != null) d.signal.removeEventListener('abort', d.onAbort);
            d.resolve();
          }
        }
      } else {
        e.lock.release(exclusive);
      }
      e.users--;
      this.dropIdle(key, e);
    }
  }

  // Whether a hold taken over keys (as keysOver gave them, at a version
  // since passed) still covers what those paths need now: the same keys,
  // each of them held -- a key passed because it had no entry, and
  // registered again since, isn't -- and none it took counted on has since
  // become live. Registrations elsewhere -- any other worker's start or end
  // -- change neither.
  stillHolds(held, keys, paths) {
    const now = this.keysOver(paths);
    if (now.length !== keys.length || now.some((k, i) => k !== keys[i])) return false;
    if (held.length !== now.length || now.some((k, i) => held[i][0] !== k)) return false;
    for (const [key, e, , loose] of held) {
      if (this.entries.get(key) !== e) return false;
      if (loose && this.isLive(e)) return false;
    }
    return true;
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

  // How many requests wait now, for a lock or a drain, across every root (a
  // test sees a broker's operation wait for another's)
  waiting() {
    let n = 0;
    for (const e of this.entries.values()) n += e.lock.queue.length + e.drainers.length;
    return n;
  }

  // A promise of the next request left waiting (a test sees a call or a
  // spawn wait, as it happens)
  queued() {
    return new Promise((resolve) => this.queueWatchers.push(resolve));
  }

  noteQueued() {
    this.queueWatchers.splice(0).forEach((resolve) => resolve());
  }

  // The registered keys at or under a folder (a test sees closed brokers
  // leave none)
  keysUnder(dir) {
    const d = this.paths.fold(dir);
    return Array.from(this.entries.keys()).filter((k) => this.paths.overlap(k, d) && k.length >= d.length);
  }
}

function cancelledWait() {
  const e = new Error('the wait for a lock was given up');
  e.code = 'ECANCELED';
  return e;
}

module.exports = {RootLocks, placedReal};
