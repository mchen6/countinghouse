'use strict';
// The always-denied files (R2-1 spec, "The always-denied set"): the auth
// configuration -- the JSON file under --authProvider file -- the default
// database of the sqlite auth store removed in 9.0.0 in the working
// directory (auth.sqlite3) with its -wal, -shm and -journal files, the
// identity secret (under --moduleDataPath, or --storePath in the
// single-identity profile), and, with --settingsFile, ch-local's settings
// file and the history.jsonl beside it.
// Refused to a module in audit and enforce. Under audit that is EACCES
// however the module names them: directly, through a symlink or `..`, or
// through a hard link in a declared directory. Under enforce it is EACCES by
// their own names or through a hard link in a declared directory; a path
// that reaches them another way leads outside the module's roots and
// answers as outside (ENOENT), whatever is there. Off decides
// nothing, so off never consults this set.
//
// A file is known by its real path and, once it exists, by (dev, ino), so a
// hard link (a different path, the same inode) is refused like the file.
// The identities are re-taken at most once a second (REFRESH_MS), which
// bounds how long a file a provider rewrote in place (a new inode) is known
// by its path alone: a hard link to the new inode made inside that second
// is not recognised by inode until the next refresh. A path that does not
// exist yet (the secret before a first start) is matched
// by its real path, computed from its parent's, until it exists. A main
// file's identity (the auth configuration, the secret's) stays denied for the server's life (sticky): the last
// STICKY_PER_PATH seen at each path are kept, each by (dev, ino) and its
// birthtime, so a denied file moved away is still refused at its new name,
// and an unrelated file given a freed inode later is not. Identities are
// read as bigints (an NTFS file ID often passes 2^53) and keyed exactly. An
// identity with ino 0 or no birthtime is matched while current and never
// kept: it cannot tell a later file with that (dev, ino) from this one. The
// side files (-wal, -shm, -journal) are transient and churn inodes: matched
// while current, never kept.
//
// Two residuals, accepted (review of #119, rounds 5-6):
// - Where statx is unavailable (an old kernel, or a seccomp profile that
//   refuses it), libuv reports ctime as the birthtime. A rename or a link
//   changes ctime, so a main file moved away then no longer matches its
//   kept entry, and one inode can take both of a ring's places.
// - The ring keeps the last two identities per path: a provider that
//   rewrites a file twice by atomic rename evicts an inode a module
//   hard-linked to it inside one refresh window (REFRESH_MS).
//
// Windows (issue #40): locations are computed with path.win32, and compared
// with "/" and "\" as one separator and case folded, as NTFS names compare.
// macOS: case folded too (and Unicode-normalised), as default APFS
// compares. A wider match only refuses more. Linux: exact strings, but for
// the protected places (protectKey, the guards below): there names are
// compared by the folded key on every host, as a folder that folds names
// would take them; and where a lookup on the way to a protected folder
// folds, the folder is also known by (dev, ino) (foldIds).
// (fs/promises, checked under the permission model: checked-fs.js)
const fsp  = require('./checked-fs');
const path = require('path');
const {realOrAncestor} = require('../real-or-ancestor');

const REFRESH_MS = 1000;
const SIDE_FILES = ['', '-wal', '-shm', '-journal'];
const STICKY_PER_PATH = 2;

// The runtime's own files beside its data (lib/private-file.js): the
// identity secret, and the server id its job queue is named by (B-j1: one a
// module rewrote would put this server on another's queue).
const OWN_FILES = ['.identity-secret', '.server-id'];

// The paths for a server's options: the auth configuration and its side
// files, and the runtime's own files.
function deniedPathsFor(options) {
  const cwd = process.cwd();
  const defaults = require('../auth/auth-file-defaults');
  const auth = defaults.authConfigPathOf(options, cwd);
  // (CouchDB's store is no file here)
  const out = (auth != null) ? SIDE_FILES.map((s) => auth + s) : [];
  // auth.sqlite3 and its side files, whatever --authProvider is
  out.push(...defaults.sqliteDefaultFilesOf(cwd));
  if (options.moduleDataPath != null) out.push(...OWN_FILES.map((f) => path.join(path.resolve(cwd, options.moduleDataPath), f)));
  // in the single-identity profile they live in the store (LM1 spec
  // section 4)
  if (options.singleIdentity === true && options.storePath != null) out.push(...OWN_FILES.map((f) => path.join(path.resolve(cwd, options.storePath), f)));
  // ch-local's settings and their history (#252's review)
  if (typeof(options.settingsFile) === 'string' && options.settingsFile !== '') {
    const settings = path.resolve(cwd, options.settingsFile);
    out.push(settings, path.join(path.dirname(settings), 'history.jsonl'));
  }
  return out;
}

// A path's real location, or a missing leaf's by its name in its real
// parent; as given when neither resolves.
async function realOf(p, pathMod, hostFs) {
  try {
    return await hostFs.realpath(p);
  } catch (e) {
    return inParentOf(p, pathMod, hostFs);
  }
}

// A missing leaf by its name in its real parent; as given when the parent
// does not resolve either.
async function inParentOf(p, pathMod, hostFs) {
  try {
    return pathMod.join(await hostFs.realpath(pathMod.dirname(p)), pathMod.basename(p));
  } catch (e) {
    return p;
  }
}

const HOST_FS = {realpath: (p) => fsp.realpath(p), stat: (p, o) => fsp.stat(p, o), lstat: (p, o) => fsp.lstat(p, o)};
const {BIG, fileKey, sameFile, idKnown} = require('../file-identity');
const {IGNORABLE} = require('../module-tree-check');

// A protected place's comparison key, on every host: the names folded as
// widely as a volume may fold them. A wider match only refuses more: a name
// spelled as a protected one is the runtime's.
const foldName = (k) => k.replace(IGNORABLE, '').normalize('NFKD').toLowerCase().toUpperCase().normalize('NFD').replace(IGNORABLE, '');

// A name without its trailing dots and spaces.
function trimDotsSpaces(c) {
  let e = c.length;
  while (e > 0 && (c[e - 1] === '.' || c[e - 1] === ' ')) e--;
  return c.slice(0, e);
}

// Windows: a location's comparison key. "/" and "\" are one separator; a
// name's case is folded (upper, as NTFS's upcase table compares), and the
// spellings Windows opens as the same name are taken as that name: trailing
// dots and spaces, and a ":stream" suffix (".identity-secret:x" creates
// .identity-secret). A drive ("C:") is kept. A wider match only refuses more.
// A trailing separator is dropped but a drive's root's (C:\\).
function win32Key(p) {
  let k = p.replace(/\//g, '\\').split('\\').map((c) => {
    if (/^[a-zA-Z]:$/.test(c) || c === '.' || c === '..') return c;
    const i = c.indexOf(':');
    return trimDotsSpaces(i >= 0 ? c.slice(0, i) : c);
  }).join('\\').toUpperCase();
  while (k.length > 3 && k.endsWith('\\') && !/^\\+$/.test(k)) k = k.slice(0, -1);
  return k;
}

// A platform's rules for host paths, one for the denied set and the write
// guards: the path functions, the comparison key, and the separator in a
// key. opts.looks is the broker's map of the looks on the protected places'
// ways (wayLook), one for all its guards; a guard given none keeps its own.
// opts.hostFs ({realpath, stat, lstat}) and opts.now (a clock, for the
// refresh window) are for the tests.
function hostRules(opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  const win32 = platform === 'win32';
  return {
    platform: platform,
    pathMod: win32 ? path.win32 : path,
    key: win32 ? win32Key : (platform === 'darwin' ? (p) => p.toUpperCase().normalize('NFD') : (p) => p),
    protectKey: win32 ? (p) => win32Key(foldName(win32Key(p))) : foldName,
    keySep: win32 ? '\\' : path.sep,
    hostFs: opts.hostFs || HOST_FS,
    now: opts.now || Date.now,
    looks: opts.looks || new Map()
  };
}

// A location's protected-place key, made once per call where the call's
// memo (a Map) is given: the broker's, one for all of a call's checks.
const KEYS = Symbol('keys');
function keyIn(p, rules, memo) {
  if (memo == null) return rules.protectKey(p);
  if (memo[KEYS] == null) memo[KEYS] = new Map();
  let made = memo[KEYS].get(rules.platform);
  if (made == null) {
    made = new Map();
    memo[KEYS].set(rules.platform, made);
  }
  let k = made.get(p);
  if (k == null) {
    k = rules.protectKey(p);
    made.set(p, k);
  }
  return k;
}
// (a memo kept past one call -- a listing's, one per folder -- keeps its
// looks and lets its keys go: keyIn makes them again)
function dropKeys(memo) {
  if (memo != null) memo[KEYS] = null;
}

// The looks at the folders on the protected places' ways (foldIds), shared
// by one broker's guards (rules.looks; never across brokers): each folder,
// and its name in the other case, looked at once per REFRESH_MS. Only the
// runtime's own protected places and their ways are looked at here, never a
// path a module gives. A guard dates its refresh by the oldest look it
// used, so what it knows is never older than one window.
const WAY_LOOKS_MAX = 4096;
const fresh = (e, now) => now >= e.at && now - e.at < REFRESH_MS;
function wayLook(at, rules) {
  const m = rules.looks;
  const now = rules.now();
  const got = m.get(at);
  if (got != null && fresh(got, now)) return got;
  if (m.size >= WAY_LOOKS_MAX) {
    for (const [k, old] of m) if (!fresh(old, now)) m.delete(k);
    if (m.size >= WAY_LOOKS_MAX) m.delete(m.keys().next().value);
  }
  // (a look that failed but for a name not there, or the permission
  // model's refusal, is kept by no one: the next refresh looks again)
  const e = {at: now, look: null};
  e.look = rules.hostFs.lstat(at, BIG).then((st) => ({st, error: null}), (error) => {
    const kept = error != null && ['ENOENT', 'ENOTDIR', 'ERR_ACCESS_DENIED'].includes(error.code);
    if (!kept && m.get(at) === e) m.delete(at);
    return {st: null, error};
  });
  m.set(at, e);
  return e;
}

// A path's root and its names below it.
function namesOf(p, pathMod) {
  const root = pathMod.parse(p).root;
  return {root, names: p.slice(root.length).split(pathMod === path.win32 ? /[\\/]/ : pathMod.sep).filter((n) => n !== '')};
}
// The path of p's first n names (0: its root), or null where it has fewer.
function ancestorAt(p, n, pathMod) {
  const {root, names} = namesOf(p, pathMod);
  return names.length < n ? null : (n === 0 ? root : pathMod.join(root, ...names.slice(0, n)));
}
// A name with each ASCII letter in its other case, or null where it has no
// letter: a spelling every volume that folds names takes for the name.
const otherCase = (name) => {
  const o = name.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  return o === name ? null : o;
};

// Each folder on the way to a real path, by its depth below the root, root
// first, up to the first name not there: its identity (null where the
// volume gives no file id), and whether a lookup on the way may take
// another spelling for it -- a folder on the way, it included, found by its
// name in the other case at the same (dev, ino), or one that can't be told
// (a name with no letter to swap, or a look that fails otherwise than with
// no such name): taken as folding. Each folder is asked, as a volume may
// fold by folder. Where nothing folds, none is
// known by identity, and a guard's check costs no look.
// (the looks shared: wayLook; out.at the oldest one's)
async function foldIds(real, rules) {
  const {pathMod} = rules;
  const {root, names} = namesOf(real, pathMod);
  const out = [];
  out.at = Infinity;
  const lstat = async (p) => {
    const w = wayLook(p, rules);
    out.at = Math.min(out.at, w.at);
    const r = await w.look;
    if (r.error != null) throw r.error;
    return r.st;
  };
  let folds = false;
  let at = root;
  for (const name of names) {
    const parent = at;
    at = pathMod.join(parent, name);
    let st = null;
    try {
      st = await lstat(at);
    } catch (e) {
      const failed = lookFailed(e);
      if (failed === 'absent') break;
      // (a look that fails otherwise: the walk can't tell, and throws)
      if (failed === 'unknown') throw e;
      // (one the permission model refuses -- a folder above a grant: no
      // identity, taken as folding, and the walk goes on to the folders
      // below it, which it may look at)
      folds = true;
      out.push({depth: out.length + 1, ident: null, folds});
      continue;
    }
    if (!folds) {
      const other = otherCase(name);
      if (other == null) folds = true;
      else {
        try {
          folds = sameFile(await lstat(pathMod.join(parent, other)), st);
        } catch (e) {
          folds = !(e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR'));
        }
      }
    }
    out.push({depth: out.length + 1, ident: idKnown(st) ? st : null, folds});
  }
  return out;
}
// A folder's deepest level that is there (the folder itself, or the
// nearest folder above it): its identity where a lookup on its way folds,
// else null; its depth; and the folder's names below it, keyed (rest), with
// the folder's own depth (full).
async function foldIdentOf(real, rules) {
  const names = namesOf(real, rules.pathMod).names;
  const ids = await foldIds(real, rules);
  const last = ids.length > 0 ? ids[ids.length - 1] : null;
  return {ident: (last != null && last.folds) ? last.ident : null, depth: ids.length,
    rest: names.slice(ids.length).map((n) => rules.protectKey(n)), full: names.length, at: ids.at};
}
// A look's failure as the identity compares take it: no such name
// ('absent'), Node's permission model refusing the look ('refused'), or
// any other ('unknown').
const lookFailed = (e) => (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent'
  : (e != null && e.code === 'ERR_ACCESS_DENIED' ? 'refused' : 'unknown'));
// A look at a path itself, never through a link at it: {st} or {failed};
// once per path in one call, by its memo (a Map) where one is given.
async function lookAt(at, rules, memo) {
  if (memo != null && memo.has(at)) return memo.get(at);
  const r = await rules.hostFs.lstat(at, BIG).then((st) => ({st, failed: null}), (e) => ({st: null, failed: lookFailed(e)}));
  if (memo != null) memo.set(at, r);
  return r;
}
// Whether a look that failed counts as the folder looked for: no such name
// doesn't; nor does one the permission model refuses -- it grants a look
// wherever it grants a write (--hardened, lib/hardened-launch.js
// permissionFlags) and every path below a grant, so a refused look at a
// folder above a location it lets the module write is at a folder above
// that grant, and a protected folder there is left to the folded key, not
// the look; any other failure does (fail closed).
const failedIsFolder = (failed) => failed === 'unknown';
// Whether a location's folder at a depth is the folder of an identity.
async function sameFolderAt(loc, depth, ident, rules, memo) {
  const at = ancestorAt(loc, depth, rules.pathMod);
  if (at == null) return false;
  const r = await lookAt(at, rules, memo);
  return r.st != null ? sameFile(r.st, ident) : failedIsFolder(r.failed);
}
// Whether a location is at or below a folder known by foldIdentOf, by
// another spelling: its folder at the deepest level there is that level's,
// and its names below it are the folder's, keyed (key).
async function underByIdent(loc, fold, rules, memo) {
  if (fold.ident == null) return false;
  const names = namesOf(loc, rules.pathMod).names;
  if (names.length < fold.full || fold.rest.some((n, i) => rules.protectKey(names[fold.depth + i]) !== n)) return false;
  return sameFolderAt(loc, fold.depth, fold.ident, rules, memo);
}

// An outside path's real location -- the leaf for a following operation,
// the name in its real folder otherwise -- and its identity (bigints;
// birthtimeMs a Number), with the host's path rules (issue #40: path.win32
// on Windows). A path that isn't all there is located by its nearest
// folder that is, by that folder's real path and the rest as given
// (lib/real-or-ancestor.js), so where it is decided never depends on which
// of its names are there. Where that walk can't tell -- a link to nothing on
// the way, a link whose target takes a ".." past a name that isn't there, a
// loop, a folder that can't be read -- the answer is closed: the caller refuses the path (fail closed), and loc is
// the path as given. One exception: Node's permission model refusing the
// walk for a path it refuses by its name, out of every grant as
// checked-fs decides (process.permission.has): every call on it is refused
// too, so it reaches nothing, and is located as given. A path whose name
// is granted, whose walk the model refuses all the same, is closed: where
// it leads was never learned. A drive or share that can't be reached is
// closed too.
//
// Windows: a no-follow leaf may be an 8.3 short name (PINS~1 for .pins),
// which the write guards, matching by path, would not know. Unless it is a
// link (which a no-follow operation acts on), the leaf's real path -- its
// long name -- is given as well, as real: the guards decide on both names,
// so neither a short name nor a real path naming another hard link or a
// leaf swapped in between can stand in for the name as written. An lstat
// that fails other than ENOENT still asks for the long name (failing
// closed). Elsewhere real is null: on Linux the real path of such a leaf in
// a real parent is the path as written, and macOS's keys fold case.
// (a path Node's permission model refuses by its name, as checked-fs asks it)
const refusedByName = (p) => process.permission != null && typeof(p) === 'string' && !process.permission.has('fs.read', p);

async function locateOutside(v, follow, rules) {
  const r = rules || hostRules();
  // (a leaf "." or ".." is a folder, never a link: walked whole, so it never
  // takes off a missing name by its text)
  const leaf = r.pathMod.basename(v);
  const whole = follow || leaf === '' || leaf === '.' || leaf === '..';
  let closed = false;
  let loc;
  try {
    loc = whole ? await realOrAncestor(v, r.pathMod, r.hostFs)
      : r.pathMod.join(await realOrAncestor(r.pathMod.dirname(v), r.pathMod, r.hostFs), leaf);
  } catch (e) {
    closed = !(e != null && e.code === 'ERR_ACCESS_DENIED' && refusedByName(v));
    loc = v;
  }
  let lstatError = null;
  const st = await r.hostFs.lstat(loc, {bigint: true}).catch((e) => { lstatError = e; return null; });
  let real = null;
  if (!follow && r.platform === 'win32' && (st != null ? !st.isSymbolicLink() : (lstatError != null && lstatError.code !== 'ENOENT'))) {
    real = await r.hostFs.realpath(loc).catch(() => null);
    if (real === loc) real = null;
  }
  return {loc: loc, real: real, ident: st != null ? {dev: st.dev, ino: st.ino, birthtimeMs: birthOf(st)} : null, closed: closed};
}

// An identity's exact key: dev and ino as bigints read them
// (lib/file-identity.js).
const idKey = require('../file-identity').fileKey;
// A sticky identity must name one file: not ino 0 (some file systems report
// it for every file), and with a birthtime to tell a later file from it.
// (An id of all ones is kept like any other: a later file with that id
// and birthtime is refused too. Equal keys refuse, which only refuses more.)
const birthOf = (st) => Number(st.birthtimeMs);
const stickable = (st) => BigInt(st.ino) !== 0n && birthOf(st) > 0;

// A side file: one of SIDE_FILES' suffixes on a path that is itself listed.
const isSide = (p, all) => SIDE_FILES.some((x) => x !== '' && p.endsWith(x) && all.includes(p.slice(0, -x.length)));

class DeniedSet {
  // opts: hostRules'.
  constructor(paths, opts) {
    this.rules = hostRules(opts);
    this.paths = (paths || []).slice();
    this.main = this.paths.filter((p) => !isSide(p, this.paths));
    this.reals = new Set();
    // each path by its own text too (a wider match only refuses more)
    this.given = new Set(this.paths.map((p) => this.rules.protectKey(this.rules.pathMod.resolve(p))));
    this.idents = new Set();   // "dev:ino" found by the last refresh
    this.sticky = new Map();   // a main path -> its last {key, birth}
    this.at = 0;
    this.refreshing = null;
  }

  // Real paths and identities, at most once per REFRESH_MS; concurrent
  // callers share one refresh. One that throws fails its callers and is
  // not kept: the next call runs another.
  refresh() {
    if (this.rules.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing != null) return this.refreshing;
    this.refreshing = (async () => {
      const reals = new Set();
      const idents = new Set();
      const {pathMod, protectKey: key, hostFs} = this.rules;
      for (const p of this.paths) {
        const real = await realOf(p, pathMod, hostFs);
        reals.add(key(real));
        const st = await hostFs.stat(real, {bigint: true}).catch(() => null);
        if (st == null) continue;
        idents.add(idKey(st));
        if (stickable(st) && this.main.includes(p)) this.keep(p, st);
      }
      this.reals = reals;
      this.idents = idents;
      this.at = this.rules.now();
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  // A main path's identity, into its ring of the last STICKY_PER_PATH.
  keep(p, st) {
    const entry = {key: idKey(st), birth: birthOf(st)};
    const ring = this.sticky.get(p) || [];
    const last = ring[ring.length - 1];
    if (last != null && last.key === entry.key && last.birth === entry.birth) return;
    ring.push(entry);
    if (ring.length > STICKY_PER_PATH) ring.shift();
    this.sticky.set(p, ring);
  }

  // Whether the object at realLoc (its real path), with identity ident
  // ({dev, ino, birthtimeMs} when known; key, when given, is its exact
  // "dev:ino"), is one of the denied files.
  // (memo: the call's, as the guards')
  async matches(realLoc, ident, memo) {
    if (this.paths.length === 0) return false;
    await this.refresh();
    const k = realLoc != null ? keyIn(realLoc, this.rules, memo) : null;
    if (k != null && (this.reals.has(k) || this.given.has(k))) return true;
    if (ident == null || ident.ino == null) return false;
    const key = ident.key || idKey(ident);
    if (this.idents.has(key)) return true;
    const birth = Number(ident.birthtimeMs);
    for (const ring of this.sticky.values()) {
      if (ring.some((k) => k.key === key && k.birth === birth)) return true;
    }
    return false;
  }

  // An outside path's location and identity with this set's rules
  // (locateOutside).
  locate(v, follow) {
    return locateOutside(v, follow, this.rules);
  }

  // Whether an outside path v (the broker's "outside" kind) is one of the
  // denied files; one the walk can't place counts as one (closed).
  async matchesOutside(v, follow) {
    if (this.paths.length === 0) return false;
    const at = await this.locate(v, follow);
    if (at.closed === true) return true;
    return (await this.matches(at.loc, at.ident)) || (at.real != null && this.matches(at.real, at.ident));
  }
}

// A directory whose whole tree is refused to a module's writes (the pin
// records, lib/manifest-pins.js): a write whose real location is the
// directory or anything under it, by its real path (re-taken at most once a
// second) or the path as given.
//
// With the host's path rules (hostRules; issue #40): on Windows a case,
// separator or trailing-dot spelling of the directory is the directory.
class DeniedTree {
  constructor(dir, opts) {
    this.rules = hostRules(opts);
    this.dir = this.rules.pathMod.resolve(dir);
    this.real = this.dir;
    this.keys = [this.rules.protectKey(this.dir)];
    this.fold = {ident: null, depth: 0, rest: [], full: 0};
    this.at = 0;
    this.refreshing = null;
  }

  // The real path, and its identity where a lookup on its way folds
  // (foldIds), at most once per REFRESH_MS; concurrent callers share one.
  refresh() {
    if (this.rules.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = (async () => {
        const now = this.rules.now();
        const real = await realOf(this.dir, this.rules.pathMod, this.rules.hostFs);
        this.fold = await foldIdentOf(real, this.rules);
        this.real = real;
        this.keys = [this.rules.protectKey(real), this.rules.protectKey(this.dir)];
        this.at = Math.min(now, this.fold.at);
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  // (byText: the location by its text alone, never looked at -- an outside
  // path under enforce, answered the same whatever is there)
  async matches(realLoc, memo, byText) {
    if (realLoc == null) return false;
    await this.refresh();
    const {keySep} = this.rules;
    const k = keyIn(realLoc, this.rules, memo);
    if (this.keys.some((kd) => k === kd || k.startsWith(kd.endsWith(keySep) ? kd : kd + keySep))) return true;
    if (byText === true) return false;
    // (by another spelling a lookup on the way folds: the location's folder
    // at the tree's deepest level there is that level, and its names below
    // are the tree's)
    return underByIdent(realLoc, this.fold, this.rules, memo);
  }
}

// The top-level entries of one directory a name test picks, and everything
// under them (#260's review: the install directory's dot entries -- .git,
// .env*, .npmrc, .claude, any other -- and a top-level auth.json, where a
// checkout or a deployment keeps tokens). Matched by the real location's
// first component under the directory's real path (re-taken at most once a
// second) or under the path as given, with the host's path rules.
class TopLevelNames {
  constructor(dir, test, opts) {
    this.rules = hostRules(opts);
    this.dir = this.rules.pathMod.resolve(dir);
    this.real = this.dir;
    this.keys = [this.rules.protectKey(this.dir)];
    this.test = test;
    this.fold = {ident: null, depth: 0, rest: [], full: 0};
    this.at = 0;
    this.refreshing = null;
  }

  refresh() {
    if (this.rules.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = (async () => {
        const now = this.rules.now();
        const real = await realOf(this.dir, this.rules.pathMod, this.rules.hostFs);
        this.fold = await foldIdentOf(real, this.rules);
        this.real = real;
        this.keys = [this.rules.protectKey(real), this.rules.protectKey(this.dir)];
        this.at = Math.min(now, this.fold.at);
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  // (byText: as DeniedTree's)
  async matches(realLoc, memo, byText) {
    if (realLoc == null) return false;
    await this.refresh();
    const {protectKey: key, keySep, pathMod} = this.rules;
    const k = keyIn(realLoc, this.rules, memo);
    for (const kd of this.keys) {
      const prefix = kd.endsWith(keySep) ? kd : kd + keySep;
      if (!k.startsWith(prefix)) continue;
      const first = k.slice(prefix.length).split(keySep)[0];
      if (first !== '' && this.test(first)) return true;
    }
    // (by another spelling a lookup on the way folds: the location's folder
    // at the directory's depth is the directory, and the name below it)
    if (byText === true || this.fold.ident == null) return false;
    const first = namesOf(realLoc, pathMod).names[this.fold.full];
    return first != null && this.test(key(first)) && underByIdent(realLoc, this.fold, this.rules, memo);
  }
}

// The directories above some paths, every one up to the root, refused to a
// module's writes (#151's final check): renaming one away, making a new one
// and moving the contents back would leave the paths where they were, but a
// restart would find none of them there in between (the pin records, the
// identity secret, the module's manifest). Matched by the real path of each
// directory and by the path as given, re-taken at most once a second; what
// is in the directories is not affected. With the host's path rules
// (hostRules; issue #40): on Windows C:\\CH\\MODDATA is C:\\ch\\moddata.
class AncestorGuard {
  constructor(paths, opts) {
    this.rules = hostRules(opts);
    this.paths = paths.map((p) => this.rules.pathMod.resolve(p));
    this.dirs = new Set();
    this.ids = new Map();   // depth -> "dev:ino" of each folder above where a lookup on its way folds
    this.at = 0;
    this.refreshing = null;
  }

  refresh() {
    if (this.rules.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = (async () => {
        const now = this.rules.now();
        let at = now;
        const dirs = new Set();
        const ids = new Map();
        const {pathMod, protectKey: key, hostFs} = this.rules;
        const above = (p) => { for (let d = pathMod.dirname(p); ; d = pathMod.dirname(d)) { dirs.add(key(d)); if (pathMod.dirname(d) === d) break; } };
        for (const p of this.paths) {
          above(p);
          const real = await realOf(p, pathMod, hostFs);
          above(real);
          const levels = await foldIds(pathMod.dirname(real), this.rules);
          at = Math.min(at, levels.at);
          for (const l of levels) {
            if (!l.folds || l.ident == null) continue;
            if (!ids.has(l.depth)) ids.set(l.depth, new Set());
            ids.get(l.depth).add(fileKey(l.ident));
          }
        }
        this.dirs = dirs;
        this.ids = ids;
        this.at = at;
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  // (byText: as DeniedTree's)
  async matches(realLoc, memo, byText) {
    if (realLoc == null || this.paths.length === 0) return false;
    await this.refresh();
    if (this.dirs.has(keyIn(realLoc, this.rules, memo))) return true;
    if (byText === true) return false;
    // (by another spelling a lookup on the way folds: the folder itself,
    // never through a link at it)
    const at = this.ids.get(namesOf(realLoc, this.rules.pathMod).names.length);
    if (at == null) return false;
    const r = await lookAt(realLoc, this.rules, memo);
    return r.st != null ? idKnown(r.st) && at.has(fileKey(r.st)) : failedIsFolder(r.failed);
  }
}

module.exports = {DeniedSet, DeniedTree, TopLevelNames, AncestorGuard, deniedPathsFor, locateOutside, hostRules, dropKeys, REFRESH_MS, OWN_FILES};
