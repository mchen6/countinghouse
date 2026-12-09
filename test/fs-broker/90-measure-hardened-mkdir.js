// A throwaway measurement: under --hardened on Windows, a module's recursive
// mkdir past an operator's link in its data folder to a folder it declared,
// beside the store (data\l -> ..\..\..\decl). The answer, its code and errno included, is
// in the failure message.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

describe('fs-broker 90: a throwaway measurement', function() {
  this.timeout(180000);
  const PORT = testPort(9781);
  let server = null;
  let base = null;
  after(() => {
    stopServer(server);
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
  });

  it('measure: a recursive mkdir past an operator\'s link to a sibling folder, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    // (in the checkout, on the working folder's drive: a declared path is
    // written there without its drive, with "/" -- fs-broker 50's
    // declaredAs; and not under /tmp, which names the module's own /tmp)
    fs.mkdirSync(path.join(ROOT, 'test', '.tmp'), {recursive: true});
    base = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, 'test', '.tmp', 'ch-measure-')));
    const at = (...p) => path.join(base, ...p);
    const fixture = at('modules', 'deny-probe');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'deny-probe'), fixture, {recursive: true});
    // (the copy's mkdir is recursive, and says the code and errno it met)
    fs.writeFileSync(path.join(fixture, 'handlers', 'probeService', 'mkdir.js'), `module.exports = async (input) => {
  try {
    require('fs').mkdirSync(input.path, {recursive: true});
    return {output: {ok: true, code: null}};
  } catch (e) {
    return {output: {ok: false, code: String(e.code) + ' errno ' + String(e.errno) + ': ' + String(e.message)}};
  }
};
`);
    const root = at('store', 'deny-probe');
    const pkg = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'));
    // (the declared folder outside the store: one in the module's own root
    // is refused at load)
    pkg.countinghouse.permissions = {fs: [{path: at('decl').slice(2).split(path.sep).join('/'), access: 'rw'}]};
    fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
    fs.mkdirSync(path.join(root, 'data'), {recursive: true});
    fs.mkdirSync(at('decl'));
    // (the operator's link)
    fs.symlinkSync('..\\..\\..\\decl', path.join(root, 'data', 'l'), 'dir');
    fs.writeFileSync(at('policy.json'), JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
    server = await startServer(PORT, ['--workerThread', '--hardened', '--debug', '--debugKey', 'k', '--moduleSandbox', 'enforce',
      '--modulePath', at('modules'), '--moduleDataPath', at('store'), '--modulePolicy', at('policy.json'), '--loadModule', fixture]);
    // (a module not served: the server's own words)
    const got = toolOutput(await mcpCall(PORT, 'k', 'deny_probe_probeservice_mkdir', {path: '/data/l/x/y'})
      .catch((e) => { throw new Error(`${e.message}\n${server.output.slice(-4000)}`); }));
    const made = fs.existsSync(at('decl', 'x', 'y'));
    assert.deepStrictEqual({got, made}, {got: {ok: true, code: null}, made: true},
      `${process.version}: ${JSON.stringify(got)}; decl\\x\\y made: ${made}\n${server.output.slice(-3000)}`);
  });
});
