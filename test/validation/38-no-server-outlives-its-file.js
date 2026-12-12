'use strict';
// A server a test starts through test/helpers/sandbox-server.js never
// outlives its file: auth 42's before() failed
// with Redis unreachable while its start was still pending, so the file never
// had the server object, its after() stopped nothing, and the server (its own
// process group) ran on, holding the file's port for every later file. The
// helper records each server it spawns; a start on a port a recorded server
// still holds stops that one first; what is left is stopped after the last
// test (the root hook, test/helpers/stop-servers.js) and at the process's
// exit (mocha --exit); stopOn() and stopAll() are there for a file's after().
//
// A fixture file runs under mocha in a child process, on this file's two
// ports (its own environment has no port base, so its port guard leaves
// them be). It wraps child_process.spawn before the helper takes it, and
// prints each server's pid and port as it is spawned: that is how this file
// knows which processes to look for (no ps: the test image has none), and
// that the pending start really spawned. Every server named is stopped by
// this file, on every path.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {testPort} = require('../helpers/test-env');

const ROOT = path.resolve(__dirname, '../..');
const HELPER = path.join(ROOT, 'test/helpers/sandbox-server.js');
const PENDING_PORT = testPort(9837);
const HELD_PORT = testPort(9838);

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const killAll = (pids) => { for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch (e) { try { process.kill(pid, 'SIGKILL'); } catch (e2) { /* gone */ } } } };
// (each `SPAWNED <pid> <port>` line the fixture printed)
const spawnedIn = (out) => [...out.matchAll(/^SPAWNED (\d+) (\d+)$/gm)].map((m) => ({pid: Number(m[1]), port: Number(m[2])}));

const FIXTURE = `
const childProcess = require('child_process');
const realSpawn = childProcess.spawn;
const spawned = new Set();
childProcess.spawn = function(cmd, args, ...rest) {
  const child = realSpawn.call(this, cmd, args, ...rest);
  const at = (args || []).indexOf('--port');
  if (at >= 0 && child.pid != null) {
    process.stdout.write('SPAWNED ' + child.pid + ' ' + args[at + 1] + '\\n');
    spawned.add(Number(args[at + 1]));
  }
  return child;
};
const {startServer} = require(${JSON.stringify(HELPER)});
describe('a start still pending when its hook fails', function() {
  this.timeout(30000);
  before(async () => {
    startServer(${PENDING_PORT}, ['--no-workerThread', '--debug', '--debugKey', 'k']).catch(() => {});
    const until = Date.now() + 20000;
    while (!spawned.has(${PENDING_PORT}) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    throw new Error('the hook fails while the start is pending');
  });
  it('never runs', () => {});
});
describe('a server left running', function() {
  this.timeout(60000);
  it('starts and is never stopped', async () => { await startServer(${HELD_PORT}, ['--no-workerThread', '--debug', '--debugKey', 'k']); });
});
describe('a start on the port it holds', function() {
  this.timeout(60000);
  it('takes the port back', async () => {
    await startServer(${HELD_PORT}, ['--no-workerThread', '--debug', '--debugKey', 'k']);
    process.stdout.write('TOOK-BACK\\n');
  });
});
`;

// A run ended by a signal (timeout's SIGTERM, Ctrl-C's SIGINT, a closed
// terminal's SIGHUP) runs no 'exit' event and no root hook, and a detached
// server is a process group of its own, so the signal sent to the run's group
// misses it. The fixture records one process with the helper's track() and
// one with test-env's startShell, prints both pids, then waits; this file
// sends the signal to the fixture's process group, as timeout does, once both
// are printed. It runs without the repo's mocha config: that config's run
// home (private-home.js) is removed by a root afterAll, which a run ended by
// a signal never reaches. Its prelude runs before the helpers load: the local
// store's own SIGINT/SIGTERM handler (lib/store/json-file.js) raises the
// signal again only when it is the last listener left, so it must still end
// the run when it is registered first.
const signalFixture = (prelude) => `
${prelude}
const {spawn} = require('child_process');
const {track} = require(${JSON.stringify(HELPER)});
// (startShell under another name: what it starts here is a plain node process, not a runtime, which sandbox 74 would count)
const {startShell: startPlainShell} = require(${JSON.stringify(path.join(ROOT, 'test/helpers/test-env.js'))});
describe('a run ended by a signal', function() {
  this.timeout(0);
  it('records two processes, then waits for the signal', async () => {
    const tracked = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore'});
    track(tracked, ${HELD_PORT});
    const shell = startPlainShell(${JSON.stringify(`exec "${process.execPath}" -e "setInterval(() => {}, 1000)"`)});
    process.stdout.write('RECORDED ' + tracked.pid + ' ' + shell.pid + '\\n');
    await new Promise(() => { setInterval(() => {}, 1000); });
  });
});
`;

describe('validation 38: no server a test starts outlives its file', function() {
  if (process.platform === 'win32') return;   // (process groups: POSIX)
  this.timeout(300000);
  const trees = require('../helpers/test-tmp').forFile(['ch-validation-38-']);
  const named = [];
  after(() => killAll(named));

  // Without --exit (CI's largest run), with the repo's mocha config: the root
  // hook stops what is left. With --exit (run-local) and without the root
  // hook (no config; the two other required helpers only): the helper's
  // exit-time stop alone.
  const RUNS = [
    {name: 'mocha without --exit, the root hook', args: []},
    {name: 'mocha --exit, the exit-time stop alone', args: ['--no-config', '--require', 'test/helpers/require-thread-flag.js', '--require', 'test/helpers/port-guard.js', '--exit']}
  ];
  for (const run of RUNS) {
    it(`a hook that fails mid-start, a server left running, and a start on its port: none is left once the file ends (${run.name})`, async () => {
      const dir = trees.mkdtemp('ch-validation-38-');
      const file = path.join(dir, 'fixture.js');
      fs.writeFileSync(file, FIXTURE);
      const env = Object.assign({}, process.env, {NO_COLOR: '1'});
      delete env.CH_TEST_PORT_BASE;
      delete env.FORCE_COLOR;
      delete env.MOCHA_COLORS;
      const mocha = spawn(process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), '--no-color', ...run.args, file],
        {cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true});
      let out = '';
      mocha.stdout.on('data', (c) => { out += c; });
      mocha.stderr.on('data', (c) => { out += c; });
      let timer = null;
      const ended = await new Promise((resolve) => {
        timer = setTimeout(() => { killAll([mocha.pid]); resolve(false); }, 150000);
        mocha.on('close', () => resolve(true));
      }).finally(() => clearTimeout(timer));
      const servers = spawnedIn(out);
      named.push(...servers.map((x) => x.pid));
      // (a stopped server is gone once its kill lands: waited for, at most 5 s)
      const until = Date.now() + 5000;
      let left = servers.filter((x) => alive(x.pid));
      while (left.length > 0 && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        left = servers.filter((x) => alive(x.pid));
      }
      killAll(left.map((x) => x.pid));
      assert.ok(ended, `the fixture did not end within 150 s: ${out.slice(-2000)}`);
      assert.deepStrictEqual(servers.map((x) => x.port), [PENDING_PORT, HELD_PORT, HELD_PORT], `the three servers spawned: ${out.slice(-2000)}`);
      assert.deepStrictEqual(left, [], out.slice(-2000));
      assert.ok(/^TOOK-BACK$/m.test(out), `the start on the held port failed: ${out.slice(-2000)}`);
      assert.ok(new RegExp(`a server from an earlier start \\(pid ${servers[1].pid}\\) still held port ${HELD_PORT}: stopped\\n`).test(out), out.slice(-2000));
    });
  }

  // (no 'exit' event and no root hook: a signal handler stops what the helpers recorded, then the signal ends the run;
  // not on win32, where this describe returns: no process groups to miss, and a signal sent there ends a process
  // without running its handlers)
  const STORE_FIRST = `require(${JSON.stringify(path.join(ROOT, 'lib/store/json-file.js'))}).flushAllOnExit();`;
  const CASES = [
    {sig: 'SIGTERM', prelude: '', name: ''},
    {sig: 'SIGINT', prelude: '', name: ''},
    {sig: 'SIGHUP', prelude: '', name: ''},
    {sig: 'SIGTERM', prelude: STORE_FIRST, name: ', the local store\'s handler registered first'},
    {sig: 'SIGINT', prelude: STORE_FIRST, name: ', the local store\'s handler registered first'}
  ];
  for (const {sig, prelude, name} of CASES) {
    it(`a run ended by ${sig} leaves no process the helpers recorded, and still ends by ${sig}${name}`, async () => {
      const dir = trees.mkdtemp('ch-validation-38-');
      const file = path.join(dir, 'signal-fixture.js');
      fs.writeFileSync(file, signalFixture(prelude));
      const env = Object.assign({}, process.env, {NO_COLOR: '1'});
      delete env.CH_TEST_PORT_BASE;
      const mocha = spawn(process.execPath, [path.join(ROOT, 'node_modules/mocha/bin/mocha.js'), '--no-color', '--no-config', file],
        {cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true});
      let out = '';
      let pids = [];
      let timer = null;
      const ended = await new Promise((resolve) => {
        timer = setTimeout(() => { killAll([mocha.pid]); resolve(false); }, 150000);
        mocha.stderr.on('data', (c) => { out += c; });
        mocha.stdout.on('data', (c) => {
          out += c;
          const m = /^RECORDED (\d+) (\d+)\n/m.exec(out);   // (a whole line: a chunk can end mid-pid)
          if (m != null && pids.length === 0) {
            pids = [Number(m[1]), Number(m[2])];
            named.push(...pids);
            // (the group, as timeout signals it: the recorded processes are groups of their own, so it misses them)
            try { process.kill(-mocha.pid, sig); } catch (e) { /* already gone: the asserts say so */ }
          }
        });
        mocha.on('close', () => resolve(true));
      }).finally(() => clearTimeout(timer));
      // (a stopped process is gone once its kill lands: waited for, at most 5 s)
      const until = Date.now() + 5000;
      let left = pids.filter(alive);
      while (left.length > 0 && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 100));
        left = pids.filter(alive);
      }
      killAll(left);
      assert.ok(ended, `the fixture did not end within 150 s: ${out.slice(-2000)}`);
      assert.strictEqual(pids.length, 2, `both processes recorded: ${out.slice(-2000)}`);
      assert.deepStrictEqual(left, [], `a recorded process outlived the run ended by ${sig}: ${out.slice(-2000)}`);
      assert.strictEqual(mocha.signalCode, sig, `the run ended by its signal: ${out.slice(-2000)}`);
    });
  }

  it('stopOn and stopAll are there for a file\'s after()', () => {
    const helper = require('../helpers/sandbox-server');
    assert.ok(typeof helper.stopOn === 'function' && typeof helper.stopAll === 'function');
  });

  // (test3.js to test7.js fork their server themselves: track() records it with the helper's own, so stopOn(port), the
  // exit-time stop and the root afterAll cover it; and the root afterAll can wait on stopAll's answer)
  it('a process a file spawned itself is stopped, and waited for, once track() records it', async () => {
    const helper = require('../helpers/sandbox-server');
    assert.ok(typeof helper.track === 'function', 'track() is there');
    const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore', windowsHide: true});
    try {
      assert.ok(helper.track(proc, HELD_PORT) === proc);
      await helper.stopOn(HELD_PORT);
      assert.ok(proc.exitCode != null || proc.signalCode != null, 'stopped, and its exit waited for');
    } finally {
      killAll([proc.pid]);
    }
  });

  trees.hooks();
});
