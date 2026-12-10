// A module's stdout and stderr, and its worker's own log, reach the operator
// bounded (the review of #186). Under audit and enforce the module writes to
// runtime-owned streams (lib/worker-stdio.js), never to Node's own, which
// hold its port to the main thread; what it writes crosses as messages, and
// the main thread cuts lines at 8 KiB, strips control characters and keeps
// 256 KiB a minute per stream, saying once a minute what it dropped
// (lib/worker-output.js). The worker's own log crosses as 'log' records
// under a budget of their own, in every mode; under off the module's output
// is left as it was.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

const KEY = 'k';
const PORT = testPort(9790);
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'stdout-flood');

// The server's main thread's CPU time, in ms: Linux only (/proc); null
// elsewhere, where the bound on what is written is still checked
const mainCpu = (pid) => {
  if (process.platform !== 'linux') return null;
  const st = fs.readFileSync(`/proc/${pid}/task/${pid}/stat`, 'utf8');
  const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
  return (Number(f[11]) + Number(f[12])) * 10;
};
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const mode of ['enforce', 'audit']) {
  describe(`sandbox 50: a module's output, bounded (--moduleSandbox ${mode})`, function() {
    this.timeout(180000);
    let server = null;
    let base = null;
    const call = async (action, args) => toolOutput(await mcpCall(PORT, KEY, `stdout_flood_outservice_${action.toLowerCase()}`, args || {}));
    const lines = () => server.output.split('\n');

    before(async () => {
      base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-module-stdio-'));
      server = await startServer(PORT, ['--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', KEY,
        '--moduleDataPath', path.join(base, 'data'), '--loadModule', FIXTURE]);
    });
    after(() => {
      stopServer(server);
      if (base != null) fs.rmSync(base, {recursive: true, force: true});
    });

    it('module code finds neither Node\'s own stdio streams nor a port, by any route the review named', async () => {
      assert.deepStrictEqual((await call('routes')).found, []);
      // _rawDebug went through the module's stderr: named, its escape gone
      // (its stdout and the answer have no order: the log is waited for, with a bound)
      await waitFor(() => lines().some((l) => l === 'stdout-flood: stdout-flood raw [31mdebug[0m'), 10000, 'the raw debug line', () => server.output.slice(-2000));
    });

    it('each line is named, cut at 8 KiB and stripped of control characters; \\t is kept', async () => {
      await call('say');
      // (its stdout and the answer have no order: the log is waited for, with a bound)
      await waitFor(() => lines().includes('stdout-flood: stdout-flood says [31mred[0m on stdout'), 10000, 'the stdout line', () => server.output.slice(-2000));
      await waitFor(() => lines().includes('stdout-flood: stdout-flood says ]0;title on stderr'), 10000, 'the stderr line', () => server.output.slice(-2000));
      const long = await waitFor(() => lines().find((l) => l.startsWith('stdout-flood: LLLL')), 10000, 'the long line', () => server.output.slice(-2000));
      assert.ok(long != null && long.endsWith('…') && Buffer.byteLength(long) <= 8 * 1024 + 'stdout-flood: '.length, String(long && long.length));
      assert.ok(!/\x1b|\x07/.test(server.output), 'no escape reached the log');
    });

    // (the main thread's CPU is read from /proc: Linux only, said as pending elsewhere)
    if (process.platform !== 'linux') it('10 MB to stdout: the main thread\'s CPU stays bounded (Linux only: read from /proc)');
    it('10 MB to stdout: at most 256 KiB is written, and one line says what was dropped; on Linux the main thread\'s CPU stays bounded', async () => {
      const before = mainCpu(server.pid);
      await call('flood', {mb: 10});
      await settle(1000);
      const after = mainCpu(server.pid);
      if (before != null && after != null) assert.ok(after - before < 1000, `main thread CPU ${after - before} ms`);
      const written = lines().filter((l) => l.startsWith('stdout-flood: xxxx')).reduce((n, l) => n + Buffer.byteLength(l), 0);
      assert.ok(written <= 256 * 1024 + 4096, `${written} bytes written`);
      // the worker reports what it dropped within a second; the main thread
      // says it at the end of the minute, or when the worker ends
      await settle(1000);
      assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'stdout-flood'})).status, 200);
      // (its stdout and the answer have no order: the line is waited for, with
      // a bound; then a second one would come within the next second)
      const dropLines = () => lines().filter((l) => /^stdout-flood: \d+ bytes of stdout dropped$/.test(l));
      await waitFor(() => dropLines().length >= 1, 10000, 'the dropped line', () => server.output.slice(-2000));
      await settle(1000);
      const drops = dropLines();
      assert.strictEqual(drops.length, 1, drops.join('\n'));
      // counted as written: each dropped line at its 8 KiB cut, prefix and newline
      assert.ok(Number(drops[0].match(/(\d+) bytes/)[1]) > 1000000, drops[0]);
    });

    it('a million empty lines write at most 256 KiB, prefix and newline counted (the review of #190)', async () => {
      // a module of its own again: the flood's budget is spent
      assert.strictEqual((await post(PORT, KEY, '/load-module', {path: FIXTURE})).status, 200);
      await waitFor(async () => {
        try { return (await mcpCall(PORT, KEY, 'stdout_flood_outservice_say', {})).structuredContent != null; } catch (e) { return false; }
      }, 60000, 'stdout-flood back');
      const mark = server.output.length;
      await call('emptyFlood', {n: 1000000});
      await settle(1500);
      const written = server.output.slice(mark).split('\n').filter((l) => l === 'stdout-flood: ').length;
      assert.ok(written * Buffer.byteLength('stdout-flood: \n') <= 256 * 1024, `${written} empty lines written`);
      assert.ok(written > 1000, `${written} empty lines written`);
    });
  });
}

describe('sandbox 50: the worker\'s own log, bounded in every mode (--moduleSandbox off)', function() {
  this.timeout(180000);
  let server = null;
  let base = null;
  before(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-module-stdio-'));
    server = await startServer(PORT, ['--workerThread', '--moduleSandbox', 'off', '--debug', '--debugKey', KEY,
      '--moduleDataPath', path.join(base, 'data'), '--loadModule', FIXTURE]);
  });
  after(() => {
    stopServer(server);
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
  });

  it('records past 1 MiB a minute are dropped and counted in one line; each is named by the main thread', async () => {
    const r = toolOutput(await mcpCall(PORT, KEY, 'stdout_flood_outservice_logflood', {n: 400}));
    assert.strictEqual(r.reached, true);
    // (its stdout and the answer have no order: past 100 is waited for, with
    // a bound; then the rest come within the next 500 ms)
    const logRecords = () => server.output.split('\n').filter((l) => l.includes('stdout-flood log '));
    await waitFor(() => logRecords().length > 100, 10000, 'past 100 records', () => `${logRecords().length} records`);
    await settle(500);
    const records = logRecords();
    assert.ok(records.length > 100 && records.length < 400, `${records.length} records written`);
    assert.ok(records.every((l) => JSON.parse(l).module === 'stdout-flood'), records[0]);
    assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'stdout-flood'})).status, 200);
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    await waitFor(() => /stdout-flood: \d+ log records \(\d+ bytes\) dropped/.test(server.output), 10000, 'the dropped line', () => server.output.slice(-2000));
  });
});
