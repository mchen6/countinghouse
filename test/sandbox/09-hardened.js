// --hardened re-launches under Node's permission model: a module cannot read
// the process's memory or environment files, and every module must live
// under --modulePath.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const {ROOT, exitedAndDrained, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');
const {toolOutput, toolErrorCode} = require('../helpers/tool-result');
const {CAPTURE_SOURCE} = require('../helpers/lockdown-worker');
const {startStandIn} = require('../helpers/lazy-net-stand-in');

const KEY = 'aabbcc';

function moduleRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-'));
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'sandbox-probe'), path.join(root, 'sandbox-probe'), {recursive: true});
  // A handler that reads a file it names, so the test can aim it at /proc.
  fs.writeFileSync(path.join(root, 'sandbox-probe', 'handlers', 'probeService', 'attempt.js'),
    'module.exports = async (input) => { try { require("fs").readFileSync(input.arg); return {output: {outcome: "allowed", code: null}}; }' +
    ' catch (e) { return {output: {outcome: "failed", code: String(e.code)}}; } };');
  return root;
}

// The descriptor routes, each aimed at a descriptor number no process has.
const FD_ATTEMPT = `const net = require('net');
const FD = 999999;
${CAPTURE_SOURCE}
const forms = {
  option: () => new net.Socket({fd: FD}),
  number: () => new net.Socket(FD),
  connect: () => net.connect({fd: FD}),
  createConnection: () => net.createConnection({fd: FD}),
  request: () => require('http').request({host: '127.0.0.1', port: 1, fd: FD}),
  arraySocket: () => new net.Socket(Object.assign([], {fd: FD})),
  arrayConnect: () => net.connect(Object.assign([], {fd: FD})),
  arrayListen: () => net.createServer().listen(Object.assign([], {fd: FD})),
  tcpOpen: () => new (capture.TCP().constructor)(0).open(FD),
  pipeOpen: () => new (capture.Pipe().constructor)(0).open(FD),
  udpOpen: () => new (capture.UDP().constructor)().open(FD),
  socketCtor: () => new (net.Socket.prototype.constructor)(FD),
  ttyWriteCtor: () => new (require('tty').WriteStream.prototype.constructor)(FD),
  ttyReadCtor: () => new (require('tty').ReadStream.prototype.constructor)(FD),
  ttySuper: () => new (Object.getPrototypeOf(require('tty').WriteStream))(FD),
  tlsSuper: () => new (Object.getPrototypeOf(require('tls').TLSSocket))(FD),
};
module.exports = async (input) => {
  try {
    if (input.arg === 'getter') {
      let reads = 0;
      const s = new net.Socket({get fd() { return reads++ > 0 ? FD : undefined; }});
      return {output: {outcome: s._handle == null ? 'not adopted' : 'adopted', reads: reads}};
    }
    forms[input.arg]();
    return {output: {outcome: 'allowed', code: null}};
  } catch (e) {
    return {output: {outcome: e.code === 'ERR_ACCESS_DENIED' ? 'blocked' : 'allowed', code: String(e.code)}};
  }
};
`;

async function startFdProbe(root) {
  fs.writeFileSync(path.join(root, 'sandbox-probe', 'handlers', 'probeService', 'attempt.js'), FD_ATTEMPT);
  return startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
    '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
}
const fdAttempt = async (form) => toolOutput(await mcpCall(testPort(9614), KEY, 'sandbox_probe_probeservice_attempt', {what: 'socket', arg: form}));

describe('sandbox 09: --hardened', function() {
  this.timeout(90000);
  let server = null;
  let root = null;
  beforeEach(() => { root = moduleRoot(); });
  afterEach(() => { stopServer(server); server = null; fs.rmSync(root, {recursive: true, force: true}); });

  // (the test's probe hands module code the runtime's modules: never with
  // --hardened, the reviewer's ruling on #434)
  it('refuses --testLateLoads with --hardened, before anything starts', () => {
    const {spawnSync} = require('child_process');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--port', String(testPort(9614)), '--hardened', '--testLateLoads', '--workerThread',
      '--modulePath', root], {cwd: ROOT, encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /--testLateLoads is a test-only probe: it cannot be used with --hardened/);
  });

  // The relaunched server reads its parent's hand-over on fd 3 before it
  // does anything else; one that is not a hand-over (empty, not JSON, or
  // JSON without its links) stops it with exit 2 and one line, which the
  // parent passes on as its own exit. Before, the throw reached the
  // process's uncaughtException handler, which only logs: the server exited 0.
  // (no descriptor 3 at all: its read's error code, in the same one line)
  for (const [what, sent] of [['empty', ''], ['not JSON', 'not a hand-over'], ['JSON without its links', '{}'], ['no descriptor', null]]) {
    it(`a hand-over that is not one (${what}) stops the relaunched server with exit 2`, async () => {
      const {spawn} = require('child_process');
      const r = await new Promise((resolve, reject) => {
        // (the relaunch's own grants for reading the hand-over)
        const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${ROOT}`, ...require('../../lib/hardened-launch').readerFlags(), path.join(ROOT, 'framework.js'), '--stdio=true', '--workerThread', '--moduleSandbox', 'enforce'],
          {cwd: ROOT, env: Object.assign({}, process.env, require('../../lib/hardened-realpaths').childEnv()),
            stdio: sent === null ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
        let stderr = '';
        child.stderr.on('data', (c) => { stderr += c; });
        // (a server that started anyway is stopped, its whole group)
        const bound = setTimeout(() => {
          try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
          reject(new Error(`still running after 30 s: ${stderr}`));
        }, 30000);
        child.on('error', (e) => { clearTimeout(bound); reject(e); });
        exitedAndDrained(child, (status) => resolve({status, stderr}), () => clearTimeout(bound));
        // (a child that ended before reading is its exit's to say, not the write's)
        if (sent !== null) {
          child.stdio[3].on('error', () => {});
          child.stdio[3].end(sent);
        }
      });
      assert.strictEqual(r.status, 2, r.stderr);
      // (the one line, once, and no stack: a warning Node prints may stand beside it)
      const said = r.stderr.split('\n').filter((l) => l.includes('hand-over'));
      assert.strictEqual(said.length, 1, r.stderr);
      assert.match(said[0], sent === null ?
        /^--hardened: the hand-over from the relaunching process (?:could not be read \([\w ]+\)|is not one); the server does not start$/ :
        /^--hardened: the hand-over from the relaunching process is not one; the server does not start$/);
      assert.ok(!/^\s+at /m.test(r.stderr), r.stderr);
    });
  }

  // in-place loading isn't available under --hardened in this release: its
  // roots are not granted, so it is refused at the start with that reason,
  // never half-supported
  // (a bare or empty flag too: refused by its being given, never its value;
  // and the control channel, in the same message)
  for (const flags of [['--modulesRoot', 'm'], ['--modulesRoot'], ['--modulesRoot', 'm', '--controlChannel', 'ipc'], ['--controlChannel', 'ipc']]) {
    it(`refuses ${flags.filter((f) => f.startsWith('--')).join(' and ')}${flags.length === 1 || flags[1] === '' ? ' (bare or empty)' : ''} with --hardened, before anything starts`, () => {
      const {spawnSync} = require('child_process');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--port', String(testPort(9614)), '--hardened', '--workerThread',
        '--modulePath', root].concat(flags.map((f) => (f.startsWith('--') || f === '' || f === 'ipc' ? f : path.join(root, f)))), {cwd: ROOT, encoding: 'utf8', timeout: 30000});
      assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /in-place loading isn't available under --hardened in this release/);
      for (const f of flags.filter((x) => x.startsWith('--'))) assert.ok(r.stderr.includes(f), r.stderr);
    });
  }
  // M6 (#413 rev 3 section 16, rule 7): --packsRoot went with the pack
  // form; given at all (a bare or empty one too), with --hardened or not,
  // the start stops, naming what ch-local passes now
  for (const flags of [['--packsRoot', 'p'], ['--packsRoot', ''], ['--hardened', '--packsRoot', 'p']]) {
    it(`refuses ${flags.join(' ')} before anything starts: no longer taken`, () => {
      const {spawnSync} = require('child_process');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--port', String(testPort(9614)), '--workerThread',
        '--modulePath', root].concat(flags.map((f) => (f === 'p' ? path.join(root, f) : f))), {cwd: ROOT, encoding: 'utf8', timeout: 30000});
      assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stderr, /--packsRoot is no longer taken: the pack form is gone; ch-local passes --modulesRoot/);
    });
  }

  // (under audit, whose broker lets a read through: the permission model's
  // own block, beneath it, which the module gets as the broker's answer,
  // ENOENT; under enforce the broker answers the file as missing first --
  // the next case)
  // (the flag given with its value too: the same server, as hardened)
  for (const flag of [['--hardened'], ['--hardened=true'], ['--hardened', 'true']]) whenHardened(it)(`${flag.join(' ')} runs under the permission model and blocks /proc/self/environ and /proc/self/mem`, async () => {
    server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', ...flag, '--moduleSandbox', 'audit',
      '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
    assert.ok(server.output.includes('module sandbox: hardened -- running under --permission'), server.output.slice(-2000));
    for (const file of ['/proc/self/environ', '/proc/self/mem']) {
      const r = await mcpCall(testPort(9614), KEY, 'sandbox_probe_probeservice_attempt', {what: 'read', arg: file});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'failed', code: 'ENOENT'}, `${file}: ${JSON.stringify(r)}`);
    }
  });

  // (a first spawn, its data directory not made yet under a --moduleDataPath
  // not made yet either: the overlap check never resolves above the grant
  // root; the high review of #452)
  whenHardened(it)('a first spawn under a --moduleDataPath not made yet', async () => {
    // (in --modulePath, beside the modules: in no module's code)
    const store = path.join(root, 'fresh', 'nested', 'store');
    server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
      '--modulePath', root, '--moduleDataPath', store, '--loadModule', path.join(root, 'sandbox-probe')]);
    // (the module ran: the broker answers the host file as missing)
    const r = await mcpCall(testPort(9614), KEY, 'sandbox_probe_probeservice_attempt', {what: 'read', arg: '/proc/self/environ'});
    assert.strictEqual(r.isError, false, `${JSON.stringify(r)} ${server.output.slice(-2000)}`);
    assert.strictEqual(toolOutput(r).code, 'ENOENT', JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(store, 'sandbox-probe')), server.output.slice(-2000));
  });

  whenHardened(it)('refuses a module outside --modulePath', async () => {
    server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--authoringTools',
      '--modulePath', root]);
    const r = await mcpCall(testPort(9614), KEY, 'countinghouse_load_module',
      {path: path.join(ROOT, 'test', 'fixtures', 'handler-map-convention'), name: 'handler-map-convention', version: '1.0.0'});
    assert.strictEqual(toolErrorCode(r), 'MODULE_PATH_OUTSIDE_ROOT', JSON.stringify(r));
  });

  whenHardened(it)('refuses a module outside --modulePath on restart, reload, and through a symlink', async () => {
    server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--authoringTools',
      '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
    const outside = path.join(ROOT, 'test', 'fixtures', 'sandbox-probe');
    fs.symlinkSync(outside, path.join(root, 'linked-probe'));
    const restart = await post(testPort(9614), KEY, '/restart-module', {path: outside, name: 'sandbox-probe', version: '1.0.0'});
    assert.ok(JSON.stringify(restart.body).includes('MODULE_PATH_OUTSIDE_ROOT'), JSON.stringify(restart));
    const reload = await post(testPort(9614), KEY, '/reload-module', {path: outside});
    assert.ok(JSON.stringify(reload.body).includes('MODULE_PATH_OUTSIDE_ROOT'), JSON.stringify(reload));
    const linked = await mcpCall(testPort(9614), KEY, 'countinghouse_load_module',
      {path: path.join(root, 'linked-probe'), name: 'sandbox-probe', version: '1.0.0'});
    assert.strictEqual(toolErrorCode(linked), 'MODULE_PATH_OUTSIDE_ROOT', JSON.stringify(linked));
    // The running module was left alone by all three.
    const r = await mcpCall(testPort(9614), KEY, 'sandbox_probe_probeservice_env', {});
    assert.strictEqual(r.isError, false, JSON.stringify(r));
  });

  // Review Focus 5.
  whenHardened(it)('accepts a relative --loadModule path that resolves inside --modulePath', async () => {
    server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened',
      '--modulePath', root, '--loadModule', path.relative(ROOT, path.join(root, 'sandbox-probe'))]);
    const r = await mcpCall(testPort(9614), KEY, 'sandbox_probe_probeservice_env', {});
    assert.strictEqual(r.isError, false, JSON.stringify(r));
  });

  // The default file auth provider reads ./auth.json, and writes it with a
  // demo key on first run; neither may be blocked by the permission model.
  whenHardened(it)('starts with the default file auth, first run and after', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-cwd-'));
    try {
      for (const run of ['first', 'second']) {
        server = await startServer(testPort(9614), ['--workerThread', '--hardened', '--modulePath', root], {cwd: cwd});
        assert.ok(fs.existsSync(path.join(cwd, 'auth.json')), `${run} run: ${server.output.slice(-2000)}`);
        stopServer(server);
        server = null;
      }
    } finally {
      fs.rmSync(cwd, {recursive: true, force: true});
    }
  });

  // CHUtil's HTTP library, for a module that declares net, loads at the
  // worker's set-options, before the lockdown (#194's PR 1, ruling (b); see
  // test/sandbox/40): its files are read under the permission model too. The
  // fixture declares 127.0.0.1 and a policy approves it; the stand-in is an
  // ephemeral loopback server.
  whenHardened(it)('CHUtil.request works under --hardened, its library loaded before module code', async () => {
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'lazy-net-probe'), path.join(root, 'lazy-net-probe'), {recursive: true});
    // (the policy in a folder of its own: a start refuses a file it only reads inside a folder modules write in)
    const policyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-policy-'));
    const policy = path.join(policyDir, 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({modules: {'lazy-net-probe': {approve: 'as-declared'}}}));
    let standIn = null;
    try {
      standIn = await startStandIn();
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
        '--modulePolicy', policy, '--modulePath', root, '--loadModule', path.join(root, 'lazy-net-probe')]);
      const probe = async (args) => toolOutput(await mcpCall(testPort(9614), KEY, 'lazy_net_probe_netservice_probe', args));
      // (module code no longer sees the runtime's files, #194's PR 2, and
      // the test's probe is refused under --hardened: that the request is
      // answered, under enforce, where a load after the lockdown is refused
      // by the net, is what shows the library loaded before module code)
      assert.deepStrictEqual((await probe({what: 'loaded'})).loaded, {request: false});
      const r = await probe({what: 'request', url: `${standIn.base}/`});
      assert.deepStrictEqual([r.outcome, r.status, r.body], ['ok', 200, 'ok'], JSON.stringify(r));
    } finally {
      if (standIn != null) await standIn.close();
      fs.rmSync(policyDir, {recursive: true, force: true});
    }
  });

  // The broker under the permission model: a module writes and reads /data.
  // --moduleDataPath is a sibling of the install dir whose name extends it
  // (<repo>_data-…), the grant layout that tripped Node 24's prefix bug
  // (test/fs-broker/10-permission-prefix.js) with the default under $HOME.
  whenHardened(it)('a module writes and reads /data under --hardened', async () => {
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'fs-probe'), path.join(root, 'fs-probe'), {recursive: true});
    const data = `${fs.realpathSync(ROOT)}_data-${process.pid}`;
    try {
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened',
        '--modulePath', root, '--moduleDataPath', data, '--loadModule', path.join(root, 'fs-probe')]);
      const w = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_write', {path: '/data/x', content: 'hardened'});
      assert.deepStrictEqual(toolOutput(w), {ok: true, code: null}, JSON.stringify(w));
      const r = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_read', {path: '/data/x'});
      assert.deepStrictEqual(toolOutput(r), {content: 'hardened', code: null});
      assert.strictEqual(fs.readFileSync(path.join(data, 'fs-probe', 'data', 'x'), 'utf8'), 'hardened');
    } finally {
      fs.rmSync(data, {recursive: true, force: true});
    }
  });

  // Load, restart and file I/O under --hardened with enforce live: every
  // main-thread and worker path, with the loader's grants acting on files
  // inside the grant roots, never on a root itself (plan 3, Task 4).
  whenHardened(it)('a module restarts and still reads /data under --hardened (enforce)', async () => {
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'fs-probe'), path.join(root, 'fs-probe'), {recursive: true});
    const data = `${fs.realpathSync(ROOT)}_data-${process.pid}`;
    try {
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
        '--modulePath', root, '--moduleDataPath', data, '--loadModule', path.join(root, 'fs-probe')]);
      await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_write', {path: '/data/x', content: 'kept'});
      const restarted = await post(testPort(9614), KEY, '/restart-module', {name: 'fs-probe'});
      assert.strictEqual(restarted.status, 200, JSON.stringify(restarted.body));
      await waitFor(async () => {
        const r = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_read', {path: '/data/x'});
        return r.isError === false && toolOutput(r).content === 'kept';
      }, 15000, 'read after restart');
      const where = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_where', {});
      // (its own folder in its own form: on Windows <V>:\app on the
      // virtual drive, lib/fs-broker/virtual-drive.js; elsewhere /app)
      const dirname = toolOutput(where).dirname;
      if (process.platform === 'win32') {
        const {ORDER} = require('../../lib/fs-broker/virtual-drive');
        assert.ok(ORDER.some((l) => dirname === `${l}:\\app\\handlers\\probeService`), JSON.stringify(where));
      } else {
        assert.strictEqual(dirname, '/app/handlers/probeService', JSON.stringify(where));
      }
    } finally {
      fs.rmSync(data, {recursive: true, force: true});
    }
  });

  // A folder given through a link: the server works in its real path, so it
  // is granted by that path too (a short 8.3 name on Windows is the same
  // case: L09's layout). (a link in a folder of its own, removed with it; on
  // Windows a junction, which needs no privilege)
  const linkTo = (target) => {
    const at = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-link-')), 'to');
    fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    return at;
  };
  whenHardened(it)('--hardened: a module folder given through a link loads', async () => {
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'fs-probe'), path.join(root, 'fs-probe'), {recursive: true});
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-data-'));
    const link = linkTo(root);
    try {
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
        '--modulePath', link, '--moduleDataPath', data, '--loadModule', path.join(link, 'fs-probe')]);
      const w = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_write', {path: '/data/x', content: 'through a link'});
      assert.deepStrictEqual(toolOutput(w), {ok: true, code: null}, JSON.stringify(w));
      const r = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_read', {path: '/data/x'});
      assert.deepStrictEqual(toolOutput(r), {content: 'through a link', code: null});
    } finally {
      fs.rmSync(path.dirname(link), {recursive: true, force: true});
      fs.rmSync(data, {recursive: true, force: true});
    }
  });

  whenHardened(it)('--hardened: a data folder given through a link is written and read', async () => {
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'fs-probe'), path.join(root, 'fs-probe'), {recursive: true});
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-data-'));
    const link = linkTo(data);
    try {
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
        '--modulePath', root, '--moduleDataPath', link, '--loadModule', path.join(root, 'fs-probe')]);
      const w = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_write', {path: '/data/x', content: 'through a link'});
      assert.deepStrictEqual(toolOutput(w), {ok: true, code: null}, JSON.stringify(w));
      const r = await mcpCall(testPort(9614), KEY, 'fs_probe_probeservice_read', {path: '/data/x'});
      assert.deepStrictEqual(toolOutput(r), {content: 'through a link', code: null});
      assert.strictEqual(fs.readFileSync(path.join(data, 'fs-probe', 'data', 'x'), 'utf8'), 'through a link');
    } finally {
      fs.rmSync(path.dirname(link), {recursive: true, force: true});
      fs.rmSync(data, {recursive: true, force: true});
    }
  });

  // (a link onto a folder the server only reads is refused as by its own
  // name: readOnlyInWriteFolders compares real paths, before the grants and
  // their real paths are made; pinned here, so the added grants never
  // undo it)
  whenHardened(it)('--hardened: a data folder given through a link to the device config folder refuses the start', async () => {
    const devices = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-devices-'));
    const link = linkTo(devices);
    try {
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
        '--modulePath', root, '--moduleDataPath', link, '--deviceConfigPath', devices], {expectExit: true});
      assert.strictEqual(server.exitCode, 2, server.output);
      assert.ok(server.output.includes('is the module data folder (--moduleDataPath)'), server.output);
    } finally {
      fs.rmSync(path.dirname(link), {recursive: true, force: true});
      fs.rmSync(devices, {recursive: true, force: true});
    }
  });

  whenHardened(it)('needs --workerThread', async () => {
    server = await startServer(testPort(9614), ['--no-workerThread', '--debug', '--hardened', '--modulePath', root], {expectExit: true});
    assert.strictEqual(server.exitCode, 2);
    assert.ok(server.output.includes('--hardened needs --workerThread'), server.output);
  });
});

// L1: the descriptor routes under --hardened, one server for all of them.
whenHardened(describe)('sandbox 09: --hardened descriptor routes', function() {
  this.timeout(90000);
  let server = null;
  let root = null;
  before(async () => { root = moduleRoot(); server = await startFdProbe(root); });
  after(() => { stopServer(server); fs.rmSync(root, {recursive: true, force: true}); });

  // L1: a descriptor given to net.Socket, as the fd option and as Node's
  // bare-number form. Under the permission model the native open(fd)
  // backstop cannot be taken from the bindings, so the entry points' checks
  // and the prototypes taken from instances (test/sandbox/36) are the guards.
  it('refuses a descriptor given to net.Socket, as an option and as a bare number', async () => {
    for (const form of ['option', 'number']) {
      assert.deepStrictEqual(await fdAttempt(form), {outcome: 'blocked', code: 'ERR_ACCESS_DENIED'}, form);
    }
  });

  // Review of #36: the check reads the options once, so an fd getter that
  // answers undefined to the check cannot answer a number to Node.
  it('reads an fd getter once: what the check saw is what Node gets', async () => {
    assert.deepStrictEqual(await fdAttempt('getter'), {outcome: 'not adopted', reads: 1});
  });

  // Review of #36: net.connect and createConnection build Node's internal
  // Socket, not the exported one, so the net.Socket guard never saw them
  // (the reviewer's probe on Node 24: zero hits). A module could guess the
  // main server's listening fd and "connect" with it; the failed connect's
  // destroy then closes the main thread's socket. http.request reaches the
  // same route through the agent's net.createConnection.
  it('refuses a descriptor given to net.connect, net.createConnection and http.request', async () => {
    for (const form of ['connect', 'createConnection', 'request']) {
      assert.deepStrictEqual(await fdAttempt(form), {outcome: 'blocked', code: 'ERR_ACCESS_DENIED'}, form);
    }
  });

  // Review of #36, round 2: Node reads an array that is not its own
  // normalised [options, cb] as an object of its own properties, so an
  // array with an fd property adopts it (on plain Node, new net.Socket(a)
  // reaches ERR_INVALID_FD_TYPE). The check reads it the same way.
  it('refuses a descriptor given as an array\'s fd property to net.Socket, net.connect and listen', async () => {
    for (const form of ['arraySocket', 'arrayConnect', 'arrayListen']) {
      assert.deepStrictEqual(await fdAttempt(form), {outcome: 'blocked', code: 'ERR_ACCESS_DENIED'}, form);
    }
  });

  // L1 round 4: the guards are Proxies, and a Proxy's prototype is its
  // target's, so prototype.constructor was the real constructor; tty builds
  // its handle from the fd with no open(fd), so no backstop saw it. A
  // subclass's [[Prototype]] is the constructor it extends: the real
  // net.Socket, behind tty's streams and TLSSocket.
  it('refuses a descriptor given to the constructors behind net.Socket and tty', async () => {
    for (const form of ['socketCtor', 'ttyWriteCtor', 'ttyReadCtor', 'ttySuper', 'tlsSuper']) {
      assert.deepStrictEqual(await fdAttempt(form), {outcome: 'blocked', code: 'ERR_ACCESS_DENIED'}, form);
    }
  });

  // Review of #36 (F1): a handle the module builds from an instance's
  // constructor; before this release its open(fd) was not guarded under
  // --hardened.
  it('refuses open(fd) on a TCP, a Pipe and a UDP handle the module builds', async () => {
    for (const form of ['tcpOpen', 'pipeOpen', 'udpOpen']) {
      assert.deepStrictEqual(await fdAttempt(form), {outcome: 'blocked', code: 'ERR_ACCESS_DENIED'}, form);
    }
  });
});
