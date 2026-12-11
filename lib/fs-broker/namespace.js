'use strict';
// A module's file namespace (docs/superpowers/specs/2026-10-17-module-
// sandbox-fs-broker-design.md, section 1): /app, /data, /tmp and declared
// paths, the synthesised directories above them, and everything else
// ("outside"). prepare() resolves every root and protected path once, at
// spawn; resolve() is then pure path arithmetic, and the broker does the
// per-request host checks against the prepared real paths.
// (fs/promises, checked under the permission model: checked-fs.js)
const fsp = require('./checked-fs');
const {idKnown} = require('../file-identity');
const path = require('path').posix;

function inside(p, root) {
  return p === root || p.startsWith(root === '/' ? '/' : `${root}/`);
}

// A path argument as a string: a Buffer decoded. A string is a path as it
// is, even one that starts with file:, as Node's fs reads one. Nothing else
// is a path here: the worker's patch hands the broker a URL's path, never the
// URL (patch.js p()).
function pathString(p) {
  let s = p;
  if (Buffer.isBuffer(s)) s = s.toString('utf8');
  if (typeof(s) !== 'string') throw Object.assign(new TypeError('path must be a string or Buffer'), {code: 'ERR_INVALID_ARG_TYPE'});
  if (s.includes('\0')) throw Object.assign(new TypeError('path must not contain null bytes'), {code: 'ERR_INVALID_ARG_VALUE'});
  return s;
}

// The broker's caps on a path and a name: 32767
// UTF-16 units a path, 255 a name. A path past either, by its text ("/" and
// "\" separators alike), is refused as a system refuses one, ENAMETOOLONG,
// before anything else is done with it.
const PATH_MAX_UNITS = 32767;
const NAME_MAX_UNITS = 255;
function tooLong(s) {
  if (s.length > PATH_MAX_UNITS) return true;
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x2f || c === 0x5c) run = 0;
    else if (++run > NAME_MAX_UNITS) return true;
  }
  return false;
}

function toVirtualPath(p, cwd) {
  return path.resolve(cwd || '/', pathString(p));
}

const DRIVE = /^[a-zA-Z]:/;
// (a host path with its drive letter, if it has one, in upper case, as
// realpath gives it, whatever the working directory's)
const upperDrive = (r) => (DRIVE.test(r) ? r[0].toUpperCase() + r.slice(1) : r);
// A declared root's host path. On Windows a module names a declared folder
// without its drive, with '/' between names (its virtual path); the host's
// own calls and answers name it with the drive, in the host's separators:
// the host path is that form, as /app, /data and /tmp are, so a path Node
// or the kernel gives back is compared in one form. Only on the host's own
// platform (native): an emulated win32 namespace keeps the path as given.
const declaredHost = (p, hp, native) => (native && hp.sep === '\\' ? upperDrive(hp.resolve(p)) : p);
// (a root as the operator's texts name it: a declared one as declared)
const shown = (r) => (r.name === 'declared' ? r.vroot : r.host);

// (checked-fs's: a path the permission model refuses answers
// ERR_ACCESS_DENIED on every Node)
const statOf = (p, o) => fsp.stat(p, o);

// Where a declared root was found at start: a folder by the folder holding
// its real path (folderPlace), or, where it can't be looked at, the nearest
// folder above it that can ({missing:
// true}, with that folder's real path, for a volume that gives no file ids),
// with the answer the root's own path gave (code); for a declared file, the
// folder holding it ({file: true}). {unread: true} where no folder on its
// way can be looked at -- but a root Node's permission model refuses to
// look at itself, with no folder above it to look at either, is placed as
// such a root is (the broker's rootPlace): nothing recorded.
async function placeIdOf(host, hp) {
  let code = null;
  for (let at = host; ; at = hp.dirname(at)) {
    let st = null;
    try { st = await statOf(at, {bigint: true}); } catch (e) {
      if (at === host) code = e.code;
      if (hp.dirname(at) === at) return code === 'ERR_ACCESS_DENIED' ? null : {unread: true};
      continue;
    }
    // (a declared file: by the folder holding it)
    if (at === host && !st.isDirectory()) return (await fileAnchor(host, hp)) || {unread: true};
    if (at === host) return folderPlace(host, st, hp);
    return {at, dev: st.dev, ino: st.ino, missing: true, code, real: await fsp.realpath(at).catch(() => null)};
  }
}

// Whether a walk's end is the folder the system found (a and b, their two
// stats, or null): by identity where both give a known file id; never where
// one does and the other not, or where they are on two devices (one file's
// id and device don't change between two stats); else -- both unknown on one
// device, or a stat missing -- as byPath says.
function endsAlike(a, b, byPath) {
  if (idKnown(a) && idKnown(b)) return a.dev === b.dev && a.ino === b.ino;
  if (a != null && b != null && (idKnown(a) !== idKnown(b) ||
    (typeof(a.dev) === 'bigint' && typeof(b.dev) === 'bigint' && a.dev !== b.dev))) return false;
  return byPath;
}

// A declared folder there now (st, its stat): by the folder holding its real
// path (above), which the broker's rootIdMoved compares; by its own file
// only where its real path has no folder above it, or none that could be
// looked at.
async function folderPlace(host, st, hp) {
  const real = await fsp.realpath(host).catch(() => null);
  const upAt = real == null ? null : hp.dirname(real);
  const up = (upAt == null || upAt === real) ? null : await statOf(upAt, {bigint: true}).catch(() => null);
  return {at: host, dev: st.dev, ino: st.ino, missing: false, code: null, real: null,
    above: up == null ? null : {at: upAt, dev: up.dev, ino: up.ino, real: upAt}};
}

// A declared file's place: the folder holding it, by its file id and its real
// path (for a volume that gives none); null where it can't be looked at. At
// start (placeIdOf) and for one made since (the broker's rootIdMoved).
async function fileAnchor(host, hp) {
  const at = hp.dirname(host);
  const st = await statOf(at, {bigint: true}).catch(() => null);
  if (st == null) return null;
  return {at, dev: st.dev, ino: st.ino, missing: false, file: true, code: null, real: await fsp.realpath(at).catch(() => null)};
}

// Under --hardened a protected path's real path comes from the parent: Node
// refuses to resolve a granted directory whose name another grant extends
// (lib/hardened-realpaths.js, which holds only what realpath gave).
//
// A path not there is placed where it would be made: the real path of its
// nearest folder that is there, and the names below it as written.
// Declared through an operator's link, or in another case than its
// folders' on a volume that folds names, that is where the kernel makes
// it, not where its spelling reads. (A writable root placed so through a
// link in a root the module can write is kept as written: prepare.)
//
// A path realpath can't place otherwise is resolved by the host's rules,
// its drive letter upper case, whatever the working directory's, so it
// compares with the places the walk and the broker resolve, which on
// Windows have a drive where a declared path has none. That is one
// refused, one with a folder on its way that can't be looked at, or a
// link to nothing on its way (what is made through it is made where it
// leads, which only a walk says). So is one with a ".." in it: no caller
// gives one (protected paths are resolved, lib/fs-broker/index.js
// protectedPaths; declarations hold none), and one given is kept as
// written. Such a root, where its spelling isn't the kernel's, is one no
// name the module gives reaches: it stays closed; and a read-only root
// walked through the same refused names can't be checked, and is refused
// at start.
//
// {real, written}: written is the path as written (resolved, its drive
// upper case) where realpath didn't answer for the path itself -- placed,
// or resolved by the host's rules -- else null. A clash is looked for at
// both (prepare). native: the namespace's paths are in the host's form
// (POSIX or Windows); in the other (cfg.platform, which only the tests
// give) a path isn't placed by the host's answers for the folders above
// it, which are in the host's form: a path not there is kept as written.
async function placeOf(p, hp, native) {
  const real = (q) => {
    const k = knownReal(q);
    return k != null ? Promise.resolve(k) : fsp.realpath(q);
  };
  const full = upperDrive(hp.resolve(p));
  const as = (r) => ({real: r, written: full});
  try { return {real: await real(p), written: null}; } catch (e) {
    if (!native || e == null || e.code !== 'ENOENT' || String(p).split(/[\\/]/).includes('..')) return as(full);
  }
  const below = [];
  let at = full;
  for (;;) {
    // (a name there -- a link to nothing -- or one that can't be looked at)
    if (await fsp.lstat(at).then(() => true, (e) => e == null || e.code !== 'ENOENT')) return as(full);
    const up = hp.dirname(at);
    if (up === at) return as(full);
    below.unshift(hp.basename(at));
    at = up;
    try { return as(hp.join(await real(at), ...below)); } catch (e) {
      if (e == null || e.code !== 'ENOENT') return as(full);
    }
  }
}

// (the --hardened record's answer for a path by either case of its drive
// letter, the record keeping the one it was given; or null)
function knownReal(q) {
  const known = require('../hardened-realpaths');
  const spellings = DRIVE.test(q) ? [q, q[0].toUpperCase() + q.slice(1), q[0].toLowerCase() + q.slice(1)] : [q];
  const k = spellings.find((x) => known.has(x));
  return k != null ? known.realpathSync(k) : null;
}

// Every name the kernel meets resolving the path p, in order, as realpath
// walks it: each by its place (the real path of the folder holding it, and
// its name; a folder by its real path, so in the case and long form the
// volume keeps, as a root's real path is) and its own status (lstat,
// identity exact), a link followed to where it leads, a ".." taken from the
// real folder reached. {names, real,
// missing, failed, blind}: real is where the walk ends; missing is the place
// of the first name that isn't there, the rest not walked; failed says why
// the walk couldn't be finished (blind: the part not walked could lead
// anywhere, as it can't past a file, or more than 40 links, where the kernel
// stops too: Linux at 40, macOS sooner; not Windows, which follows 63), naming a path only while no link has been
// followed (then a name on the path as given): past one, a name can be one
// a module made, so none is said ('': the refusal ends at "checked"), and
// a link's target never is. A name that can't be looked at is taken where
// the --hardened record or realpath puts it, only outside every folder the
// module can write (inWritable): it is no name the module can change; one
// put in such a folder fails the walk. into: the walk stopped at, or was
// led into, a name in such a folder that it didn't take as one of names.
// Inside one, or where neither puts it, it fails the walk; but one Node's
// permission model refuses (--hardened), being outside every grant and so
// outside every folder the module can write, granted all, is taken as
// written; past it, until realpath gives a folder's place, a name not
// there or a link fails the walk, their places unknown, and so does a name
// that realpath puts in such a folder; so do a link that can't
// be read, more than 40 links, and on Windows a name of dots and spaces
// other than "." and ".." (Win32 trims it, and may read it as either), and a
// link target in any form but
// a relative one, one from a drive's root or the link's ("C:\x", "\x"), or
// "\\?\" before a drive letter: a UNC share, a volume's own name (a mount
// point), a device path (each from two separators), an NT-namespace one
// ("\??\"), a drive-relative "C:x", or one with a "?" anywhere, which no
// name holds ("C:\??\C:\x", the link Node makes when asked for "\??\C:\x";
// the one such character Node itself puts in a target).
async function namesOf(p, hp, win32, inWritable) {
  const {identStat} = fsp;
  const split = (s) => s.split(win32 ? /[\\/]/ : '/').filter((n) => n !== '');
  const full = upperDrive(hp.resolve(p));
  let cur = hp.parse(full).root;
  const rest = split(full.slice(cur.length));
  const names = [];
  // (each ".." the walk applied: the place it was applied to, and how many
  // names had been walked then)
  const climbs = [];
  const fail = (failed, blind = true, into = false) => ({names, climbs, real: null, missing: null, failed, blind, into});
  const code = (e) => ((e != null && typeof(e.code) === 'string' && /^[A-Z0-9_]+$/.test(e.code)) ? e.code : 'an error');
  let hops = 0;
  let past = false;
  let guessed = false;
  while (rest.length > 0) {
    const n = rest.shift();
    if (n === '.') continue;
    // (past a name taken as written, a ".." applies to wherever that name
    // really leads, which is unknown: the rest isn't walked)
    if (n === '..' && guessed) return fail('', true, inWritable(cur));
    if (n === '..') { climbs.push({from: cur, after: names.length}); cur = hp.dirname(cur); continue; }
    // (on Windows a name of dots and spaces other than "." and "..", which
    // Win32 trims and may read as either, isn't walked; what follows it may
    // lead anywhere, through a folder the module can write too: counted as
    // such a name)
    if (win32 && /^[. ]+$/.test(n)) return fail(past ? '' : `${hp.join(cur, n)} can't be checked`, true, true);
    const at = hp.join(cur, n);
    let st;
    try { st = await identStat(at); } catch (e) {
      // (past a name taken as written, where it would be made is unknown)
      if (e.code === 'ENOENT' && guessed) return fail('', true, inWritable(at));
      if (e.code === 'ENOENT') return {names, climbs, real: null, missing: at, failed: null, blind: false, into: inWritable(at)};
      // (a file on the way: nothing can be made there)
      if (e.code === 'ENOTDIR') return fail(past ? '' : `${at} can't be checked (${code(e)})`, false, inWritable(at));
      if (inWritable(at)) return fail(past ? '' : `${at} can't be checked (${code(e)})`, true, true);
      // (taken as written, the next name's realpath could go anywhere, deep
      // into a root the module can write, the names on its way unwalked)
      cur = knownReal(at);
      if (cur == null) cur = await fsp.realpath(at).catch(() => null);
      if (cur == null && e.code === 'ERR_ACCESS_DENIED') {
        cur = at;
        guessed = true;
        // (it may be a link: what follows is said as past one)
        past = true;
        continue;
      }
      if (cur == null) return fail(past ? '' : `${at} can't be checked (${code(e)})`);
      // (a name resolved elsewhere: what follows may be past a link; and
      // one that lands in a root the module can write, the root itself
      // included, may have gone through the module's own links there,
      // which then go unwalked and unpinned)
      if (cur !== at) {
        if (inWritable(cur)) return fail(past ? '' : `${at} can't be checked (${code(e)})`, true, true);
        past = true;
      }
      guessed = false;
      continue;
    }
    if (!st.isSymbolicLink()) {
      let err = null;
      cur = await fsp.realpath(at).catch((e) => { err = e; return null; });
      if (cur == null) return fail(past ? '' : `${at} can't be checked (${code(err)})`, true, inWritable(at));
      // (past a name taken as written: found elsewhere, the walk may have
      // gone through names it never saw, in a folder the module can write)
      if (guessed && cur !== at) {
        if (inWritable(cur)) return fail('', true, true);
        past = true;
      }
      // (its place known now: what follows is walked from it)
      guessed = false;
      names.push({place: cur, st});
      // (a file with names still to walk: nothing can be made below it)
      if (!st.isDirectory() && rest.length > 0) return fail(past ? '' : `${hp.join(at, rest[0])} can't be checked (ENOTDIR)`, false);
      continue;
    }
    // (past a name taken as written, a link's own place is unknown, and its
    // target leads from there: realpath would say only where it ends)
    if (guessed) return fail('', true, inWritable(at));
    const link = {place: at, st};
    names.push(link);
    const first = !past;
    past = true;
    if (++hops > 40) return fail('more than 40 links along the way', win32);
    let target;
    try { target = await fsp.readlink(at); } catch (e) { return fail(first ? `the link ${at} can't be read (${code(e)})` : ''); }
    // (its text as read: the broker's per-call look at a held way compares it)
    link.target = target;
    if (win32) {
      const long = /^\\\\\?\\[a-zA-Z]:\\/.test(target);
      if ((!long && /^[\\/](?:[\\/]|\?\?[\\/])/.test(target)) || (!long && DRIVE.test(target) && !hp.isAbsolute(target)) ||
        target.slice(long ? 4 : 0).includes('?')) {
        return fail(first ? `the link ${at} leads somewhere in a form that isn't followed` : '');
      }
      if (long) target = target.slice(4);
    }
    if (hp.isAbsolute(target)) {
      const root = hp.parse(target).root;
      // (on Windows a target from the root of no drive is on the link's own)
      cur = (win32 && !DRIVE.test(root)) ? hp.parse(cur).root : root;
      rest.unshift(...split(target.slice(root.length)));
    } else rest.unshift(...split(target));
  }
  return {names, climbs, real: cur, missing: null, failed: null, blind: false};
}

async function typeOf(p, failed) {
  try { return (await fsp.stat(p)).isDirectory() ? 'dir' : 'file'; } catch (e) {
    if (failed != null) failed(e != null && typeof(e.code) === 'string' ? e.code : null);
    return 'missing';
  }
}

function createNamespace(cfg) {
  const self = {roots: [], refused: [], refusedAtStart: [], pinned: [], prepared: false};
  // Windows (issue #40): "\" is a separator there. The worker's patch gives
  // every path the "/" form but a drive-qualified, UNC or device one
  // (lib/fs-broker/roots.js virtualFormFor); what still holds a "\" is not
  // a namespace path, and a path with a drive letter is never a name under
  // the cwd. cfg.platform is for the tests; POSIX is unchanged.
  const win32 = (cfg.platform || process.platform) === 'win32';
  self.win32 = win32;
  self.platform = cfg.platform || process.platform;
  // Host paths (a root's host and real paths, the broker's realpath
  // answers) are the host's: split with path.win32 on Windows, where a real
  // path is in a root by either separator, names compared as given but the
  // drive letter's case (as lib/fs-broker/roots.js underFor); POSIX exactly
  // as before.
  self.hostPath = win32 ? require('path').win32 : path;
  const drive = upperDrive;
  const insideHost = win32
    ? (q, r) => {
      const p = drive(q);
      const root = drive(r);
      return p === root || p.startsWith(/[\\/]$/.test(root) ? root : `${root}\\`) || p.startsWith(`${root}/`);
    }
    : inside;
  const rest = win32 ? (s) => s.replace(/\\/g, '/') : (s) => s;
  let byVroot = [];
  let byReal = [];
  let byHost = [];

  self.prepare = async function() {
    const native = win32 === (process.platform === 'win32');
    // (each path by its real path and, where realpath didn't answer for it,
    // its path as written too: placeOf. Two overlap where any of the one's
    // is inside any of the other's, either way round -- so a path placed
    // past a link still clashes where its spelling does, as it did when it
    // was taken as written only)
    const places = (x) => (x.written != null && x.written !== x.real ? [x.real, x.written] : [x.real]);
    const overlap = (a, b) => places(a).some((q) => places(b).some((r) => insideHost(q, r) || insideHost(r, q)));
    const protectedReal = [];
    for (const p of cfg.protectedPaths || []) protectedReal.push(Object.assign({text: p}, await placeOf(p, self.hostPath, native)));
    const moduleRootPlace = cfg.moduleRoot != null ? await placeOf(cfg.moduleRoot, self.hostPath, native) : null;
    // (cfg.otherCode: every other module's code the runtime knows, each
    // {name, path} -- lib/fs-broker/index.js createForWorker; each by its
    // text and its place, as a protected path is)
    const otherCode = [];
    for (const c of cfg.otherCode || []) otherCode.push(Object.assign({text: c.path, name: c.name}, await placeOf(c.path, self.hostPath, native)));
    self.ownCodeWritable = [];
    const kept = [];
    for (const d of cfg.declared || []) {
      const at = await placeOf(d.path, self.hostPath, native);
      const clash = protectedReal.find((p) => insideHost(p.text, d.path) || insideHost(d.path, p.text) || overlap(p, at));
      // cfg.protectedLinks: the links countinghouse is reached through, each
      // by its place, its name in its parent's real path (lib/fs-broker/
      // install-links.js; #280's follow-up). A writable root that holds one
      // -- the link's directory or one above it, as declared or by its real
      // path, so by any spelling -- could repoint it. The link is protected,
      // not what it leads to: a root inside its target is none of this
      // check's, and a read-only root repoints nothing.
      const held = (clash == null && d.access === 'rw') ? (cfg.protectedLinks || []).find((l) => insideHost(l, d.path) || places(at).some((q) => insideHost(l, q))) : null;
      // (a writable path over another module's code, either way round, by
      // its text or its place: refused as a protected path is, in every
      // mode but off, where nothing is compared; a read-only one changes
      // nothing)
      const code = (clash == null && held == null && d.access === 'rw') ? otherCode.find((c) => insideHost(c.text, d.path) || insideHost(d.path, c.text) || overlap(c, at)) : null;
      // (a writable path over the module's own code, either way round: its
      // /app stays read-only by every name, so what the load-time tree
      // check read is what runs; the _stat PR)
      const ownRoot = d.access === 'rw' && cfg.moduleRoot != null && moduleRootPlace != null &&
        (insideHost(d.path, cfg.moduleRoot) || insideHost(cfg.moduleRoot, d.path) || overlap(at, moduleRootPlace));
      // (the more specific reason first: a protected path, ch-local's home
      // among them, or a link countinghouse runs through; then the module's
      // own code -- refused unless the mode is audit without --hardened,
      // where it is kept and said, or off, which decides nothing: a caller
      // that gives no mode fails closed; the high reviews of #451 and #452,
      // and #451's CI, sandbox 58)
      if (clash != null) self.refused.push({path: d.path, reason: `overlaps countinghouse's ${clash.text}`});
      else if (held != null) self.refused.push({path: d.path, reason: `holds ${held}, on a path countinghouse runs through`});
      else if (code != null) self.refused.push({path: d.path, reason: `overlaps the code of module ${code.name}`});
      else if (ownRoot && !(cfg.mode === 'audit' && cfg.hardened !== true) && cfg.mode !== 'off') self.refused.push({path: d.path, reason: 'overlaps the module\'s own code (/app), which is read-only'});
      else {
        if (ownRoot) self.ownCodeWritable.push(d.path);
        kept.push(d);
      }
    }
    const base = [
      {vroot: '/app', host: cfg.moduleRoot, access: 'r', writable: false, quota: false, name: 'app'},
      {vroot: '/data', host: cfg.dataDir, access: 'rw', writable: true, quota: true, name: 'data'},
      {vroot: '/tmp', host: cfg.tmpDir, access: 'rw', writable: true, quota: true, name: 'tmp'}
    ].concat(kept.map((d) => ({vroot: d.path, host: declaredHost(d.path, self.hostPath, native), access: d.access, writable: d.access === 'rw', quota: false, name: 'declared'})));
    for (const r of base) {
      Object.assign(r, await placeOf(r.host, self.hostPath, native));
      r.type = await typeOf(r.host, (code) => { r.statCode = code; });
    }
    // A writable root not there, placed past a link (placeOf), is placed
    // only where no link on its way is in a root the module can write -- by
    // the place the link is at: the module could have made it, or moved one
    // of its own there, and so chosen where the root's name leads, into a
    // read-only root beside it. Such a root, or one whose way can't be
    // walked, is kept as written, as one no name the module gives reaches:
    // it stays closed, as it did before roots not there were placed; under
    // audit too, which refuses a write in a read-only root as enforce does.
    // Each is judged against every writable root's places as placeOf gave
    // them, so the order of the declarations decides nothing. (Under off,
    // which decides nothing, placed.)
    // A declared writable root that is there is kept as written too where,
    // past a link on its way in a root the module can write, the way
    // applies any "..", or can't be walked to its end: where it is then
    // found could depend on what is at a name the module can make or
    // remove, which it would learn at each start. (Any "..", wherever it
    // climbs from: telling the climbs that are safe from those that aren't
    // is left undone.) And, link or no link, where the walk finds a name
    // missing, or ends elsewhere than the system's look found the root, or
    // where that look found it and stat found it not there: the two looks
    // are two, and a way moved between them (by another worker with write
    // on a folder on it) would have it followed wherever the first look
    // said. Kept as written, it holds nothing and answers as outside,
    // one answer whatever is out there (r.closed: the broker's
    // heldWayMoved).
    if (cfg.mode !== 'off') {
      const writable = base.filter((h) => h.writable).map((h) => ({h, places: [h.host].concat(places(h))}));
      const close = [];
      for (const r of base) {
        if (!r.writable || (r.written === r.real && r.name !== 'declared')) continue;
        if (r.written == null && r.name !== 'declared') continue;
        const inOther = (q) => writable.some((o) => o.h !== r && o.places.some((x) => insideHost(q, x)));
        const w = await namesOf(r.host, self.hostPath, win32, inOther);
        const first = w.names.findIndex((n) => n.st.isSymbolicLink() && inOther(n.place));
        // (any name the walk passed in a root the module can write, or one
        // it was led into there and stopped at: what it found there the
        // module could have changed since the system's look)
        const touched = w.into === true || w.names.some((n) => inOther(n.place));
        // (where the system's look found it elsewhere than its path as
        // written: through names the walk may not have seen. On Windows the
        // look gives the folders' own case and long names, so a path
        // written in another case or by short names reads as placed too:
        // that keeps more only where the walk stopped blind or the stat
        // failed otherwise than "not there", never less)
        const placed = upperDrive(r.real) !== upperDrive(self.hostPath.resolve(r.host));
        // (a declared root taken as written by placeOf -- realpath failed
        // other than "not there": a loop, a file on the way -- or placed
        // where it is written: closed only past such a link. A folder not
        // made yet with no such link on its way, or one that can't be
        // looked at, opens as before)
        if (r.written != null && r.written === r.real) {
          if (first >= 0) close.push(r);
          continue;
        }
        // (one not there, placed past a link: and where the walk passed a
        // name the module can change, its missing name must lead to the
        // place chosen -- a way changed since leads elsewhere)
        if (r.written != null) {
          if (w.failed != null || first >= 0 || (touched && !(w.missing != null && insideHost(r.real, w.missing)))) close.push(r);
          continue;
        }
        // (a root the --hardened record placed: resolved by the launching
        // process before the server started, never looked at again, and
        // the runtime can't walk past its grants -- only the link rule)
        if (knownReal(r.host) != null) {
          if (first >= 0 && (w.failed != null || w.missing != null || w.climbs.some((c) => c.after > first))) close.push(r);
          continue;
        }
        // (a walk that can't be finished closes where it passed a name the
        // module can change -- a way moved at start passes one -- and where
        // it stopped with names left that it couldn't see past, which the
        // system's look followed: those names, unchecked, decide where the
        // root is, and a check that can't be made refuses. An operator's way
        // the walk doesn't follow, such as a share's link on Windows,
        // closes with it)
        if (w.failed != null) {
          if (touched || (w.blind === true && placed)) close.push(r);
          continue;
        }
        // (stat failing otherwise than "not there" -- a folder that can't be
        // looked at -- closes where the walk passed such a name, or where
        // the system's look found it elsewhere than its path as written; at
        // its path as written it counts as not there, as before, the walk's
        // end still compared, by path where its identity can't be read)
        const gone = r.type === 'missing' && (r.statCode === 'ENOENT' || r.statCode === 'ENOTDIR');
        const unread = r.type === 'missing' && !gone;
        if (unread && (touched || placed)) {
          close.push(r);
          continue;
        }
        // (the walk's end against the system's: endsAlike, as a read-only
        // root's is below)
        let same = !gone && w.missing == null;
        if (same) {
          const {identStat} = fsp;
          const [a, b] = await Promise.all([identStat(w.real).catch(() => null), identStat(r.real).catch(() => null)]);
          same = endsAlike(a, b, (unread || (a != null && b != null)) && w.real === r.real);
        }
        if (!same || (first >= 0 && w.climbs.some((c) => c.after > first))) close.push(r);
      }
      for (const r of close) {
        if (r.written == null) r.written = upperDrive(self.hostPath.resolve(r.host));
        // (a declared root kept holds nothing and answers one way, in
        // either branch; /data and /tmp are never closed)
        if (r.name === 'declared') r.closed = true;
        r.real = r.written;
      }
    }
    // A read-only root inside a root the module can write: every name on
    // the way between them, and the inner root itself, by any spelling.
    // Rename one of those folders away, write through the new name as the
    // outer root's, rename it back, and the inner root's files are the
    // module's (both modes, unreported); make the folders up to one not there
    // yet, through a link of the module's, and its own name leads where the
    // module wrote. So such a declared folder refuses the start
    // (refusedAtStart: under enforce the spawn is refused, under audit it is
    // said; lib/fs-broker/index.js) while it isn't there -- wherever its walk
    // (namesOf: the folders on the way, the links, the place it would be
    // made), its real path or its name as written lies inside a root the
    // module can write, there or not yet (one not there can be made) -- and
    // while its walk can't be finished or doesn't end at its real path. It
    // is never dropped, which would leave its path to the writable root
    // around it: it stays a read-only root. Each name on its way inside such
    // a root, folder or link, as far as the walk got, is pinned by its
    // identity (the broker's isPinned): moved, removed or replaced, it is
    // busy, as a root is. A writable declared folder that is there has the
    // names on its way inside a writable root pinned too -- the link it was
    // declared by included, and any name the way passes through inside its
    // real folder; not that folder itself, busy as a root. Were one of them
    // moved, the way would lead where its text then says, through a link
    // with a ".." the module put there. One not there isn't: it is placed as the
    // close above says, and a root out of place is answered by its own
    // way's text (the broker's rootWayDotDot); one kept as written by the
    // close above holds nothing (r.closed). As far as the walk got (a
    // read-only folder whose walk fails refuses the start instead). Every
    // broker in the process counts every live one's held names
    // (pin-registry.js); one that can't be looked at at start is taken as
    // not there (typeOf), and holds nothing.
    // Under off, which decides nothing, neither.
    const strictlyIn = (q, r) => insideHost(q, r) && !insideHost(r, q);
    const pinned = [];
    if (cfg.mode !== 'off') {
      const {identStat} = fsp;
      const writable = base.filter((r) => r.writable);
      const inWritable = (q) => writable.some((h) => insideHost(q, h.real) || insideHost(q, h.host));
      const walks = new Map();
      for (const r of base) {
        if (r.writable) continue;
        const w = await namesOf(r.host, self.hostPath, win32, inWritable);
        // (a name walked inside a writable root, the real path or the name
        // as written; or the place not there yet, which may be the writable
        // root itself, missing too: reached through an operator's link)
        const names = [r.host].concat(places(r), w.names.map((n) => n.place));
        const holder = writable.find((h) => h !== r && (names.some((q) => strictlyIn(q, h.real) || strictlyIn(q, h.host)) ||
          (w.missing != null && (insideHost(w.missing, h.real) || insideHost(w.missing, h.host)))));
        if (holder == null) {
          // (a walk that couldn't be finished, whose rest could lead
          // anywhere: into a folder the module can write too, as /data and
          // /tmp always are)
          if (r.name === 'declared' && w.failed != null && w.blind) {
            self.refusedAtStart.push({path: r.vroot, reason: `can't be checked${w.failed === '' ? '' : ` (${w.failed})`}, and its path may pass through a folder the module can write`});
          }
          continue;
        }
        let failed = w.failed;
        // (a walk that ends elsewhere than realpath said: changed meanwhile,
        // or a name walked otherwise than the kernel does)
        if (failed == null && w.missing == null && r.type !== 'missing') {
          const [a, b] = await Promise.all([identStat(w.real).catch(() => null), identStat(r.real).catch(() => null)]);
          const same = endsAlike(a, b, a != null && b != null && w.real === r.real);
          if (!same) failed = '';
        }
        // (not there: the walk says so -- any other stat failure is a path
        // that can't be checked. /app, read-only, inside a root the module
        // can write is the module's own code under a writable declaration:
        // refused under enforce and said under audit already, as
        // ownCodeWritable; only pinned here)
        if (r.type === 'missing' && w.missing == null && failed == null) failed = '';
        // (the writable root itself taken as missing: only not there is;
        // any other failure to look at it is a path that can't be checked)
        if (failed == null && holder.type === 'missing') {
          const c = await fsp.stat(holder.host).then(() => null, (e) => ((typeof(e.code) === 'string' && /^[A-Z0-9_]+$/.test(e.code)) ? e.code : 'an error'));
          if (c != null && c !== 'ENOENT' && c !== 'ENOTDIR') failed = `${shown(holder)} can't be checked (${c})`;
        }
        if (r.name === 'declared' && w.missing != null && failed == null) {
          self.refusedAtStart.push({path: r.vroot, reason: `is inside ${shown(holder)}, which the module can write, and isn't there yet: create it before starting`});
        } else if (r.name === 'declared' && failed != null) {
          self.refusedAtStart.push({path: r.vroot, reason: `is inside ${shown(holder)}, which the module can write, and its path can't be checked${failed === '' ? '' : `: ${failed}`}`});
        }
        walks.set(r, w);
      }
      for (const r of base) {
        if (!r.writable || r.name !== 'declared' || r.type === 'missing' || r.closed === true) continue;
        const w = await namesOf(r.host, self.hostPath, win32, inWritable);
        // (only the folder itself is left out -- a root already, busy as
        // one; a name the way passes through inside it, before a ".." or a
        // link brings it back, is on its way like any other)
        const own = (q) => insideHost(q, r.real) && insideHost(r.real, q);
        walks.set(r, {names: w.names.filter((n) => !own(n.place))});
      }
      const keep = base.filter((r) => r.writable && r.type === 'dir');
      const seen = new Set();
      for (const [, w] of walks) {
        for (const {place, st} of w.names) {
          if (!keep.some((h) => strictlyIn(place, h.real))) continue;
          const k = `${place}\0${st.dev}:${st.ino}`;
          if (seen.has(k)) continue;
          seen.add(k);
          pinned.push({place, dev: st.dev, ino: st.ino, link: st.isSymbolicLink(), dir: st.isDirectory()});
        }
      }
      // (a declared root's held names, read-only or writable, the way it was
      // found by at start, each with its link text: the broker looks at them
      // at each call into the root (heldWayMoved), so a way moved while it
      // holds it, by what no pin here holds -- another runtime process --
      // answers as outside)
      for (const [r, w] of walks) {
        r.held = w.names.filter((n) => keep.some((h) => strictlyIn(n.place, h.real)))
          .map((n) => ({place: n.place, dev: n.st.dev, ino: n.st.ino, link: n.st.isSymbolicLink(), dir: n.st.isDirectory(), target: n.target}));
      }
      // (a declared root's place, where its declared way led at start and
      // the folder holding it there -- or, for one not there yet, the
      // nearest folder on that way that is: the broker compares it at each
      // call into the root (rootIdMoved), so a way that now leads elsewhere
      // answers as outside, whatever lies on it)
      // (a root the --hardened record placed keeps none: the record and
      // Node's own grants decide where it is)
      for (const r of base) if (r.name === 'declared' && r.closed !== true && knownReal(r.host) == null) r.placeId = await placeIdOf(r.host, self.hostPath);
    }
    self.pinned = pinned;
    self.roots = base;
    byVroot = base.slice().sort((a, b) => b.vroot.length - a.vroot.length);
    byReal = base.slice().sort((a, b) => b.real.length - a.real.length);
    byHost = base.slice().sort((a, b) => b.host.length - a.host.length);
    self.prepared = true;
  };

  self.resolve = function(p, cwd) {
    if (!self.prepared) throw new Error('namespace used before prepare()');
    const s = pathString(p);
    // (a path past 32,767 UTF-16 units or a name past 255: no place, its text
    // the answer's path)
    if (tooLong(s)) return {kind: 'too-long', virtual: s};
    if (win32 && DRIVE.test(s)) return {kind: 'outside', virtual: s, host: s};
    const v = path.resolve(cwd || '/', s);
    const root = byVroot.find((r) => inside(v, r.vroot));
    // Windows: a namespace path holding a "\" is refused (the broker's place).
    if (win32 && v.includes('\\') && (root != null || byVroot.some((r) => inside(r.vroot, v)))) return {kind: 'refused', virtual: v};
    // the host path in the host's separators (on Windows a mixed C:\d/x
    // failed the "root\" prefix checks of anything that did not realpath it)
    if (root != null) return {kind: 'root', virtual: v, host: root.host + (win32 ? v.slice(root.vroot.length).replace(/\//g, '\\') : v.slice(root.vroot.length)), root: root};
    const below = byVroot.filter((r) => inside(r.vroot, v) && r.vroot !== v);
    if (below.length > 0) {
      const seen = new Map();
      below.forEach((r) => {
        const rest = r.vroot.slice(v === '/' ? 1 : v.length + 1).split('/');
        const name = rest[0];
        const type = (rest.length === 1 && r.type === 'file') ? 'file' : 'dir';
        if (!seen.has(name) || type === 'dir') seen.set(name, type);
      });
      const children = Array.from(seen.keys()).sort().map((name) => ({name: name, type: seen.get(name)}));
      return {kind: 'ancestor', virtual: v, children: children};
    }
    return {kind: 'outside', virtual: v, host: v};
  };

  self.rootForReal = function(realPath) {
    return byReal.find((r) => insideHost(realPath, r.real)) || null;
  };
  // (two host paths the same one, as rootForReal compares them: on Windows
  // the drive letter's case aside)
  self.sameReal = win32 ? (a, b) => drive(a) === drive(b) : (a, b) => a === b;

  self.toVirtual = function(given) {
    // Windows hands some results back in the long-path form, \\?\D:\...
    // (a recursive mkdir's first directory): the same path.
    const hostPath = (win32 && typeof(given) === 'string' && given.startsWith('\\\\?\\') && DRIVE.test(given.slice(4))) ? given.slice(4) : given;
    const viaReal = byReal.find((r) => insideHost(hostPath, r.real));
    if (viaReal != null) return viaReal.vroot + rest(hostPath.slice(viaReal.real.length));
    const viaHost = byHost.find((r) => insideHost(hostPath, r.host));
    return viaHost == null ? null : viaHost.vroot + rest(hostPath.slice(viaHost.host.length));
  };

  return self;
}

module.exports = {createNamespace, toVirtualPath, inside, pathString, tooLong, fileAnchor, folderPlace, statOf, declaredHost};
