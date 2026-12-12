'use strict';
// How a running runtime stops: one drain, then the exit that was always
// there (lib/exit-sequence.js, then the local store's flush), so what it ran
// is billed (CLAUDE.md: "a cancel never loses billing"). SIGTERM (143),
// SIGINT (0), POST /shutdown (0, answered 202 first), the ch-local daemon
// gone (0) and the end of stdio (its code) all take it; a second signal
// exits at once.
//
// drainThenExit(code), once (a second call joins the first):
//   1. Stop taking work: each step given to onDrain runs (a transport's own:
//      the session listener's drain, the subscriptions ended, the job
//      runners taking no new pass); a new entry call is refused RUNTIME_BUSY
//      past its rate limit gates (lib/countinghouse-interface.js), so it
//      still counts against its key's limit and never runs.
//   2. Wait for the calls running (holdCall: an entry call, from its start
//      until it has answered, its charge issued) and the cancelled ones still
//      running (lib/mcp/in-flight.js), with those steps, up to callsMs: the
//      request timeout bounds a call anyway, and a margin.
//   3. Run the steps given to afterCalls (a transport's close; BullMQ's
//      worker closed, so a run's completion is written before the exit,
//      never left active to run again) and wait for the charges still being
//      written (lib/pending-charges.js), both up to chargesMs: the local
//      store's wait for its lock, and a margin. A charge whose hold was lost
//      (ELOCKLOST) waits once more, afresh: one still waiting at the bound
//      is journaled, not lost, as below. The bound stays under ch-local's
//      stop grace (13 s, metering 07).
//   4. Exit. What is still running or pending at a bound is said -- a call
//      by its count, a charge by its key's fingerprint and its tool, never the
//      key. A call cut short is said as ended; a charge still pending is kept in
//      the billing journal (lib/metering/journal.js), owed or unsure as the
//      provider places it, as a charge the store failed is: one the journal
//      can't take is said so, and goes unbilled if never written.
// Every wait is bounded: a hung call or a stuck store never holds the exit
// past requestTimeout + UPDATE_WAIT_MS + two margins. Nor does a file call
// the broker made on the host that is blocked in the system: the exit would
// wait for it (libuv joins its threads), so past every other exit step the
// process ends by SIGKILL, saying so (exitProcess). A call blocked in the
// system that the runtime does not track (a module's DNS lookup, its zlib
// or crypto on the shared pool) is still waited for: a process manager's
// kill ends it, as --hardened's launcher's does (lib/hardened-launch.js
// forwardStops).
// A stop begun without a signal (stdin's end, /shutdown, the daemon gone) is
// joined by the first signal; only a second exits at once.
const fs = require('fs');
const LOG = require('./logger');
const options = require('./cli-options');
const pendingCharges = require('./pending-charges');
const journal = require('./metering/journal');
const inFlight = require('./mcp/in-flight');

// (said, never thrown: a bare process has no logger, and a stop never
// fails on its own words)
const say = (level, what) => {
  try { LOG[level](what); } catch (_) {
    try { process.stderr.write(`${what instanceof Error ? what.message : String(what)}\n`); } catch (__) { /* nowhere to say it */ }
  }
};

// stderr, synchronously, before an at-once exit: a non-blocking stderr (a
// pipe) may answer EAGAIN, so the rest is written again a bounded number of
// times rather than dropped
function writeNow(text) {
  const bytes = Buffer.from(String(text));
  let at = 0;
  for (let tries = 0; at < bytes.length && tries < 50; tries++) {
    try { at += fs.writeSync(2, bytes, at, bytes.length - at); } catch (e) {
      if (e == null || e.code !== 'EAGAIN') return;
    }
  }
}

const MARGIN_MS = 1000;
// A repeat of the signal inside this window joins the drain, never exits:
// --hardened's launcher forwards SIGINT and SIGTERM to its child in the same
// process group (lib/hardened-launch.js), so a group's signal -- a
// terminal's Ctrl-C, systemd's control-group stop -- reaches the runtime
// twice, milliseconds apart. Only a later signal is the user's second.
const REPEAT_MS = 2000;
// what the transports have written (a subscription's end, /shutdown's 202)
// leaves the process before it goes
const WRITTEN_MS = 100;
// --hardened's launcher ends its server this long past the longest stop
// (killAfterMs): the drain's own bounds, then the exit. It covers the exit
// listeners' own writes on a disk that answers; one stalled longer than
// this is cut by the kill.
const KILL_MARGIN_MS = 5000;
// A file call still under way at the exit is waited for this long first: a
// read in flight for a few ms ends within it, and the exit is the plain one
const SETTLE_MS = 1000;
// The longest call time the settings tool allows (lib/settings-tool.js
// ALLOWLIST.requestTimeout.max): it may raise requestTimeout while the
// server runs, past what --hardened's launcher read at its start
const SETTABLE_REQUEST_TIMEOUT_MS = 120000;

// The process's exit (the default exit). With a file call the broker made on
// the host still under way (lib/fs-broker/host-calls.js), it is waited for,
// up to SETTLE_MS; one still under way then would hold the exit for as
// long as it stays blocked in the system, so the process ends by SIGKILL
// instead, once every 'exit' listener has run, the exit sequence and the
// local store's flush among them, so what they write is written. The code is
// lost (the signal's). waitMs: 0 from a second signal's at-once exit, which
// waits for nothing.
function exitProcess(code, waitMs = SETTLE_MS) {
  let calls = null;
  try { calls = require('./fs-broker/host-calls'); } catch (e) { /* none known */ }
  if (calls == null || calls.running() === 0) return process.exit(code);
  return calls.settled(waitMs).then(() => {
    const blocked = calls.running();
    if (blocked > 0) {
      // (each listener is run on its own, so one that throws stops neither
      // the others nor the kill: the kill is the one listener left, and runs
      // the others first, in their order. A once() listener is taken as its
      // wrapper, which runs it once)
      const listeners = process.rawListeners('exit');
      process.removeAllListeners('exit');
      process.on('exit', (exitCode) => {
        for (const fn of listeners) {
          try { fn.call(process, exitCode); } catch (e) {
            // (what was thrown may have no text form: the kill never waits on it)
            let what = 'an error with no message';
            try { what = String(e != null && e.message != null ? e.message : e); } catch (_) { /* said so */ }
            writeNow(`exit: a step failed: ${what}\n`);
          }
        }
        writeNow(`exit: ${blocked} file call${blocked === 1 ? '' : 's'} on the host still blocked in the system, which the exit would wait for: the process ends by SIGKILL\n`);
        process.kill(process.pid, 'SIGKILL');
      });
    }
    process.exit(code);
  });
}

const fresh = (o = {}) => ({
  leaving: null,
  signals: 0,
  drains: [],
  after: [],
  calls: 0,
  waiters: new Set(),
  exit: (typeof(o.exit) === 'function') ? o.exit : exitProcess,
  callsMs: o.callsMs,
  chargesMs: o.chargesMs,
  // (the tests': a clock, the repeat window, and where an at-once exit's
  // words go -- written synchronously, before the exit)
  // (monotonic: a wall clock stepped back would stretch the window)
  now: (typeof(o.now) === 'function') ? o.now : () => performance.now(),
  repeatMs: Number.isFinite(o.repeatMs) ? o.repeatMs : REPEAT_MS,
  write: (typeof(o.write) === 'function') ? o.write : writeNow,
  // (the written pause before the exit: a test's, to act inside it)
  writtenPause: (typeof(o.writtenPause) === 'function') ? o.writtenPause : () => new Promise((resolve) => setTimeout(resolve, WRITTEN_MS)),
  firstSignalAt: null
});
let state = fresh();

// (each read from the state a drain began with: a later reset never changes
// a drain already under way)
const callsBound = (s = state) => (s.callsMs != null ? s.callsMs : Math.max(0, Number(options.requestTimeout) || 0) + MARGIN_MS);
const chargesBound = (s = state) => (s.chargesMs != null ? s.chargesMs : require('./store/json-file').UPDATE_WAIT_MS + MARGIN_MS);

// an entry call begun -> release(), once: when it has answered (its charge,
// if any, issued before)
function holdCall() {
  const s = state;
  s.calls += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    s.calls -= 1;
    if (s.calls === 0) for (const w of Array.from(s.waiters)) w();
  };
}
const callsSettled = (s = state) => (s.calls === 0 ? Promise.resolve() : new Promise((resolve) => {
  const done = () => { s.waiters.delete(done); resolve(); };
  s.waiters.add(done);
}));

// a promise, or the bound: whichever comes first
const within = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, Math.max(0, Math.min(ms, 2147483647)));
  Promise.resolve(p).then(() => { clearTimeout(t); resolve(); }, () => { clearTimeout(t); resolve(); });
});

// a list's step, and its off() (a closed manager's or a replaced worker's
// step taken off, never run by a later stop)
const add = (list, fn) => {
  if (typeof(fn) !== 'function') return () => {};
  list.push(fn);
  return () => { const i = list.indexOf(fn); if (i !== -1) list.splice(i, 1); };
};
// a transport's step to stop taking work: fn() -> nothing, or a promise of
// what it waits for (bounded with the calls) -> off()
const onDrain = (fn) => add(state.drains, fn);
// a step once the calls have settled (or at their bound), before the exit:
// fn() -> nothing, or a promise (bounded with the charges) -> off()
const afterCalls = (fn) => add(state.after, fn);
// (each step's failure said and settled: one step that throws or rejects
// never cuts the wait for the calls or the others)
const runAll = (list) => Promise.all(list.slice().map((fn) => {
  try { return Promise.resolve(fn()).catch((e) => { say('E', e); }); } catch (e) { say('E', e); return undefined; }
}));
// what is still running, said apart: entry calls (a cancelled one among them
// until it ends) and cancelled runs still at work, never summed (a cancelled
// entry call is in both)
const stillRunning = (s) => {
  const cancelled = inFlight.held();
  return `${s.calls} call${s.calls === 1 ? '' : 's'} still running${cancelled > 0 ? ` (${cancelled} cancelled, still at work)` : ''}`;
};

// Step 3 and 4 alone: the charges, then the exit -> Promise (resolved after
// exit, which a test's exit returns from)
function exitAfterCharges(code, s = state) {
  return pendingCharges.settled(chargesBound(s)).then(() => exitWith(s, code));
}
// what is still pending kept in the billing journal (lib/metering/journal.js
// keepPending, synchronously, before it is said), and said (by the key's
// fingerprint and the tool, never the key or its meterId), then the exit
// (what is pending NOW, at the exit: the wait's own snapshot can be up to
// the written pause old, and a charge that landed since must not be kept
// owed, nor one that failed since kept twice)
function exitWith(s, code) {
  const left = pendingCharges.list();
  if (left.length > 0) {
    const {text, journaled} = describe(left);
    const what = journaled ? 'each with what the billing journal kept (a charge not journaled is unbilled if never written)' : 'unbilled if never written';
    say('E', new Error(`exit: ${left.length} charge${left.length === 1 ? '' : 's'} still unanswered by the store after ${chargesBound(s)} ms, ${what}: ${text}`));
  }
  return s.exit(code);
}
// the charges left, each with what the journal did with it -> {text,
// journaled: whether the journal said anything of them (it is open)}
function describe(left) {
  let notes = [];
  try { notes = journal.keepPending(left); } catch (e) { /* said without them */ }
  return {text: left.map((c, i) => `${c.id} (${c.tool}${notes[i] ? `; ${notes[i]}` : ''})`).join(', '), journaled: notes.some((n) => n)};
}

// Calls and charges settled (steps 2 and 3, no exit): a drain ch-local's
// daemon asked for is done (the session transport's onDrained)
function idle() {
  const s = state;
  return within(Promise.all([callsSettled(s), inFlight.settled(callsBound(s))]), callsBound(s))
    .then(() => pendingCharges.settled(chargesBound(s)));
}

function drainThenExit(code) {
  if (state.leaving != null) return state.leaving;
  const s = state;
  // (under way before any step runs: a step sees draining(), and one that
  // reaches here again joins this drain)
  let go = null;
  s.leaving = new Promise((resolve) => { go = resolve; });
  // (every step inside the chain, its first lines too: a throw anywhere --
  // a bound's lazy read -- ends in the catch, never leaves it draining)
  go(Promise.resolve().then(() => {
    say('W', `stopping: draining (the calls running, up to ${callsBound(s)} ms; then the charges being written, up to ${chargesBound(s)} ms)`);
    const steps = runAll(s.drains);
    return within(Promise.all([steps, callsSettled(s), inFlight.settled(callsBound(s))]), callsBound(s));
  })
    .then(() => {
      if (s.calls + inFlight.held() > 0) say('W', `stopping: ${stillRunning(s)} after ${callsBound(s)} ms: ended`);
      // (the charges read after the steps, one deadline for both, on a
      // monotonic clock: a charge a step lets through -- a job let finish --
      // is waited for too)
      const until = performance.now() + chargesBound(s);
      return within(runAll(s.after), chargesBound(s))
        .then(() => Promise.all([pendingCharges.settled(Math.max(0, until - performance.now())),
          s.writtenPause()]));
    })
    .then(() => exitWith(s, code))
    // (a drain that fails still exits, saying what it leaves -- the calls
    // still running and the charges not yet written: never left draining,
    // refusing every call, for ever)
    .catch((e) => {
      say('E', e);
      try { if (s.calls + inFlight.held() > 0) say('W', `stopping: ${stillRunning(s)}: ended`); } catch (_) { /* said what it could */ }
      try { return exitWith(s, code); } catch (e2) { say('E', e2); return s.exit(code); }
    }));
  return s.leaving;
}

// A signal: the first drains (or joins a drain already under way); a repeat
// inside REPEAT_MS joins it too (the same signal, forwarded); a later one
// exits at once, saying first, synchronously, what it leaves: the calls
// running and the charges not yet written (by the key's fingerprint and the
// tool, never the key or its meterId)
function signal(code) {
  const s = state;
  s.signals += 1;
  if (s.signals === 1) { s.firstSignalAt = s.now(); return drainThenExit(code); }
  if (s.firstSignalAt != null && s.now() - s.firstSignalAt < s.repeatMs) return s.leaving;
  const left = pendingCharges.list();
  let charges = 'no charge pending';
  if (left.length > 0) {
    const {text, journaled} = describe(left);
    charges = `${left.length} charge${left.length === 1 ? '' : 's'} not yet written, ${journaled ? 'each with what the billing journal kept (a charge not journaled is lost)' : 'lost'}: ${text}`;
  }
  s.write(`stopping at once on a second signal: ${stillRunning(s)}, ended; ${charges}\n`);
  return s.exit(code, 0);
}

module.exports = {
  holdCall, onDrain, afterCalls, drainThenExit, exitAfterCharges, idle, signal,
  draining: () => state.leaving != null,
  // the longest a stop takes with nothing left to drain -- no call running,
  // none cancelled and still running, the transports' steps done, as after
  // ch-local's own drain: the charges' wait and the written pause.
  // (under ch-local's kill grace, start.js SESSION_KILL_MS, 13 s. A SIGTERM
  // with calls still running waits for them first, up to callsMs)
  boundWithoutCalls: () => chargesBound(state) + WRITTEN_MS,
  // how long after its stop --hardened's launcher kills a server still
  // there (lib/hardened-launch.js forwardStops): the longest drain -- the
  // calls, then the charges, the written pause -- and a margin
  // (the calls' bound the longer of this process's requestTimeout and the
  // longest the settings tool may raise it to)
  killAfterMs: () => (state.callsMs != null ? state.callsMs : Math.max(Number(options.requestTimeout) || 0, SETTABLE_REQUEST_TIMEOUT_MS) + MARGIN_MS) +
    chargesBound(state) + WRITTEN_MS + SETTLE_MS + KILL_MARGIN_MS,
  calls: () => state.calls,
  // a test's: the state forgotten, with its own exit and bounds
  resetForTests: (o) => { state = fresh(o); pendingCharges.resetForTests(); }
};
