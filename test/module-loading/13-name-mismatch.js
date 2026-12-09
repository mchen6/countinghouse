// A load whose request name differs from the module's package.json name is
// refused in every mode, so code cannot be loaded under another module's
// name (and so get its policy entry and, from part 2, its data).
const assert = require('assert');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, post} = require('../helpers/sandbox-server');
const {toolErrorCode} = require('../helpers/tool-result');
const {testPort} = require('../helpers/test-env');
const PORT = testPort(9615);

const KEY = 'aabbcc';
const PROBE = path.join(ROOT, 'test', 'fixtures', 'sandbox-probe');   // package.json name: sandbox-probe

describe('module-loading 13: request name must match package.json', function() {
  this.timeout(90000);
  let server = null;
  afterEach(() => { stopServer(server); server = null; });

  [['worker mode, off', ['--workerThread', '--moduleSandbox', 'off']],
   ['worker mode, enforce', ['--workerThread', '--moduleSandbox', 'enforce']],
   ['single-thread mode', ['--no-workerThread']]].forEach(([label, flags]) => {
    it(`${label}: refuses a mismatched name and loads the matching one`, async () => {
      server = await startServer(PORT, flags.concat(['--debug', '--debugKey', KEY, '--authoringTools']));
      const bad = await mcpCall(PORT, KEY, 'countinghouse_load_module', {path: PROBE, name: 'weather', version: '1.0.0'});
      assert.strictEqual(toolErrorCode(bad), 'MODULE_NAME_MISMATCH', JSON.stringify(bad));
      const good = await mcpCall(PORT, KEY, 'countinghouse_load_module', {path: PROBE, name: 'sandbox-probe', version: '1.0.0'});
      assert.strictEqual(good.structuredContent.loaded, true, JSON.stringify(good));
    });
  });
});

describe('module-loading 13: /load-module without a name', function() {
  this.timeout(90000);
  let server = null;
  afterEach(() => { stopServer(server); server = null; });

  it('loads under the package.json name', async () => {
    server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY]);
    const r = await post(PORT, KEY, '/load-module', {path: PROBE, version: '1.0.0'});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.name, 'sandbox-probe', JSON.stringify(r.body));
  });
});
