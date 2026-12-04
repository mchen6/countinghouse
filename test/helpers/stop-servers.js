// Loaded by every mocha run (.mocharc.js): after the last test, every
// server test/helpers/sandbox-server.js started and nothing stopped is
// stopped. Its own exit-time stop runs only when mocha
// calls process.exit (--exit); CI's largest run has no --exit, and there a
// leaked server's pipes would keep the process, and the job, alive. Nothing
// is loaded for a run that never used the helper.
'use strict';
const HELPER = require.resolve('./sandbox-server');

exports.mochaHooks = {
  // (waits for each stopped server's exit, at most 5 s each: private-home.js, the next root hook, removes the run's
  // home after this)
  afterAll() {
    this.timeout(15000);
    const helper = require.cache[HELPER];
    if (helper != null && typeof helper.exports.stopAll === 'function') return helper.exports.stopAll();
    return undefined;
  }
};
