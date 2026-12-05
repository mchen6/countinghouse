// RC1-min plan step 4 (spec section 5): the remote's tools/list, taken at
// load and recorded with a hash that the load log and the permission
// note carry; it refuses nothing, and a listing that failed at load is
// tried once at the first call, which goes ahead either way.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const {startRemoteServer, DEEP_RAW} = require('../helpers/remote-mcp-server');
require('../../lib/logger').createLogger();

const REMOTE = testPort(9722);
const SERVER = testPort(9723);
const KEY = 'remote-listing-key';
const TOKEN = `ghp_${'A'.repeat(36)}`;

// remote-probe, copied with its url at this file's port, and declaring one tool the remote does not serve until a
// test adds it (added_later)
function probeAt(port) {
  const dir = path.join(tmpDirs.mkdtemp('ch-remote-06-'), 'remote-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), dir, {recursive: true});
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${port}/mcp`;
  pkg.countinghouse.remotes[0].tools = ['echo_text', 'fails', 'slow', 'added_later'];
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  return dir;
}
const allowanceFileFor = (variables) => {
  const file = path.join(tmpDirs.mkdtemp('ch-remote-06a-'), 'remote-credentials.json');
  fs.writeFileSync(file, JSON.stringify({[`http://127.0.0.1:${REMOTE}`]: variables}));
  return file;
};
const allowanceFile = () => allowanceFileFor(['CH_TEST_REMOTE_TOKEN']);

// this file's temporary trees, in os.tmpdir() (a module a runtime loads
// stays outside the runtime's tree) and removed (test/helpers/test-tmp.js
// forFile); nothing left there
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-06'], {base: require('os').tmpdir()});

describe('remote 06: tools/list at load, in the registry', function() {
  this.timeout(60000);
  const cli = require('../../lib/cli-options');
  const registry = require('../../lib/remote');
  const credentials = require('../../lib/remote/credentials');
  const PROBE = probeAt(REMOTE);
  let remote = null;
  before(() => {
    cli.setOptions({workerThread: false, debug: true});
    credentials.configure(allowanceFile());
    process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
  });
  after(() => { cli.setOptions({workerThread: false}); delete process.env.CH_TEST_REMOTE_TOKEN; });
  afterEach(async () => {
    await registry.unregister('listing-probe');
    if (remote != null) await remote.close();
    remote = null;
  });

  it('the listing is recorded with a hash that is stable across loads', async () => {
    remote = await startRemoteServer(REMOTE);
    registry.register('listing-probe', PROBE);
    const first = await registry.listing('listing-probe', 'probe');
    assert.ok(first != null, 'listed at load');
    // (the declared tools the remote serves, and only those: its four others are absent, as is added_later, not served yet)
    assert.deepStrictEqual(first.tools.map((t) => t.name), ['echo_text', 'fails', 'slow']);
    assert.match(first.sha256, /^[0-9a-f]{16}$/);
    registry.register('listing-probe', PROBE);
    assert.strictEqual((await registry.listing('listing-probe', 'probe')).sha256, first.sha256);
  });

  // (fail closed, both arms: a registered remote whose tools are not a list -- which no load makes, parseRemotes refuses
  // it -- is listed nothing and called for nothing. Pinned through a fresh copy of the registry whose parse yields one,
  // with no credential, so the call reaches the tool check itself)
  it('a remote registered with no tool list is listed nothing and refused every call', async () => {
    remote = await startRemoteServer(REMOTE);
    const declPath = require.resolve('../../lib/remote/declaration');
    const idxPath = require.resolve('../../lib/remote');
    const realDecl = require.cache[declPath].exports;
    const realIdx = require.cache[idxPath];
    let fresh;
    delete require.cache[idxPath];
    require.cache[declPath].exports = {...realDecl, parseRemotes: (...a) => {
      const p = realDecl.parseRemotes(...a);
      for (const r of p.remotes) { r.tools = null; r.credential = null; }
      return p;
    }};
    try {
      fresh = require(idxPath);
    } finally {
      require.cache[declPath].exports = realDecl;
      if (realIdx != null) require.cache[idxPath] = realIdx; else delete require.cache[idxPath];
    }
    try {
      fresh.register('listing-null', PROBE);
      const listed = await fresh.listing('listing-null', 'probe');
      assert.ok(listed != null, 'listed at load');
      assert.deepStrictEqual(listed.tools, [], 'no list: none of the remote\'s tools');
      await assert.rejects(fresh.callRemote('listing-null', 'probe', 'echo_text', {}, {billingKey: KEY}), (e) => e.code === 'REMOTE_TOOL_UNDECLARED');
    } finally {
      await fresh.unregister('listing-null');
    }
  });

  it('a declared tool missing from the list is called all the same', async () => {
    remote = await startRemoteServer(REMOTE);
    registry.register('listing-probe', PROBE);
    await registry.listing('listing-probe', 'probe');
    remote.extraTools.push('added_later');
    const r = await registry.callRemote('listing-probe', 'probe', 'added_later', {}, {billingKey: KEY});
    assert.deepStrictEqual(r, {content: [{type: 'text', text: 'no tool added_later'}], isError: true}, 'the server\'s own answer');
  });

  it('a failed listing does not refuse the load, is tried once at the first call, and the call goes ahead', async () => {
    const registered = registry.register('listing-probe', PROBE);   // nothing listens yet
    assert.deepStrictEqual(registered.problems, []);
    assert.strictEqual(await registry.listing('listing-probe', 'probe'), null);
    remote = await startRemoteServer(REMOTE);
    const r = await registry.callRemote('listing-probe', 'probe', 'echo_text', {n: 1}, {billingKey: KEY});
    assert.deepStrictEqual(r, {content: [{type: 'text', text: '{"n":1}'}]});
    assert.ok((await registry.listing('listing-probe', 'probe')) != null, 'listed at the first call');
    const listings = remote.headers.length;
    await registry.callRemote('listing-probe', 'probe', 'echo_text', {n: 2}, {billingKey: KEY});
    assert.strictEqual(remote.headers.length - listings, 1, 'no listing at the second call');
  });

  // (the code alone left an operator unable to tell a bound the runtime holds the listing to from a remote that
  // answered garbage: the load line says the runtime's own message)
  it('a failed listing\'s load line says why, in the runtime\'s words', async () => {
    remote = await startRemoteServer(REMOTE);
    remote.listed = [{name: 'echo_text', inputSchema: {type: 'string'}}];
    const LOG = require('../../lib/logger');
    const lines = [];
    const savedI = LOG.I;
    LOG.I = (line) => { lines.push(String(line)); savedI(line); };
    try {
      registry.register('listing-probe', PROBE);
      assert.strictEqual(await registry.listing('listing-probe', 'probe'), null);
    } finally {
      LOG.I = savedI;
    }
    const failed = lines.filter((l) => l.includes('tools/list failed'));
    assert.strictEqual(failed.length, 1, lines.join('\n'));
    assert.ok(failed[0].includes('tools/list failed (REMOTE_PROTOCOL: ') && failed[0].includes('needs a string name and an inputSchema of type object')
      && failed[0].endsWith('); one attempt at the first call'), failed[0]);
  });

  // (every rule a listing can fail says which on the load line: a schema nested past the bound, with a credential or
  // none, and two keys that clean to one; never a stack overflow's words)
  const failedLine = async (listed, {credential = true, mode = null} = {}) => {
    remote = await startRemoteServer(REMOTE);
    remote.listed = listed;
    if (mode != null) remote.setMode(mode);
    const LOG = require('../../lib/logger');
    const lines = [];
    const savedI = LOG.I;
    LOG.I = (line) => { lines.push(String(line)); savedI(line); };
    if (!credential) delete process.env.CH_TEST_REMOTE_TOKEN;
    try {
      registry.register('listing-probe', PROBE);
      assert.strictEqual(await registry.listing('listing-probe', 'probe'), null, 'not listed');
    } finally {
      LOG.I = savedI;
      process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
    }
    const failed = lines.filter((l) => l.includes('tools/list failed'));
    assert.strictEqual(failed.length, 1, lines.join('\n'));
    return failed[0];
  };
  const nested = (levels) => {
    let v = {type: 'object'};
    for (let i = 0; i < levels; i++) v = {type: 'object', properties: {a: v}};
    return v;
  };
  for (const credential of [true, false]) {
    for (const levels of [200, 1500]) {
      it(`a schema nested ${levels} levels fails the listing, said as the bound (${credential ? 'a credential' : 'none'})`, async () => {
        const line = await failedLine([{name: 'echo_text', inputSchema: nested(levels)}], {credential});
        assert.ok(line.includes('tools/list failed (REMOTE_PROTOCOL: ') && line.includes('nested deeper than 256 levels')
          && !line.includes('call stack'), line);
      });
    }
  }
  // (a schema nested far past any stack, written raw: the depth bound reads it first, by a stack of its own, before
  // JSON.stringify or the cleaning, which recurse)
  for (const credential of [true, false]) {
    it(`a schema nested ${DEEP_RAW} levels fails the listing as the depth bound (${credential ? 'a credential' : 'none'})`, async () => {
      const line = await failedLine(null, {credential, mode: 'deeprawlist'});
      assert.ok(line.includes('tools/list failed (REMOTE_PROTOCOL: ') && line.includes('nested deeper than 256 levels')
        && !line.includes('call stack'), line);
    });
  }
  it('two keys that clean to one fail the listing, said as that, of the listing', async () => {
    const line = await failedLine([{name: 'echo_text', inputSchema: {type: 'object', properties: {[`x${TOKEN}`]: {}, 'x<credential>': {}}}}]);
    assert.ok(line.includes('tools/list failed (REMOTE_PROTOCOL: ') && line.includes('the listing names the credential in two keys') && !line.includes(TOKEN), line);
  });

  // Reviewer, 2026-11-11: allowed but unset, the remote is disabled for
  // calls, and the listing runs without a credential; a disallowed one is
  // not contacted at all.
  it('an allowed variable unset at load: listed without a credential, calls REMOTE_CREDENTIAL_MISSING', async () => {
    remote = await startRemoteServer(REMOTE);
    delete process.env.CH_TEST_REMOTE_TOKEN;
    try {
      registry.register('listing-probe', PROBE);
      assert.ok((await registry.listing('listing-probe', 'probe')) != null, 'listed');
      assert.ok(remote.headers.length > 0 && remote.headers.every((h) => h.authorization === undefined), 'with no credential');
      const code = await registry.callRemote('listing-probe', 'probe', 'echo_text', {}, {billingKey: KEY}).then(() => 'resolved', (e) => e.code);
      assert.strictEqual(code, 'REMOTE_CREDENTIAL_MISSING');
    } finally {
      process.env.CH_TEST_REMOTE_TOKEN = TOKEN;
    }
  });

  it('a variable the allowance does not name: not contacted at all', async () => {
    remote = await startRemoteServer(REMOTE);
    credentials.configure(allowanceFileFor(['OTHER_VARIABLE']));
    try {
      registry.register('listing-probe', PROBE);
      assert.strictEqual(await registry.listing('listing-probe', 'probe'), null);
      assert.strictEqual(remote.headers.length, 0);
    } finally {
      credentials.configure(allowanceFile());
    }
  });

  it('when the listing fails at the call too, the call still goes out and fails on its own', async () => {
    registry.register('listing-probe', PROBE);
    await registry.listing('listing-probe', 'probe');
    const code = await registry.callRemote('listing-probe', 'probe', 'echo_text', {}, {billingKey: KEY}).then(() => 'resolved', (e) => e.code);
    assert.strictEqual(code, 'REMOTE_UNREACHABLE');
  });
  tmpDirs.hooks();
});

// (the reviewer, A-redact: the load line names the remote's tools, so a
// user can see what a token is used with -- cleaned like any text a module
// supplies, as a JSON list that a name can't break or forge, bounded)
describe('remote 06: the load line\'s tool names', () => {
  const {toolNamesText, NAMES_SHOWN, NAME_MAX} = require('../../lib/remote');
  it('lists the names as one JSON list, each cleaned and cut, the first NAMES_SHOWN of them, then how many more', () => {
    const names = ['actions_list', 'get\nfake line: module remote: x', 'b\u0007\u202Eell', 'x'.repeat(500), ...Array.from({length: 80}, (_, i) => `t${String(i).padStart(2, '0')}`)];
    const text = toolNamesText(names);
    assert.ok(!/[\n\r]/.test(text), 'one line');
    const m = /^names (\[.*\])(?: \(\+(\d+) more\))?(?: \((\d+) cleaned\))?$/.exec(text);
    assert.ok(m != null, text.slice(0, 200));
    const shown = JSON.parse(m[1]);
    assert.strictEqual(shown.length, NAMES_SHOWN);
    assert.strictEqual(Number(m[2]), names.length - NAMES_SHOWN);
    assert.ok(shown.every((n) => typeof n === 'string' && n.length <= NAME_MAX && !/[\u0000-\u001f\u007f\u202e]/.test(n)), JSON.stringify(shown.slice(0, 4)));
    assert.strictEqual(shown[0], 'actions_list');
    assert.strictEqual(Number(m[3]), 3, 'three names were changed by cleaning or the cut');
    assert.strictEqual(toolNamesText([]), 'names []');
    assert.strictEqual(toolNamesText(['a', 'b']), 'names ["a","b"]');
    // (the medium: every hidden class, a quote-heavy list held to one
    // budget, a credential scrubbed out, a cleaned name counted)
    const hidden = toolNamesText(['a\u2028b', 'c\u0085d', 'e\u2066f', 'g\u200bh', 'i\u{E0041}j', 'ok']);
    assert.ok(!/[\u2028\u2029\u0085\u2066-\u2069\u200b\u{E0041}]/u.test(hidden), hidden);
    assert.match(hidden, / \(5 cleaned\)$/);
    const heavy = toolNamesText(Array.from({length: 100}, (_, i) => '"\\'.repeat(64) + i));
    assert.ok(heavy.length <= 4096 + 40, String(heavy.length));
    assert.match(heavy, /\(\+\d+ more\)/);
    const secret = ['s3cr3t', 'Value', String(Date.now())].join('');
    const scrubbed = toolNamesText([`get_${secret}`], (t) => t.split(secret).join('<credential>'));
    assert.ok(!scrubbed.includes(secret), scrubbed);
    assert.match(scrubbed, /get_<credential>/);
  });
});

describe('remote 06: the load log', function() {
  this.timeout(120000);
  let remote = null;
  let server = null;
  before(async () => {
    remote = await startRemoteServer(REMOTE);
    server = await startServer(SERVER, ['--debug', '--debugKey', KEY, '--workerThread', '--remoteCredentials', allowanceFile(),
      '--loadModule', probeAt(REMOTE)], {env: {CH_TEST_REMOTE_TOKEN: TOKEN}});
  });
  after(async () => { await stopServer(server); await remote.close(); });

  it('the load logs the credential\'s origin, the number of tools and their hash', async () => {
    await mcpCall(SERVER, KEY, 'remote_probe_probeservice_calltool', {tool: 'echo_text', args: {}}).then(toolOutput);
    assert.ok(server.output.includes(`remote probe: sends CH_TEST_REMOTE_TOKEN to http://127.0.0.1:${REMOTE}`), server.output.slice(-2000));
    // The listing runs beside the call, not before it.
    await waitFor(() => /module remote: remote-probe: remote probe: tools\/list 3 tools \(3 of 4 declared served\) sha256 [0-9a-f]{16}: names \[[^\n]*\\?"echo_text\\?"/.test(server.output),
      20000, 'the tools/list line, with the names');
    assert.ok(!server.output.includes(TOKEN));
  });
  tmpDirs.hooks();
});
