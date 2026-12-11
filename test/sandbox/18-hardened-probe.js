// --hardened checks its grants before relaunching: Node's permission model
// refuses a sync realpath of a granted directory when another grant extends
// its name (nodejs/node#66812; synchronous calls too from Node 24.22), which
// countinghouse makes on its install and dependency directories. The probe
// runs those calls under the real flags and refuses to start with a clear
// message instead of failing later (user decision, 2026-11-04).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const hardened = require('../../lib/hardened-launch');
const {mkdtemp, forFile} = require('../helpers/test-tmp');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');
const {exitedAndDrained, stopServer, track} = require('../helpers/sandbox-server');
const {READY_LINE} = require('../helpers/wait-for-ready');
const NO_HOME = '--hardened: no home folder could be found (the account names none, and the environment names none that is there), so the settings file\'s folder can\'t be checked before it is granted write: the start is refused';

describe('sandbox 18: --hardened grant probe', function() {
  this.timeout(30000);
  // (COUNTINGHOUSE_API_KEY unset while these rows run, so the runner's own
  // shell can't change them; restored after)
  let envKey;
  before(() => { envKey = process.env.COUNTINGHOUSE_API_KEY; delete process.env.COUNTINGHOUSE_API_KEY; });
  after(() => { if (envKey !== undefined) process.env.COUNTINGHOUSE_API_KEY = envKey; });
  let base = null;
  afterEach(() => { if (base) fs.rmSync(base, {recursive: true, force: true}); base = null; });

  it('finds grants whose name another grant extends, from the flags alone', () => {
    const flags = ['--permission', '--allow-fs-read=/x/ch', '--allow-fs-read=/x/ch_data', '--allow-fs-write=/x/ch_data',
      '--allow-fs-read=/x/ch/lib', '--allow-fs-read=/x/a', '--allow-fs-read=/x/b', '--allow-fs-read=/y/redis', '--allow-fs-read=/y/redis-commands'];
    assert.deepStrictEqual(hardened.grantOverlaps(flags), [['/x/ch', '/x/ch_data'], ['/y/redis', '/y/redis-commands']]);
    // on Windows a directory inside another continues with "\\": nested, not a name extended (#197)
    if (process.platform === 'win32') {
      assert.deepStrictEqual(hardened.grantOverlaps(['--allow-fs-read=C:\\x\\ch', '--allow-fs-read=C:\\x\\ch\\node_modules\\a', '--allow-fs-read=C:\\x\\ch_data']),
        [['C:\\x\\ch', 'C:\\x\\ch_data']]);
    }
    // Windows compares without case (the back-sweep, 11-18): a case-only
    // difference is still the layout, and a directory inside is still nested
    assert.deepStrictEqual(hardened.grantOverlaps(['--allow-fs-read=C:\\X\\ch', '--allow-fs-read=c:\\x\\ch_data', '--allow-fs-read=c:\\x\\CH\\lib'], 'win32'),
      [['C:\\X\\ch', 'c:\\x\\ch_data']]);
    // elsewhere case is part of the name
    assert.deepStrictEqual(hardened.grantOverlaps(['--allow-fs-read=/X/ch', '--allow-fs-read=/x/ch_data'], 'linux'), []);
    // a root's grant names no layout: every grant is inside it
    assert.deepStrictEqual(hardened.grantOverlaps(['--allow-fs-read=C:\\', '--allow-fs-read=C:\\x\\ch'], 'win32'), []);
    assert.deepStrictEqual(hardened.grantOverlaps(['--allow-fs-read=/', '--allow-fs-read=/x/ch'], 'linux'), []);
  });

  it('allows grants with distinct names, on every Node', () => {
    base = mkdtemp('probe-');
    ['install', 'store'].forEach((d) => fs.mkdirSync(path.join(base, d)));
    const flags = ['--permission', `--allow-fs-read=${path.join(base, 'install')}`, `--allow-fs-read=${path.join(base, 'store')}`,
      `--allow-fs-write=${path.join(base, 'store')}`];
    assert.deepStrictEqual(hardened.probeGrants(flags), {ok: true, refused: []});
  });

  it('agrees with this Node about an overlapping pair', () => {
    base = mkdtemp('probe-');
    const ch = path.join(base, 'ch');
    ['ch', 'ch_data'].forEach((d) => fs.mkdirSync(path.join(base, d)));
    const flags = ['--permission', `--allow-fs-read=${ch}`, `--allow-fs-read=${ch}_data`];
    // What this Node does, asked directly; the probe must say the same.
    const direct = require('child_process').spawnSync(process.execPath, flags.concat(['-e',
      `try { require('fs').realpathSync.native(${JSON.stringify(ch)}); } catch (e) { process.exit(9); }`]), {stdio: 'ignore'});
    const probe = hardened.probeGrants(flags);
    assert.strictEqual(probe.ok, direct.status === 0, JSON.stringify(probe));
    if (!probe.ok) assert.ok(probe.refused.some((r) => r.path === ch && r.op === 'realpathSync'), JSON.stringify(probe));
  });

  it('a refusal names the issue, the Node version, each overlapping pair and what to do', () => {
    const flags = ['--permission', '--allow-fs-read=/srv/countinghouse', '--allow-fs-read=/srv/countinghouse_data'];
    const stub = () => ({status: 0, stdout: JSON.stringify({refused: [{path: '/srv/countinghouse', op: 'realpathSync', code: 'ERR_ACCESS_DENIED'}]})});
    const probe = hardened.probeGrants(flags, {spawnSync: stub, existsDir: () => true});
    assert.strictEqual(probe.ok, false);
    const text = hardened.refusalMessage(probe, hardened.grantOverlaps(flags), 'v24.22.2');
    ['nodejs/node#66812', 'v24.22.2', '/srv/countinghouse and /srv/countinghouse_data', '--moduleDataPath', 'without --hardened']
      .forEach((s) => assert.ok(text.includes(s), `${s} missing from:\n${text}`));
  });

  // H1: --modulePath X beside --moduleDataPath X_data. The parent resolves
  // X's real path for the child, but the child's first act on X is
  // mkdirSync + accessSync(W_OK) (framework.js), which Node refuses for such a
  // pair on every 24.x: the relaunched child died naming nothing.
  it('probes the module folder\'s mkdir and write access too, even when its realpath was precomputed', () => {
    base = mkdtemp('probe-');
    const x = path.join(base, 'X');
    ['X', 'X_data'].forEach((d) => fs.mkdirSync(path.join(base, d)));
    const flags = ['--permission', `--allow-fs-read=${x}`, `--allow-fs-write=${x}`, `--allow-fs-read=${x}_data`, `--allow-fs-write=${x}_data`];
    const direct = require('child_process').spawnSync(process.execPath, flags.concat(['-e',
      `try { const fs = require('fs'); fs.mkdirSync(${JSON.stringify(x)}, {recursive: true}); fs.accessSync(${JSON.stringify(x)}, fs.constants.W_OK); } catch (e) { process.exit(9); }`]),
    {stdio: 'ignore'});
    const probe = hardened.probeGrants(flags, {skip: {[x]: true}, writable: [x]});
    assert.strictEqual(probe.ok, direct.status === 0, JSON.stringify(probe));
    if (!probe.ok) assert.ok(probe.refused.some((r) => r.path === x && r.op === 'mkdir/access'), JSON.stringify(probe));
  });

  whenHardened(it)('the X / X_data layout exits 2 before relaunching, naming both paths and saying to rename one', () => {
    base = mkdtemp('probe-');
    const x = path.join(base, 'X');
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'),
      '--workerThread', '--hardened', '--debug', '--debugKey', 'k', '--port', String(testPort(9653)),
      '--modulePath', x, '--moduleDataPath', `${x}_data`], {encoding: 'utf8', timeout: 20000, cwd: base});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes(`${x} and ${x}_data`), r.stderr);
    assert.ok(r.stderr.includes('mkdir/access'), r.stderr);
    assert.ok(/names that do not extend another grant/.test(r.stderr), r.stderr);
  });

  // The same through a link: --modulePath a link to X, beside X_data. The
  // child works in X, its real path, so the start probes X too.
  it('the module folder\'s paths to probe: as given, and its real path when it differs', () => {
    // (paths as this host resolves them: on Windows, on the current drive)
    const srv = path.resolve('/srv');
    const mods = path.join(srv, 'mods');
    assert.deepStrictEqual(hardened.modulePathsWritable({modulePath: 'mods'}, srv, {[mods]: path.join(srv, 'X')}), [mods, path.join(srv, 'X')]);
    assert.deepStrictEqual(hardened.modulePathsWritable({modulePath: 'mods'}, srv, {[mods]: mods}), [mods]);
    assert.deepStrictEqual(hardened.modulePathsWritable({modulePath: 'mods'}, srv, {}), [mods]);
  });

  whenHardened(it)('--hardened: a module folder given through a link to X, beside X_data, exits 2 before relaunching', () => {
    base = mkdtemp('probe-');
    const x = path.join(base, 'X');
    fs.mkdirSync(x);
    fs.symlinkSync(x, path.join(base, 'mods'), process.platform === 'win32' ? 'junction' : 'dir');
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'),
      '--workerThread', '--hardened', '--moduleSandbox', 'enforce', '--debug', '--debugKey', 'k', '--port', String(testPort(9653)),
      '--modulePath', path.join(base, 'mods'), '--moduleDataPath', `${x}_data`], {encoding: 'utf8', timeout: 20000, cwd: base});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes(`${x} and ${x}_data`), r.stderr);
    assert.ok(r.stderr.includes(`mkdir/access ${x} `), r.stderr);
  });

  // Node 26 adds a network permission; --hardened grants it where Node has
  // the flag, so the network stays unrestricted as on Node 24. Right on both:
  // the expectation is what this Node itself says it accepts.
  it('passes --allow-net exactly when this Node has the flag', () => {
    const flags = hardened.permissionFlags({modulePath: '/m', moduleDataPath: '/d', debug: true, localModulePath: '/m/x'}, '/install', '/');
    assert.strictEqual(flags.includes('--allow-net'), process.allowedNodeEnvironmentFlags.has('--allow-net'), flags.join(' '));
    // (the tests' own receiving children take these: the reader's grants
    // pinned by value, and the relaunch gives them all)
    assert.deepStrictEqual(hardened.readerFlags(), ['--allow-worker'].concat(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []));
    for (const f of hardened.readerFlags()) assert.ok(flags.includes(f), `${f}: ${flags.join(' ')}`);
  });

  // The file the start's provider reads under --debug: read granted, never
  // inside a write grant, and none with no auth file.
  it('under --debug, grants read on the file --authConfigPath names, never write, and none with no auth file', () => {
    base = mkdtemp('probe-');
    const keys = path.join(base, 'keys', 'keys.json');
    const layout = {modulePath: path.join(base, 'm'), moduleDataPath: path.join(base, 'd'), debug: true};
    const flags = hardened.permissionFlags(Object.assign({authConfigPath: keys}, layout), '/install', base);
    const reads = flags.filter((f) => f.startsWith('--allow-fs-read=')).map((f) => f.slice('--allow-fs-read='.length));
    const writes = flags.filter((f) => f.startsWith('--allow-fs-write=')).map((f) => f.slice('--allow-fs-write='.length));
    const holds = (grant) => { const r = path.relative(grant, keys); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
    assert.ok(reads.some(holds), flags.join(' '));
    assert.ok(!writes.some(holds), flags.join(' '));
    const none = hardened.permissionFlags(layout, '/install', base);
    assert.ok(!none.some((f) => /auth\.json|keys\.json/.test(f)), none.join(' '));
  });

  it('a probe that cannot run refuses, saying so', () => {
    const stub = () => ({status: 1, stdout: '', stderr: 'boom', error: null});
    const probe = hardened.probeGrants(['--permission', '--allow-fs-read=/srv/x'], {spawnSync: stub, existsDir: () => true});
    assert.strictEqual(probe.ok, false);
    assert.ok(/boom/.test(probe.error), JSON.stringify(probe));
  });

  // The settings file's folder (the owner's ruling, 12-04): the settings tool
  // writes beside the file (a rename, its lock, its history), so --hardened
  // grants read and write on the folder, only when it is a folder of the
  // file's own; in the store it needs nothing more; anywhere else the start
  // is refused, naming why. Each side by the kernel's real path.
  describe('the settings file\'s folder', () => {
    const own = 'move the file (--settingsFile) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store, the device config or a file it is granted only to read';
    // (where moving the device config alone clears it)
    const deviceOwn = `${own}, or move the device config (--deviceConfigPath) out of the settings file's folder`;
    // base/{install, modules, data, store, conf}: a layout with a folder of
    // the settings file's own
    const layout = () => {
      base = mkdtemp('settings-folder-');
      for (const d of ['install', 'modules', 'data', 'store', 'conf']) fs.mkdirSync(path.join(base, d));
      // (the installation's shipped folders, as its package.json lists them)
      fs.writeFileSync(path.join(base, 'install', 'package.json'), JSON.stringify({name: 'countinghouse', files: ['framework.js', 'bin/', 'lib/', 'spec/schema.json']}));
      const options = {modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), store: 'local', storePath: path.join(base, 'store'),
        authConfigPath: path.join(base, 'keys', 'auth.json')};
      return {options, install: path.join(base, 'install')};
    };
    const folder = (options, install, settingsFile, home = path.join(base, 'no-home'), codeRoots = []) =>
      hardened.settingsFolder(Object.assign({}, options, {settingsFile}), install, base, fs.realpathSync.native, {homedirs: () => [home], codeRoots});
    // what a folder of its own is granted: the folder, and the file through it
    const granted = (dir, name = 's.json') => ({dir, refusal: null, file: path.join(dir, name)});
    // (a folder link: a junction on Windows, which needs no privilege)
    const dirLink = (target, p) => fs.symlinkSync(target, p, process.platform === 'win32' ? 'junction' : 'dir');
    const refusedAs = (r, said, ending = own) => {
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(typeof(r.refusal) === 'string' && r.refusal.startsWith('--hardened: the settings file\'s folder, '), JSON.stringify(r));
      assert.ok(r.refusal.includes(said) && r.refusal.endsWith(ending), JSON.stringify(r));
    };
    // (started from `cwd`, the device config where the default puts it
    // unless `options` names it)
    const folderFrom = (options, install, settingsFile, cwd) =>
      hardened.settingsFolder(Object.assign({}, options, {settingsFile}), install, cwd, fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')]});

    it('a folder of its own is granted read and write, by its real path; with no settings file nothing is', () => {
      const {options, install} = layout();
      const flags = hardened.permissionFlags(Object.assign({}, options, {settingsFile: path.join(base, 'conf', 'settings.json')}), install, base);
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      assert.ok(flags.includes(`--allow-fs-write=${conf}`) && flags.includes(`--allow-fs-read=${conf}`), flags.join(' '));
      const none = hardened.permissionFlags(options, install, base);
      assert.ok(!none.some((f) => f.endsWith(`=${conf}`)), none.join(' '));
      assert.deepStrictEqual(folder(options, install, null), {dir: null, refusal: null, file: null});
    });

    it('a settings file in the store needs nothing more: the store is granted already', () => {
      const {options, install} = layout();
      fs.mkdirSync(path.join(base, 'store', 'inner'));
      for (const f of [path.join(base, 'store', 'settings.json'), path.join(base, 'store', 'inner', 'settings.json')]) {
        assert.deepStrictEqual(folder(options, install, f), {dir: null, refusal: null, file: f}, f);
        const flags = hardened.permissionFlags(Object.assign({}, options, {settingsFile: f}), install, base);
        assert.deepStrictEqual(flags.filter((x) => x.startsWith('--allow-fs-write=')),
          hardened.permissionFlags(options, install, base).filter((x) => x.startsWith('--allow-fs-write=')), f);
      }
    });

    it('refuses a folder that is a file system root or the home folder', () => {
      const {options, install} = layout();
      refusedAs(folder(options, install, path.join(path.parse(base).root, 'settings.json')), 'is the root of a file system');
      refusedAs(folder(options, install, path.join(base, 'conf', 'settings.json'), path.join(base, 'conf')), 'is your home folder');
      // a folder that holds the home folder (/home, /Users, C:\Users): write on it covers the home's own files
      fs.mkdirSync(path.join(base, 'conf', 'me'));
      refusedAs(folder(options, install, path.join(base, 'conf', 'settings.json'), path.join(base, 'conf', 'me')),
        `holds your home folder, ${fs.realpathSync.native(path.join(base, 'conf', 'me'))}`);
      // a folder inside the home folder is the usual place, and is granted
      assert.deepStrictEqual(folder(options, install, path.join(base, 'conf', 'me', 'settings.json'), path.join(base, 'conf')),
        granted(fs.realpathSync.native(path.join(base, 'conf', 'me')), 'settings.json'));
    });

    it('refuses a folder that is, or is inside, the installation\'s code or a dependency\'s code root: write there could rewrite the runtime\'s own code', () => {
      const {options, install} = layout();
      const real = (p) => fs.realpathSync.native(p);
      for (const d of ['lib/inner', 'bin', 'node_modules/ajv', 'notes']) fs.mkdirSync(path.join(install, d), {recursive: true});
      refusedAs(folder(options, install, path.join(install, 'lib', 's.json')), 'is the countinghouse installation\'s code');
      refusedAs(folder(options, install, path.join(install, 'lib', 'inner', 's.json')), `is inside the countinghouse installation's code, ${real(path.join(install, 'lib'))}`);
      refusedAs(folder(options, install, path.join(install, 'bin', 's.json')), 'is the countinghouse installation\'s code');
      refusedAs(folder(options, install, path.join(install, 'node_modules', 'ajv', 's.json')), `is inside the countinghouse installation's code, ${real(path.join(install, 'node_modules'))}`);
      // a folder the package doesn't ship holds none of its code (a checkout's test/.tmp)
      assert.deepStrictEqual(folder(options, install, path.join(install, 'notes', 's.json')), granted(real(path.join(install, 'notes'))));
      fs.mkdirSync(path.join(base, 'dep', 'inner'), {recursive: true});
      const dep = [real(path.join(base, 'dep'))];
      refusedAs(folder(options, install, path.join(base, 'dep', 'inner', 's.json'), undefined, dep), `is inside a dependency of the countinghouse installation, ${dep[0]}`);
      refusedAs(folder(options, install, path.join(base, 'dep', 's.json'), undefined, dep), 'is a dependency of the countinghouse installation');
      fs.mkdirSync(path.join(base, 'conf', 'dep'));
      const inConf = [real(path.join(base, 'conf', 'dep'))];
      refusedAs(folder(options, install, path.join(base, 'conf', 's.json'), undefined, inConf), `holds a dependency of the countinghouse installation, ${inConf[0]}`);
      // permissionFlags passes the code roots it grants read on
      const identity = require('../../lib/fs-broker/identity');
      const saved = identity.codeRootsFor;
      identity.codeRootsFor = () => dep;
      try {
        assert.throws(() => hardened.permissionFlags(Object.assign({}, options, {settingsFile: path.join(base, 'dep', 'inner', 's.json')}), install, base),
          (e) => typeof(e.refusal) === 'string' && e.refusal.includes('is inside a dependency of the countinghouse installation'));
      } finally { identity.codeRootsFor = saved; }
      // a folder inside the module folder or the module data folder stays granted (the owner's ruling)
      fs.mkdirSync(path.join(base, 'modules', 'own'));
      assert.deepStrictEqual(folder(options, install, path.join(base, 'modules', 'own', 's.json')), granted(real(path.join(base, 'modules', 'own'))));
      // a package.json that can't be read refuses: fail closed
      fs.rmSync(path.join(install, 'package.json'));
      const r = folder(options, install, path.join(install, 'notes', 's.json'));
      assert.ok(r.dir === null && r.refusal.startsWith('--hardened: the countinghouse installation\'s package.json (') && r.refusal.includes('cannot be read (ENOENT)'), JSON.stringify(r));
    });

    it('refuses a folder that is, or holds, the installation, the key file\'s folder, the module folder, the module data folder or the store', () => {
      const {options, install} = layout();
      const real = (p) => fs.realpathSync.native(p);
      refusedAs(folder(options, install, path.join(base, 'install', 's.json')), 'is the countinghouse installation');
      refusedAs(folder(options, install, path.join(base, 'modules', 's.json')), 'is the module folder (--modulePath)');
      refusedAs(folder(options, install, path.join(base, 'data', 's.json')), 'is the module data folder (--moduleDataPath)');
      // the key file not made yet (a first start): its folder by the nearest
      // folder there, so the base holds it either way
      refusedAs(folder(options, install, path.join(base, 's.json')), `holds the countinghouse installation, ${real(install)}`);
      fs.mkdirSync(path.join(base, 'keys'));
      refusedAs(folder(options, install, path.join(base, 'keys', 's.json')), 'is the key file\'s folder');
      const outer = Object.assign({}, options, {modulePath: path.join(base, 'conf', 'm')});
      fs.mkdirSync(outer.modulePath);
      refusedAs(folder(outer, install, path.join(base, 'conf', 's.json')), `holds the module folder (--modulePath), ${real(outer.modulePath)}`);
      const data = Object.assign({}, options, {moduleDataPath: path.join(base, 'conf', 'd')});
      fs.mkdirSync(data.moduleDataPath);
      refusedAs(folder(data, install, path.join(base, 'conf', 's.json')), `holds the module data folder (--moduleDataPath), ${real(data.moduleDataPath)}`);
      fs.mkdirSync(path.join(base, 'conf', 'st'));
      const store = Object.assign({}, options, {storePath: path.join(base, 'conf', 'st')});
      refusedAs(folder(store, install, path.join(base, 'conf', 's.json')), `holds the store (--storePath), ${real(store.storePath)}`);
      // and permissionFlags throws it, for framework.js to say (exit 2)
      assert.throws(() => hardened.permissionFlags(Object.assign({}, options, {settingsFile: path.join(base, 'modules', 's.json')}), install, base),
        (e) => typeof(e.refusal) === 'string' && e.refusal.includes('is the module folder (--modulePath)'));
    });

    it('refuses a folder that holds the device config folder, named or where the default puts it, there or not: naming it, with both ways out', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      refusedAs(folderFrom(options, install, path.join(conf, 's.json'), conf), `holds the device config folder (config/devices in the working folder; --deviceConfigPath moves it), ${path.join(conf, 'config', 'devices')}`, deviceOwn);
      fs.mkdirSync(path.join(conf, 'config', 'devices'), {recursive: true});
      refusedAs(folderFrom(options, install, path.join(conf, 's.json'), conf), `holds the device config folder (config/devices in the working folder; --deviceConfigPath moves it), ${path.join(conf, 'config', 'devices')}`, deviceOwn);
      fs.mkdirSync(path.join(conf, 'devices'));
      refusedAs(folder(Object.assign({}, options, {deviceConfigPath: path.join(conf, 'devices')}), install, path.join(conf, 's.json')), `holds --deviceConfigPath, ${path.join(conf, 'devices')}`, deviceOwn);
    });

    it('refuses a folder inside the device config folder: naming it', () => {
      const {options, install} = layout();
      const devices = fs.realpathSync.native(path.join(base, 'conf'));
      fs.mkdirSync(path.join(devices, '@acme'));
      refusedAs(folder(Object.assign({}, options, {deviceConfigPath: devices}), install, path.join(devices, '@acme', 's.json')), `is inside --deviceConfigPath, ${devices}`);
    });

    for (const [option, what] of [['remoteCredentials', '--remoteCredentials'], ['moduleSettings', '--moduleSettings'], ['modulePolicy', '--modulePolicy']]) {
      it(`refuses a folder that holds ${what}, there or not, or in a folder inside it: naming it`, () => {
        const {options, install} = layout();
        const conf = fs.realpathSync.native(path.join(base, 'conf'));
        fs.mkdirSync(path.join(conf, 'sub'));
        fs.writeFileSync(path.join(conf, 'there.json'), '{}');
        for (const file of [path.join(conf, 'there.json'), path.join(conf, 'not-there.json'), path.join(conf, 'sub', 'f.json')]) {
          refusedAs(folder(Object.assign({}, options, {[option]: file}), install, path.join(conf, 's.json')), `holds ${what}, ${file}`);
        }
      });
    }

    it('started from its folder with the device config named elsewhere (--deviceConfigPath): granted', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.mkdirSync(path.join(base, 'devices'));
      assert.deepStrictEqual(folderFrom(Object.assign({}, options, {deviceConfigPath: path.join(base, 'devices')}), install, path.join(conf, 's.json'), conf), granted(conf));
    });

    // (the settings file in the store, which is granted write as it is)
    const inStoreAs = (r, store, said, ending) => {
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.strictEqual(r.refusal, `--hardened: the settings file (--settingsFile) is in the store (--storePath), ${store}, which --hardened grants write on, and the store ${said}; ${ending}`, JSON.stringify(r));
    };
    it('a settings file in the store: refuses a store that holds the device config folder or a file it is granted only to read, there or not, or is inside the device config folder: naming it', () => {
      const {options, install} = layout();
      const store = fs.realpathSync.native(options.storePath);
      const s = path.join(store, 's.json');
      for (const [option, what, file] of [['deviceConfigPath', '--deviceConfigPath', path.join(store, 'devices')], ['remoteCredentials', '--remoteCredentials', path.join(store, 'creds.json')],
        ['moduleSettings', '--moduleSettings', path.join(store, 'sub', 'ms.json')], ['modulePolicy', '--modulePolicy', path.join(store, 'policy.json')]]) {
        inStoreAs(folder(Object.assign({}, options, {[option]: file}), install, s), store, `holds ${what}, ${file}`, `move ${what} out of the store`);
      }
      inStoreAs(folderFrom(options, install, s, store), store, `holds the device config folder (config/devices in the working folder; --deviceConfigPath moves it), ${path.join(store, 'config', 'devices')}`, 'move the device config folder out of the store');
      inStoreAs(folder(Object.assign({}, options, {deviceConfigPath: store}), install, s), store, 'is --deviceConfigPath', 'use another folder for one of them');
      inStoreAs(folder(Object.assign({}, options, {deviceConfigPath: base}), install, s), store, `is inside --deviceConfigPath, ${fs.realpathSync.native(base)}`, 'move the store out of it');
      // (none of them there: the file in the store needs nothing more)
      assert.deepStrictEqual(folder(options, install, s), {dir: null, refusal: null, file: s});
    });

    it('refuses a file given through a link to nothing, on its way or at its name: it can\'t be checked', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const unreadable = (r, which) => {
        assert.strictEqual(r.dir, null, JSON.stringify(r));
        assert.strictEqual(r.refusal, `--hardened: the real path of ${which} cannot be read (ENOENT), so the settings file's folder can't be checked before it is granted write: the start is refused`, JSON.stringify(r));
      };
      fs.symlinkSync(path.join(conf, 'devices'), path.join(base, 'to-devices'));
      unreadable(folder(Object.assign({}, options, {deviceConfigPath: path.join(base, 'to-devices')}), install, path.join(conf, 's.json')), `--deviceConfigPath (${path.join(base, 'to-devices')})`);
      fs.symlinkSync(path.join(conf, 'later'), path.join(base, 'to-later'));
      const creds = path.join(base, 'to-later', 'creds.json');
      unreadable(folder(Object.assign({}, options, {remoteCredentials: creds}), install, path.join(conf, 's.json')), `--remoteCredentials (${creds})`);
    });

    it('takes a .. after a link as the kernel does for a file read as given, and the device config by name, as the server reads it', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.mkdirSync(path.join(conf, 'sub'));
      fs.symlinkSync(path.join(conf, 'sub'), path.join(base, 'to-sub'));
      const viaLink = `${base}/to-sub/../creds.json`;
      refusedAs(folder(Object.assign({}, options, {remoteCredentials: viaLink}), install, path.join(conf, 's.json')), `holds --remoteCredentials, ${path.join(conf, 'creds.json')}`);
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      refusedAs(folder(Object.assign({}, options, {modulePolicy: `${base}/to-sub/../policy.json`}), install, path.join(conf, 's.json')), `holds --modulePolicy, ${path.join(conf, 'policy.json')}`);
      // (the device config's files are read at path.join(folder, name), which takes the .. by name: base/devices)
      fs.mkdirSync(path.join(base, 'devices'));
      assert.deepStrictEqual(folder(Object.assign({}, options, {deviceConfigPath: `${base}/to-sub/../devices`}), install, path.join(conf, 's.json')), granted(conf));
    });

    it('refuses a file it holds under another path (a file bind mount): by the file\'s identity, naming it', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const creds = path.join(base, 'creds.json');
      fs.writeFileSync(creds, '{}');
      fs.writeFileSync(path.join(conf, 'mounted.json'), '{}');
      // (conf/mounted.json seen as the credentials file itself, as a bind mount of it there is)
      const asCreds = Object.assign({}, fs, {
        statSync: (p, o) => fs.statSync(path.resolve(p) === path.join(conf, 'mounted.json') ? creds : p, o),
        lstatSync: (p, o) => fs.lstatSync(path.resolve(p) === path.join(conf, 'mounted.json') ? creds : p, o)
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {remoteCredentials: creds, settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: asCreds});
      refusedAs(r, `holds --remoteCredentials, ${fs.realpathSync.native(creds)}`);
    });

    it('compares real paths: a link to the module folder is the module folder; a link to a folder of its own is granted as that folder', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      fs.symlinkSync(path.join(base, 'modules'), path.join(base, 'to-modules'));
      refusedAs(folder(options, install, path.join(base, 'to-modules', 's.json')), 'is the module folder (--modulePath)');
      fs.symlinkSync(path.join(base, 'conf'), path.join(base, 'to-conf'));
      assert.deepStrictEqual(folder(options, install, path.join(base, 'to-conf', 's.json')), granted(fs.realpathSync.native(path.join(base, 'conf'))));
    });

    it('refuses a folder that holds a link anywhere inside it, naming the link: write through it would reach wherever it leads', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      // (a folder link: conf/rt -> the installation, then conf/rt/lib/x.js)
      dirLink(install, path.join(conf, 'rt'));
      refusedAs(folder(options, install, path.join(conf, 's.json')), `holds a link, ${path.join(conf, 'rt')}`);
      fs.unlinkSync(path.join(conf, 'rt'));
      // deep inside, a link to a folder outside
      fs.mkdirSync(path.join(conf, 'a', 'b'), {recursive: true});
      dirLink(path.join(base, 'data'), path.join(conf, 'a', 'b', 'deep'));
      refusedAs(folder(options, install, path.join(conf, 's.json')), `holds a link, ${path.join(conf, 'a', 'b', 'deep')}`);
      fs.unlinkSync(path.join(conf, 'a', 'b', 'deep'));
      assert.deepStrictEqual(folder(options, install, path.join(conf, 's.json')), granted(conf));
      // a file link too (one the settings tool could write through), where this system makes one
      if (process.platform === 'win32') return;
      fs.writeFileSync(path.join(base, 'outside.txt'), '');
      fs.symlinkSync(path.join(base, 'outside.txt'), path.join(conf, 'a', 'f'));
      refusedAs(folder(options, install, path.join(conf, 's.json')), `holds a link, ${path.join(conf, 'a', 'f')}`);
    });

    it('a file the installation\'s package ships protects its folder: <install>/spec, where spec/schema.json is', () => {
      const {options, install} = layout();
      const real = (p) => fs.realpathSync.native(p);
      fs.mkdirSync(path.join(install, 'spec', 'inner'), {recursive: true});
      refusedAs(folder(options, install, path.join(install, 'spec', 's.json')), 'is the countinghouse installation\'s code');
      refusedAs(folder(options, install, path.join(install, 'spec', 'inner', 's.json')), `is inside the countinghouse installation's code, ${real(path.join(install, 'spec'))}`);
      // a file at the top (framework.js) makes no folder of the installation its code
      fs.mkdirSync(path.join(install, 'notes'));
      assert.deepStrictEqual(folder(options, install, path.join(install, 'notes', 's.json')), granted(real(path.join(install, 'notes'))));
    });

    it('the environment\'s home folder refuses by default; none found refuses', () => {
      const {options, install} = layout();
      const saved = {HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE};
      const at = (v) => { for (const k of ['HOME', 'USERPROFILE']) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
      const restore = () => { for (const k of ['HOME', 'USERPROFILE']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
      const byDefault = (file) => hardened.settingsFolder(Object.assign({}, options, {settingsFile: file}), install, base);
      try {
        // the environment's home (os.homedir), by default
        at(path.join(base, 'conf'));
        refusedAs(byDefault(path.join(base, 'conf', 's.json')), 'is your home folder');
      } finally { restore(); }
      // neither found: refused, with why
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(base, 'conf', 's.json')}), install, base, fs.realpathSync.native, {homedirs: () => []});
      assert.ok(r.dir === null && r.refusal === NO_HOME, JSON.stringify(r));
    });

    it('the account\'s home folder refuses by default, with the environment naming another, one not there', function() {
      let account;
      try { account = os.userInfo().homedir; } catch (e) { account = null; }
      if (account == null || !fs.existsSync(account)) {
        this.test.title += ` (skipped: ${account == null ? 'os.userInfo() names no home folder here' : 'the account\'s home folder is not there'})`;
        this.skip();
      }
      const {options, install} = layout();
      const saved = {HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE};
      try {
        for (const k of ['HOME', 'USERPROFILE']) process.env[k] = path.join(base, 'no-home');
        refusedAs(hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(account, 's.json')}), install, base), 'is your home folder');
      } finally {
        for (const k of ['HOME', 'USERPROFILE']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      }
    });

    it('with no account entry, an environment home that isn\'t there is no home: the start is refused, never left without the home refusal', () => {
      const {options, install} = layout();
      const noAccount = () => { throw Object.assign(new Error('no entry for the user'), {code: 'ENOENT'}); };
      const gone = path.join(base, 'no-home');
      assert.deepStrictEqual(hardened.homeFolders({homedir: () => gone, userInfo: noAccount}), []);
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(base, 'conf', 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => hardened.homeFolders({homedir: () => gone, userInfo: noAccount})});
      assert.ok(r.dir === null && r.refusal === NO_HOME, JSON.stringify(r));
      // (one that is there still counts; the account's counts whether or not
      // it is there, beside the environment's)
      const conf = path.join(base, 'conf');
      assert.deepStrictEqual(hardened.homeFolders({homedir: () => conf, userInfo: noAccount}), [conf]);
      assert.deepStrictEqual(hardened.homeFolders({homedir: () => gone, userInfo: () => ({homedir: conf})}), [gone, conf]);
      assert.deepStrictEqual(hardened.homeFolders({homedir: () => conf, userInfo: () => ({homedir: conf})}), [conf]);
    });

    it('compares folders by identity too: one folder under two paths the real paths don\'t join (a bind mount) is still that folder', () => {
      const {options, install} = layout();
      // (the folder's path taken as given, standing in for a second real path)
      const asGiven = (o, file) => hardened.settingsFolder(Object.assign({}, o, {settingsFile: file}), install, base, (p) => path.resolve(p), {homedirs: () => [path.join(base, 'no-home')]});
      dirLink(path.join(base, 'modules'), path.join(base, 'alias'));
      refusedAs(asGiven(options, path.join(base, 'alias', 's.json')), 'is the module folder (--modulePath)');
      fs.mkdirSync(path.join(base, 'conf', 'm'));
      dirLink(path.join(base, 'conf'), path.join(base, 'alias-conf'));
      refusedAs(asGiven(Object.assign({}, options, {modulePath: path.join(base, 'conf', 'm')}), path.join(base, 'alias-conf', 's.json')),
        `holds the module folder (--modulePath), ${fs.realpathSync.native(path.join(base, 'conf', 'm'))}`);
      fs.mkdirSync(path.join(install, 'lib', 'inner'), {recursive: true});
      dirLink(path.join(install, 'lib'), path.join(base, 'alias-lib'));
      refusedAs(asGiven(options, path.join(base, 'alias-lib', 'inner', 's.json')),
        `is inside the countinghouse installation's code, ${fs.realpathSync.native(path.join(install, 'lib'))}`);
    });

    it('refuses a folder whose real path holds a *: Node\'s --allow-fs-write reads it as a wildcard', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      fs.mkdirSync(path.join(base, 'a*b'));
      refusedAs(folder(options, install, path.join(base, 'a*b', 's.json')), 'holds a * in its path, which Node\'s --allow-fs-write reads as a wildcard');
    });

    it('a settings file in the store by another spelling is reached through the store\'s own, which is granted', () => {
      const {options, install} = layout();
      fs.mkdirSync(path.join(base, 'store', 'inner'));
      dirLink(path.join(base, 'store'), path.join(base, 'to-store'));
      const viaLink = Object.assign({}, options, {storePath: path.join(base, 'to-store')});
      const real = path.join(fs.realpathSync.native(path.join(base, 'store')), 'inner', 's.json');
      assert.deepStrictEqual(folder(viaLink, install, real), {dir: null, refusal: null, file: path.join(base, 'to-store', 'inner', 's.json')});
      const out = {};
      const flags = hardened.permissionFlags(Object.assign({}, viaLink, {settingsFile: real}), install, base, undefined, out);
      assert.strictEqual(out.settingsFile, path.join(base, 'to-store', 'inner', 's.json'));
      assert.ok(!flags.some((f) => f.startsWith('--allow-fs-write=') && f.includes('inner')), flags.join(' '));
    });

    it('a folder inside it that is a protected folder under another path (a bind mount) refuses, as one that holds it', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.mkdirSync(path.join(conf, 'rt'));
      // (conf/rt seen as the installation itself, as a bind mount of it there is:
      // the same folder, by identity, not by any name)
      const asInstall = Object.assign({}, fs, {
        statSync: (p, o) => fs.statSync(path.resolve(p) === path.join(conf, 'rt') ? install : p, o),
        lstatSync: (p, o) => fs.lstatSync(path.resolve(p) === path.join(conf, 'rt') ? install : p, o)
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: asInstall});
      refusedAs(r, `holds the countinghouse installation, ${fs.realpathSync.native(install)}`);
    });

    it('refuses a hard link to a file outside it; links whose names are all inside it are its own', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.mkdirSync(path.join(install, 'lib'));
      fs.writeFileSync(path.join(install, 'lib', 'x.js'), '');
      fs.linkSync(path.join(install, 'lib', 'x.js'), path.join(conf, 'x.js'));
      refusedAs(folder(options, install, path.join(conf, 's.json')), `holds a hard link to a file outside it, ${path.join(conf, 'x.js')}`);
      fs.unlinkSync(path.join(conf, 'x.js'));
      // (the settings tool's lock: a temporary file linked to settings.lock, both inside)
      fs.writeFileSync(path.join(conf, 'tmp-lock'), '');
      fs.linkSync(path.join(conf, 'tmp-lock'), path.join(conf, 'settings.lock'));
      assert.deepStrictEqual(folder(options, install, path.join(conf, 's.json')), granted(conf));
    });

    it('a files entry that names a folder without a slash protects it; a walk past its cap refuses', () => {
      const {options, install} = layout();
      fs.writeFileSync(path.join(install, 'package.json'), JSON.stringify({name: 'countinghouse', files: ['framework.js', 'lib', 'bin/']}));
      fs.mkdirSync(path.join(install, 'lib', 'conf'), {recursive: true});
      refusedAs(folder(options, install, path.join(install, 'lib', 'conf', 's.json')),
        `is inside the countinghouse installation's code, ${fs.realpathSync.native(path.join(install, 'lib'))}`);
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      for (const f of ['a', 'b', 'c', 'd']) fs.writeFileSync(path.join(conf, f), '');
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], maxEntries: 3});
      refusedAs(r, 'holds more than 3 entries, too many to search for links');
    });

    it('a file with more than one name, on a file system that gives no inode, refuses: where its other names are can\'t be told', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.writeFileSync(path.join(conf, 'tmp-lock'), '');
      fs.linkSync(path.join(conf, 'tmp-lock'), path.join(conf, 'settings.lock'));
      const noInode = Object.assign({}, fs, {
        statSync: (p, o) => Object.assign(Object.create(fs.Stats.prototype), fs.statSync(p, o), {dev: 0n, ino: 0n}),
        lstatSync: (p, o) => { const st = fs.lstatSync(p, o); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {dev: 0n, ino: 0n}); }
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: noInode});
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(String(r.refusal).startsWith(`--hardened: the settings file's folder, ${conf}, holds a file with more than one name whose identity can't be read, ${conf}${path.sep}`), r.refusal);
    });

    // (two files in the folder, each with a name outside it, both giving
    // the file id 0, or all ones, as a bigint stat reads an id of -1: where
    // their other names are can't be told)
    it('the settings folder\'s files, where the file ids are all ones: the start is refused, as where they are 0', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      for (const f of ['a', 'b']) {
        fs.writeFileSync(path.join(base, `out-${f}`), '');
        fs.linkSync(path.join(base, `out-${f}`), path.join(conf, f));
      }
      const inConf = (p) => path.dirname(path.resolve(p)) === conf;
      for (const ino of [0n, -1n]) {
        const ids = Object.assign({}, fs, {
          lstatSync: (p, o) => { const st = fs.lstatSync(p, o); return inConf(p) && st.isFile() ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, {ino}) : st; }
        });
        const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
          {homedirs: () => [path.join(base, 'no-home')], fsOps: ids});
        assert.strictEqual(r.dir, null, JSON.stringify(r));
        assert.ok(String(r.refusal).startsWith(`--hardened: the settings file's folder, ${conf}, holds a file with more than one name whose identity can't be read, ${conf}${path.sep}`), `ids ${ino}: ${r.refusal}`);
      }
    });

    // (what the start's walk for links leans on afterwards: Node's permission
    // model, under the relaunch's flags, refuses the server a symbolic link
    // to a target outside its grant and a hard link to a file it may only
    // read. What it lets through is in lib/hardened-launch.js's comment)
    it('under the relaunch\'s flags, Node refuses a symbolic link out of the grant, by any spelling, and a hard link to a read-only file', function() {
      this.timeout(60000);
      const {install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const ro = path.join(base, 'ro');
      fs.mkdirSync(ro);
      fs.writeFileSync(path.join(ro, 'f'), 'ro');
      fs.mkdirSync(path.join(install, 'lib'), {recursive: true});
      fs.writeFileSync(path.join(install, 'lib', 'x.js'), 'x');
      const flags = ['--permission', `--allow-fs-read=${install}`, `--allow-fs-read=${ro}`, `--allow-fs-read=${conf}`, `--allow-fs-write=${conf}`, '--allow-worker'];
      const tries = {
        'a symbolic link, absolute, to the installation': `fs.symlinkSync(${JSON.stringify(path.join(install, 'lib', 'x.js'))}, ${JSON.stringify(path.join(conf, 's1'))})`,
        'a symbolic link, relative': `fs.symlinkSync('t', ${JSON.stringify(path.join(conf, 's2'))})`,
        'a hard link to a file read-only to it': `fs.linkSync(${JSON.stringify(path.join(ro, 'f'))}, ${JSON.stringify(path.join(conf, 'h'))})`
      };
      for (const [what, op] of Object.entries(tries)) {
        const code = `const fs = require('fs'); try { ${op}; process.stdout.write('made'); } catch (e) { process.stdout.write(String(e.code)); }`;
        const r = require('child_process').spawnSync(process.execPath, flags.concat(['-e', code]), {encoding: 'utf8', timeout: 20000});
        assert.strictEqual(r.stdout, 'ERR_ACCESS_DENIED', `${what}: ${r.stdout} ${String(r.stderr).slice(0, 500)}`);
      }
      assert.deepStrictEqual(fs.readdirSync(conf).filter((n) => ['s1', 's2', 'h'].includes(n)), []);
    });

    it('a file system that gives no inode compares by name alone: a folder outside the store is not taken for it', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const store = path.join(base, 'store');
      fs.mkdirSync(store, {recursive: true});
      const noInode = Object.assign({}, fs, {
        statSync: (p, o) => Object.assign(Object.create(fs.Stats.prototype), fs.statSync(p, o), {dev: 0n, ino: 0n}),
        lstatSync: (p, o) => { const st = fs.lstatSync(p, o); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {dev: 0n, ino: 0n}); }
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {store: 'local', storePath: store, settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: noInode});
      assert.deepStrictEqual(r, granted(conf));
    });

    // (an id of all ones, -1n as a bigint stat reads -1, is a key like any
    // other: every folder giving it compares alike, and equal keys refuse)
    it('a file system whose every folder gives the file id all ones takes the settings folder for the installation: the start is refused', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const store = path.join(base, 'store');
      fs.mkdirSync(store, {recursive: true});
      const allOnes = Object.assign({}, fs, {
        statSync: (p, o) => Object.assign(Object.create(fs.Stats.prototype), fs.statSync(p, o), {dev: 7n, ino: -1n}),
        lstatSync: (p, o) => { const st = fs.lstatSync(p, o); return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {dev: 7n, ino: -1n}); }
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {store: 'local', storePath: store, settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: allOnes});
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(String(r.refusal).startsWith(`--hardened: the settings file's folder, ${conf}, is the countinghouse installation;`), r.refusal);
    });

    it('a folder above it that can\'t be examined refuses the start, naming that folder', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const denied = Object.assign({}, fs, {
        statSync: (p, o) => {
          if (path.resolve(p) === conf) throw Object.assign(new Error('denied'), {code: 'EACCES'});
          return fs.statSync(p, o);
        }
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base, fs.realpathSync.native,
        {homedirs: () => [path.join(base, 'no-home')], fsOps: denied});
      assert.strictEqual(r.dir, null);
      assert.ok(String(r.refusal).startsWith(`--hardened: ${conf} cannot be examined (EACCES)`), r.refusal);
    });

    it('a key file\'s folder not made yet, past a name that can\'t be examined, refuses the start, naming that name', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const gone = path.join(base, 'keys-gone');
      const denied = Object.assign({}, fs, {
        lstatSync: (p, o) => {
          if (path.resolve(p) === gone) throw Object.assign(new Error('denied'), {code: 'EACCES'});
          return fs.lstatSync(p, o);
        }
      });
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json'), authConfigPath: path.join(gone, 'keys', 'auth.json')}), install, base,
        fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')], fsOps: denied});
      assert.strictEqual(r.dir, null);
      assert.ok(String(r.refusal).startsWith(`--hardened: ${gone} cannot be examined (EACCES)`), r.refusal);
    });

    it('a real path that can\'t be read refuses the start, naming which', () => {
      const {options, install} = layout();
      const unreadable = (r, which, code) => {
        assert.strictEqual(r.dir, null, JSON.stringify(r));
        assert.ok(r.refusal.startsWith(`--hardened: the real path of ${which}`) && r.refusal.includes(`cannot be read (${code})`) &&
          r.refusal.endsWith('so the settings file\'s folder can\'t be checked before it is granted write: the start is refused'), JSON.stringify(r));
      };
      unreadable(folder(options, install, path.join(base, 'missing', 's.json')), 'the settings file\'s folder', 'ENOENT');
      unreadable(folder(Object.assign({}, options, {modulePath: path.join(base, 'gone')}), install, path.join(base, 'conf', 's.json')), 'the module folder (--modulePath)', 'ENOENT');
      if (process.platform === 'win32' || process.getuid() === 0) return;
      fs.mkdirSync(path.join(base, 'locked', 'm'), {recursive: true});
      fs.chmodSync(path.join(base, 'locked'), 0o000);
      try {
        unreadable(folder(Object.assign({}, options, {modulePath: path.join(base, 'locked', 'm')}), install, path.join(base, 'conf', 's.json')), 'the module folder (--modulePath)', 'EACCES');
      } finally { fs.chmodSync(path.join(base, 'locked'), 0o700); }
    });
  });

  // A file the runtime only reads may not be inside a folder modules write
  // in (each by the kernel's real path, there or not)
  describe('read-only grants against write grants', () => {
    const words = forFile(['ch-s18-words-'], {base: os.tmpdir()});
    const layout = () => {
      base = mkdtemp('ro-under-rw-');
      for (const d of ['install', 'modules', 'data', 'store', 'conf']) fs.mkdirSync(path.join(base, d));
      fs.writeFileSync(path.join(base, 'install', 'package.json'), JSON.stringify({name: 'countinghouse', files: ['framework.js', 'bin/', 'lib/', 'spec/schema.json']}));
      base = fs.realpathSync.native(base);
      const options = {modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), store: 'local', storePath: path.join(base, 'store'),
        authConfigPath: path.join(base, 'keys', 'auth.json'), deviceConfigPath: path.join(base, 'devices')};
      fs.mkdirSync(options.deviceConfigPath);
      return {options, install: path.join(base, 'install')};
    };
    const refusal = (fn) => {
      try { fn(); } catch (e) { if (typeof(e.refusal) === 'string') return e.refusal; throw e; }
      return null;
    };
    const RO = [['deviceConfigPath', '--deviceConfigPath', 'devices', true], ['remoteCredentials', '--remoteCredentials', 'creds.json'],
      ['moduleSettings', '--moduleSettings', 'ms.json'], ['modulePolicy', '--modulePolicy', 'policy.json'], ['authConfigPath', 'the auth file (--authConfigPath)', 'auth.json'],
      ['localesPath', '--localesPath', 'locales', true]];
    const WRITE = [['modulePath', '--modulePath', 'modules'], ['moduleDataPath', '--moduleDataPath', 'data'], ['storePath', '--storePath', 'store']];
    for (const [, rwWhat, dir] of WRITE) {
      it(`refuses a read-only config inside ${rwWhat}, there or not: naming it`, () => {
        const {options, install} = layout();
        for (const [ro, roWhat, name, folder] of RO) {
          for (const there of [true, false]) {
            const p = path.join(base, dir, there ? name : `missing-${name}`);
            if (there) { if (folder) fs.mkdirSync(p); else fs.writeFileSync(p, '{}'); }
            const said = refusal(() => hardened.permissionFlags(Object.assign({}, options, {[ro]: p}), install, base));
            assert.ok(said != null && said.includes(roWhat) && said.includes(p), `${roWhat} at ${p} (${there ? 'there' : 'not there'}) in ${rwWhat}: ${said}`);
          }
        }
      });
    }

    it('--localesPath: granted to read, each language\'s file there at the start, never the folder; a folder modules write in may not be inside it', () => {
      const {options, install} = layout();
      const locales = path.join(base, 'conf', 'locales');
      fs.mkdirSync(locales);
      const reads = () => hardened.permissionFlags(Object.assign({}, options, {localesPath: locales}), install, base)
        .filter((f) => f.startsWith('--allow-fs-read=')).map((f) => f.slice('--allow-fs-read='.length));
      const words = path.join(locales, 'zh-CN.json');
      assert.ok(!reads().some((r) => r === locales || r.startsWith(`${locales}${path.sep}`)), reads().join(' '));
      fs.writeFileSync(words, '{}');
      assert.deepStrictEqual(reads().filter((r) => r === locales || r.startsWith(`${locales}${path.sep}`)), [words]);
      // (a link out of the folder: read as none, so not granted, nor where it leads)
      if (process.platform !== 'win32') {
        const elsewhere = path.join(base, 'conf', 'elsewhere.json');
        fs.writeFileSync(elsewhere, '{}');
        fs.rmSync(words);
        fs.symlinkSync(elsewhere, words);
        assert.ok(!reads().some((r) => r === elsewhere || r === words), reads().join(' '));
        fs.rmSync(words);
        fs.writeFileSync(words, '{}');
      }
      const flags = hardened.permissionFlags(Object.assign({}, options, {localesPath: locales}), install, base);
      const writes = flags.filter((f) => f.startsWith('--allow-fs-write=')).map((f) => f.slice('--allow-fs-write='.length));
      assert.ok(!writes.some((w) => locales === w || locales.startsWith(`${w}${path.sep}`)), writes.join(' '));
      for (const [key, rwWhat] of [['moduleDataPath', '--moduleDataPath'], ['modulePath', '--modulePath'], ['storePath', '--storePath']]) {
        const inner = path.join(locales, `in-${key}`);
        fs.mkdirSync(inner);
        const said = refusal(() => hardened.permissionFlags(Object.assign({}, options, {localesPath: locales, [key]: inner}), install, base));
        assert.ok(said != null && said.includes(rwWhat) && said.includes(`is inside --localesPath, ${locales}`), `${rwWhat} in it: ${said}`);
      }
    });

    it('--localesPath, under the flags --hardened sets: the words of the user\'s language are read, the folder given or through a link; without the grant, English', () => {
      const {options, install} = layout();
      const conf = path.join(base, 'conf');
      // (outside the checkout, whose read the child is granted below)
      const locales = words.mkdtemp('ch-s18-words-');
      const settingsFile = path.join(conf, 'settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({version: 1, values: {language: 'zh-CN'}}));
      const locale = require('../../lib/locale');
      const approve = require('../../lib/messages/forms')['runtime.form.approve'];
      fs.writeFileSync(path.join(locales, 'zh-CN.json'), JSON.stringify({'runtime.form.approve': {en: locale.englishHash(approve), text: '\u4e2d'}}));
      const root = fs.realpathSync.native(path.join(__dirname, '..', '..'));
      const realpaths = require('../../lib/hardened-realpaths');
      // (the real paths the flags were made by handed over on fd 3, as the relaunch hands them: lib/hardened-realpaths.js)
      const shown = (o, from = locales, afterStart = () => {}) => {
        const rec = realpaths.recorder(fs.realpathSync.native);
        const flags = hardened.permissionFlags(Object.assign({}, options, o), install, base, rec.realpath).concat([`--allow-fs-read=${root}`]);
        afterStart();
        const handOver = path.join(base, 'hand-over.json');
        fs.writeFileSync(handOver, realpaths.handOverText(rec.known(), {}));
        const fd = fs.openSync(handOver, 'r');
        let r;
        try {
          r = require('child_process').spawnSync(process.execPath, flags.concat(['-e',
            `require(${JSON.stringify(path.join(root, 'lib', 'hardened-realpaths.js'))}).receive(); ` +
            `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(root, 'lib', 'locale.js'))}).formLines([[['runtime.form.approve']]], {settingsFile: ${JSON.stringify(settingsFile)}, localesPath: ${JSON.stringify(from)}})))`]),
          {encoding: 'utf8', timeout: 20000, env: Object.assign({}, process.env, realpaths.childEnv()), stdio: ['ignore', 'pipe', 'pipe', fd]});
        } finally {
          fs.closeSync(fd);
        }
        assert.strictEqual(r.status, 0, r.stderr);
        return JSON.parse(r.stdout);
      };
      assert.deepStrictEqual(shown({settingsFile, localesPath: locales}), ['\u4e2d']);
      assert.deepStrictEqual(shown({settingsFile}), [approve]);
      // (a language's file not there at the start: not granted, English)
      const zh = path.join(locales, 'zh-CN.json');
      const text = fs.readFileSync(zh);
      fs.rmSync(zh);
      assert.deepStrictEqual(shown({settingsFile, localesPath: locales}, locales, () => fs.writeFileSync(zh, text)), [approve]);
      // (given through a link: read all the same, by the real path it leads to)
      if (process.platform !== 'win32') {
        const link = path.join(base, 'words-link');
        fs.symlinkSync(locales, link);
        assert.deepStrictEqual(shown({settingsFile, localesPath: link}, link), ['\u4e2d']);
        // (and its file a link to another file in the folder)
        fs.renameSync(zh, path.join(locales, 'zh.json'));
        fs.symlinkSync('zh.json', zh);
        assert.deepStrictEqual(shown({settingsFile, localesPath: link}, link), ['\u4e2d']);
      }
    });

    // every mode but off, --hardened or not: what framework.js asks
    for (const [, rwWhat, dir] of WRITE) {
      it(`without --hardened too: refuses a read-only config or the operator's ceiling inside ${rwWhat}, there or not: naming it`, () => {
        const {options} = layout();
        for (const [ro, roWhat, name, folder] of RO) {
          for (const there of [true, false]) {
            const p = path.join(base, dir, there ? name : `missing-${name}`);
            if (there) { if (folder) fs.mkdirSync(p); else fs.writeFileSync(p, '{}'); }
            const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {[ro]: p}), base, {ceiling: null});
            assert.ok(said != null && !said.startsWith('--hardened') && said.includes(roWhat) && said.includes(p), `${roWhat} at ${p} (${there ? 'there' : 'not there'}) in ${rwWhat}: ${said}`);
          }
        }
        for (const there of [true, false]) {
          const ceiling = path.join(base, dir, there ? 'ceiling.json' : 'missing-ceiling.json');
          if (there) fs.writeFileSync(ceiling, '{}');
          for (const h of [false, true]) {
            const said = hardened.readOnlyInWriteFolders(options, base, {hardened: h, ceiling});
            assert.ok(said != null && said.includes(`holds the operator's ceiling, ${ceiling};`), `${ceiling} in ${rwWhat}, hardened ${h}: ${said}`);
          }
        }
        // (given through a link, its real path elsewhere: both named)
        if (process.platform !== 'win32') {
          fs.symlinkSync(path.join(base, dir), path.join(base, 'via-link'));
          const ceiling = path.join(base, 'via-link', 'ceiling.json');
          const said = hardened.readOnlyInWriteFolders(options, base, {ceiling});
          assert.ok(said != null && said.includes(`holds the operator's ceiling (${ceiling}), ${path.join(base, dir, 'ceiling.json')};`), said);
        }
      });
    }

    it('a start without --hardened, enforce and audit, exits 2 naming the file, before it serves', async () => {
      const {options} = layout();
      const policy = path.join(options.modulePath, 'policy.json');
      for (const mode of ['enforce', 'audit']) {
        // (detached, its group killed on every path: a start that got past
        // the refusal would serve)
        const child = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'),
          '--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', 'k', '--port', String(testPort(9653)), '--store', 'local',
          '--storePath', options.storePath, '--modulePath', options.modulePath, '--moduleDataPath', options.moduleDataPath, '--modulePolicy', policy],
        {cwd: base, detached: true, stdio: ['ignore', 'pipe', 'pipe']});
        track(child, testPort(9653));
        let stderr = '';
        child.stdout.resume();
        child.stderr.on('data', (d) => { stderr += d; });
        let timer = null;
        try {
          const status = await new Promise((resolve) => {
            timer = setTimeout(() => resolve('still running after 20 s'), 20000);
            exitedAndDrained(child, resolve, () => clearTimeout(timer));
          });
          assert.strictEqual(status, 2, `${mode}: ${stderr}`);
          assert.ok(stderr.includes(`holds --modulePolicy, ${policy}`), `${mode}: ${stderr}`);
        } finally {
          clearTimeout(timer);
          stopServer(child);
        }
      }
    });

    it('refuses a folder modules write in that is a read-only config, or is inside the device config folder: naming both', () => {
      const {options} = layout();
      const is = hardened.readOnlyInWriteFolders(Object.assign({}, options, {deviceConfigPath: options.moduleDataPath}), base, {ceiling: null});
      assert.ok(is != null && is.includes('is the module data folder (--moduleDataPath)') && is.includes(options.moduleDataPath), is);
      const devices = path.join(base, 'devices');
      const inside = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePath: path.join(devices, 'modules')}), base, {ceiling: null});
      assert.ok(inside != null && inside.includes(`is inside --deviceConfigPath, ${devices}`), inside);
      assert.ok(inside.endsWith('; move the module folder out of it'), inside);
      // (an "is" names the read-only file in full: only the folder's path is printed)
      const data = fs.realpathSync.native(options.moduleDataPath);
      assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling: data}),
        `the operator's ceiling (${data}) is the module data folder (--moduleDataPath), ${data}; use another folder for one of them`);
    });

    it('compares by real path: a read-only config given through a link into a folder modules write in is refused', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      fs.symlinkSync(path.join(base, 'store'), path.join(base, 'via'));
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(base, 'via', 'policy.json')}), base, {ceiling: null});
      assert.ok(said != null && said.includes('the store (--storePath)') && said.includes(path.join(base, 'store', 'policy.json')), said);
    });

    // a default counts where it is in use, named as the default: the auth
    // file while the file provider reads it (not under --debug), the device
    // config always (each module load reads it)
    it('a default in use counts, named as the default: auth.json and config/devices in the working folder', () => {
      const {options} = layout();
      const data = options.moduleDataPath;
      const elsewhere = path.join(base, 'devices');
      const from = (o) => hardened.readOnlyInWriteFolders(Object.assign({}, options, {authConfigPath: undefined}, o), data, {ceiling: null});
      const auth = from({deviceConfigPath: elsewhere});
      assert.strictEqual(auth, `the module data folder (--moduleDataPath), ${data}, holds the auth file (auth.json in the working folder; --authConfigPath moves it), ${path.join(data, 'auth.json')}; move the auth file out of the module data folder`);
      const devices = from({debug: true, deviceConfigPath: undefined});
      assert.strictEqual(devices, `the module data folder (--moduleDataPath), ${data}, holds the device config folder (config/devices in the working folder; --deviceConfigPath moves it), ${path.join(data, 'config', 'devices')}; move the device config folder out of the module data folder`);
      // (no auth file under --debug or in the single-identity profile)
      assert.strictEqual(from({debug: true, deviceConfigPath: elsewhere}), null);
      assert.strictEqual(from({singleIdentity: true, deviceConfigPath: elsewhere}), null);
    });

    describe('before ProgramData was asked', () => {
      // (settings-ceiling keeps ProgramData once a test in this process asked
      // for it: not asked yet here, and put back after)
      const ceilingModule = require('../../lib/settings-ceiling');
      let known = null;
      before(() => {
        known = ceilingModule.knownCeilingFile;
        ceilingModule.knownCeilingFile = (platform = process.platform) => (platform === 'win32' ? null : known(platform));
      });
      after(() => { ceilingModule.knownCeilingFile = known; });
      it('the operator\'s ceiling on Windows before ProgramData was asked: by the environment\'s ProgramData, none when unset', () => {
        assert.strictEqual(hardened.ceilingToCompare({ProgramData: 'C:\\PD'}, 'win32'), 'C:\\PD\\countinghouse\\ceiling.json');
        assert.strictEqual(hardened.ceilingToCompare({}, 'win32'), null);
        assert.strictEqual(hardened.ceilingToCompare({ProgramData: '/x'}, 'linux'), '/etc/countinghouse/ceiling.json');
      });
    });

    it('an operator\'s ceiling in a folder that can\'t be read compares by name, never refusing the start for it', function() {
      if (process.platform === 'win32' || process.getuid() === 0) this.skip();
      const {options} = layout();
      const locked = path.join(base, 'conf', 'locked');
      fs.mkdirSync(path.join(locked, 'inner'), {recursive: true});
      const ceiling = path.join(locked, 'inner', 'ceiling.json');
      fs.chmodSync(locked, 0o000);
      try {
        // elsewhere: not refused, though its real path can't be read
        assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling}), null);
        for (const h of [false, true]) {
          // a folder modules write in that holds it, by name: refused
          const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePath: path.join(base, 'conf')}), base, {hardened: h, ceiling});
          assert.ok(said != null && said.includes(`holds the operator's ceiling, ${ceiling};`), said);
          assert.ok(said.endsWith('; move the module folder elsewhere'), said);
        }
      } finally { fs.chmodSync(locked, 0o700); }
    });

    it('without --hardened the Redis socket is not compared: only --hardened grants it', () => {
      const {options} = layout();
      const sock = path.join(base, 'data', 'redis.sock');
      assert.strictEqual(hardened.readOnlyInWriteFolders(Object.assign({}, options, {redisUrl: sock}), base, {ceiling: null}), null);
    });

    // ch-local's home, as its start lays it out (store, module_data, modules,
    // run/<id>/config, run/<id>/remote-credentials.json, settings.json and
    // auth.json beside them), started from the home: not refused
    it('ch-local\'s home layout is not refused, --hardened or not', () => {
      base = fs.realpathSync.native(mkdtemp('ch-home-'));
      const at = (...p) => path.join(base, ...p);
      for (const d of ['store', 'module_data', 'modules', 'module-store', 'own', path.join('run', 'r1', 'config')]) fs.mkdirSync(at(d), {recursive: true});
      fs.writeFileSync(at('run', 'r1', 'remote-credentials.json'), '{}');
      fs.writeFileSync(at('settings.json'), '{}');
      fs.writeFileSync(at('auth.json'), '{}');
      const options = {store: 'local', storePath: at('store'), modulePath: at('modules'), moduleDataPath: at('module_data'),
        remoteCredentials: at('run', 'r1', 'remote-credentials.json'), deviceConfigPath: at('run', 'r1', 'config'), settingsFile: at('settings.json')};
      for (const h of [false, true]) assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {hardened: h}), null, `hardened ${h}`);
    });

    it('a read-only config whose real path can\'t be read refuses the start, naming it', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      const dangling = path.join(base, 'nowhere');
      fs.symlinkSync(path.join(base, 'gone'), dangling);
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {moduleSettings: path.join(dangling, 'ms.json')}), base, {ceiling: null});
      assert.ok(said != null && said.includes('--moduleSettings') && said.includes('cannot be read'), said);
    });

    it('refuses the operator\'s ceiling in the settings file\'s folder, there or not, and the auth file as the key file\'s folder: naming them', () => {
      const {options, install} = layout();
      const conf = path.join(base, 'conf');
      for (const name of ['ceiling.json', 'missing-ceiling.json']) {
        const ceiling = path.join(conf, name);
        if (name === 'ceiling.json') fs.writeFileSync(ceiling, '{}');
        const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json')}), install, base,
          fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')], ceiling});
        assert.ok(r.dir == null && typeof(r.refusal) === 'string' && r.refusal.includes(`holds the operator's ceiling, ${ceiling};`), JSON.stringify(r));
      }
      for (const name of ['auth.json', 'missing-auth.json']) {
        const auth = path.join(conf, name);
        if (name === 'auth.json') fs.writeFileSync(auth, '{}');
        const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json'), authConfigPath: auth}), install, base,
          fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')], ceiling: null});
        assert.ok(r.dir == null && typeof(r.refusal) === 'string' && r.refusal.includes(`${fs.realpathSync.native(conf)}, is the key file's folder`), JSON.stringify(r));
      }
    });

    // --redisUrl's spelling of a socket's path: on Windows '/'-rooted, with no
    // drive letter, which the start resolves on its working folder's drive (a
    // drive-letter path is no Redis URL: 'a drive-letter --redisUrl refuses
    // the start')
    const socketUrl = (p) => process.platform === 'win32' ? `/${path.relative(path.parse(p).root, p).split(path.sep).join('/')}` : p;
    it('refuses the Redis socket (--redisUrl, a path) in the settings file\'s folder, there or not: naming it', () => {
      const {options, install} = layout();
      for (const name of ['redis.sock', 'missing.sock']) {
        const sock = path.join(base, 'conf', name);
        if (name === 'redis.sock') fs.writeFileSync(sock, '');
        const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(base, 'conf', 's.json'), redisUrl: socketUrl(sock)}), install, base,
          fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')]});
        assert.ok(r.dir == null && typeof(r.refusal) === 'string' && r.refusal.includes('the Redis socket (--redisUrl)') && r.refusal.includes(sock), JSON.stringify(r));
      }
    });

    it('refuses the Redis socket (--redisUrl, a path) inside --moduleDataPath, there or not: naming it', () => {
      const {options, install} = layout();
      for (const name of ['redis.sock', 'missing.sock']) {
        const sock = path.join(base, 'data', name);
        if (name === 'redis.sock') fs.writeFileSync(sock, '');
        const said = refusal(() => hardened.permissionFlags(Object.assign({}, options, {redisUrl: socketUrl(sock)}), install, base));
        assert.ok(said != null && said.includes('the Redis socket (--redisUrl)') && said.includes(sock), `${sock}: ${said}`);
      }
    });

    // A drive-letter path is no Redis URL: the start refuses it before
    // anything else reads --redisUrl, in every sandbox mode. (SIGKILL at the
    // bound: a runtime that doesn't refuse ignores SIGTERM.)
    it('a drive-letter --redisUrl refuses the start: not a Redis URL', () => {
      const {options} = layout();
      const sock = process.platform === 'win32' ? path.join(base, 'data', 'redis.sock') : 'D:\\a\\data\\redis.sock';
      const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'),
        '--workerThread', '--moduleSandbox', 'enforce', '--debug', '--debugKey', 'k', '--port', String(testPort(9653)),
        '--modulePath', options.modulePath, '--moduleDataPath', options.moduleDataPath, '--store', 'redis', '--redisUrl', sock],
      {encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL', cwd: base});
      assert.strictEqual(r.status, 2, `${r.signal} ${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes(require('../../lib/redis-url').NOT_A_REDIS_URL), r.stderr);
    });

    // a read-only config whose real path is elsewhere, reached through a link
    // that sits in a folder modules write in
    it('a read-only config reached through a link in a folder modules write in is refused, its real path elsewhere: the link last, or a folder on the way', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const conf = path.join(base, 'conf');
      const data = options.moduleDataPath;
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      fs.mkdirSync(path.join(conf, 'devices'));
      fs.mkdirSync(path.join(conf, 'sub'));
      fs.writeFileSync(path.join(conf, 'sub', 'policy.json'), '{}');
      fs.symlinkSync(path.join(conf, 'policy.json'), path.join(data, 'policy.json'));
      fs.symlinkSync(path.join(conf, 'devices'), path.join(data, 'devices'));
      fs.symlinkSync(path.join(conf, 'sub'), path.join(data, 'sub'));
      // (a link into the folder, then a link out of it: the folder on the way is reached by its real path)
      fs.symlinkSync(data, path.join(base, 'to-data'));
      const rows = [['modulePolicy', '--modulePolicy', path.join(data, 'policy.json'), path.join(data, 'policy.json')],
        ['deviceConfigPath', '--deviceConfigPath', path.join(data, 'devices'), path.join(data, 'devices')],
        ['modulePolicy', '--modulePolicy', path.join(data, 'sub', 'policy.json'), path.join(data, 'sub')],
        ['modulePolicy', '--modulePolicy', path.join(base, 'to-data', 'sub', 'policy.json'), path.join(data, 'sub')]];
      for (const [ro, roWhat, p, link] of rows) {
        const o = Object.assign({}, options, {[ro]: p});
        for (const said of [hardened.readOnlyInWriteFolders(o, base, {ceiling: null}), refusal(() => hardened.permissionFlags(o, install, base))]) {
          assert.ok(said != null && said.includes('the module data folder (--moduleDataPath)') && said.includes(roWhat) && said.includes(link), `${roWhat} ${p}: ${said}`);
        }
      }
    });

    // (a folder in parent whose name isn't UTF-8; the row skipped where the
    // file system refuses such a name)
    const oddFolder = (row, parent) => {
      const odd = Buffer.concat([Buffer.from(`${parent}/`), Buffer.from([0xff])]);
      try { fs.mkdirSync(odd); } catch (e) {
        row.test.title += ` -- skipped: the file system refuses a name that isn't UTF-8 (${e.code})`;
        row.skip();
      }
      return odd;
    };

    it('a read-only config reached through a link whose target passes a link in a folder modules write in is refused, naming that link', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const conf = path.join(base, 'conf');
      const data = options.moduleDataPath;
      fs.mkdirSync(path.join(conf, 'sub'));
      fs.writeFileSync(path.join(conf, 'sub', 'policy.json'), '{}');
      fs.symlinkSync(path.join(conf, 'sub'), path.join(data, 'sub'));
      fs.symlinkSync(path.join(data, 'sub'), path.join(base, 'lnk2'));
      // (relative: the same link reached from the link's own folder)
      fs.symlinkSync(path.join('data', 'sub'), path.join(base, 'lnk3'));
      for (const spelled of [path.join(base, 'lnk2', 'policy.json'), path.join(base, 'lnk3', 'policy.json')]) {
        const o = Object.assign({}, options, {modulePolicy: spelled});
        const line = `the module data folder (--moduleDataPath), ${data}, holds ${path.join(data, 'sub')}, a link on the way to --modulePolicy (${spelled}); give --modulePolicy by a path that doesn't pass through the module data folder`;
        assert.strictEqual(hardened.readOnlyInWriteFolders(o, base, {ceiling: null}), line);
        assert.strictEqual(refusal(() => hardened.permissionFlags(o, install, base)), `--hardened: ${line}`);
      }
    });

    it('a read-only config spelled through a folder in a folder modules write in and out by ".." is refused, naming that folder', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const data = options.moduleDataPath;
      fs.writeFileSync(path.join(base, 'conf', 'policy.json'), '{}');
      fs.mkdirSync(path.join(data, 'keep'));
      // (given whole, and relative from a working folder in that folder)
      for (const [spelled, cwd] of [[`${data}/keep/../../conf/policy.json`, base], ['../../conf/policy.json', path.join(data, 'keep')]]) {
        const o = Object.assign({}, options, {modulePolicy: spelled});
        const given = spelled.startsWith('/') ? spelled : `${cwd}/${spelled}`;
        const line = `the module data folder (--moduleDataPath), ${data}, holds ${path.join(data, 'keep')}, a folder on the way to --modulePolicy (${given}); give --modulePolicy by a path that doesn't pass through the module data folder`;
        assert.strictEqual(hardened.readOnlyInWriteFolders(o, cwd, {ceiling: null}), line);
        assert.strictEqual(refusal(() => hardened.permissionFlags(o, install, cwd)), `--hardened: ${line}`);
      }
    });

    it('a read-only config reached through a link whose target passes a folder in a folder modules write in and leaves by ".." is refused, naming that folder', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      const data = options.moduleDataPath;
      fs.writeFileSync(path.join(base, 'conf', 'policy.json'), '{}');
      fs.mkdirSync(path.join(data, 'keep'));
      fs.symlinkSync(`${data}/keep/../../conf`, path.join(base, 'lnk'));
      // (relative: from the link's own folder)
      fs.symlinkSync('data/keep/../../conf', path.join(base, 'rel-lnk'));
      for (const spelled of [path.join(base, 'lnk', 'policy.json'), path.join(base, 'rel-lnk', 'policy.json')]) {
        const o = Object.assign({}, options, {modulePolicy: spelled});
        const line = `the module data folder (--moduleDataPath), ${data}, holds ${path.join(data, 'keep')}, a folder on the way to --modulePolicy (${spelled}); give --modulePolicy by a path that doesn't pass through the module data folder`;
        assert.strictEqual(hardened.readOnlyInWriteFolders(o, base, {ceiling: null}), line);
        assert.strictEqual(refusal(() => hardened.permissionFlags(o, install, base)), `--hardened: ${line}`);
      }
    });

    it('the operator\'s ceiling reached through a link to a name not there yet in a folder modules write in is refused, naming it', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      const data = options.moduleDataPath;
      fs.symlinkSync(path.join(data, 'ch'), path.join(base, 'etc-link'));
      const ceiling = path.join(base, 'etc-link', 'ceiling.json');
      assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling}),
        `the module data folder (--moduleDataPath), ${data}, holds ${path.join(data, 'ch')}, a name not there yet on the way to the operator's ceiling (${ceiling}); move the module data folder elsewhere`);
    });

    it('a link on the way to a read-only config whose target isn\'t UTF-8 can\'t be read: the start is refused', function() {
      if (process.platform === 'win32' || process.platform === 'darwin') this.skip();
      const {options} = layout();
      const data = options.moduleDataPath;
      fs.writeFileSync(path.join(base, 'conf', 'policy.json'), '{}');
      const odd = oddFolder(this, data);
      fs.symlinkSync(Buffer.concat([odd, Buffer.from('/../../conf')]), path.join(base, 'odd-link'));
      const spelled = path.join(base, 'odd-link', 'policy.json');
      assert.strictEqual(hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: spelled}), base, {ceiling: null}),
        `the real path of --modulePolicy (${path.join(base, 'odd-link')}) cannot be read (EILSEQ: a link's target on the way isn't UTF-8), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('the operator\'s ceiling reached through a link in a folder modules write in whose target isn\'t UTF-8 is refused, naming the link', function() {
      if (process.platform === 'win32' || process.platform === 'darwin') this.skip();
      const {options} = layout();
      const data = options.moduleDataPath;
      const odd = oddFolder(this, base);
      fs.symlinkSync(odd, path.join(data, 'odd-link'));
      const ceiling = path.join(data, 'odd-link', 'ceiling.json');
      assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling}),
        `the real path of the operator's ceiling (${path.join(data, 'odd-link')}) cannot be read (EILSEQ: a link's target on the way isn't UTF-8), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('the operator\'s ceiling reached through a link whose target passes a folder in a folder modules write in whose name isn\'t UTF-8, and leaves by "..", is refused', function() {
      if (process.platform === 'win32' || process.platform === 'darwin') this.skip();
      const {options} = layout();
      const data = options.moduleDataPath;
      fs.writeFileSync(path.join(base, 'conf', 'ceiling.json'), '{}');
      const odd = oddFolder(this, data);
      fs.symlinkSync(Buffer.concat([odd, Buffer.from('/../../conf')]), path.join(base, 'etc-link'));
      const ceiling = path.join(base, 'etc-link', 'ceiling.json');
      assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling}),
        `the real path of the operator's ceiling (${path.join(base, 'etc-link')}) cannot be read (EILSEQ: a link's target on the way isn't UTF-8), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('a read-only config the kernel reads whose walk ends on a name not there can\'t be read: the start is refused', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      // (conf there for the kernel, not there for the walk's lstat)
      const gone = Object.assign({}, fs, {
        lstatSync: (p, o) => { if (path.resolve(p) === conf) throw Object.assign(new Error('not there'), {code: 'ENOENT'}); return fs.lstatSync(p, o); }
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: gone});
      assert.strictEqual(said, `the real path of --modulePolicy (${conf}) cannot be read (ENOENT), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('a way to a read-only config that takes more links than the walk allows can\'t be read: the start is refused', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      // (conf seen as a link to itself: the walk takes it until its bound)
      const looping = Object.assign({}, fs, {
        lstatSync: (p, o) => (path.resolve(p) === conf ? Object.assign(Object.create(fs.Stats.prototype), {isSymbolicLink: () => true}) : fs.lstatSync(p, o)),
        readlinkSync: (p, o) => (path.resolve(p) === conf ? (o != null && o.encoding === 'buffer' ? Buffer.from('conf') : 'conf') : fs.readlinkSync(p, o))
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: looping});
      assert.strictEqual(said, `the real path of --modulePolicy (${conf}) cannot be read (ELOOP), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('a read-only config the kernel reads whose walk ends elsewhere can\'t be read: the start is refused', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      const other = path.join(base, 'other');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      fs.writeFileSync(path.join(other, 'policy.json'), '{}');
      // (conf a folder for the kernel, a link to other for the walk)
      const elsewhere = Object.assign({}, fs, {
        lstatSync: (p, o) => (path.resolve(p) === conf ? Object.assign(Object.create(fs.Stats.prototype), {isSymbolicLink: () => true}) : fs.lstatSync(p, o)),
        readlinkSync: (p, o) => (path.resolve(p) === conf ? (o != null && o.encoding === 'buffer' ? Buffer.from('other') : 'other') : fs.readlinkSync(p, o))
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: elsewhere});
      assert.strictEqual(said, `the real path of --modulePolicy (${path.join(other, 'policy.json')}) cannot be read (the way to it, walked name by name, doesn't end at it), so it can't be checked against the folders modules write in: the start is refused`);
    });

    // (the same with the config's folder and the other on one volume of
    // their own, both giving the file id 0, or all ones, as a bigint stat
    // reads an id of -1: the walk's end is told from the config by name)
    it('a read-only config the kernel reads, where the file ids are all ones: the start is refused, as where they are 0', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      for (const ino of [0n, -1n]) {
        const other = path.join(base, `other-${ino === 0n ? 'zero' : 'ones'}`);
        fs.mkdirSync(other);
        fs.writeFileSync(path.join(other, 'policy.json'), '{}');
        const under = (p, d) => path.resolve(p) === d || path.resolve(p).startsWith(d + path.sep);
        const mine = (p) => [conf, other].some((d) => under(p, d));
        const asked = [];
        const alike = (p, st) => (mine(p) && st != null && typeof(st.ino) === 'bigint' ? (asked.push(p), Object.assign(Object.create(Object.getPrototypeOf(st)), st, {dev: 7n, ino})) : st);
        const elsewhere = Object.assign({}, fs, {
          statSync: (p, o) => alike(p, fs.statSync(p, o)),
          lstatSync: (p, o) => (path.resolve(p) === conf ? Object.assign(Object.create(fs.Stats.prototype), {isSymbolicLink: () => true}) : alike(p, fs.lstatSync(p, o))),
          readlinkSync: (p, o) => (path.resolve(p) === conf ? (o != null && o.encoding === 'buffer' ? Buffer.from(path.basename(other)) : path.basename(other)) : fs.readlinkSync(p, o))
        });
        const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: elsewhere});
        assert.strictEqual(said, `the real path of --modulePolicy (${path.join(other, 'policy.json')}) cannot be read (the way to it, walked name by name, doesn't end at it), so it can't be checked against the folders modules write in: the start is refused`, `ids ${ino}`);
        // (the way's end and the config both read with that id)
        assert.ok([conf, other].every((d) => asked.some((p) => under(p, d))), `ids ${ino}: ${asked.join(', ')}`);
      }
    });

    it('a read-only config whose walk ends at a name the kernel can\'t read can\'t be read: the start is refused, naming that name', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      const ghost = path.join(base, 'ghost');
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      // (conf a link to ghost for the walk, ghost there for the walk alone)
      const seen = Object.assign({}, fs, {
        lstatSync: (p, o) => {
          if (path.resolve(p) === conf) return Object.assign(Object.create(fs.Stats.prototype), {isSymbolicLink: () => true});
          if (path.resolve(p) === ghost || path.resolve(p) === path.join(ghost, 'policy.json')) return fs.lstatSync(conf, o);
          return fs.lstatSync(p, o);
        },
        readlinkSync: (p, o) => (path.resolve(p) === conf ? (o != null && o.encoding === 'buffer' ? Buffer.from('ghost') : 'ghost') : fs.readlinkSync(p, o))
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: seen});
      assert.strictEqual(said, `the real path of --modulePolicy (${path.join(ghost, 'policy.json')}) cannot be read (ENOENT), so it can't be checked against the folders modules write in: the start is refused`);
      // (the operator's ceiling the same, lenient as it is)
      fs.writeFileSync(path.join(conf, 'ceiling.json'), '{}');
      const seenToo = Object.assign({}, seen, {
        lstatSync: (p, o) => (path.resolve(p) === path.join(ghost, 'ceiling.json') ? fs.lstatSync(conf, o) : seen.lstatSync(p, o))
      });
      assert.strictEqual(hardened.readOnlyInWriteFolders(options, base, {ceiling: path.join(conf, 'ceiling.json'), fsOps: seenToo}),
        `the real path of the operator's ceiling (${path.join(ghost, 'ceiling.json')}) cannot be read (ENOENT), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('a way to a read-only config that takes 40 links is walked; 41 can\'t be read', () => {
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      // (conf seen as a link to itself the first n times it is looked at, then as the folder it is)
      const links = (n) => {
        let left = n;
        return Object.assign({}, fs, {
          lstatSync: (p, o) => (path.resolve(p) === conf && left-- > 0 ? Object.assign(Object.create(fs.Stats.prototype), {isSymbolicLink: () => true}) : fs.lstatSync(p, o)),
          readlinkSync: (p, o) => (path.resolve(p) === conf ? (o != null && o.encoding === 'buffer' ? Buffer.from('conf') : 'conf') : fs.readlinkSync(p, o))
        });
      };
      const o = Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')});
      assert.strictEqual(hardened.readOnlyInWriteFolders(o, base, {ceiling: null, fsOps: links(40)}), null);
      assert.strictEqual(hardened.readOnlyInWriteFolders(o, base, {ceiling: null, fsOps: links(41)}),
        `the real path of --modulePolicy (${conf}) cannot be read (ELOOP), so it can't be checked against the folders modules write in: the start is refused`);
    });

    it('a read-only config whose way passes links and a ".." but no name in a folder modules write in is not refused', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.mkdirSync(path.join(conf, 'deep'));
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      fs.symlinkSync(conf, path.join(base, 'to-conf'));
      fs.symlinkSync(path.join(base, 'to-conf'), path.join(base, 'to-to-conf'));
      fs.symlinkSync('conf', path.join(base, 'rel-conf'));
      // (a target ending in "..", a link to the root, a target with a trailing slash)
      fs.symlinkSync('conf/deep/..', path.join(base, 'up-conf'));
      fs.symlinkSync('/', path.join(base, 'to-root'));
      fs.symlinkSync('conf/', path.join(base, 'slash-conf'));
      // (the folders modules write in also given through links, and one by
      // a ".." after a link: each compared by both spellings)
      fs.symlinkSync(options.modulePath, path.join(base, 'mods-link'));
      fs.symlinkSync(conf, path.join(base, 'conf-link'));
      const linked = Object.assign({}, options, {modulePath: path.join(base, 'mods-link'), moduleDataPath: 'conf-link/deep/../../data', storePath: path.join(base, 'mods-link', '..', 'store')});
      // (a folder modules write in named on the way and left at once: nothing in it is passed)
      for (const o of [options, linked]) {
        for (const spelled of [path.join(base, 'to-to-conf', 'policy.json'), `${base}/rel-conf/deep/../policy.json`, `${base}/store/../conf/policy.json`,
          path.join(base, 'up-conf', 'policy.json'), `${base}/to-root${conf}/policy.json`, path.join(base, 'slash-conf', 'policy.json')]) {
          const given = Object.assign({}, o, {modulePolicy: spelled});
          assert.strictEqual(hardened.readOnlyInWriteFolders(given, base, {ceiling: null}), null, `${o.modulePath} ${spelled}`);
          assert.strictEqual(hardened.readOnlyInWriteFolders(given, base, {hardened: true, ceiling: null, underModel: true}), null, `${o.modulePath} ${spelled}`);
        }
        // (a folder given by a link whose target ends in "..")
        assert.strictEqual(hardened.readOnlyInWriteFolders(Object.assign({}, o, {deviceConfigPath: path.join(base, 'up-conf')}), base, {ceiling: null}), null, o.modulePath);
      }
    });

    // a folder modules write in, by the kernel's reading of its ".." (after a
    // link, the link's target's parent), as a read-only config is
    it('a folder modules write in is compared by its real path, a ".." after a link read as the kernel reads it', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      const conf = path.join(base, 'conf');
      fs.mkdirSync(path.join(conf, 'deep'));
      fs.mkdirSync(path.join(conf, 'mods'));
      fs.mkdirSync(path.join(base, 'mods'));
      fs.writeFileSync(path.join(conf, 'mods', 'policy.json'), '{}');
      fs.symlinkSync(path.join(conf, 'deep'), path.join(base, 'lnk'));
      // (by name base/mods; the kernel reads conf/mods, which holds the policy)
      const o = Object.assign({}, options, {modulePath: 'lnk/../mods', modulePolicy: path.join(conf, 'mods', 'policy.json')});
      const said = hardened.readOnlyInWriteFolders(o, base, {ceiling: null});
      assert.ok(said != null && said.includes('the module folder (--modulePath)') && said.includes(path.join(conf, 'mods')) && said.includes('--modulePolicy'), said);
      fs.writeFileSync(path.join(base, 'mods', 'policy.json'), '{}');
      const byName = hardened.readOnlyInWriteFolders(Object.assign({}, o, {modulePolicy: path.join(base, 'mods', 'policy.json')}), base, {ceiling: null});
      assert.ok(byName != null && byName.includes('the module folder (--modulePath)') && byName.includes(path.join(base, 'mods', 'policy.json')), byName);
    });

    it('compares by identity too: a read-only config that is inside a folder modules write in under another path (a bind mount)', () => {
      const {options} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      // (conf seen as the module data folder itself, as a bind mount of it there is)
      const data = options.moduleDataPath;
      const asData = Object.assign({}, fs, {
        statSync: (p, o) => fs.statSync(path.resolve(p) === conf ? data : p, o),
        lstatSync: (p, o) => fs.lstatSync(path.resolve(p) === conf ? data : p, o)
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: path.join(conf, 'policy.json')}), base, {ceiling: null, fsOps: asData});
      assert.ok(said != null && said.includes(`the module data folder (--moduleDataPath), ${data}, holds --modulePolicy, ${path.join(conf, 'policy.json')}`), said);
    });

    // (a start by hand under the permission model, refused for a path the
    // model won't let it examine, is told the two ways out)
    it('a path Node\'s permission model won\'t let a --hardened start by hand examine refuses it, naming the ways out', () => {
      const {options} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      fs.writeFileSync(path.join(conf, 'policy.json'), '{}');
      const denied = Object.assign({}, fs, {
        lstatSync: (p, o) => {
          if (path.resolve(p) === conf) throw Object.assign(new Error('denied'), {code: 'ERR_ACCESS_DENIED'});
          return fs.lstatSync(p, o);
        }
      });
      const policy = path.join(conf, 'policy.json');
      const o = Object.assign({}, options, {modulePolicy: policy});
      const WAY_OUT = '; start without Node\'s permission flags (--hardened sets them), or grant read on ';
      const REFUSED = 'so it can\'t be checked against the folders modules write in: the start is refused';
      const byHand = hardened.readOnlyInWriteFolders(o, base, {hardened: true, ceiling: null, fsOps: denied, underModel: true});
      assert.strictEqual(byHand, `--hardened: the real path of --modulePolicy (${policy}) cannot be read (ERR_ACCESS_DENIED on ${conf}), ${REFUSED}${WAY_OUT}${conf}`);
      // (the path denied the one given: named once)
      const deniedFile = Object.assign({}, fs, {
        lstatSync: (p, opts) => {
          if (path.resolve(p) === policy) throw Object.assign(new Error('denied'), {code: 'ERR_ACCESS_DENIED'});
          return fs.lstatSync(p, opts);
        }
      });
      const once = hardened.readOnlyInWriteFolders(o, base, {hardened: true, ceiling: null, fsOps: deniedFile, underModel: true});
      assert.strictEqual(once, `--hardened: the real path of --modulePolicy (${policy}) cannot be read (ERR_ACCESS_DENIED), ${REFUSED}${WAY_OUT}${policy}`);
      // (not without --hardened, nor outside the model)
      for (const [h, m] of [[false, true], [true, false]]) {
        const said = hardened.readOnlyInWriteFolders(o, base, {hardened: h, ceiling: null, fsOps: denied, underModel: m});
        assert.ok(said != null && said.includes(`the real path of --modulePolicy (${conf}) cannot be read (ERR_ACCESS_DENIED), ${REFUSED}`) && !said.includes(WAY_OUT), said);
      }
    });

    it('a config spelled through a link in a folder that can\'t be examined, into a folder modules write in, is refused by its real path', function() {
      if (process.platform === 'win32') this.skip();
      const {options} = layout();
      const data = options.moduleDataPath;
      const outside = path.join(base, 'outside');
      fs.mkdirSync(outside);
      fs.mkdirSync(path.join(data, 'sub'));
      const policy = path.join(data, 'sub', 'policy.json');
      fs.writeFileSync(policy, '{}');
      fs.symlinkSync(path.join(data, 'sub'), path.join(outside, 'lnk'));
      const denied = Object.assign({}, fs, {
        lstatSync: (p, o) => {
          if (path.resolve(p) === outside) throw Object.assign(new Error('denied'), {code: 'ERR_ACCESS_DENIED'});
          return fs.lstatSync(p, o);
        },
        statSync: (p, o) => {
          if (path.resolve(p) === outside) throw Object.assign(new Error('denied'), {code: 'ERR_ACCESS_DENIED'});
          return fs.statSync(p, o);
        }
      });
      const o = Object.assign({}, options, {modulePolicy: path.join(outside, 'lnk', 'policy.json')});
      const line = `the module data folder (--moduleDataPath), ${data}, holds --modulePolicy, ${policy}; move --modulePolicy out of the module data folder`;
      for (const [h, m] of [[false, false], [true, true]]) {
        assert.strictEqual(hardened.readOnlyInWriteFolders(o, base, {hardened: h, ceiling: null, fsOps: denied, underModel: m}), `${h ? '--hardened: ' : ''}${line}`);
      }
    });

    it('a name on the way to a read-only config that can\'t be examined refuses the start, naming the config', () => {
      const {options} = layout();
      const missing = path.join(base, 'conf', 'gone', 'policy.json');
      const denied = Object.assign({}, fs, {
        lstatSync: (p, o) => {
          if (path.resolve(p) === path.dirname(missing)) throw Object.assign(new Error('denied'), {code: 'EACCES'});
          return fs.lstatSync(p, o);
        }
      });
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {modulePolicy: missing}), base, {ceiling: null, fsOps: denied});
      assert.ok(said != null && said.includes('--modulePolicy') && said.includes('cannot be read (EACCES)'), said);
    });

    // --debug with --authConfigPath still reads the auth file (lib/device-manager.js)
    it('under --debug, an auth file given by --authConfigPath counts; none in the single-identity profile or another provider', () => {
      const {options, install} = layout();
      const auth = path.join(options.moduleDataPath, 'auth.json');
      const said = hardened.readOnlyInWriteFolders(Object.assign({}, options, {debug: true, authConfigPath: auth}), base, {ceiling: null});
      assert.strictEqual(said, `the module data folder (--moduleDataPath), ${options.moduleDataPath}, holds the auth file (--authConfigPath), ${auth}; move the auth file out of the module data folder`);
      const flagged = refusal(() => hardened.permissionFlags(Object.assign({}, options, {debug: true, authConfigPath: auth}), install, base));
      assert.strictEqual(flagged, `--hardened: ${said}`);
      assert.strictEqual(hardened.readOnlyInWriteFolders(Object.assign({}, options, {debug: true, singleIdentity: true, authConfigPath: auth}), base, {ceiling: null}), null);
      assert.strictEqual(hardened.readOnlyInWriteFolders(Object.assign({}, options, {debug: true, authProvider: 'couchdb', authConfigPath: auth}), base, {ceiling: null}), null);
    });

    // (the key file's folder is refused first, under --debug with
    // --authConfigPath as elsewhere: the start reads that file, and the
    // parent makes it when missing)
    it('refuses the auth file in the settings file\'s folder under --debug: as the key file\'s folder', () => {
      const {options, install} = layout();
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      const auth = path.join(conf, 'auth.json');
      fs.writeFileSync(auth, '{}');
      const r = hardened.settingsFolder(Object.assign({}, options, {settingsFile: path.join(conf, 's.json'), debug: true, authConfigPath: auth}), install, base,
        fs.realpathSync.native, {homedirs: () => [path.join(base, 'no-home')], ceiling: null});
      assert.ok(r.dir == null && typeof(r.refusal) === 'string' && r.refusal.startsWith(`--hardened: the settings file's folder, ${conf}, is the key file's folder; `), JSON.stringify(r));
    });

    // A start, detached and its group killed on every path (a start past the
    // check would serve), its sandbox mode named. -> {status, out}: status
    // the exit code; 'past the check' once `past` shows in its output; a
    // string past 20 s.
    const startOf = (mode, args, {cwd = base, nodeFlags = [], past = null} = {}) => new Promise((resolve) => {
      const child = require('child_process').spawn(process.execPath, nodeFlags.concat([path.join(__dirname, '..', '..', 'framework.js'),
        '--moduleSandbox', mode, '--port', String(testPort(9653))], args), {cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe']});
      track(child, testPort(9653));
      const r = {out: ''};
      let timer = null;
      const done = (status) => { if (r.status !== undefined) return; r.status = status; clearTimeout(timer); stopServer(child); resolve(r); };
      const seen = (d) => { r.out += d; if (past != null && r.out.includes(past)) done('past the check'); };
      child.stdout.on('data', seen);
      child.stderr.on('data', seen);
      timer = setTimeout(() => done('still running after 20 s'), 20000);
      exitedAndDrained(child, done, () => clearTimeout(timer));
    });
    const BY_HAND = ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-worker', '--allow-child-process'];
    const placed = (options, policy) => ['--workerThread', '--debug', '--debugKey', 'k', '--store', 'local', '--storePath', options.storePath,
      '--modulePath', options.modulePath, '--moduleDataPath', options.moduleDataPath, '--deviceConfigPath', options.deviceConfigPath, '--modulePolicy', policy];

    it('--moduleSandbox off: a start without --hardened goes past the check', async function() {
      this.timeout(45000);
      const {options} = layout();
      const plain = await startOf('off', placed(options, path.join(options.modulePath, 'policy.json')), {past: 'module sandbox: off (--moduleSandbox off)'});
      assert.strictEqual(plain.status, 'past the check', plain.out);
    });

    whenHardened(it)('--moduleSandbox off: with --hardened, or by hand under the permission model, the start exits 2 naming the file', async function() {
      this.timeout(60000);
      const {options} = layout();
      const policy = path.join(options.modulePath, 'policy.json');
      const line = `--hardened: the module folder (--modulePath), ${options.modulePath}, holds --modulePolicy, ${policy}; move --modulePolicy out of the module folder`;
      for (const nodeFlags of [[], BY_HAND]) {
        const r = await startOf('off', placed(options, policy).concat(['--hardened']), {nodeFlags});
        assert.strictEqual(r.status, 2, `${nodeFlags.join(' ')}: ${r.out}`);
        assert.ok(r.out.includes(line), `${nodeFlags.join(' ')}: ${r.out}`);
      }
    });

    whenHardened(it)('a --hardened start, and one by hand under the permission model, enforce and audit, exits 2 naming the file', async function() {
      this.timeout(120000);
      const {options} = layout();
      const policy = path.join(options.moduleDataPath, 'policy.json');
      const line = `--hardened: the module data folder (--moduleDataPath), ${options.moduleDataPath}, holds --modulePolicy, ${policy}; move --modulePolicy out of the module data folder`;
      for (const mode of ['enforce', 'audit']) {
        for (const nodeFlags of [[], BY_HAND]) {
          const r = await startOf(mode, placed(options, policy).concat(['--hardened']), {nodeFlags});
          assert.strictEqual(r.status, 2, `${mode} ${nodeFlags.join(' ')}: ${r.out}`);
          assert.ok(r.out.includes(line), `${mode} ${nodeFlags.join(' ')}: ${r.out}`);
        }
      }
    });

    it('the default auth.json, in the working folder inside a folder modules write in, without --debug: the start exits 2 naming it', async function() {
      this.timeout(45000);
      const {options} = layout();
      const data = options.moduleDataPath;
      const r = await startOf('enforce', ['--workerThread', '--store', 'local', '--storePath', options.storePath,
        '--modulePath', options.modulePath, '--moduleDataPath', data, '--deviceConfigPath', options.deviceConfigPath], {cwd: data});
      assert.strictEqual(r.status, 2, r.out);
      assert.ok(r.out.includes(`the module data folder (--moduleDataPath), ${data}, holds the auth file (auth.json in the working folder; --authConfigPath moves it), ${path.join(data, 'auth.json')}; move the auth file out of the module data folder`), r.out);
    });

    // (by hand under the permission model with the operator's own narrow
    // grants: read on the install's top folder, which a start by hand needs
    // to look for the links on its way, write on the module folders, nothing
    // on /)
    const narrow = (reads, writes) => ['--permission', '--allow-worker', '--allow-child-process']
      .concat(reads.map((p) => `--allow-fs-read=${p}`), writes.map((p) => `--allow-fs-write=${p}`));
    const install = path.resolve(__dirname, '..', '..');
    const top = path.join(path.parse(install).root, install.slice(path.parse(install).root.length).split(path.sep)[0]);
    whenHardened(it)('by hand under the permission model with narrow grants, a --hardened start exits 2 before it serves', async function() {
      this.timeout(45000);
      const {options} = layout();
      const r = await startOf('enforce', placed(options, path.join(base, 'conf', 'policy.json')).concat(['--hardened']),
        {nodeFlags: narrow([top], [options.modulePath, options.moduleDataPath, options.storePath]), past: READY_LINE});
      assert.strictEqual(r.status, 2, r.out);
      assert.ok(!r.out.includes(READY_LINE), r.out);
      assert.ok(r.out.includes('countinghouse cannot look for the links on ') ||
        r.out.includes(', so it can\'t be checked against the folders modules write in: the start is refused; start without Node\'s permission flags (--hardened sets them), or grant read on '), r.out);
    });
    words.hooks();
  });
});
