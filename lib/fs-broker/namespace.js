'use strict';
// A module's file namespace (docs/superpowers/specs/2026-10-17-module-
// sandbox-fs-broker-design.md, section 1): /app, /data, /tmp and declared
// paths, the synthesised directories above them, and everything else
// ("outside"). prepare() resolves every root and protected path once, at
// spawn; resolve() is then pure path arithmetic, and the broker does the
// per-request host checks against the prepared real paths.
const fsp = require('fs/promises');
const path = require('path').posix;
const url = require('url');

function inside(p, root) {
  return p === root || p.startsWith(root === '/' ? '/' : `${root}/`);
}

// A path argument as a string: a Buffer decoded, a file URL made a path.
function pathString(p) {
  let s = p;
  if (Buffer.isBuffer(s)) s = s.toString('utf8');
  else if (s instanceof URL) s = url.fileURLToPath(s);
  else if (typeof(s) === 'string' && s.startsWith('file:')) s = url.fileURLToPath(s);
  if (typeof(s) !== 'string') throw new TypeError('path must be a string, Buffer or file URL');
  if (s.includes('\0')) throw Object.assign(new TypeError('path must not contain null bytes'), {code: 'ERR_INVALID_ARG_VALUE'});
  return s;
}

function toVirtualPath(p, cwd) {
  return path.resolve(cwd || '/', pathString(p));
}

const DRIVE = /^[a-zA-Z]:/;

// Under --hardened a protected path's real path comes from the parent: Node
// refuses to resolve a granted directory whose name another grant extends
// (lib/hardened-realpaths.js). Otherwise a refused or missing path is taken
// as written.
async function realOf(p) {
  const known = require('../hardened-realpaths');
  if (known.has(p)) return known.realpathSync(p);
  try { return await fsp.realpath(p); } catch (e) { return p; }
}

// Every name the kernel meets resolving the path p, in order, as realpath
// walks it: each by its place (the real path of the folder holding it, and
// its name; a folder by its real path, so in the case and long form the
// volume keeps, as a root's real path is) and its own status (lstat,
// identity exact), a link followed to where it leads, a ".." taken from the
// real folder reached. {names, real,
// missing, failed}: real is where the walk ends; missing is the place of
// the first name that isn't there, the rest not walked; failed says why the
// walk couldn't be finished, naming a path only while no link has been
// followed (then a name on the path as given): past one, a name can be one
// a module made, so none is said ('': the refusal ends at "checked"), and
// a link's target never is. A name that can't be looked at is taken where
// the --hardened record or realpath puts it, else as written (realOf), only
// outside every folder the module can write (inWritable): it is no name the
// module can change. Inside one, it fails the walk; so do a link that can't
// be read, more than 40 links, and on Windows a link target in any form but
// a relative one, one from a drive's root or the link's ("C:\x", "\x"), or
// "\\?\" before a drive letter: a UNC share, a volume's own name (a mount
// point), a device path (each from two separators), an NT-namespace one
// ("\??\"), a drive-relative "C:x".
async function namesOf(p, hp, win32, inWritable) {
  const known = require('../hardened-realpaths');
  const {identStat} = require('../file-identity');
  const split = (s) => s.split(win32 ? /[\\/]/ : '/').filter((n) => n !== '');
  const full = hp.resolve(p);
  let cur = hp.parse(full).root;
  const rest = split(full.slice(cur.length));
  const names = [];
  const fail = (failed) => ({names, real: null, missing: null, failed});
  const code = (e) => ((e != null && typeof(e.code) === 'string' && /^[A-Z0-9_]+$/.test(e.code)) ? e.code : 'an error');
  let hops = 0;
  let past = false;
  while (rest.length > 0) {
    const n = rest.shift();
    if (n === '.') continue;
    if (n === '..') { cur = hp.dirname(cur); continue; }
    const at = hp.join(cur, n);
    let st;
    try { st = await identStat(at); } catch (e) {
      if (e.code === 'ENOENT') return {names, real: null, missing: at, failed: null};
      // (a file on the way: nothing can be made there)
      if (e.code === 'ENOTDIR' || inWritable(at)) return fail(past ? '' : `${at} can't be checked (${code(e)})`);
      cur = known.has(at) ? known.realpathSync(at) : await fsp.realpath(at).catch(() => at);
      // (a name resolved elsewhere: what follows may be past a link; and
      // one that lands inside a root the module can write, below it, skips
      // the names on its way there, which then go unpinned)
      if (cur !== at) {
        if (inWritable(cur, true)) return fail(past ? '' : `${at} can't be checked (${code(e)})`);
        past = true;
      }
      continue;
    }
    if (!st.isSymbolicLink()) {
      let err = null;
      cur = await fsp.realpath(at).catch((e) => { err = e; return null; });
      if (cur == null) return fail(past ? '' : `${at} can't be checked (${code(err)})`);
      names.push({place: cur, st});
      // (a file with names still to walk: nothing can be made below it)
      if (!st.isDirectory() && rest.length > 0) return fail(past ? '' : `${hp.join(at, rest[0])} can't be checked (ENOTDIR)`);
      continue;
    }
    names.push({place: at, st});
    const first = !past;
    past = true;
    if (++hops > 40) return fail('more than 40 links along the way');
    let target;
    try { target = await fsp.readlink(at); } catch (e) { return fail(first ? `the link ${at} can't be read (${code(e)})` : ''); }
    if (win32) {
      const long = /^\\\\\?\\[a-zA-Z]:\\/.test(target);
      if ((!long && /^[\\/](?:[\\/]|\?\?[\\/])/.test(target)) || (!long && DRIVE.test(target) && !hp.isAbsolute(target))) {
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
  return {names, real: cur, missing: null, failed: null};
}

async function typeOf(p) {
  try { return (await fsp.stat(p)).isDirectory() ? 'dir' : 'file'; } catch (e) { return 'missing'; }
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
  const drive = (p) => (/^[a-zA-Z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p);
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
    const protectedReal = [];
    for (const p of cfg.protectedPaths || []) protectedReal.push({text: p, real: await realOf(p)});
    const moduleRootReal = cfg.moduleRoot != null ? await realOf(cfg.moduleRoot) : null;
    self.ownCodeWritable = [];
    const kept = [];
    for (const d of cfg.declared || []) {
      const real = await realOf(d.path);
      const clash = protectedReal.find((p) => insideHost(p.text, d.path) || insideHost(d.path, p.text) ||
        insideHost(p.real, real) || insideHost(real, p.real));
      // cfg.protectedLinks: the links countinghouse is reached through, each
      // by its place, its name in its parent's real path (lib/fs-broker/
      // install-links.js; #280's follow-up). A writable root that holds one
      // -- the link's directory or one above it, as declared or by its real
      // path, so by any spelling -- could repoint it. The link is protected,
      // not what it leads to: a root inside its target is none of this
      // check's, and a read-only root repoints nothing.
      const held = (clash == null && d.access === 'rw') ? (cfg.protectedLinks || []).find((l) => insideHost(l, d.path) || insideHost(l, real)) : null;
      // (a writable path over the module's own code, either way round: its
      // /app stays read-only by every name, so what the load-time tree
      // check read is what runs; the _stat PR)
      const ownRoot = d.access === 'rw' && cfg.moduleRoot != null && moduleRootReal != null &&
        (insideHost(d.path, cfg.moduleRoot) || insideHost(cfg.moduleRoot, d.path) || insideHost(real, moduleRootReal) || insideHost(moduleRootReal, real));
      // (the more specific reason first: a protected path, ch-local's home
      // among them, or a link countinghouse runs through; then the module's
      // own code -- refused unless the mode is audit, where it is kept and
      // said, or off, which decides nothing: a caller that gives no mode
      // fails closed; the high reviews of #451 and #452, and #451's CI,
      // sandbox 58)
      if (clash != null) self.refused.push({path: d.path, reason: `overlaps countinghouse's ${clash.text}`});
      else if (held != null) self.refused.push({path: d.path, reason: `holds ${held}, on a path countinghouse runs through`});
      else if (ownRoot && cfg.mode !== 'audit' && cfg.mode !== 'off') self.refused.push({path: d.path, reason: 'overlaps the module\'s own code (/app), which is read-only'});
      else {
        if (ownRoot) self.ownCodeWritable.push(d.path);
        kept.push(d);
      }
    }
    const base = [
      {vroot: '/app', host: cfg.moduleRoot, access: 'r', writable: false, quota: false, name: 'app'},
      {vroot: '/data', host: cfg.dataDir, access: 'rw', writable: true, quota: true, name: 'data'},
      {vroot: '/tmp', host: cfg.tmpDir, access: 'rw', writable: true, quota: true, name: 'tmp'}
    ].concat(kept.map((d) => ({vroot: d.path, host: d.path, access: d.access, writable: d.access === 'rw', quota: false, name: 'declared'})));
    for (const r of base) {
      r.real = await realOf(r.host);
      r.type = await typeOf(r.host);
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
    // busy, as a root is. A writable root inside another gains nothing from
    // it. Under off, which decides nothing, neither.
    const strictlyIn = (q, r) => insideHost(q, r) && !insideHost(r, q);
    const pinned = [];
    if (cfg.mode !== 'off') {
      const {identStat} = require('../file-identity');
      const writable = base.filter((r) => r.writable);
      // (strict: below a writable root, not the root itself)
      const inWritable = (q, strict) => writable.some((h) => (strict ? [strictlyIn(q, h.real), strictlyIn(q, h.host)]
        : [insideHost(q, h.real), insideHost(q, h.host)]).some(Boolean));
      const walks = new Map();
      for (const r of base) {
        if (r.writable) continue;
        const w = await namesOf(r.host, self.hostPath, win32, inWritable);
        const places = w.names.map((n) => n.place).concat(w.missing != null ? [w.missing] : []);
        const holder = writable.find((h) => h !== r && [r.host, r.real].concat(places).some((q) => strictlyIn(q, h.real) || strictlyIn(q, h.host)));
        if (holder == null) continue;
        let failed = w.failed;
        // (a walk that ends elsewhere than realpath said: changed meanwhile,
        // or a name walked otherwise than the kernel does)
        if (failed == null && w.missing == null && r.type !== 'missing') {
          const [a, b] = await Promise.all([identStat(w.real).catch(() => null), identStat(r.real).catch(() => null)]);
          const ids = (x) => x != null && x.ino !== 0n;
          const same = (ids(a) && ids(b)) ? (a.dev === b.dev && a.ino === b.ino) : (a != null && b != null && w.real === r.real);
          if (!same) failed = '';
        }
        // (not there: the walk says so -- any other stat failure is a path
        // that can't be checked. /app, read-only, inside a root the module
        // can write is the module's own code under a writable declaration:
        // refused under enforce and said under audit already, as
        // ownCodeWritable; only pinned here)
        if (r.type === 'missing' && w.missing == null && failed == null) failed = '';
        if (r.name === 'declared' && w.missing != null && failed == null) {
          self.refusedAtStart.push({path: r.host, reason: `is inside ${holder.host}, which the module can write, and isn't there yet: create it before starting`});
        } else if (r.name === 'declared' && failed != null) {
          self.refusedAtStart.push({path: r.host, reason: `is inside ${holder.host}, which the module can write, and its path can't be checked${failed === '' ? '' : `: ${failed}`}`});
        }
        walks.set(r, w);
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

module.exports = {createNamespace, toVirtualPath, inside, pathString};
