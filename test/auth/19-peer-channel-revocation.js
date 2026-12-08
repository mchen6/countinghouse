// A grant revoked while the server runs must close the direct peer channel
// that was opened under it.
//
// On the direct path (the default) a module's right to call another
// module's device is checked once, when the channel between their workers is
// brokered, and the channel is then reused. Nothing used to re-check it, so
// with an AuthProvider that can change at run time -- auth.json here,
// rewritten and reloaded (POST /reload-auth), exactly as an operator would;
// a reload re-reads the grants but tells no open channel -- a revoked module
// identity kept reaching the device until its worker happened to restart. The broker now
// re-runs the same check for every open grant on a timer
// (--peerChannelAuthRecheckSeconds, 1 here, 5 by default) and closes the
// channel on a denial.
//
// echo-device-client-module calls echo-device-module as the identity
// "aabbcc" (its baked-in appKey), so that is the grant this revokes. The
// outer caller keeps its own grant throughout: what must start failing is
// the inner hop, not the outer call's own authorization.
const assert  = require('assert');
const fs      = require('fs');
const path    = require('path');
const request = require('supertest');

const waitForReady = require('../helpers/wait-for-ready');
const {testPort, redisFlag, startShell, stopAll} = require('../helpers/test-env');

const ROOT    = path.join(__dirname, '..', '..');
const PORT    = testPort(9601);
const url     = `http://127.0.0.1:${PORT}`;
// (made in before())
const tmp = require('../helpers/test-tmp').forFile(['ch-auth-19-']);
let AUTH_PATH = null;

const CALLER          = `caller-key-19-${process.pid}`;
const MODULE_IDENTITY = 'aabbcc';

const RECHECK_SECONDS = 1;

// auth.json, owner-only, with the module identity granted every device or none
function writeAuth(granted) {
  fs.writeFileSync(AUTH_PATH, JSON.stringify({
    [CALLER]: {userName: 'caller', devices: ['*'], admin: true},
    // echo-device-client-module declares its calls (R2-1 Task 4), so the
    // identity must run it: bound by its module name (#147, #148)
    [MODULE_IDENTITY]: {userName: 'echo-device-client-module', devices: granted ? ['*'] : [], runsModules: ['echo-device-client-module']}
  }), {mode: 0o600});
}

// the operator's reload; it must apply
function reloadAuth(cb) {
  request(url).post('/reload-auth').set('X-CH-Key', CALLER).send({}).end((err, res) => {
    if (err) return cb(err);
    if (res.status !== 200 || res.body == null || res.body.ok !== true) return cb(new Error(`the reload did not apply: ${res.status} ${JSON.stringify(res.body)}`));
    return cb();
  });
}

function callThroughTheHop(cb) {
  request(url).post('/mcp').set('Content-Type', 'application/json').set('X-CH-Key', CALLER)
    .send({jsonrpc: '2.0', id: 1, method: 'tools/call',
           params: {name: 'echo_device_client_x_api', arguments: {}}})
    .end((err, res) => {
      if (err) return cb(err);
      const result = res.body.result;
      return cb(null, {ok: (result != null && result.isError !== true), body: res.body});
    });
}

// Calls until the hop's outcome is `wantOk`, or fails with the last body seen.
function untilHopIs(wantOk, deadlineMs, cb) {
  const deadline = Date.now() + deadlineMs;
  (function attempt() {
    callThroughTheHop((err, outcome) => {
      if (err) return cb(err);
      if (outcome.ok === wantOk) return cb(null, outcome);
      if (Date.now() > deadline) {
        return cb(new Error(`the hop was still ${outcome.ok ? 'succeeding' : 'failing'} after ${deadlineMs} ms: ${
          JSON.stringify(outcome.body)}`));
      }
      return setTimeout(attempt, 300);
    });
  })();
}

describe('auth 19: revoking a module identity closes its open peer channel', function() {
  this.timeout(0);

  before((done) => {
    AUTH_PATH = path.join(tmp.mkdtemp('ch-auth-19-'), 'auth.json');
    writeAuth(true);

    waitForReady(startShell(`"./bin/countinghouse"${redisFlag()} --workerThread --bindAddr 127.0.0.1 --port ${PORT
         } --authProvider file --authConfigPath ${AUTH_PATH
         } --peerChannelAuthRecheckSeconds ${RECHECK_SECONDS
         } --loadModule ./pre-installed-packages/echo-device-module` +
         ' --loadModule ./pre-installed-packages/echo-device-client-module',
         {cwd: ROOT}, () => {}), done);
  });

  after((done) => {
    stopAll(() => {
      done();
    });
  });

  it('the hop works while the module identity is granted (this opens the channel)', (done) => {
    callThroughTheHop((err, outcome) => {
      assert.ifError(err);
      assert.strictEqual(outcome.ok, true, `expected the hop to succeed: ${JSON.stringify(outcome.body)}`);
      done();
    });
  });

  it('is refused within a few re-check intervals of the grant being revoked', (done) => {
    writeAuth(false);
    reloadAuth((e) => (e != null ? done(e) : untilHopIs(false, 8000, (err) => { done(err); })));
  });

  it('stays refused: the channel is not quietly re-opened', (done) => {
    setTimeout(() => {
      callThroughTheHop((err, outcome) => {
        assert.ifError(err);
        assert.strictEqual(outcome.ok, false, `expected the hop to stay refused: ${JSON.stringify(outcome.body)}`);
        done();
      });
    }, RECHECK_SECONDS * 2000);
  });

  it('works again once the grant is restored', (done) => {
    writeAuth(true);
    reloadAuth((e) => (e != null ? done(e) : untilHopIs(true, 8000, (err) => { done(err); })));
  });
  tmp.hooks();
});

describe('auth 19b: --peerChannelAuthRecheckSeconds', () => {
  const options = require('../../lib/cli-options');

  // every other file in this mocha process expects the bare defaults
  after(() => { options.setOptions({workerThread: false}); });

  function parsed(argv) {
    options.setOptions(Object.assign({workerThread: false}, argv));
    return options.peerChannelAuthRecheckSeconds;
  }

  it('defaults to 5', () => { assert.strictEqual(parsed({}), 5); });
  it('takes a number of seconds', () => { assert.strictEqual(parsed({peerChannelAuthRecheckSeconds: 30}), 30); });
  it('0 turns the re-check off', () => { assert.strictEqual(parsed({peerChannelAuthRecheckSeconds: 0}), 0); });
  it('falls back to 5 on a negative or non-numeric value', () => {
    assert.strictEqual(parsed({peerChannelAuthRecheckSeconds: -1}), 5);
    assert.strictEqual(parsed({peerChannelAuthRecheckSeconds: 'soon'}), 5);
  });
  it('reaches a worker unchanged', () => {
    options.setOptions({peerChannelAuthRecheckSeconds: 0, workerThread: false});
    assert.strictEqual(options.getOptions().peerChannelAuthRecheckSeconds, 0);
  });
});
