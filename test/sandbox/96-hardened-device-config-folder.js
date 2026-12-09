'use strict';
// --hardened and a device config folder that is not there when the server
// starts (config/devices in the working directory, or --deviceConfigPath):
// a module's device config is read as empty, as without --hardened. A
// folder made after the start is refused with an error that names it
// (the reader's decision: test/device-config/04).
// Every tree is outside the installation, whose whole folder --hardened
// grants read: a tree inside it would be readable whatever the grant.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, post, waitFor} = require('../helpers/sandbox-server');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');

const trees = require('../helpers/test-tmp').forFile(['ch-sb96-'], {base: os.tmpdir()});
const PORT = testPort(9907);
const KEY = `sb96-${require('crypto').randomBytes(8).toString('hex')}`;
const NOT_READ = /Failed to get app config info|DEVICE_CONFIG_LOAD_FAIL/;
const COUNT = 'token_callee_tokencallee_count';

whenHardened(describe)('sandbox 96: --hardened and a device config folder that is not there', function() {
  this.timeout(120000);
  let server = null;
  let t = null;

  beforeEach(() => {
    const base = trees.mkdtemp('ch-sb96-');
    const mods = path.join(base, 'mods');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'token-callee'), path.join(mods, 'token-callee'), {recursive: true});
    fs.mkdirSync(path.join(base, 'cwd'));
    t = {base, mods, cwd: path.join(base, 'cwd')};
  });
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  const args = (extra) => ['--workerThread', '--debug', '--debugKey', KEY, '--hardened', '--modulePath', t.mods,
    '--moduleDataPath', path.join(t.base, 'data'), '--loadModule', path.join(t.mods, 'token-callee')].concat(extra);
  const counted = async () => {
    const r = await mcpCall(PORT, KEY, COUNT, {});
    assert.ok(r.isError === false, `${JSON.stringify(r)} ${server.output.slice(-1500)}`);
  };

  for (const mode of ['enforce', 'audit']) {
    it(`${mode}: no config/devices in the working directory: the module loads with no error`, async () => {
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args([])), {cwd: t.cwd});
      await counted();
      assert.ok(!NOT_READ.test(server.output), server.output.split('\n').filter((l) => NOT_READ.test(l)).join('\n'));
    });

    it(`${mode}: a --deviceConfigPath folder that is not there: the module loads with no error`, async () => {
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args(['--deviceConfigPath', path.join(t.base, 'none', 'devices')])), {cwd: t.cwd});
      await counted();
      assert.ok(!NOT_READ.test(server.output), server.output.split('\n').filter((l) => NOT_READ.test(l)).join('\n'));
    });

    it(`${mode}: a config/devices made after the start: a restart of the module says so, naming the folder`, async () => {
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args([])), {cwd: t.cwd});
      await counted();
      const devices = path.join(t.cwd, 'config', 'devices');
      fs.mkdirSync(devices, {recursive: true});
      fs.writeFileSync(path.join(devices, 'token-callee.json'), JSON.stringify({sb96: true}));
      const r = await post(PORT, KEY, '/restart-module', {name: 'token-callee'});
      assert.ok(r.status === 200, JSON.stringify(r.body));
      await waitFor(async () => NOT_READ.test(server.output), 30000, 'the device config refused in the log', () => server.output.slice(-1500));
      // (the logger's JSON line: its message as written, path separators and all)
      const said = JSON.parse(server.output.split('\n').find((l) => NOT_READ.test(l))).e;
      assert.ok(said.includes(devices) && /made after the server started/.test(said), said);
      await counted();
    });
  }

  trees.hooks();
});
