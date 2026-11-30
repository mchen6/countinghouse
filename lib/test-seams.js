'use strict';
// Test-only seams, set by code: a test's preload (test/helpers/*.js, given
// to the server with node's --require) or a test in the same process sets a
// field; lib/ reads it, and the runtime reads no environment variable for
// it. An environment variable may only add refusals (CLAUDE.md), and an
// unload is a tightening, never refused, so a hook that keeps a module
// through its unload is not read from one. test/ is not in package.json's
// files: no preload of it ships. (A preload is code the operator runs, as
// NODE_OPTIONS=--require is: that is the operator's, not a flag of ours.)
// It requires nothing, so a preload that loads it changes no load order.
//
// unloadKeeps: a module name whose unload leaves it in the module map, as a
//   worker that never ends would (lib/modules-in-place.js unloadOne); null
//   for none.
module.exports = {unloadKeeps: null};
