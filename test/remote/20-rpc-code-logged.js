'use strict';
// A remote's failed call is logged by what the runtime can say of it -- the
// code, the HTTP status, the origin and how many bytes of error text the
// remote wrote -- never by what the remote chose to write. A JSON-RPC
// error's code is a number the remote picks: JSON-RPC 2.0 reserves
// -32768..-32000 for its own and implementation-defined errors, and leaves
// every other integer to the application, so a code outside that range can
// carry anything, a numeric credential included. The log names a reserved
// code, and says only that the code was the server's own otherwise; an HTTP
// status is the status line's, and says itself.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {ROOT} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {startRemoteServer} = require('../helpers/remote-mcp-server');

const REMOTE = testPort(9865);
const TOKEN = `ghp_${'A'.repeat(36)}`;
const KEY = `remote-rpc-${require('crypto').randomBytes(6).toString('hex')}`;
// (a code the remote picks that could be a secret: 16 digits, built at run time)
// (16 digits, inside Number.MAX_SAFE_INTEGER: JSON carries it exactly)
const OWN_CODE = Number(`41${String(require('crypto').randomInt(1e12, 9e12))}1`);

const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-20'], {base: require('os').tmpdir()});
function probeAt(port) {
  const dir = path.join(tmpDirs.mkdtemp('ch-remote-20-'), 'remote-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), dir, {recursive: true});
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${port}/mcp`;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  return dir;
}

describe('remote 20: a remote\'s JSON-RPC error code is logged only when JSON-RPC reserves it', function() {
  this.timeout(60000);
  const cli = require('../../lib/cli-options');
  const registry = require('../../lib/remote');
  const credentials = require('../../lib/remote/credentials');
  const LOG = require('../../lib/logger');
  const CHUtil = require('../../lib/countinghouse-util');
  let remote = null;
  // (each change before() makes, undone in after(), last first)
  const undo = [];
  const logged = [];
  // (process-wide state set here and put back in after(): options, the
  // credentials allowance, the logger's lines)
  before(async () => {
    require('../../lib/logger').createLogger();
    const options = require('../helpers/options-scope').snapshot();
    undo.push(() => require('../helpers/options-scope').restore(options));
    const allowed = credentials.snapshot();
    undo.push(() => credentials.restore(allowed));
    cli.setOptions({workerThread: false, debug: true});
    const file = path.join(tmpDirs.mkdtemp('ch-remote-20a-'), 'remote-credentials.json');
    fs.writeFileSync(file, JSON.stringify({[`http://127.0.0.1:${REMOTE}`]: ['CH_TEST_REMOTE_TOKEN']}));
    credentials.configure(file);
    const token = process.env.CH_TEST_REMOTE_TOKEN;
    undo.push(() => { if (token === undefined) delete process.env.CH_TEST_REMOTE_TOKEN; else process.env.CH_TEST_REMOTE_TOKEN = token; });
    process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
    const I = LOG.I;
    undo.push(() => { LOG.I = I; });
    LOG.I = (line) => logged.push(String(line));
    // (a store that records every charge at once)
    const ci = CHUtil.ci;
    undo.push(() => { CHUtil.ci = ci; });
    CHUtil.ci = {recordCall: (key, tool, cost, cb) => cb(null, {})};
    remote = await startRemoteServer(REMOTE);
    undo.push(() => remote.close());
    registry.register('rpc-probe', probeAt(REMOTE));
    undo.push(() => registry.unregister('rpc-probe'));
  });
  // (every change undone, whatever before() reached, and whatever an undo throws)
  after(async () => {
    let first = null;
    while (undo.length > 0) {
      try { await undo.pop()(); } catch (e) { if (first == null) first = e; }
    }
    if (first != null) throw first;
  });

  // the call, failed as the remote answers in this mode, and the log line it
  // left: the one line naming the remote's failure
  const failedCall = async(mode) => {
    remote.setMode(mode);
    logged.length = 0;
    let err = null;
    await registry.callRemote('rpc-probe', 'probe', 'echo_text', {text: 'x'}, {billingKey: KEY}).catch((e) => { err = e; });
    remote.setMode('ok');
    assert.ok(err != null, `${mode}: the call failed`);
    const lines = logged.filter((l) => /bytes of its error text, not logged/.test(l));
    assert.strictEqual(lines.length, 1, `${mode}: ${err.code} ${err.message}: ${JSON.stringify(logged)}`);
    return {err, line: lines[0]};
  };

  it('a code the server chose, outside JSON-RPC\'s reserved range, is never logged; the line says the server chose it', async () => {
    for (const code of [OWN_CODE, -OWN_CODE, 401, 0, -31999, -32769]) {
      const {err, line} = await failedCall(`forgedcode:${code}`);
      assert.strictEqual(err.code, 'REMOTE_PROTOCOL', `${code}: ${err.code}`);
      // (the long codes' digits are nowhere in it; a short one's could be by
      // chance -- the address, the byte count)
      if (Math.abs(code) > 1e6) assert.ok(!line.includes(String(Math.abs(code))), `${code}: ${line}`);
      assert.ok(!/HTTP/.test(line), `${code}: ${line}`);
      assert.ok(/: REMOTE_PROTOCOL: a JSON-RPC error code the server chose from /.test(line), `${code}: ${line}`);
    }
  });

  it('a code JSON-RPC reserves is logged as a JSON-RPC code, never as an HTTP status', async () => {
    for (const code of [-32768, -32700, -32603, -32001, -32000]) {
      const {line} = await failedCall(`forgedcode:${code}`);
      assert.ok(line.includes(`: REMOTE_PROTOCOL: JSON-RPC error ${code} from `), `${code}: ${line}`);
      assert.ok(!/HTTP/.test(line), `${code}: ${line}`);
    }
  });

  it('an HTTP status is logged as one', async () => {
    const {err, line} = await failedCall('500');
    assert.strictEqual(err.code, 'REMOTE_SERVER_FAILED');
    assert.ok(line.includes(': REMOTE_SERVER_FAILED: HTTP 500 from '), line);
  });
  tmpDirs.hooks();
});
