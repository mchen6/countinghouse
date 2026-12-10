'use strict';
// --remoteCredentials and --modulePolicy in a spelling the start places:
// the server places each file once, at start, by its folder's real path
// (lib/config-files.js), reads it there, and the file broker protects it there: what it read shows in its
// lines (the policy's limit, the credentials' variable), and a module that
// declares that file's folder writable is refused that folder, under audit
// and enforce, and with --hardened (where the relaunched server takes its
// parent's places). A link changed after the start leads neither the policy
// a reload reads nor the protection anywhere else. A policy the start didn't
// place, swapped in through a link (a mounted config map's update), is read
// anew by a reload. A link on the way to a placed file, in the module data
// folder, stops the start.
//
// Ports 9890 (audit), 9891 (enforce), 9892 (enforce, --hardened), 9893
// (enforce, a config map's swap), 9894 (a start refused).
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const {ROOT, exitedAndDrained, startServer, stopServer, mcpCall, post, track, stopOn, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const {whenHardened} = require('../helpers/hardened-node');
const {spawn} = require('child_process');

// (outside countinghouse's own tree, as an operator's folders are)
const trees = require('../helpers/test-tmp').forFile(['.ch-cfgplace-'], {base: os.homedir()});
// what the server says of a module the policy it read doesn't approve
const UNAPPROVED = 'but --modulePolicy approves none of it';
// what the server says of the files it read: the placed policy's limit, in
// each load's effective permissions, and the variable the placed credentials
// read, of the three the module declares
const EFFECTIVE = 'module sandbox: deny-probe effective permissions ';
const READ_BY = (token) => `module sandbox: deny-probe: env ${token} denied: a credentials allowance reads it`;
const TOKENS = ['FAKE_TOKEN_REAL', 'FAKE_TOKEN_BY_NAME', 'FAKE_TOKEN_OTHER'];
// what a write in the refused folder answers: the files the server reads,
// and a file beside them
const WROTE = {
  'audit': {'creds.json': 'EACCES', 'policy.json': 'EACCES', 'beside.txt': 'EACCES'},
  'enforce': {'creds.json': 'EACCES', 'policy.json': 'EACCES', 'beside.txt': 'ENOENT'},
  'enforce, --hardened': {'creds.json': 'EACCES', 'policy.json': 'EACCES', 'beside.txt': 'ENOENT'}
};
function sawRead(output) {
  const effective = output.split('\n').filter((l) => l.includes(EFFECTIVE));
  return {loads: effective.length > 0, limit: effective.every((l) => /diskEntries\\?":4321\b/.test(l)), tokens: TOKENS.filter((t) => output.includes(READ_BY(t)))};
}

const KEY     = 'config-placed-debug-key';
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'deny-probe');
const NAME    = 'deny-probe';
const tool    = (a) => `deny_probe_probeservice_${a.toLowerCase()}`;

function world(tag) {
  const base = trees.mkdtemp(`.ch-cfgplace-${tag}-`);
  const at = (...p) => path.join(base, ...p);
  const w = {base, x: at('data', 'x'), cfg: at('cfg'), other: at('other'), rw: at('rw'), modules: at('modules'), moduleData: at('module_data'), store: at('store')};
  for (const d of [path.join(w.x, 'sub'), path.join(w.other, 'sub'), w.cfg, w.rw, w.modules]) fs.mkdirSync(d, {recursive: true});
  // the policy the server reads approves the module as declared; the ones
  // in <base>/cfg and <base>/other don't
  const approve = JSON.stringify({limits: {diskEntries: 4321}, modules: {[NAME]: {approve: 'as-declared'}}});
  const none = JSON.stringify({modules: {}});
  for (const [dir, policy, token] of [[w.x, approve, 'FAKE_TOKEN_REAL'], [w.cfg, none, 'FAKE_TOKEN_BY_NAME'], [w.other, none, 'FAKE_TOKEN_OTHER']]) {
    fs.writeFileSync(path.join(dir, 'policy.json'), policy);
    fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({'https://api.example.invalid': [token]}));
  }
  fs.symlinkSync(path.join(w.x, 'sub'), path.join(w.cfg, 'to-sub'));
  w.fixture = path.join(w.modules, NAME);
  fs.cpSync(FIXTURE, w.fixture, {recursive: true});
  const pkgPath = path.join(w.fixture, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  // a folder of its own, and the folder that holds the files the server reads
  pkg.countinghouse.permissions.fs = [{path: w.rw, access: 'rw'}, {path: w.x, access: 'rw'}];
  pkg.countinghouse.permissions.env = TOKENS;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  w.before = {creds: fs.readFileSync(path.join(w.x, 'creds.json'), 'utf8'), policy: fs.readFileSync(path.join(w.x, 'policy.json'), 'utf8')};
  return w;
}

describe('sandbox 91: a config file the server reads is placed once, by its folder\'s real path', function() {
  this.timeout(180000);
  if (process.platform === 'win32') return;   // (POSIX only)

  [['audit', testPort(9890), false], ['enforce', testPort(9891), false], ['enforce', testPort(9892), true]].forEach(([mode, port, hardened]) => {
    const label = `${mode}${hardened ? ', --hardened' : ''}`;
    (hardened ? whenHardened(describe) : describe)(label, () => {
      let w = null;
      let server = null;
      const call = (action, args) => mcpCall(port, KEY, tool(action), args).then(toolOutput);
      before(async () => {
        w = world(`${mode}${hardened ? '-h' : ''}`);
        server = await startServer(port, ['--workerThread', '--debug', '--debugKey', KEY, '--authoringTools', '--modulePath', w.modules,
          '--moduleDataPath', w.moduleData, '--store', 'local', '--storePath', w.store, '--moduleSandbox', mode,
          '--remoteCredentials', `${w.cfg}/to-sub/../creds.json`, '--modulePolicy', `${w.cfg}/to-sub/../policy.json`, '--loadModule', w.fixture]
          .concat(hardened ? ['--hardened'] : []));
      });
      after(() => stopServer(server));

      it('the server reads the files the paths open: the policy\'s limit, and the credentials\' variable', () => {
        assert.deepStrictEqual(sawRead(server.output), {loads: true, limit: true, tokens: ['FAKE_TOKEN_REAL']}, server.output.slice(-2000));
        if (mode === 'enforce') assert.ok(!server.output.includes(UNAPPROVED), server.output.slice(-2000));
      });

      it('the folder that holds the files the server reads is refused to the module: neither file can be written', async () => {
        const codes = {};
        for (const f of ['creds.json', 'policy.json', 'beside.txt']) {
          codes[f] = (await call('write', {path: path.join(w.x, f), content: 'planted'})).code;
        }
        const x = fs.realpathSync(w.x);
        const refused = server.output.split('\n').filter((l) => l.includes(`module sandbox: ${NAME} file refused ${x} (overlaps countinghouse's ${x}${path.sep}`)).length > 0;
        assert.deepStrictEqual({codes, refused}, {codes: WROTE[label], refused: true}, server.output.slice(-3000));
        assert.deepStrictEqual({creds: fs.readFileSync(path.join(w.x, 'creds.json'), 'utf8'), policy: fs.readFileSync(path.join(w.x, 'policy.json'), 'utf8')}, w.before);
        assert.ok(!fs.existsSync(path.join(w.x, 'beside.txt')));
      });

      // (a declared folder isn't granted under --hardened: its writes are
      // refused there whatever the policy says)
      const own = 'its own folder is kept, as the policy the server reads approves it';
      (hardened ? it.skip : it)(hardened ? `${own} (not under --hardened: a declared folder isn't granted there)` : own, async () => {
        assert.deepStrictEqual(await call('write', {path: path.join(w.rw, 'mine.txt'), content: 'x'}), {ok: true, code: null});
      });

      it('a link changed after the start: a reload still reads the policy placed at start, and the files placed then stay refused', async () => {
        fs.unlinkSync(path.join(w.cfg, 'to-sub'));
        fs.symlinkSync(path.join(w.other, 'sub'), path.join(w.cfg, 'to-sub'));
        // (what the reload's load says, after what the start's said)
        const mark = server.output.length;
        const reload = await post(port, KEY, '/reload-module', {path: w.fixture});
        assert.ok(reload.status < 300, JSON.stringify(reload.body));
        for (const until = Date.now() + 10000; !server.output.slice(mark).includes(EFFECTIVE) && Date.now() < until;) await new Promise((r) => setTimeout(r, 100));
        if (!hardened) assert.deepStrictEqual(await call('write', {path: path.join(w.rw, 'again.txt'), content: 'x'}), {ok: true, code: null});
        if (mode === 'enforce') assert.ok(!server.output.includes(UNAPPROVED), server.output.slice(-2000));
        assert.deepStrictEqual(sawRead(server.output.slice(mark)), {loads: true, limit: true, tokens: ['FAKE_TOKEN_REAL']}, server.output.slice(-2000));
        assert.strictEqual((await call('write', {path: path.join(w.x, 'creds.json'), content: 'planted'})).code, WROTE[label]['creds.json']);
        assert.deepStrictEqual({creds: fs.readFileSync(path.join(w.x, 'creds.json'), 'utf8'), policy: fs.readFileSync(path.join(w.x, 'policy.json'), 'utf8')}, w.before);
      });
    });
  });

  describe('enforce, a policy updated as a mounted config map', () => {
    const port = testPort(9893);
    let w = null;
    let server = null;
    const call = (action, args) => mcpCall(port, KEY, tool(action), args).then(toolOutput);
    before(async () => {
      w = world('k8s');
      // <base>/k8s/policy.json -> ..data/policy.json, ..data -> ..t1 (which
      // approves the module); ..t2 doesn't
      const k8s = path.join(w.base, 'k8s');
      fs.mkdirSync(path.join(k8s, '..t1'), {recursive: true});
      fs.mkdirSync(path.join(k8s, '..t2'));
      fs.copyFileSync(path.join(w.x, 'policy.json'), path.join(k8s, '..t1', 'policy.json'));
      fs.writeFileSync(path.join(k8s, '..t2', 'policy.json'), JSON.stringify({modules: {}}));
      fs.symlinkSync('..t1', path.join(k8s, '..data'));
      fs.symlinkSync(path.join('..data', 'policy.json'), path.join(k8s, 'policy.json'));
      w.k8s = k8s;
      server = await startServer(port, ['--workerThread', '--debug', '--debugKey', KEY, '--authoringTools', '--modulePath', w.modules,
        '--moduleDataPath', w.moduleData, '--store', 'local', '--storePath', w.store, '--moduleSandbox', 'enforce',
        '--modulePolicy', path.join(k8s, 'policy.json'), '--loadModule', w.fixture]);
    });
    after(() => stopServer(server));

    it('a reload after the update reads the new policy: the folder it no longer approves is refused', async () => {
      assert.deepStrictEqual(await call('write', {path: path.join(w.rw, 'mine.txt'), content: 'x'}), {ok: true, code: null});
      fs.symlinkSync('..t2', path.join(w.k8s, '..data.new'));
      fs.renameSync(path.join(w.k8s, '..data.new'), path.join(w.k8s, '..data'));
      fs.rmSync(path.join(w.k8s, '..t1'), {recursive: true});
      const reload = await post(port, KEY, '/reload-module', {path: w.fixture});
      assert.ok(reload.status < 300, JSON.stringify(reload.body));
      assert.strictEqual((await call('write', {path: path.join(w.rw, 'again.txt'), content: 'x'})).ok, false);
      assert.ok(!fs.existsSync(path.join(w.rw, 'again.txt')));
      // (and says so: what the rows above look for is there to be seen)
      // (its stdout and the answer have no order: the log is waited for, with a bound)
      await waitFor(() => server.output.includes(UNAPPROVED), 10000, 'the unapproved line', () => server.output.slice(-2000));
    });
  });

  describe('a start refused', () => {
    const port = testPort(9894);
    after(() => stopOn(port));
    // (a start, detached and recorded as a server: stopped on every path)
    const refusedStart = (w, args) => new Promise((resolve) => {
      const child = track(spawn(process.execPath, [path.join(ROOT, 'framework.js'), '--workerThread', '--bindAddr', '127.0.0.1', '--port', String(port),
        '--modulePath', w.modules, '--moduleDataPath', w.moduleData, '--store', 'local', '--storePath', w.store, '--moduleSandbox', 'enforce'].concat(args),
      {cwd: w.base, stdio: ['ignore', 'pipe', 'pipe'], detached: true}), port);
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdout.resume();
      const bound = setTimeout(() => { stopOn(port); }, 60000);
      exitedAndDrained(child, (status) => resolve({status, stderr}), () => clearTimeout(bound));
    });
    for (const [flag, file] of [['--remoteCredentials', 'creds.json'], ['--modulePolicy', 'policy.json']]) {
      for (const [how, make] of [['not JSON', (f) => fs.writeFileSync(f, 'not JSON')], ['missing', (f) => fs.unlinkSync(f)]]) {
        it(`${flag}, ${how}: the start is refused, the file named as given`, async () => {
          const w = world(`bad-${file.split('.')[0]}-${how.split(' ')[0]}`);
          make(path.join(w.x, file));
          const given = `${w.cfg}/to-sub/../${file}`;
          const r = await refusedStart(w, [flag, given]);
          assert.deepStrictEqual({status: r.status, given: r.stderr.includes(flag) && r.stderr.includes(given), placed: r.stderr.includes(path.join(fs.realpathSync(w.x), file))},
            {status: 2, given: true, placed: false}, r.stderr);
        });
      }
    }
    it('a link on the way to a placed file, in the module data folder: the start is refused, the link named', async () => {
      const w = world('link-in-data');
      const data = path.join(fs.realpathSync(w.base), 'module_data');
      fs.mkdirSync(data);
      fs.symlinkSync(path.join(w.x, 'sub'), path.join(data, 'lnk'));
      const given = `${data}/lnk/../policy.json`;
      const r = await refusedStart(w, ['--modulePolicy', given]);
      assert.deepStrictEqual({status: r.status, said: r.stderr.includes(`holds ${path.join(data, 'lnk')}, a link on the way to --modulePolicy (${given})`)},
        {status: 2, said: true}, r.stderr);
    });
  });

  trees.hooks();
});
