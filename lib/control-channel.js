'use strict';
// The control channel (packs in place, part 2, plan Task A2; docs/superpowers/
// specs/2026-11-14-packs-in-place-and-settings-tool-design.md section 1):
// ch-local start speaks to the runtime it spawned over an IPC fd, never over
// stdin or stdout (the client's MCP channel). Only in the single-identity
// profile (--controlChannel ipc, checked in framework.js). Module code never
// reaches it: modules run in workers, which have no process.send, and the
// handlers live only in this closure on the main thread.
//
// Once it listens, the channel says so, unasked: {type: 'ready', codes,
// restoreReads} (no id), restoreReads the optional row keys this runtime
// reads in a restore (lib/session-transport/restore.js READS), codes the
// names of CONTROL_CODES, sorted: the codes THIS runtime
// answers with, from its own table at the moment it starts, which start reads
// to know its answers (never what is on disk, which an upgrade may change
// under a runtime still running). An older runtime sends no codes, or no
// ready at all, and start takes it as not known to speak them.
// start holds its requests until then (a request sent before the listener
// was lost, and held start's queue until its timeout: the review of
// ch-local's part 3 P5); an older runtime never says it, and start waits a
// while, then goes on.
// Requests: {id, type: 'load' | 'unload' | 'reload' | 'set' | 'reread', ...}, applied one
// at a time, in order. Replies: {id, ok: true, ...} or {id, ok: false, code,
// message}. The codes are internal to start and the runtime (CONTROL_*), never
// a client's.
// restore and drain: ch-local daemon's, for the shared runtime (C3): the
// session table handed to a new runtime before it listens, and the stop
// reread {what: 'module-settings'}: the module.* values of the settings file
// again (#413 section 7.3; lib/settings-reread.js)
const TYPES = ['load', 'unload', 'reload', 'set', 'notice', 'reread', 'restore', 'drain', 'idle-stop'];

// The channel's own codes, internal to start and the runtime and never a
// client's (lib/error-catalogue.js is the client's table, and holds none of
// them): what each means, and what start does about it. Every CONTROL_* code
// lib/ names is here (test/stdio/12).
const CONTROL_CODES = {
  CONTROL_UNKNOWN: {means: 'a request of a type the runtime does not serve (an older or newer ch-local)', fix: 'start takes it as not done; nothing changed'},
  CONTROL_NOT_READY: {means: 'a request of a type not served yet in this runtime', fix: 'start takes it as not done; a restart serves it'},
  // (ask: a result of the runtime's own ask of ch-local, never an answer to start: not in ready's codes)
  CONTROL_NO_ANSWER: {means: 'the runtime\'s ask of ch-local had no answer before its timeout (an older ch-local)', fix: 'the runtime\'s caller fails closed', ask: true},
  CONTROL_NONE: {means: 'there is no control channel in this runtime', fix: 'the runtime\'s caller fails closed', ask: true},
  CONTROL_NOT_KNOWN: {means: 'what a request did can\'t be vouched for: a module operation\'s answer, or a loaded-already refusal\'s modules, failed its own check', fix: 'start takes nothing as done and applies again'},
  CONTROL_FAILED: {means: 'the request was refused for a reason given in its message', fix: 'start says the reason; what a restart does with it, status shows'},
  CONTROL_LOADED_ALREADY: {means: 'a load of a name that is a loaded unit; the answer\'s modules are what the runtime holds of it ({name: the directory it runs from})', fix: 'start records it loaded where what is held is what it asked, else swaps it'},
  CONTROL_NOT_LOADED: {means: 'an unload of a name that is no loaded unit, or a reload naming one (refused at the first such name, nothing switched)', fix: 'start takes an unload of it as done; a reload is refused whole, and start loads what is not loaded'},
  CONTROL_OPERATION_UNDER_WAY: {means: 'another module operation is under way (they are serialised): a load, reload or unload refused, nothing changed', fix: 'start tries it again at its next apply; nothing of it was done'},
  CONTROL_KEPT_UNKNOWN: {means: 'a load or reload that would keep, or leave running, a module whose directory the runtime can\'t say now (it is between runs: nothing here records where it runs from), refused before anything loads or switches', fix: 'start takes it as a request that reached nothing, and tries it again shortly'},
  CONTROL_STILL_UNLOADING: {means: 'its closure holds a module still being unloaded, hidden until the runtime ends', fix: 'a restart loads it'},
  CONTROL_MODULE_UNCERTAIN: {means: 'a reload of a unit the runtime could not fully unload after it gave up on one of its modules', fix: 'only an unload is taken; a restart loads it again'},
  CONTROL_BUSY: {means: 'an idle stop asked while a session is held or a handshake is under way', fix: 'the daemon asks again later'},
  CONTROL_BAD_RESTORE: {means: 'a session table the runtime refused (its shape)', fix: 'the daemon starts with no table; the sessions reconnect'},
  CONTROL_RESTORE_DONE: {means: 'a restore after the table was restored, or once the runtime listens', fix: 'the daemon sends it once, first'},
  CONTROL_APPLIES_AT_START: {means: 'a live setting above what the runtime was started with', fix: 'it applies at the next start'},
  CONTROL_NOT_LIVE: {means: 'a setting this runtime does not change while it runs', fix: 'it applies at the next start'},
  CONTROL_UNKNOWN_SETTING: {means: 'a setting this runtime does not know', fix: 'start takes it as not applied'}
};

// The fields an answer may carry beside {id, ok, code, message}, by name and
// type, each from the runtime's own records on the main thread
// (lib/modules-in-place.js: its packs and the module map), never from a
// worker's answer. A refusal carries only its own code's, checked; any other
// field of the error is dropped, and one of its own that fails its check makes
// the answer CONTROL_NOT_KNOWN, saying so, so a missing field is never taken
// for one that wasn't given. A load's or a reload's `kept` (what a load found
// running and did not load, or a reload found running outside the units it
// names and did not switch: each {name, dir, heldBy}, dir the directory it
// runs from) is checked, and one that fails its check makes the answer
// CONTROL_NOT_KNOWN: ch-local never takes a load or reload it can't vouch for
// as done. (This is the parent's IPC
// with its runtime, not a cross-worker reply.)
const MAX_NAMES = 256;
// a directory main spawned a module from: an absolute path, bounded, with
// no control, line-separator, bidi or zero-width character (the characters
// bounded, not only the length)
const MAX_DIR = 4096;
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;
const isDir = (s) => typeof(s) === 'string' && s.length > 0 && s.length <= MAX_DIR && require('path').isAbsolute(s) && !HIDDEN.test(s);
// a name: a package name, the one rule (lib/remote/credentials.js isPackage:
// the shared wire vectors' moduleMessages.packagePattern, held equal in stdio 12)
const isName = (s) => typeof(s) === 'string' && s.length > 0 && require('./remote/credentials').isPackage(s);
// (the bound read at each check: the one modules-in-place refuses a closure past)
const maxNames = () => module.exports.MAX_NAMES;
// what a unit holds: {name: the directory it runs from}
const dirMap = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
  && Object.keys(v).length <= maxNames() && Object.entries(v).every(([n, dir]) => isName(n) && isDir(dir));
// a load's or a reload's kept: [{name, dir, heldBy}], heldBy a unit's name or null, and nothing else
const keptList = (v) => Array.isArray(v) && v.length <= maxNames() && v.every((k) => k != null && typeof(k) === 'object' && !Array.isArray(k)
  && Object.keys(k).sort().join(',') === 'dir,heldBy,name' && isName(k.name) && isDir(k.dir) && (k.heldBy === null || isName(k.heldBy)));
const REFUSAL_FIELDS = {CONTROL_LOADED_ALREADY: {modules: dirMap}};
// a module operation's ok answer: exactly these, each checked (tool names
// come from what modules declare: slugs, bounded); any other field is dropped
const MAX_TOOLS = 4096;
const toolList = (v) => Array.isArray(v) && v.length <= MAX_TOOLS && v.every((t) => typeof(t) === 'string' && /^[a-z0-9_]{1,128}$/.test(t));
const OK_FIELDS = {kept: keptList, tools: toolList};
const OK_FIELDS_OF = {load: ['tools', 'kept'], reload: ['tools', 'kept'], unload: ['tools']};

// A refusal this thread made (the Reviewer's high review of #627, 1): a
// failed load's error can be rebuilt on main from a worker's reply and
// rethrown, so an error's code is a module's to choose unless this thread
// made it. Only an error made here carries a CONTROL_* code, or its fields,
// into an answer; any other error's code goes only in the catalogue's shape
// and never as a CONTROL_* one, else CONTROL_FAILED.
const MADE_HERE = new WeakSet();
function refusal(code, message) {
  const e = Object.assign(new Error(message), {code});
  MADE_HERE.add(e);
  return e;
}
const CATALOGUE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
function codeOf(e) {
  if (e == null || typeof(e.code) !== 'string') return 'CONTROL_FAILED';
  if (MADE_HERE.has(e)) return e.code;
  return CATALOGUE_CODE.test(e.code) && !e.code.startsWith('CONTROL_') ? e.code : 'CONTROL_FAILED';
}

// The runtime asks ch-local too (part 3 P2, Task 4: may-elicit; the load-pack
// ask went in M5b):
// {id: 'r<n>', type, ...}; ch-local answers {id, ok, ...} with no type, which
// the listener routes to the waiting ask, never answering it as a request.
// An older ch-local ignores the request (or answers CONTROL_UNKNOWN): ask
// resolves CONTROL_NO_ANSWER at its timeout, and its caller fails closed.
const ASK_TIMEOUT_MS = 5000;
let current = null;   // this process's channel: {send, waiting}
let nextAsk = 1;

// process.send once ch-local has disconnected the channel (it does before it
// stops, the drain path on Windows): dropped, and said (false). Sent with no
// callback, it would emit an 'error' that nothing listens for, which
// framework.js's uncaughtException handler logs as a stack; a send the
// channel refuses after it is checked goes to the callback, and is dropped
// too. -> false when dropped.
const processSend = (m) => {
  if (process.connected !== true) return false;
  process.send(m, () => { /* the channel gone meanwhile: dropped */ });
  return true;
};

// handlers: {load, unload, reload, set}, each (msg) -> Promise of a reply's
// fields; a missing one answers CONTROL_NOT_READY. send: process.send's
// stand-in (a test's); it may answer false for a message it dropped.
// -> {stop()}.
function start(handlers = {}, {on = (fn) => process.on('message', fn), off = (fn) => process.off('message', fn), send = processSend} = {}) {
  let chain = Promise.resolve();
  // -> false when the message was not sent (dropped, or the send threw)
  const reply = (m) => { try { return send(m) !== false; } catch (e) { /* start has gone: nothing to answer */ return false; } };
  const waiting = new Map();   // r-id -> resolve
  const listener = (msg) => {
    const id = (msg != null && (typeof(msg.id) === 'number' || typeof(msg.id) === 'string')) ? msg.id : null;
    if (id == null) return;
    // a reply to the runtime's own ask (an r-id and no type): to its waiter
    if (typeof(id) === 'string' && /^r\d+$/.test(id) && msg.type === undefined) {
      const w = waiting.get(id);
      if (w != null) { waiting.delete(id); w(msg); }
      return;
    }
    chain = chain.then(async () => {
      if (!TYPES.includes(msg.type)) return reply({id, ok: false, code: 'CONTROL_UNKNOWN', message: `unknown request type ${JSON.stringify(String(msg.type)).slice(0, 40)}`});
      const handler = handlers[msg.type];
      if (typeof(handler) !== 'function') return reply({id, ok: false, code: 'CONTROL_NOT_READY', message: `${msg.type} is not served yet`});
      try {
        let fields = await handler(msg);
        // (a module operation's answer: its own fields only)
        if (Object.prototype.hasOwnProperty.call(OK_FIELDS_OF, msg.type) && fields != null && typeof(fields) === 'object') {
          fields = Object.fromEntries(OK_FIELDS_OF[msg.type].filter((n) => Object.prototype.hasOwnProperty.call(fields, n)).map((n) => [n, fields[n]]));
        }
        for (const [name, ok] of Object.entries(OK_FIELDS)) {
          if (fields != null && Object.prototype.hasOwnProperty.call(fields, name) && !ok(fields[name])) {
            return reply({id, ok: false, code: 'CONTROL_NOT_KNOWN', message: `the answer's ${name} could not be vouched for; what was done is not known`});
          }
        }
        return reply(Object.assign({}, fields, {id, ok: true}));
      } catch (e) {
        const code = codeOf(e);
        const out = {id, ok: false, code, message: String((e != null && e.message) || e).slice(0, 300)};
        // (fields only on a refusal made here)
        const allowed = MADE_HERE.has(e) && Object.prototype.hasOwnProperty.call(REFUSAL_FIELDS, code) ? REFUSAL_FIELDS[code] : {};
        const given = e != null && e.controlFields != null && typeof(e.controlFields) === 'object' ? e.controlFields : {};
        for (const [name, ok] of Object.entries(allowed)) {
          if (!Object.prototype.hasOwnProperty.call(given, name)) continue;
          if (!ok(given[name])) return reply({id, ok: false, code: 'CONTROL_NOT_KNOWN', message: `${code}: its ${name} could not be vouched for`});
          out[name] = given[name];
        }
        return reply(out);
      }
    });
  };
  on(listener);
  // the runtime's own operation (M4: a unit the supervisor gave up on,
  // unloaded), serialised with ch-local's requests on the one chain
  const enqueue = (fn) => {
    chain = chain.then(() => fn()).catch((e) => { try { require('./logger').E(e); } catch (err) { /* not serving */ } });
    return true;
  };
  current = {send: reply, waiting, enqueue};
  // restoreReads: the optional row keys this runtime reads in a restore,
  // said by the running runtime as its codes are (a daemon sends one only
  // to a runtime that named it: lib/session-transport/restore.js tells)
  reply({type: 'ready', codes: Object.keys(CONTROL_CODES).filter((c) => CONTROL_CODES[c].ask !== true).sort(),
    restoreReads: [...require('./session-transport/row-keys').READS]});
  return {stop: () => { off(listener); if (current != null && current.waiting === waiting) current = null; }};
}

// msg: {type, ...} -> the reply {id, ok, ...}; {ok: false, code:
// 'CONTROL_NO_ANSWER'} at the timeout; {ok: false, code: 'CONTROL_NONE'} with
// no channel (no --controlChannel). Never rejects.
function ask(msg, {timeoutMs = ASK_TIMEOUT_MS} = {}) {
  if (current == null) return Promise.resolve({ok: false, code: 'CONTROL_NONE'});
  const {send, waiting} = current;
  const id = `r${nextAsk++}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiting.delete(id); resolve({ok: false, code: 'CONTROL_NO_ANSWER'}); }, timeoutMs);
    if (typeof(timer.unref) === 'function') timer.unref();
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    // (a request dropped -- the channel gone -- has no answer to wait for)
    if (send(Object.assign({}, msg, {id})) === false) { clearTimeout(timer); waiting.delete(id); resolve({ok: false, code: 'CONTROL_NO_ANSWER'}); }
  });
}

// The runtime's own operation, run on the channel's chain after what is
// queued (M4: a unit the supervisor gave up on, unloaded). -> true when
// queued; false with no channel.
function enqueue(fn) {
  if (current == null) return false;
  return current.enqueue(fn);
}

// An unasked message to ch-local (the shared runtime's session-state,
// session-gone and decline, for the daemon's table): {type, ...}, never an
// id, which would read as a request or a reply. -> false with no channel, or
// when the message was not sent (the channel gone: a caller that keeps what
// it could not tell, module-manager's tellStartRefused, keeps it).
function tell(msg) {
  if (msg == null || typeof(msg.type) !== 'string' || msg.type === '') throw new Error('a told message has a type');
  if (msg.id !== undefined) throw new Error('a told message has no id');
  if (current == null) return false;
  return current.send(msg);
}

module.exports = {start, ask, tell, enqueue, refusal, TYPES, CONTROL_CODES, MAX_NAMES, keptList, resetForTests: () => { current = null; }};
