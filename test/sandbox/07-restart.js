// Unexpected worker exits restart with backoff and suspend; calls meanwhile
// get MODULE_RESTARTING / MODULE_SUSPENDED; the tool stays listed; operator
// actions never count (Review Focus 4); off keeps today's behaviour.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const {ROOT, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolErrorCode} = require('../helpers/tool-result');

const KEY  = 'aabbcc';
const HOG  = path.join(ROOT, 'test', 'fixtures', 'sandbox-hog');
const tool = (action) => `sandbox_hog_hogservice_${action}`;

async function status(port) {
  const r = await post(port, KEY, '/get-module-device-list', {name: 'sandbox-hog'});
  return r.body != null ? r.body.sandbox : null;
}

async function listed(port) {
  const r = await new Promise((resolve, reject) => {
    require('supertest')(`http://127.0.0.1:${port}`).post('/mcp').set('X-CH-Key', KEY)
      .send({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}})
      .end((err, res) => (err ? reject(err) : resolve(res.body.result.tools.map((t) => t.name))));
  });
  return r.indexOf(tool('ping')) !== -1;
}

const pingOk = (port) => async () => {
  const r = await mcpCall(port, KEY, tool('ping'), {});
  return r.isError === false;
};

describe('sandbox 07: restart and suspend', function() {
  this.timeout(120000);

  describe('under audit', () => {
    let server = null;
    before(async () => {
      server = await startServer(testPort(9611), ['--debug', '--debugKey', KEY, '--workerThread', '--moduleSandbox', 'audit', '--loadModule', HOG]);
    });
    after(() => stopServer(server));

    it('restarts a module whose worker exited, and answers MODULE_RESTARTING meanwhile with the tool still listed', async () => {
      await mcpCall(testPort(9611), KEY, tool('exit'), {});
      const during = await waitFor(async () => {
        const r = await mcpCall(testPort(9611), KEY, tool('ping'), {});
        return r.isError === true && toolErrorCode(r) === 'MODULE_RESTARTING' ? r : null;
      }, 5000, 'MODULE_RESTARTING');
      assert.ok(during);
      assert.strictEqual(await listed(testPort(9611)), true);
      await waitFor(pingOk(testPort(9611)), 15000, 'ping after restart');
      const s = await status(testPort(9611));
      assert.strictEqual(s.state, 'running');
      assert.strictEqual(s.exits[0].reason, 'exit code 3');
    });

    it('suspends after the third exit in the window', async () => {
      await mcpCall(testPort(9611), KEY, tool('exit'), {});
      // the exit lands 50 ms after the reply: ping only once the worker is down
      await waitFor(async () => ((await status(testPort(9611))) || {}).state === 'restarting', 5000, 'restarting');
      await waitFor(pingOk(testPort(9611)), 15000, 'second restart');
      await mcpCall(testPort(9611), KEY, tool('exit'), {});
      const s = await waitFor(async () => {
        const st = await status(testPort(9611));
        return st != null && st.state === 'suspended' ? st : null;
      }, 10000, 'suspended');
      assert.strictEqual(s.exits.length, 3);
      const r = await mcpCall(testPort(9611), KEY, tool('ping'), {});
      assert.strictEqual(toolErrorCode(r), 'MODULE_SUSPENDED');
      assert.strictEqual(await listed(testPort(9611)), true);
      // (its stdout and the answer have no order: the log is waited for, with a bound)
      await waitFor(() => server.output.includes('module sandbox: sandbox-hog suspended'), 10000, 'the suspended line', () => server.output.slice(-2000));
    });

    it('a restart with a wrong path leaves the suspended module as it was', async () => {
      const r = await post(testPort(9611), KEY, '/restart-module', {path: path.join(ROOT, 'no-such-module'), name: 'sandbox-hog', version: '1.0.0'});
      assert.ok(JSON.stringify(r.body).includes('INVALID_MODULE_PATH'), JSON.stringify(r));
      assert.strictEqual((await status(testPort(9611))).state, 'suspended');
      assert.strictEqual(await listed(testPort(9611)), true);
    });

    // No path or version: the recorded ones are used.
    it('an operator restart clears the suspension', async () => {
      await post(testPort(9611), KEY, '/restart-module', {name: 'sandbox-hog'});
      await waitFor(pingOk(testPort(9611)), 15000, 'ping after operator restart');
      const s = await status(testPort(9611));
      assert.strictEqual(s.state, 'running');
      assert.strictEqual(s.exits.length, 0);
    });

    // Review Focus 4.
    it('operator restarts, reloads and loads never count, even mid-restart', async () => {
      await mcpCall(testPort(9611), KEY, tool('exit'), {});
      await waitFor(async () => ((await status(testPort(9611))) || {}).state === 'restarting', 5000, 'restarting');
      await post(testPort(9611), KEY, '/restart-module', {path: HOG, name: 'sandbox-hog', version: '1.0.0'});
      await waitFor(pingOk(testPort(9611)), 15000, 'ping');
      for (let i = 0; i < 3; i++) {
        await post(testPort(9611), KEY, '/reload-module', {path: HOG});
        await waitFor(pingOk(testPort(9611)), 15000, `ping after reload ${i}`);
      }
      const s = await status(testPort(9611));
      assert.strictEqual(s.state, 'running');
      assert.strictEqual(s.exits.length, 0);
    });
  });

  describe('operator unload and racing restarts', () => {
    let server = null;
    before(async () => {
      server = await startServer(testPort(9613), ['--debug', '--debugKey', KEY, '--workerThread', '--loadModule', HOG]);
    });
    after(() => stopServer(server));

    it('an unload while the worker exits is not counted, and the module is gone', async () => {
      await mcpCall(testPort(9613), KEY, tool('exit'), {});
      await post(testPort(9613), KEY, '/unload-module', {name: 'sandbox-hog'});
      await new Promise((resolve) => setTimeout(resolve, 4500));
      const r = await post(testPort(9613), KEY, '/get-module-device-list', {name: 'sandbox-hog'});
      assert.ok(r.body == null || r.body.sandbox == null, JSON.stringify(r.body));
      assert.strictEqual(await listed(testPort(9613)), false);
    });

    it('unloading a restarting module succeeds and leaves nothing behind', async () => {
      await post(testPort(9613), KEY, '/load-module', {path: HOG, name: 'sandbox-hog', version: '1.0.0'});
      await waitFor(pingOk(testPort(9613)), 15000, 'ping after load');
      await mcpCall(testPort(9613), KEY, tool('exit'), {});
      await waitFor(async () => ((await status(testPort(9613))) || {}).state === 'restarting', 5000, 'restarting');
      const u = await post(testPort(9613), KEY, '/unload-module', {name: 'sandbox-hog'});
      assert.ok(u.body != null && u.body.unloaded === true, JSON.stringify(u.body));
      await new Promise((resolve) => setTimeout(resolve, 3000));
      assert.strictEqual(await listed(testPort(9613)), false);
    });

    it('an operator restart racing the supervisor restart leaves one worker', async () => {
      await post(testPort(9613), KEY, '/load-module', {path: HOG, name: 'sandbox-hog', version: '1.0.0'});
      await waitFor(pingOk(testPort(9613)), 15000, 'ping after load');
      await mcpCall(testPort(9613), KEY, tool('exit'), {});
      await waitFor(async () => ((await status(testPort(9613))) || {}).state === 'restarting', 5000, 'restarting');
      // the 1 s restart timer fires about now
      await new Promise((resolve) => setTimeout(resolve, 900));
      await post(testPort(9613), KEY, '/restart-module', {path: HOG, name: 'sandbox-hog', version: '1.0.0'});
      await waitFor(pingOk(testPort(9613)), 15000, 'ping');
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const s = await status(testPort(9613));
      assert.strictEqual(s.state, 'running');
      assert.strictEqual(s.exits.length, 0);
      assert.ok(await pingOk(testPort(9613))());
    });
  });

  describe('a restart that fails', () => {
    let server = null;
    let copy = null;
    before(async () => {
      copy = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-hog-'));
      fs.cpSync(HOG, copy, {recursive: true});
      server = await startServer(testPort(9614), ['--debug', '--debugKey', KEY, '--workerThread', '--loadModule', copy]);
    });
    after(() => {
      stopServer(server);
      if (copy != null) fs.rmSync(copy, {recursive: true, force: true});
    });

    it('is retried with backoff and ends suspended', async () => {
      await waitFor(pingOk(testPort(9614)), 15000, 'ping');
      // break the copy so every restart fails: a handler file that throws as
      // it is required fails the load (LOAD_MODULE_FAIL). Not package.json:
      // the main thread pins it at the first spawn and a supervised restart
      // keeps the pin (lean worker step 3), so a broken one no longer fails
      // the restart.
      fs.writeFileSync(path.join(copy, 'handlers', 'hogService', 'ping.js'), 'throw new Error(\'sandbox 07: a broken copy\');\n');
      await mcpCall(testPort(9614), KEY, tool('exit'), {});
      const s = await waitFor(async () => {
        const st = await status(testPort(9614));
        return st != null && st.state === 'suspended' ? st : null;
      }, 20000, 'suspended after failed restarts',
      // still restarting (slow) or stuck (a bug): the supervisor's view, and the server's
      async () => `supervisor: ${JSON.stringify(await status(testPort(9614)))}\nserver output:\n${server.output.slice(-3000)}`);
      assert.ok(s.exits.some((e) => e.reason.indexOf('restart failed') === 0), JSON.stringify(s.exits));
    });
  });

  describe('under off', () => {
    let server = null;
    before(async () => {
      server = await startServer(testPort(9612), ['--debug', '--debugKey', KEY, '--workerThread', '--moduleSandbox', 'off', '--loadModule', HOG]);
    });
    after(() => stopServer(server));

    it('a module whose worker exited stays down, as before', async () => {
      await mcpCall(testPort(9612), KEY, tool('exit'), {});
      await new Promise((resolve) => setTimeout(resolve, 4000));
      // Unloaded, so its tools are gone: the call must find no such tool
      // (the next test calls ping through pingOk, which checks the name).
      const r = await mcpCall(testPort(9612), KEY, tool('ping'), {}, {allowUnknownTool: true});
      assert.ok(/unknown tool/.test(String(r.message)), JSON.stringify(r));
      // (its stdout and the answer have no order: the log is waited for, with a bound)
      await waitFor(() => server.output.includes('unloaded due to reason: WORKER EXIT WITH CODE: 3'), 10000, 'the unloaded line', () => server.output.slice(-2000));
    });

    it('calls in flight are not failed with MODULE_RESTARTING', async () => {
      await post(testPort(9612), KEY, '/load-module', {path: HOG, name: 'sandbox-hog', version: '1.0.0'});
      await waitFor(pingOk(testPort(9612)), 15000, 'ping after load');
      const outcomes = [];
      const track = (p) => p.then((r) => outcomes.push(r), () => {});
      // flood keeps a call in flight when the worker exits 50 ms after exit replies
      track(mcpCall(testPort(9612), KEY, tool('exit'), {}));
      track(mcpCall(testPort(9612), KEY, tool('flood'), {}));
      track(mcpCall(testPort(9612), KEY, tool('ping'), {}));
      await new Promise((resolve) => setTimeout(resolve, 3500));
      assert.ok(!outcomes.some((r) => toolErrorCode(r) === 'MODULE_RESTARTING'), JSON.stringify(outcomes));
    });
  });
});
