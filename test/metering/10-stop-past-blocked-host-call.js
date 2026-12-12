'use strict';
// A stop never waits for a call blocked in the system. libuv joins its
// threads at exit, so a host call that never returns (one stuck in the
// kernel on a network volume that never answers) held process.exit, and
// the runtime's stop drained within its bounds and then hung at the exit
// until the call returned: only a SIGKILL ended it. (A FIFO with no writer
// is the test's stand-in for such a call, opened here directly: the file
// broker opens every file non-blocking, so a module's FIFO never blocks.)
// - In the runtime: a file call the broker made on the host still under way
//   at the exit, past a second's wait for it, ends the process by SIGKILL,
//   from the last 'exit' listener,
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
      assert.strictEqual(shutdown().killAfterMs(), 4000 + 3000 + 100 + 1000 + 5000);
    } finally {
      shutdown().resetForTests({exit: () => {}});
    }
  });

  // (the settings tool may raise requestTimeout while the server runs, past
  // what the launcher read at its start: the launcher's bound counts the
  // longest it allows, or the flag's own where that is longer)
  describe('the calls\' part of the bound', () => {
    const options = require('../../lib/cli-options');
    let was;
    before(() => { was = options.requestTimeout; });
    after(() => { options.requestTimeout = was; });
    const SETTABLE = () => require('../../lib/settings-tool').ALLOWLIST.requestTimeout.max;
    it('is the longest call time the settings allow, with a --requestTimeout below it', () => {
      shutdown().resetForTests({exit: () => {}, chargesMs: 3000});
      options.requestTimeout = 30000;
      assert.strictEqual(shutdown().killAfterMs(), SETTABLE() + 1000 + 3000 + 100 + 1000 + 5000);
      shutdown().resetForTests({exit: () => {}});
    });
    it('is --requestTimeout\'s own, above the longest the settings allow', () => {
      shutdown().resetForTests({exit: () => {}, chargesMs: 3000});
      options.requestTimeout = SETTABLE() + 60000;
      assert.strictEqual(shutdown().killAfterMs(), SETTABLE() + 60000 + 1000 + 3000 + 100 + 1000 + 5000);
      shutdown().resetForTests({exit: () => {}});
    });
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
  // -> {code, signal, out, flushed (once, with the exit's code)} once it
  // ended, or {hung: true, out}
  // marked: true, a host call recorded and never ended; a number, one begun
  // as the stop begins that ends that many ms later (past the drain, within
  // the exit's wait for it). second: a call still running holds the first
  // signal's drain, and a second signal exits at once, with a host call
  // begun just before it that ends 600 ms later, within the wait a drained
  // exit would give it. throws: an exit listener before the flush and one
  // after it, each throwing this, in a process that logs an uncaught error
  // and goes on, as the runtime's does (framework.js), with something still
  // open
  const exitOf = (dir, {fifo, marked, second, throws}) => new Promise((resolve) => {
    const flushed = path.join(dir, 'flushed');
    const script = `
      const fs = require('fs');
      ${throws !== undefined ? `process.on('exit', () => { throw ${throws}; });` : ''}
      // (an exit listener of the runtime's, registered at its start: the local store's flush, a line each time it runs)
      process.once('exit', (code) => fs.appendFileSync(${JSON.stringify(flushed)}, 'flushed ' + code + '\\n'));
      ${throws !== undefined ? `process.on('exit', () => { throw ${throws}; });
      process.on('uncaughtException', (e) => { process.stderr.write('logged: ' + e.message + '\\n'); });
      setInterval(() => {}, 1000);` : ''}
      ${fifo ? `fs.promises.open(${JSON.stringify(path.join(dir, 'fifo'))}, 'r').catch(() => {});` : ''}
      ${marked === true ? `try { require(${JSON.stringify(path.join(LIB, 'fs-broker', 'host-calls.js'))}).begun(); } catch (e) { /* a lib without the record */ }` : ''}
      ${second === true ? `const sd = require(${JSON.stringify(path.join(LIB, 'shutdown'))}); sd.resetForTests({repeatMs: 0}); sd.holdCall();
      setTimeout(() => {
        sd.signal(0);
        const end = require(${JSON.stringify(path.join(LIB, 'fs-broker', 'host-calls.js'))}).begun();
        setTimeout(end, 600);
        sd.signal(0);
      }, 300);` : ''}
      // (the open reaches its pool thread first)
      ${second === true ? '' : `setTimeout(() => {
        ${typeof marked === 'number' ? `try { setTimeout(require(${JSON.stringify(path.join(LIB, 'fs-broker', 'host-calls.js'))}).begun(), ${marked}); } catch (e) { /* a lib without the record */ }` : ''}
        require(${JSON.stringify(path.join(LIB, 'shutdown'))}).drainThenExit(0);
      }, 300);`}`;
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
      resolve({code, signal, out, flushed: fs.existsSync(flushed) && fs.readFileSync(flushed, 'utf8') === 'flushed 0\n'});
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
  });

  it('a host call recorded, none blocked: the same SIGKILL, decided by the record', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, marked: true});
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [null, 'SIGKILL', true], r.out);
    assert.ok(KILLED.test(r.out), r.out);
  });

  it('a host call recorded that ends within the exit\'s wait for it: the exit is the plain one, its code kept', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, marked: 400});
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [0, null, true], r.out);
    assert.ok(!KILLED.test(r.out), r.out);
  });

  it('a second signal\'s at-once exit does not wait for a host call: the SIGKILL comes at once, after the exit listeners', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, second: true});
    assert.ok(r.hung !== true, `the exit hung: ${r.out}`);
    assert.ok(/stopping at once on a second signal/.test(r.out), r.out);
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [null, 'SIGKILL', true], r.out);
    assert.ok(KILLED.test(r.out), r.out);
  });

  for (const [what, throws, said] of [
    ['an error', "new Error('a listener of another kind')", 'a listener of another kind'],
    ['a value with no text form', 'Object.create(null)', 'an error with no message']
  ]) {
    it(`exit listeners that throw ${what}, with a pool thread blocked: every other listener still runs, once, then the process ends by SIGKILL, saying why`, async() => {
      const dir = tmp.mkdtemp('ch-metering-10-');
      execFileSync('mkfifo', [path.join(dir, 'fifo')]);
      const r = await exitOf(dir, {fifo: true, marked: true, throws});
      assert.ok(r.hung !== true, `the exit hung: ${r.out}`);
      assert.deepStrictEqual([r.code, r.signal, r.flushed], [null, 'SIGKILL', true], r.out);
      assert.ok(KILLED.test(r.out), r.out);
      assert.strictEqual(r.out.split(`exit: a step failed: ${said}\n`).length - 1, 2, r.out);
    });
  }

  it('no host call recorded: the exit is the plain one, its code kept', async() => {
    const r = await exitOf(tmp.mkdtemp('ch-metering-10-'), {fifo: false, marked: false});
    assert.deepStrictEqual([r.code, r.signal, r.flushed], [0, null, true], r.out);
    assert.ok(!KILLED.test(r.out), r.out);
  });

  tmp.hooks();
});
