'use strict';
// A preload for a test's server (node --require, startStdio's nodeArgs): the
// module named by CH_TEST_UNLOAD_KEEPS stays in the module map through its
// unload, as a worker that never ends would (lib/test-seams.js unloadKeeps).
// The runtime reads no environment variable for this; only this test file,
// which never ships, turns the variable into the seam.
const name = process.env.CH_TEST_UNLOAD_KEEPS;
if (typeof(name) === 'string' && name !== '') require('../../lib/test-seams').unloadKeeps = name;
