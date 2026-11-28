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
//   3. Wait for the charges still being written (lib/pending-charges.js),
//      up to chargesMs: the local store's longest wait for its lock, and a
//      margin.
//   4. Exit. What is still running or pending at a bound is said -- a call
//      by its count, a charge by its key's meterId and its tool, never the
//      key -- and goes unbilled, as a store-down charge does.
// Every wait is bounded: a hung call or a stuck store never holds the exit
// past requestTimeout + UPDATE_WAIT_MS + two margins.
const LOG = require('./logger');
const options = require('./cli-options');
const pendingCharges = require('./pending-charges');
const inFlight = require('./mcp/in-flight');

// (said, never thrown: a bare process has no logger, and a stop never
// fails on its own words)
const say = (level, what) => {
  try { LOG[level](what); } catch (_) {
    try { process.stderr.write(`${what instanceof Error ? what.message : String(what)}\n`); } catch (__) { /* nowhere to say it */ }
  }
};

const MARGIN_MS = 1000;
// what the transports have written (a subscription's end, /shutdown's 202)
// leaves the process before it goes
const WRITTEN_MS = 100;

const fresh = (o = {}) => ({
  leaving: null,
  drains: [],
  calls: 0,
  waiters: new Set(),
  exit: (typeof(o.exit) === 'function') ? o.exit : (code) => process.exit(code),
  callsMs: o.callsMs,
  chargesMs: o.chargesMs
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

// a transport's step to stop taking work: fn() -> nothing, or a promise of
// what it waits for (bounded with the calls)
function onDrain(fn) {
  if (typeof(fn) === 'function') state.drains.push(fn);
}

// Step 3 and 4 alone: the charges, then the exit -> Promise (resolved after
// exit, which a test's exit returns from)
function exitAfterCharges(code, s = state) {
  return pendingCharges.settled(chargesBound(s)).then((left) => {
    if (left.length > 0) {
      say('E', new Error(`exit: ${left.length} charge${left.length === 1 ? '' : 's'} still unanswered by the store after ${chargesBound(s)} ms, unbilled if never written: ${left.map((c) => `${c.id} (${c.tool})`).join(', ')}`));
    }
    return s.exit(code);
  });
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
  say('W', `stopping: draining (the calls running, up to ${callsBound(s)} ms; then the charges being written, up to ${chargesBound(s)} ms)`);
  const steps = s.drains.map((fn) => {
    try { return fn(); } catch (e) { say('E', e); return undefined; }
  });
  s.leaving = within(Promise.all([...steps, callsSettled(s), inFlight.settled(callsBound(s))]), callsBound(s))
    .then(() => {
      const left = s.calls + inFlight.held();
      if (left > 0) say('W', `stopping: ${left} call${left === 1 ? '' : 's'} still running after ${callsBound(s)} ms: ended, unbilled`);
      return new Promise((resolve) => setTimeout(resolve, WRITTEN_MS));
    })
    .then(() => exitAfterCharges(code, s));
  return s.leaving;
}

// A signal: the first drains, a second exits at once
function signal(code) {
  if (state.leaving != null) return state.exit(code);
  return drainThenExit(code);
}

module.exports = {
  holdCall, onDrain, drainThenExit, exitAfterCharges, idle, signal,
  draining: () => state.leaving != null,
  calls: () => state.calls,
  // a test's: the state forgotten, with its own exit and bounds
  resetForTests: (o) => { state = fresh(o); pendingCharges.resetForTests(); }
};
