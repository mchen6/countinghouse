'use strict';
// The charges still being written: every charge from the moment its
// recordCall is issued (lib/countinghouse-interface.js, the one funnel every
// entry path bills through -- a tools/call, an invoke-action, a hop, a peer
// invoke, a job's run) until its store answers, whatever it answers. The
// shutdown waits for them (lib/shutdown.js), so a charge in flight when the
// runtime stops -- a Redis write not yet answered, a local-store update
// waiting on the store lock -- lands before the exit, never dropped.
//
// Each is held by its key's fingerprint (lib/key-fingerprint.js), never the
// key: what is still pending at the bound is said by that, and by its tool.
// It also holds the charge's meterId and cost, so the shutdown can keep a
// charge still pending at its bound in the billing journal
// (lib/metering/journal.js): the meterId is the ledger's own record name, a
// hash of the key (not the key, and no closure over it), held as the
// ledger already holds it. It is never said or logged -- it would confirm a
// guessed key -- only written to the journal, a file as private as the
// ledger.
// Main thread only: a worker records nothing (it has no provider).
const {keyFingerprint, meterId} = require('./key-fingerprint');

const held = new Map();   // token -> {id: the key's fingerprint, tool, meter: its meterId, cost}
const waiters = new Set();
let next = 0;

// a charge issued -> release(), once: when its store answers
// keep: false for a charge taken before its call runs, which a failed
// charge refuses (a stored result's read): never kept in the billing journal
function take(apiKey, tool, cost, keep = true) {
  next += 1;
  const token = next;
  held.set(token, {id: keyFingerprint(String(apiKey)), tool: String(tool), meter: meterId(String(apiKey)), cost, keep: keep !== false});
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.delete(token);
    if (held.size === 0) for (const w of Array.from(waiters)) w();
  };
}

// -> Promise of the charges still pending at maxMs ([] when all answered
// before it): [{id, tool, meter, cost}]
function settled(maxMs) {
  if (held.size === 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve(Array.from(held.values()));
    };
    const timer = setTimeout(done, Math.max(0, Math.min(Number(maxMs) || 0, 2147483647)));
    waiters.add(done);
  });
}

// the charges pending now, [{id, tool, meter, cost}] (a second signal's exit says them)
const list = () => Array.from(held.values());

module.exports = {take, settled, list, count: () => held.size, resetForTests: () => { held.clear(); for (const w of Array.from(waiters)) w(); }};
