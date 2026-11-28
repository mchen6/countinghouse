'use strict';
// What is left of the process-level hooks from when this server ran under
// PM2: exit on SIGINT. The rest is gone -- the 'ready' and heap-statistics
// messages --withPM2 sent to the parent process, and a listener that loaded,
// unloaded or restarted a module when the parent said so over IPC. Loading a
// module into a running server goes through the admin-gated HTTP routes or
// the countinghouse_load_module tool, both of which
// docs/cross-cutting-matrix.md accounts for.
//
// SIGTERM and SIGINT stop the runtime through its drain (lib/shutdown.js):
// the calls running answered and their charges written, then process.exit,
// so the 'exit' listeners run (lib/exit-sequence.js: the open usage calls
// ended, then the local store's flush). A second signal exits at once.
// SIGTERM's code is 143 (128 + 15), as a process the signal ended reports;
// SIGINT's stays 0.
module.exports = {
  init: function() {
    // (no 'exit' listener: a process.exit() inside one ends the process at
    // once, and every 'exit' listener after it -- the store's last write --
    // would never run)
    process.on('SIGINT', () => require('./shutdown').signal(0));
    process.on('SIGTERM', () => require('./shutdown').signal(143));
  }
};
