'use strict';
// --hardened grants the server its folders by path. Node's permission model
// refuses a stat, a readdir and a native realpath of a granted folder when a
// grant inside it was given before it (measured on 22.16 for stat and
// readdir, and on 24 and 26 for all three; the order the other way round,
// or the folder alone, is fine). So a grant inside another of its kind is
// dropped: the outer grant covers it. Pinned here: the drop, by name and by
// real path both (a grant whose name is inside but that is a link leading
// out stays; one whose real path can't be read stays), and only under a
// folder that is there; read and write each on its own (a write inside a
// read stays); the layouts that gave a grant inside another one before it
// -- the device config folder inside the sqlite auth database's folder,
// --modulePath inside --moduleDataPath, and module folders inside
// --storePath -- whose flags now pass the launcher's probe on this Node;
// the grants kept that a name nests (a link leading out, a real path that
// can't be read, a name differing only by case on Windows) given after the
// folder holding them, the deepest last; and the key database's folder,
// which is granted write, held to the settings file's folder's refusals.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const hardened = require('../../lib/hardened-launch');
// (outside the installation, which is granted read: a grant inside it is
// dropped too)
const tmp = require('../helpers/test-tmp').forFile(['ch-nested88-'], {base: require('os').tmpdir()});

const WIN = process.platform === 'win32';
const INSTALL = path.join(__dirname, '..', '..');
const HOME = require('os').homedir();
const reads = (flags) => flags.filter((f) => f.startsWith('--allow-fs-read=')).map((f) => f.slice('--allow-fs-read='.length));
const writes = (flags) => flags.filter((f) => f.startsWith('--allow-fs-write=')).map((f) => f.slice('--allow-fs-write='.length));
const notFound = (p) => Object.assign(new Error(`ENOENT: ${p}`), {code: 'ENOENT'});
// (the paths the rows name are folders that are there)
const folders = () => true;

describe('sandbox 88: --hardened drops a grant inside another of its kind', function() {
  this.timeout(60000);

  describe('outermostGrants', () => {
    it('drops a grant inside another, whichever comes first, and keeps the rest in their order', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      fs.mkdirSync(path.join(x, 'a'));
      fs.mkdirSync(path.join(x, 'b'));
      const other = tmp.mkdtemp('ch-nested88-');
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'a'), other, x]), [other, x]);
      assert.deepStrictEqual(hardened.outermostGrants([x, path.join(x, 'a'), other]), [x, other]);
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'a'), path.join(x, 'b')]), [path.join(x, 'a'), path.join(x, 'b')]);
    });

    it('drops a grant that is not there yet, by its nearest folder that is', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'config', 'devices'), x]), [x]);
    });

    it('keeps a grant whose name is only extended by another\'s (x and x_data): not inside', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      fs.mkdirSync(`${x}_data`);
      try {
        assert.deepStrictEqual(hardened.outermostGrants([`${x}_data`, x]), [`${x}_data`, x]);
      } finally {
        fs.rmSync(`${x}_data`, {recursive: true, force: true});
      }
    });

    (WIN ? it.skip : it)('keeps a grant whose name is inside another\'s but that is a link leading out', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      const out = tmp.mkdtemp('ch-nested88-');
      fs.symlinkSync(out, path.join(x, 'link'));
      // (kept after the folder holding its name: given first, it would cost
      // that folder its stat, readdir and realpath)
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'link'), x]), [x, path.join(x, 'link')]);
      // (and a missing grant under such a link: its nearest folder is the link's target)
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'link', 'later'), x]), [x, path.join(x, 'link', 'later')]);
    });

    it('keeps a grant whose real path can\'t be read, and one inside a folder whose real path can\'t be read', () => {
      const denied = (p) => Object.assign(new Error(`EACCES: ${p}`), {code: 'EACCES'});
      const realpath = (p) => {
        if (p === '/srv/x/a' || p === '/srv/y') throw denied(p);
        return p;
      };
      assert.deepStrictEqual(hardened.outermostGrants(['/srv/x/a', '/srv/x'], realpath, 'linux', folders), ['/srv/x', '/srv/x/a']);
      assert.deepStrictEqual(hardened.outermostGrants(['/srv/y/a', '/srv/y'], realpath, 'linux', folders), ['/srv/y', '/srv/y/a']);
      // (kept ones nested by name, deepest last, whatever order they came in)
      assert.deepStrictEqual(hardened.outermostGrants(['/srv/x/a/b', '/srv/q', '/srv/x/a', '/srv/x'], (p) => { throw denied(p); }, 'linux', folders),
        ['/srv/q', '/srv/x', '/srv/x/a', '/srv/x/a/b']);
    });

    it('only a folder that is there covers a grant inside it: one under a path not there stays, after it', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      // (Node grants a path that isn't there alone: the inner grant is its own)
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'later', 'a'), path.join(x, 'later')]), [path.join(x, 'later'), path.join(x, 'later', 'a')]);
      // (a file is no folder either)
      fs.writeFileSync(path.join(x, 'f'), '');
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'f', 'a'), path.join(x, 'f')]), [path.join(x, 'f'), path.join(x, 'f', 'a')]);
      assert.deepStrictEqual(hardened.outermostGrants(['/srv/x/a', '/srv/x'], (p) => p, 'linux', () => false), ['/srv/x', '/srv/x/a']);
      // (once it is there, it covers)
      fs.mkdirSync(path.join(x, 'later'));
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'later', 'a'), path.join(x, 'later')]), [path.join(x, 'later')]);
    });

    it('each list on its own: a write inside a folder granted only read stays', () => {
      const x = tmp.mkdtemp('ch-nested88-');
      fs.mkdirSync(path.join(x, 'w'));
      const other = tmp.mkdtemp('ch-nested88-');
      // (the same lists permissionFlags gives: read [x, other], write [x/w, other])
      assert.deepStrictEqual(hardened.outermostGrants([x, other]), [x, other]);
      assert.deepStrictEqual(hardened.outermostGrants([path.join(x, 'w'), other]), [path.join(x, 'w'), other]);
      const flags = hardened.permissionFlags({modulePath: path.join(x, 'w'), moduleDataPath: other, deviceConfigPath: path.join(x, 'devices'), debug: true}, INSTALL, other);
      assert.ok(writes(flags).includes(path.join(x, 'w')), flags.join(' '));
    });

    it('on Windows: dropped only inside by name as spelled, by the host\'s separator; one inside by name without case kept after the outer', () => {
      const realpath = (p) => p;
      assert.deepStrictEqual(hardened.outermostGrants(['C:\\srv\\x\\a', 'C:\\srv\\x'], realpath, 'win32', folders), ['C:\\srv\\x']);
      // (a grant names a path as the permission model reads it: one whose
      // name differs only by case may not be covered, so it stays, after)
      assert.deepStrictEqual(hardened.outermostGrants(['C:\\Srv\\X\\a', 'c:\\srv\\x'], realpath, 'win32', folders), ['c:\\srv\\x', 'C:\\Srv\\X\\a']);
      assert.deepStrictEqual(hardened.outermostGrants(['C:\\srv\\x_data', 'C:\\srv\\x'], realpath, 'win32', folders), ['C:\\srv\\x_data', 'C:\\srv\\x']);
      // (a path that is not there, up to the drive's root: kept when nothing is)
      const none = (p) => { throw notFound(p); };
      assert.deepStrictEqual(hardened.outermostGrants(['C:\\srv\\x\\a', 'C:\\srv\\x'], none, 'win32', folders), ['C:\\srv\\x', 'C:\\srv\\x\\a']);
    });
  });

  (WIN ? describe.skip : describe)('permissionFlags', () => {
    const layout = () => {
      const x = tmp.mkdtemp('ch-nested88-');
      return {x, base: {modulePath: path.join(HOME, 'countinghouse_modules'), moduleDataPath: path.join(HOME, '.countinghouse', 'module_data')}};
    };
    const nestedFirst = (list) => list.some((a, i) => list.some((b, j) => j > i && a.startsWith(b + path.sep)));

    it('the sqlite auth database in a folder of its own: its folder granted, the device config folder inside it not', () => {
      const {x} = layout();
      const keys = path.join(x, 'keys');
      fs.mkdirSync(path.join(keys, 'devices'), {recursive: true});
      // (module folders that are there, as the start makes them before the
      // check: prepareGrants)
      for (const d of ['modules', 'data']) fs.mkdirSync(path.join(x, d));
      const flags = hardened.permissionFlags({modulePath: path.join(x, 'modules'), moduleDataPath: path.join(x, 'data'), authProvider: 'sqlite', authConfigPath: path.join(keys, 'auth.sqlite3'),
        deviceConfigPath: path.join(keys, 'devices')}, INSTALL, x);
      // (by its real path: the grant is the folder checked; on Windows as
      // given, where the store is refused under --hardened)
      const real = WIN ? keys : fs.realpathSync.native(keys);
      assert.ok(reads(flags).includes(real), flags.join(' '));
      assert.ok(!reads(flags).includes(path.join(keys, 'devices')) && !reads(flags).includes(path.join(real, 'devices')), flags.join(' '));
      assert.ok(writes(flags).includes(real), flags.join(' '));
      assert.ok(!nestedFirst(reads(flags)) && !nestedFirst(writes(flags)), flags.join(' '));
      const probe = hardened.probeGrants(flags);
      assert.strictEqual(probe.ok, true, JSON.stringify(probe));
    });

    it('--modulePath inside --moduleDataPath: the module folder\'s grants dropped, read and write', () => {
      const {x} = layout();
      fs.mkdirSync(path.join(x, 'modules'));
      const flags = hardened.permissionFlags({moduleDataPath: x, modulePath: path.join(x, 'modules'), deviceConfigPath: tmp.mkdtemp('ch-nested88-'), debug: true}, INSTALL, x);
      assert.ok(reads(flags).includes(x) && writes(flags).includes(x), flags.join(' '));
      assert.ok(!reads(flags).includes(path.join(x, 'modules')) && !writes(flags).includes(path.join(x, 'modules')), flags.join(' '));
      const probe = hardened.probeGrants(flags);
      assert.strictEqual(probe.ok, true, JSON.stringify(probe));
    });

    it('--modulePath a link inside --moduleDataPath leading out: both granted, the data folder first, and the probe passes', () => {
      const {x} = layout();
      const out = tmp.mkdtemp('ch-nested88-');
      fs.symlinkSync(out, path.join(x, 'modules'));
      const flags = hardened.permissionFlags({moduleDataPath: x, modulePath: path.join(x, 'modules'), deviceConfigPath: tmp.mkdtemp('ch-nested88-'), debug: true}, INSTALL, x);
      for (const list of [reads(flags), writes(flags)]) {
        assert.ok(list.includes(path.join(x, 'modules')) && list.indexOf(x) < list.indexOf(path.join(x, 'modules')), flags.join(' '));
      }
      const probe = hardened.probeGrants(flags);
      assert.strictEqual(probe.ok, true, JSON.stringify(probe));
    });

    it('module folders inside --storePath: their grants dropped, the store\'s kept', () => {
      const {x} = layout();
      fs.mkdirSync(path.join(x, 'modules'));
      fs.mkdirSync(path.join(x, 'data'));
      const flags = hardened.permissionFlags({store: 'local', storePath: x, moduleDataPath: path.join(x, 'data'), modulePath: path.join(x, 'modules'), deviceConfigPath: tmp.mkdtemp('ch-nested88-'), debug: true}, INSTALL, x);
      assert.ok(reads(flags).includes(x) && writes(flags).includes(x), flags.join(' '));
      for (const inner of ['modules', 'data']) {
        assert.ok(!reads(flags).includes(path.join(x, inner)) && !writes(flags).includes(path.join(x, inner)), flags.join(' '));
      }
      const probe = hardened.probeGrants(flags);
      assert.strictEqual(probe.ok, true, JSON.stringify(probe));
    });

    it('a write inside a read stays: each kind on its own', () => {
      const {x} = layout();
      // (the module folder inside the working folder, which only the sqlite
      // database's folder grants, for read and write; the module data folder
      // elsewhere, so the module folder's write is inside a write grant too:
      // then a folder granted read only)
      fs.mkdirSync(path.join(x, 'modules'));
      const data = tmp.mkdtemp('ch-nested88-');
      const devices = tmp.mkdtemp('ch-nested88-');
      const flags = hardened.permissionFlags({modulePath: path.join(x, 'modules'), moduleDataPath: data, deviceConfigPath: devices, modulePolicy: path.join(devices, 'policy.json')}, INSTALL, x);
      // --modulePolicy: read only, inside the device config folder's read grant: dropped
      assert.ok(!reads(flags).includes(path.join(devices, 'policy.json')), flags.join(' '));
      // the install directory is granted read only; a write inside it is never dropped for it
      const inInstall = path.join(INSTALL, 'node_modules', '.cache-nested88');
      const flags2 = hardened.permissionFlags({modulePath: inInstall, moduleDataPath: data}, INSTALL, x);
      assert.ok(writes(flags2).includes(inInstall), flags2.join(' '));
      assert.ok(!reads(flags2).includes(inInstall), flags2.join(' '));
    });
  });

  // The key database's folder, granted write for SQLite's journals, is held
  // to the settings file's folder's refusals (sandbox 18), but its own row:
  // a start is refused when it is the home folder, the installation or
  // inside its code, a module folder, holds one of them or the store, or
  // holds a link; inside a module folder it is granted, as the settings
  // folder is (the database's files are refused to modules by the broker).
  describe('the key database\'s folder', () => {
    const fix = 'move the database (--authConfigPath) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store';
    let base;
    // base/{install, modules, data, store, keys}: a layout with a folder of
    // the database's own
    const layout = () => {
      base = tmp.mkdtemp('ch-nested88-');
      for (const d of ['install', 'modules', 'data', 'store', 'keys']) fs.mkdirSync(path.join(base, d));
      fs.writeFileSync(path.join(base, 'install', 'package.json'), JSON.stringify({name: 'countinghouse', files: ['framework.js', 'lib/']}));
      const options = {modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), store: 'local', storePath: path.join(base, 'store'),
        authProvider: 'sqlite', authConfigPath: path.join(base, 'keys', 'auth.sqlite3')};
      return {options, install: path.join(base, 'install')};
    };
    const folder = (options, install, db, home = path.join(base, 'no-home')) =>
      hardened.keyDatabaseFolder(Object.assign({}, options, db === undefined ? {} : {authConfigPath: db}), install, base, fs.realpathSync.native, {homedirs: () => [home]});
    const refusedAs = (r, said) => {
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(typeof(r.refusal) === 'string' && r.refusal.startsWith('--hardened: the key database\'s folder, '), JSON.stringify(r));
      assert.ok(r.refusal.includes(said) && r.refusal.endsWith(fix), JSON.stringify(r));
    };
    const dirLink = (target, p) => fs.symlinkSync(target, p, WIN ? 'junction' : 'dir');

    it('a folder of its own is granted, by its real path; none with another provider', () => {
      const {options, install} = layout();
      assert.deepStrictEqual(folder(options, install), {dir: fs.realpathSync.native(path.join(base, 'keys')), refusal: null});
      assert.deepStrictEqual(folder(Object.assign({}, options, {authProvider: 'file'}), install), {dir: null, refusal: null});
    });

    it('a first start: the module folder the start makes inside it refuses it; one that isn\'t there refuses, as it can\'t be checked', () => {
      const {options, install} = layout();
      // (prepareGrants makes the module folders before permissionFlags checks)
      const fresh = Object.assign({}, options, {modulePath: path.join(base, 'keys', 'modules')});
      hardened.prepareGrants(fresh, base);
      refusedAs(folder(fresh, install), 'holds the module folder (--modulePath)');
      const r = folder(Object.assign({}, options, {modulePath: path.join(base, 'later', 'modules')}), install);
      assert.ok(r.dir === null && typeof(r.refusal) === 'string' && r.refusal.startsWith('--hardened: the real path of the module folder (--modulePath) ('), JSON.stringify(r));
    });

    it('is refused as the home folder, the installation, inside its code, or a module folder', () => {
      const {options, install} = layout();
      refusedAs(folder(options, install, undefined, path.join(base, 'keys')), 'is your home folder');
      refusedAs(folder(options, install, path.join(install, 'auth.sqlite3')), 'is the countinghouse installation');
      fs.mkdirSync(path.join(install, 'lib', 'keys'), {recursive: true});
      refusedAs(folder(options, install, path.join(install, 'lib', 'keys', 'auth.sqlite3')), 'is inside the countinghouse installation\'s code');
      refusedAs(folder(options, install, path.join(base, 'data', 'auth.sqlite3')), 'is the module data folder (--moduleDataPath)');
      refusedAs(folder(options, install, path.join(base, 'modules', 'auth.sqlite3')), 'is the module folder (--modulePath)');
    });

    it('is refused when it holds the installation, a module folder, the store, or a link', () => {
      const {options, install} = layout();
      // (base holds them all: the installation is said first)
      refusedAs(folder(options, install, path.join(base, 'auth.sqlite3')), 'holds the countinghouse installation');
      fs.mkdirSync(path.join(base, 'keys', 'store'));
      refusedAs(folder(Object.assign({}, options, {storePath: path.join(base, 'keys', 'store')}), install), 'holds the store (--storePath)');
      fs.rmdirSync(path.join(base, 'keys', 'store'));
      dirLink(path.join(base, 'data'), path.join(base, 'keys', 'l'));
      refusedAs(folder(options, install), 'holds a link');
    });

    it('named through a link: granted by its real path, never the link, and the database handed over by that path', () => {
      const {options, install} = layout();
      dirLink(path.join(base, 'keys'), path.join(base, 'keys-link'));
      const real = fs.realpathSync.native(path.join(base, 'keys'));
      const out = {};
      const flags = hardened.permissionFlags(Object.assign({}, options, {authConfigPath: path.join(base, 'keys-link', 'auth.sqlite3')}), install, base, undefined, out);
      // (on Windows nothing is handed over and the store is refused under
      // --hardened: the grant stays as given)
      const granted = WIN ? path.join(base, 'keys-link') : real;
      // (a grant by the link's name would follow it wherever it pointed later)
      for (const list of [reads(flags), writes(flags)]) {
        assert.ok(list.includes(granted) && (WIN || !list.includes(path.join(base, 'keys-link'))), flags.join(' '));
      }
      assert.strictEqual(out.keyDatabase, WIN ? undefined : path.join(real, 'auth.sqlite3'));
    });

    (WIN ? it : it.skip)('on Windows, under the grants --hardened gives, the server refuses the store first: its access list can\'t be read', () => {
      layout();
      const db = path.join(base, 'keys', 'auth.sqlite3');
      fs.writeFileSync(db, '');
      // (the grant as given there: nothing is handed over on Windows)
      const flags = hardened.permissionFlags({modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), authProvider: 'sqlite', authConfigPath: db}, INSTALL, base);
      assert.ok(writes(flags).includes(path.join(base, 'keys')), flags.join(' '));
      const r = require('child_process').spawnSync(process.execPath, flags.concat(['-e',
        `process.stdout.write(String(require(${JSON.stringify(path.join(INSTALL, 'lib', 'auth', 'private-store'))}).preparedStore(${JSON.stringify(db)}, 'the sqlite auth database')))`]),
      {encoding: 'utf8', timeout: 20000});
      assert.match(r.stdout, /permissions cannot be checked under --hardened on Windows/, `${r.stdout}\n${r.stderr}`);
    });

    it('inside a module folder it is granted, as the settings file\'s folder is', () => {
      const {options, install} = layout();
      fs.mkdirSync(path.join(base, 'data', 'own'));
      assert.deepStrictEqual(folder(options, install, path.join(base, 'data', 'own', 'auth.sqlite3')),
        {dir: fs.realpathSync.native(path.join(base, 'data', 'own')), refusal: null});
    });

    it('a folder that isn\'t there refuses the start: it can\'t be checked', () => {
      const {options, install} = layout();
      const r = folder(options, install, path.join(base, 'none', 'auth.sqlite3'));
      assert.strictEqual(r.dir, null, JSON.stringify(r));
      assert.ok(typeof(r.refusal) === 'string' && r.refusal.startsWith('--hardened: the real path of the key database\'s folder (') &&
        r.refusal.endsWith('so the key database\'s folder can\'t be checked before it is granted write: the start is refused'), JSON.stringify(r));
    });

    (WIN ? it.skip : it)('the default database, started from the installation or the home folder: the start is refused, never granted write there', () => {
      layout();
      // (the home folder only when it is there to start from)
      for (const cwd of [INSTALL].concat(fs.existsSync(HOME) ? [HOME] : [])) {
        let thrown = null;
        try { hardened.permissionFlags({modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'),
          authProvider: 'sqlite'}, INSTALL, cwd); } catch (e) { thrown = e; }
        assert.ok(thrown != null && typeof(thrown.refusal) === 'string' && thrown.refusal.startsWith('--hardened: the key database\'s folder, ') &&
          thrown.refusal.endsWith(fix), `${cwd}: ${thrown == null ? 'granted' : thrown.message}`);
      }
    });
  });

  tmp.hooks();
});
