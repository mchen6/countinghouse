'use strict';
// One module worker's file broker on the main thread (docs/superpowers/
// specs/2026-10-17-module-sandbox-fs-broker-design.md, section 3). Each call
// runs one primitive operation: decide by mode, check on the host, run it
// with Node's async fs, verify after open, and answer with virtual paths.
// (fs/promises, checked under the permission model: checked-fs.js)
const fsp = require('./checked-fs');
// (the permission model's refusal, read as checked-fs answers it: no host
// call)
const {answerFor} = fsp;
const os = require('os');
const crypto = require('crypto');
const {BIG, fileKey, idKnown} = require('../file-identity');
const reportKinds = require('../sandbox-report-kinds');
const {identStat} = fsp;

// Two identities are one file, for the broker's own checks, only when both
// are known: dev and ino read with BIG, and an ino a volume really gave (0,
// all ones, or none, is "cannot tell": lib/file-identity.js's idKnown).
// So every check that passes on "the same" fails closed there;
// lib/file-identity.js's sameFile, for its other callers, is unchanged.
const known = (x) => x != null && typeof(x.dev) === 'bigint' && idKnown(x);
const sameKnownFile = (a, b) => known(a) && known(b) && a.dev === b.dev && a.ino === b.ino;
// (one file's id doesn't change between two stats, so a known id against an
// unknown one on the same device is two files)
const oneKnown = (a, b) => a != null && b != null && typeof(a.dev) === 'bigint' && a.dev === b.dev && known(a) !== known(b);
// (two device ids: a mount or a move at that name, whatever the file ids)
const otherDevice = (a, b) => a != null && b != null && typeof(a.dev) === 'bigint' && typeof(b.dev) === 'bigint' && a.dev !== b.dev;
// (different when both are known and differ, when one is known and the other
// not on the same device, or on two devices whatever the ids: "cannot tell",
// both unknown on one device, is neither. Where "different" refuses -- an
// open, a held way, a root -- that is all; where it lets a call through -- a
// rename's quota given back, a copy not staged -- the caller asks for both
// known, so anything else is "cannot tell" there)
const differentKnownFile = (a, b) => (known(a) && known(b) && a.ino !== b.ino) || otherDevice(a, b) || oneKnown(a, b);
// (an open whose file can't be told from the one the check saw: both
// identities unknown -- their volume gave no file id -- on that same volume.
// A known identity against an unknown one, either way round, or another
// device id, is a difference. A volume is its device id as the stat gives
// it; on Windows that is the volume's serial number, and libuv gives 0 where
// the file system doesn't answer the volume query (src/win/fs.c,
// fs__stat_handle: STATUS_NOT_IMPLEMENTED) -- a serial can be 0 too -- so
// two such volumes compare as one: under audit, an open on the other after
// a check on one with no file ids is taken as untold where the other gives
// none either, and they share one report)
const untoldFile = (check, opened) => check != null && opened != null && !known(check) && !known(opened) &&
  typeof(check.dev) === 'bigint' && check.dev === opened.dev;
// (every check of the broker's own through this one object: a test stubs
// one and sees each call site use it)
const identity = {sameKnownFile, differentKnownFile, known, untoldFile};
// (a file key's id, as fileKey wrote it from a BIG stat; one that isn't a
// whole number, none)
const inoOfKey = (key) => { try { return BigInt(key.slice(key.lastIndexOf(':') + 1)); } catch (e) { return null; } };
// Whether two names are alike after either Unicode composition (NFC,
// NFKC) with either case mapping, every default-ignorable code point taken
// out before and after (lib/module-tree-check.js's IGNORABLE: HFS+ and
// Linux casefold skip them when they compare names, so a name with one
// finds the name without it) (rootAt). Lower then upper as well: "ẞ"
// lowers to "ß", which uppercases to "SS", as Linux casefold folds it
const foldAlike = (a, b) => ['NFC', 'NFKC'].some((f) => {
  const x = a.replace(IGNORABLE, '').normalize(f).replace(IGNORABLE, '');
  const y = b.replace(IGNORABLE, '').normalize(f).replace(IGNORABLE, '');
  return x === y || x.toLowerCase() === y.toLowerCase() || x.toUpperCase() === y.toUpperCase() ||
    x.toUpperCase().toLowerCase() === y.toUpperCase().toLowerCase() ||
    x.toLowerCase().toUpperCase() === y.toLowerCase().toUpperCase();
});
const fs = require('fs');
const posix = require('path').posix;
// (host paths: connectTarget's)
const hostPath = require('path');
const {inside, pathString, tooLong, fileAnchor, folderPlace, statOf} = require('./namespace');
const {IGNORABLE} = require('../module-tree-check');
// A path argument that ends in a separator, as the path it is (a Buffer
// decoded, a file URL's path without its query or fragment), and asks for a
// directory as Node's stat and lstat read it on POSIX -> the path as given,
// or null. (Node on Windows answers a link there as the link: the Windows
// subset run of #530; the separator changes nothing there)
function withSeparator(ns, given) {
  if (ns.win32) return null;
  let s;
  try { s = pathString(given); } catch (e) { return null; }
  return (s.length > 1 && (ns.win32 ? /[\\/]$/ : /\/$/).test(s)) ? s : null;
}
const spawnWalk = require('./spawn-walk');
const {nodeError, codeError, madeHere, virtualUnder, wordOf, rewrite, fromRefusal, PATH_CUT} = require('./errors');
const {moduleText, cutAt} = require('../module-text');
const {dropKeys} = require('./denied');
const {RwLock} = require('./rwlock');
const {RootLocks, placedReal} = require('./root-locks');

// readlink's answer: a relative target as it is; an absolute one the
// namespace's own (/app/...) when it is in a root, else as the host has it
// (D:\... on Windows, #195). On Windows a target rooted with no drive
// (\data\x or /data/x) is refused (EINVAL): as given it would read, or
// resolve, as the namespace's /app, /data or /tmp (the patch respells
// those, lib/fs-broker/roots.js seenFormFor, C-compat-win), and qualified
// with the link's drive it would name a part of a host path the module
// never saw -- so neither (the high on #505, 2: failing closed). POSIX as
// before.
function readlinkAnswer(ns, target) {
  const host = ns.hostPath || posix;
  if (!host.isAbsolute(target)) return target;
  let whole = target;
  if (ns.win32) {
    const unc = /^[\\/]{2}/.test(target);
    const drive = /^[a-zA-Z]:/.test(target);
    if (!unc && !drive) throw Object.assign(new Error('EINVAL: a link target rooted with no drive, readlink'), {code: 'EINVAL', syscall: 'readlink'});
    whole = whole.split('/').join('\\');
  }
  const v = ns.toVirtual(whole);
  return v != null ? v : whole;
}

const MAX_FDS = 256;
// (an open of the broker's own: truncate's descriptor, OPS.truncate)
const OWN_DESCRIPTOR = Symbol('the broker\'s own descriptor');
// A protected places' check that failed (checkFailed): a match, and one a
// walk refuses on
const CHECK_FAILED = Symbol('a check that failed');
const RP_CACHE_MS = 1000;
const RP_CACHE_MAX = 1024;
// The links a path's walk follows before it answers ELOOP: the system's own
// bound (Linux's MAXSYMLINKS 40, Windows' 63 reparse points, 32 on macOS
// and the BSDs), so a failed resolution's walk agrees with the kernel
// (failsWhere)
const MAX_HOPS = process.platform === 'linux' ? 40 : process.platform === 'win32' ? 63 : 32;
// The most names a swapped root's link chain is walked through, its links'
// names included (swappedRootLands): past it, outside
const CHAIN_NAMES = 256;
// The errnos that tell nothing of a path: the system's state, not where a
// resolution went (unresolved)
const PATHLESS = new Set(['EIO', 'EMFILE', 'ENFILE', 'ENOMEM']);
// Node's permission model refusing a path (--permission, --hardened): its
// own answer, not the filesystem's
const REFUSED_BY_NODE = 'ERR_ACCESS_DENIED';
// (the errnos of a path that failed on the way: a folder whose stat fails
// with one of these is a failure an lstat of a name in it would share --
// lookErrno. EPERM is Windows' access denied, as libuv maps it)
const PATH_ERRNOS = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENAMETOOLONG']);
// Tests only: delays each write so a test can hold the broker busy. Read once
// at load, and only under the test suite's own variable (review M1).
function testDelayMs(env) {
  if (env.COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG == null) return 0;
  return Number(env.COUNTINGHOUSE_TEST_BROKER_DELAY_MS) || 0;
}
const TEST_DELAY_MS = testDelayMs(process.env);
const MAX_IO = 16 * 1024 * 1024;
// Where an error of the runtime's own came from, as a fixed-length digest
// of its stack's frames (its first line, the error's own text, left out),
// so two of one name from two places are told apart; '' where it has none
function whereOf(e) {
  try {
    const stack = e != null && typeof(e) === 'object' ? e.stack : undefined;
    if (typeof(stack) !== 'string') return '';
    const frames = stack.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 16).join('\n');
    return crypto.createHash('sha256').update(frames).digest('hex').slice(0, 16);
  } catch (_) {
    return '';
  }
}
const REPORT_TARGET_MAX = PATH_CUT;
// The path arguments of each operation that names one: its index, the
// syscall its place() names, and for a copy's destination its source
// ('source'), for a link's target its text ('target'), for a folder made
// from a prefix the six characters the system adds ('prefix'). handleOne holds them
// to the caps first (capPaths); stdio 09 holds every such operation to a row.
const CAP_PATHS = {
  access: [[0, 'access']], stat: [[0, 'stat']], lstat: [[0, 'lstat']], realpath: [[0, 'realpath']],
  readlink: [[0, 'readlink']], readdir: [[0, 'scandir']], statfs: [[0, 'statfs']], mkdir: [[0, 'mkdir']],
  mkdtemp: [[0, 'mkdtemp', 'prefix']], rmdir: [[0, 'rmdir']], rm: [[0, 'rm']], unlink: [[0, 'unlink']],
  rename: [[0, 'rename'], [1, 'rename']], copyFile: [[0, 'copyfile'], [1, 'copyfile', 'source']],
  link: [[0, 'link'], [1, 'link']], symlink: [[0, 'symlink', 'target'], [1, 'symlink']],
  chmod: [[0, 'chmod']], chown: [[0, 'chown']], lchown: [[0, 'lchown']], utimes: [[0, 'utime']],
  lutimes: [[0, 'lutime']], truncate: [[0, 'open']], open: [[0, 'open']], readFile: [[0, 'open']], writeFile: [[0, 'open']]
};
// Each operation's arguments by their shape (fs-broker 58), told by type
// and length alone, before any is used: an argument of another shape is
// answered EINVAL. A path is text (or a Buffer, a call made in this
// thread); a plain value is none, true or false, a number or text -- what
// it isn't, Node refuses as it refuses the module's own call; a position
// may be a bigint too, as Node takes one; data is text, or bytes, taken
// as its own bytes (bytesOf), of at most MAX_IO;
// options are a plain value or a plain object whose named fields, the
// ones the broker or Node uses, are plain values (its other fields are
// not used). More arguments than an operation takes, or arguments sent in
// another form, are answered alike.
const plainValue = (v) => v == null || typeof(v) === 'string' || typeof(v) === 'number' || typeof(v) === 'boolean';
const plainObject = (v) => {
  if (typeof(v) !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const PATH = (v) => typeof(v) === 'string' || Buffer.isBuffer(v);
const TEXT = (v) => typeof(v) === 'string';
const VALUE = plainValue;
const POSITION = (v) => plainValue(v) || typeof(v) === 'bigint';
const DATA = (v) => (typeof(v) === 'string' ? v.length <= MAX_IO : ArrayBuffer.isView(v) && v.byteLength <= MAX_IO);
// a write's data, as DATA takes it -> its bytes (a view's own bytes, as Node
// writes them)
const bytesOf = (v) => (typeof(v) === 'string' ? Buffer.from(v) : Buffer.from(v.buffer, v.byteOffset, v.byteLength));
const OPTIONS = (...fields) => (v) => plainValue(v) || (plainObject(v) && fields.every((f) => plainValue(v[f])));
const STAT_OPTIONS = OPTIONS('bigint');
const SHAPES = {
  connectTarget: [TEXT], connectDone: [TEXT],
  access: [PATH, VALUE], exists: [PATH], stat: [PATH, STAT_OPTIONS], lstat: [PATH, STAT_OPTIONS], realpath: [PATH],
  readlink: [PATH], readdir: [PATH, OPTIONS('withFileTypes', 'recursive')], statfs: [PATH, STAT_OPTIONS],
  mkdir: [PATH, OPTIONS('recursive', 'mode')], mkdtemp: [PATH], rmdir: [PATH, OPTIONS('recursive', 'maxRetries', 'retryDelay')],
  rm: [PATH, OPTIONS('recursive', 'force', 'maxRetries', 'retryDelay')], unlink: [PATH],
  rename: [PATH, PATH], copyFile: [PATH, PATH, VALUE], link: [PATH, PATH], symlink: [PATH, PATH, VALUE],
  chmod: [PATH, VALUE], chown: [PATH, VALUE, VALUE], lchown: [PATH, VALUE, VALUE], utimes: [PATH, VALUE, VALUE],
  lutimes: [PATH, VALUE, VALUE], truncate: [PATH, VALUE], open: [PATH, VALUE, VALUE], readFile: [PATH, VALUE],
  writeFile: [PATH, DATA, VALUE, VALUE], close: [VALUE], read: [VALUE, VALUE, POSITION], write: [VALUE, DATA, POSITION],
  fstat: [VALUE, STAT_OPTIONS], ftruncate: [VALUE, VALUE], fsync: [VALUE], fdatasync: [VALUE], fchmod: [VALUE, VALUE],
  fchown: [VALUE, VALUE, VALUE], futimes: [VALUE, VALUE, VALUE]
};
// op, args -> the arguments, or throws EINVAL, named by the call
// as the operation's own answers name it (CAP_PATHS' first row; a
// descriptor's call by its own name)
function shaped(op, args) {
  const a = args == null ? [] : args;
  const shape = Object.hasOwn(SHAPES, op) ? SHAPES[op] : null;
  const syscall = Object.hasOwn(CAP_PATHS, op) ? CAP_PATHS[op][0][1] : (op === 'futimes' ? 'futime' : op);
  if (shape == null || !Array.isArray(a) || a.length > shape.length) throw nodeError('EINVAL', syscall);
  for (let i = 0; i < shape.length; i++) {
    if (!shape[i](a[i])) throw nodeError('EINVAL', syscall);
  }
  return a;
}

const ANCESTOR_STATS = {dev: 0, ino: 0, mode: 0o040555, nlink: 1, uid: 0, gid: 0, rdev: 0, size: 0, blksize: 4096, blocks: 0,
  atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0};
const STAT_KEYS = ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks', 'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs'];
// (an ancestor's, as a bigint stat gives it: every field a bigint, the
// nanosecond times too -- the final pass on the sandbox, A8)
const ANCESTOR_STATS_BIG = Object.assign(Object.fromEntries(STAT_KEYS.map((k) => [k, BigInt(ANCESTOR_STATS[k])])),
  {atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n, birthtimeNs: 0n});
const ancestorStats = (big) => statsOut(big ? ANCESTOR_STATS_BIG : ANCESTOR_STATS, big);

function statsOut(st, bigint) {
  const f = {};
  STAT_KEYS.forEach((k) => { f[k] = st[k]; });
  if (bigint) ['atimeNs', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].forEach((k) => { f[k] = st[k]; });
  return {kind: 'stats', bigint: bigint === true, fields: f};
}

function direntType(d) {
  if (d.isFile()) return 'file';
  if (d.isDirectory()) return 'dir';
  if (d.isSymbolicLink()) return 'symlink';
  return 'other';
}

// Node's string flags (lib/internal/fs/utils.js stringToFlags), as a table.
const FLAG_TABLE = {
  r: 'O_RDONLY', rs: 'O_RDONLY|O_SYNC', sr: 'O_RDONLY|O_SYNC', 'r+': 'O_RDWR', 'rs+': 'O_RDWR|O_SYNC', 'sr+': 'O_RDWR|O_SYNC',
  w: 'O_TRUNC|O_CREAT|O_WRONLY', wx: 'O_TRUNC|O_CREAT|O_WRONLY|O_EXCL', xw: 'O_TRUNC|O_CREAT|O_WRONLY|O_EXCL',
  'w+': 'O_TRUNC|O_CREAT|O_RDWR', 'wx+': 'O_TRUNC|O_CREAT|O_RDWR|O_EXCL', 'xw+': 'O_TRUNC|O_CREAT|O_RDWR|O_EXCL',
  a: 'O_APPEND|O_CREAT|O_WRONLY', ax: 'O_APPEND|O_CREAT|O_WRONLY|O_EXCL', xa: 'O_APPEND|O_CREAT|O_WRONLY|O_EXCL',
  as: 'O_APPEND|O_CREAT|O_WRONLY|O_SYNC', sa: 'O_APPEND|O_CREAT|O_WRONLY|O_SYNC',
  'a+': 'O_APPEND|O_CREAT|O_RDWR', 'ax+': 'O_APPEND|O_CREAT|O_RDWR|O_EXCL', 'xa+': 'O_APPEND|O_CREAT|O_RDWR|O_EXCL',
  'as+': 'O_APPEND|O_CREAT|O_RDWR|O_SYNC', 'sa+': 'O_APPEND|O_CREAT|O_RDWR|O_SYNC'
};

// A numeric flags value holds only the bits
// a string flag maps to (FLAG_TABLE: access mode, O_CREAT, O_EXCL, O_TRUNC,
// O_APPEND, O_SYNC, O_DSYNC), the module's own O_NOFOLLOW, and the POSIX
// bits that change only how an open reads or waits (O_NONBLOCK, O_DIRECTORY,
// O_NOATIME, O_NOCTTY, O_DIRECT; Windows' UV_FS_O_FILEMAP, a read through a
// file mapping), by the platform's own constants -- a
// platform without one has no bit for it; any other is EINVAL, reported as
// `flags`. Windows maps other bits to what POSIX bits can't judge -- 0x40 to
// delete-on-close, 0x10000000 to an exclusive lock -- so judged as a read, a
// 0x40 open deleted the file. (macOS' O_SYMLINK, opening a link itself, and
// Linux's O_TMPFILE bit are not on the list.) O_DIRECTORY with O_CREAT is
// EINVAL too, as Linux 6.4 and later answer it: an older kernel made a plain
// file and then failed ENOTDIR, a new entry its caller never counted.
const ALLOWED_FLAGS = ['O_RDONLY', 'O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_EXCL', 'O_TRUNC', 'O_APPEND', 'O_SYNC', 'O_DSYNC', 'O_NOFOLLOW',
  'O_NONBLOCK', 'O_DIRECTORY', 'O_NOATIME', 'O_NOCTTY', 'O_DIRECT', 'UV_FS_O_FILEMAP'];
function flagsAllowed(n, constants) {
  if (!Number.isInteger(n) || n < 0 || n > 0x7fffffff) return false;
  const mask = ALLOWED_FLAGS.reduce((m, k) => (typeof(constants[k]) === 'number' ? m | constants[k] : m), 0);
  if (typeof(constants.O_DIRECTORY) === 'number' && (n & constants.O_DIRECTORY) !== 0 && (n & constants.O_CREAT) !== 0) return false;
  return (n & ~mask) === 0;
}

// An open's flags as a number, or null where they are none an open takes (a
// string flag not in FLAG_TABLE, a number with a bit not allowed above).
function flagsValue(flags) {
  if (typeof(flags) === 'number') return flagsAllowed(flags, fs.constants) ? flags : null;
  // (the table's own names only: 'constructor' is no flag)
  const name = flags == null ? 'r' : String(flags);
  const spec = Object.hasOwn(FLAG_TABLE, name) ? FLAG_TABLE[name] : null;
  return spec == null ? null : spec.split('|').reduce((n, k) => n | fs.constants[k], 0);
}

// What an open's flags ask, for its lock: flags it can't take lock as a
// creating write (the safe side), and are refused in the open itself.
function openFlags(flags) {
  return flagBits(flagsValue(flags));
}
function flagBits(n) {
  if (n == null) return {writes: true, creates: true};
  const c = fs.constants;
  return {
    writes: (n & (c.O_WRONLY | c.O_RDWR | c.O_CREAT | c.O_TRUNC | c.O_APPEND)) !== 0,
    creates: (n & (c.O_CREAT | c.O_TRUNC | c.O_EXCL)) !== 0
  };
}

// How many times an operation takes its roots' locks again when the
// registrations moved while it waited, before it gives up (EIO)
const LOCK_TRIES = 3;

class FsBroker {
  constructor(opts) {
    this.name = opts.name;
    this.mode = opts.mode;
    // (a broker whose /data ends with its worker: a per-session worker's,
    // removed when the session ends, and a validation's, removed when it
    // ends)
    this.dataEnds = opts.dataEnds === true;
    this.ns = opts.namespace;
    this.cwd = opts.cwd || '/';
    this.reportFn = opts.report || (() => {});
    this.enforce = (opts.mode === 'enforce');
    // (--hardened: under audit too, a write whose file can't be told from
    // the one checked is refused, as enforce refuses it -- the maintainer's
    // decision; verifyOpened)
    this.hardened = (opts.hardened === true);
    this.hooks = opts.hooks || {};
    // () -> the denied Redis socket paths, or none (connectTarget)
    this.deniedSockets = (typeof(opts.deniedSockets) === 'function') ? opts.deniedSockets : () => [];
    // fd -> the file a module's connect was checked against, held until
    // the connect is made (connectTarget, connectDone; closed by closeAll)
    this.pins = new Map();
    // The disk quota for /data and /tmp (lib/fs-broker/quota.js); null when
    // not counted (--moduleSandbox off, or no limits).
    this.quota = opts.quota || null;
    // The always-denied files (lib/fs-broker/denied.js): null under off.
    this.denied = opts.denied || null;
    // The module's own package.json (a DeniedSet of one), refused to every
    // write in audit and enforce: its declarations (R2-1 Task 4). null under off.
    this.ownManifest = opts.ownManifest || null;
    // The pin records' directory, every module's, refused to every write in
    // audit and enforce (lib/manifest-pins.js). null under off.
    // The host's path rules for these guards: the namespace's platform
    // (issue #40), and one map of the looks on the protected places' ways
    // for all of this broker's guards (denied.js wayLook).
    const rules = {platform: this.ns.platform, looks: new Map()};
    this.deniedWrites = (opts.pinsDir != null) ? new (require('./denied').DeniedTree)(opts.pinsDir, rules) : null;
    // The protected paths (lib/fs-broker/index.js protectedPaths: the
    // install, every module's code and data, the local store, the auth and
    // device config, the policy, the remote credentials file, ch-local's
    // home; #253 and its follow-up):
    // every path in each refused, reads and writes, in audit and enforce, but
    // those in the module's own base roots (its /app, /data and /tmp, which
    // the runtime gives it). Only those three, by the real paths fixed when
    // the namespace was prepared and never re-read: a declared root, or one
    // swapped later for a link, is never the module's own here (#253's
    // security review, F1). null under off.
    const {DeniedTree, TopLevelNames, hostRules, OWN_FILES} = require('./denied');
    this.deniedTrees = (Array.isArray(opts.deniedTrees) && opts.deniedTrees.length > 0) ? opts.deniedTrees.map((d) => new DeniedTree(d, rules)) : null;
    this.homeRules = hostRules(rules);
    // the install's top-level dot entries and auth.json, refused even under
    // the module's own roots (#260's review). null under off.
    const authKey = this.homeRules.protectKey('auth.json');
    this.installSecrets = (opts.installSecrets != null)
      ? new TopLevelNames(opts.installSecrets, (name) => name.startsWith('.') || this.homeRules.protectKey(name) === authKey, rules) : null;
    this.ownRootKeys = (this.deniedTrees != null)
      ? this.ns.roots.filter((r) => r.name === 'app' || r.name === 'data' || r.name === 'tmp').map((r) => this.homeRules.key(r.real)) : [];
    // Every directory above the records, the identity secret and the
    // manifest, refused to every write in audit and enforce (#151's final
    // check): none can be renamed away and back. null under off.
    const guarded = [].concat(this.ownManifest != null ? this.ownManifest.paths : [], opts.pinsDir != null ? [opts.pinsDir] : [],
      // a path in ch-local's home, so the home itself and every directory
      // above it are guarded
      // a path in each protected directory, so it and every directory above
      // it are guarded (a protected file guards its own directory up)
      this.deniedTrees != null ? opts.deniedTrees.map((d) => (this.ns.hostPath || posix).join(d, '.guarded')) : [],
      this.denied != null ? this.denied.paths.filter((p) => OWN_FILES.includes((this.ns.hostPath || posix).basename(p))) : []);
    this.ancestors = (guarded.length > 0) ? new (require('./denied').AncestorGuard)(guarded, rules) : null;
    this.inFlight = 0;
    this.idleWaiters = [];
    this.rpCache = new Map();   // directory host path -> {real, at} (cachedRealpath)
    // (the caches' clock, and the one a pin's age is read by: monotonic, so
    // a wall clock set back never keeps an entry past its second; or a
    // test's own)
    this.now = (typeof(opts.now) === 'function') ? opts.now : () => Number(process.hrtime.bigint() / 1000000n);
    this.walkCache = new Map(); // root and folder below it -> {at: failsWhere's answer, time} (cachedWalk)
    this.innerOf = new Map();   // root -> the roots declared inside it, nearest first (innerRoots)
    this.schedule = opts.schedule || ((fn) => fn());
    // (a folder's volume, as the Windows link walk asks it: winLinkTarget; a
    // test sets its own here)
    this.volumeOf = volumeOf;
    this.maxEntries = opts.maxEntries || 100000;
    this.lock = new RwLock();
    // The roots' locks this broker shares with every other over the same
    // folders (lib/fs-broker/root-locks.js; createForWorker passes the
    // process's one set; a broker made without it has a set of its own).
    // Its declared roots registered until it closes (root-locks.js: /app is
    // every module's code, a protected path, never declared; /data and /tmp
    // are no other worker's); the keys it takes -- every registered one that
    // overlaps any of them -- worked out again when the set's registrations
    // moved; the changes it has seen under each (its real-path caches
    // dropped when one moved).
    // A key is taken alone only by an operation that changes a name, and
    // only where it overlaps a root this broker can write: one it can only
    // read it never changes. (Registered last, below, once nothing here can
    // throw.)
    this.rootLocks = opts.rootLocks || new RootLocks(this.ns.platform);
    const lockRoots = this.ns.roots.filter((r) => r.name === 'declared');
    // (each root by its real path, as given, and placed: one not there yet
    // by the folder it will be made in, root-locks.js placedReal; only when
    // the namespace's paths are in the host's own form, which a test's
    // emulated platform's are not)
    const native = (this.ns.platform === 'win32') === (process.platform === 'win32');
    const placed = (r) => (native && typeof(r.host) === 'string' && r.host !== '' ? placedReal(r.host) : null);
    const spellingsOf = (roots) => roots.reduce((all, r) => all.concat([r.real, r.host, placed(r)]), []);
    this.lockSpellings = spellingsOf(lockRoots);
    this.writeSpellings = spellingsOf(lockRoots.filter((r) => r.writable === true));
    this.lockKeys = [];
    this.writeKeys = new Set();
    this.lockVersion = -1;
    this.seenGens = new Map();
    // (a key lost since the caches were last dropped: they are dropped at
    // the next operation)
    this.lockLost = false;
    this.fds = new Map();
    this.nextFd = 3;
    // a counted file's size changes in flight, by its identity
    this.sizeChanges = new Map();
    // (descriptors a close took out of fds, until their queued calls end:
    // a removal still marks them, a directory's walk still watches them)
    this.draining = new Set();
    // the directory removals in flight in a counted root, each from before
    // its measure until after its give-back and its marks (see removing())
    this.dirRemovals = {active: 0, gen: 0};
    // (the reports made, each once; and each kind's budget, so one kind
    // can't hide another's: lib/sandbox-report-kinds.js)
    this.reported = new Set();
    this.reportBudget = reportKinds.budget();
    // (the lines told once: tellOnce)
    this.told = new Map();
    // (the volumes an untold write was reported on: one report each)
    this.untoldVolumes = new Set();
    this.closed = false;
    // (the runtime process's held names, every live broker's: pin-registry.js; none
    // given, this broker's own alone)
    this.pinRegistry = opts.pinRegistry || null;
    if (this.pinRegistry != null) this.pinRegistry.add(this, this.ns.pinned);
    // (the root-lock holds taken and not yet let go: a closed broker stays
    // registered until they are, root-locks.js)
    this.rootHolds = 0;
    this.unregisterRoots = this.rootLocks.register(lockRoots.map((r) => ({real: r.real, host: r.host, placed: placed(r), writable: r.writable === true})));
  }

  report(rule, target) {
    if (this.mode === 'off') return;
    // (a target cut to 4,096 UTF-16 units, so what is kept and logged is
    // bounded)
    target = cutAt(String(target), REPORT_TARGET_MAX);
    const key = `${rule}\0${target}`;
    if (this.reported.has(key)) return;
    const said = this.reportBudget.take(reportKinds.kindOf(rule), target);
    if (said === true) {
      this.reported.add(key);
      return this.reportFn(rule, target);
    }
    if (said != null) this.reportFn(reportKinds.NOT_SHOWN, said.latest, said);
  }

  // (what wasn't shown since the last 'not-shown' report, said as the
  // broker closes)
  sayNotShown() {
    if (this.mode === 'off') return;
    const left = this.reportBudget.pending();
    for (let i = 0; i < left.length; i++) {
      try { this.reportFn(reportKinds.NOT_SHOWN, left[i].latest, left[i]); } catch (_) { /* (the operator not told: the close goes on) */ }
    }
  }

  // Every operation is counted while it runs, so idle() can tell the
  // lifecycle lock when a broker whose worker is gone has finished
  // (lib/module-lifecycle.js; spec section 3, "Worker end").
  // (signal: an AbortSignal, or none -- aborted, a call still waiting for
  // a lock gives up, ETIMEDOUT, and never runs: lib/fs-broker/server.js, at
  // its deadline)
  async handle(op, args, signal) {
    this.inFlight++;
    try {
      return await this.handleOne(op, args, signal);
    } catch (e) {
      throw this.answerOf(e, op);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) this.idleWaiters.splice(0).forEach((resolve) => resolve());
    }
  }

  idle() {
    return this.inFlight === 0 ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // Whether what taken holds -- taken over keys and writeKeys, as this call
  // worked them out -- still covers this broker's keys after the
  // registrations moved (root-locks.js stillHolds; its write keys too)
  stillHeld(taken, keys, writeKeys) {
    if (!this.rootLocks.stillHolds(taken, keys, this.lockSpellings)) return false;
    const writes = this.rootLocks.keysOver(this.writeSpellings);
    return writes.length === writeKeys.size && writes.every((k) => writeKeys.has(k));
  }

  // The roots' locks, taken and let go, counted: the last let go after this
  // broker closed ends its registration
  async takeRoots(keys, alone, signal) {
    const taken = await this.rootLocks.acquire(keys, alone, signal);
    this.rootHolds++;
    return taken;
  }

  giveRoots(taken, ran) {
    this.rootLocks.release(taken, ran);
    this.rootHolds--;
    if (this.closed && this.rootHolds === 0) this.unregisterRoots();
  }

  async handleOne(op, args, signal) {
    if (typeof(op) !== 'string') throw nodeError('EINVAL', 'call');
    const spec = Object.hasOwn(OPS, op) ? OPS[op] : null;
    if (spec == null) throw nodeError('EINVAL', op);
    if (this.closed) throw nodeError('EIO', op);
    // (by shape first, before any argument is used: SHAPES)
    const a = shaped(op, args);
    // (every path the call names held to the caps before any is placed:
    // namespace tooLong)
    this.capPaths(op, a);
    const mode = (typeof(spec.lock) === 'function') ? spec.lock(a) : spec.lock;
    const timedOut = () => signal != null && signal.aborted;
    // (a call still queued for the scheduler when its deadline passed --
    // already answered ETIMEDOUT -- or when its broker closed, never runs)
    if (mode === 'none') {
      return this.schedule(() => {
        if (timedOut()) throw nodeError('ETIMEDOUT', op);
        // (closed while it was queued: its worker ended -- one answer, as
        // for a call that holds locks)
        if (this.closed) throw nodeError('EIO', op);
        return spec.run.call(this, a);
      });
    }
    const exclusive = (mode === 'exclusive');
    // (the roots' locks first, in their one order, then this broker's own:
    // held from the check through the act, against every broker over an
    // overlapping folder. Registrations that moved while it waited so that
    // its own keys changed, or a key it counted on became shared, may have
    // made a key it should hold: it lets go and takes them again, as worked
    // out now -- a few times, then gives up, EIO, rather than loop. Any
    // other worker's start or end changes nothing for it. The keys, and the
    // version they were worked out at, are this call's own: a sibling call
    // working them out again meanwhile never lets it through with the keys
    // it took before. A wait given up, its signal aborted -- or its signal
    // aborted by the time it holds them, or by the time the scheduler runs
    // it, its call already answered: ETIMEDOUT, holding nothing, never run)
    let held = null;
    for (let tries = 0; held == null; tries++) {
      // (closed meanwhile -- its worker ended: it takes nothing again)
      if (this.closed || tries === LOCK_TRIES) throw nodeError('EIO', op);
      if (this.lockVersion !== this.rootLocks.version) {
        const version = this.rootLocks.version;
        const keys = this.rootLocks.keysOver(this.lockSpellings);
        if (this.lockKeys.some((k) => !keys.includes(k))) this.lockLost = true;
        this.lockKeys = keys;
        this.writeKeys = new Set(this.rootLocks.keysOver(this.writeSpellings));
        this.lockVersion = version;
      }
      const version = this.lockVersion;
      const keys = this.lockKeys;
      const writeKeys = this.writeKeys;
      const taken = await this.takeRoots(keys, exclusive ? writeKeys : null, signal);
      if (taken.cut || timedOut()) {
        this.giveRoots(taken, false);
        throw nodeError('ETIMEDOUT', op);
      }
      try {
        await this.lock.acquire(exclusive, signal);
      } catch (e) {
        this.giveRoots(taken, false);
        throw (e != null && e.code === 'ECANCELED') ? nodeError('ETIMEDOUT', op) : e;
      }
      if (timedOut()) {
        this.lock.release(exclusive);
        this.giveRoots(taken, false);
        throw nodeError('ETIMEDOUT', op);
      }
      if (this.rootLocks.version === version || this.stillHeld(taken, keys, writeKeys)) {
        // (still covering the keys as they are now: this broker's, at now's
        // version)
        if (this.rootLocks.version !== version) {
          this.lockKeys = keys;
          this.writeKeys = writeKeys;
          this.lockVersion = this.rootLocks.version;
        }
        held = taken;
      } else {
        this.lock.release(exclusive);
        this.giveRoots(taken, false);
      }
    }
    // (closed while it waited -- its worker ended: it never runs)
    if (this.closed) {
      this.lock.release(exclusive);
      this.giveRoots(held, false);
      throw nodeError('EIO', op);
    }
    // A mutation can change any directory's real path: start it with an empty
    // cache. Shared operations that filled it have released their locks. And
    // one another broker made under these roots since this one last looked
    // (a lock's last change moved, or a key was lost, its last other broker
    // closed) the same.
    const moved = this.rootLocks.changed(held, this.seenGens);
    if (moved || this.lockLost || exclusive) {
      this.lockLost = false;
      this.rpCache.clear();
      this.walkCache.clear();
    }
    let ran = false;
    try {
      return await this.schedule(() => {
        if (timedOut()) throw nodeError('ETIMEDOUT', op);
        // (closed while it was queued: its worker ended, so it never runs)
        if (this.closed) throw nodeError('EIO', op);
        ran = true;
        return spec.run.call(this, a);
      });
    } finally {
      this.lock.release(exclusive);
      this.giveRoots(held, ran);
    }
  }

  // A path in the module's own roots naming an NTFS stream, on Windows:
  // reported; under enforce answered as if nothing were there (place)
  streamCheck(res, refuse) {
    if (this.ns.win32 && res.kind === 'root' && OWN_ROOTS.has(res.root.name) && hasStream(res.virtual)) {
      this.report('win-stream', res.virtual);
      if (this.enforce) {
        const e = refuse('ENOENT');
        e.winStream = true;
        throw e;
      }
    }
  }

  // Place one path argument for an operation that wants 'r' or 'w'.
  // Returns {res, host, virtual, root, ident} or throws the module-facing error.
  async place(p, want, syscall, follow, src, entryGuards) {
    const res = this.ns.resolve(p, this.cwd);
    const v = res.virtual;
    // (src: a copy's source, placing its destination: a refusal there names
    // both, the source as its path, as the copy's own errors and its
    // destination's link checks do -- one shape whatever the refusal)
    const refuse = (code) => (src != null ? nodeError(code, syscall, src, v) : nodeError(code, syscall, v));
    // A path past 32,767 UTF-16 units or a name past 255 (namespace.js
    // tooLong): the system's answer, by its text, in every mode, before any
    // check.
    if (res.kind === 'too-long') {
      throw src != null ? nodeError('ENAMETOOLONG', syscall, cutAt(src, REPORT_TARGET_MAX), cutAt(v, REPORT_TARGET_MAX))
        : nodeError('ENAMETOOLONG', syscall, cutAt(v, REPORT_TARGET_MAX));
    }
    // Windows: a namespace path still holding a "\" (lib/fs-broker/
    // namespace.js), in every mode.
    if (res.kind === 'refused') {
      this.report('denied', v);
      throw refuse('EACCES');
    }
    // Windows: a path in the module's own roots (/app, /data, /tmp: not a
    // declared root, the operator's) with a ":" in a segment names an NTFS
    // stream (note:alt, note::$DATA). Its bytes escape the quota's walk at a
    // spawn (lstat and readdir see main streams only), so a module could
    // fill the disk past its limit across restarts: under enforce it answers
    // as if nothing were there, before the host is touched; audit reports
    // it and lets it through; off decides nothing about files. (No Windows
    // file name holds a ":" otherwise; a mkdtemp prefix with one would make
    // a stream too.)
    this.streamCheck(res, refuse);
    // A write to the module's own package.json, by its /app path or by its
    // host path, linked or not, or to anything in the pin records' directory,
    // is refused EACCES and recorded as a denial (R2-1 Task 4): decided below
    // on the real location and identity the path resolves to, which a path in
    // a root already has from checkHost.
    // (entryGuards: the caller judges the write guards itself, on the entry it
    // makes in this folder -- mkdtemp -- not on the folder)
    const guardWrites = (want === 'w' && entryGuards !== true && (this.ownManifest != null || this.deniedWrites != null || this.ancestors != null));
    if (res.kind === 'ancestor') {
      if (!this.enforce) {
        // under audit an ancestor of a root passes through, but not one in a
        // protected path (ch-local's home, --moduleDataPath: a listing of
        // every module's), #253
        if ((this.deniedTrees != null || this.installSecrets != null) && await this.inDeniedTree(v)) {
          this.report('denied', v);
          throw refuse('EACCES');
        }
        // under audit no write leaves the module's own area (maintainer's
        // decision, 2026-11-15)
        if (this.mode === 'audit' && want === 'w') {
          this.report('denied', v);
          throw refuse('EACCES');
        }
        const at = guardWrites ? await this.outsideIdentity(v, follow !== false) : null;
        if (at != null && await this.writeDenied(at.loc, at.ident, at.real)) {
          this.report('denied', v);
          throw refuse('EACCES');
        }
        return {res: {kind: 'outside', virtual: v, host: v}, host: v, virtual: v};
      }
      if (want === 'w') throw refuse('EROFS');
      return {res, host: null, virtual: v};
    }
    if (res.kind === 'outside') {
      // The always-denied set and the module's own package.json first, in
      // audit and enforce: the path is resolved on the host (realpath, then
      // lstat), the one cost an outside access pays under audit, where it is
      // otherwise passed through. Denied is EACCES, ahead of the ENOENT
      // enforce gives an outside path: these files' existence is no secret.
      if (this.denied != null || this.deniedTrees != null || this.installSecrets != null || guardWrites) {
        // (enforce: by the path's text alone, never the host, so the answer
        // is the same whatever is there; its "..", doubled separators and
        // missing drive resolved as text, by the host's path rules -- and
        // the protected places compared with it by their keys alone, their
        // identities never looked for at it: byText)
        const at = this.enforce ? {loc: (this.ns.hostPath || posix).resolve(v), real: null, ident: null} : await this.outsideIdentity(v, follow !== false);
        const memo = new Map();
        // (audit: located by its nearest folder that is there; one the walk
        // can't tell where it leads is refused: closed, locateOutside)
        if (at.closed === true || (this.denied != null && (await this.denied.matches(at.loc, at.ident, memo) || (at.real != null && await this.denied.matches(at.real, at.ident, memo)))) ||
            await this.inDeniedTree(at.loc, at.real, memo, this.enforce) ||
            (guardWrites && await this.writeDenied(at.loc, at.ident, at.real, memo, this.enforce))) {
          this.report('denied', v);
          throw refuse('EACCES');
        }
      }
      // under audit a module reads outside its namespace (logged) but writes
      // nothing there: no write leaves its own area (maintainer's decision,
      // 2026-11-15)
      if (this.mode === 'audit' && want === 'w') {
        this.report('denied', v);
        throw refuse('EACCES');
      }
      this.report('outside', v);
      if (this.enforce) throw refuse('ENOENT');
      return {res, host: v, virtual: v};
    }
    const placed = {res, host: res.host, virtual: v, root: res.root, ident: null, src};
    // --moduleSandbox off decides nothing about files, so it skips the host
    // checks (plan 5 Task 4b, A): the root is the one the virtual path names.
    // The link rules, EXDEV, EBUSY on roots and the special-file check use
    // virtual paths, placed.root or the opened descriptor, and still run (the
    // symlink rule also walks its target on the host: symlinkLandsInRoot).
    if (this.mode === 'off') {
      if (this.hooks.afterCheck) await this.hooks.afterCheck(syscall, res.host);
      return placed;
    }
    const chk = await this.checkHost(placed, syscall, follow !== false);
    // (a path answered as outside in a root out of place -- one swapped for
    // a link since -- is judged as any path outside is, the denied set
    // ahead of outside (EACCES, its existence no secret), on where the root
    // itself now is, read from the text of its own link chain
    // (swappedRootLands), the same for every path under it: never on what
    // is below it, so the answer can't tell what is there, nor on a ".."
    // past a name outside. Under audit the landing's real path is a second
    // name for it (a long name on Windows, as outsideIdentity gives one): a
    // look that can only add a refusal)
    if (chk.escape === true && chk.unresolved === true && (this.deniedTrees != null || this.installSecrets != null) &&
        (await this.rootPlace(res.root)) === 'out') {
      const lands = await this.swappedRootLands(res.root);
      if (lands != null && await this.inDeniedTree(lands, this.enforce ? null : await fsp.realpath(lands).catch(() => null), undefined, this.enforce)) {
        this.report('denied', v);
        throw refuse('EACCES');
      }
    }
    // A denied file reached from inside the namespace -- a symlink in /tmp,
    // a hard link in a declared directory -- is EACCES too, decided on the
    // real location and identity checkHost already resolved (none for one
    // that failed to resolve outside: unresolved).
    // (enforce: a path that leads out of its root answers as outside, one
    // answer whatever is where it leads)
    if (chk.escape === true && this.enforce) {
      this.report('escape', v);
      throw refuse('ENOENT');
    }
    const memo = new Map();
    if (chk.unresolved !== true && ((this.denied != null && await this.denied.matches(chk.loc, chk.ident, memo)) ||
        await this.inDeniedTree(chk.loc, null, memo) ||
        (guardWrites && await this.writeDenied(chk.loc, chk.ident, null, memo)))) {
      this.report('denied', v);
      throw refuse('EACCES');
    }
    // (audit: a path that leads out of its root and fails on the way is
    // located as an outside path is, by its nearest folder that is there
    // (locateOutside), and judged against the denied set there: never by
    // whether its last names are there. One the walk can't tell where it
    // leads is refused: closed, as is a link whose text takes a ".." past a
    // name outside (dotDotOutside), never walked. A root whose held way
    // moved is answered without a look: unlooked)
    if (chk.escape === true && chk.unresolved === true && chk.unlooked !== true &&
        (this.denied != null || this.deniedTrees != null || this.installSecrets != null)) {
      const at = chk.closed === true ? {closed: true} : await this.outsideIdentity(placed.host, follow !== false);
      if (at.closed === true || (this.denied != null && (await this.denied.matches(at.loc, at.ident, memo) || (at.real != null && await this.denied.matches(at.real, at.ident, memo)))) ||
          await this.inDeniedTree(at.loc, at.real, memo)) {
        this.report('denied', v);
        throw refuse('EACCES');
      }
    }
    if (chk.escape) {
      this.report('escape', v);
      // a path in a root that really leads outside it: under audit read
      // (logged), never written
      if (this.mode === 'audit' && want === 'w') {
        this.report('denied', v);
        throw refuse('EACCES');
      }
      // (one that failed to resolve: the errno the system gives the read
      // (lookErrno), never the call itself, which had no real location to
      // judge against the denied set. A hard link's source is the module's
      // own area under audit too, as the link handler rules for one that
      // leads outside: EACCES, denied)
      if (chk.unresolved === true) {
        if (syscall === 'link') {
          this.report('denied', v);
          throw refuse('EACCES');
        }
        throw refuse(chk.said === true ? chk.code : await this.lookErrno(placed.res, syscall, follow !== false, chk.code));
      }
      placed.escaped = true;
    } else {
      placed.root = chk.root;
      placed.ident = chk.ident;
      placed.real = chk.loc;
      // (a path at a root's real path, by whatever name -- its real path
      // through a root holding it, a link, another case: the root itself,
      // rootAt)
      if (chk.itself === true) placed.rootItself = true;
    }
    // (F5) a write at a dangling link in a root it can't write answers as a
    // write at a link that leaves the root does (ENOENT, under enforce),
    // never EROFS: which of the two it got told whether the target exists
    if (want === 'w' && !placed.root.writable && this.enforce && placed.ident != null && placed.ident.link === true) {
      this.report('link-dangling', `ENOENT ${v}`);
      throw refuse('ENOENT');
    }
    if (want === 'w' && !placed.root.writable) {
      // under audit too: the module's own area for writes is its /data, its
      // /tmp and what it declared rw, never /app or a path declared r
      if (this.mode === 'audit') {
        this.report('denied', v);
        throw refuse('EACCES');
      }
      this.report('readonly', v);
      if (this.enforce) throw refuse('EROFS');
    }
    if (this.hooks.afterCheck) await this.hooks.afterCheck(syscall, res.host);
    return placed;
  }

  // The real path of a directory, cached (plan 5 Task 4b, C). Safe because:
  // every exclusive (mutating) operation clears the cache before it runs, so
  // the module cannot change its own tree under a stale entry; an entry
  // expires after 1000 ms, bounding how long a host process's change, or
  // another countinghouse process's, goes unseen (the documented host race;
  // another worker of this process changing a shared declared folder drops
  // this cache: root-locks.js, the change counts; and a module can only make
  // symlinks with a relative target and no
  // "..", decided on where they really lead (symlinkLandsInRoot), so a link it
  // makes cannot lead outside the declared path, before or after a rename,
  // and neither can a stale entry); only
  // directories are cached, never the file a call names; and under enforce
  // verifyOpened still checks every opened descriptor against its real
  // location (under audit every one that writes), so an open cannot land
  // outside through a stale entry.
  async cachedRealpath(dir) {
    const now = this.now();
    const hit = this.rpCache.get(dir);
    if (hit != null && now - hit.at < RP_CACHE_MS) return hit.real;
    const real = await fsp.realpath(dir);
    if (this.rpCache.size >= RP_CACHE_MAX) this.rpCache.delete(this.rpCache.keys().next().value);
    this.rpCache.set(dir, {real: real, at: now});
    return real;
  }

  // Where the object the operation acts on really is, and which root holds
  // it. Following ops resolve the leaf; no-follow ops (acting on a link
  // itself) resolve the parent and lstat the leaf. Returns {root, ident},
  // or {escape: true} when the real location is in no root.
  async checkHost(placed, syscall, follow) {
    const res = placed.res;
    const isRootItself = (res.virtual === res.root.vroot);
    // (a root whose held way was moved: outside, its errno the same whatever
    // the way now leads past -- never looked at)
    if (await this.heldWayMoved(res.root)) return {escape: true, unresolved: true, loc: null, ident: null, code: 'ENOENT', said: true, unlooked: true};
    // the host's path rules (path.win32 on Windows; namespace.js hostPath)
    const hp = this.ns.hostPath || posix;
    // Read as bigints, and kept so: dev and ino exact for verifyOpened's
    // comparison with a descriptor's stat (a Windows file index past 2^53
    // loses its low bits as a Number, and two files would compare alike),
    // the exact key and the birthtime for the denied set
    // (lib/fs-broker/denied.js).
    let realLoc = null;
    let ident = null;
    let parentCode = null;
    // (the parent as the fast path saw it: true failed, false resolved,
    // null not looked at)
    let parentSeenFailing = null;
    const viaParent = async() => {
      let parentReal = await this.cachedRealpath(hp.dirname(res.host)).catch((e) => { parentCode = e.code; return null; });
      // (a parent that is the root itself, which Node's permission model
      // refuses to look at: its real path from spawn, where the root is
      // in place -- rootPlace)
      if (parentReal == null && parentCode === REFUSED_BY_NODE && hp.dirname(res.host) === res.root.host && (await this.rootPlace(res.root)) === 'in') parentReal = res.root.real;
      // (a parent that doesn't resolve, ENOENT included, is judged by where
      // it failed: unresolved)
      if (parentReal == null) return false;
      realLoc = hp.join(parentReal, hp.basename(res.host));
      const st = await fsp.lstat(realLoc, BIG).catch(() => null);
      // (a name that is a link the open would follow, dangling now: marked,
      // so an open of it is refused under enforce before it follows
      // (danglingLeaf), and verifyOpened sees only a link that appeared
      // after)
      ident = (st != null && !follow) ? identOf(st) : (st != null && st.isSymbolicLink()) ? {parent: parentReal, link: true} : {parent: parentReal};
      return true;
    };
    // Following a name: the parent's (cached) real path and an lstat of the
    // name give the identity in one pool job when the name is not a link.
    if (follow && !isRootItself) {
      const parentReal = await this.cachedRealpath(hp.dirname(res.host)).catch(() => null);
      parentSeenFailing = (parentReal == null);
      if (parentReal != null) {
        const loc = hp.join(parentReal, hp.basename(res.host));
        const st = await fsp.lstat(loc, BIG).catch((e) => (e.code === 'ENOENT' ? 'missing' : null));
        if (st === 'missing') {
          realLoc = loc;
          ident = {parent: parentReal};
        } else if (st != null && !st.isSymbolicLink()) {
          realLoc = loc;
          // (plain: no link at the name, so the open passes O_NOFOLLOW --
          // openNoting)
          ident = Object.assign(identOf(st), {plain: true});
        }
      }
    }
    if (realLoc != null) {
      // resolved above
    } else if (follow || isRootItself) {
      try {
        realLoc = await fsp.realpath(res.host);
        // (lstat: a link that appeared at the resolved path since -- a race
        // -- is never the file judged)
        const st = await fsp.lstat(realLoc, BIG);
        if (st.isSymbolicLink()) {
          this.report('link-appeared', placed.virtual);
          throw Object.assign(nodeError('ENOENT', syscall, placed.virtual), {linkAppeared: true});
        }
        // (resolved: the name reached through realpath -- a link the check
        // followed and approved, maybe -- opened at this real path, so the
        // link is never followed at open; openNoting)
        ident = Object.assign(identOf(st), {resolved: true});
      } catch (e) {
        // (a link that appeared is refused, never taken for a missing name)
        if (e.linkAppeared === true) throw e;
        // (mkdtemp's folder, a root itself that Node's permission model
        // refuses to look at -- nodejs/node#66812: the parent of the entry
        // made, taken by its real path from spawn where it is in place, as
        // viaParent takes such a parent)
        if (syscall === 'mkdtemp' && isRootItself && e.code === REFUSED_BY_NODE && (await this.rootPlace(res.root)) === 'in') {
          realLoc = res.root.real;
          ident = null;
        } else if (e.code !== 'ENOENT') {
          return this.unresolved(placed, syscall, follow, e.code, isRootItself ? false : parentSeenFailing);
        } else if (!(await viaParent())) return this.unresolved(placed, syscall, follow, parentCode, true);
      }
    } else if (!(await viaParent())) {
      return this.unresolved(placed, syscall, follow, parentCode, true);
    }
    // (resolved through a link -- the real location isn't the path's own text
    // in its root -- whose text applies a ".." to a name entered outside
    // every root: outside, as the same path with nothing there answers,
    // whatever is there; dotDotOutside)
    if (realLoc != null && !this.ns.sameReal(realLoc, this.textIn(res)) && (await this.dotDotOutside(placed, !(follow || isRootItself)))) {
      return {escape: true, unresolved: true, loc: null, ident: null, code: 'ENOENT', said: false, closed: true};
    }
    const at = await this.rootAt(realLoc);
    if (at.root == null) return {escape: true, loc: realLoc, ident: ident};
    return {root: at.root, ident: ident, loc: realLoc, itself: at.itself};
  }

  // Where a root swapped for a link lands, by the text of its own link
  // chain: from the top of its real path, each name looked at (lstat) and
  // each link read and followed as its text says. Only where no link on the
  // chain has a ".." -- a ".." applied to a name whose state would decide
  // where it leads, so the answer would tell the module what is there --
  // and every name is there: a link with a "..", a name not there, one that
  // can't be looked at, a link that can't be read, a file with more to
  // come, too many links, or on Windows a target other than a drive's
  // absolute path or a relative one with no ":" gives null, and the caller
  // answers outside, one answer whatever is out there. Its cost is bounded:
  // MAX_HOPS links and CHAIN_NAMES names in all, past either null. A link a
  // module makes lands in its roots (symlinkLandsInRoot), none of them in
  // a denied tree but its own, which aren't denied: a chain it makes, or
  // one it puts in a root's place, answers outside. Only an operator's
  // link can lead into a denied tree, and a rename moves one without
  // changing its target: what the module learns so is what reading that
  // link directly tells it.
  async swappedRootLands(r) {
    return (await this.rootChain(r)).lands;
  }

  // A root out of place whose own way has a ".." link, or can't be read to
  // its end (rootChain's dotDot): the root itself is answered as outside,
  // whatever the ".." passes through -- never by whether it is there, which
  // a look through that ".." would say. (outOfPlace: the caller has found
  // it out of place)
  async rootWayDotDot(root, outOfPlace = false) {
    if (await this.heldWayMoved(root)) return true;
    if (!outOfPlace && (await this.rootPlace(root)) !== 'out') return false;
    return (await this.rootChain(root)).dotDot;
  }

  // The walk swappedRootLands reads a root's own way by: {lands, dotDot}:
  // lands as it says; dotDot where a link on the way has a ".." (on
  // Windows a name of dots and spaces too, which it trims), or the way
  // can't be read to its end: a name that can't be looked at, a link that
  // can't be read, a Windows form other than a drive's absolute path or a
  // relative one, or past its bounds -- a way whose answer the module could
  // learn what is out there by -- before any name past it is looked at. A
  // name not there, or a file with more to come, ends it: {lands: null}.
  async rootChain(r) {
    const hp = this.ns.hostPath || posix;
    const win32 = this.ns.win32 === true;
    const split = (t) => t.split(win32 ? /[\\/]/ : '/').filter((n) => n !== '' && n !== '.');
    // (on Windows a name of dots and spaces other than "." is read as "..")
    const climbs = (n) => n === '..' || (win32 && /^[. ]+$/.test(n));
    let cur = hp.parse(r.real).root;
    const todo = split(r.real.slice(cur.length));
    let hops = 0;
    let names = 0;
    const none = {lands: null, dotDot: false};
    const dotDot = {lands: null, dotDot: true};
    while (todo.length > 0) {
      const c = todo.shift();
      if (climbs(c) || ++names > CHAIN_NAMES) return dotDot;
      const next = hp.join(cur, c);
      const st = await fsp.lstat(next).catch((e) => e);
      if (st instanceof Error) return (st.code === 'ENOENT' || st.code === 'ENOTDIR') ? none : dotDot;
      if (st.isSymbolicLink()) {
        if (++hops > MAX_HOPS) return dotDot;
        let link = await fsp.readlink(next).catch(() => null);
        if (link == null || split(link).some(climbs)) return dotDot;
        // (a drive's absolute path as Node writes one, \\?\C:\...)
        if (win32) link = link.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
        if (hp.isAbsolute(link)) {
          if (win32 && !/^[A-Za-z]:[\\/]/.test(link)) return dotDot;
          cur = hp.parse(link).root;
          todo.unshift(...split(link.slice(cur.length)));
        } else {
          if (win32 && link.includes(':')) return dotDot;
          todo.unshift(...split(link));
        }
        continue;
      }
      if (todo.length > 0 && !st.isDirectory()) return none;
      cur = next;
    }
    return {lands: cur, dotDot: false};
  }

  // A placed path's text in its root: the root's real path and the names
  // below it, as a resolution through no link gives them.
  textIn(res) {
    const hp = this.ns.hostPath || posix;
    const rel = res.virtual === res.root.vroot ? '' : res.virtual.slice(res.root.vroot === '/' ? 1 : res.root.vroot.length + 1);
    return rel === '' ? res.root.real : hp.join(res.root.real, ...rel.split('/'));
  }

  // Under audit, a read whose path failed to resolve outside the roots
  // (place) answers the errno the system gives that read, never looking
  // past the name checkHost's realpath took. A read that follows the path
  // (or a root itself): a stat of the path, the name the check took. One
  // that acts on a link itself, whose check took the folder (viaParent):
  // a stat of the folder first -- one that opens keeps the check's code,
  // so the name under it is never looked at -- and only when the folder
  // fails too, with an errno of the path (PATH_ERRNOS), an lstat of the
  // name, the call's own look, whose walk then fails at the folder or
  // before it; a folder that fails otherwise (busy, an I/O error) keeps the
  // check's code. Only the folder's stat is held to that: it is no look of
  // the read's own, and decides only whether to take one; the read's own
  // look -- the stat of the path, the lstat of the name -- answers what the
  // system gives it, whatever that is. Between the two looks the folder can
  // become one that opens -- a link out re-pointed, by a host process, or
  // an operator's link out the module renames there -- and the lstat then
  // reaches the name under it. That tells the module what a read through
  // that link tells it anyway: under audit such a read runs, reported (the
  // denied set judged first, on where the path's nearest folder that is
  // there leads -- place, locateOutside -- so a denied tree is refused
  // before any look; a folder re-pointed after that is a host process's).
  // The realpath can say otherwise than the call: on Windows a path
  // through a link to itself is ELOOP to a realpath, ENOENT to a stat.
  // The look tells the module nothing the check's realpath wouldn't: it
  // walks the same host name (the namespace's resolve() leaves no "." or
  // ".." in it) no further than the check, and of what it found only
  // whether it failed, and with which errno, is used: one that succeeds
  // keeps the check's code. (On Linux a stat follows a procfs link, such
  // as /proc/self/fd/N, that realpath's walk reads as text; only an
  // operator puts one where a module's path leads.) Its walk is its own,
  // after the check's, so a link the module points elsewhere meanwhile is
  // followed to its new target -- which tells it nothing either: a read
  // through that link pointed there first is answered by the check's
  // realpath of the same target.
  // A realpath's own answer is the check's (it is that look); a look that
  // succeeds now (a race, or a realpath that failed past the walk), or
  // fails with no errno the system knows (Node's permission model refusing
  // it), keeps the check's code. Never asked when the check's code is one
  // said for it (unresolved: said), which tells nothing a look could add to.
  async lookErrno(res, syscall, follow, code) {
    if (syscall === 'realpath') return code;
    const hp = this.ns.hostPath || posix;
    const whole = follow || res.virtual === res.root.vroot;
    const fails = (look, at) => look(at).then(() => null, (x) => x);
    let e = await fails(fsp.stat, whole ? res.host : hp.dirname(res.host));
    if (e != null && !whole) {
      if (!PATH_ERRNOS.has(e.code)) return code;
      e = await fails(fsp.lstat, res.host);
    }
    if (e == null || typeof(e.code) !== 'string' || !Object.prototype.hasOwnProperty.call(os.constants.errno, e.code)) return code;
    return e.code;
  }

  // A resolution that failed -- ENOTDIR through a file, EACCES on a folder
  // that can't be searched, ELOOP, or a missing folder on the way -- tells
  // the module where it failed: the answer is the module's only where the
  // failing component is provably in its roots (failsWhere). There a
  // missing name is the call's own to answer, as ever, and any other errno
  // is the walk's own, with the call's syscall. Anything else answers as a
  // path that leads outside does (place's escape: ENOENT under enforce;
  // under audit a read gets the errno the system gives it -- lookErrno --
  // a write is EACCES), with no real location to judge against the denied
  // set: through a link out, a file, a folder it can't search, a loop or
  // nothing on the way are one answer, in one shape, at the same step of
  // the call.
  // (code: the errno the resolution failed with: audit's answer to a read
  // where its own look can't say otherwise -- place, lookErrno. parentFailed: the folder holding the name failed too, so its
  // walk is the folder's, cached as directory real paths are; a name whose
  // folder resolves is walked whole)
  async unresolved(placed, syscall, follow, code, parentFailed) {
    // (no errno the system knows -- none, or another kind of code: outside,
    // never placed, since only a missing name is. Node's permission model
    // refusing a granted directory itself is walked: never placed either,
    // and a root it refuses is judged in failsWhere)
    // (said: the code is one said for the failure, not the kernel's --
    // audit's read answers it as it is, never a look's: place, lookErrno)
    if (code !== REFUSED_BY_NODE && (typeof(code) !== 'string' || !Object.prototype.hasOwnProperty.call(os.constants.errno, code))) {
      return {escape: true, unresolved: true, loc: null, ident: null, code: 'ENOENT', said: true};
    }
    // (Node's refusal is never an answer -- ENOENT, as for any path
    // outside -- and never placed: only the kernel's ENOENT is)
    const kernel = code;
    const said = code === REFUSED_BY_NODE ? 'ENOENT' : code;
    // (parentFailed: true, the folder holding the name failed to resolve,
    // and its walk is the folder's; else it resolved, or the name is a root
    // itself: the name walked whole)
    const at = parentFailed === true ? await this.cachedWalk(placed) : await this.failsWhere(placed, follow !== false, false);
    if (!at.inside) return {escape: true, unresolved: true, loc: null, ident: null, code: said, said: code === REFUSED_BY_NODE};
    // (a missing name: placed in the root the walk failed in, which a link
    // on the way can make another than the one the virtual path names -- a
    // write through a folder missing past a link into /app is a write in
    // /app, read-only)
    if (at.code === 'ENOENT' && at.settled !== true && kernel === 'ENOENT') return {root: at.root || placed.res.root, ident: null};
    // (nothing on the way fails now -- a race, or a failure no lstat shows:
    // EIO, EMFILE -- or the walk saw a missing part the kernel did not:
    // never taken for a missing name, which has no location to judge. The
    // check's own answer only when it says nothing of a path -- one that
    // does may have failed through a link swapped since for one the walk
    // found inside -- else ENOENT)
    if (at.code === 'ENOENT') {
      const as = (at.settled === true && PATHLESS.has(kernel)) ? kernel : 'ENOENT';
      throw placed.src != null ? nodeError(as, syscall, placed.src, placed.virtual) : nodeError(as, syscall, placed.virtual);
    }
    // (in a copy's shape for its destination, as place's own refusals: src)
    throw placed.src != null ? nodeError(at.code, syscall, placed.src, placed.virtual) : nodeError(at.code, syscall, placed.virtual);
  }

  // Whether a root is where it was resolved at spawn -- 'in', 'missing'
  // or 'out' (failsWhere; checkHost's parent when it is the root itself).
  // A root is walked from, or jumped into, only while it is still at its
  // real path: a declared root inside another can have its parent moved
  // by the module and an operator's link put in its place, and a walk
  // from its old real path would look through that link. A root missing
  // at its own path -- a declared one not there at spawn, a supported
  // case -- whose parent is still where it was written is missing inside
  // it, as the kernel says: mkdir -p makes it, a read-only one refuses.
  // The root and its parent are names the operator gave: looking at them
  // tells the module nothing of what lies outside. Only a missing root
  // whose parent is there: one missing deeper stays outside, since
  // making its parent would be a write outside every root. A root Node's
  // permission model refuses to look at itself -- under --hardened, a
  // granted directory whose name another grant extends, nodejs/node#66812
  // (test/fs-broker/10) -- can't be checked: it is in place only where
  // the module can change neither it nor anything above it, no root it
  // can write holding its parent; else outside.
  // Looking at a root's parent looks outside every root, at a folder the
  // operator named: that tells only whether it is there.
  async rootPlace(r) {
    const hp = this.ns.hostPath || posix;
    if (await this.heldWayMoved(r)) return 'out';
    const got = await fsp.realpath(r.real).catch((e) => e);
    if (got === r.real) return 'in';
    const up = hp.dirname(r.real);
    if (got != null && got.code === REFUSED_BY_NODE) return (up === r.real || !this.underWritableRoot(up)) ? 'in' : 'out';
    const gone = await fsp.lstat(r.real).then(() => false, (e) => e.code === 'ENOENT');
    return (gone && up !== r.real && (await fsp.realpath(up).catch(() => null)) === up) ? 'missing' : 'out';
  }

  // After a call in a declared root that made a name: a mkdir (`folders`;
  // for a recursive one `first` is the first folder it made, as Node gives
  // it), a symlink or a link (`first` the new name). The root still where it
  // was found at start (rootIdMoved), and the root its check found the call
  // in, through a link there, too; and every name made, from `first` down
  // to the one asked for, inside that root's real path -- a folder by its own
  // real path, a link by its folder's. Else the way was led elsewhere around
  // the call: it answers as outside, and the names it made that are there
  // now are named to the operator by where they are, as what may be left
  // there. Nothing is removed: a path can't tell whether the way moved before
  // the call or after it, and a name at the other place may be another's.
  // Where `first` isn't on the way to the one asked for, the one asked for is
  // checked.
  async madeInPlace(p, given, syscall, folders) {
    const root = p.root || p.res.root;
    const hp = this.ns.hostPath || posix;
    // (on Windows Node may give it in its long form, \\?\C:\..., as
    // namespace toVirtual takes it)
    const first = (this.ns.win32 && typeof(given) === 'string' && /^\\\\\?\\[a-zA-Z]:/.test(given)) ? given.slice(4) : given;
    let made = [];
    for (let h = p.host; ; h = hp.dirname(h)) {
      made.push(h);
      if (h === first) break;
      if (h === hp.dirname(h)) { made = []; break; }
    }
    const look = made.length > 0 ? made : [p.host];
    let outside = (await this.rootIdMoved(p.res.root)) || (root !== p.res.root && await this.rootIdMoved(root));
    for (let i = 0; !outside && i < look.length; i++) {
      const h = look[i];
      const real = folders ? await fsp.realpath(h).catch(() => null)
        : await fsp.realpath(hp.dirname(h)).then((d) => hp.join(d, hp.basename(h)), () => null);
      const rel = real == null ? null : hp.relative(root.real, real);
      outside = rel == null || rel === '..' || rel.startsWith(`..${hp.sep}`) || hp.isAbsolute(rel);
    }
    if (!outside) return;
    // (each by where it is now: its folder's real path and its name, as the
    // way to it may move again)
    const left = [];
    for (const h of (made.length > 0 ? made : [first])) {
      if ((await lstatOrNull(h)) == null) continue;
      left.push(await fsp.realpath(hp.dirname(h)).then((d) => hp.join(d, hp.basename(h)), () => h));
    }
    this.report('escape', left.length > 0 ? `${p.virtual} (may be left: ${left.join(', ')})` : p.virtual);
    if (this.enforce) throw nodeError('ENOENT', syscall, p.virtual);
    this.report('denied', p.virtual);
    throw nodeError('EACCES', syscall, p.virtual);
  }

  // After a recursive mkdir in a declared root that was refused part-way: it
  // may have made folders, and which can't be told. The root still where it
  // was found at start (rootIdMoved), and the one its check found the call
  // in too, and the deepest folder on the way that is there now inside that
  // one's real path; else the call answers as outside,
  // and nothing is removed.
  async refusedInPlace(p) {
    const root = p.root || p.res.root;
    const hp = this.ns.hostPath || posix;
    let outside = (await this.rootIdMoved(p.res.root)) || (root !== p.res.root && await this.rootIdMoved(root));
    if (!outside) {
      // (a root not there, yet or since, whose folder above is still the
      // one found at start -- rootIdMoved -- is in place, and so is a call
      // into it)
      let h = p.host;
      let st = null;
      while (h !== hp.dirname(h) && (st = await lstatOrNull(h)) == null) {
        if (h === root.host || h === p.res.root.host) return;
        h = hp.dirname(h);
      }
      // (a link there, by its folder's real path and its name: one that leads
      // nowhere is the call's own answer. Where the check found the call in
      // another root than its path names, through a link: by where that
      // link leads now, as the call went, and one that leads nowhere made
      // nothing past it)
      const link = st != null && st.isSymbolicLink();
      const other = root !== p.res.root;
      if (link && other && (await statOf(h).then(() => false, () => true))) return;
      const real = (link && !other) ? await fsp.realpath(hp.dirname(h)).then((d) => hp.join(d, hp.basename(h)), () => null)
        : await fsp.realpath(h).catch(() => null);
      const rel = real == null ? null : hp.relative(root.real, real);
      outside = rel == null || rel === '..' || rel.startsWith(`..${hp.sep}`) || hp.isAbsolute(rel);
    }
    if (!outside) return;
    this.report('escape', p.virtual);
    if (this.enforce) throw nodeError('ENOENT', 'mkdir', p.virtual);
    this.report('denied', p.virtual);
    throw nodeError('EACCES', 'mkdir', p.virtual);
  }

  // A call placed in a declared root whose place was recorded at start
  // (namespace prepare: r.placeId), or found by its check in one, as a name
  // it makes is checked (madeInPlace).
  declaredPlace(p) {
    return p != null && p.escaped !== true && p.res != null && [p.res.root, p.root].some((r) => r != null && r.placeId != null);
  }

  // Whether a declared root is no longer where it was found at start
  // (namespace prepare: r.placeId), looked at afresh at each call: such a
  // root is out of place, as one whose held way moved is. A folder there is
  // held to where its declared way led at start, by real path, and to the
  // folder holding it, by that folder's file -- its own file isn't
  // compared, so one deleted and made again in its place is in place; a
  // file, to the folder holding it (a link at its own name is the per-call
  // check's, which follows it). One
  // gone since is not there while the folder holding its real path is the
  // one found at start. One not there at start keeps the nearest folder on
  // its way that was; made since, where it was to be made and under that
  // same folder, it is held as one there at start. A declared path keeps
  // the kind it was found or made as: a folder, or a link to one, where a
  // file was is out of place, and so is a file where a folder was. On a
  // volume that gives no file ids, folders by real path instead. A path
  // that answers otherwise than it did at start counts as moved, and one
  // with no folder on its way that could be looked at at start is out.
  async rootIdMoved(r) {
    const id = r == null ? null : r.placeId;
    if (id == null) return false;
    const hp = this.ns.hostPath || posix;
    // (another file where both give ids; the same file, or none told, by
    // real path)
    const differs = async(was, now, at, real) => {
      if (identity.differentKnownFile(was, now)) return true;
      if (identity.sameKnownFile(was, now)) return false;
      return real == null || (await fsp.realpath(at).catch(() => null)) !== real;
    };
    // (a folder recorded at start -- {at, dev, ino, real} -- not that folder now)
    const folderMoved = async(f) => {
      const now = await statOf(f.at, {bigint: true}).catch(() => null);
      return now == null || differs(f, now, f.at, f.real);
    };
    // (its declared way leading elsewhere than its real path at start; one
    // Node's permission model refuses to resolve is judged as rootPlace
    // judges such a root: out where the folder above it is in a root the
    // module can write)
    const wayMoved = () => fsp.realpath(r.host).then((got) => got !== r.real, (e) => {
      if (e == null || e.code !== REFUSED_BY_NODE) return true;
      const up = hp.dirname(r.real);
      return up !== r.real && this.underWritableRoot(up);
    });
    if (id.unread === true) return true;
    const st = await statOf(r.host, {bigint: true}).catch((e) => e);
    // (a declared file: by the folder holding it -- a file saved again in its
    // place, written beside it and renamed over it, is another file at the
    // same place; one gone, its folder in place, may be made again there,
    // as a file: a folder there, or a link to one, is out of place)
    if (id.file === true) {
      if (await folderMoved(id)) return true;
      return st instanceof Error ? st.code !== 'ENOENT' : st.isDirectory();
    }
    if (st instanceof Error) {
      // (one there at start and gone since -- its real path not there, and
      // the folder holding it still the one found at start -- is not there,
      // as rootPlace finds it)
      if (id.missing !== true && st.code === 'ENOENT') {
        if (id.above == null || (await lstatOrNull(r.real)) != null) return true;
        return folderMoved(id.above);
      }
      if (id.missing !== true || st.code !== id.code) return true;
      return folderMoved(id);
    }
    if (id.missing === true) {
      if ((await folderMoved(id)) || (await wayMoved())) return true;
      if (st.isDirectory()) {
        r.placeId = await folderPlace(r.host, st, hp);
        return false;
      }
      const fileAt = await fileAnchor(r.host, hp);
      if (fileAt == null) return true;
      r.placeId = fileAt;
      return false;
    }
    // (a folder at start, and something else there now: moved; on another
    // device than its own stat gave at start -- mounted over, or unmounted --
    // too, whatever the folder above it says)
    if (!st.isDirectory() || otherDevice(id, st) || (await wayMoved())) return true;
    // (a root whose real path has no folder above it, or none that could be
    // looked at at start: by its own file)
    return id.above == null ? differs(id, st, r.host, r.real) : folderMoved(id.above);
  }

  // Whether a root a connect's walk reaches is out of place, as a file
  // call's root is judged (rootPlace).
  async rootOut(r) {
    return (await this.rootPlace(r)) === 'out';
  }

  // An answer to a connect that isn't inside the module's folders and holds
  // no pin of its own (connectTarget) takes one: the module's app folder,
  // opened as a pin is (O_PATH) and let go of as one is (connectDone, the
  // sweep of pins left, closeAll). So every such connect is made while one
  // file more is held here, whatever is or isn't at its path. Its number
  // follows the answer, after '#'. Where none can be held (no O_PATH, the
  // cap on pins, a closed broker, the open failing) the answer goes as it is.
  async holdFor(answer) {
    if (O_PATH == null || this.closed || this.pins.size >= MAX_PINS) return answer;
    const app = (this.ns.roots || []).find((r) => r.name === 'app');
    if (app == null || typeof(app.real) !== 'string') return answer;
    let fh;
    try {
      fh = await fsp.open(app.real, O_PATH);
    } catch (e) {
      return answer;
    }
    if (this.closed || this.pins.size >= MAX_PINS) {
      await fh.close().catch(() => {});
      return answer;
    }
    this.pins.set(fh.fd, {fh, at: this.now()});
    return `${answer}#${fh.fd}`;
  }

  // Whether a root's way, held at its start (namespace prepare:
  // r.held, the folders and links on it inside a root the module can
  // write), is no longer as it was: a name gone, of another kind, another
  // file (differentKnownFile: by its ids, or on another device), or a link
  // with another text. Such a
  // root is out of place (rootPlace) and its own way answers as outside
  // (rootWayDotDot); a call into it is outside (checkHost), whatever its
  // way now leads past -- moved, while this worker holds it, by what its
  // pins don't hold: another runtime process on the same folders. A name
  // that can't be looked at counts as moved.
  async heldWayMoved(r) {
    // (a writable root kept as written at start, r.closed: it holds nothing,
    // and answers as one whose way moved, the one answer whatever is out
    // there -- namespace prepare)
    if (r != null && r.closed === true) return true;
    if (await this.rootIdMoved(r)) return true;
    const held = r == null ? null : r.held;
    if (held == null || held.length === 0) return false;
    for (const a of held) {
      const st = await identStat(a.place).catch(() => null);
      if (st == null || a.link !== st.isSymbolicLink() || a.dir !== st.isDirectory()) return true;
      if (identity.differentKnownFile(a, st)) return true;
      if (a.link && (await fsp.readlink(a.place).catch(() => null)) !== a.target) return true;
    }
    return false;
  }

  // The root a real path is in, and whether it is that root itself. By its
  // path (rootForReal), and then, in a root that has roots declared inside
  // it, by the file at each inner root's depth: on a
  // volume that finds a name by any case (or any Unicode form), a real path
  // keeps the module's spelling -- on Linux every name in it; on macOS and
  // Windows, whose native realpath gives a name that is there as it is on
  // disk, a last name not resolved yet -- so ".../VENDOR" can name the
  // inner root ".../vendor" though no string says so. That file is
  // compared with the inner root itself, both read now (lstat, so a link
  // there is the link, never its target; links on the way are already
  // resolved): a root made since spawn is judged as it is, never by what
  // was there. Where the inner root can't be read (missing at spawn, or
  // one Node refuses to look at) and the path isn't there either, or a
  // volume gives no file ids, the names decide only to refuse more: the
  // path is judged in the inner root when that root is read-only in a
  // writable one and the names fold alike by any case or Unicode rule a
  // volume might use -- never past it, so a missing read-only root isn't
  // made by another case; on a volume that tells cases apart such a name is
  // refused too (a stated limit). Any other inner root judged by name alone
  // could loosen (a writable root in a read-only one, or a folder that
  // isn't in /data's quota), so there the path stays in the outer root. Only a root with roots declared inside it pays these
  // looks, and they look only inside it. (The outer root by another spelling isn't any root's path: it
  // answers as outside, a stated limit, docs/security-model.md.)
  // A path at a root's own real path is that root itself, whatever name
  // reached it -- the one it was declared by, its real path through a root
  // holding it, or a link -- so it is busy to a removal or a rename by any
  // of them (isRoot).
  async rootAt(real) {
    const hp = this.ns.hostPath || posix;
    let r = this.ns.rootForReal(real);
    let itself = r != null && this.ns.sameReal(real, r.real);
    for (let seen = 0; r != null && this.innerRoots(r).length > 0 && seen < 64; seen++) {
      // (the root itself, as found above or, past an inner root's depth
      // below, at the inner root's own real path: no deeper root to look for)
      if (this.ns.sameReal(real, r.real)) break;
      const mine = hp.relative(r.real, real).split(hp.sep);
      let into = null;
      for (const n of this.innerRoots(r)) {
        const its = hp.relative(r.real, n.real).split(hp.sep);
        if (mine.length < its.length) continue;
        if (await this.isInnerRoot(n, hp.join(r.real, ...mine.slice(0, its.length)), mine.slice(0, its.length), its, r)) {
          into = {n, depth: its.length};
          break;
        }
      }
      if (into == null) break;
      itself = mine.length === into.depth;
      real = itself ? into.n.real : hp.join(into.n.real, ...mine.slice(into.depth));
      r = into.n;
    }
    return {root: r, itself};
  }

  // The roots declared inside a root, nearest first (rootAt)
  innerRoots(r) {
    let got = this.innerOf.get(r);
    if (got == null) {
      const hp = this.ns.hostPath || posix;
      const under = r.real.endsWith(hp.sep) ? r.real : r.real + hp.sep;
      got = this.ns.roots.filter((n) => n !== r && n.real.startsWith(under)).sort((a, b) => a.real.length - b.real.length);
      this.innerOf.set(r, got);
    }
    return got;
  }

  // Whether the file at a path is the inner root n (rootAt): the same file,
  // both read now with ids the volume really gave; else, n read-only inside
  // the writable root outer, whether the names fold alike (only ever a
  // tighter answer: see rootAt). A root no longer at its real path (moved,
  // a link put in its place: rootPlace 'out') answers as unread: its file
  // isn't compared, so what is at that link's target -- outside every root
  // -- can't change an answer. (rootPlace's own realpath and lstat still go
  // through the link, as a lower root's lstat(at) may; what they find only
  // says 'out')
  async isInnerRoot(n, at, mine, its, outer) {
    const [place, here] = await Promise.all([this.rootPlace(n), fsp.lstat(at, BIG).catch((e) => e)]);
    const root = place === 'out' ? Object.assign(new Error('not in place'), {code: 'ENOTINPLACE'}) : await fsp.lstat(n.real, BIG).catch((e) => e);
    const rootRead = !(root instanceof Error);
    const hereRead = !(here instanceof Error);
    if (rootRead && hereRead && identity.known(root) && identity.known(here)) return identity.sameKnownFile(root, here);
    // (the root there and this name not reached: not the root by this
    // spelling, whatever stopped the look; this name there and the root
    // missing: two names on this volume)
    if (rootRead && !hereRead) return false;
    if (hereRead && !rootRead && root.code === 'ENOENT') return false;
    return outer != null && outer.writable === true && n.writable !== true && foldAlike(mine.join('/'), its.join('/'));
  }

  // Whether a root the module can write holds this host path, at any depth
  // of nested roots (rootPlace)
  underWritableRoot(p) {
    const hp = this.ns.hostPath || posix;
    for (let at = p, seen = 0; seen < 64; seen++) {
      const r = this.ns.rootForReal(at);
      if (r == null) return false;
      if (r.writable) return true;
      const up = hp.dirname(r.real);
      if (up === r.real) return false;
      at = up;
    }
    return true;
  }

  // failsWhere for the folder holding a name, cached for RP_CACHE_MS and
  // cleared by every mutating call, as cachedRealpath is: a module probing
  // many names under one missing folder walks it once. (A host process's
  // change, or another countinghouse process's, goes unseen for that
  // second: the documented host race; another worker's here drops it, as it
  // drops cachedRealpath's)
  async cachedWalk(placed) {
    const res = placed.res;
    const rel = res.virtual === res.root.vroot ? '' : res.virtual.slice(res.root.vroot === '/' ? 1 : res.root.vroot.length + 1);
    const key = `${res.root.vroot}\0${posix.dirname(`/${rel}`)}`;
    const now = this.now();
    const hit = this.walkCache.get(key);
    if (hit != null && now - hit.time < RP_CACHE_MS) return hit.at;
    const at = await this.failsWhere(placed, true, true);
    // (kept: an answer that leads outside, or a missing folder in a root --
    // never an errno of its own, which a co-tenant of a shared declared
    // folder could change under it: ENOTDIR kept past a swap would tell)
    if (!at.inside || (at.code === 'ENOENT' && at.settled !== true)) {
      if (this.walkCache.size >= RP_CACHE_MAX) this.walkCache.delete(this.walkCache.keys().next().value);
      this.walkCache.set(key, {at, time: now});
    }
    return at;
  }

  // Where a failed resolution failed: a walk from the real path of the root
  // the virtual path names, one component at a time, following links as
  // the kernel does (MAX_HOPS at most), that never looks at a path whose
  // parent is in no root (parentOnly: the folder holding the name, all of
  // it followed). {inside: true, root, code}: in that root, an lstat failed
  // (its errno), a file had more to come (ENOTDIR), more than MAX_HOPS of
  // the roots' own links (ELOOP), or nothing failed now (ENOENT, settled:
  // a race, or a failure no lstat shows). {inside: false}: the walk would have to
  // look outside -- a ".." that leaves the roots, unless the very next name
  // is a root's own real path, an absolute target that doesn't
  // start with a root's real path (one reaching a root through a link above
  // it included: the cautious answer), on Windows a target that, taken as
  // text from the folder holding the link as Windows takes it, lands
  // outside every root, or one the system reads by more than its text
  // (winLinkTarget), a link that can't be read.
  async failsWhere(placed, follow, parentOnly) {
    const hp = this.ns.hostPath || posix;
    const root = placed.res.root;
    const v = placed.res.virtual;
    const OUT = {inside: false};
    if (root == null || root.real == null) return OUT;
    const MISSING = (r) => ({inside: true, root: r, code: 'ENOENT'});
    const start = await this.rootPlace(root);
    if (start === 'out') return OUT;
    if (start === 'missing') return MISSING(root);
    const rel = v === root.vroot ? '' : v.slice(root.vroot === '/' ? 1 : root.vroot.length + 1);
    const todo = rel.split('/').filter((c) => c !== '');
    if (parentOnly === true) todo.pop();
    let cur = root.real;
    let hops = 0;
    // (a root of cur's, or outside. A ".." may climb out of every root on
    // the way -- a relative link to a folder beside the one holding it --
    // and is only text: the walk looks at a name only where it is in a
    // root, and answers about cur only where cur is. Out of every root,
    // the one name in a root is a root's own real path, which is entered
    // as the walk enters the root it starts from: rootPlace, the names the
    // operator gave -- the one look out there, at that path and its
    // parent; on Windows also the volumes a link's ".." climbs through to
    // a root, winLinkTarget)
    // (x is in a root at every call below -- cur past the check that it is,
    // next by rootForReal -- so OUT is never its answer as the walk stands;
    // kept so a later change can only fail closed)
    // (the root as rootAt finds it: a root declared inside the one x is in,
    // reached by another case, is judged by the folder a name finds)
    const at = async(x, code) => {
      if (this.ns.rootForReal(x) == null) return OUT;
      return {inside: true, root: (await this.rootAt(x)).root, code};
    };
    while (todo.length > 0) {
      const c = todo.shift();
      if (c === '' || c === '.') continue;
      if (c === '..') { cur = hp.dirname(cur); continue; }
      const next = hp.join(cur, c);
      const into = this.ns.rootForReal(next);
      if (into == null) return OUT;
      if (this.ns.rootForReal(cur) == null) {
        if (!this.ns.sameReal(next, into.real)) return OUT;
        const there = await this.rootPlace(into);
        if (there === 'out') return OUT;
        if (there === 'missing') return MISSING(into);
        cur = into.real;
        continue;
      }
      let failed = null;
      const st = await fsp.lstat(next).catch((e) => { failed = e; return null; });
      // (Node refusing the look: none taken, outside)
      if (st == null && failed != null && failed.code === REFUSED_BY_NODE) return OUT;
      // (a missing name is placed by its own path, as checkHost places a
      // missing leaf: a root not there yet, inside the one the walk is in,
      // is still that root -- read-only stays read-only)
      if (st == null) {
        const code = (failed && typeof(failed.code) === 'string') ? failed.code : 'ENOENT';
        return at(code === 'ENOENT' ? next : cur, code);
      }
      // (the last name of a call that acts on a link itself is not followed)
      if (st.isSymbolicLink() && (todo.length > 0 || follow)) {
        if (++hops > MAX_HOPS) return at(cur, 'ELOOP');
        const link = await fsp.readlink(next).catch(() => null);
        if (link == null) return OUT;
        if (this.ns.win32) {
          // (Windows takes the target as text from the folder holding the
          // link, its ".." included: the walk goes on from where that text
          // lands only where it is in a root, in place -- rootPlace's look
          // out there, and for a ".." that climbs to a place in a root, the
          // volume of each folder it climbs through; any other place, or a
          // form the system reads by more than its text, is outside --
          // winLinkTarget)
          const abs = await winLinkTarget(next, link, this.volumeOf, (x) => { const r = this.ns.rootForReal(x); return r == null ? null : r.real; });
          const target = abs == null ? null : this.ns.rootForReal(abs);
          const there = target == null ? 'out' : await this.rootPlace(target);
          if (there === 'out') return OUT;
          if (there === 'missing') return MISSING(target);
          // (the names below the root as the text spells them: no fold of
          // case or length. rootForReal has matched the root's own path
          // so, the drive letter's case aside; the check below restates
          // that match, so a later change to it can only fail closed)
          const below = abs.slice(target.real.length);
          if (!this.ns.sameReal(abs.slice(0, target.real.length), target.real) ||
            (below !== '' && below[0] !== '\\' && !target.real.endsWith('\\'))) return OUT;
          cur = target.real;
          todo.unshift(...below.split('\\').filter((n) => n !== ''));
          continue;
        }
        if (posix.isAbsolute(link)) {
          const target = this.ns.rootForReal(link);
          const there = target == null ? 'out' : await this.rootPlace(target);
          if (there === 'out') return OUT;
          if (there === 'missing') return MISSING(target);
          cur = target.real;
          todo.unshift(...link.slice(target.real.length).split('/'));
        } else {
          todo.unshift(...link.split('/'));
        }
        continue;
      }
      // (a file with more to come -- a "." or ".." after it too, which this
      // walk would otherwise apply as text: the kernel's ENOTDIR)
      if (todo.length > 0 && !st.isDirectory()) return at(cur, 'ENOTDIR');
      cur = next;
    }
    if (this.ns.rootForReal(cur) == null) return OUT;
    // (settled: nothing on the way failed)
    return {inside: true, root: (await this.rootAt(cur)).root, code: 'ENOENT', settled: true};
  }

  // Whether a path that resolved through a link applies a ".." to a name
  // entered outside every root (checkHost). The system resolves that name
  // before the "..": what is there -- nothing, a folder, a file, a folder it
  // can't search, a link -- would decide where the path leads, and the
  // module would learn it from the answer. Such a path is outside, whatever
  // is there. The walk is failsWhere's: from the real path of the root the
  // virtual path names, one component at a time, looking (lstat, readlink)
  // only at names in a root, following the links there. Out of every root
  // it takes the text only (rootByText): a name that is a root's real path,
  // or the path it was declared by (macOS's /tmp/x for /private/tmp/x), is
  // entered, where it is in place; any other name is entered outside, and a
  // ".." applied to one is the answer, true. A link outside is never read --
  // that would be a look outside -- so a ".." in one is the system's (a
  // stated limit), as is a Windows link with "\\", ":" or a leading "/".
  // A name that isn't there, or a file with more to come, ends the path for
  // the system too: false. A check the walk can't make -- a name it can't
  // look at, a link it can't read, too many links, a root not in place -- is
  // true: refused, as the path outside is (fail closed); but a root not
  // there, with no name to walk below it, is false unless its own way has a
  // ".." link or can't be read, by its text (rootWayDotDot, below).
  // (parentOnly: the folder holding the name, for a call that acts on a
  // link itself)
  async dotDotOutside(placed, parentOnly) {
    const hp = this.ns.hostPath || posix;
    const root = placed.res.root;
    const v = placed.res.virtual;
    if (root == null || root.real == null) return false;
    const rel = v === root.vroot ? '' : v.slice(root.vroot === '/' ? 1 : root.vroot.length + 1);
    const todo = rel.split('/').filter((c) => c !== '');
    if (parentOnly === true) todo.pop();
    // (the root the walk starts from, where it is: out of place, refused; not
    // there yet, nothing on the way to learn -- placed inside, as
    // failsWhere places it)
    const start = await this.rootPlace(root);
    if (start === 'missing') return false;
    if (start === 'out') {
      if (todo.length > 0) return true;
      // (no name to walk -- the path is the root itself, or under parentOnly
      // the root is its parent -- and the root not there: the place found
      // decides (rootAt), as for a root not there yet reached through a
      // link, placed where it would be made; but where a link on the
      // root's own way has a ".." -- read as text, as swappedRootLands
      // reads it, before anything past it -- the place would say what the
      // ".." passes through, and it is refused. A root that is there out of
      // place, or one that can't be looked at, stays refused)
      // (its own way's text first: where it answers, nothing is looked at)
      if (await this.rootWayDotDot(root, true)) return true;
      return !(await fsp.lstat(root.real).then(() => false, (e) => e.code === 'ENOENT'));
    }
    let cur = root.real;
    // (names entered outside every root, still on the path)
    let out = 0;
    let hops = 0;
    while (todo.length > 0) {
      const c = todo.shift();
      if (c === '' || c === '.') continue;
      if (c === '..') {
        if (out > 0) return true;
        cur = hp.dirname(cur);
        continue;
      }
      const next = hp.join(cur, c);
      if (out > 0 || this.ns.rootForReal(cur) == null) {
        const into = this.rootByText(next);
        if (into == null) { out++; cur = next; continue; }
        if ((await this.rootPlace(into)) !== 'in') return true;
        out = 0;
        cur = into.real;
        continue;
      }
      const st = await fsp.lstat(next).catch((e) => e);
      if (st instanceof Error) return !(st.code === 'ENOENT' || st.code === 'ENOTDIR');
      if (st.isSymbolicLink()) {
        if (++hops > MAX_HOPS) return true;
        const link = await fsp.readlink(next).catch(() => null);
        if (link == null) return true;
        if (this.ns.win32 && (/[\\:]/.test(link) || link.startsWith('/'))) return false;
        if (posix.isAbsolute(link)) {
          const target = this.ns.rootForReal(link);
          if (target == null) {
            // (an absolute target outside every root: taken as text from /)
            cur = '/';
            todo.unshift(...link.split('/'));
            continue;
          }
          if ((await this.rootPlace(target)) !== 'in') return true;
          cur = target.real;
          todo.unshift(...link.slice(target.real.length).split('/'));
        } else {
          todo.unshift(...link.split('/'));
        }
        continue;
      }
      if (todo.length > 0 && !st.isDirectory()) return false;
      cur = next;
    }
    return false;
  }

  // The root whose real path, or the path it was declared by, a host path
  // is exactly (dotDotOutside, the text of a path out of every root); or
  // null.
  rootByText(p) {
    const into = this.ns.rootForReal(p);
    if (into != null && this.ns.sameReal(p, into.real)) return into;
    return (this.ns.roots || []).find((r) => r.host != null && r.real != null && this.ns.sameReal(p, r.host)) || null;
  }

  // Whether the text still to come applies a ".." to a name entered outside
  // every root, from one just entered (symlinkLandsInRoot): names, as text,
  // until one is a root's real or declared path (rootByText), past which
  // the walk looks again.
  dotDotAhead(from, todo) {
    const hp = this.ns.hostPath || posix;
    let cur = from;
    for (const c of todo) {
      if (c === '' || c === '.') continue;
      // (every name up to here was entered outside: a ".." pops one)
      if (c === '..') return true;
      cur = hp.join(cur, c);
      if (this.rootByText(cur) != null) return false;
    }
    return false;
  }

  // Whether a write's real location is one no write may reach: the module's
  // own package.json, the pin records' directory, or a directory above
  // either or above the identity secret. real, when given, is another name
  // for loc (an outside leaf's long name on Windows; outsideIdentity), and
  // is checked too.
  // In ch-local's home and in none of the module's own roots, by its
  // location or real path.
  // (memo: the call's, one for all its checks -- each folder looked at and
  // each location keyed once, whichever check asks: denied.js; byText: the
  // location judged by its text alone, never looked at -- an outside path
  // under enforce, answered the same whatever is there. A check that fails
  // counts as a match: checkFailed.)
  async inDeniedTree(loc, real, memo = new Map(), byText = false) {
    if (this.deniedTrees == null && this.installSecrets == null) return false;
    try {
      for (const p of (real != null ? [loc, real] : [loc])) {
        if (p == null) continue;
        if (this.installSecrets != null && await this.installSecrets.matches(p, memo, byText)) return true;
        if (this.deniedTrees == null) continue;
        let inTree = false;
        for (const t of this.deniedTrees) if (await t.matches(p, memo, byText)) { inTree = true; break; }
        if (!inTree) continue;
        const {key, keySep} = this.homeRules;
        const k = key(p);
        const own = this.ownRootKeys.some((r) => k === r || k.startsWith(r.endsWith(keySep) ? r : r + keySep));
        if (!own) return true;
      }
    } catch (e) {
      return this.checkFailed(e);
    }
    return false;
  }

  // A path argument past the caps, or one the namespace can't take, answers
  // as its place() would, before any other is placed; one that is not text
  // is left to the operation.
  capPaths(op, a) {
    const rows = Object.hasOwn(CAP_PATHS, op) ? CAP_PATHS[op] : null;
    if (rows == null) return;
    // (its path and destination cut to 4,096 UTF-16 units, as a report's
    // target is)
    const cut = (t) => cutAt(t, REPORT_TARGET_MAX);
    for (const [i, syscall, form] of rows) {
      if (form === 'target') {
        if (typeof(a[i]) !== 'string' && !Buffer.isBuffer(a[i])) throw nodeError('EINVAL', syscall);
        const target = String(a[i]);
        if (tooLong(target)) throw nodeError('ENAMETOOLONG', syscall, cut(target), cut(this.ns.resolve(a[1], this.cwd).virtual));
        continue;
      }
      if (typeof(a[i]) !== 'string' && !Buffer.isBuffer(a[i])) continue;
      // (a path the namespace can't take refused here, as placing it would
      // be: the rows after it are never left unchecked)
      const res = this.ns.resolve(a[i], this.cwd);
      if (res.kind !== 'too-long' && !(form === 'prefix' && tooLong(`${pathString(a[i])}XXXXXX`))) continue;
      if (form === 'source') throw nodeError('ENAMETOOLONG', syscall, cut(this.ns.resolve(a[0], this.cwd).virtual), cut(res.virtual));
      throw nodeError('ENAMETOOLONG', syscall, cut(res.virtual));
    }
  }

  // What a call is answered with: an error the broker made, as it is; any
  // other by its code alone -- a system code as the operation's own, a Node
  // ERR_* code with no text but the code -- and one with no code as a
  // refusal, the operator told its name alone (internal-error)
  // (the permission model's refusal answered as rewrite answers it; a
  // system error with no system code, EIO; never throws: any failure here,
  // EACCES)
  answerOf(e, op) {
    try {
      if (madeHere(e)) return e;
      const syscall = wordOf(e, typeof(op) === 'string' && Object.hasOwn(OPS, op) ? op : 'call');
      const refused = answerFor(e, syscall, this.enforce);
      if (refused != null) return nodeError(refused, syscall);
      const code = e != null && typeof(e) === 'object' ? e.code : undefined;
      if (typeof(code) === 'string' && /^E[A-Z0-9]+$/.test(code)) return nodeError(code, syscall);
      if (typeof(code) === 'string' && /^ERR_[A-Z0-9_]+$/.test(code)) return codeError(code);
      if (e != null && typeof(e) === 'object' && typeof(e.errno) === 'number') return nodeError('EIO', syscall);
      let name = 'Error';
      try { if (typeof(e?.name) === 'string') name = e.name; } catch (_) { /* (its name unreadable: Error) */ }
      this.tellOnce('internal-error', moduleText(name, 200), `${name}\0${whereOf(e)}`);
      return nodeError('EACCES', syscall);
    } catch (_) {
      return nodeError('EACCES', 'call');
    }
  }

  // (one line per kind and place, in the kind's budget as report()'s are)
  tellOnce(rule, said, key = said) {
    if (this.mode === 'off') return;
    let lines = this.told.get(rule);
    if (lines == null) {
      lines = new Set();
      this.told.set(rule, lines);
    }
    if (lines.has(key)) return;
    try {
      const taken = this.reportBudget.take(reportKinds.kindOf(rule), said);
      if (taken === true) {
        lines.add(key);
        this.reportFn(rule, said);
      } else if (taken != null) {
        this.reportFn(reportKinds.NOT_SHOWN, taken.latest, taken);
      }
    } catch (_) { /* (the operator not told: the answer stands) */ }
  }

  // A protected places' check that failed counts as a match: the call is
  // refused as any refused there is (CHECK_FAILED, a match a walk refuses
  // on rather than leaves out). A failure of the host's own (a system error,
  // with its errno, or the permission model's refusal) says nothing more;
  // any other is the runtime's, and the operator is told it by the error's
  // name and message alone, cut as a report's text is.
  checkFailed(e) {
    if (!(e != null && (typeof(e.errno) === 'number' || e.code === 'ERR_ACCESS_DENIED'))) {
      let said;
      try {
        said = `${typeof(e?.name) === 'string' ? e.name : 'Error'}: ${typeof(e?.message) === 'string' ? e.message : ''}`;
      } catch (_) {
        said = 'Error: ';
      }
      said = moduleText(said, 200);
      this.tellOnce('check-failed', said);
    }
    return CHECK_FAILED;
  }

  // (memo, byText and a failed check: as inDeniedTree's)
  async writeDenied(loc, ident, real, memo = new Map(), byText = false) {
    try {
      for (const p of (real != null ? [loc, real] : [loc])) {
        if ((this.ownManifest != null && await this.ownManifest.matches(p, ident, memo)) ||
          (this.deniedWrites != null && await this.deniedWrites.matches(p, memo, byText)) ||
          (this.ancestors != null && await this.ancestors.matches(p, memo, byText))) return true;
      }
    } catch (e) {
      return this.checkFailed(e);
    }
    return false;
  }

  // An outside path's real location and identity, for the denied set and the
  // module's own package.json: the leaf for a following operation, the name
  // in its real parent otherwise (on Windows also its long name, as real,
  // for an 8.3 short name); a missing leaf is known by its name in the real
  // parent. Located with the host's path rules (lib/fs-broker/denied.js
  // locateOutside; path.win32 on Windows, issue #40), by the denied set's own
  // locator when there is one.
  async outsideIdentity(v, follow) {
    const set = this.denied || this.ownManifest;
    return set != null ? set.locate(v, follow) : require('./denied').locateOutside(v, follow);
  }

  // writes: a write-open must land in the very root checkHost decided on, so
  // a host-process swap cannot steer it into /app or a declared r path.
  // made: {created}, from openNoting -- a refused open's own file is
  // removed here, while the descriptor is still open (an open descriptor
  // keeps its inode from being reused, so the identity compared is still the
  // file's), and made.removed says so. It never closes the descriptor: each
  // caller closes it, in one place, on any throw.
  async verifyOpened(fh, placed, syscall, writes, made) {
    // (under audit a descriptor that writes too, as openNoting opens it;
    // off decides nothing about files)
    if (!(this.enforce || (this.mode === 'audit' && writes === true)) || placed.res.kind !== 'root') return;
    const hp = this.ns.hostPath || posix;   // as checkHost splits it
    const refuse = async(rule, code) => {
      if (made != null && made.created === true) made.removed = await removeOwn(fh);
      this.report(rule, placed.virtual);
      throw nodeError(code || 'ENOENT', syscall, placed.virtual);
    };
    let ok = true;
    let st = null;
    // (under audit, a file whose identity can't be told -- the check's own
    // volume gave no file id -- is handed out, as before: refusing would take
    // every write away there; reported once for its volume, as unverified,
    // so a busy volume doesn't spend the broker's report budget. Not with
    // --hardened, where audit refuses it as enforce does, the operator's
    // choice of the stricter answer: there every descriptor handed out has
    // passed the exact identity check (the /proc/self/fd look below is
    // refused by Node's permission model and taken as no answer). A known
    // identity at the check against an unknown opened one, another device id,
    // a known mismatch, a link at the name or a folder on the way moved --
    // looked at again here, where the open may have had no O_NOFOLLOW --
    // and on Linux a descriptor held elsewhere still refuse)
    let untold = false;
    const cannotTell = (check, opened) => !this.enforce && !this.hardened && identity.untoldFile(check, opened);
    if (placed.ident == null || placed.ident.parent !== undefined) {
      // No file at the name when checkHost ran: its parent missing (FB2,
      // ident null), or there with nothing, or a dangling link, at the name
      // ({parent}). Decided on where the descriptor really landed: the
      // parent's real path now -- in the root the virtual path names (FB2),
      // or the very one checkHost found ({parent}) -- and the name in it.
      const parentReal = await fsp.realpath(hp.dirname(placed.host)).catch(() => null);
      ok = parentReal != null && (placed.ident == null ? (await this.rootAt(parentReal)).root === placed.root : parentReal === placed.ident.parent);
      if (ok) {
        const at = await identStat(hp.join(parentReal, hp.basename(placed.host))).catch(() => null);
        // A leaf that is a link here appeared in the race that left
        // checkHost nothing to decide (one that was a link to nothing then
        // never gets this far: danglingLeaf): refused wherever it leads,
        // fail closed -- nothing legitimate needs a link to appear there
        // mid-open -- and reported as what it is, not as an escape (ruled
        // 11-10, L1; the high review of #466; docs/security-model.md, the
        // host-race item)
        if (at != null && at.isSymbolicLink()) await refuse('link-appeared');
        // (exact, as bigints: lib/file-identity.js)
        st = await fh.stat(BIG);
        ok = identity.sameKnownFile(at, st);
        // (no file at the name at the check: the name's own identity, read
        // just now, stands for the check's -- known there against an unknown
        // opened one, or another device id, refuses, as for a file seen)
        if (!ok && cannotTell(at, st)) ok = untold = true;
        // (a denied file landing at the name in the race -- a hard link to
        // it, a rename of it -- refused by the opened file's own identity,
        // as place() refuses it by its name; the module's own package.json
        // for a write the same; the second high review of #466, 3)
        // (a file this very open created -- O_EXCL said so -- is no denied
        // one, whose number a just-replaced denied file's may reuse)
        if (ok && !(made != null && made.created === true)) {
          const opened = identOf(st);
          if ((this.denied != null && await this.denied.matches(null, opened)) ||
              (writes && this.ownManifest != null && await this.ownManifest.matches(null, opened))) await refuse('denied', 'EACCES');
          // (a file that appeared in the race with more than one link -- a
          // hard link to a file protected by its path alone, a pin record
          // say -- is refused for writing: nothing at the name was judged)
          if (writes && st.nlink > 1n) await refuse('denied', 'EACCES');
        }
      }
    } else {
      st = await fh.stat(BIG);
      ok = identity.sameKnownFile(st, placed.ident);
      if (!ok && cannotTell(placed.ident, st)) {
        // (the name the open used looked at instead, under the folder the
        // check judged: a folder on the way that is elsewhere now was
        // swapped for a link -- O_NOFOLLOW is the name's alone, and off
        // Linux no /proc says where the descriptor is -- and refuses; a
        // link at the name now was swapped in for the open -- followed
        // where there is no O_NOFOLLOW, as on Windows -- and is refused as
        // one; a name gone can't be told either, and refuses)
        const name = (placed.ident.resolved === true && typeof(placed.real) === 'string') ? placed.real : placed.host;
        const judged = typeof(placed.real) === 'string' ? hp.dirname(placed.real) : null;
        const folder = await fsp.realpath(hp.dirname(name)).catch(() => null);
        const now = (judged != null && folder === judged) ? await fsp.lstat(hp.join(folder, hp.basename(name))).catch(() => null) : null;
        if (now != null && now.isSymbolicLink()) await refuse('link-appeared');
        if (now != null) ok = untold = true;
      }
    }
    if (ok && process.platform === 'linux') {
      const link = await fsp.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
      if (link != null) {
        const holder = (await this.rootAt(link)).root;
        if (holder == null || (writes && holder !== placed.root)) ok = false;
      }
    }
    if (!ok) await refuse('escape');
    // (once a volume, outside the report budget -- bounded by the volumes
    // themselves -- so it is said even after the budget is spent; a volume
    // by its device id, as untoldFile takes it)
    if (untold && !this.untoldVolumes.has(String(st.dev))) {
      this.untoldVolumes.add(String(st.dev));
      this.reportFn('unverified', cutAt(String(placed.virtual), REPORT_TARGET_MAX));
    }
    // (its fstat, for the caller: one, not two; the second high review of
    // #466, 8)
    return st;
  }

  // A link at the leaf, answered before it is resolved, whatever it leads
  // to, as POSIX's kernel answers it: EEXIST to an exclusive create (O_CREAT
  // with O_EXCL, COPYFILE_EXCL), ELOOP to the module's own O_NOFOLLOW.
  // Resolved first, a link out to a file that exists answered ENOENT and one
  // to nothing EEXIST or ELOOP, which told the module whether a file outside
  // its roots exists. Audit and enforce (off decides nothing about files).
  // An exclusive create in a root the module can write only: in a read-only
  // one the write is refused before any of that (place); with O_NOFOLLOW
  // (anyRoot) in any root. src: a copy's source, the error's path, with this
  // leaf its dest, as a plain file's EEXIST there says. want: the call's 'r'
  // or 'w', for audit's reports: audit loads and reports, so there the leaf
  // is placed as the call would place it -- its reports (escape, denied)
  // made, its answer dropped -- before this one is given.
  async leafLink(p, code, syscall, {anyRoot, src, want} = {}) {
    if (this.mode === 'off') return;
    const res = this.ns.resolve(p, this.cwd);
    // (in a root: elsewhere the call itself is refused, and reported, as any)
    if (res.kind !== 'root' || res.host == null || (anyRoot !== true && res.root.writable !== true)) return;
    // (the leaf where the kernel finds it: under its parent's real path, and
    // only in a root of this module's -- a directory link out on the way is
    // never looked past, so the answer says nothing of a name out there)
    const hp = this.ns.hostPath || posix;
    const parentReal = await this.cachedRealpath(hp.dirname(res.host)).catch(() => null);
    if (parentReal == null || this.ns.rootForReal(parentReal) == null) return;
    // (a parent reached through a link that applies a ".." to a name
    // entered outside every root: not looked in, so the answer says nothing
    // of what is at that name; place answers the call as outside --
    // dotDotOutside, as checkHost)
    // (the root itself, out of place: its own way, as dotDotOutside reads
    // it for a path with no name to walk, without a look at the root)
    if (res.virtual === res.root.vroot ? await this.rootWayDotDot(res.root) :
      (!this.ns.sameReal(parentReal, hp.dirname(this.textIn(res))) && await this.dotDotOutside({res}, true))) return;
    const st = await fsp.lstat(hp.join(parentReal, hp.basename(res.host))).catch(() => null);
    if (st == null || !st.isSymbolicLink()) return;
    if (this.mode === 'audit') await this.place(p, want, syscall).catch(() => {});
    throw src != null ? nodeError(code, syscall, src, res.virtual) : nodeError(code, syscall, res.virtual);
  }

  // A name that is a link to nothing when checkHost ran ({parent, link}):
  // an open would follow it wherever it leads -- outside, or to a file it
  // is pointed at in the race -- before anything could judge that. Under
  // enforce refused, ENOENT, before the open; reported in audit and
  // enforce as link-dangling, its errno first; off decides nothing about
  // files (ruled D1, the review of #466; docs/security-model.md)
  // (an exclusive create -- O_EXCL, COPYFILE_EXCL -- never follows a link:
  // it answers EEXIST as ever, unreported. On POSIX the kernel says so; on
  // Windows a create-new follows a link to nothing and makes its target
  // wherever it leads, so there a link at the name answers EEXIST here,
  // before any open, wherever the check runs (audit and enforce; off
  // decides nothing about files) -- C-win-excl, found by C-win-baseline)
  // (under audit too for an open that writes: no write under audit leaves
  // the module's own area, and one through a link to nothing would make its
  // target wherever it leads -- maintainer's decision, 2026-11-15; the
  // second high review of #466. One that doesn't create would follow the
  // link to a target made in the race, past checks that never judged it)
  // (src: a copy's source, for its destination: the error names both, the
  // source as its path, as a copy's own errors do)
  danglingLeaf(placed, syscall, exclusive, creating, src) {
    if (placed.ident == null || placed.ident.link !== true) return;
    const named = (code) => (src != null ? nodeError(code, syscall, src, placed.virtual) : nodeError(code, syscall, placed.virtual));
    if (exclusive === true) {
      if (this.ns.win32) throw named('EEXIST');
      return;
    }
    this.report('link-dangling', `ENOENT ${placed.virtual}`);
    if (this.enforce || (this.mode === 'audit' && creating === true)) throw named('ENOENT');
  }

  // An open that may create its file, noting whether it did, and never
  // following a leaf link the check didn't approve. Under enforce -- and
  // under audit for an open that writes (writes: the caller's flags before
  // it took O_TRUNC off), since no write under audit leaves the module's
  // own area and a host process's link swapped in after the check would
  // lead it out -- in a
  // root, with O_NOFOLLOW (Windows has none: there the checks after the
  // open stand alone, docs/security-model.md):
  // - where checkHost saw nothing at the name (ident null: its parent
  //   missing; {parent}: missing), O_EXCL first, so it knows whether it made
  //   the file; on EEXIST the open as asked, having made nothing it knows
  //   of. A link that appeared since is the kernel's ELOOP: nothing created,
  //   reported link-appeared (the second high review of #466).
  // - where it saw a plain file, at the name, and where it reached a file
  //   through realpath -- a link it followed -- at that real path: never
  //   O_CREAT (the file was there), so a parent or a link changed since
  //   creates nothing anywhere (ruled R-a).
  // - under off, only a copy's destination (noteMade, below): O_EXCL first,
  //   as where checkHost saw nothing, so the copy knows whether it made the
  //   file
  // noteMade: a copy's destination under off, where nothing else is watched,
  // opened O_EXCL first in the same way, so the copy knows whether it made
  // the file (its two ends can't be told apart otherwise, on a volume with
  // no file ids)
  // -> {fh, created}. Ruled 11-10.
  async openNoting(placed, flags, mode, syscall, writes, noteMade) {
    const c = fs.constants;
    const creates = (flags & c.O_CREAT) !== 0;
    const excl = (flags & c.O_EXCL) !== 0;
    const watched = (this.enforce || (this.mode === 'audit' && writes === true)) && placed.res.kind === 'root';
    const id = placed.ident;
    const missing = id == null || (id.parent !== undefined && id.link !== true);
    const seen = id != null && (id.plain === true || id.resolved === true);
    const nofollow = (watched && c.O_NOFOLLOW !== undefined && (missing || seen)) ? c.O_NOFOLLOW : 0;
    // (the module's own O_NOFOLLOW asks for the name, never what a link
    // there leads to: opened at the name as on master, and its ELOOP is the
    // module's answer, not link-appeared)
    const callerNofollow = c.O_NOFOLLOW !== undefined && (flags & c.O_NOFOLLOW) !== 0;
    const at = (watched && !callerNofollow && id != null && id.resolved === true && typeof(placed.real) === 'string') ? placed.real : placed.host;
    const openOne = (fl) => fsp.open(at, fl | nofollow, mode).catch(async(e) => {
      // (ELOOP or EMLINK from O_NOFOLLOW where the check saw no link: the
      // leaf a link now -- confirmed, since a loop in a parent says ELOOP
      // too -- reported as link-appeared; answered ENOENT, or with the
      // module's own O_NOFOLLOW its ELOOP, as master answers it)
      // (no link where it was opened: nothing, or a plain file, at the
      // name -- or a resolved file at its real path)
      const sawNoLink = missing || (id != null && (id.plain === true || (id.resolved === true && at !== placed.host)));
      if (nofollow !== 0 && sawNoLink && (e.code === 'ELOOP' || e.code === 'EMLINK')) {
        const leaf = await lstatOrNull(at);
        if (leaf != null && leaf.isSymbolicLink()) {
          this.report('link-appeared', placed.virtual);
          if (!callerNofollow) throw nodeError('ENOENT', syscall, placed.virtual);
        }
      }
      throw e;
    });
    if (watched && seen && !excl) return {fh: await openOne(flags & ~c.O_CREAT), created: false};
    const offCopy = !watched && noteMade === true && this.mode === 'off';
    if (creates && !excl && missing && (watched || offCopy)) {
      try { return {fh: await openOne(flags | c.O_EXCL), created: true}; } catch (e) {
        // (a copy's destination under off: any other error from the
        // exclusive step falls back to the open as asked, created:false --
        // which only sends the copy to the check of its two ends, never
        // past it)
        if (e.code !== 'EEXIST' && !offCopy) throw e;
      }
      return {fh: await openOne(flags), created: false};
    }
    return {fh: await openOne(flags), created: creates && excl};
  }

  // FB1: a symlink a module makes takes a relative target with no ".."
  // segment, and is then decided by where that target really leads, not by
  // its text. Without "..", a link the module made can lead only into its own
  // directory's subtree, wherever that directory is later renamed within the
  // root -- given no outward link made by a host process, which is already an
  // escape (the walk below follows any link it meets and judges where it
  // leads; one a host process places later is the host race documented
  // below); a check of the text alone, or of the real target at creation alone,
  // can be undone later (x -> "." then y -> "x/.." leads to the root's parent;
  // so does a/b/l -> "../../f" once a/b is renamed to b). The walk is for the
  // links the module did not make (a host process's, or ones that predate
  // this rule): it starts at the real path of the link's directory and takes
  // one component at a time, following any link it meets the way the kernel
  // will when the new link is used (MAX_HOPS at most, as the kernel's ELOOP).
  // Once a component does not exist, or is not a directory, the rest is taken
  // as written, and a ".." there (from a followed link) is refused: what it
  // would mean is decided by whatever is created there later. True only when
  // the place is in the link's own root. Runs in every mode, like the rest of
  // the link rules; the host race (a change between this walk and the
  // symlink call) stays as documented.
  async symlinkLandsInRoot(at, target) {
    // the host's path rules for host paths (checkHost); a target's
    // components are "/"-separated (on Windows one with "\" or ":" is
    // refused before this)
    const hp = this.ns.hostPath || posix;
    let cur = await fsp.realpath(hp.dirname(at.host)).catch(() => null);
    if (cur == null) return false;
    const todo = target.split('/');
    // (an lstat or readlink the walk can't make for another reason than a
    // race's -- EACCES, EIO, too many links -- decides nothing: refused, and
    // reported with its errno under its own rule, so an operator can tell it
    // from a link-rule violation; ruled 11-10)
    const unreadable = (code) => {
      this.report('link-unreadable', `${typeof(code) === 'string' ? code : 'error'} ${at.virtual}`);
      return false;
    };
    let hops = 0;
    let settled = true;   // false once a component is missing or not a directory
    while (todo.length > 0) {
      const c = todo.shift();
      if (c === '' || c === '.') continue;
      if (c === '..') {
        if (!settled) return false;
        cur = hp.dirname(cur);
        continue;
      }
      const next = hp.join(cur, c);
      if (!settled) { cur = next; continue; }
      // (a name outside every root that a ".." still to come applies to:
      // refused unlooked, as checkHost answers such a path, whatever is
      // there -- dotDotOutside)
      if (this.ns.rootForReal(next) == null && this.rootByText(next) == null && this.dotDotAhead(next, todo)) return false;
      let failed = null;
      const st = await fsp.lstat(next).catch((e) => {
        if (isWalkRace(e.code)) return null;
        failed = e;
        return undefined;
      });
      if (st === undefined) return unreadable(failed && failed.code);
      if (st !== null && st.isSymbolicLink()) {
        // (more than the system's bound: its ELOOP, reported as one)
        if (++hops > MAX_HOPS) return unreadable('ELOOP');
        let linkFailed = null;
        const link = await fsp.readlink(next).catch((e) => { linkFailed = e; return null; });
        // (a link swapped since the lstat -- no longer one, EINVAL, or gone
        // -- is a race, refused unreported, as a missing component is)
        if (link == null) return (linkFailed != null && (linkFailed.code === 'EINVAL' || isWalkRace(linkFailed.code))) ? false : unreadable(linkFailed && linkFailed.code);
        // Windows: a link the host made with "\", ":" or a leading "/" (a
        // drive, share or root-relative path) is the OS's to resolve, not
        // this walk's: refused, as the target rule refuses one (round 4).
        if (this.ns.win32 && (/[\\:]/.test(link) || link.startsWith('/'))) return false;
        if (posix.isAbsolute(link)) cur = '/';
        todo.unshift(...link.split('/'));
        continue;
      }
      cur = next;
      if (st === null || !st.isDirectory()) settled = false;
    }
    // (the root the link really lands in, checkHost's -- through a host-made
    // link that can be another declared root than the one its virtual path
    // names; ruled 11-10)
    return (await this.rootAt(cur)).root === at.root;
  }

  isRoot(placed) {
    return placed.rootItself === true || (placed.res.kind === 'root' && placed.res.virtual === placed.res.root.vroot);
  }

  // A name pinned at spawn (namespace prepare): a folder or link on the way
  // from a root the module can write to a read-only root inside it, or that
  // root. Moved, removed or replaced, the inner root's name would lead where
  // the module writes as the outer root's, so it is busy, as a root is: by
  // the name's own identity -- any spelling of it -- and of the same kind (a
  // folder, a file, a link: a later file that reuses a pinned folder's inode
  // is none of it); or by its place, whatever is there now: its folder's
  // real path and its name, its real path for a folder or file (a short or
  // other spelling). Either decides, so ids that change (a remount, FUSE,
  // vfat) never drop a pin. On a volume that gives no file ids, by its place
  // alone, and any link in a folder that holds a pinned link. A name that
  // can't be looked at, but isn't gone, is busy, failing closed: so is one
  // in no way pinned, while any name is. Another live worker's held names
  // (pinRegistry: this process's) count where they are in a root this
  // module can write.
  async isPinned(placed) {
    const pinned = (this.ns.pinned || []).concat(this.pinRegistry == null ? [] : this.pinRegistry.others(this).filter((a) => {
      const r = this.ns.rootForReal(a.place);
      return r != null && r.writable === true;
    }));
    if (pinned.length === 0 || placed.host == null) return false;
    const hp = this.ns.hostPath || posix;
    let st;
    try { st = await identStat(placed.host); } catch (e) {
      // (one that can't be looked at, but isn't gone, could be one: busy)
      return !GONE.has(e.code);
    }
    const kind = (a) => a.link === st.isSymbolicLink() && a.dir === st.isDirectory();
    const ids = identity.known(st);
    if (ids && pinned.some((a) => kind(a) && identity.sameKnownFile(a, st))) return true;
    // (with ids, a folder's or file's place as the volume spells it, its real
    // path: by another case it is found by its id or that real path, and
    // where the volume tells cases apart it is another one. A link's place,
    // pinned or there now, is a spelling of its name, the walk's or the
    // caller's, so compared folded, as without ids, toward busy)
    const fold = this.homeRules.key;
    const keyFor = (a) => ((ids && !a.link && !st.isSymbolicLink()) ? (q) => q : fold);
    const dir = await fsp.realpath(hp.dirname(placed.host)).catch(() => null);
    if (dir == null) return true;
    const places = [hp.join(dir, hp.basename(placed.host))];
    if (st.isSymbolicLink()) {
      if (!ids && pinned.some((a) => a.link && fold(hp.dirname(a.place)) === fold(dir))) return true;
    } else {
      // (a folder's or a file's real path: its long name, whatever spelling)
      const real = await fsp.realpath(placed.host).catch(() => null);
      if (real == null) return true;
      places.push(real);
    }
    return pinned.some((a) => { const key = keyFor(a); return places.some((q) => key(q) === key(a.place)); });
  }

  // A new name (symlink, link) made at a pinned one is refused here, never
  // asked of the system: EEXIST, the name being there, the same on every
  // platform (Windows answers EPERM for a link made at a folder); EBUSY for
  // one that can't be looked at.
  async pinnedNew(placed, syscall, from) {
    if (!(await this.isPinned(placed))) return;
    const there = await fsp.lstat(placed.host).then(() => true, () => false);
    throw nodeError(there ? 'EEXIST' : 'EBUSY', syscall, from, placed.virtual);
  }

  fdEntry(fd, syscall) {
    const e = this.fds.get(fd);
    if (e == null) throw nodeError('EBADF', syscall);
    return e;
  }

  // A descriptor a write-class call may use: one open placed for writing.
  // On one opened read-only, a write, a truncate or a change of its mode,
  // owner or times is refused -- EACCES under audit, EROFS under enforce --
  // and recorded (#264's review, W1: fchmod on a read-only descriptor of an
  // outside file, or of /app/package.json, changed it). Off decides nothing.
  writableEntry(fd, syscall) {
    const e = this.fdEntry(fd, syscall);
    if (e.writes !== true && this.mode !== 'off') {
      this.report('denied', e.virtual);
      throw nodeError(this.enforce ? 'EROFS' : 'EACCES', syscall, e.virtual);
    }
    return e;
  }

  out(hostPath, placed) {
    if (placed.res.kind !== 'root') return hostPath;
    const v = this.ns.toVirtual(hostPath);
    return v != null ? v : placed.virtual;
  }

  run(placed, syscall, fn, dest) {
    return fn().catch((e) => { throw rewrite(e, syscall, placed, dest, this.enforce); });
  }

  // Runs fn with a reservation on the quota, then settles with what actually
  // changed (actual(result) -> {bytes, entries}). Not counted: fn alone.
  // failed: what a throw left used, when the op can tell ({bytes,
  // entries}, or a promise of it); else nothing
  async counted(placed, bytes, entries, syscall, fn, actual, failed) {
    if (this.quota == null || !quotaRoot(placed)) return fn();
    this.quota.reserve(bytes, entries, syscall, placed.virtual);
    let result;
    try { result = await fn(); } catch (e) {
      let left = {bytes: 0, entries: 0};
      if (failed != null) { try { left = await failed(); } catch (e2) { left = {bytes: 0, entries: 0}; } }
      this.quota.settle(bytes, entries, left.bytes, left.entries);
      throw e;
    }
    // what changed isn't known (actual threw): the reservation counts as
    // used, and the op, which did succeed, answers as it did (never told
    // failed: a retry would apply it twice)
    let a = {bytes: bytes, entries: entries};
    if (actual != null) {
      try { a = await actual(result); } catch (e) { a = {bytes: bytes, entries: entries}; }
    }
    this.quota.settle(bytes, entries, a.bytes, a.entries);
    return result;
  }

  // A copy's source staged in a new file of the broker's own, in the
  // destination's folder (STAGE_PREFIX and a random name), before the
  // destination is truncated: where the two ends may be one file, its
  // bytes are then safe. Made as an exclusive create is (leafLink, place,
  // danglingLeaf, openNoting, verifyOpened), 0600, never following a link
  // at its name; a create the module couldn't make in that folder answers
  // as a write there would, with the copy's own path, before anything is
  // truncated. Its bytes and its entry are counted where it lands while it
  // is there, where a limit counts that folder (none under off). -> {fh, size, done}: size the bytes it holds as staged (what
  // the copy back writes); done(keep) closes it and removes it, or with
  // keep leaves it, counted, where it is.
  async stageCopy(src, from, to) {
    const c = fs.constants;
    // (beside the destination; for a declared file, whose folder isn't the
    // module's, in the module's own /data -- never /tmp, which a worker's
    // start empties: a stage kept holds the only whole copy)
    const v = stagePathOf(to, this.ns.hostPath || posix, STAGE_PREFIX + crypto.randomBytes(8).toString('hex'));
    const answer = (e) => nodeError(typeof(e.code) === 'string' && /^E[A-Z0-9]+$/.test(e.code) ? e.code : 'EPERM', 'copyfile', from.virtual, to.virtual);
    let p;
    try {
      await this.leafLink(v, 'EEXIST', 'open', {want: 'w'});
      p = await this.place(v, 'w', 'copyfile');
      this.danglingLeaf(p, 'copyfile', true, true);
      if (p.host == null) throw nodeError('EISDIR', 'copyfile', v);
    } catch (e) { throw answer(e); }
    let size;
    try { size = Number((await src.stat(BIG)).size); } catch (e) { throw answer(e); }
    // (what it holds, counted as it is: a source a host process grows
    // while it is staged holds more than the size reserved)
    let held = 0;
    const counts = this.quota != null && quotaRoot(p);
    if (counts) {
      try { this.quota.reserve(size, 1, 'copyfile', to.virtual); } catch (e) { throw answer(e); }
    }
    const made = {created: false, removed: false};
    let fh = null;
    const remove = async() => {
      // (only the file it made, where it really is: its descriptor's own
      // path on Linux, else its real path; by its identity where both ids
      // are known; where neither is -- this copy's case -- by that path, and
      // only a file on the stage's own volume, by its device id (two volumes
      // that report the same one are one here: docs/security-model.md,
      // "Volumes that report the same device id"): one there whose id is
      // known where the stage's isn't, or the reverse, is another file, and
      // it, or one another volume holds there, is left alone; a stage whose own id couldn't be read, at
      // its open nor again here, is kept. What a host process, or the module's next
      // worker past the restart's wait, could put there on that volume is
      // the documented race; a link, a folder or anything but a file there
      // is left alone)
      const proc = fh != null && process.platform === 'linux' ? await fsp.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null) : null;
      const at = proc || resolvedAt(p) || p.host;
      // (its own id, read again while it is open, where its open's read failed)
      if (fh != null && made.ident == null) made.ident = await fh.stat(BIG).catch(() => null);
      if (fh != null) { await fh.close().catch(() => {}); }
      if (!made.created || made.removed) return;
      // (a descriptor whose file is gone reads as its old path and
      // " (deleted)": nothing of the stage's is left there, and a file of
      // that name is never it)
      if (proc != null && proc.endsWith(' (deleted)')) return;
      const now = await lstatOrNull(at);
      if (made.ident == null || now == null || !now.isFile() || identity.differentKnownFile(now, made.ident) || now.dev !== made.ident.dev) return;
      made.removed = await fsp.unlink(at).then(() => true, () => false);
    };
    const settle = () => {
      if (counts) this.quota.settle(size, 1, made.created && !made.removed ? held : 0, made.created && !made.removed ? 1 : 0);
    };
    try {
      const o = await this.openNoting(p, c.O_RDWR | c.O_CREAT | c.O_EXCL | c.O_NONBLOCK | (c.O_NOFOLLOW || 0), 0o600, 'copyfile', true);
      fh = o.fh;
      made.created = o.created;
      made.ident = await fh.stat(BIG).catch(() => null);
      await this.verifyOpened(fh, p, 'copyfile', true, made);
      await pump(src, fh, (w) => { held += w; }, 0);
      // (on the disk before the destination is cut)
      await fh.sync();
    } catch (e) {
      await remove();
      settle();
      throw answer(e);
    }
    // (size: the bytes it holds, as staged -- a source grown since its
    // size was taken needs that much)
    return {fh, size: held, done: async(keep) => {
      if (keep) await fh.close().catch(() => {});
      else await remove();
      settle();
    }};
  }

  // Gives back what a successful removal or replacement freed.
  release(placed, usage) {
    if (this.quota != null && quotaRoot(placed) && (usage.bytes !== 0 || usage.entries !== 0)) this.quota.settle(0, 0, -usage.bytes, -usage.entries);
  }

  // the identities of the counted descriptors open, or null for none
  watched() {
    let keys = null;
    for (const e of this.entries()) if (e.counts && e.key != null) (keys || (keys = new Set())).add(e.key);
    return keys;
  }

  // the descriptors open, and those a close is draining
  entries() {
    return Array.from(this.fds.values()).concat(Array.from(this.draining));
  }

  // A removal gave a file's bytes back: a descriptor still open on it holds
  // a file no longer counted, so a cut through it gives nothing back again
  // (its nlink says the same where the system keeps it; this is the
  // broker's own record of the removals it made)
  givenBack(usage) {
    if (usage == null || usage.bytes === 0) return;
    // (a file's: the descriptors on it, by its identity; a directory's:
    // those on each file whose bytes its walk counted, by theirs)
    for (const e of this.entries()) {
      if (e.key == null) continue;
      if (e.key === usage.key || (usage.found != null && usage.found.has(e.key))) e.givenBack = true;
    }
  }

  // A size change to a counted file, through a descriptor or a truncating
  // open, is noted while it runs; end() says whether another change to the
  // same file ran beside it. A cut that overlapped one gives nothing back
  // then (it may have measured a size a write was about to pass, or another
  // cut already gave back). A change waits on another only for the window's
  // first size read (below), never for one to settle, so a write that never
  // settles holds up no call: it only keeps the cuts of its file from giving
  // bytes back.
  //
  // A window: from a note on the file while none is open until every one
  // begun in it has settled (done()). Its ledger: base, the size the
  // window's first change read; net, the sum of every quota change any
  // change of the window made for the file. A change begun while that first
  // read is out waits for it (ready) before its own read and change -- the
  // first is already reading, so this waits on no lock and no slot -- so no
  // change of the window lands before the base is read. No base when the
  // first change read none (a removal; a read that threw), or on a volume
  // with no file ids, where every file's identity is ino 0 and one file's
  // size could meet another's. A cut that gave nothing back beside another
  // is reconciled at the window's end: the file's size then, R, read
  // through a descriptor on it, and base + net - R given back, never less
  // than 0 (a host process that grew the file meanwhile is never charged,
  // and nothing is refused: over).
  //
  // Every change to the file's count is in net, or the window gives
  // nothing back:
  // - a write, at a position or at none, through an append descriptor or
  //   not: what it settled (write);
  // - a cut, shrinking or growing, a path's truncate (its own descriptor's
  //   cut): what it settled, growth and give-back (ftruncate);
  // - a truncating open (open, writeFile): what it gave back (open);
  // - a copy onto the file: what it settled (copyFile);
  // - a removal of the file -- unlink, rm, rename over it, or of any of
  //   its names, a hard link's other name included, all noted under the
  //   one key, dev:ino -- marks the window removed: nothing given back;
  // - a directory's removal begun or running in the window: nothing given
  //   back, and the marks (givenBack) a removal left on its descriptors:
  //   nothing given back;
  // - no other op changes a file's bytes in a counted root: a rename moves
  //   none (out of its root it is refused, EXDEV), a link counts an entry,
  //   and another session's broker counts its own partition of the quota.
  // Since every change of the window is in net, and the file was counted
  // at least base when its first change read it (over, never under), base
  // + net - R is what the window counted past the file's size: giving it
  // back leaves the file counted at least its size.
  sizeChange(key) {
    if (key == null) return NO_CHANGE;
    let rec = this.sizeChanges.get(key);
    if (rec == null) {
      rec = {open: 0, gen: 0, base: undefined, known: null, net: 0, cut: false, cutFh: null, removed: false, dirGen: this.dirRemovals.gen};
      // (a file with no file id -- 0 or all ones, lib/file-identity.js's
      // idKnown -- has no base: its key is every such file's on its volume)
      if (!idKnown({ino: inoOfKey(key)})) rec.base = null;
      this.sizeChanges.set(key, rec);
    }
    // (beside another change to the file -- a write, a cut, its removal,
    // one that ended but hasn't settled -- or a directory's removal: one in
    // flight at its start, or one begun before its end. One begun while the
    // window's reconcile reads is in the window, beside nothing: what it
    // settles is in net)
    const beside = rec.open > 0 || this.dirRemovals.active > 0;
    rec.open++;
    const gen = ++rec.gen;
    const dirRemovals = this.dirRemovals.gen;
    // (the first change sets the base, once: what it read, or none; a later
    // one begun before that waits for it)
    let know = null;
    if (gen === 1 && rec.base === undefined) {
      rec.known = new Promise((resolve) => { know = (size) => { if (rec.base === undefined) rec.base = size; resolve(); }; });
    }
    // (why the wait always ends: every op that notes a change -- write,
    // ftruncate, a truncating open, copyFile -- starts its size read in the
    // same turn as its note, with no await between, so when a later change
    // finds the base pending, the first's read is already running and needs
    // no lock, no slot and no queue. That read sits in a try whose finally
    // calls end() or done(), and removing() calls removes() at its note, so
    // the base is set on every path. A waiter that holds the broker's lock
    // -- a truncating open, a copy -- holds it while it waits)
    const ready = (gen !== 1 && rec.base === undefined) ? rec.known : null;
    let ended = null;
    let settled = false;
    const end = () => {
      if (know != null) know(null);
      if (ended != null) return ended;
      ended = beside || rec.gen !== gen || this.dirRemovals.gen !== dirRemovals;
      return ended;
    };
    return {
      end: end,
      ready: ready,
      // (the size this change read: the window's base, if it is the first)
      seen: (size) => { if (know != null) know(size == null ? null : Number(size)); },
      removes: () => { rec.removed = true; if (know != null) know(null); },
      // (on every path, a throw's included: net, what it settled for the
      // file; cut, a cut it withheld beside another -- the descriptor it
      // cut through, or true for one already closed. The last of the
      // window reconciles, and its op answers once that is done)
      done: (net, cut) => {
        if (settled) return Promise.resolve();
        settled = true;
        end();
        rec.net += net;
        if (cut != null) { rec.cut = true; if (cut !== true) rec.cutFh = cut; }
        rec.open--;
        return this.windowEnd(key, rec);
      }
    };
  }

  // A window's end: a cut it withheld is reconciled against the file's size
  // then (sizeChange)
  async windowEnd(key, rec) {
    if (rec.open > 0) return;
    // (no base: nothing to give back, so no read)
    if (rec.cut && typeof(rec.base) !== 'number') { rec.cut = false; rec.cutFh = null; }
    if (rec.cut) {
      const gen = rec.gen;
      const now = await this.sizeNow(key, rec.cutFh);
      // (a change begun meanwhile: the window goes on, and its end
      // reconciles; this read, from before it, gives nothing back)
      if (rec.gen !== gen) return;
      let marked = false;
      for (const e of this.entries()) if (e.key === key && e.givenBack === true) marked = true;
      if (now != null && !rec.removed && !marked && !this.closed && this.dirRemovals.gen === rec.dirGen && this.dirRemovals.active === 0) {
        const back = rec.base + rec.net - now;
        if (back > 0) this.quota.settle(0, 0, -back, 0);
      }
      rec.cut = false;
      rec.cutFh = null;
    }
    if (this.sizeChanges.get(key) === rec) this.sizeChanges.delete(key);
  }

  // The size of the file keyed so, read through a descriptor open on it --
  // the last withheld cut's, then any the broker holds on it, a closing one's
  // included -- by its own FileHandle: Node never runs it on a closed
  // descriptor (it refuses, EBADF) nor on a number reused since, and a
  // close waits for it. Null when none can say, or the file has no link
  // left (its removal gave it back).
  async sizeNow(key, cutFh) {
    const fhs = cutFh != null ? [cutFh] : [];
    for (const e of this.entries()) if (e.key === key) fhs.push(e.fh);
    for (const fh of fhs) {
      if (fh.fd === -1) continue;
      let st = null;
      try { st = await fh.stat(BIG); } catch (err) { continue; }
      if (fileKey(st) !== key) continue;
      return st.nlink > 0n ? Number(st.size) : null;
    }
    return null;
  }

  // A removal in a counted root (unlink, rm, rmdir, rename over a file):
  // what it removes is measured inside a note on it -- a file's, by its
  // identity, so only a cut of that file is beside it; a directory's, a
  // window every cut checks -- and it gives back and marks the descriptors
  // on what it gave back before the note ends. measure() answers the usage
  // ({bytes, entries, key | found}) or null; remove() removes.
  // (kind 'file': an op that removes no directory -- an unlink, an rm that
  // isn't recursive -- so a directory there is neither walked nor a window,
  // and the op answers; 'rename': one replaces only an empty directory, so
  // measured, never a window; syscall: the op's own call; other: a
  // rename's other end, which its measure looks at too)
  async removing(p, measure, remove, kind, syscall, other = null) {
    const first = await lstatOrNull(p.host);
    if (kind === 'file' && first != null && first.isDirectory()) return remove();
    const dir = first != null && first.isDirectory() && kind !== 'rename';
    const noted = (first != null && !dir) ? fileKey(first) : null;
    const change = noted != null ? this.sizeChange(noted) : null;
    if (change != null) change.removes();
    if (dir) { this.dirRemovals.active++; this.dirRemovals.gen++; }
    try {
      // (a failure on the way down answered by the call that failed, else
      // the op's own, naming the place as the module names it: a path under
      // this one or the other end as its own, a failure with no path as
      // this place, any other path not at all)
      let usage = await measure().catch((e) => {
        if (madeHere(e) || e == null || typeof(e.code) !== 'string' || !/^E[A-Z0-9]+$/.test(e.code)) throw e;
        const hp = this.ns.hostPath || posix;
        const at = typeof(e.path) !== 'string' ? p.virtual : (virtualUnder(e.path, p, hp) || virtualUnder(e.path, other, hp));
        throw nodeError(e.code, wordOf(e, syscall), at);
      });
      // (what it gives back is what it noted: a file swapped in at the name
      // after the first look -- a host's -- gives nothing back, over)
      if (usage != null && (dir ? usage.found == null : usage.key !== noted)) usage = null;
      await remove();
      if (usage != null) { this.release(p, usage); this.givenBack(usage); }
    } finally {
      if (dir) this.dirRemovals.active--;
      if (change != null) await change.done(0, null);
    }
  }

  async closeAll() {
    this.closed = true;
    this.sayNotShown();
    if (this.pinRegistry != null) this.pinRegistry.remove(this);
    // (registered until its last running hold is let go: giveRoots)
    if (this.rootHolds === 0) this.unregisterRoots(); else this.unregisterRoots.ended();
    const all = Array.from(this.fds.values());
    this.fds.clear();
    // (and any connect's pin its worker left)
    const pins = Array.from(this.pins.values());
    this.pins.clear();
    await Promise.all(all.map((e) => e.fh.close().catch(() => {})).concat(pins.map((pin) => pin.fh.close().catch(() => {}))));
  }
}

// (whether a write through an append descriptor lands at the end whatever
// its position: Linux's pwrite(2) appends on O_APPEND)
const APPEND_IGNORES_POSITION = process.platform === 'linux';

// (a change to a file that isn't counted: no note)
const NO_CHANGE = {end: () => false, ready: null, seen: () => {}, removes: () => {}, done: () => Promise.resolve()};

const SHARED = 'shared';
// A path on /data or /tmp, where the quota is counted: counted where the
// write lands, the root checkHost found, which an operator's link can make
// another than the one the virtual path names -- a declared folder's link
// into /data is counted, /data's link into a declared folder is not; as the
// walk at start measures, never following a link (docs/security-model.md).
// A place without one, in a root that names itself. (A name that is a link
// to nothing is never written through, in either mode -- danglingLeaf -- so
// the folder holding such a link never counts a file made elsewhere)
const quotaRoot = (p) => p != null && p.res != null && p.res.kind === 'root' && (p.root != null ? p.root : p.res.root).quota === true;
// (identity exact, as bigints: lib/file-identity.js; sizes and link counts
// read as Numbers where they are used)
const lstatOrNull = (p) => identStat(p).catch(() => null);
// (where the check reached a file: its real path where it resolved one, the
// name's own otherwise)
const resolvedAt = (x) => (x.ident != null && x.ident.resolved === true && typeof(x.real) === 'string') ? x.real : null;
const realOrHost = (x) => resolvedAt(x) || x.host;
// Whether the volume of a destination (at, a host path of hp's kind) of dstSize has room for the
// copy back, its source staged already: true, or the error code
// to fail with -- ENOSPC, or the code of a look that failed. The copy back
// takes what the source needs past what the cut frees, in whole blocks,
// and one block more.
async function roomForCopyBack(hp, at, size, dstSize) {
  const st = await fsp.statfs(hp.dirname(at), {bigint: true}).catch((e) => e);
  if (st instanceof Error) return typeof(st.code) === 'string' && /^E[A-Z0-9]+$/.test(st.code) ? st.code : 'EIO';
  const b = st.bsize > 0n ? st.bsize : 4096n;
  const blocks = (n) => (BigInt(Math.max(0, n)) + b - 1n) / b;
  const need = blocks(size) - blocks(dstSize) + 1n;
  return st.bavail >= need ? true : 'ENOSPC';
}
// A copy's staged source's name: its prefix, named in docs/security-model.md
// so a file left by a broker that stopped mid-copy can be recognised
const STAGE_PREFIX = '.countinghouse-copy-';
// A copy's stage path, name in the folder it goes in: the module's /data
// for a declared file; else beside the destination -- by the host's path
// rules (hostPath) for one outside every root named by a drive (its
// virtual path is its host path, namespace.js resolve), by the namespace's
// for any other
const stagePathOf = (to, hostPath, name) => {
  if (stagesInData(to)) return posix.join('/data', name);
  const pm = (to.res != null && to.res.kind === 'outside' && /^[a-zA-Z]:/.test(to.virtual)) ? hostPath : posix;
  return pm.join(pm.dirname(to.virtual), name);
};
// (a copy's destination that is a declared file: its folder isn't the
// module's, so its stage goes in the module's own /data)
const stagesInData = (to) => to.res != null && to.res.kind === 'root' && to.res.virtual === to.res.root.vroot;
// Every byte of one file into another, a buffer at a time: from position
// at (0) where given, else from the source's own position
async function pump(inFh, outFh, wrote, at) {
  const buf = Buffer.alloc(1024 * 1024);
  let pos = at == null ? null : at;
  for (;;) {
    const r = await inFh.read(buf, 0, buf.length, pos);
    if (r.bytesRead === 0) break;
    if (pos != null) pos += r.bytesRead;
    let done = 0;
    while (done < r.bytesRead) {
      const w = (await outFh.write(buf, done, r.bytesRead - done)).bytesWritten;
      done += w;
      wrote(w);
    }
  }
}
// (a status read that says the name isn't there)
const GONE = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);
// (one that says the name can't be reached: a mkdir couldn't have made it)
const UNREACHED = new Set(['EACCES', 'EPERM', 'ELOOP']);
// a file's identity as checkHost and the denied set take it
const identOf = (st) => ({dev: st.dev, ino: st.ino, key: fileKey(st), birthtimeMs: Number(st.birthtimeMs)});
// (what a component the walk takes can answer when it simply isn't there:
// the rest is taken as written, never reported)
const isWalkRace = (code) => code === 'ENOENT' || code === 'ENOTDIR';

// A refused open's own file, removed where its still-open descriptor really
// is (/proc/self/fd: Linux), only while that name is still the very file
// (dev and ino exact; the open descriptor keeps the inode from being
// reused). Elsewhere it stays: never removed by a path a host process can
// swap. A swap between the check and the unlink is the host race in
// docs/security-model.md. -> whether one was removed
// (Linux only: its descriptor names its file. Windows has none Node can
// read, and a removal by a path -- one a host process can swap -- could
// delete a file the module never made, so none is tried there; with an
// exclusive create never following a link (danglingLeaf), what is left is
// the documented host race -- C-win-excl, its medium)
async function removeOwn(fh) {
  if (process.platform !== 'linux') return false;
  const at = await fsp.readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
  const ident = await fh.stat(BIG).catch(() => null);
  if (typeof(at) !== 'string' || ident == null) return false;
  const st = await lstatOrNull(at);
  return (st != null && identity.sameKnownFile(st, ident)) ? fsp.unlink(at).then(() => true, () => false) : false;
}

// What removing a path gives back: a directory's subtree (bytes only for
// files whose every link is inside it, review I1), a file's size when it is
// the last link, one entry per name.
// (watch: the identities of the counted descriptors open, the ones a
// directory's walk reports finding)
async function removalUsage(placed, watch) {
  const st = await lstatOrNull(placed.host);
  if (st == null) return {bytes: 0, entries: 0};
  if (st.isDirectory()) {
    const sub = await spawnWalk.measure([[placed.host, placed.virtual]], {whollyInside: true, watch: watch});
    return {bytes: sub.bytes, entries: sub.entries + 1, found: sub.found};
  }
  return {bytes: (st.isFile() && st.nlink === 1n) ? Number(st.size) : 0, entries: 1, key: fileKey(st)};
}

// Whether a link target, in "/" segments, has one Windows takes as other
// than its text: trailing dots or spaces (trimmed by Win32 path rules; ".."
// itself is FB1's, refused anyway; "." is the directory), or a DOS device
// name as Win32 reads one: CON, PRN, AUX, NUL, COM0-9, LPT0-9 (and the
// superscript digits), any case, then spaces and any extensions (NUL.txt,
// NUL.tar.gz, CON .txt); CONIN$ and CONOUT$ bare only
const WIN_DEVICE = /^(?:(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(?:\..*)?|conin\$|conout\$)$/i;
// The module's own roots, by name (a declared root is the operator's)
const OWN_ROOTS = new Set(['app', 'data', 'tmp']);
// A namespace path with a ":" in a segment: an NTFS stream on Windows
function hasStream(p) {
  return p.split('/').some((s) => s.includes(':'));
}
function windowsTrims(target) {
  return target.split('/').some((s) => s !== '.' && s !== '' && (/[. ]$/.test(s) || WIN_DEVICE.test(s)));
}
// A Windows link's target as the system takes it, for the forms it takes
// as text alone, from the folder holding the link (at, a host path on a
// drive letter): a relative target, "\" between its names and any ".."
// that stays on the link's drive; a drive letter's absolute path (C:\...,
// or \\?\C:\... as Node writes one, should the text keep it) whose names
// are plain. Any
// other form is null: a "\"-rooted path (Windows takes it on the link's
// volume, which the text doesn't name; \Device\...), a UNC or device path,
// a link in a folder on a network share (its real path, by nativeOf, with
// no drive letter, a mapped drive's included), a drive with no "\" after
// it, "/" anywhere, an empty name, "." or ".." in
// an absolute path, a ".." past the drive's root or one that climbs out of
// the link's volume (any folder its ".." climbs through on another volume
// than the link's folder, by devOf -- each one, since a volume can be
// mounted at more than one folder: a volume mounted at a folder, where the
// text and Windows may part; a stat that fails says the same), a ":" in a
// name (a stream), a name Windows trims or reads as a device, or below
// the root its text lands in one that may be a short (8.3) name -- "~" and
// a digit -- which Windows matches to a long name the text doesn't give.
// A target whose text lands in no root (inRoot: that root's real path, or
// true; with none given, no place is in a root) is null before any volume
// is asked: the volumes are looked at only
// for a target that would lead back in. (Only the walk for a
// path whose folder on the way isn't there yet takes a target so: the other
// walks leave a Windows link to the system -- dotDotOutside,
// symlinkLandsInRoot)
async function winLinkTarget(at, link, devOf = volumeOf, inRoot = () => false, nativeOf = nativeRealOf) {
  let t = String(link);
  if (/^\\\\\?\\[A-Za-z]:\\/.test(t)) t = t.slice(4);
  if (t.includes('/')) return null;
  const abs = /^[A-Za-z]:\\/.test(t);
  const names = (abs ? t.slice(3) : t).split('\\');
  if (names.some((n) => n === '' || n.includes(':'))) return null;
  if (names.some((n) => n !== '.' && n !== '..' && (/[. ]$/.test(n) || WIN_DEVICE.test(n)))) return null;
  if (abs && names.some((n) => n === '.' || n === '..')) return null;
  const from = hostPath.win32.dirname(String(at));
  if (!/^[A-Za-z]:\\/.test(from)) return null;
  // (a link on a network share, by a mapped drive letter as well: the
  // folder's real path as the system gives it (nativeOf) has no drive
  // letter. There a junction leads where the server takes it, and a
  // symbolic link where its policy lets one lead, if anywhere: never
  // where the text says on this machine)
  const native = await nativeOf(from);
  if (native == null || !/^[A-Za-z]:\\/.test(native)) return null;
  // (the place in a root, and below that root's real path no name that
  // may be a short one: a root's own path can hold one, as the real path
  // it was given by keeps it)
  const placed = async(x) => {
    const r = inRoot(x);
    if (!r) return null;
    const below = typeof(r) === 'string' ? x.slice(r.length) : x.slice(3);
    return below.split('\\').some((n) => /~\d/.test(n)) ? null : x;
  };
  if (abs) return placed(t);
  const start = from.slice(3).split('\\').filter((n) => n !== '');
  const stack = start.slice();
  let top = stack.length;
  for (const n of names) {
    if (n === '.') continue;
    if (n !== '..') stack.push(n);
    else if (stack.pop() === undefined) return null;
    else top = Math.min(top, stack.length);
  }
  const lands = await placed(from.slice(0, 3) + stack.join('\\'));
  if (lands == null) return null;
  if (top < start.length) {
    const levels = [];
    for (let k = top; k < start.length; k++) levels.push(from.slice(0, 3) + start.slice(0, k).join('\\'));
    const [vol, ...there] = await Promise.all([devOf(from), ...levels.map((d) => devOf(d))]);
    if (vol == null || there.some((d) => d == null || d !== vol)) return null;
  }
  return lands;
}
// (a folder's volume: its device id, following a link or a mount point at
// it -- on Windows the volume's serial; null where it can't be read)
const volumeOf = (p) => fsp.stat(p, BIG).then((st) => st.dev, () => null);
// (a folder's real path as the system gives it -- libuv's, by the open
// handle, as fs/promises' realpath reads it: \\server\share\... for a
// folder on a share, by a mapped drive letter too; null where it can't be
// had, a look the permission model refuses included)
const nativeRealOf = (p) => fsp.realpath(p).catch(() => null);

const EXCL = 'exclusive';
const NONE = 'none';

// Each operation: lock mode (or a function of its args), and run(args).
// A path's file, links followed, or null when there is none (no such name,
// or a folder on the way that isn't one); any other failure throws
async function statOrNone(p) {
  try {
    return await fsp.stat(p, {bigint: true});
  } catch (e) {
    if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw e;
  }
}
// Linux's O_PATH (a handle on the file itself, opened as a connect resolves
// its path, without opening the file), and /proc/self/fd, by which a
// connect reaches exactly the file a handle holds: a connect is pinned to
// the file checked (connectTarget). Elsewhere neither is there, and the
// connect goes by its path, checked just before.
const O_PATH = process.platform === 'linux' ? 0o10000000 : null;
const PIN_DIR = '/proc/self/fd/';
// (the most connects one worker can have between their check and their
// connect at once: each is a sync call, so one is the most a worker makes;
// the rest is for a pin a worker that ended left, until its broker closes)
const MAX_PINS = 16;
// Whether this process may look at a path at all: under --hardened Node's
// permission model refuses the main thread a path outside its grants. Such
// a check is never tried: it is a check not made (connectTarget), as one
// checked-fs refuses is.
const readAllowed = (p) => process.permission == null || process.permission.has('fs.read', p);
// (a pin past this age is one no worker can still use: its connect would
// have been made at once, and the worker's own wait for the check ended by
// now (lib/fs-broker/client.js, the sync call's backstop, 35 s). A check
// that finished only after that -- an open held by a mount that stalled --
// pinned a file no one will connect by or let go of; the next check closes
// it, so such pins never fill the cap)
const PIN_ORPHAN_MS = 40000;
// Whether a connect to a host path asks about any place outside the module's
// folders (its namespace's roots, a closed declared one not among them), by
// the walk the kernel makes: one name at a time, '..' and each link as it is
// met, never by where the path ends (a path through a place outside and back,
// or a link outside to a file inside, asks about that place). The path must
// begin, name for name, with a root's host or real path; any other is
// outside (a root's own ancestors are walked only on the way down into it).
// From that root's real path: '..' is the parent of the real path walked so
// far (it holds no links); a name is looked at with lstat; a link is read
// and its target walked in its place (an absolute one must begin with a
// root, as the path must); a name not there, or a name past one that is no
// folder, ends the walk where the kernel's lookup stops. Every place the walk
// reaches must be inside. pinned is the file the check held: it must be the
// file the path reaches by the kernel's real path, and the walk must end at
// it, the same device and inode, or the path changed between the two looks:
// null. A look that fails otherwise (under --hardened, a path
// outside Node's grants), a path longer than PATH_CUT or a walk of more than
// MAX_WALK names, links counted, answers null: the check couldn't be made.
// A root the walk reaches is looked at as a file call looks at its root
// (moved, the broker's rootOut: rootPlace -- held closed at start, its way
// leading elsewhere since, a name on its way changed, its real path no
// longer its own): one out of place is outside, each looked at once for a
// check, a throw counting as out. Each name's place is judged before it is
// looked at, so a name in a place outside is outside whether or not it is
// there.
// (POSIX only: on Windows the worker asks nothing.)
// -> true, false or null
const MAX_WALK = 256;
async function outsideReal(ns, target, pinned, moved) {
  if (typeof(target) !== 'string' || target.length > PATH_CUT) return null;
  if (pinned != null) {
    // (the file held is the one the path, as given, reaches now by the
    // kernel's real path: a path with none -- a connection's
    // /proc/self/fd entry -- or one changed between the two looks, null)
    let s;
    try { s = await fsp.stat(await fsp.realpath(target), {bigint: true}); } catch (e) { return null; }
    if (s.dev !== pinned.dev || s.ino !== pinned.ino) return null;
  }
  const seen = new Map();
  const out = async(real) => {
    const root = ns.rootForReal(real);
    if (root == null || root.closed === true) return true;
    if (typeof(moved) !== 'function') return false;
    if (!seen.has(root)) seen.set(root, await Promise.resolve().then(() => moved(root)).then((m) => m !== false, () => true));
    return seen.get(root);
  };
  const under = (q, at) => q === at || q.startsWith(at === '/' ? '/' : `${at}/`);
  // (the root a path begins with, by whole names: the longest such host or
  // real path; its rest, as names, '.' and empty ones dropped)
  const enter = (p) => {
    let found = null;
    for (const r of ns.roots) {
      for (const at of [r.host, r.real]) {
        if (typeof(at) === 'string' && at !== '' && under(p, at) && (found == null || at.length > found.at.length)) found = {real: r.real, at};
      }
    }
    if (found == null) return null;
    return {real: found.real, names: p.slice(found.at.length).split('/').filter((n) => n !== '' && n !== '.')};
  };
  const first = enter(target);
  if (first == null || (await out(first.real))) return true;
  let at = first.real;
  let names = first.names;
  let steps = 0;
  while (names.length > 0) {
    if (++steps > MAX_WALK) return null;
    const name = names.shift();
    if (name === '..') {
      at = hostPath.dirname(at);
      if (await out(at)) return true;
      continue;
    }
    const next = at === '/' ? `/${name}` : `${at}/${name}`;
    if (await out(next)) return true;
    let st;
    try {
      st = await fsp.lstat(next, {bigint: true});
    } catch (e) {
      if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return null;
      // (the kernel's lookup stops here, in a folder inside; a file held
      // means the path changed between the two looks)
      return pinned != null ? null : false;
    }
    if (st.isSymbolicLink()) {
      let to;
      try { to = await fsp.readlink(next); } catch (e) { return null; }
      if (typeof(to) !== 'string' || to === '') return null;
      if (to[0] === '/') {
        const into = enter(to);
        if (into == null || (await out(into.real))) return true;
        at = into.real;
        names = into.names.concat(names);
      } else {
        names = to.split('/').filter((n) => n !== '' && n !== '.').concat(names);
      }
      continue;
    }
    if (names.length > 0 && !st.isDirectory()) return pinned != null ? null : false;
    at = next;
  }
  if (pinned != null) {
    let s;
    try { s = await fsp.stat(at, {bigint: true}); } catch (e) { return null; }
    if (s.dev !== pinned.dev || s.ino !== pinned.ino) return null;
  }
  return false;
}
// Whether the socket at a host path (a module's connect, its relative path
// already resolved by the worker) is one of the denied ones: the same file
// (device and inode, links followed: a link to it or to its folder, a
// /proc/self/root/... spelling, a hard link). A denied socket not there now
// (a Redis restarting, or not started yet) is matched by the path the
// target resolves to instead. A target that isn't there, or a folder on its
// way that isn't one, answers no: the connect fails at the kernel as it
// would. Any other failure to look, at the target or at a denied socket,
// answers 'unchecked' (refused: a check that can't be made).
// -> boolean, or 'unchecked'
async function socketIsDenied(target, denied, look = statOrNone) {
  let t;
  try { t = await look(target); } catch (e) { return 'unchecked'; }
  let resolved;
  for (const d of denied) {
    let s;
    try { s = await look(d); } catch (e) { return 'unchecked'; }
    if (s != null) {
      if (t != null && s.dev === t.dev && s.ino === t.ino) return true;
      continue;
    }
    if (resolved === undefined) resolved = require('../module-sandbox-config').resolvedSocketPath(target);
    if (resolved != null && (resolved === d || resolved === require('../module-sandbox-config').resolvedSocketPath(d))) return true;
  }
  return false;
}

// connectTarget's answer, before its hold: `this` is the broker.
async function connectAnswer(target) {
  if (typeof(target) !== 'string' || target === '' || !hostPath.isAbsolute(target)) throw nodeError('EINVAL', 'connect');
  const denied = this.deniedSockets();
  if (!Array.isArray(denied)) return 'unchecked';
  // (a check that can't be made: while a Redis socket is denied, the path
  // could be it, and it is refused; with none denied, the connect goes by
  // its path, judged as outside)
  const notMade = denied.length > 0 ? 'unchecked' : 'outside:false';
  if (!readAllowed(target) || !denied.every(readAllowed)) return notMade;
  const mark = (outside, answer) => (outside ? `outside:${answer}` : answer);
  if (O_PATH == null) {
    const is = denied.length === 0 ? false : await socketIsDenied(target, denied);
    if (is !== false) return is;
    const outside = await outsideReal(this.ns, target, null, (r) => this.rootOut(r));
    return outside == null ? notMade : mark(outside, false);
  }
  if (this.closed) throw nodeError('EIO', 'connect');
  const now = this.now();
  for (const [fd, pin] of Array.from(this.pins)) {
    if (now - pin.at <= PIN_ORPHAN_MS) continue;
    this.pins.delete(fd);
    await pin.fh.close().catch(() => {});
  }
  if (this.pins.size >= MAX_PINS) return notMade;
  let fh;
  try {
    fh = await fsp.open(target, O_PATH);
  } catch (e) {
    if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return notMade;
    const outside = await outsideReal(this.ns, target, null, (r) => this.rootOut(r));
    return outside == null ? notMade : mark(outside, e.code);
  }
  let pinned = false;
  try {
    const t = await fh.stat({bigint: true});
    for (const d of denied) {
      const s = await statOrNone(d);
      if (s != null && s.dev === t.dev && s.ino === t.ino) return true;
    }
    const outside = await outsideReal(this.ns, target, t, (r) => this.rootOut(r));
    if (outside == null) return notMade;
    if (this.closed) throw nodeError('EIO', 'connect');
    if (this.pins.size >= MAX_PINS) return notMade;
    this.pins.set(fh.fd, {fh, at: this.now()});
    pinned = true;
    return mark(outside, `${PIN_DIR}${fh.fd}`);
  } catch (e) {
    if (madeHere(e)) throw e;
    return notMade;
  } finally {
    if (!pinned) await fh.close().catch(() => {});
  }
}

const OPS = {
  // A module worker's connect to a Unix socket path, asked before it is made
  // (lib/module-lockdown.js, the Pipe handle's connect), for every path a
  // module connects to, in audit and enforce. On Linux the path is opened as
  // the connect would resolve it (O_PATH), and its file compared with each
  // denied Redis socket's (device and inode: any link, a hard link, a
  // /proc/self/root/... spelling); when it isn't one, the handle is kept and
  // the answer is the path that reaches that very file, /proc/self/fd/N,
  // which the worker connects by and then lets go of (connectDone). So
  // nothing the module changes between the check and the connect -- a link
  // it repoints, a file it renames over the name -- changes where the
  // connect lands. A path with no file answers its code (ENOENT, ENOTDIR),
  // as the connect would.
  // A denied socket that isn't there now is not matched by its path here, as
  // socketIsDenied matches it: the file pinned is then not that socket, and
  // the connect, made to that file, can't reach one made later.
  // Elsewhere the path is checked as it is (socketIsDenied), and the
  // connect goes by it: false. true: refused, it is the socket.
  // Each answer but true and 'unchecked' is marked 'outside:' when the
  // connect's path asks about any place outside the module's folders
  // (outsideReal: every place the kernel's walk to it passes, a root moved
  // since its start outside too): the worker then reports it, and under
  // enforce answers EACCES whatever the connect's outcome but a connection,
  // every refusal completing alike, so a module can't learn what a host
  // path holds.
  // A check that can't be made (a path it can't look at -- under --hardened,
  // any path outside Node's grants -- the cap on pins reached) answers
  // 'unchecked' while a Redis socket is denied: refused. With none denied it
  // answers 'outside:false': the connect goes by its path, judged as
  // outside. A throw, but the broker's own close, answers 'unchecked'.
  // Every answer outside the module's folders but a pin, true and
  // 'unchecked' among them, carries, after '#', the number of a file held
  // while the connect is made (holdFor), which the
  // worker lets go of as it does a pin (connectDone) once the connect is
  // made; a broker at its cap on pins, or with no O_PATH, holds none.
  connectTarget: {lock: NONE, async run(a) {
    // (no path to ask about -- the worker sends every path absolute -- is
    // refused as it was given)
    if (typeof(a[0]) !== 'string' || a[0] === '' || !hostPath.isAbsolute(a[0])) throw nodeError('EINVAL', 'connect');
    // (a throw but the broker's own close -- the worker ending, when nothing
    // can be held -- is a check not made, held as any other: so no throw a
    // path could lead to answers apart)
    let answer;
    try {
      answer = await connectAnswer.call(this, a[0]);
    } catch (e) {
      if (this.closed) throw e;
      answer = 'unchecked';
    }
    // (inside the module's folders, or carrying its own pin: as it is)
    if (answer === false) return answer;
    if (typeof(answer) === 'string' && !answer.startsWith('outside:') && answer !== 'unchecked') return answer;
    if (typeof(answer) === 'string' && answer.startsWith(`outside:${PIN_DIR}`)) return answer;
    return this.holdFor(answer);
  }},
  // The connect connectTarget pinned has been made (or failed): its handle
  // is let go. A path that isn't one of this broker's pins changes nothing.
  connectDone: {lock: NONE, async run(a) {
    if (typeof(a[0]) !== 'string' || !a[0].startsWith(PIN_DIR)) return false;
    const fd = Number(a[0].slice(PIN_DIR.length));
    const pin = this.pins.get(fd);
    if (pin == null) return false;
    this.pins.delete(fd);
    await pin.fh.close().catch(() => {});
    return true;
  }},
  access: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'access');
    if (p.host == null) return true;
    return this.run(p, 'access', () => fsp.access(p.host, a[1]).then(() => true));
  }},
  exists: {lock: SHARED, async run(a) {
    try {
      const p = await this.place(a[0], 'r', 'access');
      if (p.host != null) await fsp.access(p.host);
      return true;
    } catch (e) { return false; }
  }},
  stat: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'stat');
    const big = !!(a[1] && a[1].bigint);
    if (p.host == null) return ancestorStats(big);
    // (a separator asks for a directory: a file is ENOTDIR, as Node answers)
    const sep = withSeparator(this.ns, a[0]);
    return this.run(p, 'stat', () => fsp.stat(p.host, {bigint: big}).then((s) => {
      if (sep != null && !s.isDirectory()) throw nodeError('ENOTDIR', 'stat', sep);
      return statsOut(s, big);
    }));
  }},
  lstat: {lock: SHARED, async run(a) {
    // (a path ending in a separator asks for the directory a link there
    // leads to, as Node's lstat answers: followed, as stat follows -- A8)
    const given = withSeparator(this.ns, a[0]);
    if (given != null) {
      const p = await this.place(a[0], 'r', 'lstat');
      const big = !!(a[1] && a[1].bigint);
      if (p.host == null) return ancestorStats(big);
      return this.run(p, 'lstat', async() => {
        const st = await fsp.stat(p.host, {bigint: big}).catch((e) => { throw (typeof(e.code) === 'string' ? nodeError(e.code, 'lstat', given) : e); });
        // (the separator asks for a directory: anything else is ENOTDIR, as
        // Node answers)
        if (!st.isDirectory()) throw nodeError('ENOTDIR', 'lstat', given);
        return statsOut(st, big);
      });
    }
    const p = await this.place(a[0], 'r', 'lstat', false);
    const big = !!(a[1] && a[1].bigint);
    if (p.host == null) return ancestorStats(big);
    return this.run(p, 'lstat', () => fsp.lstat(p.host, {bigint: big}).then((s) => statsOut(s, big)));
  }},
  realpath: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'realpath');
    if (p.host == null) return p.virtual;
    return this.run(p, 'realpath', () => fsp.realpath(p.host).then((r) => this.out(r, p)));
  }},
  readlink: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'readlink', false);
    // (an ancestor is a directory, never a link: EINVAL, as Node answers)
    if (p.host == null) throw nodeError('EINVAL', 'readlink', p.virtual);
    return this.run(p, 'readlink', async() => {
      return readlinkAnswer(this.ns, await fsp.readlink(p.host));
    });
  }},
  readdir: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'scandir');
    const opts = a[1] || {};
    if (p.host == null) {
      const kids = p.res.children;
      return opts.withFileTypes ? kids.map((k) => ({name: k.name, type: k.type, parentPath: p.virtual})) : kids.map((k) => k.name);
    }
    return this.run(p, 'scandir', async() => {
      const out = [];
      // Nothing in a protected path (ch-local's home, every module's code and
      // data, the store, ...) is listed, or walked into, from above it
      // (#253's security review, F2): decided on real paths -- the starting
      // directory's, each subdirectory's before it is walked, and a linked
      // entry's -- never on the path as the module gave it, which a symlink
      // can lead anywhere. The listing keeps the module's own spelling.
      const guarded = this.deniedTrees != null || this.installSecrets != null;
      const realOf = (d) => fsp.realpath(d).catch(() => null);
      // (the starting directory's own errno, unreported, when it is missing,
      // not a directory or a loop: the path is the module's own, and a
      // library walking a tree reads ENOENT as "nothing there" -- the final
      // pass on the sandbox, A1; anything else realpath answers is EACCES)
      let start = p.host;
      if (guarded) {
        try {
          start = await fsp.realpath(p.host);
        } catch (e) {
          if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) throw nodeError(e.code, 'scandir', p.virtual);
          this.report('denied', p.virtual);
          throw nodeError('EACCES', 'scandir', p.virtual);
        }
        if (await this.inDeniedTree(start)) {
          this.report('denied', p.virtual);
          throw nodeError('EACCES', 'scandir', p.virtual);
        }
      }
      // breadth first, one directory at a time, stopping at the cap (review I5)
      const queue = [[start, p.host, '']];
      while (queue.length > 0) {
        const [real, dir, rel] = queue.shift();
        const list = await fsp.readdir(real, {withFileTypes: true});
        // (one memo per folder of the walk: its checks look at each place once;
        // an entry's keys are let go after its check, dropKeys)
        const memo = new Map();
        for (const d of list) {
          if (out.length >= this.maxEntries) throw nodeError('ENOBUFS', 'scandir', p.virtual);
          let childReal = `${real}/${d.name}`;
          if (guarded) {
            if (d.isSymbolicLink() || d.isDirectory()) childReal = await realOf(childReal);
            // a link that leads into a protected path is not listed; one whose
            // target can't be resolved (dangling, a loop) is listed as the
            // link it is, and never walked into. A check that failed refuses
            // the walk: an entry is never left out for it.
            const inTree = childReal != null ? await this.inDeniedTree(childReal, null, memo) : false;
            dropKeys(memo);
            if (inTree === CHECK_FAILED) {
              this.report('denied', p.virtual);
              throw nodeError('EACCES', 'scandir', p.virtual);
            }
            if (inTree) continue;
            if (childReal == null && d.isDirectory()) continue;
          }
          const relName = rel === '' ? d.name : `${rel}/${d.name}`;
          out.push(opts.withFileTypes ? {name: d.name, type: direntType(d), parentPath: this.out(dir, p)} : relName);
          if (opts.recursive && d.isDirectory()) queue.push([childReal, `${dir}/${d.name}`, relName]);
        }
      }
      return out;
    });
  }},
  statfs: {lock: SHARED, async run(a) {
    const p = await this.place(a[0], 'r', 'statfs');
    // (an ancestor has no host of its own: the filesystem its /data is on)
    const host = p.host != null ? p.host : this.ns.roots.find((r) => r.name === 'data').host;
    return this.run(p, 'statfs', () => fsp.statfs(host).then((s) => Object.assign({}, s)));
  }},

  mkdir: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'mkdir', false);
    // a recursive mkdir creates each missing component
    let missing = 1;
    // (the folders a recursive mkdir may make, nearest the root last)
    const made = [];
    if (this.quota != null && quotaRoot(p) && a[1] != null && a[1].recursive) {
      missing = 0;
      // up the host path by the host's rules (backslashes on Windows).
      // Counted along the path the module named, in the root it lands in
      // (quotaRoot): every missing folder lies past the last name that is
      // there, a link the operator made among them, since nothing is under
      // a folder that isn't there -- so the lstats, which follow such a
      // link, count exactly the folders the mkdir makes where it lands
      const hp = this.ns.hostPath || posix;
      for (let h = p.host; h !== p.res.root.host && h !== hp.dirname(h) && (await lstatOrNull(h)) == null; h = hp.dirname(h)) { missing++; made.push(h); }
    }
    // A recursive mkdir makes each missing folder in turn, from the root
    // end, so one refused part-way (its leaf's name too long, say) leaves the
    // folders it made: each counts, nearest the root first, up to the first
    // that isn't a folder there or can't be reached. A status that can't be
    // read otherwise counts that one and every one past it, which it may
    // have made, and ends the count: over, never under. (A folder another
    // writer made at one of these names meanwhile counts again: over.)
    const left = async() => {
      let entries = 0;
      for (let i = made.length - 1; i >= 0; i--) {
        let st = null;
        try { st = await identStat(made[i]); } catch (e) {
          if (GONE.has(e.code) || UNREACHED.has(e.code)) break;
          entries += i + 1;
          break;
        }
        if (!st.isDirectory()) break;
        entries++;
      }
      return {bytes: 0, entries: entries};
    };
    // (a mkdir in a declared root: each folder it made, checked once made --
    // madeInPlace; a recursive one refused part-way, refusedInPlace)
    const placed = this.declaredPlace(p);
    const recursive = a[1] != null && a[1].recursive === true;
    return this.counted(p, 0, missing, 'mkdir',
      () => this.run(p, 'mkdir', () => fsp.mkdir(p.host, a[1]).then(async(r) => {
        if (placed && (r != null || !recursive)) await this.madeInPlace(p, recursive ? r : p.host, 'mkdir', true);
        return r == null ? undefined : this.out(r, p);
      }, async(e) => {
        if (placed && recursive) await this.refusedInPlace(p);
        throw e;
      })), null, made.length > 0 ? left : null);
  }},
  mkdtemp: {lock: EXCL, async run(a) {
    // (the final pass on the sandbox, A2) A prefix ending in a separator
    // names a directory to make the new one inside, as Node's docs advise
    // (mkdtemp(os.tmpdir() + sep)): the namespace's resolve drops the
    // separator, so it is put back on the host side. A prefix naming a root
    // itself would make a sibling of the root, outside it: refused, as a
    // write outside the roots is. A directory made where the namespace has
    // no name for it is removed and refused, never answered as the prefix.
    // The prefix's directory is then the parent of what is made: placed
    // following its links, so a link there is judged by where it leads, and
    // made at the real path the check reached (a link out is refused, as a
    // write through one is), and answered in the module's own spelling, the
    // prefix and the new name, as Node answers. Off follows nothing; the
    // namespace's own refusals (a root's name, a made directory it has no
    // name for) hold in every mode.
    const res = this.ns.resolve(a[0], this.cwd);
    // (a path past 32,767 UTF-16 units or a name past 255, with the six
    // characters the system adds: as place answers it)
    if (res.kind === 'too-long' || tooLong(`${pathString(a[0])}XXXXXX`)) throw nodeError('ENAMETOOLONG', 'mkdtemp', cutAt(res.virtual, REPORT_TARGET_MAX));
    // (the prefix as a path: a Buffer's text, a string as it is)
    const given = pathString(a[0]);
    // (a backslash is a separator on Windows only; on POSIX a name's character)
    const inside = (this.ns.win32 ? /[\\/]$/ : /\/$/).test(given);
    // (the prefix's last name and the folder holding it, from the string as
    // given, as Node's mkdtemp appends to it: a last name of "." or ".." is
    // a name in that folder, never the folder or its parent)
    const last = given.split(this.ns.win32 ? /[\\/]/ : '/').pop();
    const holder = given.slice(0, given.length - last.length);
    const folder = holder === '' ? './' : holder;
    const dotted = last === '.' || last === '..';
    const held = this.ns.resolve(folder, this.cwd);
    // (the prefix as answers name it: resolved, but a last name of "." or
    // ".." kept, as the module gave it)
    const named = (!inside && dotted) ? `${held.virtual.replace(/\/$/, '')}/${last}` : res.virtual;
    const refuse = () => {
      this.report('denied', named);
      return nodeError(this.enforce ? 'EROFS' : 'EACCES', 'mkdtemp', named);
    };
    // (a prefix in a root whose folder is in no root, whatever kind of
    // no-root that folder is, one the namespace refuses too: resolving is
    // by the text, so that is a last ".." back into a root, or a folder the
    // namespace refuses -- on Windows one holding a "\" -- before a root's
    // name by any spelling, as declared, another case, a trailing dot, an
    // 8.3 name. Never placed as the prefix itself, which a root found by
    // its file id would take in, making the folder beside it in the root
    // holding it. A name in a folder that is in a root is judged in that
    // folder, below. Off places the prefix as given, so there a root's own
    // name is refused however it is spelled)
    if (!inside && res.kind === 'root' && (this.mode === 'off' ? res.virtual === res.root.vroot : held.kind !== 'root')) throw refuse();
    // (a prefix without a trailing separator makes its folder in the folder
    // holding the prefix's last name: placed, judged and counted there --
    // whatever that last name is, a root's own by any case among them -- and
    // made at that folder's real path plus the last name, as a prefix with a
    // trailing separator is made in the folder it names. Its refusals name
    // the module's prefix; the reports, the folder judged. The stream check
    // is the whole prefix's: a ":" in its last name makes a stream (one in
    // the folder's is the folder's own check, reported once). Off follows
    // nothing: the prefix as given)
    let leaf = '';
    let p;
    // (every answer of the folder's -- its placing, the quota, the mkdtemp
    // itself -- names the module's prefix, as Node's mkdtemp does)
    // (Node's permission model's refusal answers as checkHost answers it:
    // ENOENT, never the host path it names; an answer rewrite made from one
    // names the prefix too)
    const readdress = (e) => (e != null && e.code === REFUSED_BY_NODE) ? nodeError('ENOENT', 'mkdtemp', named)
      : (e != null && typeof(e.code) === 'string' && /^E[A-Z0-9]+$/.test(e.code) && typeof(e.errno) === 'number')
        ? Object.assign(nodeError(e.code, 'mkdtemp', named), e.winStream ? {winStream: true} : {}) : e;
    // (chosen by the folder: a last name of ".." right after a root's own
    // name is a name in that root, though the whole prefix resolves above it)
    // (a prefix outside every root -- a drive-relative one on Windows, whose
    // folder splits as the cwd -- is never placed by that folder)
    const byFolder = !inside && res.kind !== 'outside' && held.kind === 'root' && this.mode !== 'off';
    if (byFolder) {
      leaf = last;
      if (!hasStream(held.virtual)) this.streamCheck(res, (code) => nodeError(code, 'mkdtemp', named));
      p = await this.place(folder, 'w', 'mkdtemp', undefined, undefined, true).catch((e) => { throw readdress(e); });
    } else {
      p = await this.place(a[0], 'w', 'mkdtemp', !inside ? false : undefined, undefined, inside);
    }
    // (the write guards -- the pin records' tree, every folder above a
    // protected path, the module's own package.json -- judged on the entry
    // made in the folder, as mkdir judges its new name: a folder above a
    // protected path takes new entries, and is never itself renamed here.
    // The folder by its real path as the kernel gives it now (fs.realpath,
    // native), never as spelled; a folder without one answers as Node's
    // mkdtemp would, naming the prefix)
    const asDir = inside || byFolder;
    if (asDir && p.res.kind === 'root' && this.mode !== 'off') {
      const hp = this.ns.hostPath || posix;
      // (a root itself that Node's permission model refuses to look at --
      // nodejs/node#66812 -- by its real path from spawn, where it is in
      // place, as checkHost takes such a parent)
      const real = await fsp.realpath(typeof(p.real) === 'string' ? p.real : p.host).catch(async(e) => {
        if (e.code === REFUSED_BY_NODE && p.root != null && p.real === p.root.real && (await this.rootPlace(p.root)) === 'in') return p.real;
        throw readdress(e);
      });
      if (await this.writeDenied(hp.join(real, `${leaf}XXXXXX`), null)) {
        this.report('denied', p.virtual);
        throw nodeError('EACCES', 'mkdtemp', named);
      }
    }
    const sep = (this.ns.hostPath || posix).sep;
    const inRoot = p.res.kind === 'root';
    const viaReal = asDir && inRoot && this.mode !== 'off' && typeof(p.real) === 'string';
    const dir = viaReal ? p.real : p.host;
    const prefix = asDir && dir != null ? dir + sep + leaf : dir;
    const made = this.counted(p, 0, 1, 'mkdtemp', () => this.run(p, 'mkdtemp', async() => {
      const r = await fsp.mkdtemp(prefix);
      // (made in the directory place approved: the prefix's own name, then
      // the new one)
      if (viaReal) return `${p.virtual === '/' ? '' : p.virtual}/${(this.ns.hostPath || posix).basename(r)}`;
      if (inRoot && this.ns.toVirtual(r) == null) {
        await fsp.rmdir(r).catch(() => {});
        throw refuse();
      }
      return this.out(r, p);
    }));
    // (the permission model's refusal answered as ENOENT on either path)
    return made.catch((e) => { throw (byFolder || (e != null && e.code === REFUSED_BY_NODE) || fromRefusal(e)) ? readdress(e) : e; });
  }},
  rmdir: {lock: EXCL, async run(a) {
    // (Node 22 and 24 still honour {recursive: true}, deprecated, as rm of a
    // directory -- the final pass on the sandbox, A6)
    if (a[1] != null && typeof(a[1]) === 'object' && a[1].recursive === true) {
      const p = await this.place(a[0], 'w', 'rmdir', false);
      if (this.isRoot(p) || await this.isPinned(p)) throw nodeError('EBUSY', 'rmdir', p.virtual);
      // (Node's own: lstat the path, its error said as lstat's; not a
      // directory, the plain rmdir answers -- ENOTDIR for a file, ENOENT on
      // Windows, where a directory link or junction is removed. Every form
      // answers as Node's callback and sync forms do: Node's promise form
      // stats, following a link to a directory, and this one never follows
      // a difference kept on purpose; the high on this change, F5)
      const st = await this.run(p, 'lstat', () => fsp.lstat(p.host));
      if (!st.isDirectory()) {
        // (a link the plain rmdir removes gives its entry back)
        await this.run(p, 'rmdir', () => fsp.rmdir(p.host));
        this.release(p, {bytes: 0, entries: 1});
        return undefined;
      }
      const o = {recursive: true, force: false};
      for (const k of ['maxRetries', 'retryDelay']) if (Number.isInteger(a[1][k])) o[k] = a[1][k];
      if (this.quota == null || !quotaRoot(p)) return this.run(p, 'rmdir', () => fsp.rm(p.host, o));
      return this.removing(p, () => removalUsage(p, this.watched()), () => this.run(p, 'rmdir', () => fsp.rm(p.host, o)), undefined, 'rmdir');
    }
    const p = await this.place(a[0], 'w', 'rmdir', false);
    if (this.isRoot(p) || await this.isPinned(p)) throw nodeError('EBUSY', 'rmdir', p.virtual);
    await this.run(p, 'rmdir', () => fsp.rmdir(p.host));
    this.release(p, {bytes: 0, entries: 1});
  }},
  rm: {lock: EXCL, async run(a) {
    // (force: a stream answered as missing is nothing to remove, as for any
    // missing file; any other refusal stands)
    const p = await this.place(a[0], 'w', 'rm', false).catch((e) => {
      if (e.winStream === true && a[1] != null && a[1].force === true) return null;
      throw e;
    });
    if (p == null) return undefined;
    if (this.isRoot(p) || await this.isPinned(p)) throw nodeError('EBUSY', 'rm', p.virtual);
    if (this.quota == null || !quotaRoot(p)) return this.run(p, 'rm', () => fsp.rm(p.host, a[1]));
    const recursive = a[1] != null && typeof(a[1]) === 'object' && a[1].recursive === true;
    return this.removing(p, () => removalUsage(p, this.watched()), () => this.run(p, 'rm', () => fsp.rm(p.host, a[1])), recursive ? undefined : 'file', 'rm');
  }},
  unlink: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'unlink', false);
    if (this.isRoot(p) || await this.isPinned(p)) throw nodeError('EBUSY', 'unlink', p.virtual);
    if (this.quota == null || !quotaRoot(p)) return this.run(p, 'unlink', () => fsp.unlink(p.host));
    return this.removing(p, () => removalUsage(p, null), () => this.run(p, 'unlink', () => fsp.unlink(p.host)), 'file', 'unlink');
  }},
  rename: {lock: EXCL, async run(a) {
    const from = await this.place(a[0], 'w', 'rename', false);
    const to = await this.place(a[1], 'w', 'rename', false);
    if (this.isRoot(from) || this.isRoot(to) || await this.isPinned(from) || await this.isPinned(to)) throw nodeError('EBUSY', 'rename', from.virtual, to.virtual);
    if (from.res.kind === 'root' && to.res.kind === 'root' && from.root !== to.root) throw nodeError('EXDEV', 'rename', from.virtual, to.virtual);
    // Replacing a different file gives it back; renaming onto the same inode
    // (to itself, or another name of the file) changes nothing (review I2).
    const move = () => this.run(from, 'rename', () => fsp.rename(from.host, to.host), to);
    if (this.quota == null || !quotaRoot(to)) return move();
    return this.removing(to, async() => {
      const [src, dst] = await Promise.all([lstatOrNull(from.host), lstatOrNull(to.host)]);
      // (given back only where both ids are known and differ: one known and
      // the other not is "cannot tell" here, where "different" credits)
      if (dst == null || !(identity.known(src) && identity.known(dst) && identity.differentKnownFile(src, dst))) return null;
      return {bytes: (dst.isFile() && dst.nlink === 1n) ? Number(dst.size) : 0, entries: 1, key: fileKey(dst)};
    }, move, 'rename', 'rename', from);
  }},
  copyFile: {lock: EXCL, async run(a) {
    const excl = (Number(a[2] || 0) & fs.constants.COPYFILE_EXCL) !== 0;
    // (each leaf judged right after its own place, before anything follows
    // it -- the quota's stat included -- and before the other end, the
    // quota or the source's open could answer first: a link to nothing out
    // there answers as one to a file does)
    const from = await this.place(a[0], 'r', 'copyfile');
    this.danglingLeaf(from, 'copyfile');
    // (its EEXIST as a plain file's there: the open's, source and dest)
    if (excl) await this.leafLink(a[1], 'EEXIST', 'open', {src: from.virtual, want: 'w'});
    const to = await this.place(a[1], 'w', 'copyfile', undefined, from.virtual);
    this.danglingLeaf(to, 'copyfile', excl, true, from.virtual);
    if (this.quota != null && quotaRoot(to)) {
      // (counted where it lands, the root the check reached; the
      // destination's old size from the file the open will truncate -- its
      // real path where the check reached it through a link, in that root.
      // The source's size, under enforce, never through a link the check
      // didn't approve -- its real path, or an lstat of the name: an
      // outside file's size, its EDQUOT, no answer about it; under audit,
      // where the copy follows any link, as the copy does)
      const dstReal = resolvedAt(to);
      const dstAt = dstReal == null ? to.host : dstReal;
      const srcSize = this.enforce ? lstatOrNull(resolvedAt(from) || from.host) : fsp.stat(from.host, BIG).catch(() => null);
      const [srcSt, dst] = await Promise.all([srcSize, dstAt != null ? lstatOrNull(dstAt) : Promise.resolve(null)]);
      const src = (srcSt != null && srcSt.isFile()) ? {size: Number(srcSt.size)} : null;
      // (a new name only where nothing was there: a link the check reached a
      // file through is one already)
      const newName = dstReal == null && dst == null;
      // (a copy that fails leaves used what it left: the destination's new
      // entry while verifyOpened didn't remove it, as open's; the bytes
      // written once it was truncated, against what was there; the second
      // high review of #466, 5)
      const state = {made: null, truncated: false, written: 0};
      // (a cut of the file there: noted, its size read again inside the
      // note, and beside another change to it -- a write or a cut through a
      // descriptor -- what it replaced isn't given back)
      const dstKey = (dst != null && dst.isFile()) ? fileKey(dst) : null;
      const change = this.sizeChange(dstKey);
      // (what it settled, for the window's ledger; beside another change, a
      // cut it withheld)
      let net = 0;
      let withheld = null;
      const back = (b) => {
        net = change.end() ? Math.max(0, b) : b;
        // (beside another change, a copy that truncated its file is
        // reconciled whatever its measure showed: a change landed between
        // them is not in it)
        if (state.truncated && change.end()) withheld = true;
        return net;
      };
      try {
        if (change.ready != null) await change.ready;
        const again = dstKey != null ? await lstatOrNull(dstAt) : null;
        // (a file swapped in at the name meanwhile: no base)
        if (dstKey != null) change.seen((again != null && fileKey(again) === dstKey) ? again.size : null);
        const old = dstKey == null ? 0 : ((again != null && fileKey(again) === dstKey) ? Number(again.size) : Number(dst.size));
        const bytes = (src != null ? src.size : 0) - old;
        // (what it wrote, not the size measured before: a source that grew
        // meanwhile is copied to its end)
        return await this.counted(to, bytes, newName ? 1 : 0, 'copyfile', () => OPS.copyFile.copy.call(this, a, from, to, state),
          () => ({bytes: back(state.truncated ? state.written - old : 0), entries: newName ? 1 : 0}),
          () => ({bytes: back(state.truncated ? state.written - old : 0), entries: (newName && state.made != null && !state.made.removed) ? 1 : 0}));
      } finally { await change.done(net, withheld); }
    }
    return OPS.copyFile.copy.call(this, a, from, to);
  }, async copy(a, from, to, state) {
    const c = fs.constants;
    const excl = (Number(a[2] || 0) & c.COPYFILE_EXCL) !== 0;
    let src = null;
    let dst = null;
    try {
      // (as an open is: never following a leaf link the check didn't
      // approve, at the real path where it reached the file through one)
      src = (await this.openNoting(from, c.O_RDONLY | c.O_NONBLOCK, undefined, 'copyfile', false).catch((e) => { throw rewrite(e, 'copyfile', from, to, this.enforce); })).fh;
      const st = await src.stat();
      // every mode: a FIFO or device source would block a pool thread
      if (!st.isFile()) throw nodeError('EPERM', 'copyfile', from.virtual, to.virtual);
      await this.verifyOpened(src, from, 'copyfile', false);
      const o = await this.openNoting(to, c.O_WRONLY | c.O_CREAT | c.O_NONBLOCK | (excl ? c.O_EXCL : 0), st.mode & 0o777, 'copyfile', true, true)
        .catch((e) => { throw rewrite(e, 'copyfile', from, to, this.enforce); });
      dst = o.fh;
      const made = {created: o.created, removed: false};
      if (state != null) state.made = made;
      // (closed by the finally below on any throw, a refusal's included)
      await this.verifyOpened(dst, to, 'copyfile', true, made);
      // (onto itself or its own hard link: nothing to do, as libuv does --
      // the truncate would empty the source; the final pass on the sandbox, A5)
      // (never for a destination this copy created, nor on a volume with no
      // file index, where two files can compare alike -- libuv compares only
      // after EBUSY; the high on this change, F7)
      // (two ends it can't tell apart -- a file that was there, on a volume
      // with no file ids, under audit or off, where such an open goes on:
      // the same real path is the same file, nothing to do; any other pair
      // may still be one file, through a hard link or a second mount -- two
      // mounts of one share can give it two device ids -- so the source's
      // bytes are staged in a file of the broker's own first, and the
      // truncate can't lose them: stageCopy. Not under enforce, which
      // refuses such an open before this. A copy's destination open says
      // whether it made the file in both: openNoting, noteMade)
      let staged = null;
      if (made.created !== true) {
        const [srcId, dstId] = await Promise.all([src.stat(BIG), dst.stat(BIG)]);
        if (identity.sameKnownFile(srcId, dstId)) return;
        // (staged unless both ids are known and differ: one known and the
        // other not is "cannot tell" here, where "different" would cut)
        if (this.mode !== 'enforce' && !(identity.known(srcId) && identity.known(dstId) && identity.differentKnownFile(srcId, dstId))) {
          if (this.ns.sameReal(realOrHost(from), realOrHost(to))) return;
          // (a declared file's stage goes in /data, which in a per-session
          // or validating worker ends with it: a stage kept there, the only
          // whole copy, would go with it. Refused before anything is
          // staged, counted or cut, with the ENOENT enforce gives this open)
          if (this.dataEnds && stagesInData(to)) {
            this.report('denied', to.virtual);
            throw nodeError('ENOENT', 'copyfile', from.virtual, to.virtual);
          }
          staged = await this.stageCopy(src, from, to);
          // (room on the destination's volume for the copy back, the stage
          // made already, looked at before the cut: none, or a volume that
          // can't say, or a look that throws, fails the copy here, the
          // stage removed, nothing changed)
          let room;
          try {
            room = await roomForCopyBack(this.ns.hostPath || posix, realOrHost(to), staged.size, Number(dstId.size));
          } catch (e) {
            room = typeof(e.code) === 'string' && /^E[A-Z0-9]+$/.test(e.code) ? e.code : 'EIO';
          }
          if (room !== true) {
            await staged.done(false);
            throw nodeError(room, 'copyfile', from.virtual, to.virtual);
          }
        }
      }
      // (once the destination is cut, a copy back that fails keeps the
      // staged file: where the two ends were one file, it holds the only
      // whole copy of the source)
      // (whole: the copy back on the disk, the destination synced and
      // closed; until then any failure, the truncate's included, keeps it)
      let whole = false;
      try {
        // (a truncate that fails may have cut the file all the same: then
        // counted as cut, by the size the file now has; and it keeps the
        // stage whatever that size says, since a volume's status after it
        // may be an old one -- a share's cached attributes)
        await dst.truncate(0).catch(async(e) => {
          const now = await dst.stat().catch(() => null);
          if (state != null && now != null && Number(now.size) === 0) state.truncated = true;
          throw e;
        });
        if (state != null) state.truncated = true;
        // (the staged file from its start: its own position is at its end)
        await pump(staged != null ? staged.fh : src, dst, (w) => { if (state != null) state.written += w; }, staged != null ? 0 : null);
        if (staged != null) {
          await dst.sync();
          const d = dst;
          dst = null;
          await d.close();
        }
        whole = true;
      } finally {
        if (staged != null) await staged.done(!whole);
      }
    } finally {
      if (src) await src.close().catch(() => {});
      if (dst) await dst.close().catch(() => {});
    }
  }},
  link: {lock: EXCL, async run(a) {
    const from = await this.place(a[0], 'r', 'link', false);
    // No second name for a pin record: a write through it would change the
    // record in place, out of the records' directory (lib/manifest-pins.js).
    // (a source in a root that failed on the way there -- a name not there,
    // past a link of the module's own to nothing -- by its text: never walked)
    const inRootUnresolved = this.mode !== 'off' && from.res.kind === 'root' && from.escaped !== true && from.ident == null;
    const fromAt = (this.deniedWrites == null || from.host == null) ? null
      : inRootUnresolved ? {loc: from.host, real: null, closed: false} : await this.outsideIdentity(from.host, false);
    // (a check that fails counts as a match, as in writeDenied)
    const memo = new Map();
    const inRecords = (p) => this.deniedWrites.matches(p, memo).catch((e) => this.checkFailed(e));
    if (fromAt != null && (fromAt.closed === true || await inRecords(fromAt.loc) || (fromAt.real != null && await inRecords(fromAt.real)))) {
      this.report('denied', from.virtual);
      throw nodeError('EACCES', 'link', from.virtual);
    }
    // under audit a hard link's source must be in the module's own area too:
    // a second name in /data for an outside file would be a way to write it
    if (this.mode === 'audit' && (from.res.kind !== 'root' || from.escaped === true)) {
      this.report('denied', from.virtual);
      throw nodeError('EACCES', 'link', from.virtual);
    }
    // (a source that is a symbolic link is
    // refused, on every platform: macOS link(2) and Windows CreateHardLinkW
    // follow a link in its last component, so the new name would be the
    // link's target -- an outside file -- as a plain file in the root
    // (after audit's own refusal of a source outside; refused under audit too: the second name is a write in the module's
    // own area of what may be another file; reported as link-source)
    if (this.mode !== 'off' && from.host != null) {
      // (a name that can't be looked at is refused as it answered, never
      // linked unjudged; only no name at all goes on, to link's own ENOENT.
      // A source whose folder failed to resolve never gets here unless the
      // failure was a missing folder in a root (unresolved): one on the way
      // out was refused as outside by place)
      const fromSt = await fsp.lstat(from.host).catch((e) => {
        if (e.code === 'ENOENT' || from.ident == null || from.escaped === true) return null;
        throw nodeError(typeof(e.code) === 'string' && /^E[A-Z0-9]+$/.test(e.code) ? e.code : 'EPERM', 'link', from.virtual, String(a[1]));
      });
      if (fromSt != null && fromSt.isSymbolicLink()) {
        this.report('link-source', from.virtual);
        throw nodeError('EPERM', 'link', from.virtual, String(a[1]));
      }
    }
    const to = await this.place(a[1], 'w', 'link', false);
    const touches = from.res.kind === 'root' || to.res.kind === 'root';
    if (touches && !(from.res.kind === 'root' && to.res.kind === 'root' && from.root === to.root && to.root.writable)) {
      throw nodeError('EPERM', 'link', from.virtual, to.virtual);
    }
    await this.pinnedNew(to, 'link', from.virtual);
    // (the new name in a declared root, checked once made: madeInPlace)
    const placed = this.declaredPlace(to);
    return this.counted(to, 0, 1, 'link', () => this.run(from, 'link', () => fsp.link(from.host, to.host).then(async() => {
      if (placed) await this.madeInPlace(to, to.host, 'link', false);
    }), to));
  }},
  symlink: {lock: EXCL, async run(a) {
    if (typeof(a[0]) !== 'string' && !Buffer.isBuffer(a[0])) throw nodeError('EINVAL', 'symlink');
    const target = String(a[0]);
    const at = await this.place(a[1], 'w', 'symlink', false);
    // (a target past 32,767 UTF-16 units or a name past 255: the system's
    // answer, by its text, before it is walked or made)
    if (tooLong(target)) throw nodeError('ENAMETOOLONG', 'symlink', cutAt(target, REPORT_TARGET_MAX), cutAt(at.virtual, REPORT_TARGET_MAX));
    if (at.res.kind === 'root') {
      const resolved = posix.resolve(posix.dirname(at.virtual), target);
      // Windows: a target with a "\" (a drive-qualified, UNC or device path
      // the patch kept as given) or a ":" (a drive letter, drive-relative
      // C:..\x too) is the OS's to resolve, not these POSIX checks'.
      // (and on Windows a segment Windows treats as other than its text --
      // trailing dots or spaces, ".. ", "...", "x.", or a device name, CON,
      // NUL, COM1 -- is refused: C-win-excl, the C-fb-rename belt pulled
      // into release 1. A Windows run found link targets not trimmed when
      // followed (C-win-baseline's probe), so this is defence in depth)
      if ((this.ns.win32 && (/[\\:]/.test(target) || windowsTrims(target))) || posix.isAbsolute(target) || target.split('/').includes('..') || !inside(resolved, at.res.root.vroot) ||
          !(await this.symlinkLandsInRoot(at, target))) {
        throw nodeError('EPERM', 'symlink', target, at.virtual);
      }
    }
    // (Node's permission model allows a symlink only with the whole file
    // system granted: refused as the rules refuse one)
    if (!fsp.symlinkAllowed()) throw nodeError('EPERM', 'symlink', target, at.virtual);
    // (after the rules: a link refused by them is refused alike, pinned or not)
    await this.pinnedNew(at, 'symlink', target);
    // (the new name in a declared root, checked once made: madeInPlace)
    const placed = this.declaredPlace(at);
    return this.counted(at, 0, 1, 'symlink', () => this.run(at, 'symlink', () => fsp.symlink(target, at.host, a[2]).then(async() => {
      if (placed) await this.madeInPlace(at, at.host, 'symlink', false);
    })));
  }},
  chmod: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'chmod');
    return this.run(p, 'chmod', () => fsp.chmod(p.host, Number(a[1]) & 0o777));
  }},
  chown: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'chown');
    return this.run(p, 'chown', () => fsp.chown(p.host, a[1], a[2]));
  }},
  lchown: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'lchown', false);
    return this.run(p, 'lchown', () => fsp.lchown(p.host, a[1], a[2]));
  }},
  utimes: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'utime');
    return this.run(p, 'utime', () => fsp.utimes(p.host, a[1], a[2]));
  }},
  lutimes: {lock: EXCL, async run(a) {
    const p = await this.place(a[0], 'w', 'lutime', false);
    return this.run(p, 'lutime', () => fsp.lutimes(p.host, a[1], a[2]));
  }},
  // Through a descriptor: opened write-only, never creating, with every
  // check an open makes after it opens, then cut there -- a path's truncate,
  // which a host process can swap after the check, never runs. The
  // descriptor is the broker's own (not counted against the module's), and
  // closed on every path; a close that fails (the broker closing meanwhile)
  // never changes the cut's answer.
  truncate: {lock: EXCL, async run(a) {
    const fd = await OPS.open.run.call(this, [a[0], fs.constants.O_WRONLY, undefined, OWN_DESCRIPTOR]);
    // (gone only with the broker closing, which closed it)
    const placed = this.fdEntry(fd, 'open').placed;
    try {
      // (its errors with the virtual path, as a path's truncate answered;
      // over quota, ENOSPC from open, as ever)
      return await OPS.ftruncate.run.call(this, [fd, a[1], OWN_DESCRIPTOR]).catch((e) => { throw rewrite(e, 'open', placed, null, this.enforce); });
    } finally {
      await OPS.close.run.call(this, [fd]).catch(() => {});
    }
  }},

  open: {lock: (a) => (openFlags(a[1]).creates ? EXCL : SHARED), async run(a) {
    // (under off a number passes as given, as ever: off decides nothing
    // about files)
    const n = flagsValue(a[1]) ?? ((this.mode === 'off' && typeof(a[1]) === 'number') ? a[1] : null);
    if (n == null) {
      // (a number with a bit no string flag maps to: reported, so audit
      // shows it; an unknown string flag is EINVAL as ever)
      if (typeof(a[1]) === 'number') {
        let v = '';
        try { v = this.ns.resolve(a[0], this.cwd).virtual; } catch (e) { /* the flags are the answer */ }
        this.report('flags', `0x${a[1].toString(16)} ${v}`.trimEnd());
      }
      throw nodeError('EINVAL', 'open');
    }
    const fl = flagBits(n);
    // (exclusive only as O_CREAT and O_EXCL together: O_EXCL alone follows
    // a link like any open)
    const createExcl = fs.constants.O_CREAT | fs.constants.O_EXCL;
    const exclusive = (n & createExcl) === createExcl;
    const ownNofollow = fs.constants.O_NOFOLLOW !== undefined && (n & fs.constants.O_NOFOLLOW) !== 0;
    // (a link at the leaf answered before it is resolved: EEXIST to an
    // exclusive create, ELOOP to the module's own O_NOFOLLOW -- that in any
    // root, a read-only one too -- or, with O_DIRECTORY, ENOTDIR, as Linux's
    // and macOS's kernels answer a link there, whatever it leads to)
    const dirAsked = (process.platform === 'linux' || process.platform === 'darwin') && (n & fs.constants.O_DIRECTORY) !== 0;
    if (exclusive || ownNofollow) {
      await this.leafLink(a[0], exclusive ? 'EEXIST' : (dirAsked ? 'ENOTDIR' : 'ELOOP'), 'open', {anyRoot: ownNofollow, want: fl.writes ? 'w' : 'r'});
    }
    const p = await this.place(a[0], fl.writes ? 'w' : 'r', 'open');
    // (exclusive -- following no link -- as O_CREAT with O_EXCL, or with the
    // module's own O_NOFOLLOW: the kernel answers EEXIST or ELOOP as ever)
    this.danglingLeaf(p, 'open', exclusive || ownNofollow, fl.writes);
    if (p.host == null) throw nodeError('EISDIR', 'open', p.virtual);
    // (the broker's own descriptor -- truncate's, closed before it answers --
    // is not one of the module's: a Symbol, which no module's call carries)
    if (a[3] !== OWN_DESCRIPTOR && this.fds.size >= MAX_FDS) throw nodeError('EMFILE', 'open', p.virtual);
    // Opened without O_TRUNC and truncated only once verified, so a target
    // swapped by a host process is refused before anything is lost.
    const truncate = (n & fs.constants.O_TRUNC) !== 0;
    // Quota: a new name is one entry; truncating gives the old size back.
    const counts = this.quota != null && quotaRoot(p);
    const before = counts ? await lstatOrNull(p.host) : null;
    const newEntry = counts && before == null && (n & fs.constants.O_CREAT) !== 0;
    if (newEntry) this.quota.reserve(0, 1, 'open', p.virtual);
    let fh;
    let made;
    try {
      const o = await this.openNoting(p, (n & ~fs.constants.O_TRUNC) | fs.constants.O_NONBLOCK, a[2], 'open', fl.writes);
      fh = o.fh;
      made = {created: o.created, removed: false};
    } catch (e) {
      if (newEntry) this.quota.settle(0, 1, 0, 0);
      throw rewrite(e, 'open', p, null, this.enforce);
    }
    // the new name is there: its entry, reserved, is settled as used at once
    // (a session's view keeps reservations in flight apart: R1 Task 6)
    if (newEntry) this.quota.settle(0, 1, 0, 1);
    // (closed here, once, on any throw before the descriptor is handed out:
    // a refusal, a special file, an fstat or truncate failing alike)
    let handed = false;
    try {
      let verified;
      try { verified = await this.verifyOpened(fh, p, 'open', fl.writes, made); } catch (e) {
        // (its entry given back only when its file is gone: a file left
        // where it landed may be in the counted root, and counted it stays
        // -- over, never under)
        if (made.removed && newEntry) this.release(p, {bytes: 0, entries: 1});
        throw e;
      }
      // Every open is non-blocking, so a FIFO, socket or device cannot block a
      // pool thread at open; what it turned out to be decides the rest (review I2).
      const st = verified != null ? verified : await fh.stat();
      // a directory is never opened for writing (the kernel says EISDIR on
      // POSIX; Windows, opened without O_TRUNC, would hand out the descriptor)
      if (fl.writes && st.isDirectory()) throw nodeError('EISDIR', 'open', p.virtual);
      if (!st.isFile() && !st.isDirectory()) {
        this.report('special', p.virtual);
        if (this.enforce) throw nodeError('EPERM', 'open', p.virtual);
      }
      // (the broker closed meanwhile -- the worker gone: closeAll -- never
      // registered after it, and nothing truncated; the second high review
      // of #466, 6)
      if (this.closed) throw nodeError('EIO', 'open', p.virtual);
      // (a counted file's identity, exact: what its size changes are noted by)
      const key = (counts && st.isFile()) ? fileKey(await fh.stat(BIG)) : null;
      if (truncate && st.isFile()) {
        // (the note ends on every path, a throw included)
        const change = this.sizeChange(key);
        let beside;
        let size = 0;
        let net = 0;
        let withheld = null;
        try {
          try {
            // (its size read inside the note: a cut through a descriptor
            // before it is measured so, and one beside it is the note's)
            if (counts) {
              if (change.ready != null) {
                await change.ready;
                // (a closeAll during the wait: nothing truncated)
                if (this.closed) throw nodeError('EIO', 'open', p.virtual);
              }
              size = Number((await fh.stat()).size);
              change.seen(size);
            }
            await fh.truncate(0).catch((e) => { throw rewrite(e, 'open', p, null, this.enforce); });
          } finally { beside = change.end(); }
          // (a write through another descriptor beside the cut: nothing
          // back now, reconciled at the window's end)
          if (!beside && counts && size > 0) { this.quota.settle(0, 0, -size, 0); net = -size; }
          if (beside && counts) withheld = fh;
        } finally { await change.done(net, withheld); }
      }
      // (and again after the truncate: a closeAll during it too -- the file
      // already emptied then, which nobody waits on: the worker is gone)
      if (this.closed) throw nodeError('EIO', 'open', p.virtual);
      // (the broker's own descriptor under a key of its own: no module's
      // call can name it, so none can close, read or write it meanwhile)
      const fd = a[3] === OWN_DESCRIPTOR ? Symbol('truncate') : this.nextFd++;
      // pos: the file position for calls without one (Node has no seek, so it is
      // exact); append: writes go to the end. Both feed the quota's growth.
      // writes: whether open placed it for writing (#264's review, W1): a
      // descriptor opened read-only changes nothing, not even its metadata
      this.fds.set(fd, {fh, virtual: p.virtual, placed: p, chain: Promise.resolve(), pos: 0,
        append: (n & fs.constants.O_APPEND) !== 0, counts: counts, writes: fl.writes === true, key: key, givenBack: false});
      handed = true;
      return fd;
    } finally {
      if (!handed) await fh.close().catch(() => {});
    }
  }},
  readFile: {lock: (a) => (openFlags(a[1]).creates ? EXCL : SHARED), async run(a) {
    const fd = await OPS.open.run.call(this, [a[0], a[1] == null ? 'r' : a[1]]);
    const e = this.fds.get(fd);
    try {
      const parts = [];
      let size = 0;
      for (;;) {
        const buf = Buffer.alloc(64 * 1024);
        const r = await e.fh.read(buf, 0, buf.length, null).catch((err) => { throw rewrite(err, 'read', e.placed, null, this.enforce); });
        if (r.bytesRead === 0) break;
        size += r.bytesRead;
        if (size > MAX_IO) throw nodeError('EFBIG', 'read', e.virtual);
        parts.push(buf.subarray(0, r.bytesRead));
      }
      return Buffer.concat(parts);
    } finally {
      this.fds.delete(fd);
      await e.fh.close().catch(() => {});
    }
  }},
  // writeFile and appendFile in one brokered call (plan 5 Task 4b, B): open,
  // write all, close, inside the broker, so the quota, the post-open verify
  // and the special-file check apply as they do to the three separate calls.
  writeFile: {lock: (a) => (openFlags(a[2] == null ? 'w' : a[2]).creates ? EXCL : SHARED), async run(a) {
    const buf = bytesOf(a[1]);
    if (buf.length > MAX_IO) throw nodeError('EINVAL', 'write', String(a[0]));
    const fd = await OPS.open.run.call(this, [a[0], a[2] == null ? 'w' : a[2], a[3]]);
    try {
      for (let off = 0; off < buf.length;) {
        const n = await OPS.write.run.call(this, [fd, buf.subarray(off), null]);
        if (n === 0) break;
        off += n;
      }
    } finally {
      await OPS.close.run.call(this, [fd]);
    }
  }},
  close: {lock: NONE, async run(a) {
    const e = this.fdEntry(a[0], 'close');
    this.fds.delete(a[0]);
    this.draining.add(e);
    try { await e.chain; } finally { this.draining.delete(e); }
    await e.fh.close().catch(() => {});
  }},
  read: {lock: NONE, async run(a) {
    const e = this.fdEntry(a[0], 'read');
    const length = Number(a[1]);
    // (an integer: Node refuses a fraction, unevenly across versions)
    if (!Number.isInteger(length) || length < 0 || length > MAX_IO) throw nodeError('EINVAL', 'read', e.virtual);
    // (the position as given: the running Node takes or refuses it, with
    // the code it gives the module's own call -- 22 reads nothing at any
    // position for a length of 0, 24 refuses the same ones at every length)
    const pos = a[2] === undefined ? null : a[2];
    return serial(e, async() => {
      const buf = Buffer.alloc(length);
      const r = await e.fh.read(buf, 0, length, pos).catch((err) => { throw rewrite(err, 'read', e.placed, null, this.enforce); });
      // (read at the descriptor's position, none or -1 as Node takes it:
      // its record follows, which a write with no position is charged from)
      if (pos == null || pos === -1 || pos === -1n) e.pos += r.bytesRead;
      return buf.subarray(0, r.bytesRead);
    });
  }},
  write: {lock: NONE, async run(a) {
    const e = this.writableEntry(a[0], 'write');
    const buf = bytesOf(a[1]);
    if (buf.length > MAX_IO) throw nodeError('EINVAL', 'write', e.virtual);
    const pos = writePosition(a[2]);
    return serial(e, async() => {
      // Growth is where the write ends past the current size (logical, so an
      // overwrite in place is free and a sparse extension counts its length).
      const counts = e.counts && this.quota != null;
      // (noted from before its measure until it lands or throws: a cut
      // beside it gives nothing back)
      const change = this.sizeChange(counts ? e.key : null);
      let net = 0;
      try {
      let size = 0;
      let at = 0;
      let growth = 0;
      if (counts) {
        if (change.ready != null) await change.ready;
        size = (await e.fh.stat()).size;
        change.seen(size);
        // (an append descriptor's write lands at the end, a position given
        // or not, on Linux, which ignores the position (pwrite(2), BUGS);
        // elsewhere it is charged at the position where that is past the
        // end, as where a system honours it: over there, never under)
        at = e.append ? ((pos != null && !APPEND_IGNORES_POSITION) ? Math.max(size, pos) : size) : (pos != null ? pos : e.pos);
        growth = Math.max(0, at + buf.length - size);
        this.quota.reserve(growth, 0, 'write', e.virtual);
      }
      let r;
      try {
        if (TEST_DELAY_MS > 0) await new Promise((res) => setTimeout(res, TEST_DELAY_MS));
        r = await e.fh.write(buf, 0, buf.length, pos);
      } catch (err) {
        if (counts) this.quota.settle(growth, 0, 0, 0);
        throw rewrite(err, 'write', e.placed, null, this.enforce);
      }
      if (counts) { net = Math.max(0, at + r.bytesWritten - size); this.quota.settle(growth, 0, net, 0); }
      if (pos == null) e.pos = (counts && e.append) ? at + r.bytesWritten : e.pos + r.bytesWritten;
      return r.bytesWritten;
      } finally { await change.done(net, null); }
    });
  }},
  fstat: {lock: NONE, async run(a) {
    const e = this.fdEntry(a[0], 'fstat');
    const big = !!(a[1] && a[1].bigint);
    return serial(e, () => e.fh.stat({bigint: big}).then((s) => statsOut(s, big)));
  }},
  // A counted cut takes no lock, so it never waits for one inside a
  // scheduler slot (path calls take the lock first, then a slot: the other
  // order would stall every worker's file calls). Nothing it measured is
  // given back twice: another change to its file (a note: a write, a cut,
  // the file's removal) or a directory's removal beside it (removing())
  // makes it give nothing back.
  ftruncate: {lock: NONE, async run(a) {
    const e = this.writableEntry(a[0], 'ftruncate');
    const len = truncateLength(a[1], e.virtual);
    return serial(e, async() => {
      if (!e.counts || this.quota == null) return e.fh.truncate(len);
      const own = a[2] === OWN_DESCRIPTOR;
      // (the note ends on every path, a throw included)
      const change = this.sizeChange(e.key);
      let st;
      let growth = 0;
      let beside;
      let net = 0;
      let withheld = null;
      try {
      try {
        if (change.ready != null) await change.ready;
        st = await e.fh.stat();
        change.seen(st.size);
        growth = Math.max(0, len - st.size);
        // (truncate's own cut over quota: ENOSPC from open, as ever)
        this.quota.reserve(growth, 0, own ? 'open' : 'ftruncate', e.virtual);
        try { await e.fh.truncate(len); } catch (err) { this.quota.settle(growth, 0, 0, 0); throw err; }
      } finally { beside = change.end(); }
      // A cut gives back only bytes still counted: a file no longer linked
      // was given back by its removal (its link count, where the system
      // keeps one, and the broker's own record), and a removal or another
      // change beside it may have measured or passed the size it measured.
      // Growth is charged either way.
      const counted = st.nlink > 0 && e.givenBack !== true && !beside;
      net = (counted || len > st.size) ? len - st.size : 0;
      this.quota.settle(growth, 0, net, 0);
      // (any cut beside another change, whatever its measure showed:
      // reconciled at the window's end)
      if (beside) withheld = e.fh;
      } finally { await change.done(net, withheld); }
    });
  }},
  fsync: {lock: NONE, async run(a) { const e = this.fdEntry(a[0], 'fsync'); return serial(e, () => e.fh.sync()); }},
  fdatasync: {lock: NONE, async run(a) { const e = this.fdEntry(a[0], 'fdatasync'); return serial(e, () => e.fh.datasync()); }},
  fchmod: {lock: NONE, async run(a) { const e = this.writableEntry(a[0], 'fchmod'); return serial(e, () => e.fh.chmod(Number(a[1]) & 0o777)); }},
  fchown: {lock: NONE, async run(a) { const e = this.writableEntry(a[0], 'fchown'); return serial(e, () => e.fh.chown(a[1], a[2])); }},
  futimes: {lock: NONE, async run(a) { const e = this.writableEntry(a[0], 'futime'); return serial(e, () => e.fh.utimes(a[1], a[2])); }}
};

// A cut's length as Node takes it: an integer, a negative one cutting to 0,
// none meaning 0; anything else refused before any bookkeeping
function truncateLength(v, virtual) {
  if (v == null) return 0;
  if (typeof(v) !== 'number' || !Number.isSafeInteger(v)) throw nodeError('EINVAL', 'ftruncate', virtual);
  return v < 0 ? 0 : v;
}

// A write's position as Node takes it, on 22 and 24 alike: a non-negative
// safe integer, or else none -- the current position (a negative one, -1
// the usual; a string, a fraction, a bigint)
function writePosition(v) {
  return (typeof(v) === 'number' && Number.isSafeInteger(v) && v >= 0) ? v : null;
}

// Operations on one descriptor run in order.
function serial(entry, fn) {
  const next = entry.chain.then(fn, fn);
  entry.chain = next.catch(() => {});
  return next;
}

module.exports = {FsBroker, OPS, CAP_PATHS, SHAPES, MAX_IO, MAX_FDS, MAX_PINS, socketIsDenied, testDelayMs, roomForCopyBack, stagePathOf, windowsTrims, winLinkTarget, hasStream, readlinkAnswer, flagsAllowed, sameKnownFile, differentKnownFile, identity};
