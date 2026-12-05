const fs = require('fs');
const {pinRootAuth} = require('../helpers/root-auth');
const cwdTmp = require('../helpers/test-tmp').forFile(['ch-dpc03-cwd-']);
const {deviceIDForName} = require('../../lib/call-address');
const path = require('path');
const {ROOT, startServer, shutdownThenStop} = require('../helpers/sandbox-server');
// (a module named from the root, which is no longer the server's working directory)
const fromRoot = (a) => (a.startsWith('./') ? path.join(ROOT, a) : a);
const request = require('supertest');
const {testPort} = require('../helpers/test-env');

const url = `http://127.0.0.1:${testPort(9527)}`;

// docs/direct-peer-channels-design.md section 5, step 3's required test:
// an unauthorized module's brokering request is rejected.
//
// Unlike 01-echo-roundtrip.js/02-invalidation-on-restart.js (loaded into
// test8.js's shared server), this needs its own dedicated server: testing
// denial requires echo-device-client-module's baked-in ServiceClient
// appKey ('aabbcc', see its device.js) to be *wrong* for the running
// server, which the shared --debugKey aabbcc server test8.js starts can
// never produce (aabbcc always matches there by construction). So this
// file spawns its own server with a mismatched --debugKey, self-contained
// like test1.js/test2.js are, and is run standalone --
// `npx mocha test/direct-peer-channels/03-grant-time-auth.js`.
// test8.js explicitly excludes this filename from its directory sweep for
// exactly this reason (found the hard way: without that exclusion, this
// file's own before()/after() collided with test8.js's own server spawn on
// the same port, producing a confusing unrelated-looking failure).
describe('direct-peer-channels 03: grant-time authorization (D3)', function() {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-dpc03-cwd-'); });
  this.timeout(0);

  // started on the run's own port (testPort), stopped in after() whatever
  // happens (#234: it used to listen on the default port, and to be asked
  // to stop on another, so a failing run left it running)
  let server = null;
  before(async function() {
    this.timeout(0);
    console.log('starting countinghouse with a debugKey other than the key echo-device-client-module once hardcoded...');
    server = await startServer(testPort(9527), '--workerThread --debug --debugKey not-aabbcc --directPeerChannels --loadModule ./pre-installed-packages/echo-device-module --loadModule ./pre-installed-packages/echo-device-client-module'.split(/\s+/).filter(Boolean).map(fromRoot), {cwd: serverCwd, nodeArgs: ['--expose-gc']});
  });

  after(() => {
    // /shutdown is now admin-gated (lib/routes/admin-only.js) -- this
    // server's --debugKey is the mismatched 'not-aabbcc' (the whole point
    // of this file), not the shared 'aabbcc' other standalone tests use.
    // asked to stop, then stopped whatever it answered, or did not (#234)
    return shutdownThenStop(server, testPort(9527), 'not-aabbcc');
  });

  const ECHO_DEVICE_CLIENT_ID = deviceIDForName('echo-device-client'); // echo-device-client-module

  // R2-1 Task 5: a module names no identity, so the key it once hardcoded
  // ('aabbcc') no longer decides anything: its hops authorize as its binding
  // (here the debug key, --debug with no auth file), and brokering is not
  // refused, mismatched --debugKey or not. The denial path itself (an
  // identity without the grant) is test/sandbox/15's and test/auth/19's.
  it('brokers a module\'s hop as its binding, whatever key the module once hardcoded', (done) => {
    const t0 = Date.now();
    request(url).post(`/devices/${ECHO_DEVICE_CLIENT_ID}/invoke-action`)
    .set('X-CH-Key', 'not-aabbcc')
    .send({serviceID: 'urn:example-com:serviceID:errTestService', actionName: 'testErrorInfo', input: {foo: 'test'}})
    .end((err, res) => {
      if (err) return done(err);
      const ms = Date.now() - t0;
      const code = res.body != null ? res.body.code : null;
      if (ms > 5000) return done(new Error(`direct-peer-channels 03 fail: took ${ms}ms -- the hop hung`));
      // testErrorInfo's target action fails on purpose; what matters is that
      // it was reached, not refused at brokering
      if (code === 'SYSTEM_ERROR_UNKNOWN_USER' || code === 'PEER_CHANNEL_DENIED' || code === 'USER_HAS_NO_DEVICE') {
        return done(new Error(`direct-peer-channels 03 fail: the hop was refused at brokering: ${JSON.stringify(res.body)}`));
      }
      return done();
    });
  });
  cwdTmp.hooks();
  rootPin.hooks();
});
