// stdio 56: a start whose top level throws, before it serves anything, ends
// non-zero with one line, so whoever started it (a shell, ch-local, the
// --hardened parent, which exits with its child's code) sees a failed start.
// Before, the throw reached the process's uncaughtException handler, which
// only logs: the start ended 0, --hardened's launcher too. A throw once
// the top level has run is still only logged, the server serving on
// (test/fixtures/toplevel-throw-preload.js makes both).
const assert = require('assert');
const path = require('path');
const {startServer, stopServer, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const PORT = testPort(9851);
const PRELOAD = ['-r', path.join(__dirname, '..', 'fixtures', 'toplevel-throw-preload.js')];

describe('stdio 56: a throw at the top level ends the start non-zero, with one line', function() {
  this.timeout(60000);
  let server = null;
  // (its whole group, ended or not: a first process that ended may have left
  // the server it relaunched running)
  afterEach(() => { if (server != null) stopServer(server); server = null; });

  // (an early lib and a late one: the whole of the top level, not one spot;
  // and once with the line's own cleaner, ./lib/module-text, failing too: the
  // same line, cleaned all the same)
  for (const [at, what] of [['./lib/local-profile', 'an early lib'], ['./lib/route-manager', 'a late lib'],
    ['./lib/route-manager,./lib/module-text', 'a late lib, and module-text in the answer']]) {
    it(`${what} failing at load ends the start with exit 1 and one cleaned line, no stack`, async () => {
      server = await startServer(PORT, ['--no-workerThread'],
        {nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: at}, expectExit: true, exitWithinMs: 30000});
      assert.strictEqual(server.exitCode, 1, server.output);
      const said = server.output.split('\n').filter((l) => l.includes('a test\'s failure'));
      // (the escape's ESC and the override each a space, and spaces run together: as module-text's moduleLine does)
      assert.deepStrictEqual(said, [`countinghouse could not start: a test's failure loading ${at.split(',')[0]} [2J here`], server.output);
      assert.ok(!server.output.includes('its second line'), server.output);
      assert.ok(!/[\u001b\u202e]/.test(server.output), JSON.stringify(server.output));
      assert.ok(!/^\s+at /m.test(server.output), server.output);
    });
  }

  // (--hardened: the first process relaunches the server and exits with its
  // code; route-manager loads only in the relaunched server, past the point
  // where the first process leaves its top level, so only the server throws,
  // and the launcher passes its exit 1 on: never 0, a start that worked)
  it('--hardened: the relaunched server failing at load ends the launcher with exit 1 and the one line', async () => {
    server = await startServer(PORT, ['--workerThread', '--hardened', '--moduleSandbox', 'enforce'],
      {nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: './lib/route-manager'}, expectExit: true, exitWithinMs: 30000});
    assert.strictEqual(server.exitCode, 1, server.output);
    const said = server.output.split('\n').filter((l) => l.includes('a test\'s failure'));
    assert.deepStrictEqual(said, ['countinghouse could not start: a test\'s failure loading ./lib/route-manager [2J here'], server.output);
    assert.ok(!/^\s+at /m.test(server.output), server.output);
  });

  it('a throw once the top level has run is logged, and the server serves on', async () => {
    server = await startServer(PORT, ['--no-workerThread'], {nodeArgs: PRELOAD, env: {CH_TEST_THROW_LATER: '1'}});
    await waitFor(() => server.output.includes('a test\'s failure after the top level'), 20000, 'the late throw logged',
      () => server.output.slice(-2000));
    assert.strictEqual(server.exitCode, null, server.output);
    const res = await fetch(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`).catch((e) => ({status: `error ${e.code || e.message}`}));
    assert.ok(typeof(res.status) === 'number', `still serving: ${res.status}`);
  });

  // (--hardened: the first process relaunches the server under --permission
  // and leaves its top level early, to wait for it; a throw in it after that
  // is logged too, never an exit that leaves the server it started running
  // alone)
  it('--hardened: a throw after the relaunch is logged in both processes, and the server serves on', async () => {
    server = await startServer(PORT, ['--workerThread', '--hardened', '--moduleSandbox', 'enforce'],
      {nodeArgs: PRELOAD, env: {CH_TEST_THROW_LATER: '1'}});
    for (const who of ['the first process', 'the relaunched server']) {
      await waitFor(() => server.output.includes(`a test's failure after the top level, in ${who}`), 20000, `the late throw logged in ${who}`,
        () => server.output.slice(-2000));
    }
    assert.strictEqual(server.exitCode, null, server.output);
    const res = await fetch(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`).catch((e) => ({status: `error ${e.code || e.message}`}));
    assert.ok(typeof(res.status) === 'number', `still serving: ${res.status}`);
  });
});
