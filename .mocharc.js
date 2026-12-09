'use strict';
// Every mocha run's options (mocha finds this file in the repository's root).
// Windows runners under load have passed mocha's 2 s default on tests that
// had nothing slow in them (stdio 43's reload, local-kv 01's semantics):
// there the default is 10 s, for every run (CI's stdio and local-store jobs,
// npm test), never a bump test by test nor a workflow change. A test's own
// this.timeout() still wins. Every run also has a home of its own
// (private-home.js), last: root afterAll hooks run in the order they are
// registered, so its home is removed after stop-servers.js has stopped what
// a file leaked. Before it, root-auth-guard.js holds the run to what
// pinRootAuth() holds a file to: the repository root's auth.json as it was
// when the run began, once stop-servers.js has stopped what was left
// running. Pinned by test/validation/08-test-folders.js.
module.exports = {
  require: [
    'test/helpers/require-thread-flag.js',
    'test/helpers/port-guard.js',
    'test/helpers/stop-servers.js',
    'test/helpers/root-auth-guard.js',
    'test/helpers/private-home.js'
  ],
  ...(process.platform === 'win32' ? {timeout: 10000} : {})
};
