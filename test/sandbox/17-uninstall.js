// POST /uninstall-module {name, keepData} (part 2 spec, section 7): a module's
// data and its keys, never its code; refused while the module is
// loaded, restarting or suspended; deletion under the module's lifecycle lock.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {mkdtemp} = require('../helpers/test-tmp');
const {toolOutput} = require('../helpers/tool-result');

const PORT = testPort(9635);
const KEY = 'k';
const PROBE = path.join(ROOT, 'test', 'fixtures', 'fs-probe');
const tool = (a) => `fs_probe_probeservice_${a}`;

describe('sandbox 17: POST /uninstall-module', function() {
  this.timeout(120000);
  let server = null;
  let base = null;
  let outside = null;
  afterEach(() => {
    stopServer(server);
    server = null;
    [base, outside].forEach((d) => d && fs.rmSync(d, {recursive: true, force: true}));
    base = outside = null;
  });

  const store = () => path.join(base, 'store');
  const start = (mode, env) => {
    base = mkdtemp('uninstall-');
    return startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', mode || 'audit',
      '--moduleDataPath', store(), '--loadModule', PROBE], env != null ? {env: env} : {});
  };
  const uninstall = (body, key) => post(PORT, key || KEY, '/uninstall-module', body);

  it('refuses while the module is loaded', async () => {
    server = await start();
    await mcpCall(PORT, KEY, tool('write'), {path: '/data/x', content: 'x'});
    const r = await uninstall({name: 'fs-probe'});
    assert.strictEqual(r.body.code, 'MODULE_LOADED', JSON.stringify(r.body));
    assert.strictEqual(fs.readFileSync(path.join(store(), 'fs-probe', 'data', 'x'), 'utf8'), 'x');
  });

  it('after an unload, deletes the data; keepData keeps it; the code is never touched', async () => {
    server = await start();
    await mcpCall(PORT, KEY, tool('write'), {path: '/data/x', content: 'x'});
    assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'fs-probe'})).status, 200);
    const kept = await uninstall({name: 'fs-probe', keepData: true});
    assert.strictEqual(kept.status, 200, JSON.stringify(kept.body));
    assert.strictEqual(kept.body.dataDeleted, false);
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe', 'data', 'x')), true);
    const gone = await uninstall({name: 'fs-probe'});
    assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
    assert.deepStrictEqual({deleted: gone.body.dataDeleted, kept: gone.body.kept}, {deleted: true, kept: []});
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe')), false);
    assert.strictEqual(fs.existsSync(path.join(PROBE, 'package.json')), true);
  });

  // A-overlap-rm: the uninstall removes only what the runtime made
  // (lib/data-ownership.js). A data directory from before ownership marks,
  // holding another module's code (one the runtime knows: it is loaded from
  // there), is never adopted, so it survives, and the answer names it. Under
  // off, where the module still starts there; in every other mode its start
  // is refused (a data folder holding a --loadModule directory), and the
  // uninstall keeps that folder all the same.
  const peerUnderData = () => {
    base = mkdtemp('uninstall-');
    const data = path.join(store(), 'fs-probe', 'data');
    const peer = path.join(data, 'peer');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'isolation-peer'), peer, {recursive: true});
    return {data, peer};
  };
  const startWithPeer = (mode, peer) => startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', mode,
    '--moduleDataPath', store(), '--loadModule', PROBE, '--loadModule', peer]);

  it('(off) another module\'s code under a data directory the runtime did not make survives the uninstall, named in kept', async () => {
    const {data, peer} = peerUnderData();
    server = await startWithPeer('off', peer);
    assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'fs-probe'})).status, 200);
    const r = await uninstall({name: 'fs-probe'});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual({deleted: r.body.dataDeleted, kept: r.body.kept}, {deleted: false, kept: [data]});
    assert.ok(fs.existsSync(path.join(peer, 'package.json')), 'the other module\'s code survives');
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe', 'tmp')), false, 'its tmp, which the runtime made, is removed');
    // (its stdout and the answer have no order: the log is waited for, with a bound)
    await waitFor(() => /fs-probe.*data was not made by this runtime \(no ownership mark for it\), so it is not removed/.test(server.output), 10000,
      'the kept line', () => server.output.slice(-2000));
  });

  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) the same layout: the module's start is refused, saying why, and the uninstall keeps that data directory, named in kept, with the other module's code`, async () => {
      const {data, peer} = peerUnderData();
      server = await startWithPeer(mode, peer);
      // (under enforce the namespace's own check refuses it first)
      const refusal = mode === 'enforce' ? /the module's \/data \([^)]*\) and its own code overlap/
        : /the module's data folder \([^)]*\) and [^,]*, where modules are installed, overlap/;
      await waitFor(async () => refusal.test(server.output), 15000, 'the refusal line');
      assert.match(server.output, refusal);
      const r = await uninstall({name: 'fs-probe'});
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.deepStrictEqual({deleted: r.body.dataDeleted, kept: r.body.kept}, {deleted: false, kept: [data]});
      assert.ok(fs.existsSync(path.join(peer, 'package.json')), 'the other module\'s code survives');
    });
  }

  // the reviewer's high on #467, round 3, 1: an @scope that is a link is
  // refused before anything under it is touched -- its target's partitions
  // and stray files included
  it('an @scope that is a link: the uninstall is refused, and nothing under its target is touched', async () => {
    server = await start();
    const target = path.join(base, 'elsewhere');
    const p = path.join(target, 'p');
    const id = 'a'.repeat(32);
    fs.mkdirSync(path.join(p, 'data'), {recursive: true});
    fs.mkdirSync(path.join(p, 'sessions', id, 'data'), {recursive: true});
    fs.writeFileSync(path.join(p, 'sessions', 'stray'), 'keep');
    fs.writeFileSync(path.join(p, 'sessions', id, 'data', 'f'), 'keep');
    fs.symlinkSync(target, path.join(store(), '@fake'), 'junction');
    const r = await uninstall({name: '@fake/p'});
    assert.strictEqual(r.body.code, 'MODULE_DATA_NOT_DIRECTORY', JSON.stringify(r.body));
    for (const f of [path.join(p, 'sessions', 'stray'), path.join(p, 'sessions', id, 'data', 'f')]) assert.ok(fs.existsSync(f), `${f} removed through the link`);
  });

  it('refuses a name that is not a package name, before building any path', async () => {
    server = await start();
    for (const name of ['../x', 'a/b/c', '', '..']) {
      const r = await uninstall({name: name});
      assert.strictEqual(r.body.code, 'MODULE_NAME_INVALID', `${JSON.stringify(name)}: ${JSON.stringify(r.body)}`);
    }
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe')), true);
  });

  it('never follows a link: a data root that is a symlink is refused and its target kept', async () => {
    server = await start();
    outside = fs.mkdtempSync(path.join(os.homedir(), '.ch-uninstall-outside-'));
    fs.writeFileSync(path.join(outside, 'keep'), 'keep');
    fs.symlinkSync(outside, path.join(store(), 'ghost'));
    const r = await uninstall({name: 'ghost'});
    assert.strictEqual(r.body.code, 'MODULE_DATA_NOT_DIRECTORY', JSON.stringify(r.body));
    assert.strictEqual(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'keep');
  });

  it('a scoped name: deletes <store>/@scope/name and the empty scope directory (review M2)', async () => {
    server = await start();
    // (made as the runtime makes a module's data, so its own: A-overlap-rm)
    await require('../../lib/module-data').ensureDirs(store(), '@scope/probe');
    fs.writeFileSync(path.join(store(), '@scope', 'probe', 'data', 'x'), 'x');
    const r = await uninstall({name: '@scope/probe'});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(fs.existsSync(path.join(store(), '@scope')), false);
  });

  it('unload, then uninstall while the old broker is still settling: waits, then succeeds (review I5)', async () => {
    server = await start('audit', {COUNTINGHOUSE_TEST_BROKER_DELAY_MS: '1500'});
    assert.deepStrictEqual(toolOutput(await mcpCall(PORT, KEY, tool('slowwrite'), {})), {ok: true, code: null});
    assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'fs-probe'})).status, 200);
    const r = await uninstall({name: 'fs-probe'});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.dataDeleted, true);
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe')), false);
  });

  it('refuses while the module is restarting', async () => {
    server = await start('audit');
    assert.deepStrictEqual(toolOutput(await mcpCall(PORT, KEY, tool('exit'), {})), {ok: true, code: null});
    await waitFor(async () => server.output.includes('restarting in'), 15000, 'supervisor restarting');
    const r = await uninstall({name: 'fs-probe'});
    assert.strictEqual(r.body.code, 'MODULE_LOADED', JSON.stringify(r.body));
    assert.ok(/restarting/.test(r.body.message), r.body.message);
  });

  it('a load racing the uninstall: either the uninstall is refused, or the load sees empty data', async () => {
    server = await start();
    await mcpCall(PORT, KEY, tool('write'), {path: '/data/x', content: 'x'});
    assert.strictEqual((await post(PORT, KEY, '/unload-module', {name: 'fs-probe'})).status, 200);
    const [load, un] = await Promise.all([post(PORT, KEY, '/load-module', {path: PROBE, name: 'fs-probe'}), uninstall({name: 'fs-probe'})]);
    assert.strictEqual(load.status, 200, JSON.stringify(load.body));
    assert.ok(un.status === 200 || un.body.code === 'MODULE_LOADED', JSON.stringify(un.body));
    // The module's tools appear once its device comes online, just after the load answers.
    let r = null;
    await waitFor(async () => { r = await mcpCall(PORT, KEY, tool('read'), {path: '/data/x'}); return r.isError === false; }, 15000, 'module online');
    const expected = un.status === 200 ? {content: null, code: 'ENOENT'} : {content: 'x', code: null};
    assert.deepStrictEqual(toolOutput(r), expected, JSON.stringify({un: un.body, r}));
  });

  // A module this server never loaded: its data directory goes, and a second
  // uninstall says nothing was deleted.
  it('a module not loaded: its data directory goes; a second uninstall deletes nothing', async () => {
    base = mkdtemp('uninstall-');
    const modulesDir = path.join(base, 'modules');
    fs.mkdirSync(modulesDir);
    server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', 'audit',
      '--modulePath', modulesDir, '--moduleDataPath', store()]);
    // (by hand, as an install before ownership marks left it: adopted by the
    // uninstall, no module's code being in or around it -- A-overlap-rm)
    fs.mkdirSync(path.join(store(), 'ghost-mod', 'data'), {recursive: true});
    const first = await uninstall({name: 'ghost-mod'});
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    assert.strictEqual(first.body.dataDeleted, true, JSON.stringify(first.body));
    const second = await uninstall({name: 'ghost-mod'});
    assert.strictEqual(second.status, 200, JSON.stringify(second.body));
    assert.strictEqual(second.body.dataDeleted, false, JSON.stringify(second.body));
  });

  // (R-store-aside-locked) a local kv.json this process never saw whole: its
  // keys can't be purged, so the uninstall is refused before anything is
  // removed -- the data and the file stay
  it('a corrupt kv.json this runtime never saw whole: refused with MODULE_STORE_CORRUPT (not retryable), the data and the file as they were', async () => {
    base = mkdtemp('uninstall-');
    const modulesDir = path.join(base, 'modules');
    fs.mkdirSync(modulesDir);
    const kvDir = path.join(base, 'kvstore');
    fs.mkdirSync(kvDir);
    fs.writeFileSync(path.join(kvDir, 'kv.json'), '{"broken": ');
    fs.mkdirSync(path.join(store(), 'ghost-mod', 'data'), {recursive: true});
    server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', 'audit', '--store', 'local', '--storePath', kvDir,
      '--modulePath', modulesDir, '--moduleDataPath', store()]);
    const r = await uninstall({name: 'ghost-mod'});
    const {CODES} = require('../../lib/error-catalogue');
    assert.deepStrictEqual([r.status, CODES.MODULE_STORE_CORRUPT.retryable], [500, false], 'not retryable, 500');
    assert.deepStrictEqual(r.body && [r.body.code, r.body.kind, r.body.message], ['MODULE_STORE_CORRUPT', 'operator',
      'The module was not uninstalled: the store file that holds its data is corrupt, and this runtime holds no copy of it, so nothing was removed -- repair the store (the runtime\'s log says how), then uninstall again'], JSON.stringify(r.body));
    assert.ok(fs.existsSync(path.join(store(), 'ghost-mod', 'data')), 'the data is still there');
    assert.strictEqual(fs.readFileSync(path.join(kvDir, 'kv.json'), 'utf8'), '{"broken": ');
  });

  it('needs an admin key', async () => {
    base = mkdtemp('uninstall-');
    const auth = path.join(base, 'auth.json');
    require('../helpers/private-auth').writePrivate(auth, JSON.stringify({'admin-key': {userName: 'admin', devices: [], admin: true}, 'user-key': {userName: 'user', devices: []}}));
    server = await startServer(PORT, ['--workerThread', '--moduleSandbox', 'audit', '--authConfigPath', auth,
      '--moduleDataPath', store(), '--loadModule', PROBE]);
    assert.strictEqual((await post(PORT, 'admin-key', '/unload-module', {name: 'fs-probe'})).status, 200);
    // Exactly what the existing admin-only routes answer a non-admin key.
    const reference = await post(PORT, 'user-key', '/restart-module', {name: 'fs-probe'});
    assert.notStrictEqual(reference.status, 200, JSON.stringify(reference.body));
    const r = await uninstall({name: 'fs-probe'}, 'user-key');
    assert.deepStrictEqual({status: r.status, code: r.body.code}, {status: reference.status, code: reference.body.code}, JSON.stringify(r.body));
    assert.strictEqual(fs.existsSync(path.join(store(), 'fs-probe')), true);
  });
});
