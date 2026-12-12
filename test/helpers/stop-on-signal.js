'use strict';
// A test process ended by a signal (timeout's SIGTERM, Ctrl-C's SIGINT, a
// closed terminal's SIGHUP) runs no 'exit' event and no mocha hook. A server a
// test spawned detached is a process group of its own, so the signal timeout
// sends its own group never reaches it either: without this, every such server
// outlived the run, holding its port and taking other runs' BullMQ jobs.
//
// One place for it: register(stop) adds a stop, a synchronous function that
// kills what its owner spawned (the sandbox-server helper's stopAll,
// test-env's startShell children). The first register installs one listener
// per signal for the whole process, however many files load the helpers (CI
// runs a folder in one mocha process). On a signal every stop runs, each in a
// try of its own so one that throws can't skip the rest; then our listeners
// are removed and the signal is raised again, so the process ends by that
// signal, its exit status the signal's, as it would have without us.
//
// Another listener for that signal (one someone else installed) owns what
// happens next, and the signal is not raised again: that would run it twice.
// Ours is put first (prependListener), so another runs after it, in the same
// emit, and sees ours already gone. That matters: the local store's handler
// (lib/store/json-file.js) raises the signal again only when it is the last
// listener left, so with ours still there after it, each left the end to the
// other and the process never ended. If the process outlives the signal (its
// other listener keeps it, as run-local does while its mocha ends), ours are
// put back after this emit, for the next one.
//
// Windows has no process groups and no SIGTERM or SIGHUP for a process to
// catch: only SIGINT (Ctrl-C) is listened for there, and each owner's stop
// uses its own Windows path (taskkill's tree kill).
const stops = new Set();
const SIGNALS = process.platform === 'win32' ? ['SIGINT'] : ['SIGTERM', 'SIGINT', 'SIGHUP'];
let installed = false;

function install() {
  if (installed) return;
  installed = true;
  for (const s of SIGNALS) process.prependListener(s, onSignal);
}

function onSignal(signal) {
  for (const stop of Array.from(stops)) {
    try { stop(); } catch (e) { /* the next stop still runs */ }
  }
  for (const s of SIGNALS) process.removeListener(s, onSignal);
  installed = false;
  if (process.listenerCount(signal) === 0) {
    process.kill(process.pid, signal);
  } else {
    setImmediate(install).unref();
  }
}

function register(stop) {
  if (typeof stop !== 'function') throw new TypeError('stop-on-signal: register takes a function');
  stops.add(stop);
  install();
  return stop;
}

function unregister(stop) {
  stops.delete(stop);
}

module.exports = {register, unregister, SIGNALS};
