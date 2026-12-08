const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const os = require('os');
const tmp = require('../helpers/test-tmp').forFile(['.ch-devcfg-'], {base: os.homedir()});
const {toolOutput} = require('../helpers/tool-result');

describe('device-config 02: config reaches a worker from the main thread', function() {
  this.timeout(90000);
  let server = null;
  afterEach(() => { stopServer(server); server = null; });

  ['off', 'enforce'].forEach((mode) => {
    it(`${mode}: the module sees its config without reading the file itself`, async () => {
      // Outside the install directory and outside /tmp (the module's own
      // /tmp), so a worker-side read would go to the broker and be logged.
      const base = tmp.mkdtemp('.ch-devcfg-');
      const devices = path.join(base, 'devices');
      fs.mkdirSync(devices);
      fs.writeFileSync(path.join(devices, 'fs-probe.json'), JSON.stringify({greeting: 'hi'}));
      server = await startServer(testPort(9629), ['--workerThread', '--debug', '--debugKey', 'k', '--moduleSandbox', mode,
        '--deviceConfigPath', devices, '--moduleDataPath', path.join(base, 'store'), '--loadModule', path.join(ROOT, 'test', 'fixtures', 'fs-probe')]);
      const r = await mcpCall(testPort(9629), 'k', 'fs_probe_probeservice_config', {});
      assert.deepStrictEqual(toolOutput(r), {config: {greeting: 'hi'}}, JSON.stringify(r));
      assert.ok(!server.output.includes(`file outside ${path.join(devices, 'fs-probe.json')}`), 'the worker read the config file itself');
    });
  });
  tmp.hooks();
});
