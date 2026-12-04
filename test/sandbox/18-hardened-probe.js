// --hardened checks its grants before relaunching: Node's permission model
// refuses a sync realpath of a granted directory when another grant extends
// its name (nodejs/node#66812; synchronous calls too from Node 24.22), which
// countinghouse makes on its install and dependency directories. The probe
// runs those calls under the real flags and refuses to start with a clear
// message instead of failing later (user decision, 2026-11-04).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const hardened = require('../../lib/hardened-launch');
const {mkdtemp} = require('../helpers/test-tmp');
const {testPort} = require('../helpers/test-env');

describe('sandbox 18: --hardened grant probe', function() {
  this.timeout(30000);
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

  it('the X / X_data layout exits 2 before relaunching, naming both paths and saying to rename one', () => {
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

  // Node 26 adds a network permission; --hardened grants it where Node has
  // the flag, so the network stays unrestricted as on Node 24. Right on both:
  // the expectation is what this Node itself says it accepts.
  it('passes --allow-net exactly when this Node has the flag', () => {
    const flags = hardened.permissionFlags({modulePath: '/m', moduleDataPath: '/d', debug: true, localModulePath: '/m/x'}, '/install', '/');
    assert.strictEqual(flags.includes('--allow-net'), process.allowedNodeEnvironmentFlags.has('--allow-net'), flags.join(' '));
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
    const own = 'move the file (--settingsFile) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store';
    // base/{install, modules, data, store, conf}: a layout with a folder of
    // the settings file's own
    const layout = () => {
      base = mkdtemp('settings-folder-');
      for (const d of ['install', 'modules', 'data', 'store', 'conf']) fs.mkdirSync(path.join(base, d));
      // (the installation's shipped folders, as its package.json lists them)
      fs.writeFileSync(path.join(base, 'install', 'package.json'), JSON.stringify({name: 'countinghouse', files: ['framework.js', 'bin/', 'lib/']}));
      const options = {modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), store: 'local', storePath: path.join(base, 'store'),
        authConfigPath: path.join(base, 'keys', 'auth.json')};
      return {options, install: path.join(base, 'install')};
    };
    const folder = (options, install, settingsFile, home = path.join(base, 'no-home'), codeRoots = []) =>
      hardened.settingsFolder(Object.assign({}, options, {settingsFile}), install, base, fs.realpathSync.native, {homedir: () => home, codeRoots});
    const refusedAs = (r, said) => {
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(typeof(r.refusal) === 'string' && r.refusal.startsWith('--hardened: the settings file\'s folder, '), JSON.stringify(r));
      assert.ok(r.refusal.includes(said) && r.refusal.endsWith(own), JSON.stringify(r));
    };

    it('a folder of its own is granted read and write, by its real path; with no settings file nothing is', () => {
      const {options, install} = layout();
      const flags = hardened.permissionFlags(Object.assign({}, options, {settingsFile: path.join(base, 'conf', 'settings.json')}), install, base);
      const conf = fs.realpathSync.native(path.join(base, 'conf'));
      assert.ok(flags.includes(`--allow-fs-write=${conf}`) && flags.includes(`--allow-fs-read=${conf}`), flags.join(' '));
      const none = hardened.permissionFlags(options, install, base);
      assert.ok(!none.some((f) => f.endsWith(`=${conf}`)), none.join(' '));
      assert.deepStrictEqual(folder(options, install, null), {dir: null, refusal: null});
    });

    it('a settings file in the store needs nothing more: the store is granted already', () => {
      const {options, install} = layout();
      fs.mkdirSync(path.join(base, 'store', 'inner'));
      for (const f of [path.join(base, 'store', 'settings.json'), path.join(base, 'store', 'inner', 'settings.json')]) {
        assert.deepStrictEqual(folder(options, install, f), {dir: null, refusal: null}, f);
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
        {dir: fs.realpathSync.native(path.join(base, 'conf', 'me')), refusal: null});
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
      assert.deepStrictEqual(folder(options, install, path.join(install, 'notes', 's.json')), {dir: real(path.join(install, 'notes')), refusal: null});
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
      assert.deepStrictEqual(folder(options, install, path.join(base, 'modules', 'own', 's.json')), {dir: real(path.join(base, 'modules', 'own')), refusal: null});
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
      // the sqlite key database's folder, under the sqlite provider
      fs.mkdirSync(path.join(base, 'conf', 'db'));
      const sqlite = Object.assign({}, options, {authProvider: 'sqlite', authConfigPath: path.join(base, 'conf', 'db', 'auth.sqlite3')});
      refusedAs(folder(sqlite, install, path.join(base, 'conf', 'db', 's.json')), 'is the key database\'s folder');
      // and permissionFlags throws it, for framework.js to say (exit 2)
      assert.throws(() => hardened.permissionFlags(Object.assign({}, options, {settingsFile: path.join(base, 'modules', 's.json')}), install, base),
        (e) => typeof(e.refusal) === 'string' && e.refusal.includes('is the module folder (--modulePath)'));
    });

    it('compares real paths: a link to the module folder is the module folder; a link to a folder of its own is granted as that folder', function() {
      if (process.platform === 'win32') this.skip();
      const {options, install} = layout();
      fs.symlinkSync(path.join(base, 'modules'), path.join(base, 'to-modules'));
      refusedAs(folder(options, install, path.join(base, 'to-modules', 's.json')), 'is the module folder (--modulePath)');
      fs.symlinkSync(path.join(base, 'conf'), path.join(base, 'to-conf'));
      assert.deepStrictEqual(folder(options, install, path.join(base, 'to-conf', 's.json')), {dir: fs.realpathSync.native(path.join(base, 'conf')), refusal: null});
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
});
