const fs = require('fs');
const {pinRootAuth} = require('./helpers/root-auth');
const cwdTmp = require('./helpers/test-tmp').forFile(['ch-test8-cwd-']);
const exec = require('child_process').exec;
const ROOT = require('path').join(__dirname, '..');
const waitForReady = require('./helpers/wait-for-ready');
const request = require('supertest');
const {testPort, redisFlag} = require('./helpers/test-env');
const url = `http://127.0.0.1:${testPort(9527)}`;

// docs/direct-peer-channels-design.md section 5's step-by-step acceptance
// requires the full suite green with the flag on and off -- test1.js/test2.js already cover
// the flag OFF (default) state; this file re-runs the exact same test/unit
// suite with --directPeerChannels added, so every existing assertion (not
// just the peer-channel-specific ones in test/direct-peer-channels/) is
// re-verified against the new code path. Most of test/unit/*.js never
// touches ServiceClient/isRemoteThread at all (they invoke device modules
// directly over HTTP), so this is mostly a "did turning this on break
// anything unrelated" smoke check -- the actual peer-channel mechanics are
// covered by test/direct-peer-channels/*.js below.
const testFiles = fs.readdirSync(`${__dirname}/unit`);
const peerChannelTestFiles = fs.readdirSync(`${__dirname}/direct-peer-channels`);
// The parts below run against this file's server: each skips, saying so, when
// run alone (#234: alone, it had no server and failed as refused connections)
global.COUNTINGHOUSE_TEST8_PARTS = true;

describe("Test started in COUNTINGHOUSE multi-thread mode with --directPeerChannels", () => {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-test8-cwd-'); });
  // (kept for after(): the private home is removed once the run ends, so the
  // server's exit is waited for, bounded, after its /shutdown)
  let server = null;
  before(function (done) {
    this.timeout(0);
    console.log('starting countinghouse...');
    // direct-peer-channels/02 (D4): a restart of echo-device-module keeps its
    // window open 2 s, whatever the boot time (lib/module-manager.js restartModule).
    process.env.COUNTINGHOUSE_TEST_RESTART_HOLD_MS = '2000';
    process.env.COUNTINGHOUSE_TEST_RESTART_HOLD_MODULE = 'echo-device-module';
    server = exec(`"${ROOT}/bin/countinghouse" --workerThread --debug --bindAddr 127.0.0.1 --port ${testPort(9527)}${redisFlag()} --debugKey aabbcc --directPeerChannels --loadModule "${ROOT}/pre-installed-packages/echo-device-module" --loadModule "${ROOT}/pre-installed-packages/echo-device-client-module"`, {cwd: serverCwd}, (err, stdout, stderr) =>{console.log(err)});
    waitForReady(server, done);
  });

  testFiles.forEach((file) => {
    require(`./unit/${file}`);
  });

  // Files in this list need their own server config incompatible with the
  // one this describe block's before() starts (a different --debugKey,
  // a nonzero --mcpToolCallCost, ...) and spawn their own conflicting
  // server via their own before()/after() -- if swept in here, that second
  // before() collides with this one on the same port, and assertions end
  // up running against whichever server actually ends up bound, producing
  // confusing failures that look unrelated to the real cause (found the
  // hard way, twice, once for each file below). Each stays standalone-only,
  // e.g. `npx mocha test/direct-peer-channels/03-grant-time-auth.js`.
  const STANDALONE_ONLY_PEER_CHANNEL_TESTS = {
    '03-grant-time-auth.js':     true, // needs a mismatched --debugKey
    '04-metering.js':            true, // needs a nonzero --mcpToolCallCost
    '05-backpressure.js':        true, // needs a low --directPeerChannelsMaxConcurrency
    '06-no-double-billing.js':   true  // needs its own --debugKey/--loadModule set (composite-demo) and runs both flag states itself
  };

  peerChannelTestFiles.forEach((file) => {
    if (STANDALONE_ONLY_PEER_CHANNEL_TESTS[file] === true) return;
    require(`./direct-peer-channels/${file}`);
  });

  after(function (done) {
    this.timeout(15000);
    console.log('test ended');
    const gone = (server == null || server.exitCode != null || server.signalCode != null) ? Promise.resolve()
      : new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000).unref(); });
    request(url).post('/shutdown')
    .set('X-CH-Key', 'aabbcc') // /shutdown is now admin-gated (lib/routes/admin-only.js) -- this server's --debugKey
    .end(() => {
      gone.then(() => done());
    });
  });
  cwdTmp.hooks();
  rootPin.hooks();
});
