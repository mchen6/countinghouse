'use strict';
// The always-denied files (R2-1 spec, "The always-denied set"): the auth
// configuration -- the JSON file under --authProvider file, the database
// under sqlite with its -wal, -shm and -journal side files -- the
// identity secret (under --moduleDataPath, or --storePath in the
// single-identity profile), and, with --settingsFile, ch-local's settings
// file and the history.jsonl beside it (a module that rewrote the one would
// loosen the next start; the other names sessions and every change).
// Refused to a module in audit and enforce. Under audit that is EACCES
// however the module names them: directly, through a symlink or `..`, or
// through a hard link in a declared directory. Under enforce it is EACCES by
// their own names or through a hard link in a declared directory; a path
// that reaches them any other way leads outside the module's roots and
// answers as every such path does (ENOENT), whatever is there. Off decides
// nothing, so off never consults this set.
//
// A file is known by its real path and, once it exists, by (dev, ino), so a
// hard link (a different path, the same inode) is refused like the file.
// The identities are re-taken at most once a second (REFRESH_MS), which
// bounds how long a file a provider rewrote in place (a new inode) is known
// by its path alone: a hard link to the new inode made inside that second
// is not recognised by inode until the next refresh. A path that does not
// exist yet (the secret before a first start, a sqlite side file) is matched
// by its real path, computed from its parent's, until it exists. A main
// file's identity (the auth configuration, the sqlite database, the
// secret's) stays denied for the server's life (sticky): the last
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
// compares. A wider match only refuses more. Linux: exact strings.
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
  const auth = require('../auth/auth-file-defaults').authConfigPathOf(options, cwd);
  // (CouchDB's store is no file here)
  const out = (auth != null) ? SIDE_FILES.map((s) => auth + s) : [];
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
    return (i >= 0 ? c.slice(0, i) : c).replace(/[. ]+$/, '');
  }).join('\\').toUpperCase();
  while (k.length > 3 && k.endsWith('\\') && !/^\\+$/.test(k)) k = k.slice(0, -1);
  return k;
}

// A platform's rules for host paths, one for the denied set and the write
// guards: the path functions, the comparison key, and the separator in a
// key. opts.platform and opts.hostFs ({realpath, stat, lstat}) are for the
// tests.
function hostRules(opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  const win32 = platform === 'win32';
  return {
    platform: platform,
    pathMod: win32 ? path.win32 : path,
    key: win32 ? win32Key : (platform === 'darwin' ? (p) => p.toUpperCase().normalize('NFD') : (p) => p),
    keySep: win32 ? '\\' : path.sep,
    hostFs: opts.hostFs || HOST_FS
  };
}

// An outside path's real location -- the leaf for a following operation,
// the name in its real folder otherwise -- and its identity (bigints;
// birthtimeMs a Number), with the host's path rules (issue #40: path.win32
// on Windows). A path that isn't all there is located by its nearest
// folder that is, by that folder's real path and the rest as given
// (lib/real-or-ancestor.js), so where it is decided never depends on which
// of its names are there. Where that walk can't tell -- a link to nothing on
// the way, a ".." past a missing name, a folder that can't be read -- the
// answer is closed: the caller refuses the path (fail closed), and loc is
// the path as given. One exception: Node's permission model refusing the
// walk for a path it refuses by its name, out of every grant as
// checked-fs decides (process.permission.has): every call on it is refused
// too, so it reaches nothing, and is located as given. A path whose name
// is granted, whose walk the model refuses all the same, is closed: where
// it leads was never learned. And a path on a drive that isn't there (its
// drive letter's root answers ENOENT: Windows rules only) has nothing on
// its way: it reaches nothing, and is located as given. A share that can't
// be reached is closed: a check that can't be made, and a share can name
// a local folder.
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
// (a path on a drive that isn't there: its drive letter's root, itself,
// answers ENOENT. Windows rules only; never a share)
const DRIVE_ROOT = /^[A-Za-z]:[\\/]$/;
async function driveMissing(v, r) {
  if (r.pathMod.sep !== '\\') return false;
  const root = r.pathMod.parse(r.pathMod.resolve(v)).root;
  if (!DRIVE_ROOT.test(root)) return false;
  try {
    await r.hostFs.realpath(root);
    return false;
  } catch (e) {
    return e != null && e.code === 'ENOENT';
  }
}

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
    closed = !((e != null && e.code === 'ERR_ACCESS_DENIED' && refusedByName(v)) || await driveMissing(v, r));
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
    this.given = new Set(this.paths.map((p) => this.rules.key(this.rules.pathMod.resolve(p))));
    this.idents = new Set();   // "dev:ino" found by the last refresh
    this.sticky = new Map();   // a main path -> its last {key, birth}
    this.at = 0;
    this.refreshing = null;
  }

  // Real paths and identities, at most once per REFRESH_MS; concurrent
  // callers share one refresh. One that throws fails its callers and is
  // not kept: the next call runs another.
  refresh() {
    if (Date.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing != null) return this.refreshing;
    this.refreshing = (async () => {
      const reals = new Set();
      const idents = new Set();
      const {pathMod, key, hostFs} = this.rules;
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
      this.at = Date.now();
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
  async matches(realLoc, ident) {
    if (this.paths.length === 0) return false;
    await this.refresh();
    if (realLoc != null && (this.reals.has(this.rules.key(realLoc)) || this.given.has(this.rules.key(realLoc)))) return true;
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
    this.at = 0;
    this.refreshing = null;
  }

  // The real path, at most once per REFRESH_MS; concurrent callers share one.
  refresh() {
    if (Date.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = realOf(this.dir, this.rules.pathMod, this.rules.hostFs).then((real) => {
        this.real = real;
        this.at = Date.now();
      }).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async matches(realLoc) {
    if (realLoc == null) return false;
    await this.refresh();
    const {key, keySep} = this.rules;
    const k = key(realLoc);
    const under = (d) => { const kd = key(d); return k === kd || k.startsWith(kd.endsWith(keySep) ? kd : kd + keySep); };
    return under(this.real) || under(this.dir);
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
    this.test = test;
    this.at = 0;
    this.refreshing = null;
  }

  refresh() {
    if (Date.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = realOf(this.dir, this.rules.pathMod, this.rules.hostFs).then((real) => {
        this.real = real;
        this.at = Date.now();
      }).finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async matches(realLoc) {
    if (realLoc == null) return false;
    await this.refresh();
    const {key, keySep} = this.rules;
    const k = key(realLoc);
    for (const d of [this.real, this.dir]) {
      const kd = key(d);
      const prefix = kd.endsWith(keySep) ? kd : kd + keySep;
      if (!k.startsWith(prefix)) continue;
      const first = k.slice(prefix.length).split(keySep)[0];
      if (first !== '' && this.test(first)) return true;
    }
    return false;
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
    this.at = 0;
    this.refreshing = null;
  }

  refresh() {
    if (Date.now() - this.at < REFRESH_MS) return Promise.resolve();
    if (this.refreshing == null) {
      this.refreshing = (async () => {
        const dirs = new Set();
        const {pathMod, key, hostFs} = this.rules;
        const above = (p) => { for (let d = pathMod.dirname(p); ; d = pathMod.dirname(d)) { dirs.add(key(d)); if (pathMod.dirname(d) === d) break; } };
        for (const p of this.paths) {
          above(p);
          above(await realOf(p, pathMod, hostFs));
        }
        this.dirs = dirs;
        this.at = Date.now();
      })().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  async matches(realLoc) {
    if (realLoc == null || this.paths.length === 0) return false;
    await this.refresh();
    return this.dirs.has(this.rules.key(realLoc));
  }
}

module.exports = {DeniedSet, DeniedTree, TopLevelNames, AncestorGuard, deniedPathsFor, locateOutside, hostRules, REFRESH_MS, OWN_FILES};
