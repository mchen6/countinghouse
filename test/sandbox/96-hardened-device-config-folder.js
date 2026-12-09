'use strict';
// --hardened and a device config folder that is not there when the server
// starts (config/devices in the working directory, or --deviceConfigPath):
// a module's device config is read as empty, as without --hardened. A
// folder made after the start, or a path that is not a folder, is refused
// with an error that names it (the reader's decision: test/device-config/04).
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

  const said = () => {
    // (the logger's JSON line: its message as written, path separators and all)
    const line = server.output.split('\n').find((l) => NOT_READ.test(l));
    return line == null ? null : JSON.parse(line).e;
  };
  // No config read and no error, under the permission model; then the folder
  // made, and a restart of the module refused with an error that names it:
  // proof the read went through the refused path, not another grant.
  const absentThenMade = async (devices) => {
    await counted();
    assert.ok(server.output.includes('module sandbox: hardened -- running under --permission'), server.output.slice(-1500));
    assert.ok(said() === null, said());
    fs.mkdirSync(devices, {recursive: true});
    fs.writeFileSync(path.join(devices, 'token-callee.json'), JSON.stringify({sb96: true}));
    const r = await post(PORT, KEY, '/restart-module', {name: 'token-callee'});
    assert.ok(r.status === 200, JSON.stringify(r.body));
    await waitFor(async () => said() !== null, 30000, 'the device config refused in the log', () => server.output.slice(-1500));
    assert.ok(said().includes(devices) && /made after the server started/.test(said()), said());
    await counted();
  };

  for (const mode of ['enforce', 'audit']) {
    it(`${mode}: no config/devices in the working directory: the module loads with no error; one made after the start is named on a restart of the module`, async () => {
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args([])), {cwd: t.cwd});
      await absentThenMade(path.join(t.cwd, 'config', 'devices'));
    });

    it(`${mode}: a --deviceConfigPath folder that is not there: the module loads with no error; one made after the start is named on a restart of the module`, async () => {
      const devices = path.join(t.base, 'none', 'devices');
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args(['--deviceConfigPath', devices])), {cwd: t.cwd});
      await absentThenMade(devices);
    });

    it(`${mode}: a --deviceConfigPath that is a file: the error says it is not a folder`, async () => {
      const devices = path.join(t.base, 'devices.json');
      fs.writeFileSync(devices, '{}');
      server = await startServer(PORT, ['--moduleSandbox', mode].concat(args(['--deviceConfigPath', devices])), {cwd: t.cwd});
      await counted();
      await waitFor(async () => said() !== null, 30000, 'the device config refused in the log', () => server.output.slice(-1500));
      assert.ok(said().includes(devices) && /is not a folder/.test(said()), said());
    });
  }

  trees.hooks();
});
