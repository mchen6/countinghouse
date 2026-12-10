// #170: a module's worker cannot make the main thread decode an arbitrary
// size. Every message to the main thread is an envelope of bounded bytes
// (lib/message-envelope.js); over --maxOutputBytes plus 64 KiB it is refused
// in the worker; the lockdown fixes MessagePort's methods at boot (PR-c), so
// MessagePort.prototype.postMessage cannot be replaced, and pins the
// worker's port besides (a pinned port is deaf to a patched prototype:
// module-loading 28, server-free); a violation's long
// target is cut, not lost; a file larger than one bridge call still writes
// (the patch splits it).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

const KEY = 'k';
const PORT = testPort(9739);

describe('sandbox 49: messages to the main thread are bounded (#170)', function() {
  this.timeout(120000);
  let server = null;
  let base = null;
  before(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-msg-bound-'));
    server = await startServer(PORT, ['--workerThread', '--moduleSandbox', 'enforce', '--debug', '--debugKey', KEY,
      '--maxOutputBytes', String(1024 * 1024), '--moduleDataPath', path.join(base, 'data'),
      '--loadModule', path.join(ROOT, 'test', 'fixtures', 'message-bound')]);
  });
  after(() => {
    stopServer(server);
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
  });
  const call = async (action, args) => toolOutput(await mcpCall(PORT, KEY, `message_bound_boundservice_${action.toLowerCase()}`, args || {}));

  it('a message over the cap is refused in the worker, MESSAGE_TOO_LARGE, and the worker carries on', async () => {
    const r = await call('big', {bytes: 2 * 1024 * 1024});
    assert.strictEqual(r.code, 'MESSAGE_TOO_LARGE', JSON.stringify(r));
    assert.doesNotMatch(server.output, /message bound: .*worker ended/, 'the main thread never had to end it');
    assert.strictEqual((await call('big', {bytes: 1000})).error, null, 'a small one still goes');
  });

  it('MessagePort.prototype.postMessage cannot be replaced (fixed at boot), and posting still works', async () => {
    const r = await call('patch');
    assert.deepStrictEqual([r.took, r.writable], [false, false], JSON.stringify(r));
    assert.strictEqual(r.captured, false, JSON.stringify(r));
    assert.strictEqual(r.after, 'ok');
  });

  it('a violation whose target is over the cap is still refused as a violation, and logged cut short', async () => {
    const r = await call('longPath');
    assert.notStrictEqual(r.code, 'MESSAGE_TOO_LARGE', JSON.stringify(r));
    assert.ok(r.refused, JSON.stringify(r));
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    if (process.platform !== 'win32') {
      await waitFor(() => /violation loadFile \/etc\/a+\.\.\. \(\d+ characters\)/.test(server.output), 10000, 'the cut violation line', () => server.output.slice(-2000));
    } else {
      // (on Windows the module resolves /etc/... on its own drive,
      // <V>:\etc\..., never the host's, named in the JSON log with its "\"
      // escaped)
      const m = await waitFor(() => /violation loadFile ([A-Z]):\\\\etc\\\\a+\.\.\. \(\d+ characters\)/.exec(server.output), 10000, 'the cut violation line',
        () => server.output.slice(-2000));
      assert.notStrictEqual(m[1], path.parse(process.cwd()).root[0].toUpperCase(), 'on the module\'s own drive, not the host\'s');
    }
  });

  // the review of #186, HIGH 1
  it('module code finds no port: not as its async resource at load, in its handler or in a reply\'s callback; not among the active handles; not in a hook\'s init; not through a replaced Array or WeakMap method', async () => {
    assert.deepStrictEqual(await call('scopes'), {atLoad: false, inHandler: false, inReply: false, handles: 0, hookSaw: false, hookThisIsHook: true, handedOver: false, scopeSawPort: false});
  });

  it('an uncaught error whose stack throws when read is logged as such, and the worker serves on', async () => {
    assert.strictEqual((await call('throwOdd')).ok, true);
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    await waitFor(() => /Uncaught exception in worker thread: \(an error whose stack could not be read\)/.test(server.output), 10000, 'the uncaught line',
      () => server.output.slice(-2000));
    assert.strictEqual((await call('big', {bytes: 10})).error, null);
  });

  it('a 17 MiB file, larger than one bridge call, still writes', async () => {
    const raw = await mcpCall(PORT, KEY, 'message_bound_boundservice_writebig', {});
    assert.strictEqual(toolOutput(raw) && toolOutput(raw).size, 17 * 1024 * 1024, JSON.stringify(raw).slice(0, 600));
  });
});
