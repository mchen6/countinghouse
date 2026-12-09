'use strict';
// Node-shaped errors for the broker: code, negative errno, syscall, and the
// path the module gave (virtual), never a host path inside its namespace.
const os = require('os');
const path = require('path');
const checked = require('./checked-fs');
const {cutAt} = require('../module-text');

const TEXT = {
  ENOENT: 'no such file or directory', EROFS: 'read-only file system', EPERM: 'operation not permitted',
  EBUSY: 'resource busy or locked', EMFILE: 'too many open files', EBADF: 'bad file descriptor',
  EXDEV: 'cross-device link not permitted', ETIMEDOUT: 'connection timed out', EIO: 'i/o error',
  EINVAL: 'invalid argument', EACCES: 'permission denied', EISDIR: 'illegal operation on a directory',
  EEXIST: 'file already exists', ENOTDIR: 'not a directory', ENOTEMPTY: 'directory not empty', ELOOP: 'too many symbolic links encountered',
  EFBIG: 'file too large', ENOBUFS: 'no buffer space available', ENXIO: 'no such device or address',
  ENOSPC: 'no space left on device', ESTALE: 'stale file handle'
};

// (a path, a destination and an operation's name cut to 4,096 UTF-16
// units, as a report's target is)
const PATH_CUT = 4096;
const cut = (text) => cutAt(String(text), PATH_CUT);

// (every answer built here, marked: an error the broker made, madeHere)
const made = new WeakSet();

function nodeError(code, syscall, vpath, dest) {
  syscall = typeof(syscall) === 'string' ? cut(syscall) : 'call';
  if (vpath != null) vpath = cut(vpath);
  if (dest != null) dest = cut(dest);
  const where = vpath != null ? ` '${vpath}'${dest != null ? ` -> '${dest}'` : ''}` : '';
  const err = new Error(`${code}: ${TEXT[code] || code.toLowerCase()}, ${syscall}${where}`);
  err.code = code;
  err.errno = -(os.constants.errno[code] || 0);
  err.syscall = syscall;
  if (vpath != null) err.path = vpath;
  if (dest != null) err.dest = dest;
  made.add(err);
  return err;
}

// An error answered by its code (a Node ERR_* code): with no call given, no
// text but the code; with one, the call's name and the module's own path
// and destination, as nodeError cuts them
function codeError(code, syscall, vpath, dest) {
  let err;
  if (typeof(syscall) !== 'string') {
    err = new Error(code);
  } else {
    syscall = cut(syscall);
    if (vpath != null) vpath = cut(vpath);
    if (dest != null) dest = cut(dest);
    err = new Error(`${code}, ${syscall}${vpath != null ? ` '${vpath}'${dest != null ? ` -> '${dest}'` : ''}` : ''}`);
    err.syscall = syscall;
    if (vpath != null) err.path = vpath;
    if (dest != null) err.dest = dest;
  }
  err.code = code;
  made.add(err);
  return err;
}

// The call an error names, where it is a system call's name (a lowercase
// word, as Node's are); else the one given
function wordOf(e, given) {
  try {
    const s = e != null && typeof(e) === 'object' ? e.syscall : undefined;
    return typeof(s) === 'string' && /^[a-z]+$/.test(s) ? s : given;
  } catch (_) {
    return given;
  }
}

const madeHere = (e) => e != null && typeof(e) === 'object' && made.has(e);

// A host path at or under a placed path, as the module names it; any other,
// nothing (never echoed). (hp: the namespace's path module -- its
// separators the host's: "\\" and "/" on Windows, "/" alone elsewhere)
function virtualUnder(hostPath, placed, hp = path) {
  if (typeof(hostPath) !== 'string' || placed == null || typeof(placed.host) !== 'string' || placed.host === '' || typeof(placed.virtual) !== 'string') return undefined;
  const seps = hp.sep === '\\' ? /[\\/]/ : /\//;
  const host = placed.host.replace(hp.sep === '\\' ? /[\\/]+$/ : /\/+$/, '');
  if (hostPath === placed.host || hostPath === host) return placed.virtual;
  if (!hostPath.startsWith(host)) return undefined;
  const rest = hostPath.slice(host.length);
  if (rest === '' || !seps.test(rest[0])) return undefined;
  const names = rest.split(seps).filter((n) => n !== '');
  if (names.some((n) => n === '.' || n === '..')) return undefined;
  return names.length === 0 ? placed.virtual : `${placed.virtual.replace(/\/$/, '')}/${names.join('/')}`;
}

function scrub(text, placed, dest, namespace) {
  let s = String(text);
  [placed, dest].forEach((p) => { if (p != null && p.host != null && p.host !== p.virtual) s = s.split(p.host).join(p.virtual); });
  const roots = (namespace != null ? namespace.roots : []).slice().sort((a, b) => b.real.length - a.real.length);
  roots.forEach((r) => {
    if (r.real !== r.vroot) s = s.split(r.real).join(r.vroot);
    if (r.host !== r.vroot) s = s.split(r.host).join(r.vroot);
  });
  return s;
}

// Any error out of a host operation, re-addressed to the module's paths.
// The permission model's refusal, checked-fs's or Node's own, never
// reaches the module: a write refused on a path whose read is granted
// answers as in a read-only folder (EROFS under enforce, EACCES under
// audit), a symlink EPERM, as the broker refuses one, and any other ENOENT,
// as a path the broker can't place (checked-fs answerFor; enforce: the
// mode's). The answers made so are marked (fromRefusal).
const fromRefusal = new WeakSet();
function rewrite(e, syscall, placed, dest, namespace, enforce = false) {
  if (e == null || typeof(e) !== 'object') return e;
  const vpath = placed != null ? placed.virtual : undefined;
  const vdest = dest != null ? dest.virtual : undefined;
  const refused = checked.answerFor(e, syscall, enforce);
  if (refused != null) {
    const answer = nodeError(refused, syscall, vpath, vdest);
    fromRefusal.add(answer);
    return answer;
  }
  if (typeof(e.code) === 'string' && /^E[A-Z0-9]+$/.test(e.code)) return nodeError(e.code, wordOf(e, syscall), vpath, vdest);
  // (a Node ERR_* code: by its code, the call's name and the module's own
  // paths; any other is left to the broker's answer, FsBroker answerOf)
  if (typeof(e.code) === 'string' && /^ERR_[A-Z0-9_]+$/.test(e.code)) return codeError(e.code, wordOf(e, syscall), vpath, vdest);
  return e;
}

module.exports = {nodeError, codeError, madeHere, wordOf, virtualUnder, rewrite, scrub, PATH_CUT, fromRefusal: (e) => e != null && typeof(e) === 'object' && fromRefusal.has(e)};
