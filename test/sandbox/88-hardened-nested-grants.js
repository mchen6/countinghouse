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
// -- --modulePath inside --moduleDataPath, and module folders inside
// --storePath -- whose flags now pass the launcher's probe on this Node;
// and the grants kept that a name nests (a link leading out, a real path
// that can't be read, a name differing only by case on Windows) given after
// the folder holding them, the deepest last.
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
  // (COUNTINGHOUSE_API_KEY unset while these rows run, so the runner's own
  // shell can't change them; restored after)
  let envKey;
  before(() => { envKey = process.env.COUNTINGHOUSE_API_KEY; delete process.env.COUNTINGHOUSE_API_KEY; });
  after(() => { if (envKey !== undefined) process.env.COUNTINGHOUSE_API_KEY = envKey; });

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

    it('a module folder, data folder and store given through links: each granted by its real path too, read and write, and the probe passes', () => {
      const {x} = layout();
      const real = {};
      const options = {store: 'local', deviceConfigPath: tmp.mkdtemp('ch-nested88-'), debug: true};
      for (const [key, name] of [['modulePath', 'modules'], ['moduleDataPath', 'data'], ['storePath', 'store']]) {
        real[key] = fs.realpathSync.native(tmp.mkdtemp('ch-nested88-'));
        fs.symlinkSync(real[key], path.join(x, name));
        options[key] = path.join(x, name);
      }
      const flags = hardened.permissionFlags(options, INSTALL, x);
      for (const key of Object.keys(real)) {
        for (const list of [reads(flags), writes(flags)]) {
          assert.ok(list.includes(options[key]) && list.includes(real[key]), `${key}: ${flags.join(' ')}`);
        }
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
      // (the module folder and the module data folder apart, neither inside
      // the other's grant; then a folder granted read only)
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

  tmp.hooks();
});
