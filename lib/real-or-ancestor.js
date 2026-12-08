'use strict';
// A path that may not be there: its nearest folder that is there, by its
// real path, and the rest of the path as given. Anything but "not there"
// (ENOENT, ENOTDIR) is thrown, as the real path that can't be read. Names
// are taken off one by one as spelled, never resolved by name first, so a
// ".." after a link is the kernel's. A link to nothing on the way, or a ".."
// past a name that isn't there, can't be told where it will lead: the walk
// throws there too (fail closed). So does a name that can't be examined
// (its lstat failing other than "not there"), which can't be told a link
// or not: its error is thrown with `examined` naming it. It takes at most
// one step a name.
//
// The stepping rules are here once; the callers bring the file system: a
// sync one (realOrAncestorSync: lib/hardened-launch.js, before the server
// starts) and an async one (realOrAncestor: the file broker's outside
// paths, lib/fs-broker/denied.js). pathMod is the host's path rules
// (path.win32 on Windows, which takes a ".." by name itself).

const MISSING = ['ENOENT', 'ENOTDIR'];
const missing = (e) => e != null && MISSING.indexOf(e.code) >= 0;

// an lstat on the way failed with x: "not there" is no link; anything else
// is thrown, naming the path examined
function unexamined(w, x) {
  if (missing(x)) return false;
  if (x != null && typeof(x) === 'object') x.examined = w.pathMod.resolve(w.cur);
  throw x;
}

// (POSIX: p absolute)
function begin(p, pathMod) {
  const win = pathMod.sep === '\\';
  return {pathMod: pathMod, win: win, names: win ? null : p.split('/'), cur: win ? pathMod.resolve(p) : p, rest: []};
}

// the answer, once the walk's current folder resolved to real
function land(w, real) {
  return w.pathMod.join(real, ...w.rest.slice().reverse());
}

// The current path failed with e (link: it is a link itself): one name up,
// or e thrown.
function up(w, e, link) {
  if (!missing(e) || link) throw e;
  let last;
  if (w.win) {
    const above = w.pathMod.dirname(w.cur);
    if (above === w.cur) throw e;
    last = w.pathMod.basename(w.cur);
    w.cur = above;
  } else {
    if (w.names.length <= 1) throw e;
    last = w.names.pop();
    w.cur = w.names.join('/') || '/';
  }
  if (last === '..') throw e;
  if (last !== '' && last !== '.') w.rest.push(last);
}

// fsOps: {realpath, lstat}, each sync
function realOrAncestorSync(p, pathMod, fsOps) {
  const w = begin(p, pathMod);
  for (;;) {
    try { return land(w, fsOps.realpath(w.cur)); } catch (e) {
      let link = false;
      if (missing(e)) { try { link = fsOps.lstat(w.cur).isSymbolicLink(); } catch (x) { link = unexamined(w, x); } }
      up(w, e, link);
    }
  }
}

// fsOps: {realpath, lstat}, each returning a promise
async function realOrAncestor(p, pathMod, fsOps) {
  const w = begin(p, pathMod);
  for (;;) {
    let real = null;
    let failed = null;
    try { real = await fsOps.realpath(w.cur); } catch (e) { failed = e == null ? new Error('realpath failed') : e; }
    if (failed == null) return land(w, real);
    let link = false;
    if (missing(failed)) { try { link = (await fsOps.lstat(w.cur)).isSymbolicLink(); } catch (x) { link = unexamined(w, x); } }
    up(w, failed, link);
  }
}

module.exports = {realOrAncestor, realOrAncestorSync};
