'use strict';
// The file calls the broker makes on the main thread (fs/promises), each
// checked first by the permission model's own check
// (process.permission.has) where the model is on: a path it refuses
// answers ERR_ACCESS_DENIED, shaped as Node's own refusal, and the call
// isn't made. A path it allows goes to the call unchanged, where Node
// checks it again. A call with two paths checks each, for the access Node
// checks it for (src/node_file.cc). This only adds refusals; without the
// model, every call is fs/promises' own.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const {fileURLToPath} = require('url');
const {BIG} = require('../file-identity');

const READ = 'fs.read';
const WRITE = 'fs.write';
const NAMES = {[READ]: ['FileSystemRead', '--allow-fs-read'], [WRITE]: ['FileSystemWrite', '--allow-fs-write']};

function refused(scope, p) {
  const [permission, flag] = NAMES[scope];
  return Object.assign(new Error(`Access to this API has been restricted. Use ${flag} to manage permissions.`),
    {code: 'ERR_ACCESS_DENIED', permission, resource: path.toNamespacedPath(p)});
}

// A path as a string: a file URL or a Buffer as the path it names. A Buffer
// that isn't UTF-8 answers null (refused), anything else undefined (left to
// the call).
function asString(p) {
  if (typeof(p) === 'string') return p;
  if (Buffer.isBuffer(p)) { const s = p.toString('utf8'); return Buffer.from(s, 'utf8').equals(p) ? s : null; }
  if (p instanceof URL) { try { return fileURLToPath(p); } catch (e) { return undefined; } }
  return undefined;
}

// checks: [scope, path] pairs, in the order Node checks them: the first
// refused throws. A path that isn't one, or holds a NUL, is left to the
// call's own validation.
function check(checks) {
  const model = process.permission;
  if (model == null) return;
  for (const [scope, given] of checks) {
    const p = asString(given);
    if (p === null) throw refused(scope, Buffer.from(given).toString('latin1'));
    if (p === undefined || p.includes('\0')) continue;
    if (!model.has(scope, p)) throw refused(scope, p);
  }
}

// open's checks by its flags, as Node's: read unless write-only; write
// unless read-only, or when it appends, creates, truncates or makes a
// temporary file (Windows). Flags it doesn't know are left to open's own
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
  try { check(checks); } catch (e) { return Promise.reject(e); }
  return fsp[name](...args);
};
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
  symlink: (target, p, ...rest) => call('symlink', [[READ, target], [WRITE, target], [WRITE, p]], [target, p, ...rest]),
  open: (p, flags, ...rest) => call('open', openChecks(p, flags), [p, flags, ...rest]),
  // (file-identity's identStat, an lstat that reads identity exactly, checked)
  identStat: (p) => call('lstat', [[READ, p]], [p, BIG])
});
