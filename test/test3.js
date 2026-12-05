const fs = require('fs');
const {pinRootAuth} = require('./helpers/root-auth');
const cwdTmp = require('./helpers/test-tmp').forFile(['ch-test3-cwd-']);
const cp = require('child_process');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const {stopServer, track} = require('./helpers/sandbox-server');
const request = require('supertest');
const {testPort} = require('./helpers/test-env');
const PORT = testPort(9527);
const url = `http://127.0.0.1:${PORT}`;

const testFiles = fs.readdirSync(`${__dirname}/load-module`);

describe("Start load module test in single thread mode", function () {
  const rootPin = pinRootAuth();
  // (the server's working directory, a folder of this file's own: it makes
  // its demo auth.json there, never in the repository root)
  let serverCwd = null;
  before(() => { serverCwd = cwdTmp.mkdtemp('ch-test3-cwd-'); });
  this.timeout(0);
  // (the sub-tests take this at registration and read its log; the server is
  // forked in before(), once the run's private home is in place -- forked at
  // load, it ran with the real HOME -- and stopped in after() with its process
  // group, on every path)
  const child = {log: '', proc: null};
  before(() => {
    console.log('starting countinghouse...');
    child.proc = cp.fork(path.join(ROOT, 'framework.js'), [
      "--no-workerThread",
      "--bindAddr",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--debug",
      "--debugKey",
      "aabbcc",
      "--loadModule",
      path.join(ROOT, 'pre-installed-packages', 'echo-device-module'),
      "--loadModule",
      path.join(ROOT, 'pre-installed-packages', 'echo-device-client-module')
    ], {cwd: serverCwd, silent: true, detached: true, windowsHide: true});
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
    require(`./load-module/${file}`)(child, true);
  });
  cwdTmp.hooks();
  rootPin.hooks();
});

