'use strict';
// The file calls the broker makes on the main thread (fs/promises), each
// checked first by the permission model's own check
// (process.permission.has) where the model is on: a path it refuses
// answers ERR_ACCESS_DENIED, shaped as Node's own refusal, and the call
// isn't made. A path it allows goes to the call unchanged, where Node
// checks it again, on the versions that check that call (not every
// supported Node checks every promise call: there this check is the only
// one). A value that is no path goes to the call too, whose own validation
// refuses it, as without this check. A call with two paths checks each, for
// the access Node checks it for (src/node_file.cc); symlink, which Node 24.21 allows only
// with the whole file system granted, as 24.21 does. This only adds
// refusals; without the model, every call is fs/promises' own.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {fileURLToPath} = require('url');
const {BIG} = require('../file-identity');

const READ = 'fs.read';
const WRITE = 'fs.write';
const NAMES = {[READ]: ['FileSystemRead', '--allow-fs-read'], [WRITE]: ['FileSystemWrite', '--allow-fs-write']};

// (the refusals made here, so the broker can tell them from any other
// error, a path's from symlink's: refusedHere)
const made = new WeakSet();
const wholeSystem = new WeakSet();
const mark = (e) => { made.add(e); return e; };
const unprefixed = (r) => (/^\\\\\?\\UNC\\/i.test(r) ? `\\\\${r.slice(8)}` : r.startsWith('\\\\?\\') ? r.slice(4) : r);

function refused(scope, p) {
  const [permission, flag] = NAMES[scope];
  return mark(Object.assign(new Error(`Access to this API has been restricted. Use ${flag} to manage permissions.`),
    {code: 'ERR_ACCESS_DENIED', permission, resource: path.toNamespacedPath(p)}));
}

// A path as a string: bytes (a Buffer or any Uint8Array) and a URL (one of
// this realm's, or any object Node takes for one) as the path they name.
// Bytes that aren't UTF-8 answer null (refused: the check takes a
// string). Anything else, and a URL that names no file, answers undefined:
// no path, left to the call's own validation, which refuses it before it
// touches a file.
const looksLikeURL = (p) => p != null && typeof(p) === 'object' && Boolean(p.href) && Boolean(p.protocol) && p.auth === undefined && p.path === undefined;
function asString(p) {
  if (typeof(p) === 'string') return p;
  if (p instanceof Uint8Array) {
    const b = Buffer.from(p.buffer, p.byteOffset, p.byteLength);
    const s = b.toString('utf8');
    return Buffer.from(s, 'utf8').equals(b) ? s : null;
  }
  if (p instanceof URL || looksLikeURL(p)) { try { return fileURLToPath(p); } catch (e) { return undefined; } }
  return undefined;
}
// (what a refusal names: bytes as they are, anything else nothing)
const resourceOf = (p) => (p instanceof Uint8Array ? Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString('latin1') : '');

// checks: [scope, path] pairs, in the order Node checks them: the first
// refused throws. A path that holds a NUL is left to the call's own
// validation, which refuses it.
function check(checks) {
  const model = process.permission;
  if (model == null) return;
  for (const [scope, given] of checks) {
    const p = asString(given);
    if (p === null) throw refused(scope, resourceOf(given));
    if (p === undefined || p.includes('\0')) continue;
    if (!model.has(scope, p)) throw refused(scope, p);
  }
}

// symlink: refused unless the whole file system is granted, read and write,
// with Node 24.21's own answer (its permission and resource empty)
function symlinkAllowed() {
  const model = process.permission;
  return model == null || (model.has(READ) && model.has(WRITE));
}
function symlinkCheck() {
  if (symlinkAllowed()) return;
  const e = mark(Object.assign(new Error('fs.symlink API requires full fs.read and fs.write permissions.'), {code: 'ERR_ACCESS_DENIED', permission: '', resource: ''}));
  wholeSystem.add(e);
  throw e;
}

// open's checks by its flags, as Node's: read unless write-only; write
// unless read-only, or when it appends, creates or truncates. Windows'
// temporary-file flag counts as a write only where this Node names it
// (fs.constants.UV_FS_O_TEMPORARY); the broker refuses that flag itself
// (broker.js flagsAllowed). Flags it doesn't know are left to open's own
// validation.
const {O_RDONLY, O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC, UV_FS_O_TEMPORARY = 0} = fs.constants;
function openChecks(p, flags) {
  let read;
  let write;
  const f = flags == null ? 'r' : flags;
  if (typeof(f) === 'number') {
    const rw = f & (O_RDONLY | O_WRONLY | O_RDWR);
    read = rw !== O_WRONLY;
    write = rw !== O_RDONLY || (f & (O_APPEND | O_CREAT | O_TRUNC | UV_FS_O_TEMPORARY)) !== 0;
  } else if (typeof(f) === 'string' && /^(r|rs|sr|w|wx|xw|a|ax|xa|as|sa)\+?$/.test(f)) {
    const plus = f.endsWith('+');
    const kind = f.replace(/[sx+]/g, '');
    read = kind === 'r' || plus;
    write = kind !== 'r' || plus;
  } else {
    return [];
  }
  return [].concat(read ? [[READ, p]] : [], write ? [[WRITE, p]] : []);
}

// (fs/promises' function is looked up at each call)
const call = (name, checks, args) => {
  try { if (checks === SYMLINK) symlinkCheck(); else check(checks); } catch (e) { return Promise.reject(e); }
  return fsp[name](...args);
};
const SYMLINK = Symbol('symlink');
const one = (scope) => (name) => [name, (p, ...rest) => call(name, [[scope, p]], [p, ...rest])];

module.exports = Object.assign(Object.fromEntries([].concat(
  ['access', 'stat', 'lstat', 'realpath', 'readlink', 'readdir', 'statfs', 'opendir'].map(one(READ)),
  ['mkdir', 'mkdtemp', 'rmdir', 'unlink', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes'].map(one(WRITE)))), {
  // (Node's truncate opens the file 'r+': read, then write)
  truncate: (p, ...rest) => call('truncate', [[READ, p], [WRITE, p]], [p, ...rest]),
  rm: (p, ...rest) => call('rm', [[READ, p], [WRITE, p]], [p, ...rest]),
  rename: (from, to) => call('rename', [[READ, from], [WRITE, from], [WRITE, to]], [from, to]),
  link: (from, to) => call('link', [[READ, from], [WRITE, from], [WRITE, to]], [from, to]),
  copyFile: (from, to, ...rest) => call('copyFile', [[READ, from], [WRITE, to]], [from, to, ...rest]),
  symlink: (target, p, ...rest) => call('symlink', SYMLINK, [target, p, ...rest]),
  open: (p, flags, ...rest) => call('open', openChecks(p, flags), [p, flags, ...rest]),
  // (file-identity's identStat, an lstat that reads identity exactly, checked)
  identStat: (p) => call('lstat', [[READ, p]], [p, BIG]),
  symlinkAllowed,
  unprefixed,
  // The code a module is answered for the permission model's refusal e --
  // one made here, or Node's own (any ERR_ACCESS_DENIED) -- or null for any
  // other error: a symlink's, EPERM; a write's on a path whose read is
  // granted, the read-only answer (EROFS under enforce, EACCES under
  // audit); any other, ENOENT. (syscall: the call's; enforce: the mode's)
  answerFor: (e, syscall, enforce) => {
    if (e == null || typeof(e) !== 'object' || (!made.has(e) && e.code !== 'ERR_ACCESS_DENIED')) return null;
    if (wholeSystem.has(e) || syscall === 'symlink') return 'EPERM';
    const model = process.permission;
    const readable = model != null && e.permission === NAMES[WRITE][0] && typeof(e.resource) === 'string' && e.resource !== '' && model.has(READ, process.platform === 'win32' ? unprefixed(e.resource) : e.resource);
    return readable ? (enforce ? 'EROFS' : 'EACCES') : 'ENOENT';
  }
});
