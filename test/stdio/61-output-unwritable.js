'use strict';
// A server whose own output can't be written: its calls are answered, and it
// stops as usual (framework.js's listeners on its stdout and stderr; a reader
// that is gone is metering 07's).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {ROOT, track, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {writePrivate} = require('../helpers/private-auth');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const {MODERN_META} = require('../helpers/stdio-client');
const tmp = require('../helpers/test-tmp').forFile(['ch-stdio-61-']);

const TOOL = 'local_store_probe_probeservice_remember';
// the shell's limit on a file's size, in its blocks (512 or 1024 bytes), and
// a size past it either way
const LIMIT_BLOCKS = 65536;
const PAST_LIMIT = 256 * 1024 * 1024;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const running = (child) => child.exitCode == null && child.signalCode == null;
const exitOf = (child) => new Promise((resolve) => (running(child)
  ? child.once('exit', (code, signal) => resolve({code, signal})) : resolve({code: child.exitCode, signal: child.signalCode})));
const ended = (child) => Promise.race([exitOf(child), tick(30000).then(() => 'still running')]);

// a module that writes a line to its stdout and one to its stderr at each call
function speaker(dir) {
  const at = path.join(dir, 'local-store-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'local-store-probe'), at, {recursive: true});
  const handler = path.join(at, 'handlers', 'probeService', 'remember.js');
  const text = fs.readFileSync(handler, 'utf8');
  const says = text.replace('module.exports = (input, ctx) => new Promise((resolve, reject) => {',
    (line) => `${line}\n  process.stdout.write('a line of the module\\n');\n  process.stderr.write('an error line of the module\\n');`);
  assert.notStrictEqual(says, text);
  fs.writeFileSync(handler, says);
  return at;
}

describe('stdio 61: a server whose output can\'t be written', function() {
  this.timeout(150000);
  const KEY = `k${crypto.randomBytes(12).toString('hex')}`;
  const port = testPort(9881);
  let child = null;
  let dir = null;
  let fds = [];
  beforeEach(() => { dir = tmp.mkdtemp('ch-stdio-61-'); });
  afterEach(() => {
    stopServer(child);
    child = null;
    for (const fd of fds) fs.closeSync(fd);
    fds = [];
  });

  const args = () => {
    fs.mkdirSync(path.join(dir, 'store'));
    writePrivate(path.join(dir, 'auth.json'), JSON.stringify({[KEY]: {userName: 'u', devices: ['*']}}));
    return ['--workerThread', '--moduleSandbox', 'enforce', '--authProvider', 'file', '--authConfigPath', path.join(dir, 'auth.json'),
      '--store', 'local', '--storePath', path.join(dir, 'store'), '--moduleDataPath', path.join(dir, 'data'), '--loadModule', speaker(dir)];
  };
  const server = () => [path.join(ROOT, 'framework.js'), '--bindAddr', '127.0.0.1', '--port', String(port), ...args()];
  const env = () => Object.assign({}, process.env, {NODE_PATH: path.join(ROOT, 'lib')});
  const remember = async (value) => {
    const answer = await Promise.race([mcpCall(port, KEY, TOOL, {key: 'k', value}), tick(20000).then(() => 'no answer')]);
    assert.notStrictEqual(answer, 'no answer', value);
    assert.deepStrictEqual(toolOutput(answer), {value}, JSON.stringify(answer).slice(0, 400));
  };
  // (asked again until the module is loaded)
  const serving = async (said = () => '') => {
    for (const until = Date.now() + 60000; Date.now() < until && running(child);) {
      const answer = await Promise.race([mcpCall(port, KEY, TOOL, {key: 'first', value: 'first'}, {allowUnknownTool: true}).catch(() => null), tick(5000).then(() => null)]);
      if (answer != null && JSON.stringify(toolOutput(answer)) === '{"value":"first"}') return;
      await tick(200);
    }
    assert.fail(`it doesn't serve: exit ${child.exitCode}, signal ${child.signalCode}\n${said()}`);
  };

  // (the limit is the shell's, so not on Windows, where a signal ends a process outright too)
  (process.platform === 'win32' ? describe.skip : describe)('while it serves', () => {
    for (const which of ['stdout and stderr', 'stdout', 'stderr']) {
      it(`${which}: its calls are answered, and SIGTERM ends it as usual (143)`, async () => {
        const log = path.join(dir, 'server.log');
        const fd = fs.openSync(log, 'a');
        fds.push(fd);
        child = track(spawn('/bin/sh', ['-c', `ulimit -f ${LIMIT_BLOCKS} && exec "$0" "$@"`, process.execPath, ...server()],
          {cwd: ROOT, env: env(), detached: true, stdio: ['ignore', which === 'stderr' ? 'ignore' : fd, which === 'stdout' ? 'ignore' : fd]}), port);
        await serving(() => fs.readFileSync(log, 'utf8').slice(-1500));
        fs.truncateSync(log, PAST_LIMIT);
        fs.writeSync(fd, '\n');   // (a byte of the test's own: the next write starts past the limit)
        for (const value of ['one', 'two', 'three']) await remember(value);
        process.kill(child.pid, 'SIGTERM');
        assert.deepStrictEqual(await ended(child), {code: 143, signal: null});
        assert.strictEqual(fs.statSync(log).size, PAST_LIMIT + 1, 'nothing was written there');
      });
    }
  });

  // (a file open for reading alone: no write to it succeeds, on any system)
  const readOnly = () => {
    const file = path.join(dir, 'read-only');
    fs.writeFileSync(file, '');
    const fd = fs.openSync(file, 'r');
    fds.push(fd);
    return fd;
  };

  it('from its start: its calls are answered', async () => {
    const fd = readOnly();
    child = track(spawn(process.execPath, server(), {cwd: ROOT, env: env(), detached: true, stdio: ['ignore', fd, fd]}), port);
    await serving();
    await remember('one');
  });

  it('--stdio, its stderr: the session is served, and ends with its input (0)', async () => {
    child = track(spawn(process.execPath, [path.join(ROOT, 'bin', 'countinghouse-stdio.js'), ...args()],
      {env: Object.assign({}, process.env, {COUNTINGHOUSE_API_KEY: KEY}), detached: true, stdio: ['pipe', 'pipe', readOnly()]}), null);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const answerOf = async (id) => {
      for (const until = Date.now() + 20000; Date.now() < until && running(child);) {
        const answer = out.split('\n').slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === id);
        if (answer != null) return answer;
        await tick(50);
      }
      return assert.fail(`no answer to ${id}: exit ${child.exitCode}, ${out.slice(-600)}`);
    };
    let answer = null;
    // (asked again until the module is loaded)
    for (let id = 1; id < 100 && (answer == null || answer.result == null || answer.result.isError === true); id++) {
      if (id > 1) await tick(200);
      child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name: TOOL, arguments: {key: 'k', value: 'one'}, _meta: MODERN_META}})}\n`);
      answer = await answerOf(id);
    }
    assert.deepStrictEqual(toolOutput(answer.result), {value: 'one'}, JSON.stringify(answer).slice(0, 400));
    child.stdin.end();
    assert.deepStrictEqual(await ended(child), {code: 0, signal: null});
  });
  tmp.hooks();
});
