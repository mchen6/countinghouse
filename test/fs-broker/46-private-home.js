// Every mocha run has a home of its own (test/helpers/private-home.js, a
// root hook in .mocharc.js): HOME and USERPROFILE name it for the run, so a
// server a test starts without --moduleDataPath writes its modules' data
// there, never into the real home's .countinghouse (ch-local's own). Pinned
// here end to end: a server started with no --moduleDataPath loads a module
// under a name no other run uses, and its data folder is made in the run's
// home, none in the real one. (Only that name is looked for in the real
// home: on a shared machine ch-local, or a run without the hook, may write
// there meanwhile.)
//
// The check that the variables were switched comes first, before any server
// starts: a run without the hook fails there and writes nothing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const privateHome = require('../helpers/private-home');
const {ROOT, startServer, stopServer} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {forFile} = require('../helpers/test-tmp');
const {pinRootAuth} = require('../helpers/root-auth');

const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'write-position-probe');
const PORT = testPort(9860);

// (under: p is dir itself or inside it)
const under = (p, dir) => { const r = path.relative(dir, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

describe('fs-broker 46: every mocha run writes into a home of its own', function() {
  const rootPin = pinRootAuth();
  this.timeout(60000);
  // (the module's tree outside the repository, as a module a runtime loads is: test-tmp's os.tmpdir() base)
  const tmp = forFile(['ph46-'], {base: os.tmpdir()});

  it('HOME and USERPROFILE name the run\'s own home, outside the repository and the temp directory', () => {
    const home = privateHome.home();
    assert.ok(typeof(home) === 'string', 'the root hook ran');
    for (const v of ['HOME', 'USERPROFILE']) {
      assert.strictEqual(process.env[v], home, v);
      assert.notStrictEqual(process.env[v], privateHome.original[v], `${v} is not the run's original`);
    }
    assert.strictEqual(os.homedir(), home);
    // (in the real home, or, where it can't take one, the folder that holds the checkout)
    const place = privateHome.madeIn();
    assert.ok(privateHome.places().includes(place), String(place));
    assert.strictEqual(path.dirname(home), fs.realpathSync.native(place));
    assert.ok(!under(home, ROOT) && !under(home, fs.realpathSync.native(os.tmpdir())), home);
  });

  // (a real home that can't take one -- unset, read-only, missing -- gives the folder that holds the checkout; the run
  // doesn't fail for it. In a child, so this run's own home is untouched)
  it('a real home that can\'t take one gives the folder that holds the checkout, removed after', () => {
    const {spawnSync} = require('child_process');
    const missing = path.join(tmp.mkdtemp('ph46-'), 'no-such-home');
    const helper = path.join(ROOT, 'test', 'helpers', 'private-home.js');
    const script = `const ph = require(${JSON.stringify(helper)}); ph.mochaHooks.beforeAll();
const made = {home: ph.home(), madeIn: ph.madeIn(), env: process.env.HOME}; ph.mochaHooks.afterAll();
made.left = require('fs').existsSync(made.home); console.log(JSON.stringify(made));`;
    const r = spawnSync(process.execPath, ['-e', script], {env: Object.assign({}, process.env, {HOME: missing, USERPROFILE: missing}),
      encoding: 'utf8', timeout: 30000, windowsHide: true});
    assert.strictEqual(r.status, 0, r.stderr);
    const made = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.strictEqual(made.madeIn, path.dirname(ROOT));
    assert.strictEqual(path.dirname(made.home), fs.realpathSync.native(path.dirname(ROOT)));
    assert.strictEqual(made.env, made.home);
    assert.ok(made.left === false, `${made.home} was removed`);
  });

  describe('a server started with no --moduleDataPath', () => {
    let server = null;
    // (the server's exit waited for, bounded, before its tree goes: on Windows a killed process can hold its files a moment)
    after(() => {
      const proc = server;
      if (proc == null || proc.exitCode != null || proc.signalCode != null) return undefined;
      const gone = new Promise((resolve) => proc.once('exit', resolve));
      stopServer(proc);
      return Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
    });

    it('makes its module\'s data folder in the run\'s home, none in the real home', async () => {
      // (first, before anything is written: a run without the hook stops here)
      const home = privateHome.home();
      assert.ok(home != null && process.env.HOME === home && process.env.USERPROFILE === home, 'HOME is the run\'s own');
      const name = `private-home-guard-${crypto.randomBytes(6).toString('hex')}`;
      const real = path.join(privateHome.realHome(), '.countinghouse');
      const realData = path.join(real, 'module_data');

      const tree = tmp.mkdtemp('ph46-');
      const dir = path.join(tree, name);
      fs.cpSync(FIXTURE, dir, {recursive: true});
      for (const [file, field] of [['package.json', null], ['api.json', 'device']]) {
        const p = path.join(dir, file);
        const json = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (field == null) json.name = name; else json[field].friendlyName = name;
        fs.writeFileSync(p, JSON.stringify(json));
      }

      // (where a module's data folder is made is main's, alike under either mode: the default's, named)
      // (the server works in the test's own tree: no file it makes lands at the repository root)
      server = await startServer(PORT, ['--workerThread', '--moduleSandbox', 'enforce', '--loadModule', dir], {cwd: tree});
      // (the folder is made after the load is said: the folder asserted is waited for, bounded)
      const mine = path.join(home, '.countinghouse', 'module_data', name, 'data');
      const until = Date.now() + 20000;
      while (!fs.existsSync(mine) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(fs.existsSync(mine), `${mine} was made`);

      assert.ok(!fs.existsSync(path.join(realData, name)), 'none in the real home');
    });
  });

  tmp.hooks();
  rootPin.hooks();
});
