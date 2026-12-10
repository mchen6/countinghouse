'use strict';
// Where each module's private /data and /tmp live on the host
// (docs/superpowers/specs/2026-10-17-module-sandbox-fs-broker-design.md,
// section 1): <moduleDataPath>/<name>/{data,tmp}, scoped names laid out as
// node_modules does (@scope/name), directories private to the service user.
const fs = require('fs');
const os = require('os');
const path = require('path');
const LOG = require('./logger');
const {moduleText} = require('./module-text');

// A name must map to exactly one directory under the data path and never
// leave it: one segment, or "@scope/name"; no empty, dot-leading or "@"-only
// segments, none ending in a dot or a space (Windows drops those), none in
// an 8.3 short name's form (~ and a digit) or a Windows device name's (con,
// nul.txt, com3); no backslash or NUL. Distinct names give distinct paths on
// a case-sensitive file system (Linux); on Windows and macOS "Foo" and "foo"
// share one, which npm's lowercase rule makes rare (ch-local's names are
// lowercase; a load-time refusal of a case-folded twin is a 1.1 row). Well-formed Unicode
// only (no lone surrogate): the name is also its Redis namespace's,
// URI-encoded (lib/redis-namespace.js).
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
function safeName(name) {
  if (typeof(name) !== 'string' || name.length === 0 || name.length > 214) return false;
  if (!name.isWellFormed()) return false;
  if (name.includes('\0') || name.includes('\\')) return false;
  const parts = name.split('/');
  if (parts.length > 2) return false;
  if (parts.length === 2 && !(parts[0].startsWith('@') && parts[0].length > 1)) return false;
  return parts.every((part, i) => {
    if (part.length === 0 || part.startsWith('.')) return false;
    // (Windows drops a trailing dot or space: "x." would be x's directory)
    if (part.endsWith('.') || part.endsWith(' ')) return false;
    // (Windows: "abcdef~1" can be another directory's 8.3 short name, and a
    // device name -- con, nul.txt, com3 -- is no directory at all)
    if (/~[0-9]/.test(part)) return false;
    if (WINDOWS_DEVICE.test(part.split('.')[0])) return false;
    const scope = (parts.length === 2 && i === 0);
    return scope || !part.startsWith('@');
  });
}

// The one walk every rule about links under the data root uses (the
// reviewer's high on #467, 9): from just below dataRoot down to p, each
// directory lstat'ed, never followed. -> null when each is a real directory
// (or, with missing: 'stop', when one is missing: nothing below it can be
// there); else {path, why} for the first that isn't: 'a link', 'not a
// directory', 'missing' (missing: 'refuse'), 'outside' (p not below dataRoot).
// An operator's link at or above dataRoot itself is theirs: not walked.
async function notRealBelow(dataRoot, p, {missing = 'stop'} = {}) {
  const top = path.resolve(dataRoot);
  const at = path.resolve(p);
  const rel = path.relative(top, at);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return {path: at, why: 'outside'};
  let cur = top;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    let st;
    try { st = await fs.promises.lstat(cur); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return missing === 'stop' ? null : {path: cur, why: 'missing'};
      return {path: cur, why: e.code || 'unreadable'};
    }
    if (st.isSymbolicLink()) return {path: cur, why: 'a link'};
    if (!st.isDirectory()) return {path: cur, why: 'not a directory'};
  }
  return null;
}

function dirsFor(dataRoot, name) {
  if (!safeName(name)) throw new Error(`module name ${JSON.stringify(name)} cannot be used as a data directory name`);
  const root = path.join(path.resolve(dataRoot), ...name.split('/'));
  return {root: root, data: path.join(root, 'data'), tmp: path.join(root, 'tmp')};
}

// A module's own data and tmp, private on every start. mkdir's mode is
// filtered by the umask, which can only clear bits, so every directory it
// makes here is at most 0700; then data and tmp themselves, by their known
// paths, are set to 0700, which puts back in those two what an unusual
// umask cleared and makes private a data or tmp left with other modes. The
// directories above them (--moduleDataPath, <name>, an operator's 0750 for
// a backup group, say) are left as mkdir made or found them. Issue #40: this used to chmod each directory mkdir
// reported creating, walking up to its answer as a string; on Windows the
// answer is namespaced (\\?\C:\...), the walk never met it and passed the
// root.
//
// Each of data and tmp this call creates is recorded in <name>/'s ownership
// marker (lib/data-ownership.js): only a directory the runtime made is ever
// emptied or removed by it.
async function ensureDirs(dataRoot, name) {
  const d = dirsFor(dataRoot, name);
  await makeOwned(d, dataRoot);
  await warnFolders(dataRoot, name, null);
  return d;
}

// Each time a module's folders are prepared (a start, a session's first
// call): a warning, never a change of mode or owner, for the module data
// folder, the module's own folder or its sessions folder when other users
// can write it or another user (not root) owns it, and for a folder above
// the module data folder, up to /, that other users can write without the
// sticky bit (they could rename the data folder away and put another in its
// place). The folders above are those of its path as given and of its real
// path. Under --hardened (Node's permission model on: process.permission)
// they are not checked: the server may not look at a folder outside its
// read grants. A folder that can't be looked at is skipped: this only warns,
// and outside --hardened only a race (a folder gone meanwhile) reaches that.
// Not on Windows, where a mode is only the read-only attribute.
const OTHERS_WRITE = 0o022;
const STICKY = 0o1000;
// (how the Owned line names the owner: by user id, which needs no user
// database --hardened may not let the server read)
const ownerText = (uid) => `user id ${uid}`;
// (a module's name, and a path holding it, cleaned as module text is at
// egress: lib/module-text.js)
const shown = (s) => moduleText(String(s));
// (a path in a suggested command: as it is when the shell takes it as one
// word, else single-quoted, a quote in it written '\'')
const forShell = (s) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
// (the suggested command, made from the path itself: a path cleaning would
// change is named without one, since a command on the cleaned path would act
// on another folder)
const example = (p, command) => (shown(p) === p ? `, for example: ${command} ${forShell(p)}` : '.');
const octal = (mode) => (mode & 0o7777).toString(8).padStart(4, '0');
async function warnFolders(dataRoot, name, sessions) {
  if (process.platform === 'win32' || typeof(process.getuid) !== 'function') return;
  try {
    const me = process.getuid();
    const top = path.resolve(dataRoot);
    const root = dirsFor(dataRoot, name).root;
    // (the data folder as the operator spelled it, followed: a link there is
    // theirs; the module's and its sessions folder never followed)
    const own = [[top, 'the module data folder', fs.promises.stat], [root, `the folder of module ${shown(name)}`, fs.promises.lstat]];
    if (sessions != null) own.push([sessions, `the sessions folder of module ${shown(name)}`, fs.promises.lstat]);
    for (const [p, label, read] of own) {
      const st = await read(p).catch(() => null);
      if (st == null || !st.isDirectory()) continue;
      const at = shown(p);
      if ((st.mode & OTHERS_WRITE) !== 0) {
        LOG.W(`module data: ${label} ${at} can be written by other users (mode ${octal(st.mode)}), who could change or replace what modules keep there. Make it writable only by the user the server runs as${example(p, 'chmod go-w')}`);
      }
      if (st.uid !== me && st.uid !== 0) {
        LOG.W(`module data: ${label} ${at} is owned by another user (${ownerText(st.uid)}), who can change or replace what modules keep there. Make it owned by the user the server runs as${example(p, `chown ${serverUser(me)}`)}`);
      }
    }
    if (process.permission != null) return;
    for (const p of await foldersAbove(top)) {
      const st = await fs.promises.lstat(p).catch(() => null);
      if (st == null || !st.isDirectory()) continue;
      if ((st.mode & OTHERS_WRITE) !== 0 && (st.mode & STICKY) === 0) {
        const at = shown(p);
        LOG.W(`module data: ${at}, a folder above the module data folder, can be written by other users (mode ${octal(st.mode)}, no sticky bit), who could replace the module data folder. Make it writable only by its owner${example(p, 'chmod go-w')}`);
      }
    }
  } catch (e) { /* only a warning: nothing here stops a start */ }
}
// the folders above the data folder, of its path as given and its real path
// (each once, nearest first, / included)
async function foldersAbove(top) {
  const starts = [top];
  const real = await fs.promises.realpath(top).catch(() => null);
  if (real != null) starts.push(real);
  const out = [];
  for (const start of starts) {
    for (let p = path.dirname(start); ; p = path.dirname(p)) {
      if (!out.includes(p)) out.push(p);
      if (path.dirname(p) === p) break;
    }
  }
  return out;
}
function serverUser(uid) {
  try { return os.userInfo().username; } catch (e) { return String(uid); }
}

// data and tmp made private, those this call creates recorded as made
async function makeOwned(d, dataRoot) {
  const made = {};
  for (const [which, dir] of [['data', d.data], ['tmp', d.tmp]]) {
    const before = await fs.promises.lstat(dir).catch(() => null);
    await fs.promises.mkdir(dir, {recursive: true, mode: 0o700});
    await makePrivate(dir);
    if (before == null) made[which] = dir;
  }
  if (made.data != null || made.tmp != null) await require('./data-ownership').record(d.root, made, dataRoot);
}

// chmod 0700, never through a link at data or tmp itself: lstat first, and a
// data or tmp that is a symbolic link (an operator's, to anywhere) is left
// alone, as is what it leads to; otherwise chmod by path. A link at or above
// --moduleDataPath (an operator's, pointing at other storage) moves the
// whole tree, and data and tmp under it are still the module's own, so those
// are made private. A link at <name>/ or an @scope is not: a module's data
// directory can't be a symlink (use a bind mount); data and tmp reached
// through one are never adopted, emptied or removed (lib/data-ownership.js:
// such a link could lead to another module's, the reviewer's high on #467).
//
// Not through a descriptor (open with O_NOFOLLOW, then fchmod), which would
// close the window between the lstat and the chmod: under --hardened the
// main thread runs in Node's permission model, which from Node 24.14
// refuses fchmod even with the write grant on --moduleDataPath ("fchmod API
// is disabled when Permission Model is enabled"). The window is safe to
// leave: this runs before the module's worker exists, under the module's
// lifecycle lock, and a link would have to be swapped in inside <name>/,
// the runtime user's own directory, so only that user or root could race
// it, and either could chmod data and tmp directly.
//
// One already 0700 is not chmod'ed again, so a data or tmp that is right
// on a read-only mount, or owned by another user, starts as before.
//
// On Windows a mode is only the read-only attribute, and mkdir made these
// writable, so nothing is done there.
async function makePrivate(dir) {
  if (process.platform === 'win32') return;
  const st = await fs.promises.lstat(dir);
  if (st.isSymbolicLink() || (st.mode & 0o7777) === 0o700) return;
  await fs.promises.chmod(dir, 0o700);
}

// R1 (the shared-runtime design #236, section 4a): a per-session module's
// data and tmp for one session, <moduleDataPath>/<name>/sessions/<session id>/
// {data,tmp}, beside the module's own <name>/data (which the shared module's
// worker sees, never sessions/). The id is exactly 32 lowercase hex
// characters, so it is one segment and never leaves sessions/.
const SESSION_ID = /^[0-9a-f]{32}$/;
function sessionDirsFor(dataRoot, name, sessionId) {
  if (typeof(sessionId) !== 'string' || !SESSION_ID.test(sessionId)) throw new Error('a session id is 32 lowercase hex characters');
  const sessions = path.join(dirsFor(dataRoot, name).root, 'sessions');
  const root = path.join(sessions, sessionId);
  return {sessions: sessions, root: root, data: path.join(root, 'data'), tmp: path.join(root, 'tmp')};
}
// made private as a module's own are (ensureDirs)
// Never through a link: <@scope>, <name> and <name>/sessions must each be a
// real directory or not exist yet (R1, the rule session-partition.js removes
// by), so mkdir can't create anything outside the data root.
async function ensureSessionDirs(dataRoot, name, sessionId) {
  const d = sessionDirsFor(dataRoot, name, sessionId);
  const bad = await notRealBelow(dataRoot, d.root);
  if (bad != null) throw new Error(`${path.relative(dataRoot, bad.path)} is not a directory`);
  // (recorded in the session root's own marker: sessions/<id>/)
  await makeOwned(d, dataRoot);
  await warnFolders(dataRoot, name, d.sessions);
  return d;
}

// A module's folder: a directory that holds a package.json -- the
// manager's test for a --loadModule directory (lib/module-manager.js) and
// the file broker's for a module installed in a --modulePath folder
// (lib/fs-broker/index.js), one rule for both; the broker's read without
// blocking the main thread (holdsPackageAsync). An entry that can't be
// searched, or a link that leads nowhere, is no module here as for the
// manager: nothing can be made inside it
function holdsPackage(dir) {
  return fs.existsSync(dir) && fs.existsSync(path.join(dir, 'package.json'));
}

// (only a path that isn't there answers false; any other error throws)
async function holdsPackageAsync(dir) {
  const there = (p) => fs.promises.stat(p).then(() => true, (e) => { if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false; throw e; });
  return (await there(dir)) && there(path.join(dir, 'package.json'));
}

module.exports = {safeName, notRealBelow, dirsFor, ensureDirs, sessionDirsFor, ensureSessionDirs, holdsPackage, holdsPackageAsync};
