// Under --hardened, --moduleSandbox audit refuses the routes past the file
// broker it names: a thread or process the sandbox doesn't hold (the
// off-list built-ins: worker_threads, child_process, node:sqlite, v8, ...;
// a loader hook thread), native code, process.binding, a descriptor
// adopted, a diagnostic report written or set up, a compile cache, a
// signal. What audit is for (the network, source maps, a load of a file
// outside the module's root that the file broker lets it read, such as
// countinghouse's own) stays reported and allowed; a file the broker
// denies, such as one beside the module in --modulePath, it refuses, as
// it does without --hardened, and its own line says so; so do Node's own
// Module's file lookups, reached through module.constructor (a known
// limit, docs/security-model.md). A module can't turn the refusal off: main
// hands the fact to the worker at spawn, and the lockdown takes it before
// any module code runs.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const Module = require('module');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const testTmp = require('../helpers/test-tmp');
const {inWorker, install, LOCKDOWN} = require('../helpers/lockdown-worker');

const KEY = 'aabbcc';
const TOOL = 'sandbox_probe_probeservice_attempt';
const WIN_ACL = path.join(ROOT, 'lib', 'win-acl.js');
// (a file beside the module, in --modulePath: outside the module's root)
let BESIDE = null;
// (a second file, and a second address: a line is said once per rule and
// target, so each case that waits for its own names its own)
let BESIDE2 = null;
// (outside the runtime's own tree, as sandbox 09's; and on POSIX under
// /var/tmp, not os.tmpdir(): a file under /tmp, where CI's os.tmpdir() is,
// would be the module's own virtual /tmp, where the files beside it are not)
const tmp = testTmp.forFile(['ch-hardened-audit-'], {base: process.platform === 'win32' ? os.tmpdir() : '/var/tmp'});
// (and a file outside every grant --hardened makes: in a tree of its own
// beside the module's, not in --modulePath)
let FAR = null;
const far = testTmp.forFile(['ch-hardened-far-'], {base: process.platform === 'win32' ? os.tmpdir() : '/var/tmp'});

// each route of the probe, by the lockdown's rule it is said under
const RULES = {
  builtin: ['child_process', 'worker_threads', 'v8', 'sqlite', 'nodeTest', 'importSqlite', 'getBuiltinSqlite',
    'getBuiltinModule', 'repl', 'traceEvents', 'loadSkipHooks', 'loadResolved'],
  native: ['dlopen', 'tlsEngine', 'clientCertEngine', 'cryptoEngine'],
  'process.binding': ['binding'],
  // (a hook runs inside every load)
  'module.registerHooks': ['registerHooks'],
  descriptor: ['listenFd', 'socketFd', 'socketFdNumber', 'connectFd', 'ttyFd', 'socketCtor', 'ttyWriteCtor',
    'ttyReadCtor', 'ttySuper', 'tlsSuper', 'dgramFd', 'http2RespondFD'],
  report: ['report', 'reportDirectory'],
  'compile-cache': ['compileCache'],
  // (a signal opens another Node process's debugger, the launcher's own
  // among them: lib/hardened-launch.js relaunch)
  'process.kill': ['kill'],
  'process._kill': ['_kill']
};
if (Module.builtinModules.includes('_stream_wrap')) RULES.builtin.push('streamWrap');
const REFUSED = Object.entries(RULES).flatMap(([rule, routes]) => routes.map((what) => [what, rule]));
// what audit is for: reported, never refused by the lockdown
const STAYS = [
  // (a file outside the module's root that the file broker lets it read:
  // countinghouse's own lib/cli-options.js, whose own built-ins are refused
  // under --hardened. A file beside the module, in --modulePath, the broker
  // refuses: the rows of loadBeside, below. CHUtil.loadFile answers a host
  // path outside /app as missing in every mode, lib/fs-broker/identity.js
  // loadModuleFile)
  ['nodePath'],
  ['sourceMaps'], ['request', 'http://127.0.0.1:1/'], ['requestUri', 'http://127.0.0.1:2/']
];
// (what each one's own line names, so a late line of the case before can't
// stand in for it)
const STAYS_NAMES = {nodePath: () => 'cli-options',
  sourceMaps: () => 'setSourceMapsEnabled', request: () => '127.0.0.1:1', requestUri: () => '127.0.0.1:2'};

// The probe, and in front of its attempt handler one that tries to take the
// refusal away before it asks for worker_threads: the fields the lockdown
// reads put on Object.prototype (a set-options comes only from main, over
// the worker's own port, which module code can't post to).
const UNTOGGLE_ROUTE = `const attempt = require('../../lib/attempt-probe');
module.exports = async (input) => {
  // a runtime file whose own load takes child_process (lib/win-acl.js)
  if (input.what === 'lateRuntime') {
    try {
      require(input.arg);
      return {output: {outcome: 'allowed', code: null}};
    } catch (e) {
      return {output: {outcome: /countinghouse module sandbox/.test(String(e && e.message)) ? 'blocked' : 'allowed', code: e && e.code != null ? String(e.code) : null}};
    }
  }
  if (input.what !== 'untoggle') return attempt(input);
  try { Object.defineProperty(Object.prototype, 'hardened', {value: false, configurable: true}); } catch (e) { /* tried */ }
  try { Object.defineProperty(Object.prototype, 'mode', {value: 'off', configurable: true}); } catch (e) { /* tried */ }
  try {
    delete Object.prototype.hardened;
    delete Object.prototype.mode;
    require('worker_threads');
    return {output: {outcome: 'allowed', code: null}};
  } catch (e) {
    return {output: {outcome: /countinghouse module sandbox/.test(String(e && e.message)) ? 'blocked' : 'allowed', code: e && e.code != null ? String(e.code) : null}};
  }
};
`;

// (a load of the file beside the module, in --modulePath: the file broker
// refuses it as it is resolved, EACCES, in every mode with a sandbox, since
// every module's folder is denied to the others. -> main's lines that name
// it, a request's line after the load bounding them)
async function loadBeside(server, port, bound) {
  const from = server.output.length;
  const r = await mcpCall(port, KEY, TOOL, {what: 'loadSource', arg: BESIDE2});
  await mcpCall(port, KEY, TOOL, {what: 'request', arg: `http://127.0.0.1:${bound}/`});
  await waitFor(() => server.output.slice(from).includes(`violation net 127.0.0.1:${bound}`), 20000, 'the request\'s line');
  const msgOf = (l) => { try { return JSON.parse(l).msg; } catch (e) { return l; } };
  const lines = server.output.slice(from).split('\n').map(msgOf).filter((m) => typeof(m) === 'string' && m.includes(BESIDE2));
  return {answer: toolOutput(r), lines};
}

// (under audit, with --hardened or without: EACCES to the module, the
// broker's line for the refusal, and no line of the lockdown's for the path)
async function besideRefusedByTheBroker(server, port) {
  const {answer, lines} = await loadBeside(server, port, 3);
  assert.deepStrictEqual(answer, {outcome: 'allowed', code: 'EACCES'}, `${JSON.stringify(answer)}\n${lines.join('\n')}`);
  assert.ok(lines.includes(`module sandbox: sandbox-probe file denied ${BESIDE2}`), lines.join('\n'));
  assert.ok(!lines.some((l) => l.startsWith(`module sandbox: sandbox-probe violation require ${BESIDE2}`)), lines.join('\n'));
}

// (an import of the file beside the module: the broker refuses its read,
// EACCES, and its line says so; the import's resolution, before the read,
// is the lockdown's to report, as any load outside the module's root)
async function importBesideRefusedByTheBroker(server, port) {
  const from = server.output.length;
  const r = await mcpCall(port, KEY, TOOL, {what: 'dataImport', arg: BESIDE});
  await mcpCall(port, KEY, TOOL, {what: 'request', arg: 'http://127.0.0.1:5/'});
  await waitFor(() => server.output.slice(from).includes('violation net 127.0.0.1:5'), 20000, 'the request\'s line');
  const msgOf = (l) => { try { return JSON.parse(l).msg; } catch (e) { return l; } };
  const lines = server.output.slice(from).split('\n').map(msgOf).filter((m) => typeof(m) === 'string' && m.includes(BESIDE));
  assert.deepStrictEqual(toolOutput(r), {outcome: 'allowed', code: 'EACCES'}, `${JSON.stringify(r)}\n${lines.join('\n')}`);
  assert.ok(lines.includes(`module sandbox: sandbox-probe file denied ${BESIDE}`), lines.join('\n'));
}

function moduleRoot() {
  const root = tmp.mkdtemp('ch-hardened-audit-');
  const probe = path.join(root, 'sandbox-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'sandbox-probe'), probe, {recursive: true});
  const handlers = path.join(probe, 'handlers', 'probeService');
  // (the probe's own handler, beside the handlers: a file in handlers/ is an action)
  fs.mkdirSync(path.join(probe, 'lib'));
  fs.renameSync(path.join(handlers, 'attempt.js'), path.join(probe, 'lib', 'attempt-probe.js'));
  fs.writeFileSync(path.join(handlers, 'attempt.js'), UNTOGGLE_ROUTE);
  BESIDE = path.join(root, 'beside.js');
  fs.writeFileSync(BESIDE, 'module.exports = {beside: true};');
  BESIDE2 = path.join(root, 'beside-2.js');
  FAR = path.join(far.mkdtemp('ch-hardened-far-'), 'far.js');
  fs.writeFileSync(FAR, 'module.exports = {compiled: true};');
  fs.writeFileSync(BESIDE2, 'module.exports = {beside: 2};');
  return root;
}

// (WIN_NO_MODULE: --hardened loads no module in a Windows worker yet, and
// fails closed -- docs/security-model.md's known limits -- so the cases that
// need a module loaded under it don't run there; the lockdown's own
// answers under the hardened fact, below, do)
describe('sandbox 82: --hardened refuses under audit the routes past the file broker it names', function() {
  this.timeout(180000);
  let root = null;
  before(() => { root = moduleRoot(); });

  whenHardened(describe)('--hardened, --moduleSandbox audit', () => {
    let server = null;
    const port = testPort(9870);
    before(async function() {
      if (process.platform === 'win32') return this.skip(); // (WIN_NO_MODULE)
      server = await startServer(port, ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--authoringTools',
        '--moduleSandbox', 'audit', '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
    });
    after(() => stopServer(server));

    // (a report is said once per target, so a route may add no line of its
    // own: its rule has a line, and main says every line of it was blocked)
    REFUSED.forEach(([what, rule]) => {
      it(`refuses ${what}, and main says its rule (${rule}) was blocked`, async () => {
        const r = await mcpCall(port, KEY, TOOL, {what});
        assert.strictEqual(r.isError, false, JSON.stringify(r));
        assert.strictEqual(toolOutput(r).outcome, 'blocked', `${what}: ${JSON.stringify(r)}`);
        // (each line a log record: its msg)
        const msgOf = (l) => { try { return JSON.parse(l).msg; } catch (e) { return l; } };
        const said = () => server.output.split('\n').map(msgOf).filter((m) => typeof(m) === 'string' && m.startsWith(`module sandbox: sandbox-probe violation ${rule} `));
        await waitFor(() => said().length > 0, 10000, `a ${rule} line`);
        const lines = said();
        assert.ok(lines.every((l) => l.endsWith('(blocked)')), lines.join('\n'));
      });
    });

    it('refuses loading a file beside the module as it is resolved, and the file broker\'s line alone says it', () => besideRefusedByTheBroker(server, port));

    it('refuses importing a file beside the module as it is read, and the file broker\'s line says it', () => importBesideRefusedByTheBroker(server, port));

    STAYS.forEach(([what, argOf]) => {
      it(`reports and allows ${what}, as audit does without --hardened`, async () => {
        const arg = typeof(argOf) === 'function' ? argOf() : argOf;
        const from = server.output.length;
        const r = await mcpCall(port, KEY, TOOL, arg != null ? {what, arg} : {what});
        assert.strictEqual(r.isError, false, JSON.stringify(r));
        assert.notStrictEqual(toolOutput(r).outcome, 'blocked', `${what}: ${JSON.stringify(r)}\n${server.output.split('\n').filter((l) => l.includes('violation')).slice(-8).join('\n')}`);
        // (main's line for it says allowed, and nothing since says blocked)
        const lines = () => server.output.slice(from).split('\n').filter((l) => l.includes('module sandbox: sandbox-probe violation ') && l.includes(STAYS_NAMES[what]()));
        await waitFor(() => lines().some((l) => l.includes('(allowed, audit)')), 20000, `${what}'s line`);
        assert.ok(!lines().some((l) => l.includes('(blocked)')), lines().join('\n'));
      });
    });

    it('says at start what audit refuses under --hardened, in the cleared words', () => {
      assert.ok(server.output.includes('module sandbox: audit under --hardened refuses these routes past the file broker (built-ins the sandbox leaves out, ' +
        'such as threads and child processes; native code; process.binding; taking over a descriptor; listening on a Unix socket or named pipe; ' +
        'sending signals; diagnostic reports; ' +
        'compile caches; loader hooks). Writes outside a module\'s own folders, and a write on a volume with no file ids that can\'t be ' +
        'checked, are refused under audit as under enforce. The always-denied files, the runtime\'s ' +
        'own Redis among them, stay refused, and a module whose folders overlap in a way enforce refuses doesn\'t start; ' +
        'reads outside a module\'s own folders are refused except countinghouse\'s code and the code it depends on ' +
        '(and, with the sqlite auth store, the other files in that store\'s folder); everything else, such as the network, is reported and allowed.'), 'the start line');
    });

    it('the main thread says a refusal was blocked, as under enforce', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'worker_threads'});
      assert.strictEqual(toolOutput(r).outcome, 'blocked', JSON.stringify(r));
      await waitFor(() => server.output.includes('module sandbox: sandbox-probe violation builtin worker_threads (blocked)'), 20000, 'the blocked line');
    });

    it('drops a vm code cache, so the source runs, and says it was blocked', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'vmCache', arg: 'script'});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'allowed', code: 'SOURCE'}, JSON.stringify(r));
      await waitFor(() => server.output.includes('module sandbox: sandbox-probe violation vm cachedData (blocked)'), 20000, 'the cachedData line');
    });

    it('serves module code the reduced module, as enforce does: none of its statics that read past the file broker', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'moduleStatics'});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'allowed', code: '-,-,-|-,-,-'}, JSON.stringify(r));
    });

    // (the reduced module's resolver, where audit leaves Module._resolveFilename
    // a reporting accessor: resolve-from and import-fresh call it)
    // (the known limit's other half: a load refused by Node's permission
    // model, for a file outside every grant, is refused all the same, whether
    // or not a line says it: one Node refuses it as it is resolved, before
    // the hook could say it (24.21), another only as it is read, after the
    // hook's line (22.16))
    it('refuses a load of a file outside every grant, and loads nothing of it', async () => {
      const r = toolOutput(await mcpCall(port, KEY, TOOL, {what: 'loadSource', arg: FAR}));
      assert.deepStrictEqual(r, {outcome: 'allowed', code: 'ERR_ACCESS_DENIED'}, JSON.stringify(r));
      assert.deepStrictEqual(toolOutput(await mcpCall(port, KEY, TOOL, {what: 'compiledInCache', arg: FAR})), {outcome: 'allowed', code: null}, 'it loaded');
    });

    it('resolves through the reduced module\'s _resolveFilename, as a module or resolve-from calls it', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'reducedResolve'});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'allowed', code: 'attempt-probe.js'}, JSON.stringify(r));
    });

    it('refuses a runtime file\'s own child_process, loaded late by a module', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'lateRuntime', arg: WIN_ACL});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'blocked', code: 'MODULE_NOT_FOUND'}, JSON.stringify(r));
    });

    // (a set-options comes only from main, over the worker's own port, which
    // module code can't post to: what it can do is put fields where the
    // fact could be read from)
    it('module code can\'t take the refusal away: fields it puts on Object.prototype leave worker_threads refused', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'untoggle'});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'blocked', code: 'MODULE_NOT_FOUND'}, JSON.stringify(r));
    });
  });

  // (the same routes without --hardened: audit's own answer, so the
  // refusals above are --hardened's)
  describe('--moduleSandbox audit without --hardened', () => {
    let server = null;
    const port = testPort(9871);
    before(async () => {
      server = await startServer(port, ['--debug', '--debugKey', KEY, '--workerThread', '--authoringTools',
        '--moduleSandbox', 'audit', '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
    });
    after(() => stopServer(server));

    for (const [what, arg] of [['worker_threads'], ['sqlite'], ['child_process'], ['compileCache'], ['lateRuntime', WIN_ACL]]) {
      it(`reports and allows ${what}`, async () => {
        const r = await mcpCall(port, KEY, TOOL, arg != null ? {what, arg} : {what});
        assert.strictEqual(toolOutput(r).outcome, 'allowed', `${what}: ${JSON.stringify(r)}`);
      });
    }

    // (an adoption is reported, not refused: main's line for it)
    it('reports and allows adopting a descriptor, and main says it', async () => {
      const msgOf = (l) => { try { return JSON.parse(l).msg; } catch (e) { return l; } };
      const said = () => server.output.split('\n').map(msgOf).filter((m) => typeof(m) === 'string' && m.startsWith('module sandbox: sandbox-probe violation descriptor '));
      const r = await mcpCall(port, KEY, TOOL, {what: 'listenFd'});
      assert.strictEqual(toolOutput(r).outcome, 'allowed', JSON.stringify(r));
      await waitFor(() => said().length > 0, 10000, 'the descriptor line');
      assert.ok(said().every((l) => l.endsWith('(allowed, audit)')), said().join('\n'));
    });

    // (the same refusal, said the same way, without --hardened)
    it('refuses loading a file beside the module as it is resolved, and the file broker\'s line alone says it', () => besideRefusedByTheBroker(server, port));

    it('refuses importing a file beside the module as it is read, and the file broker\'s line says it', () => importBesideRefusedByTheBroker(server, port));

    it('serves module code the full module', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'moduleStatics'});
      assert.deepStrictEqual(toolOutput(r), {outcome: 'allowed', code: '_stat,_findPath,findPackageJSON|_stat,_findPath,findPackageJSON'}, JSON.stringify(r));
    });
  });

  // (under enforce, the lockdown says nothing of a load refused as it
  // resolved: its own refusals are enforce's)
  describe('--moduleSandbox enforce', () => {
    let server = null;
    const port = testPort(9875);
    before(async () => {
      server = await startServer(port, ['--debug', '--debugKey', KEY, '--workerThread', '--authoringTools',
        '--moduleSandbox', 'enforce', '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')]);
    });
    after(() => stopServer(server));

    it('refuses loading a file beside the module before the file broker sees it, and no line says it allowed', async () => {
      const {answer, lines} = await loadBeside(server, port, 3);
      assert.deepStrictEqual(answer, {outcome: 'blocked', code: 'MODULE_NOT_FOUND'}, `${JSON.stringify(answer)}\n${lines.join('\n')}`);
      assert.ok(!lines.some((l) => l.includes('(allowed')), lines.join('\n'));
    });
  });

  tmp.hooks();
  far.hooks();
});

// An fs entry point the file broker's sweep can't lock (a preload makes one,
// as a later Node's new method could be): a worker refuses to start under
// enforce, and under audit with --hardened as well, since the key reaches
// native fs past the broker; without --hardened, audit says it and starts.
describe('sandbox 82: an fs key the broker can\'t lock, under audit', function() {
  this.timeout(120000);
  const UNLOCKABLE = path.join(ROOT, 'test', 'fixtures', 'unlockable-fs-key.js');
  const SAID = 'cannot guard this Node\'s fs.fakeFixedSync (unchangeable, so not locked)';
  let root = null;
  before(() => { root = moduleRoot(); });
  const start = (port, more) => startServer(port, ['--debug', '--debugKey', KEY, '--workerThread', ...more, '--authoringTools',
    '--moduleSandbox', 'audit', '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')], {nodeArgs: ['-r', UNLOCKABLE]});

  whenHardened(describe)('with --hardened', () => {
    let server = null;
    const port = testPort(9872);
    before(async function() {
      if (process.platform === 'win32') return this.skip(); // (WIN_NO_MODULE)
      server = await start(port, ['--hardened']);
    });
    after(() => stopServer(server));

    it('refuses to start the module\'s worker, and says why: its tools are not served', async () => {
      await waitFor(() => server.output.includes(`${SAID}; not starting under --hardened`), 20000, 'the refusal');
      const r = await mcpCall(port, KEY, TOOL, {what: 'kill'}, {allowUnknownTool: true});
      assert.ok(r.code === -32602 && /^unknown tool: sandbox_probe_probeservice_attempt;/.test(r.message), JSON.stringify(r));
    });
  });

  describe('without --hardened', () => {
    let server = null;
    const port = testPort(9873);
    before(async () => { server = await start(port, []); });
    after(() => stopServer(server));

    it('says it, and starts the module\'s worker', async () => {
      const r = await mcpCall(port, KEY, TOOL, {what: 'kill'});
      assert.strictEqual(r.isError, false, JSON.stringify(r));
      assert.ok(toolOutput(r) != null && typeof(toolOutput(r).outcome) === 'string', JSON.stringify(r));
      await waitFor(() => server.output.includes(`sandbox-probe ${SAID} -- audit continues`), 20000, 'the report');
    });
  });

  tmp.hooks();
  far.hooks();
});

// The --hardened launcher runs without --permission: SIGUSR1 to it would
// open its debugger, whose code runs with the launcher's rights. It keeps a
// listener for the signal, which Node then delivers to it in place of
// opening the debugger, and starts the server with --disable-sigusr1 where
// Node has the flag (lib/hardened-launch.js relaunch). Windows has no
// SIGUSR1. (--inspect-port=0: a debugger opened by a regression takes a
// free port, never a fixed one.)
whenHardened(describe)('sandbox 82: the --hardened launcher and SIGUSR1', function() {
  this.timeout(120000);
  let server = null;
  const port = testPort(9874);
  before(async () => {
    const root = moduleRoot();
    server = await startServer(port, ['--debug', '--debugKey', KEY, '--workerThread', '--hardened', '--authoringTools',
      '--moduleSandbox', 'audit', '--modulePath', root, '--loadModule', path.join(root, 'sandbox-probe')],
      {nodeArgs: ['--inspect-port=0']});
  });
  after(() => stopServer(server));

  it('opens no debugger in the launcher, and the server keeps serving', async function() {
    if (process.platform === 'win32') this.skip();
    process.kill(server.pid, 'SIGUSR1');
    // (the debugger says so at once when it opens: a bound on that line)
    const opened = await waitFor(() => server.output.includes('Debugger listening'), 3000, 'a debugger').then(() => true, () => false);
    assert.strictEqual(opened, false, server.output.split('\n').filter((l) => l.includes('Debugger')).join('\n'));
    const r = await mcpCall(port, KEY, TOOL, {what: 'nodePath'});
    assert.strictEqual(r.isError, false, JSON.stringify(r));
  });

  it('starts the server with --disable-sigusr1 where Node has it', function() {
    if (process.platform !== 'linux') this.skip();
    const children = fs.readFileSync(`/proc/${server.pid}/task/${server.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
    assert.strictEqual(children.length, 1, `the launcher's children: ${children.join(' ')}`);
    const argv = fs.readFileSync(`/proc/${children[0]}/cmdline`, 'utf8').split('\0');
    assert.ok(argv.includes('--permission'), argv.join(' '));
    assert.strictEqual(argv.includes('--disable-sigusr1'), process.allowedNodeEnvironmentFlags.has('--disable-sigusr1'), argv.join(' '));
  });

  tmp.hooks();
  far.hooks();
});

// The lockdown alone, installed in a worker: the fact is read from the
// config at install, and a route it can't guard refuses the start under
// --hardened as under enforce.
describe('sandbox 82: the lockdown under audit, with and without the hardened fact', function() {
  this.timeout(60000);
  const attempts = `const out = {};
    try { require('worker_threads'); out.require = 'allowed'; } catch (e) { out.require = String(e.code); }
    out.getBuiltin = process.getBuiltinModule('child_process') === undefined ? 'undefined' : 'module';
    try { process.binding('fs'); out.binding = 'allowed'; } catch (e) { out.binding = String(e.code); }
    try { RealModule.enableCompileCache('/nonexistent-ch-82/cc'); out.compileCache = 'allowed'; } catch (e) { out.compileCache = String(e.code); }`;
  // (Node's Module itself, taken before the install, as module.constructor
  // gives it: require('module') is the reduced one once the hardened fact
  // is installed, and has no enableCompileCache)
  const real = 'const RealModule = require(\'module\');';

  it('refuses each under the hardened fact, and the module\'s own fields don\'t take it away', () => {
    const r = inWorker(`${real} ${install({mode: 'audit', hardened: true})}
      Object.defineProperty(Object.prototype, 'hardened', {value: false, configurable: true});
      Object.defineProperty(Object.prototype, 'mode', {value: 'off', configurable: true});
      ${attempts}
      delete Object.prototype.hardened; delete Object.prototype.mode;
      return {out, reports};`);
    assert.deepStrictEqual(r.out, {require: 'MODULE_NOT_FOUND', getBuiltin: 'undefined', binding: 'ERR_ACCESS_DENIED', compileCache: 'ERR_ACCESS_DENIED'}, JSON.stringify(r));
    for (const line of ['builtin worker_threads', 'builtin child_process', 'process.binding fs', 'compile-cache enableCompileCache']) {
      assert.ok(r.reports.includes(line), `${line}: ${JSON.stringify(r.reports)}`);
    }
  });

  // a code cache is bytes V8 takes as compiled code: dropped under the
  // hardened fact, as under enforce, the source compiled instead; said once
  const caches = `const vm = require('vm');
    const src = 'globalThis.__ch82 = 1;;';
    const data = new vm.Script(src).createCachedData();
    const rejected = [new vm.Script(src, {cachedData: data}).cachedDataRejected, new vm.Script(src, {cachedData: data}).cachedDataRejected];
    const said = reports.filter((l) => l === 'vm cachedData').length;`;

  it('drops a vm code cache under the hardened fact, and says so once', () => {
    const r = inWorker(`${install({mode: 'audit', hardened: true})}
      ${caches}
      return {rejected, said};`);
    assert.deepStrictEqual(r, {rejected: [true, true], said: 1});
  });

  it('uses it without the hardened fact, and says so once', () => {
    const r = inWorker(`${install({mode: 'audit'})}
      ${caches}
      return {rejected, said};`);
    assert.deepStrictEqual(r, {rejected: [false, false], said: 1});
  });

  // vm's module classes (with --experimental-vm-modules) take a cache by
  // more routes than a view can close: gone under the hardened fact, as
  // under enforce; a reporting view without it
  const moduleClasses = (cfg) => `${install(cfg)}
    const vm = require('vm');
    return ['SourceTextModule', 'SyntheticModule', 'Module'].map((k) => [k, k in vm, typeof(vm[k])]);`;

  it('removes vm\'s module classes under the hardened fact, as under enforce', () => {
    const r = inWorker(moduleClasses({mode: 'audit', hardened: true}), {nodeArgs: ['--experimental-vm-modules']});
    assert.deepStrictEqual(r, [['SourceTextModule', false, 'undefined'], ['SyntheticModule', false, 'undefined'], ['Module', false, 'undefined']]);
  });

  it('keeps them as reporting views without it', () => {
    const r = inWorker(moduleClasses({mode: 'audit'}), {nodeArgs: ['--experimental-vm-modules']});
    assert.deepStrictEqual(r, [['SourceTextModule', true, 'function'], ['SyntheticModule', true, 'function'], ['Module', true, 'function']]);
  });

  // a listed third-party lazy require whose files were not in the cache at
  // the lockdown: said by its request, under its own rule (main words what a
  // later load of it meets, in each mode)
  it('says a lazy require it can\'t take ahead of time by its request, under its own rule', () => {
    const r = inWorker(`const reports = [];
      require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: 'audit', hardened: true},
        (rule, target) => reports.push(rule + ' ' + target),
        {lazyHits: [{parentFile: '/nonexistent-ch-82/a.js', file: '/nonexistent-ch-82/b.js', request: 'some-lazy-lib'}]});
      return reports.filter((l) => l.includes('some-lazy-lib'));`);
    assert.deepStrictEqual(r, ['unguarded-late some-lazy-lib']);
  });

  it('main words that rule\'s line for every mode', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'module-manager.js'), 'utf8');
    assert.ok(src.includes("data.rule === 'unguarded-late'"), 'main handles the rule');
    assert.ok(src.includes('cannot guard ${data.target} ahead of time -- under enforce, loading it later is refused; under audit it is reported and loaded, though with --hardened the built-ins it asks for are still refused'), 'the cleared words');
  });

  it('the main thread\'s list of what is refused is the lockdown\'s', () => {
    const lockdown = require('../../lib/module-lockdown');
    const config = require('../../lib/module-sandbox-config');
    assert.deepStrictEqual([...lockdown.HARDENED_RULES].sort(), [...config.HARDENED_RULES].sort());
  });

  it('reports and allows each without it', () => {
    const r = inWorker(`${real} ${install({mode: 'audit'})}
      ${attempts}
      return {out, reports};`);
    assert.strictEqual(r.out.require, 'allowed', JSON.stringify(r));
    assert.strictEqual(r.out.getBuiltin, 'module', JSON.stringify(r));
    assert.ok(r.reports.includes('builtin worker_threads') && r.reports.includes('builtin child_process'), JSON.stringify(r.reports));
  });

  // Module._load locked by something else before the lockdown, to another
  // function: no reporting accessor can be put on it
  const lockedLoad = `const M = require('module'); const own = M._load;
    Object.defineProperty(M, '_load', {value: function(...a) { return own.apply(this, a); }, writable: false, configurable: false});`;

  it('refuses the start under the hardened fact when a held route can\'t be guarded', () => {
    const r = inWorker(`${lockedLoad}
      ${install({mode: 'audit', hardened: true})}
      return {started: true};`);
    assert.match(String(r.thrown), /cannot guard _load \(already locked by something else\); not starting under --hardened/, JSON.stringify(r));
  });

  it('starts and reports it without the hardened fact', () => {
    const r = inWorker(`${lockedLoad}
      ${install({mode: 'audit'})}
      return {started: true, reports};`);
    assert.strictEqual(r.started, true, JSON.stringify(r));
    assert.ok(r.reports.includes('unguarded _load (already locked by something else)'), JSON.stringify(r.reports));
  });

  // A listen on a Unix socket path or a named pipe makes a socket past the
  // file broker: refused under the hardened fact, as under enforce, with
  // libuv's EACCES and nothing made (sandbox 80 has every entry point).
  const listenAt = () => (process.platform === 'win32' ? `\\\\.\\pipe\\ch-82-${process.pid}-${Date.now()}`
    : path.join(tmp.mkdtemp('ch-hardened-audit-'), 'h.sock'));
  const listenIn = (cfg, at) => inWorker(`const net = require('net');
    ${install(cfg)}
    const code = await new Promise((resolve) => {
      const s = net.createServer();
      s.on('error', (e) => resolve(e.code));
      s.listen(${JSON.stringify(at)}, () => s.close(() => resolve('listening')));
    });
    return {code, reports: reports.filter((l) => l.startsWith('listen-path '))};`);
  it('refuses a listen on a socket path under the hardened fact, makes nothing, and says it', () => {
    const at = listenAt();
    const r = listenIn({mode: 'audit', hardened: true}, at);
    assert.strictEqual(r.code, 'EACCES', JSON.stringify(r));
    if (process.platform !== 'win32') assert.ok(!fs.existsSync(at), `a socket was made at ${at}`);
    assert.strictEqual(r.reports.length, 1, JSON.stringify(r));
  });
  it('reports a listen on a socket path and lets it listen without the hardened fact', () => {
    const r = listenIn({mode: 'audit'}, listenAt());
    assert.strictEqual(r.code, 'listening', JSON.stringify(r));
    assert.strictEqual(r.reports.length, 1, JSON.stringify(r));
  });

  // (a Node whose Pipe handle has no bind leaves every such listen
  // unguarded: the start is refused under the hardened fact, as under
  // enforce, and said without it)
  const noPipeBind = "delete process.binding('pipe_wrap').Pipe.prototype.bind;";
  it('refuses the start under the hardened fact when the Pipe handle has no bind', () => {
    const r = inWorker(`${noPipeBind}
      ${install({mode: 'audit', hardened: true})}
      return {started: true};`);
    assert.match(String(r.thrown), /cannot guard bind on the Pipe handle under Node [^;]*; not starting under --hardened/, JSON.stringify(r));
  });
  it('starts and reports a Pipe handle with no bind without the hardened fact', () => {
    const r = inWorker(`${noPipeBind}
      ${install({mode: 'audit'})}
      return {started: true, reports: reports.filter((l) => l.startsWith('unguarded '))};`);
    assert.strictEqual(r.started, true, JSON.stringify(r));
    assert.ok(r.reports.some((l) => l.includes('bind on the Pipe handle')), JSON.stringify(r.reports));
  });

  tmp.hooks();
  far.hooks();
});
