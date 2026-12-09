// Pure functions: parsing a declaration, narrowing it by an operator policy
// entry, env resolution, host matching, policy file loading. No server.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const perms  = require('../../lib/module-permissions');
const policy = require('../../lib/module-policy');
const {ROOT, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const pkg = (permissions) => ({name: 'm', version: '1.0.0', countinghouse: {permissions: permissions}});

describe('sandbox 02: permission declarations', () => {
  it('treats a package.json without a countinghouse key as declaring nothing', () => {
    const r = perms.parseDeclaration({name: 'm', version: '1.0.0'});
    assert.deepStrictEqual(r.problems, []);
    assert.deepStrictEqual(r.declared, {fs: [], net: [], env: [], limits: {}});
  });

  it('accepts a full valid declaration', () => {
    const r = perms.parseDeclaration(pkg({
      fs: [{path: '/var/log/app', access: 'r'}],
      net: [{host: 'API.Example.com', ports: [443]}, {host: '*.example.org'}],
      env: ['WEATHER_API_KEY'],
      limits: {heapMb: 128, maxBlockMs: 5000}
    }));
    assert.deepStrictEqual(r.problems, []);
    assert.deepStrictEqual(r.declared.net, [{host: 'api.example.com', ports: [443]}, {host: '*.example.org', ports: null}]);
    assert.deepStrictEqual(r.declared.limits, {heapMb: 128, maxBlockMs: 5000});
  });

  it('rejects reserved, relative, non-normalized and root fs paths, and bad access', () => {
    const r = perms.parseDeclaration(pkg({fs: [
      {path: '/data/x', access: 'r'}, {path: '/tmp', access: 'rw'}, {path: 'logs', access: 'r'},
      {path: '/var/log/../etc', access: 'r'}, {path: '/', access: 'r'}, {path: '/var/log', access: 'w'}
    ]}));
    assert.strictEqual(r.declared.fs.length, 0);
    assert.strictEqual(r.problems.length, 6, r.problems.join('\n'));
  });

  it('rejects bad hosts, ports, env names and limits', () => {
    const r = perms.parseDeclaration(pkg({
      net: [{host: 'a.*.com'}, {host: 'ok.com', ports: [0]}, {host: 'ok.com', ports: ['443']}],
      env: ['lower', 'OK_NAME'],
      limits: {heapMb: -1, externalMb: 1.5, other: 3}
    }));
    assert.deepStrictEqual(r.declared.env, ['OK_NAME']);
    assert.deepStrictEqual(r.declared.net, []);
    assert.deepStrictEqual(r.declared.limits, {});
    assert.strictEqual(r.problems.length, 7, r.problems.join('\n'));
  });

  it('an env entry or an fs access that is not a string is refused by its field, never its value', () => {
    const r = perms.parseDeclaration(pkg({fs: [{path: '/var/log/app', access: ['r']}], env: [42, 'OK_NAME']}));
    assert.deepStrictEqual(r.declared.fs, []);
    assert.deepStrictEqual(r.declared.env, ['OK_NAME']);
    assert.ok(r.problems.includes('countinghouse.permissions.fs[0].access must be "r" or "rw"'), r.problems.join('\n'));
    assert.ok(r.problems.includes('countinghouse.permissions.env[0] is not a string'), r.problems.join('\n'));
    assert.ok(!r.problems.some((p) => p.includes('42')), r.problems.join('\n'));
  });

  it('rejects prototype-polluting access values like "constructor"', () => {
    const r = perms.parseDeclaration(pkg({
      fs: [{path: '/var/log/app', access: 'constructor'}]
    }));
    assert.deepStrictEqual(r.declared.fs, []);
    assert.ok(r.problems.some((p) => p.includes('access')), r.problems.join('\n'));
  });
});

describe('sandbox 02: narrowing by the operator policy', () => {
  const declared = perms.parseDeclaration(pkg({
    fs: [{path: '/var/log/app', access: 'rw'}],
    net: [{host: 'api.example.com', ports: [443, 8443]}, {host: '*.example.org'}],
    env: ['A', 'B'],
    limits: {heapMb: 512}
  })).declared;

  it('audit with no entry grants the declaration', () => {
    const r = perms.narrow(declared, null, {}, 'audit');
    assert.deepStrictEqual(r.fs, declared.fs);
    assert.deepStrictEqual(r.net, declared.net);
    assert.deepStrictEqual(r.envNames, ['A', 'B']);
    assert.strictEqual(r.approved, false);
  });

  it('enforce with no entry grants nothing outside the module', () => {
    const r = perms.narrow(declared, null, {}, 'enforce');
    assert.deepStrictEqual([r.fs, r.net, r.envNames], [[], [], []]);
  });

  it('no policy entry and no known mode (absent, or a mode it doesn\'t know): nothing declared is granted (fail closed)', () => {
    for (const mode of [undefined, null, 'Enforce', 'strict']) {
      const r = perms.narrow(declared, null, {}, mode);
      assert.deepStrictEqual([r.fs, r.net, r.envNames], [[], [], []], String(mode));
    }
    // (off and audit grant what is declared, as before)
    for (const mode of ['off', 'audit']) assert.ok(perms.narrow(declared, null, {}, mode).fs.length > 0, mode);
  });

  it('enforce with no entry is fine for a module that declares nothing outside', () => {
    const empty = perms.parseDeclaration({name: 'm'}).declared;
    const r = perms.narrow(empty, null, {}, 'enforce');
    assert.deepStrictEqual(r.ignored, []);
    assert.deepStrictEqual(r.limits, perms.DEFAULT_LIMITS);
  });

  it('approve as-declared grants everything and takes env overrides', () => {
    const r = perms.narrow(declared, {approve: 'as-declared', env: {A: 'from-policy'}}, {}, 'enforce');
    assert.deepStrictEqual(r.envNames, ['A', 'B']);
    assert.deepStrictEqual(r.envOverrides, {A: 'from-policy'});
    assert.strictEqual(r.approved, true);
  });

  it('narrows paths, access, hosts and ports, and ignores anything wider', () => {
    const r = perms.narrow(declared, {
      fs: [{path: '/var/log/app/sub', access: 'r'}, {path: '/etc', access: 'r'}],
      net: [{host: 'api.example.com', ports: [443]}, {host: 'x.example.org'}, {host: 'evil.com'},
            {host: 'api.example.com', ports: [80]}],
      env: {A: null, C: 'x'}
    }, {}, 'enforce');
    assert.deepStrictEqual(r.fs, [{path: '/var/log/app/sub', access: 'r'}]);
    assert.deepStrictEqual(r.net, [{host: 'api.example.com', ports: [443]}, {host: 'x.example.org', ports: null}]);
    assert.deepStrictEqual(r.envNames, ['A']);
    assert.strictEqual(r.ignored.length, 4, r.ignored.join('\n'));
  });

  it('parses and narrows the disk limits', () => {
    const parsed = perms.parseDeclaration(pkg({limits: {diskMb: 64, diskEntries: 500}}));
    assert.deepStrictEqual(parsed.problems, []);
    const eff = perms.narrow(parsed.declared, {approve: 'as-declared', limits: {diskMb: 32}}, {}, 'enforce');
    assert.strictEqual(eff.limits.diskMb, 32);
    assert.strictEqual(eff.limits.diskEntries, 500);
    const defaults = perms.narrow(perms.parseDeclaration({name: 'm', version: '1.0.0'}).declared, null, {}, 'audit');
    assert.strictEqual(defaults.limits.diskMb, 1024);
    assert.strictEqual(defaults.limits.diskEntries, 100000);
  });

  it('takes the smallest of request, top-level ceiling and entry ceiling', () => {
    const r = perms.narrow(declared, {approve: 'as-declared', limits: {heapMb: 300}}, {heapMb: 400, maxBlockMs: 2000}, 'audit');
    assert.deepStrictEqual(r.limits, {heapMb: 300, externalMb: 256, maxBlockMs: 2000, diskMb: 1024, diskEntries: 100000});
  });

  it('resolves env values: override, then server env, then absent', () => {
    assert.deepStrictEqual(
      perms.resolveEnv(['A', 'B', 'C'], {A: 'p'}, {A: 's', B: 's', PATH: '/bin'}),
      {A: 'p', B: 's'});
  });

  // M3 (#413 section 6.5): a name a credentials allowance reads is never
  // copied from the server's environment; a policy value for it still is.
  it('resolves env values with credential names: never from the server env, the override still given', () => {
    assert.deepStrictEqual(
      perms.resolveEnv(['A', 'B', 'C', 'COUNTINGHOUSE_X'], {B: 'p', COUNTINGHOUSE_X: 'p'}, {A: 's', B: 's', C: 's', COUNTINGHOUSE_X: 's'}, new Set(['A', 'B'])),
      {B: 'p', C: 's'});
    assert.deepStrictEqual(perms.credentialDeniedNames(['A', 'B', 'C', 'COUNTINGHOUSE_X'], {B: 'p'}, ['A', 'B', 'COUNTINGHOUSE_X']), ['A']);
  });

  it('matches hosts and ports, with one-label wildcards', () => {
    const net = [{host: 'api.example.com', ports: [443]}, {host: '*.example.org', ports: null}];
    assert.strictEqual(perms.hostAllowed(net, 'API.example.com', 443), true);
    assert.strictEqual(perms.hostAllowed(net, 'api.example.com', 80), false);
    assert.strictEqual(perms.hostAllowed(net, 'a.example.org', 80), true);
    assert.strictEqual(perms.hostAllowed(net, 'a.b.example.org', 80), false);
    assert.strictEqual(perms.hostAllowed(net, 'example.org', 80), false);
  });

  it('rejects non-normalized and relative fs paths in policy', () => {
    const r = perms.narrow(declared, {
      fs: [{path: '/var/log/app/../../../etc', access: 'r'}, {path: 'relative/path', access: 'r'}]
    }, {}, 'enforce');
    assert.deepStrictEqual(r.fs, []);
    assert.strictEqual(r.ignored.length, 2, r.ignored.join('\n'));
  });

  it('returns deep copies of fs and net so mutations do not corrupt the declaration', () => {
    const r = perms.narrow(declared, null, {}, 'audit');
    // Mutate the returned values
    r.fs[0].path = '/etc';
    r.net[0].host = 'evil.com';
    // Original declared should be unchanged
    assert.strictEqual(declared.fs[0].path, '/var/log/app');
    assert.strictEqual(declared.net[0].host, 'api.example.com');
  });
});

describe('sandbox 02: the policy file', function() {
  this.timeout(60000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-policy-'));
  after(() => fs.rmSync(dir, {recursive: true, force: true}));

  it('loads the disk limits at the top level and per module, and narrows with them (review, plan 4 Task 1)', () => {
    const file = path.join(dir, 'disk.json');
    fs.writeFileSync(file, JSON.stringify({limits: {diskMb: 512, diskEntries: 2000},
      modules: {m: {approve: 'as-declared', limits: {diskMb: 64, diskEntries: 300}}}}));
    const p = policy.load(file);
    const eff = perms.narrow(perms.parseDeclaration(pkg({limits: {diskMb: 100}})).declared, p.modules.m, p.limits, 'enforce');
    assert.strictEqual(eff.limits.diskMb, 64);
    assert.strictEqual(eff.limits.diskEntries, 300);
  });

  it('loads a valid file', () => {
    const file = path.join(dir, 'ok.json');
    fs.writeFileSync(file, JSON.stringify({limits: {heapMb: 128}, modules: {m: {approve: 'as-declared'}}}));
    assert.deepStrictEqual(policy.load(file).modules.m, {approve: 'as-declared'});
  });

  it('names the problem in a malformed file', () => {
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify({modules: {m: {approve: 'yes'}}}));
    assert.throws(() => policy.load(file), /modules\.m\.approve/);
  });

  // The file holds env values; the error is logged and printed at startup.
  it('does not quote the file in a JSON syntax error', () => {
    const file = path.join(dir, 'syntax.json');
    fs.writeFileSync(file, '{"modules": {"m": {"env": {"K": sekret123}}}}');
    assert.throws(() => policy.load(file), (e) => /--modulePolicy/.test(e.message) && !/sekret123/.test(e.message));
  });

  it('rejects a null JSON file with a named error', () => {
    const file = path.join(dir, 'null.json');
    fs.writeFileSync(file, 'null');
    assert.throws(() => policy.load(file), /--modulePolicy/);
  });

  it('rejects a null modules entry with a named error', () => {
    const file = path.join(dir, 'null-entry.json');
    fs.writeFileSync(file, JSON.stringify({modules: {m: null}}));
    assert.throws(() => policy.load(file), /--modulePolicy/);
  });

  it('rejects invalid limit values in ceilings', () => {
    const file = path.join(dir, 'bad-limits.json');
    fs.writeFileSync(file, JSON.stringify({limits: {heapMb: 0}}));
    assert.throws(() => policy.load(file), /limits\.heapMb/);
  });

  it('returns modules with null prototype so constructor lookup is safe', () => {
    const file = path.join(dir, 'ok-constructor.json');
    fs.writeFileSync(file, JSON.stringify({limits: {}, modules: {}}));
    const p = policy.load(file);
    assert.strictEqual(p.modules.constructor, undefined);
  });

  it('stops startup on a missing policy file', async () => {
    let server = null;
    try {
      server = await startServer(testPort(9606), ['--debug', '--workerThread', '--modulePolicy', path.join(dir, 'nope.json')], {expectExit: true});
      assert.strictEqual(server.exitCode, 2);
      assert.ok(server.output.includes('--modulePolicy'), server.output);
    } finally { stopServer(server); }
  });
});

// (the Fable high on the enforce default, M3) what a module declares and the
// policy doesn't approve is withheld under enforce: said at warning, naming
// each such declaration and the way out; the load says it once per module
// (warnOnce), and a validation never uses that once up
describe('sandbox 02: unapproved declarations under enforce are said', () => {
  const sandboxConfig = require('../../lib/module-sandbox-config');
  const trees = require('../helpers/test-tmp').forFile(['ch-unapproved-']);
  let dir = null;
  const declare = (permissions) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'needs-things', version: '1.0.0', countinghouse: {permissions}}));
  const build = (mode, modulePolicy = null) => sandboxConfig.build(dir, 'needs-things', {mode, modulePolicy, serverEnv: {}});
  const policyOf = (entry) => { const p = path.join(dir, 'policy.json'); fs.writeFileSync(p, JSON.stringify({modules: {'needs-things': entry}})); return p; };
  beforeEach(() => {
    sandboxConfig.resetForTests();
    dir = trees.mkdtemp('ch-unapproved-');
    declare({fs: [{path: '/var/log/myapp', access: 'r'}], net: [{host: 'api.example.invalid'}], env: ['MYAPP_TOKEN']});
  });
  afterEach(() => sandboxConfig.resetForTests());

  it('under enforce with no entry: a warning naming each declaration and --modulePolicy or audit; the load says it once', () => {
    const expected = 'module sandbox: needs-things declares files under /var/log/myapp, the host api.example.invalid, the env var MYAPP_TOKEN but --modulePolicy approves none of it, so under --moduleSandbox enforce the module doesn\'t get them; if it should, add an entry for needs-things to the --modulePolicy file ("approve": "as-declared"), or start with --moduleSandbox audit';
    assert.strictEqual(build('enforce').warning, expected);
    assert.strictEqual(build('enforce').warning, expected, 'a validation\'s build never uses the once up');
    assert.strictEqual(sandboxConfig.warnOnce(expected), true);
    assert.strictEqual(sandboxConfig.warnOnce(expected), false, 'the load says it once');
    // (keyed on what it says: another set still withheld is said again)
    assert.strictEqual(sandboxConfig.warnOnce(expected.replace('MYAPP_TOKEN', 'OTHER')), true);
  });

  it('an entry that approves only some of it (limits only) still warns, for what is withheld, in the entry form', () => {
    assert.strictEqual(build('enforce', policyOf({limits: {heapMb: 256}})).warning, 'module sandbox: needs-things declares files under /var/log/myapp, the host api.example.invalid, the env var MYAPP_TOKEN but its --modulePolicy entry doesn\'t approve it, so under --moduleSandbox enforce the module doesn\'t get it; if it should, add it to needs-things\'s entry in the --modulePolicy file, or start with --moduleSandbox audit');
  });

  it('a deliberate narrowing is never warned about: a grant under a declared path, a host under a declared wildcard', () => {
    declare({fs: [{path: '/var/log/myapp', access: 'r'}], net: [{host: '*.example.invalid'}]});
    const narrowed = policyOf({fs: [{path: '/var/log/myapp/sub', access: 'r'}], net: [{host: 'api.example.invalid'}]});
    assert.strictEqual(build('enforce', narrowed).warning, null);
  });

  it('a name never handed over (COUNTINGHOUSE_*) is not named', () => {
    declare({env: ['COUNTINGHOUSE_API_KEY', 'MYAPP_TOKEN']});
    const w = build('enforce').warning;
    assert.ok(!w.includes('COUNTINGHOUSE_API_KEY') && w.includes('the env var MYAPP_TOKEN'), w);
  });

  it('none under audit, and none when an entry approves it all', () => {
    assert.strictEqual(build('audit').warning, null);
    assert.strictEqual(build('enforce', policyOf({approve: 'as-declared'})).warning, null);
  });

  trees.hooks();
});

// (the re-check of the round) the load's wiring: under enforce, a module
// whose entry approves only limits is warned about once -- a validation never
// uses the once up, a restart that withholds the same never says it again
describe('sandbox 02: the load says the unapproved-declarations warning once', function() {
  this.timeout(120000);
  const PORT = testPort(9850);
  const PROBE = path.join(ROOT, 'test', 'fixtures', 'sandbox-probe');
  const trees = require('../helpers/test-tmp').forFile(['ch-unapproved-srv-']);
  let server = null;
  after(() => stopServer(server));

  it('validate, load and a restart: exactly one warning line in the server log', async () => {
    const dir = trees.mkdtemp('ch-unapproved-srv-');
    const policy = path.join(dir, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({modules: {'sandbox-probe': {limits: {heapMb: 256}}}}));
    server = await startServer(PORT, ['--workerThread', '--moduleSandbox', 'enforce', '--debug', '--debugKey', 'k', '--authoringTools', '--modulePolicy', policy]);
    const said = () => server.output.split('\n').filter((l) => l.includes('module sandbox: sandbox-probe declares'));
    const loaded = () => server.output.split('\n').filter((l) => l.includes('module: sandbox-probe@1.0.0 loaded')).length;
    await mcpCall(PORT, 'k', 'countinghouse_validate_module', {path: PROBE});
    assert.strictEqual(said().length, 0, 'a validation says nothing');
    await mcpCall(PORT, 'k', 'countinghouse_load_module', {path: PROBE, name: 'sandbox-probe', version: '1.0.0'});
    await waitFor(() => loaded() >= 1, 20000, 'the load', () => server.output.slice(-2000));
    const restarted = await post(PORT, 'k', '/restart-module', {name: 'sandbox-probe'});
    assert.strictEqual(restarted.status, 200, JSON.stringify(restarted));
    await waitFor(() => loaded() >= 2, 20000, 'the restart', () => server.output.slice(-2000));
    assert.strictEqual(said().length, 1, said().join('\n') || server.output.slice(-2000));
    assert.match(said()[0], /declares the host allowed\.example\.test, the env var PROBE_FROM_POLICY, the env var PROBE_FROM_SERVER, the env var PROBE_UNAPPROVED but its --modulePolicy entry doesn't approve it/);
  });

  trees.hooks();
});
