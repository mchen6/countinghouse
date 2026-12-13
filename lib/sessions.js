'use strict';
// The main thread's per-session state (the shared runtime, B1 Task 1:
// docs/superpowers/plans/2026-11-15-shared-runtime-b1-sessions.md). C1's
// registry (lib/session-transport/registry.js) holds the connections; this
// holds what each session is to the runtime: its client, as its first
// initialize named it; its context for a request (P2's lib/mcp/client-info.js,
// per session); its repository default (C1's client frame). Its notice
// queue and log level are lib/notices.js's (B2 Task 3). Its calls' tokens are indexed by lib/call-tokens.js
// (ofSession(id), Task 2). Nothing here ever reaches a worker. A session
// that ends leaves nothing.
//
// --stdio is one session, opened when the stdio runtime starts serving
// (lib/route-manager.js startStdio: openLocal), its id fixed for the
// process's life, as P2's confirmations need.
//
// A session acts only once its client frame has settled (C1: the registry
// announces a session only once settled; until s.client is set it answers
// nothing here either).
const crypto = require('crypto');

// id -> {id, source, clientInfo, limits, legacy}
const states = new Map();
// the --stdio session's id: one for the process, made at load
const LOCAL = crypto.randomBytes(16).toString('hex');
const attached = new WeakSet();
// shared mode: on once a registry is attached (the runtime serves the shim's
// session listener, and nothing else: no HTTP, no --stdio). Every call then
// needs a live session (lib/mcp/gateway.js sessionIdOf).
let sharedMode = false;

const asInfo = (v) => (v != null && typeof(v) === 'object' && typeof(v.name) === 'string' && typeof(v.version) === 'string')
  ? {name: v.name.slice(0, 128), version: v.version.slice(0, 64)} : null;

// source: C1's session object (its client and its end), or null (--stdio)
function open(id, source) {
  if (states.has(id)) return states.get(id);   // never replaced: its first initialize stays
  // limits: the session's override of the cap and timeout, or null (B2 sets it)
  // shimHolds: the snapshot of its tightenings its shim was last sent ('' for
  // none; null when not known: after a detach, since a connection shut past
  // its write bound can drop a snapshot whole; after a
  // replay; for a session resumed after a runtime restart); attached: a
  // settled connection is there (a session is announced once settled);
  // additive: until the shim's replay is judged, a snapshot only adds (a
  // record): set at open, at each detach and on a restart-resume, cleared
  // only by the replay's judgement (a protocol-2 shim replays after every
  // settle, an empty list when it holds nothing) -- only then does a
  // snapshot replace, whole, in one frame (#630's re-check, N1 and F2; the
  // atomic replace's review, 1)
  // replayKept: a replay of it kept by this runtime. Until one is, what the
  // session held before this runtime (a restored row, or none: a row skipped,
  // a daemon that restarted) can't be shown complete, so a replay saying the
  // shim lost a record of its own is not kept
  const state = {id, source, clientInfo: null, limits: null, legacy: false, shimHolds: '', attached: true, replaying: false, additive: true, replayKept: false};
  states.set(id, state);
  return state;
}

// A session's end: its state is gone, and its jobs run from now on at the
// tighter of its last override and the defaults (lib/job-sessions.js).
// reason: the registry's ('bye', 'window', 'closed', 'unsettled').
// (closeHooks: told each session's id once it is closed: the per-session
// pool clears its stopping mark then). One hook per key: a later one under
// the same key replaces it (a new module manager's, in one process)
const closeHooks = new Map();
function onClose(key, fn) {
  closeHooks.set(key, fn);
  return () => { if (closeHooks.get(key) === fn) closeHooks.delete(key); };
}

function close(id, reason) {
  const state = states.get(id);
  states.delete(id);
  for (const fn of [...closeHooks.values()]) { try { fn(id); } catch (e) { /* a hook's own */ } }
  // the validators' per-caller entries of its key (validationCallerOf), in a
  // pool this process started
  if (sharedMode) {
    try { const p = require('./validator-pool').started(); if (p != null) p.forgetSession(id); } catch (e) { /* the close goes on */ }
  }
  // its last caps (B2's overrides) to its jobs, then they're gone
  const settings = require('./session-settings');
  require('./job-sessions').sessionEnded(id, settings.limitsOf(id) || (state != null ? state.limits : null));
  // its tasks are cancelled: nothing runs that no one can read (B5 Task 4).
  // Only at its real end, as R1 removes a session's partitions: its shim
  // left ('bye') or its reconnect window ran out ('window'). The runtime
  // stopping ('closed') or a connection that never settled ('unsettled')
  // cancels nothing: the session may resume. A shared runtime's runner is
  // the local store's (framework.js refuses --sessionSocket without --store
  // local); a run already under way finishes under the last caps just kept
  // for it
  if ((reason === 'bye' || reason === 'window') && require('./cli-options').store === 'local') {
    const jobs = require('./store').jobs;
    if (typeof(jobs.cancelSession) === 'function') jobs.cancelSession(id);
  }
  settings.forget(id);
  require('./notices').forget(id);
  // the counts of its repeated requests are written, and nothing of it kept
  require('./settings-tool').forgetSession(id);
  // its confirmations: a form it left pending counts as an expiry, and is
  // said in the history with any its timer expired since it last asked
  require('./settings-tool').recordUnanswered(id, require('./settings-confirm').forget(id));
  // its calls still under way go on at the defaults or tighter: a loosened
  // call's longer timer is re-armed now (#271's review, 3)
  require('./session').rearmSession(id);
  // and what was last told of it to the daemon is forgotten (B2 Task 6)
  require('./session-state').gone(id);
}

// The session id a usage record carries: a shared runtime's session's, in
// shared mode only (under --stdio its one id means nothing across processes,
// and a record from no session has no field: today's records unchanged).
function forUsage(id) {
  return (sharedMode && typeof(id) === 'string') ? id : null;
}

// The validators' per-caller key (lib/validator-pool.js: an input's stalls,
// the throttle they lead to, a caller's one validation in flight, the
// scheduling of a caller that stalled lately): the caller id, and in a
// shared runtime its session as well (B-valsess, the Fable pass of 11-17).
// There every session is the one local user's, one caller id, so one
// session's stalling inputs throttled every session's calls to that module.
// So each session has its own allowance and its own validation in flight;
// a new session starts afresh, which only the local user (the holder of
// the runtime's secret) can open. Only in shared mode, whose session ids the
// runtime's registry makes: never over HTTP, where a client choosing new
// session ids would slip its own throttle; under --stdio there is one
// session. A session's entries go with it (close: validator-pool
// forgetSession).
function validationCallerOf(callerId, sessionId) {
  if (callerId == null) return null;
  return (sharedMode && typeof(sessionId) === 'string' && sessionId !== '') ? `${callerId}#${sessionId}` : callerId;
}

// A session's tightenings, kept by its shim for a daemon restart (B2 Task 4;
// the design, #236 section 6). After each change the shim's records are
// replaced, in one frame, by ONE entry, a snapshot of every tightening
// of the session ({name: value} for the two caps), so its eviction (at most
// 64 entries, the oldest first) can never drop a live one (finding 10).
// C1's session drops whatever is sent with no settled connection attached
// (and it is `connected` from a resumed connection's WELCOME, before that
// connection has settled), so nothing is sent, or taken as sent, between a
// session's 'detach' and its 'attach': the snapshot goes at the attach
// (F10). A loosening is never recorded: only what a replay may apply.
const {CAPS} = require('./session-settings');   // the two caps a session may set for itself
const MAX_REPLAYED = 64;

// (a confirmed loosening the default has since been raised past, or lowered
// to above, is under the default now: a tightening of it, which a new
// session after a daemon death must get back, so it is the shim's too. Only
// once the default has moved above what it was confirmed over: one the
// ceiling held under the default when it was confirmed holds a fresh
// session there too, and is not the session's own)
function tighteningsOf(id) {
  const settings = require('./session-settings');
  const own = {};
  const out = own;   // (what the session's own overrides give)
  for (const o of settings.overridesOf(id)) {
    if (!CAPS.includes(o.name)) continue;
    if (o.loosening !== true) { out[o.name] = o.value; continue; }
    // (a default that can't be read: the override is recorded, the tighter
    // reading when in doubt; a replay applies a record only if it tightens)
    let def;
    try { def = settings.defaultNow(o.name); } catch (e) { out[o.name] = o.value; continue; }
    if (o.value < def && Number.isSafeInteger(o.over) && o.over < def) out[o.name] = o.value;
  }
  // (entries held for the shim to keep, one a cap at most: a lost one ahead
  // of anything, so every later replay is judged not kept again; a dormant
  // one where the session has no tighter value of its own; in the caps'
  // order, so the snapshot's text is one per state)
  const state = states.get(id);
  const kept = {};
  for (const name of CAPS) {
    const h = state != null && state.held != null ? state.held[name] : null;
    if (h != null && h.lost === true) kept[name] = h.value;
    else if (Object.prototype.hasOwnProperty.call(own, name)) kept[name] = own[name];
    else if (h != null) kept[name] = h.value;
  }
  // (and its decline state, after the caps: in the one record, so the
  // snapshot's replace never erases it. Not a latch by itself that the client gets again in every session it opens: a
  // shim holding a record can't move its session to a runtime of its own once the shared one has given up, and nothing
  // would be lost by that move. With anything beside it, the record is whole)
  const declines = declinesOf(id);
  if (declines != null && (Object.keys(kept).length > 0 || !require('./settings-confirm').lastingLatchOnly(id))) kept.declines = declines;
  return kept;
}

// A session's decline state, as its shim keeps it across a missed reconnect window:
// settings-confirm's export, exactly {locks, formsLeft, unanswered}, so a
// session that misses its reconnect window and is replayed into a new one
// keeps the kinds the user declined in it. Only one that holds something:
// a fresh session's is nothing to keep.
function declinesOf(id) {
  const confirm = require('./settings-confirm');
  // (the whole export, a latch's locks included: one "no" is final, and the
  // record lives as long as the shim, i.e. the client process -- the latch's
  // own life; a new session has no other carrier -- the Fable high review, 1)
  const d = confirm.exportedOf(id);
  return (d.locks.length > 0 || d.unanswered.length > 0 || d.formsLeft < confirm.FORMS_PER_START) ? d : null;
}
// A replayed declines is well-shaped only as the export makes one: exactly
// its three keys; locks and unanswered arrays of known kinds, none twice and
// none in both; formsLeft a whole number from 0 to the forms a start has.
// Anything else is not one the runtime understands: not kept (the
// reviewer's ruling, as a malformed cap is).
function declinesShaped(d) {
  const {FORMS_PER_START, KINDS} = require('./settings-confirm');
  if (d == null || typeof(d) !== 'object' || Array.isArray(d)) return false;
  const keys = Object.keys(d).sort();
  if (keys.length !== 3 || keys[0] !== 'formsLeft' || keys[1] !== 'locks' || keys[2] !== 'unanswered') return false;
  if (!Number.isSafeInteger(d.formsLeft) || d.formsLeft < 0 || d.formsLeft > FORMS_PER_START) return false;
  const known = (k) => typeof(k) === 'string' && KINDS.includes(k);
  if (!Array.isArray(d.locks) || !Array.isArray(d.unanswered)) return false;
  const all = d.locks.concat(d.unanswered);
  return all.every(known) && new Set(all).size === all.length;
}

// An entry of the session's own the runtime can't apply as it stands, held
// for its shim to keep (a cap at most one, the tighter kept): lost, one the
// bounds refuse now (it outranks a dormant one, and is never dropped: its
// session is refused); dormant, one above the session's value now (a default
// lowered since), applied once a default makes it a tightening again.
// (from: 'replay' or 'restore', where it came from: the answer's `after`
// if a default moving later finds it lost)
function hold(state, name, value, lost, from = 'replay') {
  if (state.held == null) state.held = {};
  const h = state.held[name];
  if (lost) state.held[name] = (h != null && h.lost === true && h.value <= value) ? h : {value, lost: true, from};
  else if (h == null || (h.lost !== true && value < h.value)) state.held[name] = {value, lost: false, from};
}

// The session's own override of a cap, or undefined
function ownValue(id, name) {
  const o = require('./session-settings').overridesOf(id).find((x) => x.name === name);
  return o != null ? o.value : undefined;
}

const capBounds = (name) => {
  try {
    const e = require('./settings-tool').ALLOWLIST[name];
    return (Number.isSafeInteger(e.min) && Number.isSafeInteger(e.max)) ? {min: e.min, max: e.max} : null;
  } catch (e) { return null; }
};

// An override a restore (lib/session-state.js restoreInto) can't apply:
// held, as a replay's entry is (dormant: above the session's value now;
// lost: one set refuses), so its shim is sent it and keeps it
function holdForRestore(id, name, value, lost) {
  const state = states.get(id);
  if (state == null || !CAPS.includes(name) || !Number.isSafeInteger(value)) return;
  hold(state, name, value, lost === true, 'restore');
}

// The session's own confirmed change of a cap (a tightening in
// conversation, or a loosening its user confirmed: lib/settings-tool.js):
// a dormant entry of that cap is the session's older intent, and goes. Never
// a lost one, and never on a side effect (a replay, a restore, a default).
function ownCapSet(id, name) {
  const state = states.get(id);
  if (state == null || state.held == null || state.held[name] == null || state.held[name].lost === true) return;
  delete state.held[name];
  snapshot(id);
}

// Sessions refused because a tightening of their own could not be kept,
// by id: refused on every route into them (each attach, a second shim for
// the id), whatever the shim does with the answer (a 1.0 shim ignores it)
const refused = new Map();
function refusalOf(id) {
  if (!refused.has(id)) return null;
  const {CountinghouseError} = require('./countinghouse-error');
  return new CountinghouseError('SESSION_TIGHTENINGS_LOST');
}
// What a refused session's message is answered (lib/route-manager.js, the
// one entry of a shared session's messages, before anything else):
// undefined for a session not refused; null for a notification (dropped);
// a request's one refusal otherwise, the same for every request
function refusedAnswer(id, message) {
  const lost = refusalOf(id);
  if (lost == null) return undefined;
  // a cancel goes on to the cancel path: a call it names is stopped
  if (message != null && !Array.isArray(message) && message.method === 'notifications/cancelled' && message.id === undefined) return undefined;
  const {ERROR_CODE_META_KEY, ERROR_KIND_META_KEY} = require('./mcp/error-data');
  const {kindOf} = require('./countinghouse-error');
  const isRequest = (m) => m != null && typeof(m) === 'object' && !Array.isArray(m) && m.id !== undefined && m.method !== undefined;
  const answer = (m) => ({jsonrpc: '2.0', id: m.id, error: {code: -32603, message: lost.message, data: {[ERROR_CODE_META_KEY]: lost.code, [ERROR_KIND_META_KEY]: kindOf(lost)}}});
  // a batch: each request in it answered, its notifications dropped
  // (one with no request: the normal path's own answer to a batch,
  // lib/mcp/gateway.js handle's invalid envelope)
  if (Array.isArray(message)) {
    const answers = message.filter(isRequest).map(answer);
    return answers.length > 0 ? answers : {jsonrpc: '2.0', id: null, error: {code: -32600, message: 'invalid JSON-RPC 2.0 request'}};
  }
  return isRequest(message) ? answer(message) : null;
}

// A cap's default changed (lib/settings-tool.js): what each session's shim
// should hold may have, as a loosening may now sit under the default. Each
// live session's snapshot goes again where it differs.
function defaultsChanged() {
  const settings = require('./session-settings');
  // (one session's failure never keeps the others from theirs)
  for (const id of [...states.keys()]) {
    try {
      // a dormant entry a moved default makes a tightening again (or lands
      // on exactly): applied, as the session's own value (it is one), so a
      // later rise never loosens it; kept dormant otherwise. One a raised
      // least value now puts out of bounds is lost, as a replay's would be.
      const state = states.get(id);
      const changes = [];
      let lostOne = null;
      for (const name of CAPS) {
        const h = state != null && state.held != null ? state.held[name] : null;
        if (h == null || h.lost === true) continue;
        const bounds = capBounds(name);
        if (bounds != null && h.value < bounds.min) { hold(state, name, h.value, true, h.from); lostOne = h.from; continue; }
        try {
          if (bounds != null && h.value > bounds.max) continue;
          if (settings.isLoosening(id, name, h.value)) continue;
          const old = settings.effective(id, name);
          if (ownValue(id, name) !== h.value) settings.set(id, name, h.value);
          delete state.held[name];
          if (settings.effective(id, name) !== old) changes.push({name, old, next: settings.effective(id, name)});
          if (name === 'requestTimeout') require('./session').rearmSession(id);
        } catch (e) { /* not applied: kept dormant */ }
      }
      if (lostOne != null) tighteningsLost(id, lostOne);
      // (said in the history, as a replay's changes are)
      if (changes.length > 0) {
        try { require('./settings-tool').recordReplayed(id, changes, {by: 'default change', change: 'this session (its own value, held since a restart, applied as the default moved)'}); } catch (e) { /* the change stands */ }
      }
      snapshot(id);
    } catch (e) { /* that session's next attach sends it */ }
  }
}

function snapshot(id) {
  const state = states.get(id);
  // while detached, or in the middle of a replay, nothing is sent: the
  // attach, or the replay's end, sends it
  if (state == null || state.source == null || state.attached !== true || state.replaying === true) return;
  // a refused session is sent no snapshot: its shim keeps what it replayed,
  // so a shim that ignores the answer replays it at every restart and is
  // refused again (the re-check on #596, N1)
  if (refused.has(id)) return;
  const values = tighteningsOf(id);
  const text = Object.keys(values).length > 0 ? JSON.stringify(values) : '';
  if (text === state.shimHolds) return;
  // (before its replay is judged: only added, so a replay judged not kept --
  // the session refused, sent nothing more -- leaves the shim holding every
  // entry it had, and a connection lost before the replay is read loses none.
  // The shim may hold more than this text then -- older entries, only ever
  // tighter, which its next replay is judged by -- so the same text is not
  // sent again, and a different one replaces it)
  // (additive stays until the replay is judged: a protocol-2 shim replays after every settle, an empty list when it
  // holds nothing -- the review's 1: a snapshot replacing before then would drop an older, tighter entry the replay
  // may still be refused over)
  if (state.additive === true) {
    if (text !== '') state.source.record(values);
    state.shimHolds = text;
    return;
  }
  // (one frame, atomic: a connection shut at any point leaves the shim holding the old set or the new one, never less)
  state.source.replace(text !== '' ? [values] : []);
  state.shimHolds = text;
}

// A replay: the records a restarted daemon's shim kept, given back for its
// new session. Each is untrusted (anything on the user's side of the pipe
// may have written it): a name is taken only if it is one of the two caps,
// its value checked as set checks one (a whole number within the bounds,
// never a string), and applied only if it tightens -- at least as tight as
// the default and the ceiling, and as anything an earlier entry set. So a
// forged replay can only tighten.
//
// The shim holds whatever it replayed, applied or not. So after a replay it
// is sent the session's snapshot as it now stands, replacing what it holds, once
// (not at each entry): a record that no longer tightens is not replayed at
// every later restart. A replay may come from a resumed connection too,
// with calls under way: a tightened timeout re-arms them.
// A tightening this session had could not be given back (a restore after a
// runtime restart): its shim is told not kept, and refuses the session
// rather than let it run looser in silence.
function tighteningsLost(id, after) {
  // (an id the runtime no longer has: no mark, which nothing would clear)
  if (!states.has(id)) return;
  // refused from now on, by the runtime itself (sessions.refusalOf)
  if (!refused.has(id)) {
    refused.set(id, after);
    // its calls under way stop, each answered with the refusal
    // (lib/route-manager.js: why 'refused'), as a new request would be
    try { require('./mcp/in-flight').cancelScope(id, 'refused'); } catch (e) { /* none under way */ }
    // and the daemon keeps it refused across a restart (the mark in its row,
    // or the row gone: lib/session-state.js refused)
    try { require('./session-state').refused(id); } catch (e) { require('./logger').E(e); }
  }
  const state = states.get(id);
  if (state == null || state.source == null || typeof(state.source.tightenings) !== 'function') return;
  // (nothing is sent while detached: it goes at the next attach, and at each one)
  if (state.attached !== true) return;
  state.source.tightenings(false, after);
}

// lost: the shim lost a record of its own (one it couldn't keep), so the
// entries are not all it was sent. Before this runtime has kept a replay of
// the session, that loss can't be made good: what the session held came from
// another runtime (a daemon's row, which may predate the lost tightening, or
// nothing at all), so kept would let the session run looser. Not kept, and
// refused; the entries are still applied and recorded, as any replay's. Once
// a replay is kept, the runtime holds every record the shim had and each
// later change it makes itself: a lost record is then judged as any replay,
// and the snapshot gives it back. (A session new to this runtime replays at
// its first settle, before anything is recorded: an empty replay, kept.)
function replayed(id, entries, lost = false) {
  const state = states.get(id);
  if (state == null || !Array.isArray(entries)) return;
  const unproven = lost === true && state.replayKept !== true;
  // (an empty replay is answered too: the shim waits for every answer. It is the shim saying it holds nothing, so the
  // runtime stops only adding: its snapshot now replaces, whole)
  if (entries.length === 0) {
    // (a session already refused is answered not kept, whatever it replays, as the non-empty path answers it; and its shim
    // keeps what it holds: no snapshot -- the Reviewer's L1 on #634)
    if (refused.has(id) || unproven) return tighteningsLost(id, 'replay');
    if (state.source != null && typeof(state.source.tightenings) === 'function') state.source.tightenings(true, 'replay');
    state.replayKept = true;
    state.additive = false;
    state.shimHolds = null;
    snapshot(id);
    return;
  }
  const settings = require('./session-settings');
  let timeout = false;
  const valuesNow = () => Object.fromEntries(CAPS.map((name) => { try { return [name, settings.effective(id, name)]; } catch (e) { return [name, null]; } }));
  const before = valuesNow();
  // kept: every entry applied, or already at least as tight (the default,
  // the ceiling or an earlier entry); not kept: one that can't apply, which
  // the shim refuses the session over rather than let it run looser
  let kept = true;
  state.replaying = true;
  try {
    for (const entry of entries.slice(0, MAX_REPLAYED)) {
      if (entry == null || typeof(entry) !== 'object' || Array.isArray(entry)) { kept = false; continue; }
      if (Object.keys(entry).some((name) => !CAPS.includes(name) && name !== 'declines')) kept = false;
      // (a decline state: applied only ever tighter -- locks and unanswered
      // added, forms never given back; one not shaped as the export makes it
      // is not kept, and the session refused)
      if (Object.prototype.hasOwnProperty.call(entry, 'declines')) {
        if (!declinesShaped(entry.declines)) kept = false;
        else {
          try {
            const confirm = require('./settings-confirm');
            const c = confirm.confirmations(id);
            // (a form of this session open now: its kind left out -- the
            // record counted it as unanswered, provisionally, and a resume
            // inside its 120 s must not turn that into a lock the user's yes
            // is then refused by: the Fable high review, 2)
            const pendingKind = c.pending != null ? confirm.kindOf(c.pending.staged.name) : null;
            const d = entry.declines;
            // (what this store exports already: nothing to give back -- a
            // same-runtime resume of a latched session restoring its own locks
            // would mark each a user's lock, and refuse the undo of its own
            // lowering: the Reviewer's re-check on #630, N2. Only the restore is
            // skipped: the entry's caps beside it are still applied and judged,
            // its F1)
            if (JSON.stringify(d) !== JSON.stringify(confirm.exportedOf(id))) {
              c.restore(pendingKind == null ? d : {locks: d.locks.filter((k) => k !== pendingKind), formsLeft: d.formsLeft, unanswered: d.unanswered.filter((k) => k !== pendingKind)});
              c.announce();
            }
          } catch (e) { kept = false; }
        }
      }
      for (const name of CAPS) {
        try {
          if (!Object.prototype.hasOwnProperty.call(entry, name)) continue;
          const value = entry[name];
          if (!Number.isSafeInteger(value)) { kept = false; continue; }
          // under the cap's least value now: a tightening that can't be
          // given back, so not kept, and held lost (the shim keeps it, and
          // every later replay is judged again); over its max now (an
          // upgrade lowered it): looser than anything the session may run
          // at, so kept, and held dormant
          const bounds = capBounds(name);
          if (bounds != null && value < bounds.min) { kept = false; hold(state, name, value, true); continue; }
          if (bounds != null && value > bounds.max) { hold(state, name, value, false); continue; }
          // (equal to the session's value now: skipped only when its own
          // override holds it; equal to a default, it is set as its own, so
          // a default that rises later never loosens it)
          if (value === settings.effective(id, name) && ownValue(id, name) === value) continue;
          // above the session's value now (a default lowered since, or above
          // the cap's max): it is at least as tight, so kept, and the entry
          // is held dormant, never erased by the snapshot's replace
          if (settings.isLoosening(id, name, value)) { hold(state, name, value, false); continue; }
          try {
            settings.set(id, name, value);
          } catch (e) {
            // what set refuses (the bounds, since): not kept, and held lost,
            // so the shim keeps it and every later replay is judged again
            kept = false;
            hold(state, name, value, true);
            continue;
          }
          if (name === 'requestTimeout') timeout = true;
        } catch (e) { kept = false; /* an entry that can't be judged: not kept */ }
      }
    }
  } finally {
    state.replaying = false;
  }
  // (before the snapshot that replaces what the shim holds; not kept also
  // marks the session refused, on every route into it)
  // (a session already refused is answered not kept, whatever it replays)
  if (!kept || refused.has(id) || unproven) tighteningsLost(id, 'replay');
  else {
    if (state.source != null && typeof(state.source.tightenings) === 'function') state.source.tightenings(true, 'replay');
    state.replayKept = true;
  }
  if (timeout) require('./session').rearmSession(id);
  // recorded, one line a setting, as a replay (the reviewer's ruling on #284)
  const after = valuesNow();
  const changes = CAPS.filter((name) => after[name] !== before[name]).map((name) => ({name, old: before[name], next: after[name]}));
  if (changes.length > 0) require('./settings-tool').recordReplayed(id, changes);
  state.shimHolds = null;   // not known: whatever it replayed
  // (judged: the snapshot now replaces what the shim holds with the union --
  // a refused session is sent none, so its shim keeps everything)
  state.additive = false;
  snapshot(id);
}

// Every session C1's registry opens, and closed when it ends.
// Attach before the listener starts (a session announced earlier has no
// state); attaching one registry twice adds nothing.
function attach(registry) {
  if (registry == null || attached.has(registry)) return;
  attached.add(registry);
  sharedMode = true;
  require('./notices').dropProcessQueue();
  require('./session-settings').onChange(snapshot);
  // (and a change of its decline state, which rides the same record)
  require('./settings-confirm').onChange(snapshot);
  // each change of a session's state is told to the daemon, which keeps it
  // for a restarted runtime (B2 Task 6)
  require('./session-state').attach();
  // a session the registry forgets, announced or not (one restored that
  // never resumed): its imported row goes too
  // (a refused session's mark goes once the registry forgets it: on every
  // end, before its 'end', lib/session-transport/registry.js)
  registry.on('gone', (id) => { refused.delete(id); require('./session-state').dropPending(id); });
  // a ceiling that moves re-judges dormant entries, as a default does
  require('./session-settings').onCeilingChanged(() => defaultsChanged());
  registry.on('session', (s) => {
    const state = open(s.id, s);
    // (the row is resumed, in the finally below, whatever throws before
    // it: a kept row tells nothing until it resumes, so one never resumed
    // would hold back the session's changes for its whole life)
    try {
      // (a second shim for a refused session's id: the verdict at once)
      if (refused.has(s.id) && typeof(s.tightenings) === 'function') s.tightenings(false, refused.get(s.id));
      s.on('replay', (entries, lost) => replayed(s.id, entries, lost === true));
      // (what the shim holds is not known once its connection is gone: the
      // next attach sends the snapshot again (only adding, until the replay is judged); with a shim
      // that replays on every settled connection, a resume can then send it
      // twice, once at the attach and once after the replay: a few bytes)
      // (detached: the shim replays at its next settle, before it reads anything
      // the runtime sends, so until that replay is judged the runtime only adds --
      // only replayed()'s verdict replaces: the re-check on #630, F2)
      s.on('detach', () => { state.attached = false; state.shimHolds = null; state.additive = true; });
      s.on('attach', () => {
        state.attached = true;
        // (its first snapshot only adds -- additive, set at the detach: the
        // shim's replay on this connection is judged first, and only that
        // verdict replaces what the shim holds: the re-check on #630, F2)
        // (an answer due while detached first, then the snapshot; the latch on
        // a "no" runs whatever the snapshot meets)
        try {
          // (a refused session's verdict at every attach, before the snapshot)
          if (refused.has(s.id) && typeof(s.tightenings) === 'function') s.tightenings(false, refused.get(s.id));
          snapshot(s.id);
        } finally {
          latchOnNo(s.id, s.client);
        }
      });
      // every later frame, as it comes (the session's own copy is overwritten
      // in place); none for a session that has ended, which has no store
      s.on('client', (client) => { if (states.get(s.id) === state) latchOnNo(s.id, client); });
      latchOnNo(s.id, s.client);
      // its notices: its own queue and level. Sent unasked as
      // notifications/message only to a legacy session (one that sent
      // initialize), as --stdio does: 2026-07-28 sends no notification type
      // the client has not asked for, so a modern session's ride on its next
      // result only (B2 Task 3's review, 1)
      // (a session back after a runtime restart, as its registry restored it,
      // is told the new run's kept notices as from before it resumed, not as
      // new to it)
      require('./notices').openSession(s.id, (m) => { if (isLegacy(s.id)) s.notify(m); }, {resumed: s.restoredAfterRestart === true});
      s.once('end', (reason) => close(s.id, reason));
    } finally {
      // a session resumed after a runtime restart: what the daemon kept of it
      // is applied (last: its notices have their queue, its end is heard).
      // Its shim's records were made under the old runtime, whose last frame
      // may never have arrived: not known, so the snapshot goes once the row is
      // applied (only adding, until the shim's replay is judged)
      // (the row's tightenings are applied in resumed's synchronous pass, so
      // the snapshot goes when it returns, never an empty one before they are
      // in; only its loosenings wait, for an ask and the validators' growth,
      // and a change made meanwhile is sent as any change is: the Fable high on
      // #592, 2. Once the row is applied, the snapshot again, for what the
      // loosenings changed)
      if (require('./session-state').resumed(s.id)) {
        state.shimHolds = null;
        // (additive, as at open, re-armed here since an earlier snapshot of this
        // session may have cleared it: the daemon's row has no held entries
        // (a refused mark it carries refuses the session in resumed, above), so
        // only the shim's replay, judged, may replace what the shim holds -- the
        // re-check on #630, F2)
        state.additive = true;
        // (and unproven again, as at open: a lost replay before one is kept is
        // refused -- set here, not left to open()'s early return)
        state.replayKept = false;
        snapshot(s.id);
        require('./session-state').whenApplied(s.id).then(() => {
          if (states.get(s.id) === state) snapshot(s.id);
        });
      }
    }
  });
}

// The --stdio session: one per process, its id fixed.
function openLocal() {
  open(LOCAL, null);
  return LOCAL;
}

// A session's state, live, for this file's own use only.
function stateOf(id) {
  if (typeof(id) !== 'string' || !states.has(id)) return null;
  const state = states.get(id);
  // a shared runtime's session acts only once its client frame is there
  if (state.source != null && state.source.client == null) return null;
  return state;
}

// Whether a session is open here (R1: the one rule workerFor and the
// per-session pool both apply); no view made
function live(id) {
  return stateOf(id) != null;
}

// A frozen view of a session ({id, clientInfo, repo}), or null: nothing a
// caller can change, and never C1's session object.
function get(id) {
  const state = stateOf(id);
  if (state == null) return null;
  return Object.freeze({id: state.id, clientInfo: state.clientInfo, repo: repoOf(id)});
}

// a session's first initialize's clientInfo; later ones change nothing.
// Any initialize makes it a legacy session (an initialize is never a
// 2026-07-28 request: lib/mcp/era.js).
function recordClientInfo(id, clientInfo) {
  const state = stateOf(id);
  if (state == null) return;
  state.legacy = true;
  if (state.clientInfo == null) state.clientInfo = asInfo(clientInfo);
}
// whether the session has sent initialize (lib/notices.js: only then is it
// sent notifications/message unasked)
function isLegacy(id) {
  const state = stateOf(id);
  return state != null && state.legacy === true;
}

// A request's context in its session ({clientInfo, capabilities, session}),
// as P2's contextOf under #229's rule. modern (a 2026-07-28 request,
// lib/mcp/era.js): only the request's own _meta, never anything a prior
// request (the session's initialize) said. Legacy: the session's
// initialize's client, and no capabilities, since an InputRequiredResult is
// the 2026-07-28 revision's and a legacy session cannot answer one. An ended
// or unknown session is none.
function contextOf(id, params, modern) {
  const state = stateOf(id);
  if (state == null) return {clientInfo: null, capabilities: null, session: null};
  if (modern === true) {
    const meta = params != null && params._meta != null && typeof(params._meta) === 'object' ? params._meta : {};
    const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
    return {
      clientInfo: asInfo(meta['io.modelcontextprotocol/clientInfo']),
      capabilities: capabilities != null && typeof(capabilities) === 'object' ? capabilities : null,
      session: id
    };
  }
  return {clientInfo: state.clientInfo, capabilities: null, session: id};
}

// The per-session latch (B2 Task 5, N1): any client frame of a session that
// says status ok and conditions no locks every kind of form for that
// session's life (lib/settings-confirm.js latch). A hook the client loaded
// can be deleted from disk, and a fresh conditions? would then answer yes
// while the client still answers the form by itself: one "no" is final.
// Every frame is seen: the first in s.client at the session's settle, a
// reconnect's at its attach, and each later one as the registry announces
// it ('client': an answer, a late answer to an ask that timed out, an
// unasked one), so a "no" that a later frame overwrites has latched all
// the same. askConditions looks again at the frame the session holds, and
// at its answer.
function latchOnNo(id, client) {
  // with why its client said no, as the line says it (lib/conditions-why.js checks it)
  if (client != null && client.status === 'ok' && client.conditions === 'no') require('./settings-confirm').latch(id, client.why);
}

// The session's own answer to "may a form be shown": its client's
// conditions, asked now (C1's s.askConditions: {status, conditions, repo},
// or null for no answer). Null too for a session that is gone, or --stdio's.
async function askConditions(id) {
  const state = stateOf(id);
  if (state == null || state.source == null || typeof(state.source.askConditions) !== 'function') return null;
  // the latest frame first, whatever brought it (C1 keeps it in place): a
  // "no" there is final, and the shim is not asked again
  latchOnNo(id, state.source.client);
  if (state.source.client.status === 'ok' && state.source.client.conditions === 'no') return Object.assign({}, state.source.client);
  const answer = await state.source.askConditions();
  if (states.get(id) === state) latchOnNo(id, answer);
  return answer == null ? null : answer;
}

// The session's repository default (an owner/name slug C1 checked), or null.
function repoOf(id) {
  const state = stateOf(id);
  const client = state != null && state.source != null ? state.source.client : null;
  return client != null && typeof(client.repo) === 'string' ? client.repo : null;
}

// (tests: a session's override, as B2 will set it)
function overrideForTests(id, limits) {
  const state = states.get(id);
  if (state != null) require('./call-limits').override(state, limits);
}

// (tests: a session's recorded client forgotten, its id kept)
function forgetClientInfoForTests(id) {
  const state = states.get(id);
  if (state != null) state.clientInfo = null;
}

// The daemon's session table, once, before the socket listens (C3's
// lib/route-manager.js startSessions, with lib/session-transport/restore.js's
// validated table): {sessions: [{session, state}], declines, reset}.
const importTable = (table) => require('./session-state').importTable(table);

module.exports = {MAX_REPLAYED, attach, defaultsChanged, tighteningsLost, refusalOf, refusedAnswer, ownCapSet, holdForRestore, openLocal, get, live, onClose, recordClientInfo, isLegacy, contextOf, repoOf, askConditions, importTable, forgetClientInfoForTests,
  shared: () => sharedMode, forUsage, validationCallerOf, overrideForTests,
  // the ids of the sessions open now (a shared runtime's: every one is told a module's notice)
  ids: () => [...states.keys()].filter((id) => id !== LOCAL),
  // (tests: shared mode off again, every session but --stdio's gone)
  // (a test's: shared mode on or off alone, with none of attach's wiring)
  sharedForTests: (on) => { sharedMode = on === true; },
  resetForTests: () => { sharedMode = false; refused.clear(); for (const id of [...states.keys()]) if (id !== LOCAL) states.delete(id); forgetClientInfoForTests(LOCAL); }};
