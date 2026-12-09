'use strict';
// --debug with an auth file: only the file --authConfigPath names is read,
// under --hardened too, so a module that declares calls is bound by it, or
// refused as unbound, as without --hardened. A named file that is not there,
// or that the start can't use, stops it (exit 2), naming the file, and none
// is written. With COUNTINGHOUSE_API_KEY alone no auth.json in the working
// directory is read: a module that declares calls is refused as unbound,
// pointed at --authConfigPath.
// Every tree is outside the installation, whose whole folder --hardened
// grants read: a tree inside it would be readable whatever the auth grant.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

const trees = require('../helpers/test-tmp').forFile(['ch-sb95-'], {base: os.tmpdir()});
const hex = () => crypto.randomBytes(8).toString('hex');
const PORT = testPort(9904);
const ATTEMPT = 'declare_caller_declareservice_attempt';
const COUNT = 'token_callee_tokencallee_count';

whenHardened(describe)('sandbox 95: --debug --hardened with an auth file', function() {
  this.timeout(120000);
  const KEY = `debug-${hex()}`;
  let server = null;
  let t = null;

  beforeEach(() => {
    const base = trees.mkdtemp('ch-sb95-');
    const mods = path.join(base, 'mods');
    for (const m of ['token-callee', 'declare-caller']) fs.cpSync(path.join(ROOT, 'test', 'fixtures', m), path.join(mods, m), {recursive: true});
    fs.mkdirSync(path.join(base, 'cwd'));
    fs.mkdirSync(path.join(base, 'keys'));
    t = {base, mods, cwd: path.join(base, 'cwd'), keyFile: path.join(base, 'keys', 'keys.json')};
  });
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  const args = (extra) => ['--workerThread', '--debug', '--debugKey', KEY, '--hardened',
    '--modulePath', t.mods, '--moduleDataPath', path.join(t.base, 'data')].concat(extra,
    ['--loadModule', path.join(t.mods, 'token-callee'), '--loadModule', path.join(t.mods, 'declare-caller')]);
  const tools = () => request(`http://127.0.0.1:${PORT}`).post('/mcp').set('X-CH-Key', KEY)
    .set('Accept', 'application/json, text/event-stream').send({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}})
    .then((r) => (r.body.result != null ? r.body.result.tools : []).map((x) => x.name));
  // (the debug key's own entry claims the module: under --debug with a
  // --debugKey a hop authorizes as that key, lib/user-auth.js. The mode is
  // set after the write: a write's own mode is cut by the umask)
  const claimIn = (file, mode) => {
    fs.writeFileSync(file, JSON.stringify({[KEY]: {userName: 'sb95-tenant', devices: ['*'], runsModules: ['declare-caller']}}));
    fs.chmodSync(file, mode);
  };
  const claim = (mode) => claimIn(t.keyFile, mode);
  // (POSIX mode bits: on Windows who may read a file is its ACL, which these
  // rows don't set)
  const posixIt = process.platform === 'win32' ? it.skip : it;

  it('--authConfigPath: the file is read, and a module that declares calls is bound by it', async () => {
    claim(0o600);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args(['--authConfigPath', t.keyFile])), {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: ''}});
    const r = await mcpCall(PORT, KEY, ATTEMPT, {route: 'declared'});
    const out = toolOutput(r);
    assert.ok(out != null && out.code === null && out.n === 1, `the declared call: ${JSON.stringify(out)}; ${server.output.slice(-1500)}`);
  });

  it('COUNTINGHOUSE_API_KEY and no --authConfigPath: the start says ready, and the module is refused as unbound, pointed at --authConfigPath', async () => {
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args([])), {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: `env-${hex()}`}});
    await waitFor(async () => /composition declaration is invalid: declare-caller/.test(server.output), 20000, 'the unbound module in the log',
      () => server.output.slice(-1500));
    const line = server.output.split('\n').find((l) => /composition declaration is invalid: declare-caller/.test(l));
    // (a JSON log line: its quotes are escaped)
    assert.ok(line.includes('under --debug no auth file is read without --authConfigPath') && line.includes('Name the auth file with --authConfigPath') &&
      !line.includes('could not be read'), line);
    const names = await tools();
    assert.ok(!names.includes(ATTEMPT) && names.includes(COUNT), `listed: ${names.join(' ')}`);
    // (looked at, never opened)
    assert.ok(!fs.existsSync(path.join(t.cwd, 'auth.json')), 'an auth file was made in the working directory');
  });

  posixIt('COUNTINGHOUSE_API_KEY and an auth.json in the working directory that claims the module: the file is never read, and the module is refused as unbound', async () => {
    // (owner-only, and it claims the module: read, it would bind it, as
    // --authConfigPath's own file does in the first row)
    const cwdAuth = path.join(t.cwd, 'auth.json');
    claimIn(cwdAuth, 0o600);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args([])), {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: `env-${hex()}`}});
    await waitFor(async () => /composition declaration is invalid: declare-caller/.test(server.output), 20000, 'the unbound module in the log',
      () => server.output.slice(-1500));
    const line = server.output.split('\n').find((l) => /composition declaration is invalid: declare-caller/.test(l));
    assert.ok(line.includes('under --debug no auth file is read without --authConfigPath'), line);
    // (never named: not read, not refused, not granted)
    assert.ok(!server.output.includes(cwdAuth), server.output.slice(-1500));
    const r = await mcpCall(PORT, KEY, ATTEMPT, {route: 'declared'}, {allowUnknownTool: true});
    assert.ok(r.code === -32602 && /unknown tool/.test(r.message), JSON.stringify(r));
    const names = await tools();
    assert.ok(!names.includes(ATTEMPT) && names.includes(COUNT), `listed: ${names.join(' ')}`);
  });

  posixIt('COUNTINGHOUSE_API_KEY and an auth.json in the working directory the provider would refuse: the file is never read, and the module is refused as unbound', async () => {
    // (owner-only, two entries sharing an id: read, it is refused, and the
    // module with it, naming the file and AUTH_CONFIG_INVALID)
    const cwdAuth = path.join(t.cwd, 'auth.json');
    fs.writeFileSync(cwdAuth, JSON.stringify({[`a-${hex()}`]: {userName: 'sb95-a', id: 'same', devices: ['*']},
      [`b-${hex()}`]: {userName: 'sb95-b', id: 'same', devices: ['*']}}));
    fs.chmodSync(cwdAuth, 0o600);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args([])), {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: `env-${hex()}`}});
    await waitFor(async () => /composition declaration is invalid: declare-caller/.test(server.output), 20000, 'the unbound module in the log',
      () => server.output.slice(-1500));
    const line = server.output.split('\n').find((l) => /composition declaration is invalid: declare-caller/.test(l));
    assert.ok(line.includes('under --debug no auth file is read without --authConfigPath') && !line.includes('could not be read') &&
      !line.includes('AUTH_CONFIG_INVALID'), line);
    assert.ok(!server.output.includes(cwdAuth), server.output.slice(-1500));
    const names = await tools();
    assert.ok(!names.includes(ATTEMPT) && names.includes(COUNT), `listed: ${names.join(' ')}`);
  });

  posixIt('an auth file --authConfigPath names that the start can\'t use stops it, exit 2, naming the file', async () => {
    // (readable by others: the provider refuses it)
    claim(0o644);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args(['--authConfigPath', t.keyFile])),
      {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: ''}, expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(t.keyFile), `the file not named: ${server.output.slice(-1500)}`);
    assert.match(server.output, /must be 0600/);
  });

  it('an auth file --authConfigPath names that is not there stops the start, exit 2, naming the file, and none is written', async () => {
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args(['--authConfigPath', t.keyFile])),
      {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: ''}, expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(`--debug: the auth file --authConfigPath names, ${t.keyFile}, is not there`), server.output.slice(-1500));
    // (looked at, never opened)
    assert.ok(!fs.existsSync(t.keyFile), 'an auth file was made');
  });

  posixIt('an auth file --authConfigPath names that is not valid JSON is refused, exit 2, by its position', async () => {
    fs.writeFileSync(t.keyFile, `{"${KEY}": xyz}`);
    fs.chmodSync(t.keyFile, 0o600);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args(['--authConfigPath', t.keyFile])),
      {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: ''}, expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(`${t.keyFile} is not valid JSON at line 1, column `), server.output.slice(-1500));
  });

  it('a named auth file gone by the time the --hardened parent checks it is refused, exit 2, and none is made', async () => {
    claim(0o600);
    // (loaded before framework.js: the file goes as its maker is called)
    const hook = path.join(t.base, 'gone.js');
    fs.writeFileSync(hook, `const fs = require('fs');
const p = require(${JSON.stringify(path.join(ROOT, 'lib', 'auth', 'file-provider'))});
for (const m of ['makeForHardened', 'prepareForHardened']) {
  const was = p[m];
  p[m] = function(file) { fs.rmSync(file, {force: true}); return was.apply(this, arguments); };
}
`);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce'].concat(args(['--authConfigPath', t.keyFile])),
      {cwd: t.cwd, env: {COUNTINGHOUSE_API_KEY: ''}, nodeArgs: ['--require', hook], expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(`${t.keyFile}, the auth file --authConfigPath names, is not there; under --debug it is read, never made`), server.output.slice(-1500));
    assert.ok(!fs.existsSync(t.keyFile), 'an auth file was made');
  });

  trees.hooks();
});

describe('sandbox 95: --debug with an auth file --authConfigPath names that is not there', function() {
  this.timeout(120000);
  const KEY = `debug-${hex()}`;
  const plain = require('../helpers/test-tmp').forFile(['ch-sb95p-'], {base: os.tmpdir()});
  let server = null;
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  it('stops the start, exit 2, naming the file, and none is written', async () => {
    const base = plain.mkdtemp('ch-sb95p-');
    const mods = path.join(base, 'mods');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'token-callee'), path.join(mods, 'token-callee'), {recursive: true});
    const keyFile = path.join(base, 'keys', 'keys.json');
    fs.mkdirSync(path.dirname(keyFile));
    server = await startServer(PORT, ['--moduleSandbox', 'enforce', '--workerThread', '--debug', '--debugKey', KEY, '--authConfigPath', keyFile,
      '--modulePath', mods, '--moduleDataPath', path.join(base, 'data'), '--loadModule', path.join(mods, 'token-callee')],
    {cwd: base, env: {COUNTINGHOUSE_API_KEY: ''}, expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(`--debug: the auth file --authConfigPath names, ${keyFile}, is not there`), server.output.slice(-1500));
    // (looked at, never opened)
    assert.ok(!fs.existsSync(keyFile), 'an auth file was made');
  });

  // (a path below a regular file: ENOTDIR on POSIX, ENOENT on Windows)
  (process.platform === 'win32' ? it.skip : it)('a named auth file that can\'t be looked at is refused, named by its code', async () => {
    const base = plain.mkdtemp('ch-sb95p-');
    fs.writeFileSync(path.join(base, 'keys'), '');
    const keyFile = path.join(base, 'keys', 'keys.json');
    server = await startServer(PORT, ['--moduleSandbox', 'enforce', '--workerThread', '--debug', '--debugKey', KEY, '--authConfigPath', keyFile,
      '--modulePath', path.join(base, 'mods'), '--moduleDataPath', path.join(base, 'data')],
    {cwd: base, env: {COUNTINGHOUSE_API_KEY: ''}, expectExit: true, exitWithinMs: 60000});
    assert.ok(server.exitCode === 2, `exit ${server.exitCode}: ${server.output.slice(-1500)}`);
    assert.ok(server.output.includes(`--debug: the auth file --authConfigPath names, ${keyFile}, can't be looked at (ENOTDIR)`), server.output.slice(-1500));
  });

  plain.hooks();
});
