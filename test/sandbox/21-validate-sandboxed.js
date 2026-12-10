// countinghouse_validate_module requires the module's code. It ran in a
// plain child process with the server's whole environment and no sandbox,
// even under enforce and --hardened, while load_module runs sandboxed (review
// R1-4). Under audit and enforce it now runs in a sandboxed worker that is
// discarded afterwards (user decision, 2026-11-04): the module's namespace,
// declared env, limits and lockdown, no main-thread services, a throwaway
// data directory, and at most two at a time. Under off, where a worker gets
// the whole environment, it stays a child process with a clean environment.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {mkdtemp} = require('../helpers/test-tmp');

const PROBE = path.join(ROOT, 'test', 'fixtures', 'validate-probe');
const SLOW = path.join(ROOT, 'test', 'fixtures', 'validate-slow');
const validate = (port, p) => mcpCall(port, 'k', 'countinghouse_validate_module', {path: p});
const seenBy = (r) => {
  const out = r.structuredContent != null ? r.structuredContent : r;
  const text = JSON.stringify(out);
  const m = /VALIDATE-PROBE (\{[^}]*\})/.exec(text.replace(/\\"/g, '"'));
  return {out: out, seen: m != null ? JSON.parse(m[1]) : null, text: text};
};

// (each start with the test's late-load probe, --testLateLoads: since
// #194's PR 2 its fixtures reach a runtime object only through the
// probe's hand-over, module code's own require.cache holding its own files)
describe('sandbox 21: countinghouse_validate_module in a sandboxed worker', function() {
  this.timeout(120000);
  let server = null;
  let base = null;
  afterEach(() => {
    stopServer(server); server = null;
    if (base) fs.rmSync(base, {recursive: true, force: true}); base = null;
  });
  const start = async (mode, extra) => {
    base = base || mkdtemp('validate-');
    server = await startServer(testPort(9666), ['--testLateLoads', '--workerThread', '--debug', '--debugKey', 'k', '--authoringTools', '--moduleSandbox', mode,
      '--moduleDataPath', path.join(base, 'store')].concat(extra || []), {env: {COUNTINGHOUSE_TEST_SECRET: 's3cret'}});
  };

  it('enforce: the module sees no server secret and nothing outside its namespace', async () => {
    await start('enforce');
    const r = seenBy(await validate(testPort(9666), PROBE));
    assert.strictEqual(r.out.ok, false, r.text);
    assert.deepStrictEqual(r.seen && {secret: r.seen.secret, outside: r.seen.outside}, {secret: 'hidden', outside: 'ENOENT'}, r.text);
  });

  it('main-thread messages a validation does not need are refused, and the validation still finishes', async () => {
    await start('enforce');
    const r = seenBy(await validate(testPort(9666), PROBE));
    assert.strictEqual(r.seen && r.seen.forged, 'sent', r.text);
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    for (const c of ['rediscommand', 'invokeforeignaction']) {
      await waitFor(() => new RegExp(`validate: refused ${c}`).test(server.output), 10000, `${c} refused`, () => server.output.slice(-2000));
    }
  });

  it('leaves no tools and no data behind', async () => {
    await start('enforce');
    await validate(testPort(9666), PROBE);
    const list = await mcpCall(testPort(9666), 'k', 'countinghouse_list_tools', {}, {allowUnknownTool: true});
    assert.ok(!/validate_probe/.test(JSON.stringify(list)), JSON.stringify(list).slice(0, 300));
    // The answer comes before the teardown: validateModuleSandboxed calls
    // back with the result, then removes its throwaway directory once the
    // worker has ended and the broker gone idle. Wait for that, bounded,
    // instead of reading the directory the moment the answer arrives.
    const dir = path.join(base, 'store', '.validate');
    const left = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    await waitFor(() => left().length === 0, 10000, 'the throwaway directory to be removed', async () => JSON.stringify(left()));
    assert.deepStrictEqual(left(), []);
  });

  it('a stale throwaway directory is removed at startup', async () => {
    base = mkdtemp('validate-');
    fs.mkdirSync(path.join(base, 'store', '.validate', 'stale', 'validate', 'data'), {recursive: true});
    await start('enforce');
    assert.strictEqual(fs.existsSync(path.join(base, 'store', '.validate', 'stale')), false);
  });

  it('at most two validations at a time; a third is answered busy', async () => {
    await start('audit');
    const results = await Promise.all([validate(testPort(9666), SLOW), validate(testPort(9666), SLOW), validate(testPort(9666), SLOW)]);
    const busy = results.filter((r) => /busy/.test(JSON.stringify(r)));
    assert.strictEqual(busy.length, 1, JSON.stringify(results).slice(0, 800));
  });

  it('a module that exits while being validated is reported, not a server error', async () => {
    await start('enforce');
    const r = await validate(testPort(9666), path.join(ROOT, 'test', 'fixtures', 'handler-map-process-exit'));
    const out = r.structuredContent != null ? r.structuredContent : r;
    assert.strictEqual(out.ok, false, JSON.stringify(r));
    assert.ok(out.problems.some((p) => /ended its validation|exit/i.test(p.message)), JSON.stringify(out));
    assert.strictEqual((await mcpCall(testPort(9666), 'k', 'countinghouse_validate_module', {path: PROBE})).isError, false, 'the server still answers');
  });

  // A worker that ends itself emits 'exit' once; the teardown must not wait
  // for a second one, or the busy count and the throwaway directory leak
  // (review R1-4a).
  it('modules that exit leave no busy slot and no data behind', async () => {
    await start('enforce');
    const EXIT = path.join(ROOT, 'test', 'fixtures', 'handler-map-process-exit');
    for (let i = 0; i < 3; i++) await validate(testPort(9666), EXIT);
    const after = await validate(testPort(9666), PROBE);
    assert.ok(!/busy/.test(JSON.stringify(after)), `still busy: ${JSON.stringify(after).slice(0, 300)}`);
    const dir = path.join(base, 'store', '.validate');
    const left = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
    for (let i = 0; i < 50 && left().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepStrictEqual(left(), []);
  });

  // MCP completeness M0: the declaration checks and the icon reader run in
  // the sandboxed worker too, the icon's file read through the file broker
  // (an open by flags, lstat, fstat, realpath), under enforce and audit.
  it('a module that declares everything validates clean in the sandboxed worker, its icon read there', async () => {
    const EVERYTHING = path.join(ROOT, 'test', 'fixtures', 'declares-everything');
    for (const mode of ['enforce', 'audit']) {
      await start(mode);
      const r = seenBy(await validate(testPort(9666), EVERYTHING));
      assert.strictEqual(r.out.ok, true, `${mode}: ${r.text.slice(0, 1500)}`);
      assert.deepStrictEqual(r.out.problems, [], mode);
      stopServer(server); server = null;
    }
    // and an icon that is not one is reported from there
    const bad = path.join(base, 'bad-icon');
    fs.cpSync(EVERYTHING, bad, {recursive: true});
    fs.writeFileSync(path.join(bad, 'icons', 'note.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await start('enforce');
    const r = seenBy(await validate(testPort(9666), bad));
    assert.strictEqual(r.out.ok, false, r.text.slice(0, 1500));
    assert.ok(r.out.problems.some((p) => p.stage === 'declarations' && /SVG is refused/.test(p.message)), r.text.slice(0, 1500));
  });

  // A remote that declares the tools it is used for is validated in the sandboxed worker too, under enforce and audit:
  // the tool-name check runs there (its require is the worker's, made when the file loads -- #647's Fable high, H1)
  it('a module whose remote declares its tools validates in the sandboxed worker, under enforce and audit', async () => {
    base = base || mkdtemp('validate-');
    const dir = path.join(base, 'declares-tools');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'declares-everything'), dir, {recursive: true});
    const pkgPath = path.join(dir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.countinghouse = Object.assign({}, pkg.countinghouse, {remotes: [{name: 'github', url: 'https://api.githubcopilot.com/mcp/', credential: 'GITHUB_TOKEN', tools: ['actions_list', 'list_commits']}]});
    fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    for (const mode of ['enforce', 'audit']) {
      await start(mode);
      const r = seenBy(await validate(testPort(9666), dir));
      assert.strictEqual(r.out.ok, true, `${mode}: ${r.text.slice(0, 1500)}`);
      assert.match(r.text, /to call only \\?"actions_list\\?", \\?"list_commits\\?"/, mode);
      stopServer(server); server = null;
    }
  });

  it('off: a child process with a clean environment (no server secret)', async () => {
    await start('off');
    const r = seenBy(await validate(testPort(9666), PROBE));
    assert.strictEqual(r.seen && r.seen.secret, 'hidden', r.text);
  });
});
