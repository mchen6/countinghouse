// Spawning and calling a countinghouse server for the module-sandbox tests
// (test/sandbox/). One place for the boilerplate the other server tests each
// carry their own copy of: spawn detached so the whole group can be killed,
// collect stdout so tests can look for `module sandbox:` lines, wait for the
// ready line, and talk MCP or plain HTTP to it.
const path    = require('path');
const spawn   = require('child_process').spawn;
const request = require('supertest');
const waitForReady = require('./wait-for-ready');
const {redisArgsFor} = require('./test-env');

const ROOT = path.join(__dirname, '..', '..');

// Every server startServer spawned, by pid, until it exits: {port, server,
// stopping}. A hook that fails while a start is still pending leaves its file
// without the server object (auth 42's before(), with Redis unreachable,
// 11-27), and a spawned server is detached, its own process group, so
// nothing else would stop it. What is still here is stopped by stopOn(port)
// or stopAll() (a file's after()), by the root afterAll in
// test/helpers/stop-servers.js, and at this process's exit (mocha --exit).
// A start on a port a recorded server still holds stops that one first, and
// waits for it to exit (CI runs a folder in one mocha process: an exit-time
// stop alone would let a leaked server hold its port while later files run).
// An entry leaves only when its process has exited, so a start right after
// a stop waits for the port too. Not covered: servers spawned other than
// through startServer or recorded by track(); a start still waiting for its port when a file's
// stopOn() for that port runs, or one begun after the root afterAll (neither
// bumps the generation stopAll does). A mocha ended by a signal (timeout's
// SIGTERM, SIGINT, SIGHUP) has no 'exit' event and runs no root hook:
// test/helpers/stop-on-signal.js runs stopAll then, and the signal still ends
// the run.
const live = new Map();
// (bumped by stopAll: a start still waiting for its port when everything was
// stopped never spawns)
let generation = 0;
function stopEntry(pid, e) {
  e.stopping = true;
  killTree(pid);
}
// -> a promise of every stopped server's exit, at most 5 s each (the root afterAll waits on it, so the run's private
// home is removed only once nothing writes into it; the exit-time call can't wait, and doesn't)
function stopAll() {
  generation++;
  const exits = [];
  for (const [pid, e] of live) {
    if (e.server.exitCode == null && e.server.signalCode == null) {
      exits.push(new Promise((resolve) => {
        const t = setTimeout(resolve, 5000);
        t.unref();
        e.server.once('exit', () => { clearTimeout(t); resolve(); });
      }));
    }
    stopEntry(pid, e);
  }
  return Promise.all(exits);
}
process.on('exit', stopAll);
require('./stop-on-signal').register(stopAll);

// A server a test file spawned itself (test3.js to test7.js fork theirs), recorded as startServer records its own, so
// stopAll, the exit-time stop and stopOn(port) cover it. It must be spawned detached: its own process group, which
// is what a stop kills. -> the server.
function track(server, port) {
  if (server == null || server.pid == null) return server;
  live.set(server.pid, {port, server, stopping: false});
  server.once('exit', () => live.delete(server.pid));
  server.once('error', () => live.delete(server.pid));
  return server;
}
// (each recorded server on `port` stopped, and waited for: at most 5 s each)
function stopOn(port, {say = false} = {}) {
  const on = [...live.entries()].filter(([, e]) => e.port === port);
  return Promise.all(on.map(([pid, e]) => new Promise((resolve) => {
    // (said only for a server nobody had stopped: a leaked one)
    const leaked = say && e.stopping !== true;
    const said = (how) => { if (leaked) process.stderr.write(`sandbox-server: a server from an earlier start (pid ${pid}) still held port ${port}: ${how}\n`); };
    if (e.server.exitCode != null || e.server.signalCode != null) { live.delete(pid); return resolve(); }
    // (one line either way: an exit after the 5 s give-up says nothing more)
    let gaveUp = false;
    const done = setTimeout(() => { gaveUp = true; said('stopped, but it had not exited after 5 s'); resolve(); }, 5000);
    e.server.once('exit', () => { clearTimeout(done); if (!gaveUp) said('stopped'); resolve(); });
    return stopEntry(pid, e);
  })));
}

// opts.expectExit: resolve as soon as the process exits instead of waiting
// for the ready line -- for startup-refusal tests. A server that starts
// instead is killed after 20 s, so a failing test does not leak it.
// opts.env: extra environment variables for the server.
// opts.cwd: the server's working directory (default: the repo root).
// opts.root: a countinghouse installed somewhere else (default: this repo).
// opts.nodeArgs: node's own flags before framework.js (bin/countinghouse
// runs it with --expose-gc: the direct-peer-channels files, #234)
// A child that has exited, with its output read: 'close' (its stdio
// drained) or, when a process that inherited its pipes holds them past the
// exit (a relaunch, a grandchild), the exit and DRAIN_MS more. child.exitedBy
// says which: 'close' or 'exit' (the drain wait ran out, said on stderr: its
// output may be cut). done(code) once; onExit() at the exit itself, for a
// caller's own bound on the run, which the drain wait must not outlast.
const DRAIN_MS = 2000;
function exitedAndDrained(child, done, onExit, drainMs = DRAIN_MS) {
  let finished = false;
  let timer = null;
  const finish = (by, code) => {
    if (finished) return;
    finished = true;
    if (timer != null) clearTimeout(timer);
    child.exitedBy = by;
    done(code);
  };
  child.once('close', (code) => finish('close', code));
  child.once('exit', (code) => {
    if (typeof(onExit) === 'function') onExit(code);
    timer = setTimeout(() => {
      if (!finished) process.stderr.write(`sandbox-server: pid ${child.pid} exited, and its pipes were still held ${drainMs} ms later: its output may be cut\n`);
      finish('exit', code);
    }, drainMs);
  });
}

async function startServer(port, args, opts) {
  opts = opts || {};
  const root = opts.root || ROOT;
  const at = generation;
  await stopOn(port, {say: true});
  if (at !== generation) throw new Error(`sandbox-server: every server was stopped while this start waited for port ${port}: not started`);
  return new Promise((resolve, reject) => {
    const server = spawn(process.execPath,
      (opts.nodeArgs || []).concat([path.join(root, 'framework.js'), '--bindAddr', '127.0.0.1', '--port', String(port)], args, redisArgsFor(args)),
      {cwd: opts.cwd || root,
       env: Object.assign({}, process.env, {NODE_PATH: path.join(root, 'lib')}, opts.env || {}),
       stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    if (server.pid != null) {
      live.set(server.pid, {port, server, stopping: false});
      server.once('exit', () => live.delete(server.pid));
      server.once('error', () => live.delete(server.pid));
    }
    server.output = '';
    server.exitCode = null;
    // (opts.onOutput(server): told after each piece of output, the start's included: a test that acts on a line before ready)
    const told = () => { if (typeof(opts.onOutput) === 'function') opts.onOutput(server); };
    server.stdout.on('data', (chunk) => { server.output += chunk.toString(); told(); });
    server.stderr.on('data', (chunk) => { server.output += chunk.toString(); told(); });
    if (opts.expectExit === true) {
      const timer = setTimeout(() => {
        stopServer(server);
        reject(new Error(`server did not exit; last output: ${server.output.slice(-2000)}`));
      }, opts.exitWithinMs != null ? opts.exitWithinMs : 20000);
      exitedAndDrained(server, (code) => { server.exitCode = code; resolve(server); }, () => clearTimeout(timer));
      return;
    }
    server.on('exit', (code) => { server.exitCode = code; });
    // A server that never got ready is stopped, so a boot failure cannot
    // leave it holding its port and taking the queue's jobs from the next
    // test's server (#72's hung CI run).
    waitForReady(server, (err) => {
      if (err == null) return resolve(server);
      stopServer(server);
      return reject(err);
    });
  });
}

// The server and what it started: by its process group on POSIX; on Windows
// (no groups, and a negative pid does nothing) taskkill's tree kill, so a
// stopped server never keeps answering on its port for the next case.
function killTree(pid) {
  if (process.platform === 'win32') {
    try { require('child_process').execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true}); } catch (e) { /* already gone */ }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch (e) { /* already gone */ }
}

// The server may already be gone if an earlier step failed.
function stopServer(server) {
  if (server == null || server.pid == null) return;
  const e = live.get(server.pid);
  if (e != null) e.stopping = true;
  killTree(server.pid);
}

// Asks the server to shut down (POST /shutdown, as an admin: key), waits at
// most waitMs for its answer, then stops it whatever happened: a server that
// hangs, throws or never answers is killed all the same (#234).
async function shutdownThenStop(server, port, key, {waitMs = 3000} = {}) {
  try {
    if (server != null && server.exitCode == null) {
      const asked = new Promise((resolve) => {
        let r = request(`http://127.0.0.1:${port}`).post('/shutdown');
        if (key != null) r = r.set('X-CH-Key', key);
        r.end(() => resolve());
      });
      await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, waitMs).unref())]);
    }
  } catch (e) {
    // the stop below is what matters
  } finally {
    stopServer(server);
  }
}

// An "unknown tool" answer throws, so a mistyped (or wrongly cased: tool
// names are lowercased) name fails the test that wrote it instead of passing
// silently. opts.allowUnknownTool: for tests that expect a tool to be missing.
function mcpCall(port, key, name, args, opts) {
  return new Promise((resolve, reject) => {
    request(`http://127.0.0.1:${port}`)
      .post('/mcp')
      .set('X-CH-Key', key)
      .set('Accept', 'application/json, text/event-stream')
      .send({jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: {name: name, arguments: args || {}}})
      .end((err, res) => {
        if (err) return reject(err);
        const answer = res.body.result || res.body.error;
        // Either shape: a JSON-RPC error, or a tools/call result with isError.
        const unknown = (res.body.error != null && /unknown tool/.test(String(res.body.error.message))) ||
          (res.body.result != null && res.body.result.isError === true && /unknown tool/.test(JSON.stringify(res.body.result.content || '')));
        if (unknown && !(opts && opts.allowUnknownTool)) {
          return reject(new Error(`mcpCall: unknown tool ${name} -- tool names are lowercase; pass {allowUnknownTool: true} if the test expects it missing`));
        }
        return resolve(answer);
      });
  });
}

function post(port, key, route, body) {
  return new Promise((resolve, reject) => {
    request(`http://127.0.0.1:${port}`)
      .post(route)
      .set('X-CH-Key', key)
      .send(body || {})
      .end((err, res) => (err ? reject(err) : resolve({status: res.status, body: res.body})));
  });
}

// Poll an async or sync predicate every 200 ms until it returns a truthy
// value, which is resolved; reject with `label` after timeoutMs.
// describe: optional, async; on a timeout its answer is added to the error, so
// an intermittent failure reports the state it timed out in.
function waitFor(predicate, timeoutMs, label, describe) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    (async function attempt() {
      let value = null;
      try { value = await predicate(); } catch (e) { value = null; }
      if (value) return resolve(value);
      if (Date.now() > deadline) {
        let state = '';
        if (describe != null) { try { state = `\n${await describe()}`; } catch (e) { state = `\n(could not describe: ${e.message})`; } }
        return reject(new Error(`timed out waiting for ${label}${state}`));
      }
      setTimeout(attempt, 200);
    })();
  });
}

module.exports = {ROOT, exitedAndDrained, startServer, stopServer, stopOn, stopAll, track, shutdownThenStop, mcpCall, post, waitFor, redisArgsFor};
