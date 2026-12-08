'use strict';
// The two config files the server reads by the path the operator gives,
// --remoteCredentials and --modulePolicy. A spelling place() places is
// placed once, at start, by its folder's real path and its own name
// (framework.js), and read there from then on: what the server reads and
// what the file broker protects (lib/fs-broker/index.js protectedPaths) is
// one file, and a link on the way to its folder changed after the start
// leads neither anywhere else. Its own name is read through each time, as
// any spelling's is: a file that is itself a link, repointed, is read and
// protected at its new target. Every other spelling is read as given, each
// time: a file swapped in place through a link (a mounted config map's
// update) is read anew.
const fs = require('fs');
const path = require('path');

const FILES = [['--remoteCredentials', 'remoteCredentials'], ['--modulePolicy', 'modulePolicy']];

// The path as given: a relative one from cwd; on Windows, resolved.
function asGiven(p, cwd) {
  const s = String(p);
  if (process.platform === 'win32') return path.resolve(cwd, s);
  return path.isAbsolute(s) ? s : `${cwd}/${s}`;
}

// A file that can't be placed stops the start, said as its reader says it
// can't read it (lib/remote/credentials.js loadFile, lib/module-policy.js
// load).
function refusal(flag, given, e, cwd) {
  // (the reader itself, on the path as given, when it can't read it either)
  const at = cwd === process.cwd() ? String(given) : asGiven(given, cwd);
  try {
    if (flag === '--remoteCredentials') require('./remote/credentials').loadFile(at);
    else require('./module-policy').load(at);
  } catch (r) {
    if (r != null && typeof(r.message) === 'string') return new Error(r.message);
  }
  const code = (e != null && typeof(e.code) === 'string') ? e.code : 'no code';
  return new Error(flag === '--remoteCredentials'
    ? `--remoteCredentials ${given}: not a readable JSON file (${code})`
    : `--modulePolicy: cannot read ${given}: ${(e != null && typeof(e.message) === 'string') ? e.message : code}`);
}

// Whether a spelling holds a ".." (POSIX)
function hasDotDot(p) {
  return process.platform !== 'win32' && String(p).split('/').includes('..');
}

// A path by its folder's real path and its own last name, read through it
// each time (a link there is followed when the file is read); one whose last
// name is itself a ".." or ".", or that ends in a separator, by its real path.
function inRealFolder(p, realpath) {
  if (!keepsName(p)) return realpath(p);
  return path.join(realpath(path.dirname(p)), path.basename(p));
}
// Whether inRealFolder keeps a path's own last name
function keepsName(p) {
  const last = path.basename(p);
  return !(last === '..' || last === '.' || last === '' || /[\\/]$/.test(p));
}

// A message that names a placed file, naming it by the spelling given
// (options.configFilesGiven, framework.js)
function asSpelled(message, options) {
  let out = String(message);
  const given = options != null ? options.configFilesGiven : null;
  if (given == null || typeof(given) !== 'object') return out;
  for (const [, key] of FILES) {
    if (typeof(given[key]) === 'string' && typeof(options[key]) === 'string' && options[key] !== '') out = wholePaths(out, options[key], given[key]);
  }
  return out;
}
// (a whole path only: one that a longer path holds, or that another name
// goes on from, is left as it is)
const PATH_EDGE = /[\s'"`()[\],;:=]/;
function wholePaths(text, from, to) {
  let out = '';
  let i = 0;
  for (let at = text.indexOf(from); at !== -1; at = text.indexOf(from, i)) {
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(at + from.length);
    const whole = (before === '' || PATH_EDGE.test(before)) && (after === '' || PATH_EDGE.test(after));
    out += text.slice(i, at) + (whole ? to : from);
    i = at + from.length;
  }
  return out + text.slice(i);
}

// Each of the two options whose spelling holds a ".." (POSIX), by its
// folder's real path: {key: path}; every other is left as given (not in the
// answer). handed: a relaunched server's places from its parent ({key:
// path}), and nothing else placed (it may not look above its grants). The
// start is then refused for either option given without --hardened, for a
// place handed for an option not given or for a spelling with no "..", for a
// spelling with a ".." and no place handed, and for a place whose last name
// isn't the spelling's where its place keeps it; every other place handed is
// taken as it is. realpath: the native one.
function place(options, cwd, {handed = null, realpath = fs.realpathSync.native} = {}) {
  const out = {};
  for (const [flag, key] of FILES) {
    const given = options[key];
    if (handed != null) {
      const at = handed[key];
      const placed = typeof(at) === 'string';
      if (given == null ? placed : (options.hardened !== true || hasDotDot(given) !== placed || (placed && keepsName(String(given)) && path.basename(at) !== path.basename(String(given))))) {
        throw new Error(`--hardened: the hand-over from the relaunching process doesn't match ${flag}${given == null ? '' : ` ${given}`}; the server does not start`);
      }
      if (placed) out[key] = at;
      continue;
    }
    if (given == null || !hasDotDot(given)) continue;
    try {
      out[key] = inRealFolder(asGiven(given, cwd), realpath);
    } catch (e) {
      throw refusal(flag, given, e, cwd);
    }
  }
  return out;
}

module.exports = {FILES, asGiven, hasDotDot, place, asSpelled};
