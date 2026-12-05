const path = require('path');
const {ROOT, startServer, shutdownThenStop} = require('../helpers/sandbox-server');
// (a module named from the root, which is no longer the server's working directory)
const fromRoot = (a) => (a.startsWith('./') ? path.join(ROOT, a) : a);
const {pinRootAuth} = require('../helpers/root-auth');
const cwdTmp = require('../helpers/test-tmp').forFile(['ch-dpc06-cwd-']);
const {deviceIDForName} = require('../../lib/call-address');
const request = require('supertest');
const {testPort} = require('../helpers/test-env');

const url = `http://127.0.0.1:${testPort(9527)}`;

// Regression test for the double-billing fix (docs/composite-tools.md's
// "billing authority" principle): platform automatic metering is now the
// SOLE thing that deducts balance for a cross-worker call, on both the
// main-thread-routed path (lib/device-manager.js's
// sendInvokeActionMessageToWorker) and the --directPeerChannels path
// (lib/peer-channel-broker.js's handleMeteringRequest). composite-demo's
// own CHUtil.recordUsage call (com-countinghouse-compositeService-run.js)
// is app-layer bookkeeping only now and never touches balance -- before
// this fix, composite-demo-internal's balance dropped by 3x the per-hop
// cost for this exact 2-hop call when --directPeerChannels was on (one
// double-counted hop), not 2x. See test/direct-peer-channels/04-metering.js
// for the equivalent single-hop, no-self-metering case.
//
// Standalone-only (own --debugKey/--mcpToolCallCost/--loadModule set,
// incompatible with test8.js's shared server -- see that file's
// STANDALONE_ONLY_PEER_CHANNEL_TESTS comment for why these can never run
// concurrently with it or with each other).
const COMPOSITE_DEVICE_ID = deviceIDForName('composite-demo'); // composite-demo
const ECHO_DEVICE_ID      = deviceIDForName('echo-device'); // echo-device-module, called directly for the outer-charge baseline
const INTERNAL_API_KEY    = 'composite-demo-internal'; // composite-demo/device.js's fixed internal identity

function loadModuleArgs() {
  return '--loadModule ./pre-installed-packages/composite-demo ' +
         '--loadModule ./pre-installed-packages/transform-demo ' +
         '--loadModule ./pre-installed-packages/echo-device-module';
}

function getBalance(cb) {
  request(url).get('/balance')
  .set('X-CH-Key', INTERNAL_API_KEY)
  .end((err, res) => {
    if (err) return cb(err);
    return cb(null, res.body.balance);
  });
}

const SETTLE_POLL_MS    = 200;   // gap between balance reads
const SETTLE_STABLE     = 3;     // identical consecutive reads that count as quiesced
const SETTLE_TIMEOUT_MS = 15000; // overall cap before giving up

// Balance debits are applied asynchronously: an invoke's HTTP response can
// return before every hop's metering write has landed. Reading the balance
// straight out of the invoke callback therefore races the debits, and the
// shortfall shows up as an under-count -- observed under full-suite load as
// a 2-hop composite call measuring as 1 hop, while the bill array in the
// same response correctly held 2 entries.
//
// Polling until the *expected* number appears would be the wrong fix: this
// test exists to catch double-billing, so stopping the moment the balance
// reaches the expected value would hide a third charge arriving just after.
// Instead wait for the balance to go quiet -- unchanged across several
// consecutive reads -- and only then let the caller assert. A surplus
// charge either keeps the balance moving (so we keep waiting) or has landed
// before it settles; either way the assertion still sees it.
//
// mustDifferFrom: when non-null, also require the balance to have moved off
// that value first. Every call site here is known to cost at least the outer
// invoke-action charge, so "quiet" must not be satisfied by reading three
// times before the first debit even lands.
function settledBalance(mustDifferFrom, cb) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let last     = null;
  let stable   = 0;
  let changed  = (mustDifferFrom === null);

  (function poll() {
    getBalance((err, balance) => {
      if (err) return cb(err);
      if (typeof balance !== 'number') {
        return cb(new Error(`06-no-double-billing fail: /balance did not return a numeric balance, got ${JSON.stringify(balance)}`));
      }

      if (balance !== mustDifferFrom) changed = true;
      stable = (last !== null && balance === last) ? stable + 1 : 1;
      last   = balance;

      if (changed && stable >= SETTLE_STABLE) return cb(null, balance);

      if (Date.now() >= deadline) {
        return cb(new Error(`06-no-double-billing fail: balance did not ${
                            changed ? 'settle' : `move from ${mustDifferFrom}`
                            } within ${SETTLE_TIMEOUT_MS}ms (last read ${balance})`));
      }
      setTimeout(poll, SETTLE_POLL_MS);
    });
  })();
}

function invokeComposite(cb) {
  request(url).post(`/devices/${COMPOSITE_DEVICE_ID}/invoke-action`)
  .set('X-CH-Key', INTERNAL_API_KEY)
  .send({serviceID: 'urn:countinghouse-com:serviceID:compositeService', actionName: 'run', input: {text: 'hello'}})
  .end((err, res) => {
    if (err) return cb(err);
    return cb(null, res.body);
  });
}

// A non-composing call: straight to echo-device-module, zero inner hops, so
// its whole cost is the outer HTTP invoke-action charge.
//
// This baseline is measured rather than assumed because HTTP invoke-action
// is itself a metered entry path. It always should have been; until
// 2026-08-11 it recorded nothing at all, and this test's original "delta
// must be 2" expectation had quietly baked that bug in. With the outer call
// correctly billed, a 2-hop composite call costs 1 (outer) + 2 (hops) = 3,
// and asserting the bare total could no longer tell "one charge per hop"
// apart from "a hop got double-counted" -- which is the only thing this
// regression test exists to detect. Subtracting a separately measured outer
// charge keeps the assertion about hops.
function invokeDirect(cb) {
  request(url).post(`/devices/${ECHO_DEVICE_ID}/invoke-action`)
  .set('X-CH-Key', INTERNAL_API_KEY)
  .send({serviceID: 'urn:countinghouse-com:serviceID:echoService', actionName: 'echo', input: {foo: [{item1: 'x'}], bar: 'y'}})
  .end((err, res) => {
    if (err) return cb(err);
    return cb(null, res.body);
  });
}

function measureOuterCallCost(cb) {
  settledBalance(null, (err, before) => {
    if (err) return cb(err);
    invokeDirect((err, body) => {
      if (err) return cb(err);
      if (body.output == null) return cb(new Error(`06-no-double-billing fail: baseline invoke did not succeed: ${JSON.stringify(body)}`));
      settledBalance(before, (err, after) => {
        if (err) return cb(err);
        return cb(null, before - after);
      });
    });
  });
}

function runBillingAssertion(done) {
  measureOuterCallCost((err, outerCallCost) => {
    if (err) return done(err);
    if (outerCallCost !== 1) {
      return done(new Error(`06-no-double-billing fail: expected a plain invoke-action with zero inner hops to cost exactly 1, got ${outerCallCost}`));
    }

  settledBalance(null, (err, before) => {
    if (err) return done(err);

    invokeComposite((err, body) => {
      if (err) return done(err);
      if (body.output == null) return done(new Error(`06-no-double-billing fail: invoke did not succeed: ${JSON.stringify(body)}`));

      const bill = body.output.bill;
      if (!Array.isArray(bill) || bill.length !== 2) {
        return done(new Error(`06-no-double-billing fail: expected bill with exactly 2 entries, got ${JSON.stringify(bill)}`));
      }

      settledBalance(before, (err, after) => {
        if (err) return done(err);

        const delta   = before - after;
        const hopCost = delta - outerCallCost;
        if (hopCost !== 2) {
          return done(new Error(`06-no-double-billing fail: expected the 2 inner hops to be billed exactly once each (2 total, cost=1 per hop), got ${hopCost
                                } (total delta ${delta} minus the measured outer invoke-action charge ${outerCallCost}; before=${before}, after=${after})`));
        }
        return done();
      });
    });
  });
  });
}

describe('direct-peer-channels 06: composite-demo does not double-bill (--directPeerChannels on)', function() {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-dpc06-cwd-'); });
  this.timeout(0);

  // started on the run's own port (testPort), stopped in after() whatever
  // happens (#234: it used to listen on the default port, and to be asked
  // to stop on another, so a failing run left it running)
  let server = null;
  before(async function() {
    this.timeout(0);
    console.log('starting countinghouse with --directPeerChannels for double-billing regression test...');
    server = await startServer(testPort(9527), `--workerThread --debug --debugKey ${INTERNAL_API_KEY} --mcpToolCallCost 1 --directPeerChannels ${loadModuleArgs()}`.split(/\s+/).filter(Boolean).map(fromRoot), {cwd: serverCwd, nodeArgs: ['--expose-gc']});
  });

  after(() => {
    // asked to stop, then stopped whatever it answered, or did not (#234) // /shutdown is now admin-gated
    return shutdownThenStop(server, testPort(9527), INTERNAL_API_KEY);
  });

  it('a 2-hop composite call bills exactly 2, and bill still shows 2 independent records', (done) => {
    runBillingAssertion(done);
  });
  cwdTmp.hooks();
  rootPin.hooks();
});

describe('direct-peer-channels 06b: composite-demo does not double-bill (--no-directPeerChannels)', function() {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-dpc06-cwd-'); });
  this.timeout(0);

  // started on the run's own port (testPort), stopped in after() whatever
  // happens (#234: it used to listen on the default port, and to be asked
  // to stop on another, so a failing run left it running)
  let server = null;
  before(async function() {
    this.timeout(0);
    console.log('starting countinghouse with --no-directPeerChannels for double-billing regression test...');
    server = await startServer(testPort(9527), `--workerThread --debug --debugKey ${INTERNAL_API_KEY} --mcpToolCallCost 1 --no-directPeerChannels ${loadModuleArgs()}`.split(/\s+/).filter(Boolean).map(fromRoot), {cwd: serverCwd, nodeArgs: ['--expose-gc']});
  });

  after(() => {
    // asked to stop, then stopped whatever it answered, or did not (#234) // /shutdown is now admin-gated
    return shutdownThenStop(server, testPort(9527), INTERNAL_API_KEY);
  });

  it('a 2-hop composite call bills exactly 2, and bill still shows 2 independent records', (done) => {
    runBillingAssertion(done);
  });
  cwdTmp.hooks();
  rootPin.hooks();
});
