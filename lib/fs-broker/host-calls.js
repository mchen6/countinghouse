'use strict';
// The file broker's operations on the host still under way, process-wide
// (the main thread's): each from when a bridge hands it to the broker until
// the broker's own operation settles, past the call's deadline too (a call
// answered ETIMEDOUT keeps running on the host). Read at the runtime's exit
// (lib/shutdown.js): one still under way may be a call blocked in the system
// (stuck in the kernel on a network volume that never answers: the
// broker's opens are non-blocking, so a FIFO or a device never holds one),
// which the process's exit would wait for.
let running = 0;

// one begun -> its end(), once
function begun() {
  running += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    running -= 1;
  };
}

module.exports = {begun, running: () => running};
