// The remote client's own errors: its deadline, its size cap, the address
// check, a listing's bounds, a closed client. Each is marked in this process
// when it is made, and only a marked error is said as the runtime's own,
// with its code. A remoteCode property names the code for a reader, but it is
// never what decides: anyone can set a property on an error (a library on the
// way, a cause it wraps), and nobody outside this file can add to the mark.
// Main-only by reach: only lib/remote/client.js and fetch.js require it, and a
// module's worker never loads either (its remote calls go over its channel to
// main). In single-thread mode module code shares main's process: there the
// mark is only as private as the module sandbox keeps the runtime's files from
// a module's require.
'use strict';

const OWN = new WeakSet();

// -> an Error with message and remoteCode, marked as the runtime's own
const ownError = (message, code) => {
  const e = Object.assign(new Error(message), {remoteCode: code});
  OWN.add(e);
  return e;
};

const marked = (x) => x != null && typeof(x) === 'object' && OWN.has(x);
// -> the runtime's own error: e itself, or the error it wraps (its direct cause), when this process marked it; else null
const ownOf = (e) => (marked(e) ? e : (e != null && typeof(e) === 'object' && marked(e.cause)) ? e.cause : null);

module.exports = {ownError, ownOf};
