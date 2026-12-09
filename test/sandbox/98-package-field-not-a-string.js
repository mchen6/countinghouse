'use strict';
// A module whose package.json declares a setting's "format", its "version"
// or its "name" as something other than a string is refused, the field named
// and its value never shown. A name or version given to /load-module that is not a string is refused the
// same way. So is a module given there whose package.json can't be read.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall, post} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {CODES} = require('../../lib/error-catalogue');

const trees = require('../helpers/test-tmp').forFile(['ch-sb98-'], {base: os.tmpdir()});
const PORT = testPort(9909);
const KEY = `sb98-${require('crypto').randomBytes(8).toString('hex')}`;
const ODD = 'sb98-field';
const SERVED = 'token_callee_tokencallee_count';
const ODD_TOOL = `${ODD.replace(/-/g, '_')}_tokencallee_count`;

// each field: how the package.json is changed, and the refusal's line
const FIELDS = {
  format: {
    set: (pkg) => { pkg.countinghouse = {settings: {a: {type: 'string', format: ['email']}}}; },
    refused: (l) => l.includes(ODD) && l.includes('format is one of')
  },
  version: {
    set: (pkg) => { pkg.version = 42; },
    refused: (l) => l.includes(CODES.MODULE_VERSION_INFO_INVALID.en) && l.includes('"version" is not a string')
  },
  name: {
    set: (pkg) => { pkg.name = 42; },
    refused: (l) => l.includes(CODES.MODULE_PACKAGE_NAME_TYPE_ERROR.en) && l.includes('"name" is not a string')
  }
};

describe('sandbox 98: a package.json field that is not a string', function() {
  this.timeout(120000);
  let server = null;
  let t = null;

  // token-callee, and a copy of it named ODD with `set` applied to its package.json
  const modules = (set) => {
    const base = trees.mkdtemp('ch-sb98-');
    const mods = path.join(base, 'mods');
    const fixture = path.join(ROOT, 'test', 'fixtures', 'token-callee');
    fs.cpSync(fixture, path.join(mods, 'token-callee'), {recursive: true});
    const odd = path.join(mods, ODD);
    fs.cpSync(fixture, odd, {recursive: true});
    const pkg = JSON.parse(fs.readFileSync(path.join(odd, 'package.json'), 'utf8'));
    pkg.name = ODD;
    if (set != null) set(pkg);
    fs.writeFileSync(path.join(odd, 'package.json'), JSON.stringify(pkg));
    const api = JSON.parse(fs.readFileSync(path.join(odd, 'api.json'), 'utf8'));
    api.device.friendlyName = ODD;
    fs.writeFileSync(path.join(odd, 'api.json'), JSON.stringify(api));
    return {base, mods, odd};
  };
  const rest = (loads) => ['--workerThread', '--debug', '--debugKey', KEY,
    '--modulePath', t.mods, '--moduleDataPath', path.join(t.base, 'data')].concat(...loads.map((p) => ['--loadModule', p]));

  afterEach(() => {
    stopServer(server);
    server = null;
  });

  for (const mode of ['enforce', 'audit']) {
    for (const [field, row] of Object.entries(FIELDS)) {
      it(`${mode}: its ${field} not a string, that module is refused, the field named`, async () => {
        t = modules(row.set);
        server = await startServer(PORT, ['--moduleSandbox', mode, ...rest([path.join(t.mods, 'token-callee'), t.odd])], {cwd: t.base});
        // (each logged error's message, the temp path taken out)
        const said = server.output.split('\n').map((l) => { try { return String(JSON.parse(l).e).split(t.base).join(''); } catch (e) { return ''; } });
        const refused = said.filter((m) => row.refused(m));
        // (the value itself never shown: the message has no 42)
        assert.ok(refused.length >= 1 && !refused[0].includes('42'), server.output.slice(-2000));
        const served = await mcpCall(PORT, KEY, SERVED, {});
        assert.ok(served.isError === false, JSON.stringify(served));
        const odd = await mcpCall(PORT, KEY, ODD_TOOL, {}, {allowUnknownTool: true});
        // (refused: its tool not listed)
        assert.ok(odd.code === -32602 && /unknown tool/.test(odd.message), JSON.stringify(odd));
      });
    }
  }

  it('enforce: a name or version given to /load-module that is not a string is refused', async () => {
    t = modules(null);
    server = await startServer(PORT, ['--moduleSandbox', 'enforce', ...rest([path.join(t.mods, 'token-callee')])], {cwd: t.base});
    const r = await post(PORT, KEY, '/load-module', {path: t.odd, name: ODD, version: 42});
    assert.ok(r.body != null && r.body.code === 'MODULE_VERSION_INFO_INVALID' && !String(r.body.message).includes('42'),
      JSON.stringify(r.body));
    const n = await post(PORT, KEY, '/load-module', {path: t.odd, name: 42});
    assert.ok(n.body != null && n.body.code === 'MODULE_PACKAGE_NAME_TYPE_ERROR' && !String(n.body.message).includes('42'),
      JSON.stringify(n.body));
    const served = await mcpCall(PORT, KEY, SERVED, {});
    assert.ok(served.isError === false, JSON.stringify(served));
    const odd = await mcpCall(PORT, KEY, ODD_TOOL, {}, {allowUnknownTool: true});
    assert.ok(odd.code === -32602 && /unknown tool/.test(odd.message), JSON.stringify(odd));
  });

  it('enforce: a module given to /load-module whose package.json can\'t be read is refused, and is not loaded', async () => {
    t = modules(null);
    const copy = (dir, text) => {
      fs.cpSync(t.odd, dir, {recursive: true});
      fs.writeFileSync(path.join(dir, 'package.json'), text);
      return dir;
    };
    const unread = copy(path.join(t.mods, 'sb98-unread'), '{"name": "sb98-field",');
    server = await startServer(PORT, ['--moduleSandbox', 'enforce', ...rest([path.join(t.mods, 'token-callee')])], {cwd: t.base});
    const u = await post(PORT, KEY, '/load-module', {path: unread, name: ODD});
    assert.ok(u.body != null && u.body.code === 'LOAD_MODULE_FAIL' && String(u.body.message).includes('its package.json could not be read'),
      JSON.stringify(u.body));
    const served = await mcpCall(PORT, KEY, SERVED, {});
    assert.ok(served.isError === false, JSON.stringify(served));
    const odd = await mcpCall(PORT, KEY, ODD_TOOL, {}, {allowUnknownTool: true});
    assert.ok(odd.code === -32602 && /unknown tool/.test(odd.message), JSON.stringify(odd));
  });
});
