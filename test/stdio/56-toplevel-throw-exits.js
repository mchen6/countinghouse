// stdio 56: a start whose top level throws, before it serves anything, ends
// non-zero with one line, so whoever started it (a shell, ch-local, the
// --hardened parent, which exits with its child's code) sees a failed start.
// Before, the throw reached the process's uncaughtException handler, which
// only logs: the start ended 0, --hardened's launcher too. A throw once
// the top level has run is still only logged, the server serving on
// (test/fixtures/toplevel-throw-preload.js makes both).
const assert = require('assert');
const {pinRootAuth} = require('../helpers/root-auth');
const {whenHardened} = require('../helpers/hardened-node');
const cwdTmp = require('../helpers/test-tmp').forFile(['ch-stdio56-cwd-']);
const path = require('path');
const net = require('net');
const {spawn} = require('child_process');
const {startServer, stopServer, waitFor, redisArgsFor, ROOT, track} = require('../helpers/sandbox-server');
const {startStdio} = require('../helpers/stdio-client');
const {testPort} = require('../helpers/test-env');

const PORT = testPort(9851);
const PRELOAD = ['-r', path.join(__dirname, '..', 'fixtures', 'toplevel-throw-preload.js')];

describe('stdio 56: a throw at the top level ends the start non-zero, with one line', function() {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-stdio56-cwd-'); });
  this.timeout(60000);
  let server = null;
  // (its whole group, ended or not: a first process that ended may have left
  // the server it relaunched running)
  afterEach(() => { if (server != null) stopServer(server); server = null; });

  // (an early lib and a late one: the whole of the top level, not one spot;
  // and once with the line's own cleaner, ./lib/module-text, failing too: the
  // same line, cleaned all the same)
  for (const [at, what] of [['./lib/local-profile', 'an early lib'], ['./lib/route-manager', 'a late lib'],
    ['./lib/route-manager,./lib/module-text', 'a late lib, and module-text in the answer'],
    // (one serve() loads, once the id index is built: still before anything
    // is served)
    ['./lib/countinghouse-device', 'a lib serve() loads']]) {
    it(`${what} failing at load ends the start with exit 1 and one cleaned line, no stack`, async () => {
      server = await startServer(PORT, ['--no-workerThread'],
        {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: at}, expectExit: true, exitWithinMs: 30000});
      assert.strictEqual(server.exitCode, 1, server.output);
      // (serve()'s: it had begun, its listen said, a top-level require can't pass)
      const listened = server.output.indexOf('countinghouse listen on');
      if (at === './lib/countinghouse-device') assert.ok(listened >= 0 && listened < server.output.indexOf('could not start'), server.output);
      const said = server.output.split('\n').filter((l) => l.includes('a test\'s failure'));
      // (the escape's ESC and the override each a space, and spaces run together: as module-text's moduleLine does)
      assert.deepStrictEqual(said, [`countinghouse could not start: a test's failure loading ${at.split(',')[0]} [2J here`], server.output);
      assert.ok(!server.output.includes('its second line'), server.output);
      assert.ok(!/[\u001b\u202e]/.test(server.output), JSON.stringify(server.output));
      assert.ok(!/^\s+at /m.test(server.output), server.output);
    });
  }

  // (a message past 500 characters is cut there, a surrogate pair never
  // split, by module-text and by the fallback alike)
  for (const [at, what] of [['./lib/route-manager', 'module-text'], ['./lib/route-manager,./lib/module-text', 'the fallback, module-text failing']]) {
    it(`a first line past 500 characters is cut at 500, a surrogate pair kept whole (${what})`, async () => {
      server = await startServer(PORT, ['--no-workerThread'],
        {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: at, CH_TEST_THROW_LONG: '1'}, expectExit: true, exitWithinMs: 30000});
      assert.strictEqual(server.exitCode, 1, server.output);
      const said = `a test's failure loading ./lib/route-manager `;
      const lines = server.output.split('\n').filter((l) => l.includes('a test\'s failure'));
      assert.deepStrictEqual(lines, [`countinghouse could not start: ${said}${'x'.repeat(499 - said.length)}`], server.output.slice(-1500));
    });
  }

  // (a value with no text to show: the line says so, never a throw inside
  // the handler, whose stack Node would print, exit 7)
  it('a thrown value with no text ends the start with exit 1 and a line that says so', async () => {
    server = await startServer(PORT, ['--no-workerThread'],
      {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: './lib/local-profile', CH_TEST_THROW_BARE: '1'}, expectExit: true, exitWithinMs: 30000});
    assert.strictEqual(server.exitCode, 1, server.output);
    assert.ok(server.output.split('\n').includes('countinghouse could not start: an error with no message'), server.output);
    assert.ok(!/^\s+at /m.test(server.output), server.output);
  });

  // (the fallback makes the characters module-text cleans spaces: the same
  // class, or a change to module-text's would pass the fallback by)
  it('the fallback cleans the class module-text cleans', () => {
    const {CONTROL_OR_BIDI_SOURCE} = require('../../lib/module-text');
    const source = require('fs').readFileSync(path.join(__dirname, '..', '..', 'framework.js'), 'utf8');
    assert.ok(source.includes(`said.replace(/${CONTROL_OR_BIDI_SOURCE}/g, ' ')`), CONTROL_OR_BIDI_SOURCE);
  });

  // (--hardened: the first process relaunches the server and exits with its
  // code; route-manager loads only in the relaunched server, past the point
  // where the first process leaves its top level, so only the server throws,
  // and the launcher passes its exit 1 on: never 0, a start that worked)
  whenHardened(it)('--hardened: the relaunched server failing at load ends the launcher with exit 1 and the one line', async () => {
    server = await startServer(PORT, ['--workerThread', '--hardened', '--moduleSandbox', 'enforce'],
      {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_AT: './lib/route-manager'}, expectExit: true, exitWithinMs: 30000});
    assert.strictEqual(server.exitCode, 1, server.output);
    const said = server.output.split('\n').filter((l) => l.includes('a test\'s failure'));
    assert.deepStrictEqual(said, ['countinghouse could not start: a test\'s failure loading ./lib/route-manager [2J here'], server.output);
    assert.ok(!/^\s+at /m.test(server.output), server.output);
  });

  // (--hardened: a throw in the first process once the server exists, before
  // it waits for it, ends the start, and the server with it: never a server
  // left running alone, its stops never passed on. A process group to watch
  // is POSIX's)
  whenHardened(it)('--hardened: a throw once the server was relaunched ends the launcher with exit 1, and the server with it', async function() {
    if (process.platform === 'win32') this.skip();
    server = await startServer(PORT, ['--workerThread', '--hardened', '--moduleSandbox', 'enforce'],
      {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_IN_SEND: '1'}, expectExit: true, exitWithinMs: 30000});
    assert.strictEqual(server.exitCode, 1, server.output);
    assert.ok(server.output.split('\n').includes('countinghouse could not start: a test\'s failure once the hand-over was written'), server.output);
    const gone = () => { try { process.kill(-server.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
    await waitFor(gone, 15000, 'the relaunched server ended with the launcher', () => server.output.slice(-2000));
  });

  it('a throw once the top level has run is logged, and the server serves on', async () => {
    server = await startServer(PORT, ['--no-workerThread'], {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_LATER: '1'}});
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
  whenHardened(it)('--hardened: a throw after the relaunch is logged in both processes, and the server serves on', async () => {
    server = await startServer(PORT, ['--workerThread', '--hardened', '--moduleSandbox', 'enforce'],
      {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_THROW_LATER: '1'}});
    for (const who of ['the first process', 'the relaunched server']) {
      await waitFor(() => server.output.includes(`a test's failure after the top level, in ${who}`), 20000, `the late throw logged in ${who}`,
        () => server.output.slice(-2000));
    }
    assert.strictEqual(server.exitCode, null, server.output);
    const res = await fetch(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`).catch((e) => ({status: `error ${e.code || e.message}`}));
    assert.ok(typeof(res.status) === 'number', `still serving: ${res.status}`);
  });

  // (a port that can't be bound is a failed start: nothing is served. Before,
  // its error came once the top level had run, to be logged: the start hung
  // with no port, or ended 0)
  it('a port already taken ends the start with exit 1 and one line', async () => {
    // (once the last case's server has let it go: bounded)
    const taken = net.createServer();
    const take = () => new Promise((resolve) => { taken.once('error', (e) => resolve(e.code)); taken.listen(PORT, '127.0.0.1', () => resolve('taken')); });
    let got = await take();
    for (let i = 0; i < 100 && got === 'EADDRINUSE'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      got = await take();
    }
    assert.strictEqual(got, 'taken');
    try {
      server = await startServer(PORT, ['--no-workerThread'], {cwd: serverCwd, expectExit: true, exitWithinMs: 30000});
      assert.strictEqual(server.exitCode, 1, server.output);
      assert.ok(server.output.split('\n').some((l) => /^countinghouse could not start: listen EADDRINUSE/.test(l)), server.output);
      assert.ok(!/^\s+at /m.test(server.output), server.output);
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  });

  // (the port's failure only while it is being bound: a server error once it
  // listens, as a failed accept is, is logged, and the server serves on)
  it('a server error once the port is bound is logged, and the server serves on', async () => {
    server = await startServer(PORT, ['--no-workerThread'], {cwd: serverCwd, nodeArgs: PRELOAD, env: {CH_TEST_SERVER_ERROR: '1'}});
    await waitFor(() => server.output.includes('a test\'s server error once listening'), 20000, 'the server error logged', () => server.output.slice(-2000));
    // (sent to couldNotStart, the line would be its one, the exit at once)
    assert.ok(!server.output.includes('could not start'), server.output);
    assert.strictEqual(server.exitCode, null, server.output);
    const res = await fetch(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`).catch((e) => ({status: `error ${e.code || e.message}`}));
    assert.ok(typeof(res.status) === 'number', `still serving: ${res.status}`);
  });

  // (loading modules is the modules': a throw there, even the synchronous
  // part --stdio runs inside serve(), is logged, and the built-ins are served
  // on, over HTTP and --stdio alike)
  it('a throw while modules load is logged, and the server serves on over HTTP', async () => {
    // (spawned here: with no module loaded, discovery never ends, so no
    // "ready" line comes for startServer to wait on; its own group, stopped
    // by afterEach as any other)
    // (the child's own exitCode, null while it runs)
    const child = spawn(process.execPath, PRELOAD.concat([path.join(ROOT, 'framework.js'), '--bindAddr', '127.0.0.1', '--port', String(PORT), '--no-workerThread'],
      redisArgsFor(['--no-workerThread'])),
      {cwd: serverCwd, env: Object.assign({}, process.env, {NODE_PATH: path.join(ROOT, 'lib'), CH_TEST_THROW_IN_LOAD: '1'}), stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    track(child, PORT);
    child.output = '';
    child.stdout.on('data', (c) => { child.output += c; });
    child.stderr.on('data', (c) => { child.output += c; });
    server = child;
    await waitFor(() => server.output.includes('a test\'s failure loading the modules') || server.exitCode != null, 30000, 'the load\'s throw logged',
      () => server.output.slice(-2000));
    assert.strictEqual(server.exitCode, null, server.output);
    assert.ok(!server.output.includes('could not start'), server.output);
    const res = await fetch(`http://127.0.0.1:${PORT}/.well-known/oauth-protected-resource`).catch((e) => ({status: `error ${e.code || e.message}`}));
    assert.ok(typeof(res.status) === 'number', `still serving: ${res.status}`);
  });

  it('a throw while modules load is logged, and the server serves its built-ins on over --stdio', async () => {
    const {INITIALIZE} = require('../helpers/stdio-client');
    const home = require('../helpers/test-tmp').mkdtemp('ch-stdio-56-');
    const io = startStdio(['--no-workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
      '--moduleDataPath', path.join(home, 'module_data')], {nodeArgs: PRELOAD, env: {CH_TEST_THROW_IN_LOAD: '1'}});
    try {
      const init = await io.request({...INITIALIZE, id: 1}, 30000);
      assert.ok(init.result != null, `${JSON.stringify(init)}; ${io.err.slice(-2000)}`);
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const list = await io.request({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}}, 30000);
      assert.ok(Array.isArray(list.result.tools) && list.result.tools.length > 0, JSON.stringify(list));
      assert.ok(io.err.includes('a test\'s failure loading the modules'), io.err.slice(-2000));
      assert.ok(!io.err.includes('could not start'), io.err.slice(-2000));
      assert.strictEqual(io.child.exitCode, null, io.err.slice(-2000));
    } finally {
      await io.stop();
      require('../helpers/test-tmp').remove(home);
    }
  });
  cwdTmp.hooks();
  rootPin.hooks();
});
