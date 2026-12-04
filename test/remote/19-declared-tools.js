// A remote names the tools it is used for (package.json countinghouse.remotes[].tools),
// and the runtime calls no other on it, so the remote's credential is used for those tools only. A tool not declared
// is refused before the remote hears of it, and before the call's billing identity, its token or any charge is
// looked at; the listing a module sees holds only the declared tools the remote
// serves.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {ROOT} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {startRemoteServer} = require('../helpers/remote-mcp-server');
require('../../lib/logger').createLogger();

const REMOTE = testPort(9803);
const KEY = 'remote-tools-key';
const TOKEN = ['ghp', '_', 'B'.repeat(36)].join('');
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-19'], {base: require('os').tmpdir()});

function probeWith(tools) {
  const dir = path.join(tmpDirs.mkdtemp('ch-remote-19-'), 'remote-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), dir, {recursive: true});
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${REMOTE}/mcp`;
  pkg.countinghouse.remotes[0].tools = tools;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  return dir;
}

describe('remote 19: a remote declares the tools it is used for, and the runtime calls no other on it', function() {
  this.timeout(60000);
  const cli = require('../../lib/cli-options');
  const registry = require('../../lib/remote');
  const credentials = require('../../lib/remote/credentials');
  let remote = null;
  let savedCredentials = null;
  before(async () => {
    savedCredentials = credentials.snapshot();
    cli.setOptions({workerThread: false, debug: true});
    const file = path.join(tmpDirs.mkdtemp('ch-remote-19a-'), 'remote-credentials.json');
    fs.writeFileSync(file, JSON.stringify({[`http://127.0.0.1:${REMOTE}`]: ['CH_TEST_REMOTE_TOKEN']}));
    credentials.configure(file);
    process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
    remote = await startRemoteServer(REMOTE);
    // (not_served: declared, but the remote serves no such tool)
    registry.register('tools-probe', probeWith(['echo_text', 'not_served']));
  });
  after(async () => {
    await registry.unregister('tools-probe');
    if (remote != null) await remote.close();
    cli.setOptions({workerThread: false});
    delete process.env.CH_TEST_REMOTE_TOKEN;
    credentials.restore(savedCredentials);
  });
  const call = (tool, meta = {billingKey: KEY}) => registry.callRemote('tools-probe', 'probe', tool, {a: 1}, meta);
  // (the charge hook watched: an undeclared tool never asks it, nor makes a usage record)
  const util = require('../../lib/countinghouse-util');
  let savedCi;
  const asked = [];
  before(() => { savedCi = util.ci; util.ci = {chargeable: (key, cb) => { asked.push(`chargeable ${key}`); cb(null); }, recordCall: (key, tool, cost, cb) => { asked.push(`recordCall ${tool}`); cb(null, {}); }}; });
  after(() => { util.ci = savedCi; });

  it('a declared tool is called on the remote, and its charge asked', async () => {
    const r = await call('echo_text');
    assert.ok(asked.length > 0, 'the charge hook is the one the call goes through');
    asked.length = 0;
    assert.ok(r != null && Array.isArray(r.content), JSON.stringify(r).slice(0, 200));
    assert.ok(remote.calls.includes('echo_text'));
  });

  it('a tool not declared is refused before the remote hears of it, and before identity, token or charge', async () => {
    const before = remote.calls.length;
    await assert.rejects(call('fails'), (e) => e.code === 'REMOTE_TOOL_UNDECLARED');
    // (no billing key, or a forged call token: the same refusal, so neither was looked at first)
    await assert.rejects(call('fails', {}), (e) => e.code === 'REMOTE_TOOL_UNDECLARED');
    await assert.rejects(call('fails', {workerId: 1, token: 'forged'}), (e) => e.code === 'REMOTE_TOOL_UNDECLARED');
    assert.strictEqual(remote.calls.length, before, 'the remote heard nothing');
    assert.deepStrictEqual(asked, [], 'no charge was asked, nor a call recorded');
    // (with a begun call id, as a real call has one: still no usage record -- #647's Fable high, M2)
    const remoteUsage = require('../../lib/remote/usage');
    const u = require('../../lib/usage').createUsage({usageDir: null});
    remoteUsage.setRecorder(u);
    try {
      const id = u.beginCall({tool: 'outer'});
      await assert.rejects(call('fails', {billingKey: KEY, usageCall: id}), (e) => e.code === 'REMOTE_TOOL_UNDECLARED');
      assert.deepStrictEqual(u.records().filter((r) => r.bytesIn !== undefined), []);
    } finally {
      remoteUsage.setRecorder(null);
    }
  });

  it('the refusal names the tool cut and cleaned, as any text a module supplies', async () => {
    // (the hidden characters first, as escapes: cleaned, then cut to 64)
    await assert.rejects(call(`\u202e\u200b${'x'.repeat(120)}`), (e) => e.code === 'REMOTE_TOOL_UNDECLARED'
      && e.message === `ctx.call refused: the remote declares no such tool in its "tools" (countinghouse.remotes, package.json): tools-probe's remote probe declares no tool "${'x'.repeat(64)}"`);
  });

  it('the listing holds the declared tools the remote serves, and only those; one it doesn\'t serve is simply absent', async () => {
    const l = await registry.listing('tools-probe', 'probe');
    assert.deepStrictEqual(l.tools.map((t) => t.name), ['echo_text']);
  });
  tmpDirs.hooks();
});
