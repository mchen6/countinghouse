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
// SIGINT's stays 0. On Windows, Ctrl+Break (SIGBREAK) drains too, exit 0,
// and a console's close (SIGHUP there) begins a best-effort drain: Windows
// ends the process about ten seconds later whatever it does, so POST
// /shutdown is the clean stop there (docs/deployment.md). On POSIX SIGHUP
// keeps Node's default (the process ends, no drain): a listener would undo
// nohup's ignore, so a server started under nohup would stop with its
// terminal.
module.exports = {
  init: function() {
    // (no 'exit' listener: a process.exit() inside one ends the process at
    // once, and every 'exit' listener after it -- the store's last write --
    // would never run)
    process.on('SIGINT', () => require('./shutdown').signal(0));
    process.on('SIGTERM', () => require('./shutdown').signal(143));
    if (process.platform === 'win32') {
      process.on('SIGBREAK', () => require('./shutdown').signal(0));
      // (a console's close: Windows ends the process about ten seconds later
      // whatever it does, so this is a best-effort drain; no nohup to undo)
      process.on('SIGHUP', () => require('./shutdown').signal(129));
    }
  }
};
