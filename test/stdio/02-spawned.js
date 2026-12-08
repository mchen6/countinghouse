// --stdio end to end (local-mode spec §2): bin/countinghouse-stdio.js, the
// launcher's pure JavaScript entry, serves MCP over stdin and stdout with one
// module loaded and no Redis service (--redisUrl points at a port nothing
// listens on; unmetered calls never touch it). stdout carries JSON-RPC lines
// only, the logs go to stderr, closing stdin drains and exits 0, and
// --stdio with --port is refused.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {startStdio, waitForTool, withoutRedisNoise, INITIALIZE} = require('../helpers/stdio-client');
const {whenHardened} = require('../helpers/hardened-node');
const tmp = require('../helpers/test-tmp');
const {testPort} = require('../helpers/test-env');

const ROOT = path.join(__dirname, '..', '..');
const ENTRY = path.join(ROOT, 'bin', 'countinghouse-stdio.js');
const MODULE = path.join(ROOT, 'test', 'fixtures', 'handler-map-module');
const KEY = 'stdio-test-key';

function start(home, extra = [], module = MODULE) {
  const auth = path.join(home, 'auth.json');
  require('../helpers/private-auth').writePrivate(auth, JSON.stringify({[KEY]: {userName: 'stdio', devices: ['*']}}));
  return startStdio(['--workerThread', '--loadModule', module, '--authConfigPath', auth,
    '--moduleDataPath', path.join(home, 'module_data'), '--redisUrl', `redis://127.0.0.1:${testPort(9749)}`, ...extra], {env: {COUNTINGHOUSE_API_KEY: KEY}});
}

describe('--stdio: a flag given twice, as --hardened\'s relaunch gives it (#124)', () => {
  const options = require('../../lib/cli-options');
  // Every option as it was, values only (setOptions(getOptions()) would not
  // undo everything: localModulePath, durations in ms).
  let saved = null;
  before(() => { saved = Object.fromEntries(Object.entries(options).filter(([, v]) => typeof(v) !== 'function')); });
  after(() => {
    for (const k of Object.keys(options)) if (typeof(options[k]) !== 'function' && !(k in saved)) delete options[k];
    Object.assign(options, saved);
  });

  // minimist makes an array only of string values: `--stdio=true --stdio=true`.
  it('a repeated boolean flag counts by its last value; a repeated --loadModule stays a list', () => {
    options.setOptions({stdio: ['true', 'true'], store: 'local', workerThread: ['true', 'false'], directPeerChannels: ['false', 'true'], loadModule: ['a', 'b']});
    assert.deepStrictEqual([options.stdio, options.singleIdentity, options.workerThread, options.directPeerChannels], [true, true, false, true]);
    assert.deepStrictEqual(options.localModulePath, ['a', 'b']);
  });

  it('every flag cli-options tests as a boolean is one it collapses', () => {
    const src = require('fs').readFileSync(require.resolve('../../lib/cli-options'), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const tested = new Set([...src.matchAll(/argv\.([A-Za-z]+)\s*(?:===|!==)\s*(?:true|false|'true'|'false')/g)].map((m) => m[1]));
    for (const k of ['authConfigPath']) tested.delete(k);   // a path, tested for a bare flag with no value
    assert.deepStrictEqual([...tested].filter((k) => !options.BOOLEAN_FLAGS.includes(k)), []);
  });
});

describe('--stdio, spawned: the failure message', () => {
  it('drops the Redis connection noise and keeps the rest', () => {
    const err = [
      `{"level":50,"e":"Redis client error: Redis connection to 127.0.0.1:${testPort(9749)} failed - connect ECONNREFUSED 127.0.0.1:${testPort(9749)}"}`,
      `Error: connect ECONNREFUSED 127.0.0.1:${testPort(9749)}`,
      '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16) {',
      "  errno: -4078,", "  code: 'ECONNREFUSED',", "  syscall: 'connect',", "  address: '127.0.0.1',", `  port: ${testPort(9749)}`, '}',
      `{"level":50,"e":"job queue error: Error: connect ECONNREFUSED 127.0.0.1:${testPort(9749)}"}`,
      '{"level":50,"e":"module handler-map-module failed to load: the real reason"}'
    ].join('\n');
    assert.strictEqual(withoutRedisNoise(err), '{"level":50,"e":"module handler-map-module failed to load: the real reason"}');
    const traced = ['(node:1) [DEP0169] DeprecationWarning: url.parse()', '    at urlParse (node:url:136:13)', '    at Object.<anonymous> (lib/job-control.js:66:20)'].join('\n');
    assert.strictEqual(withoutRedisNoise(`${err}\n${traced}`).split('\n').slice(1).join('\n'), traced, 'a stack after a non-noise line is kept');
  });
});

describe('--stdio, spawned', function() {
  this.timeout(120000);
  let home;
  let io = null;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-stdio-')); });
  afterEach(async() => {
    if (io != null) await io.stop();
    io = null;
    tmp.remove(home);
  });

  it('serves initialize, tools/list and tools/call, stdout holding JSON-RPC only, and exits 0 when stdin closes', async () => {
    io = start(home);
    const init = await io.request({...INITIALIZE, id: 1});
    assert.ok(init.result && init.result.serverInfo, JSON.stringify(init));
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    // A notification the gateway does not know is still never answered over stdio.
    io.notify({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 99}});
    const tool = await waitForTool(io, /hello/);
    assert.ok(tool, `the module's tool is listed; stderr without the Redis noise: ${withoutRedisNoise(io.err)}`);
    const called = await io.request({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: tool.name, arguments: {name: 'stdio'}}});
    assert.match(JSON.stringify(called.result), /hello stdio/);
    const exit = await io.stop();
    assert.strictEqual(exit.code, 0);
    for (const l of io.lines) {
      const m = JSON.parse(l);
      assert.strictEqual(m.jsonrpc, '2.0', `a stdout line that is not JSON-RPC: ${l.slice(0, 200)}`);
      assert.ok(m.id !== null && m.id !== undefined, `an answer to a notification: ${l.slice(0, 200)}`);
    }
    assert.ok(io.err.length > 0, 'the logs went to stderr');
    // The fixture echoes ctx.caller.id in its own result (id 2), never the key (R2-1); nothing may hold the key.
    assert.ok(!io.err.includes(KEY), 'the key is never logged');
    for (const l of io.lines) if (JSON.parse(l).id !== 2) assert.ok(!l.includes(KEY), `the key in a stdout line: ${l.slice(0, 200)}`);
  });

  // --hardened relaunches the entry under --permission, and the relaunched
  // entry is still stdio: its --stdio=true used to be added a second time,
  // which minimist reads as an array and cli-options as false, so the child
  // served HTTP and never answered (#124).
  whenHardened(it)('under --hardened: still stdio, answering initialize with stdout holding JSON-RPC only', async function() {
    // --hardened is tested on Linux (the sandbox jobs); not on the macOS and
    // Windows stdio legs.
    if (process.platform !== 'linux') this.skip();
    const modules = path.join(home, 'modules');
    fs.cpSync(MODULE, path.join(modules, 'handler-map-module'), {recursive: true});
    io = start(home, ['--hardened', '--modulePath', modules], path.join(modules, 'handler-map-module'));
    const init = await io.request({...INITIALIZE, id: 1});
    assert.ok(init.result && init.result.serverInfo, `${JSON.stringify(init)}; stderr: ${withoutRedisNoise(io.err).slice(-1500)}`);
    const exit = await io.stop();
    assert.strictEqual(exit.code, 0);
    for (const l of io.lines) assert.strictEqual(JSON.parse(l).jsonrpc, '2.0', `a stdout line that is not JSON-RPC: ${l.slice(0, 200)}`);
    assert.ok(!/countinghouse listen on/.test(io.err), 'it started the HTTP server');
  });

  // countinghouse_settings is served only in the single-identity profile:
  // --settingsFile anywhere else stops the start, as --controlChannel and
  // --sessionSocket do, rather than half-apply (a size cap's hint naming a
  // tool that is not served).
  it('--settingsFile outside the single-identity profile is refused, naming the flag; a bare one is refused too', () => {
    const dir = tmp.mkdtemp('ch-stdio-02-sf-');
    try {
      const auth = path.join(dir, 'auth.json');
      require('../helpers/private-auth').writePrivate(auth, '{}');
      const common = ['--workerThread', '--store', 'local', '--storePath', path.join(dir, 'store'), '--modulePath', path.join(dir, 'modules'),
        '--moduleDataPath', path.join(dir, 'module_data'), '--settingsFile', path.join(dir, 'settings.json')];
      for (const [entry, extra, why] of [[ENTRY, ['--authConfigPath', auth], 'stdio with an auth file'],
        [path.join(ROOT, 'framework.js'), ['--port', String(testPort(9748))], 'a hosted (HTTP) start']]) {
        const r = spawnSync(process.execPath, [entry, ...common, ...extra], {encoding: 'utf8', timeout: 30000, input: ''});
        assert.strictEqual(r.status, 2, `${why}: ${r.stderr}`);
        assert.match(r.stderr, /--settingsFile is only for the single-identity profile/, why);
      }
      // with no path (a shell variable unset), inside the profile or out
      const bare = spawnSync(process.execPath, [ENTRY, ...common.slice(0, -2), '--settingsFile'], {encoding: 'utf8', timeout: 30000, input: ''});
      assert.strictEqual(bare.status, 2, bare.stderr);
      assert.match(bare.stderr, /--settingsFile needs a path/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('--stdio with --port is refused: choose one', () => {
    const r = spawnSync(process.execPath, [ENTRY, '--workerThread', '--port', String(testPort(9748))], {encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /--stdio and --port: choose one/);
    assert.strictEqual(r.stdout, '');
  });
});
