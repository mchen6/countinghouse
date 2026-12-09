'use strict';
// A module whose package.json "countinghouse.calls" holds an entry that is
// not a string (a number) is refused, its entry named by its position and
// never shown.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const trees = require('../helpers/test-tmp').forFile(['ch-sb97-'], {base: os.tmpdir()});
const PORT = testPort(9908);
const KEY = `sb97-${require('crypto').randomBytes(8).toString('hex')}`;
const CALLER = 'sb97-caller';
const SERVED = 'token_callee_tokencallee_count';
// (a refusal's line carries its catalogue text)
const REFUSED = require('../../lib/error-catalogue').CODES.MODULE_COMPOSITION_INVALID.en;


describe('sandbox 97: a calls entry that is not a string', function() {
  this.timeout(120000);
  let server = null;
  let t = null;

  beforeEach(() => {
    const base = trees.mkdtemp('ch-sb97-');
    const mods = path.join(base, 'mods');
    const fixture = path.join(ROOT, 'test', 'fixtures', 'token-callee');
    fs.cpSync(fixture, path.join(mods, 'token-callee'), {recursive: true});
    const caller = path.join(mods, CALLER);
    fs.cpSync(fixture, caller, {recursive: true});
    const pkg = JSON.parse(fs.readFileSync(path.join(caller, 'package.json'), 'utf8'));
    pkg.name = CALLER;
    pkg.countinghouse = {calls: ['token-callee/tokenCallee.count', 42]};
    fs.writeFileSync(path.join(caller, 'package.json'), JSON.stringify(pkg));
    const api = JSON.parse(fs.readFileSync(path.join(caller, 'api.json'), 'utf8'));
    api.device.friendlyName = CALLER;
    fs.writeFileSync(path.join(caller, 'api.json'), JSON.stringify(api));
    t = {base, mods, caller};
  });
  afterEach(() => {
    stopServer(server);
    server = null;
  });

  for (const mode of ['enforce', 'audit']) {
    it(`${mode}: that module is refused, its entry named by its position and never shown`, async () => {
      server = await startServer(PORT, ['--moduleSandbox', mode, '--workerThread', '--debug', '--debugKey', KEY,
        '--modulePath', t.mods, '--moduleDataPath', path.join(t.base, 'data'),
        '--loadModule', path.join(t.mods, 'token-callee'), '--loadModule', t.caller], {cwd: t.base});
      const refused = server.output.split('\n').filter((l) => l.includes(REFUSED) && l.includes(CALLER));
      // (the entry itself never shown: its message, the temp path taken out, has no 42)
      const said = refused.length === 1 ? String(JSON.parse(refused[0]).e).split(t.base).join('') : '';
      assert.ok(said.includes('countinghouse.calls[1]') && /is not a string/.test(said) && !said.includes('42'),
        server.output.slice(-2000));
      const served = await mcpCall(PORT, KEY, SERVED, {});
      assert.ok(served.isError === false, JSON.stringify(served));
      const caller = await mcpCall(PORT, KEY, `${CALLER.replace(/-/g, '_')}_tokencallee_count`, {}, {allowUnknownTool: true});
      // (refused: its device dropped, its tool not listed)
      assert.ok(caller.code === -32602 && /unknown tool/.test(caller.message), JSON.stringify(caller));
    });
  }

  trees.hooks();
});
