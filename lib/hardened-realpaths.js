'use strict';
// --hardened: real paths resolved by the unrestricted parent before it
// relaunches the server under Node's permission model, handed to the child on
// fd 3. Node 24.22 and later refuse a sync realpath of a granted directory
// when another grant extends its name (nodejs/node#66812), and the server
// realpaths its own grant roots at startup: the install directory, the module
// roots, the protected paths, and each dependency in the code-root walk
// (redis beside redis-commands). With these, the child never makes that call;
// the grants themselves are unchanged (user decision, 2026-11-04). The answers
// hold for the process's lifetime: a grant root repointed on the host while the
// server runs (an install-directory symlink, say) is seen at the next start,
// which is fine for what is startup configuration. Paths are keyed as
// path.resolve gives them, so a trailing slash or a relative spelling of the
// same path is answered too.
const fs = require('fs');
const path = require('path');

const FD = 3;
const ENV = 'COUNTINGHOUSE_HARDENED_REALPATHS';
const NOT_A_HANDOVER = '--hardened: the hand-over from the relaunching process is not one; the server does not start';
const LINKS = '\0linkPlaces';   // a path holds no NUL
const CEILING = '\0ceiling';
const SETTINGS_FILE = '\0settingsFile';
let known = null;   // spelling -> real path, in the child only
let links = null;   // path -> its links' places, in the child only
let handedCeiling;   // the parent's read of the operator's ceiling, in the child only
let handedSettingsFile;   // the settings file as the parent granted its folder, in the child only

// Wraps a realpath function so every path it resolved can be sent on.
function recorder(realpath) {
  const seen = {};
  return {
    realpath: (p) => { const r = realpath(p); seen[path.resolve(p)] = r; return r; },
    known: () => Object.assign({}, seen)
  };
}

// The relaunch: the marker telling the child to read fd 3, and the write.
function childEnv() {
  return {[ENV]: String(FD)};
}

// linkPlaces: {path: [places]}, the links each path countinghouse runs
// through or is configured with is reached by (lib/fs-broker/index.js
// protectedLinks), found by lstat-ing every directory above it, which the
// child may not do; they travel under a key no path can be.
// ceiling: the parent's read of the operator's ceiling, as
// lib/settings-ceiling.js handOver gives it (the child can't look itself).
function send(child, paths, linkPlaces, ceiling, settingsFile) {
  const given = linkPlaces != null && typeof(linkPlaces) === 'object' && !Array.isArray(linkPlaces);
  // (a child that ended before reading -- a start refused early, a crash --
  // makes the write fail, EPIPE or ECONNRESET: that is its exit's to say,
  // which the parent passes on, and no uncaught exception whose stack this
  // process prints. Any other failure is said in one line, by its code: the
  // child, short of a whole hand-over, refuses to serve, and only this
  // process knows why)
  child.stdio[FD].on('error', (e) => {
    const code = e != null && typeof(e.code) === 'string' ? e.code : 'no code';
    if (code !== 'EPIPE' && code !== 'ECONNRESET') console.error(`--hardened: the hand-over to the relaunched server could not be written (${code})`);
  });
  // (the links always, an empty map when none: receive takes nothing else)
  const handed = Object.assign({}, paths, {[LINKS]: given ? linkPlaces : {}});
  if (ceiling !== undefined) handed[CEILING] = ceiling;
  if (typeof(settingsFile) === 'string') handed[SETTINGS_FILE] = settingsFile;
  child.stdio[FD].end(JSON.stringify(handed));
}

const plainObject = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);

// In the child, once, before anything realpaths: read and close fd 3, and
// drop the marker so the server's own child processes (the authoring tools)
// never try to read a descriptor they were not given.
function receive() {
  if (process.env[ENV] !== String(FD)) return;
  delete process.env[ENV];
  // (a descriptor that can't be read says its error's code, and is left
  // open: it is not the hand-over, and may be one of Node's own; text that
  // is not JSON is no hand-over, below)
  let text;
  try {
    text = fs.readFileSync(FD, 'utf8');
  } catch (e) {
    throw new Error(`--hardened: the hand-over from the relaunching process could not be read (${String((e && e.code) || 'no code')}); the server does not start`);
  }
  try { fs.closeSync(FD); } catch (e) { /* already closed by the read */ }
  let sent = null;
  try { sent = JSON.parse(text); } catch (e) { sent = null; }
  // what send writes, or no hand-over: the start stops, never taking it for
  // an empty one (the focused review of #681's fold, N4); the one line
  // names the hand-over, never what it held
  if (!plainObject(sent) || !plainObject(sent[LINKS])) throw new Error(NOT_A_HANDOVER);
  // a relaunched server always has a map, empty when it was handed none:
  // it may not look for itself, and a path that is not in the map is then
  // said as unchecked (lib/fs-broker/index.js protectedLinks), never taken
  // for one with no links. No prototype: a key is only ever a path.
  links = Object.create(null);
  const given = sent[LINKS];
  // a path and a place are absolute, or they are not one (the review of #282, M2)
  for (const p of Object.keys(given)) {
    if (path.isAbsolute(p) && Array.isArray(given[p])) links[p] = given[p].filter((place) => typeof(place) === 'string' && path.isAbsolute(place));
  }
  delete sent[LINKS];
  // the ceiling as handed: lib/settings-ceiling.js fromHandOver judges it
  // (none handed is a ceiling the server can't read)
  handedCeiling = Object.hasOwn(sent, CEILING) ? sent[CEILING] : undefined;
  delete sent[CEILING];
  // the settings file's spelling: an absolute path, or none
  handedSettingsFile = (typeof(sent[SETTINGS_FILE]) === 'string' && path.isAbsolute(sent[SETTINGS_FILE])) ? sent[SETTINGS_FILE] : undefined;
  delete sent[SETTINGS_FILE];
  known = new Map(Object.entries(sent));
}

// Whether this process took a relaunching parent's hand-over (receive read
// and parsed it): the relaunched --hardened server, not a start under
// --permission by hand.
function received() {
  return known != null;
}

// The parent's read of the operator's ceiling as handed over (undefined: none
// handed, or a process that was not relaunched)
function ceiling() {
  return handedCeiling;
}

// The settings file as the parent granted its folder, by its real path
// (lib/hardened-launch.js permissionFlags; undefined: no folder granted, or a
// process that was not relaunched)
function settingsFile() {
  return handedSettingsFile;
}

// Each path's links as the parent found them ({path: [places]}); null in a
// process that was not relaunched (an ordinary start, which looks for
// itself). A path the parent did not walk is not in it.
function linkPlaces() {
  return links;
}

// The native fs.realpathSync (what the kernel opens: Node's JS form resolves
// x -> "." / y -> "x/.." to x's directory, the kernel to its parent; FB3),
// answered from the parent's results where it has them.
function realpathSync(p) {
  if (has(p)) return known.get(path.resolve(String(p)));
  return fs.realpathSync.native(p);
}

function has(p) {
  return known != null && typeof(p) === 'string' && known.has(path.resolve(p));
}

module.exports = {ENV, FD, recorder, childEnv, send, receive, received, ceiling, settingsFile, realpathSync, has, linkPlaces};
