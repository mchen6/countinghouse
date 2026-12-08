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
// (how long the read of fd 3 waits for the hand-over's end: the parent
// writes it whole as soon as the child is spawned)
const HANDOVER_WAIT_MS = 15000;
// (the most the hand-over may hold: a real one is each grant root's real
// path and links, some 50 KB measured -- about 300 dependency roots, 96% of
// it, each by its path, so its length is the installation's, not the
// operator's to shorten; past it the parent refuses to start the
// child, and the child refuses anything larger, reading no more of it)
const HANDOVER_MAX_BYTES = 4 * 1024 * 1024;
const LINKS = '\0linkPlaces';   // a path holds no NUL
const CEILING = '\0ceiling';
const SETTINGS_FILE = '\0settingsFile';
const SQLITE_STORE = '\0sqliteStore';
const CONFIG_FILES = '\0configFiles';
let known = null;   // spelling -> real path, in the child only
let links = null;   // path -> its links' places, in the child only
let handedCeiling;   // the parent's read of the operator's ceiling, in the child only
let handedSettingsFile;   // the settings file as the parent granted its folder, in the child only
let handedSqliteStore;   // the sqlite auth database as the parent checked it, in the child only
let handedConfigFiles;   // the config files as the parent placed them, in the child only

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
// sqliteStore: the sqlite auth database as the parent checked it
// (lib/auth/private-store.js parentChecked; the child can't walk its folders).
// configFiles: --remoteCredentials and --modulePolicy as the parent placed
// them, {key: path} (lib/config-files.js; the child reads those).
// The hand-over as it is written; one past HANDOVER_MAX_BYTES throws, said
// as this process's own (the relaunch asks before it spawns the child, so
// the child never refuses what this process could have named).
function handOverText(paths, linkPlaces, ceiling, settingsFile, sqliteStore, configFiles) {
  const given = linkPlaces != null && typeof(linkPlaces) === 'object' && !Array.isArray(linkPlaces);
  // (the links always, an empty map when none: receive takes nothing else)
  const handed = Object.assign({}, paths, {[LINKS]: given ? linkPlaces : {}});
  if (ceiling !== undefined) handed[CEILING] = ceiling;
  if (typeof(settingsFile) === 'string') handed[SETTINGS_FILE] = settingsFile;
  if (sqliteStore !== undefined && sqliteStore !== null) handed[SQLITE_STORE] = sqliteStore;
  if (plainObject(configFiles)) handed[CONFIG_FILES] = configFiles;
  const text = JSON.stringify(handed);
  const size = Buffer.byteLength(text, 'utf8');
  if (size > HANDOVER_MAX_BYTES) {
    throw new Error(`--hardened: the server's grants (their real paths and links) come to ${size} bytes, more than the ${HANDOVER_MAX_BYTES.toLocaleString('en-US')} the relaunched server reads, so the start is refused. Run without --hardened, and tell us at https://github.com/mchen6/countinghouse/issues.`);
  }
  return text;
}

function send(child, paths, linkPlaces, ceiling, settingsFile, sqliteStore, configFiles) {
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
  child.stdio[FD].end(handOverText(paths, linkPlaces, ceiling, settingsFile, sqliteStore, configFiles));
}

const plainObject = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);

// Reads a pipe or socket on fd 3 to its end, waiting at most waitMs and
// reading at most maxBytes: a worker reads it through net.Socket, which
// never blocks a thread (a read that blocks would hold the process's exit
// too), and this thread waits for its word. -> {text} | {code} |
// {tooLarge: true} | {timedOut: true}; a worker that can't be made throws
// (no --allow-worker under --permission), its error marked reader. The
// socket owns the descriptor and closes it at the end; a descriptor that
// isn't a pipe or a socket (one of Node's own) is refused and left open.
// The worker never holds the process: unref'd, it ends with its answer, and
// is terminated when the wait runs out.
const READER = `'use strict';
const {workerData: d} = require('worker_threads');
let over = false;
const done = (m) => {
  if (over) return;
  over = true;
  d.port.postMessage(m);
  d.port.close();
  Atomics.store(d.flag, 0, 1);
  Atomics.notify(d.flag, 0);
  if (s != null) s.destroy();
};
const failed = (e) => done({code: String((e && e.code) || 'no code')});
process.on('uncaughtException', failed);
let s = null;
let made = null;
try { made = new (require('net').Socket)({fd: d.fd, readable: true, writable: false}); } catch (e) { failed(e); }
s = made;
if (s != null) {
  const parts = [];
  let size = 0;
  s.on('data', (b) => {
    size += b.length;
    if (size > d.maxBytes) { parts.length = 0; done({tooLarge: true}); return; }
    parts.push(b);
  });
  s.on('end', () => done({text: Buffer.concat(parts).toString('utf8')}));
  s.on('error', failed);
}`;
function readStream(fd, waitMs, maxBytes) {
  const {Worker, MessageChannel, receiveMessageOnPort} = require('worker_threads');
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const {port1, port2} = new MessageChannel();
  let worker;
  try {
    worker = new Worker(READER, {eval: true, workerData: {fd, flag, port: port2, maxBytes}, transferList: [port2]});
  } catch (e) {
    port1.close();
    throw Object.assign(e != null && typeof(e) === 'object' ? e : new Error(String(e)), {reader: true});
  }
  worker.unref();
  const waited = Atomics.wait(flag, 0, 0, waitMs);
  const got = waited === 'timed-out' ? null : receiveMessageOnPort(port1);
  port1.close();
  worker.terminate().catch(() => {});
  if (waited === 'timed-out') return {timedOut: true};
  return got != null ? got.message : {code: 'no answer'};
}

// In the child, once, before anything realpaths: read and close fd 3, and
// drop the marker so the server's own child processes (the authoring tools)
// never try to read a descriptor they were not given. Only the value 3 is a
// marker. waitMs, maxBytes: the tests' (HANDOVER_WAIT_MS, HANDOVER_MAX_BYTES).
function receive({waitMs = HANDOVER_WAIT_MS, maxBytes = HANDOVER_MAX_BYTES} = {}) {
  if (process.env[ENV] !== String(FD)) return;
  delete process.env[ENV];
  // (a descriptor that can't be read says its error's code, and is left
  // open: it is not the hand-over, and may be one of Node's own; text that
  // is not JSON is no hand-over, below. A file is read as it is, up to
  // maxBytes; a pipe or a socket -- the relaunch's -- to its end, within
  // waitMs and maxBytes. Whatever else is on fd 3 is read the same way: a
  // pipe or socket an MCP client leaked to a start under --permission with
  // the marker is consumed and its descriptor closed, and the start is
  // refused -- it is not JSON, it is too large, or it doesn't end within
  // waitMs -- never held)
  const refuse = (why) => new Error(`--hardened: the hand-over from the relaunching process ${why}; the server does not start`);
  const codeOf = (code) => String(code || 'no code');
  const tooLarge = () => refuse(`is larger than ${maxBytes} bytes, more than any hand-over holds`);
  let text;
  try {
    if (fs.fstatSync(FD).isFile()) {
      // (read into a buffer one byte past the bound, so a file that grows
      // after its fstat is never read whole; closed on every path once read)
      try {
        if (fs.fstatSync(FD).size > maxBytes) throw tooLarge();
        const buf = Buffer.alloc(maxBytes + 1);
        let got = 0;
        for (;;) {
          const n = fs.readSync(FD, buf, got, buf.length - got, null);
          if (n === 0) break;
          got += n;
          if (got > maxBytes) throw tooLarge();
        }
        text = buf.toString('utf8', 0, got);
      } finally {
        try { fs.closeSync(FD); } catch (e) { /* already closed */ }
      }
    } else {
      const got = readStream(FD, waitMs, maxBytes);
      if (got.timedOut === true) throw refuse(`did not come within ${Math.ceil(waitMs / 1000)} s`);
      if (got.tooLarge === true) throw tooLarge();
      if (typeof(got.text) !== 'string') throw refuse(`could not be read (${codeOf(got.code)})`);
      text = got.text;
    }
  } catch (e) {
    if (e instanceof Error && typeof(e.message) === 'string' && e.message.startsWith('--hardened: ')) throw e;
    if (e != null && e.reader === true) throw refuse(`could not be read: its reader, a worker thread, could not start (${codeOf(e.code)})`);
    throw refuse(`could not be read (${codeOf(e && e.code)})`);
  }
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
  // the sqlite store's word, an object (childChecked judges its fields), or none
  handedSqliteStore = plainObject(sent[SQLITE_STORE]) ? sent[SQLITE_STORE] : undefined;
  delete sent[SQLITE_STORE];
  // the config files' places: each an absolute path, or not one handed
  handedConfigFiles = Object.create(null);
  if (plainObject(sent[CONFIG_FILES])) {
    for (const [, key] of require('./config-files').FILES) {
      const p = sent[CONFIG_FILES][key];
      if (typeof(p) === 'string' && path.isAbsolute(p)) handedConfigFiles[key] = p;
    }
  }
  delete sent[CONFIG_FILES];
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

// The sqlite auth database as the parent checked it ({path, dev, ino}, as
// handed; undefined: none handed, or a process that was not relaunched)
function sqliteStore() {
  return handedSqliteStore;
}

// --remoteCredentials and --modulePolicy as the parent placed them ({key:
// path}, a key not handed absent); undefined in a process that was not
// relaunched
function configFiles() {
  return handedConfigFiles;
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

module.exports = {handOverText, ENV, FD, recorder, childEnv, send, receive, received, ceiling, settingsFile, sqliteStore, configFiles, realpathSync, has, linkPlaces};
