const fs = require('fs');
const {pinRootAuth} = require('./helpers/root-auth');
const cp = require('child_process');
const {stopServer, track} = require('./helpers/sandbox-server');
const {redisUrlFor} = require('./helpers/test-env');
const {testPort} = require('./helpers/test-env');
const PORT = testPort(9527);

const testFiles = fs.readdirSync(`${__dirname}/job-control`);

describe("Start job control tests in multi thread mode", function () {
  const rootPin = pinRootAuth();
  this.timeout(0);
  // (the sub-tests take this at registration and read its log; the server is
  // forked in before(), once the run's private home is in place -- forked at
  // load, it ran with the real HOME -- and stopped in after() with its process
  // group, on every path)
  const child = {log: '', proc: null};
  before(() => {
    console.log('starting countinghouse...');
    child.proc = cp.fork("./framework.js", [
      "--bindAddr",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--workerThread",
      "--debug",
      "--debugKey",
      "aabbcc",
      "--redisUrl",
      redisUrlFor(),
      "--loadModule",
      "./pre-installed-packages/echo-device-module",
      "--loadModule",
      "./pre-installed-packages/echo-device-client-module"
    ], {silent: true, detached: true, windowsHide: true});
    // (recorded with the helper's own servers: the exit-time stop and the root afterAll cover it too)
    track(child.proc, PORT);
    // the sub-tests wait for the server's ready line in this (see
    // test/helpers/wait-for-ready.js); captured from the moment of the fork
    child.proc.stdout.on('data', (chunk) => { child.log += chunk; });
    child.proc.stderr.on('data', (chunk) => { child.log += chunk; });
  });
  after(() => {
    const proc = child.proc;
    if (proc == null || proc.exitCode != null || proc.signalCode != null) return undefined;
    const gone = new Promise((resolve) => proc.once('exit', resolve));
    stopServer(proc);
    return Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
  });

  testFiles.forEach((file) => {
    require(`./job-control/${file}`)(child, false);
  });
  rootPin.hooks();
});

