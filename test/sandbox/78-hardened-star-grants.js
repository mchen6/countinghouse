'use strict';
// --hardened grants the server its folders by path (--allow-fs-read and
// --allow-fs-write), and Node reads everything from a * on in such a path as
// a wildcard: a grant on /srv/ch/data* reaches /srv/ch/data-other and
// /srv/ch/database too. So no granted path may hold one: the start is
// refused, naming what gave the path -- an option and the path it resolves
// to; for a dependency of the installation found by its real path, its
// package name when npm would allow it, else its kind alone; for a file of
// countinghouse itself, that -- never a path under it. A folder the start
// would make is refused before it is made when its own path holds the *.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const hardened = require('../../lib/hardened-launch');
const {testPort} = require('../helpers/test-env');
const {whenHardened} = require('../helpers/hardened-node');
const tmp = require('../helpers/test-tmp').forFile(['ch-star78-']);

const WIN = process.platform === 'win32';
const WILDCARD = 'Node\'s permission model reads a * as a wildcard';
// the refusal's subject: an option, its path in brackets; any other, between commas
const subjectOf = (what, p) => (what.startsWith('--') ? `${what} (${p})` : `${what}, ${p},`);

describe('sandbox 78: --hardened refuses a granted path that holds a *', function() {
  this.timeout(30000);
  // (COUNTINGHOUSE_API_KEY unset while these rows run, so the runner's own
  // shell can't change them; restored after)
  let envKey;
  before(() => { envKey = process.env.COUNTINGHOUSE_API_KEY; delete process.env.COUNTINGHOUSE_API_KEY; });
  after(() => { if (envKey !== undefined) process.env.COUNTINGHOUSE_API_KEY = envKey; });
  const base = {modulePath: '/m', moduleDataPath: '/d', debug: true, localModulePath: '/m/x'};
  const refusalOf = (fn) => {
    try { fn(); } catch (e) { return e.refusal; }
    return null;
  };

  it('each path an option gives is named with its option and the path', () => {
    const r = (p) => path.resolve('/', p);
    const rows = [
      [{modulePath: '/m*'}, '--modulePath', r('/m*')],
      [{moduleDataPath: '/d*ata'}, '--moduleDataPath', r('/d*ata')],
      [{store: 'local', storePath: '/st*re'}, '--storePath', r('/st*re')],
      [{debug: false, authConfigPath: '/a*/auth.json'}, 'the auth file (--authConfigPath)', r('/a*/auth.json')],
      [{deviceConfigPath: '/dev*ices'}, '--deviceConfigPath', r('/dev*ices')],
      [{modulePolicy: '/p*/policy.json'}, '--modulePolicy', r('/p*/policy.json')],
      [{moduleSettings: '/s*/settings.json'}, '--moduleSettings', r('/s*/settings.json')],
      [{remoteCredentials: '/c*/creds.json'}, '--remoteCredentials', r('/c*/creds.json')]
    ];
    for (const [given, what, p] of rows) {
      const said = refusalOf(() => hardened.permissionFlags(Object.assign({}, base, given), '/install', '/'));
      assert.ok(typeof(said) === 'string', `${what}: refused`);
      assert.strictEqual(said, `--hardened: ${subjectOf(what, p)} has a * in its path. ${WILDCARD}, so the grant would reach every path that starts with ${p.slice(0, p.indexOf('*'))}. Use a path without a *, or run without --hardened.`);
    }
    // (the default device config folder, under a working directory with a *)
    const said = refusalOf(() => hardened.permissionFlags(Object.assign({}, base, {modulePath: '/m', moduleDataPath: '/d'}), '/install', r('/w*rk')));
    assert.ok(said.startsWith(`--hardened: the device config folder (config/devices in the working folder; --deviceConfigPath moves it), ${path.join(r('/w*rk'), 'config', 'devices')}, has a * in its path.`), said);
    // (the installation's own folder, named with its path)
    const inst = refusalOf(() => hardened.permissionFlags(base, r('/inst*all'), '/'));
    assert.ok(inst.startsWith(`--hardened: the countinghouse installation, ${r('/inst*all')}, has a * in its path.`), inst);
  });

  it('none holds one: the flags, as before', () => {
    const flags = hardened.permissionFlags(base, '/install', '/');
    assert.ok(flags.includes(`--allow-fs-write=${path.resolve('/d')}`), flags.join(' '));
    assert.ok(!flags.some((f) => f.includes('*')), flags.join(' '));
  });

  // (an install whose own lib/, or one dependency, is found by its real path under a folder holding a *)
  const WILD = 'Node\'s permission model reads a * as a wildcard, so the grant would reach more than that folder.';
  const installWith = (dep, ownLib) => {
    const top = tmp.mkdtemp('ch-star78-');
    const install = path.join(top, 'install');
    fs.mkdirSync(path.join(install, 'node_modules'), {recursive: true});
    fs.writeFileSync(path.join(install, 'package.json'), JSON.stringify({name: 'countinghouse', dependencies: dep != null ? {[dep]: '1.0.0'} : {}}));
    if (dep != null) {
      const away = path.join(top, 'st*r', 'dep');
      fs.mkdirSync(away, {recursive: true});
      fs.writeFileSync(path.join(away, 'package.json'), JSON.stringify({name: dep, version: '1.0.0'}));
      // (a scoped name's @scope folder first)
      fs.mkdirSync(path.dirname(path.join(install, 'node_modules', dep)), {recursive: true});
      fs.symlinkSync(away, path.join(install, 'node_modules', dep));
    }
    if (ownLib) {
      const away = path.join(top, 'st*r', 'lib');
      fs.mkdirSync(away, {recursive: true});
      fs.symlinkSync(away, path.join(install, 'lib'));
    }
    const said = refusalOf(() => hardened.permissionFlags(Object.assign({}, base, {modulePath: path.join(top, 'm'), moduleDataPath: path.join(top, 'd')}), install, top));
    assert.ok(typeof(said) === 'string', 'refused');
    assert.ok(!said.includes('st*r') && !said.includes(top), said);
    return said;
  };

  it('a dependency found by its real path is named by its package name, never by a path under it', function() {
    if (WIN) return this.skip(); // (no Windows file name holds a *)
    // (an older package's capitals, which npm still installs, shown too)
    for (const name of ['dep', '@scope/dep-x.y_z~', 'JSONStream', '@Scope/Dep']) {
      assert.strictEqual(installWith(name, false), `--hardened: a dependency of countinghouse (${name}) is installed, by its real path, under a folder whose name holds a *. ${WILD} Move or relink that dependency, or countinghouse, so that no folder in its real path holds a *, or run without --hardened.`);
    }
  });

  it('a dependency whose name npm would not allow is named by its kind alone', function() {
    if (WIN) return this.skip(); // (no Windows file name holds a *)
    for (const name of ['De p', 'd\u001b[2Jx']) {
      const said = installWith(name, false);
      assert.strictEqual(said, `--hardened: a dependency of countinghouse, whose name can't be shown, is installed, by its real path, under a folder whose name holds a *. ${WILD} Look for a * in the real paths of the folders in countinghouse's node_modules. Move or relink that dependency, or countinghouse, so that no folder in its real path holds a *, or run without --hardened.`);
    }
  });

  it('a file of countinghouse itself found by its real path is named so', function() {
    if (WIN) return this.skip(); // (no Windows file name holds a *)
    assert.strictEqual(installWith(null, true), `--hardened: a file of countinghouse itself is installed, by its real path, under a folder whose name holds a *. ${WILD} Move or relink countinghouse so that no folder in its real path holds a *, or run without --hardened.`);
  });

  it('starRefusal: the first path holding a *; a dependency or a file of countinghouse by its kind', () => {
    assert.strictEqual(hardened.starRefusal([['--modulePath', '/m'], ['--moduleDataPath', '/d']]), null);
    const dep = hardened.starRefusal([['--modulePath', '/m'], [{dependency: 'z'}, '/x*y/node_modules/z']]);
    assert.ok(dep.startsWith('--hardened: a dependency of countinghouse (z) is installed') && !dep.includes('/x*y'), dep);
    const nameless = hardened.starRefusal([[{dependency: null}, '/x*y/node_modules/z']]);
    assert.ok(nameless.startsWith('--hardened: a dependency of countinghouse, whose name can\'t be shown,') && !nameless.includes('/x*y'), nameless);
    const own = hardened.starRefusal([[{own: true}, '/x*y/lib']]);
    assert.ok(own.startsWith('--hardened: a file of countinghouse itself is installed') && !own.includes('/x*y'), own);
    // (a path no source was recorded for: a refusal all the same, never a TypeError)
    assert.strictEqual(hardened.starRefusal([[null, '/a*b']]), '--hardened: a granted path, /a*b, holds a *. Node\'s permission model reads a * as a wildcard, so the grant would reach every path that starts with /a. Use a path without a *, or run without --hardened.');
    const first = hardened.starRefusal([['--modulePath', '/m*'], ['--moduleDataPath', '/d*']]);
    assert.strictEqual(first, '--hardened: --modulePath (/m*) has a * in its path. Node\'s permission model reads a * as a wildcard, so the grant would reach every path that starts with /m. Use a path without a *, or run without --hardened.');
  });

  // (spawned detached, its own process group, killed whole on every path: a
  // start past the check would relaunch the server as a grandchild)
  let group = null;
  afterEach(() => {
    if (group != null) { try { process.kill(-group, 'SIGKILL'); } catch (e) { /* gone */ } }
    group = null;
  });
  whenHardened(it)('end to end: the start exits 2, naming the option and the path, and makes no folder', async function() {
    if (WIN) return this.skip(); // (no Windows file name holds a *)
    const top = tmp.mkdtemp('ch-star78-');
    const data = path.join(top, 'd*ata');
    // (a module folder that can't be made: a start past the check stops at
    // it, never a server)
    fs.writeFileSync(path.join(top, 'file'), '');
    const child = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'),
      // (the refusal comes before any module: under either mode)
      '--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--debug', '--debugKey', 'k', '--port', String(testPort(9863)),
      '--modulePath', path.join(top, 'file', 'modules'), '--moduleDataPath', data], {cwd: top, detached: true, stdio: ['ignore', 'pipe', 'pipe']});
    group = child.pid;
    const r = {stdout: '', stderr: ''};
    child.stdout.on('data', (d) => { r.stdout += d; });
    child.stderr.on('data', (d) => { r.stderr += d; });
    r.status = await new Promise((resolve) => {
      const t = setTimeout(() => resolve('no exit within 20 s'), 20000);
      child.on('close', (code) => { clearTimeout(t); resolve(code); });
    });
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes(`--hardened: --moduleDataPath (${data}) has a * in its path. ${WILDCARD}, so the grant would reach every path that starts with ${path.join(top, 'd')}.`), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'no folder made');
  });
  tmp.hooks();
});
