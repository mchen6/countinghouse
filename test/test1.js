const fs = require('fs');
const {pinRootAuth} = require('./helpers/root-auth');
const exec = require('child_process').exec;
const waitForReady = require('./helpers/wait-for-ready');
const request = require('supertest');
const {testPort, redisFlag} = require('./helpers/test-env');
const url = `http://127.0.0.1:${testPort(9527)}`;

const testFiles = fs.readdirSync(`${__dirname}/unit`);

describe("Test started in COUNTINGHOUSE multi-thread mode", () => {
  const rootPin = pinRootAuth();
  // (kept for after(): the private home is removed once the run ends, so the
  // server's exit is waited for, bounded, after its /shutdown)
  let server = null;
  before(function (done) {
    this.timeout(0);
    console.log('starting countinghouse...');
    server = exec(`"./bin/countinghouse" --workerThread --debug --bindAddr 127.0.0.1 --port ${testPort(9527)}${redisFlag()} --debugKey aabbcc --no-directPeerChannels --loadModule ./pre-installed-packages/echo-device-module --loadModule ./pre-installed-packages/echo-device-client-module`, (err, stdout, stderr) =>{console.log(err)});
    waitForReady(server, done);
  });

  testFiles.forEach((file) => {
    require(`./unit/${file}`);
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
  rootPin.hooks();
});

