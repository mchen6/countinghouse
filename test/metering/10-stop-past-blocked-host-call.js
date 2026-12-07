'use strict';
// A stop never waits for a call blocked in the system. libuv joins its
// threads at exit, so a host call that never returns (one stuck in the
// kernel on a network volume that never answers) held process.exit, and
// the runtime's stop drained within its bounds and then hung at the exit
// until the call returned: only a SIGKILL ended it. (A FIFO with no writer
// is the test's stand-in for such a call, opened here directly: the file
// broker opens every file non-blocking, so a module's FIFO never blocks.)
// - In the runtime: a file call the broker made on the host still under way
//   at the exit ends the process by SIGKILL, from the last 'exit' listener,
//   after the others (the local store's flush): what was billed is written
//   (lib/shutdown.js exitProcess, lib/fs-broker/host-calls.js).
// - In --hardened's launcher, for a call the runtime does not track: the
//   first stop it forwards arms a bound, the runtime's longest stop and a
//   margin, past which it kills the runtime and says so
//   (lib/hardened-launch.js forwardStops, lib/shutdown.js killAfterMs).
const assert = require('assert');
const events = require('events');
const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');
const {forFile} = require('../helpers/test-tmp');

describe('metering 10: --hardened\'s launcher kills a server still there past its longest stop', () => {
  const {forwardStops} = require('../../lib/hardened-launch');
  const shutdown = () => require('../../lib/shutdown');
  before(() => { shutdown().resetForTests({exit: () => {}}); });
  after(() => { shutdown().resetForTests(); });
  // a launcher, its child and its timers, as forwardStops sees them
  const launcher = (platform, killAfterMs, child = {exitCode: null, signalCode: null}) => {
    const proc = new events.EventEmitter();
    const killed = [];
    const said = [];
    const timers = [];
    child.kill = (sig) => { killed.push(sig); };
    forwardStops(proc, child, platform, {killAfterMs, say: (t) => said.push(t), setTimer: (fn, ms) => { timers.push({fn, ms}); return null; }});
    return {proc, child, killed, said, timers};
  };

  it('the first stop forwarded arms the bound; a later one forwards again, never re-arming it; past it the server is killed, and that is said', () => {
    const l = launcher('linux', 7000);
    l.proc.emit('SIGTERM');
    assert.deepStrictEqual(l.killed, ['SIGTERM']);
    assert.deepStrictEqual(l.timers.map((t) => t.ms), [7000]);
    l.proc.emit('SIGINT');
    l.proc.emit('SIGTERM');
    assert.deepStrictEqual(l.killed, ['SIGTERM', 'SIGINT', 'SIGTERM']);
    assert.strictEqual(l.timers.length, 1, 'armed once');
    l.timers[0].fn();
    assert.deepStrictEqual(l.killed, ['SIGTERM', 'SIGINT', 'SIGTERM', 'SIGKILL']);
    assert.strictEqual(l.said.length, 1);
    assert.ok(/^--hardened: the server did not end within 7 s of its stop; it was killed/.test(l.said[0]), l.said[0]);
  });

  it('a server that ended before the bound is not killed', () => {
    const l = launcher('linux', 7000);
    l.proc.emit('SIGTERM');
    l.child.exitCode = 143;
    l.timers[0].fn();
    assert.deepStrictEqual(l.killed, ['SIGTERM']);
    assert.deepStrictEqual(l.said, []);
  });

  it('on Windows nothing is forwarded and no bound is armed', () => {
    const l = launcher('win32', 7000);
    l.proc.emit('SIGINT');
    l.proc.emit('SIGBREAK');
    assert.deepStrictEqual([l.killed, l.timers], [[], []]);
  });

  it('the bound is the runtime\'s longest stop, from its own figures (the calls, the charges, the written pause), and a margin', () => {
    shutdown().resetForTests({exit: () => {}, callsMs: 4000, chargesMs: 3000});
    try {
      assert.strictEqual(shutdown().killAfterMs(), 4000 + 3000 + 100 + 5000);
    } finally {
      shutdown().resetForTests({exit: () => {}});
    }
  });
});

// The runtime's own exit path, in a process of its own (the runtime's lib
// loaded, no server, no broker): its stop drained, then its exit. A pool
// thread there is truly blocked -- a FIFO with no writer, opened directly --
// and the broker's record of host calls says one is under way, as a
// broker's call stuck on a hung volume would leave it.
const linux = process.platform === 'linux' ? describe : describe.skip;
linux('metering 10: the runtime\'s exit with a host call blocked in the system', function() {
  this.timeout(60000);
  const tmp = forFile(['ch-metering-10-']);
  const LIB = path.join(__dirname, '..', '..', 'lib');
  // (past this the process is taken as hung, and killed by its group)
  const HUNG_MS = 15000;
  // -> {code, signal, out, flushed} once it ended, or {hung: true, out}
  const exitOf = (dir, {fifo, marked}) => new Promise((resolve) => {
    const flushed = path.join(dir, 'flushed');
    const script = `
      const fs = require('fs');
      // (an exit listener of the runtime's, registered at its start: the local store's flush)
      process.on('exit', () => fs.writeFileSync(${JSON.stringify(flushed)}, 'flushed'));
      ${fifo ? `fs.promises.open(${JSON.stringify(path.join(dir, 'fifo'))}, 'r').catch(() => {});` : ''}
      ${marked ? `try { require(${JSON.stringify(path.join(LIB, 'fs-broker', 'host-calls.js'))}).begun(); } catch (e) { /* a lib without the record */ }` : ''}
      // (the open reaches its pool thread first)
      setTimeout(() => require(${JSON.stringify(path.join(LIB, 'shutdown'))}).drainThenExit(0), 300);`;
    const child = require('child_process').spawn(process.execPath, ['-e', script], {detached: true, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
      resolve({hung: true, out});
    }, HUNG_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(t);
      resolve({code, signal, out, flushed: fs.existsSync(flushed)});
    });
  });
  const KILLED = /exit: 1 file call on the host still blocked in the system, which the exit would wait for: the process ends by SIGKILL/;

  it('a pool thread truly blocked, and recorded: the process ends by SIGKILL after its exit listeners, saying why', async() => {
    const dir = tmp.mkdtemp('ch-metering-10-');
    execFileSync('mkfifo', [path.join(dir, 'fifo')]);
    const r = await exitOf(dir, {fifo: true, marked: true});
    assert.ok(r.hung !== true, `the exit hung: ${r.out}`);
    assert.deepStrictEqual([r.code, r.signal], [null, 'SIGKILL'], r.out);
    assert.ok(KILLED.test(r.out), r.out);
    assert.strictEqual(r.flushed, true, 'the exit listeners ran first');
    // (the FIFO's writer end opened now: no reader is left to take it)
    assert.throws(() => fs.openSync(path.join(dir, 'fifo'), fs.constants.O_WRONLY | fs.constants.O_NONBLOCK), /ENXIO/);
  });

  it('a host call recorded, none blocked: the same SIGKILL, decided by the record', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, marked: true});
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [null, 'SIGKILL', true], r.out);
    assert.ok(KILLED.test(r.out), r.out);
  });

  it('no host call recorded: the exit is the plain one, its code kept', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, marked: false});
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [0, null, true], r.out);
    assert.ok(!KILLED.test(r.out), r.out);
  });

  tmp.hooks();
});
