const fs = require('fs');
const {pinRootAuth} = require('../helpers/root-auth');
const cwdTmp = require('../helpers/test-tmp').forFile(['ch-dpc04-cwd-']);
const {deviceIDForName} = require('../../lib/call-address');
const path = require('path');
const {ROOT, startServer, shutdownThenStop} = require('../helpers/sandbox-server');
// (a module named from the root, which is no longer the server's working directory)
const fromRoot = (a) => (a.startsWith('./') ? path.join(ROOT, a) : a);
const request = require('supertest');
const {testPort} = require('../helpers/test-env');

const url = `http://127.0.0.1:${testPort(9527)}`;

// docs/direct-peer-channels-design.md section 5, step 4's required test:
// a direct-channel call produces a metering record, with fields consistent
// with other entry paths' records.
//
// Self-contained, own server (like 03-grant-time-auth.js), rather than
// loaded into test8.js: needs --mcpToolCallCost set to a nonzero value to
// make recordCall's effect on balance actually assertable -- N recordCalls
// at test8.js's default cost of 0 would be indistinguishable from 1 by
// balance alone, and distinguishing exactly that (one recordCall per hop,
// not more) is the whole point of this test.
//
// Uses echo-device-client-module (x/API), not composite-demo:
// that action calls echo-device-module *without* the calling module doing
// any explicit CHUtil.recordUsage of its own, which is exactly what D5 is
// meant to cover (a module that doesn't meter itself still gets billed).
// composite-demo *also* calls CHUtil.recordUsage per hop, purely as its
// own app-layer bookkeeping now (see docs/composite-tools.md's "billing
// authority" principle) -- it used to call the balance-deducting
// CHUtil.recordCall there too, which caused real, reproducible
// double-billing once --directPeerChannels was on (composite-demo-internal's
// balance moved by 3x cost for a 2-hop call, not 2x); see
// test/direct-peer-channels/06-no-double-billing.js for the composite-demo
// case specifically, now fixed. Testing through echo-device-client-module
// here keeps this test's assertion unambiguous: exactly one platform
// metering charge should fire for exactly one hop.
describe('direct-peer-channels 04: automatic metering on the direct path (D5)', function() {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-dpc04-cwd-'); });
  this.timeout(0);

  // started on the run's own port (testPort), stopped in after() whatever
  // happens (#234: it used to listen on the default port, and to be asked
  // to stop on another, so a failing run left it running)
  let server = null;
  before(async function() {
    this.timeout(0);
    console.log('starting countinghouse with --mcpToolCallCost 1 to make recordCall\'s effect assertable...');
    server = await startServer(testPort(9527), '--workerThread --debug --debugKey aabbcc --mcpToolCallCost 1 --directPeerChannels --loadModule ./pre-installed-packages/echo-device-module --loadModule ./pre-installed-packages/echo-device-client-module'.split(/\s+/).filter(Boolean).map(fromRoot), {cwd: serverCwd, nodeArgs: ['--expose-gc']});
  });

  after(() => {
    // asked to stop, then stopped whatever it answered, or did not (#234) // /shutdown is now admin-gated
    return shutdownThenStop(server, testPort(9527), 'aabbcc');
  });

  const ECHO_DEVICE_CLIENT_ID = deviceIDForName('echo-device-client'); // echo-device-client-module
  const ECHO_DEVICE_ID        = deviceIDForName('echo-device'); // echo-device-module, called directly for the baseline below

  function getBalance(cb) {
    request(url).get('/balance')
    .set('X-CH-Key', 'aabbcc') // echo-device-client-module's hardcoded ServiceClient appKey -- see its device.js
    .end((err, res) => {
      if (err) return cb(err);
      return cb(null, res.body.balance);
    });
  }

  const SETTLE_POLL_MS    = 200;
  const SETTLE_STABLE     = 3;
  const SETTLE_TIMEOUT_MS = 15000;

  // The *hop* charge is awaited before the reply (see the note in the second
  // test below), but the *outer* HTTP invoke-action charge is not: it goes
  // through Session.prototype.recordMeteredCall (lib/session.js), which is
  // deliberately fire-and-forget and can land after the response has already
  // been sent. Reading the balance straight out of an invoke callback
  // therefore races that charge, and the miss shows up as an off-by-the-
  // outer-charge result rather than as an obvious failure.
  //
  // Waiting for a specific expected value would defeat the purpose of these
  // tests -- they exist to catch a hop being billed twice, so stopping as
  // soon as the expected number appears would hide a surplus charge landing
  // just after. Wait for the balance to stop moving instead, then assert.
  // See 06-no-double-billing.js for the same helper and the fuller rationale.
  function settledBalance(mustDifferFrom, cb) {
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    let last     = null;
    let stable   = 0;
    let changed  = (mustDifferFrom === null);

    (function poll() {
      getBalance((err, balance) => {
        if (err) return cb(err);
        if (typeof balance !== 'number') {
          return cb(new Error(`direct-peer-channels 04 fail: /balance did not return a numeric balance, got ${JSON.stringify(balance)}`));
        }

        if (balance !== mustDifferFrom) changed = true;
        stable = (last !== null && balance === last) ? stable + 1 : 1;
        last   = balance;

        if (changed && stable >= SETTLE_STABLE) return cb(null, balance);

        if (Date.now() >= deadline) {
          return cb(new Error(`direct-peer-channels 04 fail: balance did not ${
                              changed ? 'settle' : `move from ${mustDifferFrom}`
                              } within ${SETTLE_TIMEOUT_MS}ms (last read ${balance})`));
        }
        setTimeout(poll, SETTLE_POLL_MS);
      });
    })();
  }

  function invoke(cb) {
    request(url).post(`/devices/${ECHO_DEVICE_CLIENT_ID}/invoke-action`)
    .set('X-CH-Key', 'aabbcc')
    .send({serviceID: 'urn:example-com:serviceID:x', actionName: 'API', input: {}})
    .end((err, res) => {
      if (err) return cb(err);
      return cb(null, res.body);
    });
  }

  // A non-composing call: straight to echo-device-module, zero inner hops.
  // Its cost is entirely the outer HTTP invoke-action charge.
  function invokeDirect(cb) {
    request(url).post(`/devices/${ECHO_DEVICE_ID}/invoke-action`)
    .set('X-CH-Key', 'aabbcc')
    .send({serviceID: 'urn:countinghouse-com:serviceID:echoService', actionName: 'echo', input: {foo: [{item1: 'x'}], bar: 'y'}})
    .end((err, res) => {
      if (err) return cb(err);
      return cb(null, res.body);
    });
  }

  // Measured, not assumed. HTTP invoke-action is itself a metered entry path
  // (it always should have been -- until 2026-08-11 it recorded nothing,
  // which is what this test's original "delta must be 1" expectation had
  // quietly baked in). So the total for a composing call is now
  //   outer invoke-action charge + one platform charge per inner hop
  // and asserting a bare total can no longer distinguish "one charge per
  // hop" from "the outer call is being double-counted". Measuring the outer
  // charge separately, against a module that makes no inner calls at all, is
  // what keeps this test a statement about *hops* rather than about the
  // total.
  let outerCallCost = null;

  it('a plain (non-composing) call establishes the outer invoke-action charge', (done) => {
    settledBalance(null, (err, before) => {
      if (err) return done(err);

      invokeDirect((err, body) => {
        if (err) return done(err);
        if (body.output == null) return done(new Error(`direct-peer-channels 04 fail: baseline invoke did not succeed: ${JSON.stringify(body)}`));

        settledBalance(before, (err, after) => {
          if (err) return done(err);
          outerCallCost = before - after;
          if (outerCallCost !== 1) {
            return done(new Error(`direct-peer-channels 04 fail: expected a plain invoke-action with zero inner hops to cost exactly 1 (the outer charge, cost=1), got ${outerCallCost}`));
          }
          return done();
        });
      });
    });
  });

  it('a call over a direct peer channel bills the hop exactly once, not zero or twice', (done) => {
    settledBalance(null, (err, before) => {
      if (err) return done(err);

      invoke((err, body) => {
        if (err) return done(err);
        if (body.output == null) return done(new Error(`direct-peer-channels 04 fail: invoke did not succeed: ${JSON.stringify(body)}`));

        // The *hop* charge is a synchronous request/reply (see
        // lib/peer-channel-broker.js's handleMeteringRequest and
        // lib/device-manager.js's onPeerChannelOpen): invoke()'s own
        // callback above only fires after that charge has already landed.
        // The outer HTTP invoke-action charge is the one that has not --
        // Session.prototype.recordMeteredCall is fire-and-forget -- and
        // `delta` below spans both, so it still has to be read from a
        // settled balance. Only the hop half of it was ever race-free.
        settledBalance(before, (err, after) => {
          if (err) return done(err);
          const delta = before - after;
          const hopCost = delta - outerCallCost;
          if (hopCost !== 1) {
            return done(new Error(`direct-peer-channels 04 fail: expected the single inner hop to be billed exactly once (cost=1), got ${hopCost
                                  } (total delta ${delta} minus the measured outer invoke-action charge ${outerCallCost}; before=${before}, after=${after})`));
          }
          return done();
        });
      });
    });
  });
  cwdTmp.hooks();
  rootPin.hooks();
});
