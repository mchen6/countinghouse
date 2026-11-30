'use strict';
// The in-flight registry (MCP completeness M19, spec section 13): each
// cancellable request while it runs (a module tool's tools/call, and a
// task-augmented one until its task's id is sent; resources/read joins once
// M6's handler and this meet), by its transport's scope and its request id,
// so a notifications/cancelled can find it.
//   scope: 'stdio' (the process's one connection) or a shared runtime's
//          session id. HTTP registers nothing: there the POST's own close is
//          the signal, and the connection is the request.
//   register(scope, id, cancel) -> unregister(): called when the request
//          answers; it removes only its own entry (a newer request that
//          reused the id keeps its own).
//   cancel(scope, id) -> true when a request was found: its cancel runs
//          once and its entry goes. An unknown id, a finished request or
//          another scope's request is ignored, as the spec has it: one Map
//          lookup, nothing kept, so a flood of notices costs that and no more.
// The registry holds only calls in flight, which the rate limit and the
// request timeout already bound.
const LOG = require('../logger');

const entries = new Map();   // key -> {cancel}

// a JSON-RPC request id is a string or a number; anything else names nothing
const keyOf = (scope, id) => {
  if (typeof(scope) !== 'string' || scope === '') return null;
  if (typeof(id) === 'string') return `${scope}\u0000s:${id}`;
  if (typeof(id) === 'number' && Number.isFinite(id)) return `${scope}\u0000n:${id}`;
  return null;
};

function register(scope, id, cancel) {
  const key = keyOf(scope, id);
  if (key == null || typeof(cancel) !== 'function') return () => {};
  const entry = {cancel};
  entries.set(key, entry);
  return () => { if (entries.get(key) === entry) entries.delete(key); };
}

// Every call of one scope (a session refused: lib/sessions.js), each told
// why (its registration's cancel(why)). -> how many
function cancelScope(scope, why) {
  if (typeof(scope) !== 'string' || scope === '') return 0;
  const prefix = `${scope}\u0000`;
  const keys = [];
  for (const key of entries.keys()) if (key.startsWith(prefix)) keys.push(key);
  for (const key of keys) {
    const entry = entries.get(key);
    entries.delete(key);
    try { entry.cancel(why); } catch (e) { try { LOG.E(e); } catch (_) { /* a bare process: no logger */ } }
  }
  return keys.length;
}

function cancel(scope, id) {
  const key = keyOf(scope, id);
  if (key == null) return false;
  const entry = entries.get(key);
  if (entry == null) return false;
  entries.delete(key);
  try {
    entry.cancel();
  } catch (e) {
    try { LOG.E(e); } catch (_) { /* a bare process: no logger */ }
  }
  return true;
}

// Calls cancelled but still running (the review of #314): the client's slot
// is freed at the cancel, but a cancelled handler that runs to its end is
// billed then, so the process waits for it before it exits or reports a
// drain done. hold() -> release (once), taken at the cancel and released when
// the call ends; settled(maxMs) resolves once none is held, or after maxMs
// (the request timeout bounds a call anyway).
let held = 0;
const waiters = new Set();
function hold() {
  held += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held -= 1;
    if (held === 0) for (const w of [...waiters]) w();
  };
}
function settled(maxMs) {
  if (held === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, Math.max(0, Math.min(Number(maxMs) || 0, 2147483647)));
    if (typeof(timer.unref) === 'function') timer.unref();
    function done() {
      clearTimeout(timer);
      waiters.delete(done);
      resolve();
    }
    waiters.add(done);
  });
}

module.exports = {register, cancel, cancelScope, hold, settled, held: () => held, size: () => entries.size, clear: () => entries.clear()};
