'use strict';
// An auth store that is a file the runtime opens itself (the sqlite
// provider's database; bin/countinghouse-auth-sqlite.js): it holds API keys
// in the clear, so it is used only when it is this user's own, a regular
// file, never a link, owner-only -- mode 0600 on POSIX, this user's ACL
// alone on Windows (lib/win-acl.js) -- and is made so when it is created
// (B-meter-keys 4r). Its side files (-journal, -wal, -shm) are held to the
// same rule, and its directory must be one only this user can write in:
// SQLite plays back a side file at open, whoever made it. auth.json, a text
// file, is read through lib/private-file.js instead
// (lib/auth/file-provider.js).
//
// SQLite's own side files take the database's mode.
const fs = require('fs');

const path = require('path');
const {sameFile} = require('../file-identity');

const WIN = process.platform === 'win32';
// (SQLite's in-memory database and its anonymous temporary one are no file;
// a `file:` name is a file to node-sqlite3, taken literally)
const isFilePath = (p) => typeof(p) === 'string' && p !== '' && p !== ':memory:';
// the files SQLite keeps beside the database, which it plays back at open
const SIDE_FILES = ['-journal', '-wal', '-shm'];

// The fix a POSIX refusal names, by what it is about ('mode', 'owner'); none
// for a link or anything else, nor on Windows, whose refusal names its own
// icacls fix. Shared by both auth stores (lib/auth/file-provider.js gets the
// kind from lib/private-file.js's refusal), so their refusals read alike.
function fixFor(kind, file) {
  if (WIN) return '';
  if (kind === 'mode' || kind === 'mode-w') return `, as it holds API keys: chmod 600 ${file}`;
  if (kind === 'owner') return `; it holds API keys: chown it to this user, then chmod 600 ${file}`;
  return '';
}

// One file of the store (the database or a side file): -> null when it is
// not there or is this user's own regular file, under one name, never a
// link, owner-only; else a refusal's text.
function fileProblem(file, what) {
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return e.code === 'ENOENT' ? null : `${file} could not be checked (${e.code || e.message})`; }
  if (st.isSymbolicLink()) return `${file} is a symbolic link; ${what} is never opened through a link`;
  if (!st.isFile()) return `${file} is not a regular file`;
  if (st.nlink !== 1) return `${file} has ${st.nlink} names (hard links); ${what} is kept under one name only`;
  if (WIN) {
    // (under --hardened no PowerShell can run, so the ACL can't be read:
    // refused, never opened unchecked)
    if (process.permission != null) return `${file}'s permissions cannot be checked under --hardened on Windows; ${what} is not opened unchecked`;
    const winAcl = require('../win-acl');
    let acl;
    try { acl = winAcl.fileAcl(file); } catch (e) { return `${file}'s access list could not be read (${e.code || 'PowerShell failed'})`; }
    // (no access list at all: said plainly, never the icacls lines, which can't put one on such a volume)
    const problem = winAcl.privateProblem(file, acl) == null ? null : (winAcl.noAccessList(file, acl) || winAcl.privateProblem(file, acl));
    if (problem == null) return null;
    // (a key store: its API keys replaced if someone else may have read it)
    return `${problem}; ${what} must be readable by this user only${winAcl.refusalAdvice(file, acl, {kind: require('../private-file').aclKind(acl), fileKind: 'keys'})}`;
  }
  if (typeof(process.getuid) === 'function' && st.uid !== process.getuid()) return `${file} is not this user's own; ${what} is used only from a file this user owns${fixFor('owner', file)}`;
  if ((st.mode & 0o077) !== 0) return `${file} is accessible by group or others (mode ${(st.mode & 0o777).toString(8)}); it must be 0600${fixFor('mode', file)}`;
  return null;
}

// The directories the store is under (POSIX): SQLite plays back a hot
// -journal beside the database at open, whoever made it, so a directory
// another user can write in lets them rewrite the store (the high on #520,
// M1). Its own directory must be this user's own (or root's) and writable by
// no group or other, sticky or not. Every directory above it must be this
// user's or root's, and writable by no other unless sticky (in a sticky
// one, no one else can rename what this user owns), nor by a group other
// than this user's own primary group (a user-private group, as a umask of
// 0002 leaves a home's directories): otherwise another user could rename
// the store's directory away and put one of theirs in its place. Checked along the path as given and along its real path, so a link
// on the way is judged by where it is. With that, no one else can swap a
// file in between this check and SQLite's open.
function dirProblem(file, what) {
  if (WIN) return null;
  const given = path.dirname(path.resolve(file));
  let real;
  try { real = fs.realpathSync.native(given); } catch (e) { return `${given}, the directory of ${what}, could not be checked (${e.code || e.message})`; }
  const uid = (typeof(process.getuid) === 'function') ? process.getuid() : null;
  const chains = [given, real].map((d) => {
    const out = [];
    for (let at = d; ; at = path.dirname(at)) { out.push(at); if (path.dirname(at) === at) break; }
    return out;
  });
  for (let c = 0; c < chains.length; c++) {
    for (let i = 0; i < chains[c].length; i++) {
      const dir = chains[c][i];
      const own = (i === 0);
      let st;
      try { st = fs.statSync(dir); } catch (e) { return `${dir}, above ${what}, could not be checked (${e.code || e.message})`; }
      if (uid != null && st.uid !== uid && st.uid !== 0) {
        return own
          ? `${file} is in ${dir}, which is not this user's own (nor root's); SQLite plays back a file planted beside ${what}, so keep it in a directory only this user can write in`
          : `${file} is under ${dir}, which is not this user's own (nor root's); another user could move ${what}'s directory, so keep it under directories only this user or root own`;
      }
      const sticky = (st.mode & 0o1000) !== 0;
      const gid = (typeof(process.getgid) === 'function') ? process.getgid() : null;
      // (above the store: others' write is fine in a sticky directory; the
      // group's when it is this user's own primary group)
      const othersWrite = (st.mode & 0o002) !== 0 && (own || !sticky);
      const groupWrite = (st.mode & 0o020) !== 0 && (own || (!sticky && st.gid !== gid));
      if (othersWrite || groupWrite) {
        if (own) {
          // (the fix: this user's own, non-shared directory made private; a
          // shared one -- sticky like /tmp, or root's -- is never to be
          // changed: the store moves)
          const mine = uid != null && st.uid === uid && !sticky;
          const fix = mine ? `keep it in a directory only this user can write in: chmod go-w ${dir}` : 'move it to a directory only this user can write in';
          return `${file} is in ${dir}, and group or others can write in it (mode ${(st.mode & 0o7777).toString(8)}); SQLite plays back a file planted beside ${what}, so ${fix}`;
        }
        return `${file} is under ${dir}, and group or others can write in it (mode ${(st.mode & 0o7777).toString(8)}); another user could move ${what}'s directory, so keep it under directories only this user or root can write in`;
      }
    }
  }
  return null;
}

// -> null when the store is fine (or is no file), or a refusal's text naming
// the fix; never a key: its directory, the database, then each side file.
function storeProblem(file, what) {
  if (!isFilePath(file)) return null;
  const inDir = dirProblem(file, what);
  if (inDir != null) return inDir;
  return filesProblem(file, what);
}

// Under --hardened (POSIX) the server runs under Node's permission model,
// which refuses a look at any folder it isn't granted, so the walk to / that
// dirProblem makes can't run there. The parent makes it before the
// relaunch (parentChecked) and hands on what it checked, the database's path
// and identity (dev, ino), in the relaunch's hand-over on fd 3
// (lib/hardened-realpaths.js), never in the environment: the child checks
// the database is that same file (childChecked). After the parent's walk,
// the folder can be swapped only through the folder above it, which no one
// but its owner or root can write in; a new folder means a different
// database file, so the file's identity covers it. No size or mtime: a
// database may change between the two looks. Each side opens the database
// without waiting (O_NONBLOCK: a FIFO would hold the open until a writer
// came) and takes only a regular file. Neither asks that the database be on
// its folder's volume: a file mounted at its path (only root can mount) is
// taken as the file there, checked by its identity, its one name, its owner
// and its mode, as a start without --hardened checks it.
const {O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW} = fs.constants;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

// The database and its side files, each as fileProblem checks it.
function filesProblem(file, what) {
  const own = fileProblem(file, what);
  if (own != null) return own;
  return sidesProblem(file, what);
}

// The side files alone, each as fileProblem checks it.
function sidesProblem(file, what) {
  for (let i = 0; i < SIDE_FILES.length; i++) {
    const side = fileProblem(file + SIDE_FILES[i], what);
    if (side != null) return side;
  }
  return null;
}

// The parent's side, before the relaunch: the walk, the database made when
// it is not there (an exclusive create, never through a link, 0600: an
// empty file the child's SQLite gives its schema), the files checked, and
// the identity handed on. The database is opened first and its identity
// taken from that descriptor; after the checks the path must still name
// it. -> {refusal: a refusal's text, or null; checked: what the child is
// handed, {path, dev, ino}, or null}. hooks.afterOpen: a test's, between
// the open and the checks. given: the path the operator gave, when file is
// the database by another spelling (its folder's real path): the folders
// on it are walked first, as a plain start walks them, then file's.
function parentChecked(file, what, hooks = {}, given = null) {
  const refused = (refusal) => ({refusal, checked: null});
  if (WIN || !isFilePath(file)) return refused(null);
  const inDir = (given != null ? dirProblem(given, what) : null) || dirProblem(file, what);
  if (inDir != null) return refused(inDir);
  try {
    const made = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try { fs.fchmodSync(made, 0o600); } finally { fs.closeSync(made); }
  } catch (e) {
    if (e.code !== 'EEXIST') return refused(`${file} could not be created (${e.code || e.message})`);
  }
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch (e) { return refused(fileProblem(file, what) || `${file} could not be opened (${e.code || e.message})`); }
  try {
    const held = fs.fstatSync(fd, {bigint: true});
    if (!held.isFile()) return refused(`${file} is not a regular file`);
    if (typeof(hooks.afterOpen) === 'function') hooks.afterOpen(file);
    const problem = filesProblem(file, what);
    if (problem != null) return refused(problem);
    let atPath;
    try { atPath = fs.lstatSync(file, {bigint: true}); } catch (e) { atPath = null; }
    if (!sameFile(atPath, held)) return refused(`${file} was changed or replaced while it was checked: start again`);
    return {refusal: null, checked: {path: file, dev: String(held.dev), ino: String(held.ino)}};
  } finally {
    fs.closeSync(fd);
  }
}

// The child's side, under the permission model: the parent's word comes
// in the relaunch's hand-over (none in a process started under
// --permission by hand); the database is the file the parent checked, a
// regular file under one name, this user's own and 0600, all read from its
// own descriptor, never the path a second time; then its side files as
// fileProblem checks them. -> null, or a refusal's text.
function childChecked(file, what) {
  const want = require('../hardened-realpaths').sqliteStore();
  if (want == null || typeof(want) !== 'object' || ['path', 'dev', 'ino'].some((k) => typeof(want[k]) !== 'string') || !/^\d+$/.test(want.dev) || !/^\d+$/.test(want.ino) || want.path !== file) {
    return `${file}'s folders can't be checked under Node's permission model, and were not checked before the relaunch for this file: start countinghouse with --hardened instead of under node --permission`;
  }
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch (e) { return `${file} is not the file checked before the relaunch (${e.code || e.message}): start again`; }
  try {
    const held = fs.fstatSync(fd, {bigint: true});
    if (!held.isFile()) return `${file} is not a regular file`;
    if (!sameFile(held, {dev: BigInt(want.dev), ino: BigInt(want.ino)})) {
      return `${file} is not the file checked before the relaunch (it was changed or replaced since): start again`;
    }
    if (held.nlink !== 1n) return `${file} has ${held.nlink} names (hard links); ${what} is kept under one name only`;
    if (typeof(process.getuid) === 'function' && held.uid !== BigInt(process.getuid())) return `${file} is not this user's own; ${what} is used only from a file this user owns${fixFor('owner', file)}`;
    if ((held.mode & 0o077n) !== 0n) return `${file} is accessible by group or others (mode ${(held.mode & 0o777n).toString(8)}); it must be 0600${fixFor('mode', file)}`;
  } finally {
    fs.closeSync(fd);
  }
  return sidesProblem(file, what);
}

// The file checked, or made owner-only when it is not there (an exclusive
// create, mode 0600 -- on Windows with this user's ACL alone). -> null, or a
// refusal's text. Under the permission model (POSIX), the parent's check
// handed on (childChecked).
function preparedStore(file, what) {
  if (!isFilePath(file)) return null;
  if (!WIN && process.permission != null) return childChecked(file, what);
  const problem = storeProblem(file, what);
  if (problem != null) return problem;
  if (fs.existsSync(file)) return null;
  try {
    if (WIN) require('../win-acl').createPrivate(file, '');
    else { fs.closeSync(fs.openSync(file, 'wx', 0o600)); fs.chmodSync(file, 0o600); }
  } catch (e) {
    if (e.code !== 'EEXIST') return `${file} could not be created (${e.code || e.message})`;
    return storeProblem(file, what);
  }
  return null;
}

module.exports = {storeProblem, preparedStore, parentChecked, isFilePath, fixFor};
