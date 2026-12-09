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
  afterEach(() => {
    stopServer(server);
    server = null;
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
    base = null;
  });

  // (one layout under --hardened: the module copy, decl declared rw beside
  // the store, the operator's link at data\l to link(at) where one is given;
  // then the module's recursive mkdir of where(at, declared), and whether
  // decl\x\y was made. The answer, code and errno included, is printed and
  // in the failure message)
  const layout = async(link, where) => {
    // (beside the checkout, on the working folder's drive: a declared path
    // is written there without its drive, with "/" -- fs-broker 50's
    // declaredAs; not in the checkout, countinghouse's own folder, where a
    // declaration is dropped; and not under /tmp, which names the module's
    // own /tmp)
    base = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(ROOT), '.ch-measure-')));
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
    const declared = at('decl').slice(2).split(path.sep).join('/');
    pkg.countinghouse.permissions = {fs: [{path: declared, access: 'rw'}]};
    fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
    fs.mkdirSync(path.join(root, 'data'), {recursive: true});
    fs.mkdirSync(at('decl'));
    // (the operator's link)
    if (link != null) fs.symlinkSync(link(at), path.join(root, 'data', 'l'), 'dir');
    fs.writeFileSync(at('policy.json'), JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
    server = await startServer(PORT, ['--workerThread', '--hardened', '--debug', '--debugKey', 'k', '--moduleSandbox', 'enforce',
      '--modulePath', at('modules'), '--moduleDataPath', at('store'), '--modulePolicy', at('policy.json'), '--loadModule', fixture]);
    // (a module not served: the server's own words)
    const asked = where(at, declared);
    const got = toolOutput(await mcpCall(PORT, 'k', 'deny_probe_probeservice_mkdir', {path: asked})
      .catch((e) => { throw new Error(`${e.message}\n${server.output.slice(-4000)}`); }));
    const made = fs.existsSync(at('decl', 'x', 'y'));
    console.log(`measure: ${process.version} link ${link == null ? 'none' : JSON.stringify(link(at))}; mkdir -p ${asked} answers ${JSON.stringify(got)}; decl\\x\\y made: ${made}`);
    return {got, made, said: `${process.version}: ${JSON.stringify(got)}; decl\\x\\y made: ${made}\n${server.output.slice(-3000)}`};
  };


  it('measure: a recursive mkdir past an operator\'s link to a sibling folder, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(() => '..\\..\\..\\decl', () => '/data/l/x/y');
    assert.deepStrictEqual({got, made}, {got: {ok: true, code: null}, made: true}, said);
  });

  it('measure: a recursive mkdir past an operator\'s link with a drive-letter target, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout((at) => at('decl'), () => '/data/l/x/y');
    assert.deepStrictEqual({got, made}, {got: {ok: true, code: null}, made: true}, said);
  });

  it('measure: a recursive mkdir in the declared folder by its declared path, no link, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`);
    assert.deepStrictEqual({got, made}, {got: {ok: true, code: null}, made: true}, said);
  });

  it('measure: a backslash-rooted link made by mklink: the text read back, and a recursive mkdir past it', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {spawnSync} = require('child_process');
    const {createNamespace} = require('../../lib/fs-broker/namespace');
    const {FsBroker} = require('../../lib/fs-broker/broker');
    // (on the drive of the working folder: a declared path is given without
    // its drive)
    fs.mkdirSync(path.join(ROOT, 'test', '.tmp'), {recursive: true});
    const b = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, 'test', '.tmp', 'ch-measure-mk-')));
    try {
      const dirs = {app: path.join(b, 'app'), data: path.join(b, 'data'), tmp: path.join(b, 'tmp'), decl: path.join(b, 'decl')};
      for (const d of Object.values(dirs)) fs.mkdirSync(d);
      const link = path.join(dirs.data, 'l');
      // (made by the system's own mklink, which stores the text as given)
      const made = spawnSync('cmd', ['/c', 'mklink', '/D', link, dirs.decl.slice(2)], {encoding: 'utf8'});
      if (made.status !== 0) {
        console.log(`measure: mklink refused (${made.status}): ${String(made.stdout).trim()} ${String(made.stderr).trim()}`);
        return this.skip();
      }
      const text = fs.readlinkSync(link);
      console.log(`measure: readlink gives ${JSON.stringify(text)} for ${JSON.stringify(dirs.decl.slice(2))}`);
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode: 'enforce',
        declared: [{path: dirs.decl.slice(2).split(path.sep).join('/'), access: 'rw'}], protectedPaths: []});
      await ns.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      let got = null;
      try {
        got = await broker.handle('mkdir', ['/data/l/x/y', {recursive: true}]).then(() => 'ok', (e) => `${e.code} errno ${e.errno}`);
      } finally {
        await broker.closeAll();
      }
      const there = fs.existsSync(path.join(dirs.decl, 'x', 'y'));
      console.log(`measure: mkdir -p answers ${got}; decl\\x\\y made: ${there}; reports ${JSON.stringify(reports)}`);
      assert.strictEqual(String(got).split(' ')[0], 'ENOENT',
        `${process.version}: readlink ${JSON.stringify(text)}; mkdir -p ${got}; decl\\x\\y made: ${there}; reports ${JSON.stringify(reports)}`);
    } finally {
      fs.rmSync(b, {recursive: true, force: true});
    }
  });
});
