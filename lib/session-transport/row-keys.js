'use strict';
// The optional keys a daemon's restore row may carry in its state, one list
// for lib/session-transport/restore.js (which checks them),
// lib/session-state.js (which tells them) and lib/control-channel.js's ready
// (which names them, as restoreReads). A daemon sends one only to a runtime
// that named it, saying so in its restore's tells.
// - tighteningsLost: the session was refused because a tightening of its
//   own could not be kept; it is refused again at its resume.
const LOST_MARK = 'tighteningsLost';
const READS = Object.freeze([LOST_MARK]);

module.exports = {LOST_MARK, READS};
