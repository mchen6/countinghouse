// Issue #40, round 7: #151's write guards (lib/fs-broker/denied.js) with the
// host's path rules. AncestorGuard refuses writes to every directory above
// the pin records, the identity secret and the module's manifest; DeniedTree
// refuses writes into the pin records' directory (.pins/). On Windows both
// split with path.win32 and compare with the same key as DeniedSet ("/" and
// "\" one separator; case, trailing dots and spaces, and a ":stream" suffix
// folded), so a case variant of an ancestor or of .pins is refused too. On
// every OS both resolve real paths with the host's realpath.
// Server-free; the win32 rules run on every OS.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {DeniedSet, DeniedTree, TopLevelNames, AncestorGuard, hostRules} = require('../../lib/fs-broker/denied');
const {installSecretOf} = require('../../lib/fs-broker/index');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {virtualFormFor} = require('../../lib/fs-broker/roots');
const tmp = require('../helpers/test-tmp');

const SECRET = 'C:\\ch\\moddata\\.identity-secret';
const PINS = 'C:\\ch\\moddata\\.pins';

describe('stdio 09: the write guards with the host\'s path rules (issue #40, round 7)', () => {
  describe('win32', () => {
    it('AncestorGuard: every directory above, in any case, separator or trailing-dot spelling', async () => {
      const g = new AncestorGuard([SECRET], {platform: 'win32'});
      for (const v of ['C:\\ch\\moddata', 'C:\\CH\\MODDATA', 'c:/ch/moddata', 'C:\\ch\\moddata. ', 'C:\\ch', 'c:\\Ch\\', 'C:\\']) {
        assert.strictEqual(await g.matches(v), true, v);
      }
      for (const v of ['C:\\ch\\moddata\\sub', 'C:\\chx', 'D:\\ch\\moddata', SECRET]) assert.strictEqual(await g.matches(v), false, v);
    });

    it('DeniedTree: .pins and anything under it, in any case or separator', async () => {
      const t = new DeniedTree(PINS, {platform: 'win32'});
      for (const v of ['c:/ch/moddata/.PINS/x.json', 'C:\\ch\\moddata\\.pins', 'C:\\CH\\MODDATA\\.Pins\\a\\b.json', 'C:\\ch\\moddata\\.pins.\\x']) {
        assert.strictEqual(await t.matches(v), true, v);
      }
      for (const v of ['C:\\ch\\moddata\\.pinsx\\a', 'C:\\ch\\moddata', 'D:\\ch\\moddata\\.pins\\x']) assert.strictEqual(await t.matches(v), false, v);
    });

    it('the broker, audit: renaming C:\\CH\\MODDATA and writing c:/ch/moddata/.PINS/x.json are EACCES', async () => {
      const base = tmp.mkdtemp('ch-guard-');
      try {
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
        Object.values(dirs).forEach((x) => fs.mkdirSync(x));
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: [], platform: 'win32'});
        await ns.prepare();
        const broker = new FsBroker({name: 'm', mode: 'audit', namespace: ns, cwd: '/app', pinsDir: PINS,
          denied: new DeniedSet([SECRET], {platform: 'win32'})});
        const form = virtualFormFor('win32');
        try {
          await assert.rejects(broker.handle('rename', [form('C:\\CH\\MODDATA'), '/data/x']), {code: 'EACCES'});
          await assert.rejects(broker.handle('open', [form('c:/ch/moddata/.PINS/x.json'), 'w', 0o644]), {code: 'EACCES'});
          assert.deepStrictEqual(fs.readdirSync(dirs.data), []);
        } finally {
          await broker.closeAll();
        }
      } finally {
        tmp.remove(base);
      }
    });
  });

  describe('every OS: real paths through the host\'s realpath', () => {
    // B-j1: the server id is guarded as the secret is, its directories
    // included (lib/fs-broker/denied.js OWN_FILES): a module with a writable
    // declared directory above it cannot rename one away and back
    it('the server id in a declared rw directory: the file and every directory above it are EACCES to rename; a write and a hard link to it too', async () => {
      const base = tmp.mkdtemp('ch-guard-');
      try {
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
        Object.values(dirs).forEach((x) => fs.mkdirSync(x));
        const own = path.join(dirs.decl, 'srv', 'data');
        fs.mkdirSync(own, {recursive: true});
        const serverId = path.join(own, '.server-id');
        fs.writeFileSync(serverId, '0123456789abcdef', {mode: 0o600});
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [{path: dirs.decl, access: 'rw'}], protectedPaths: []});
        await ns.prepare();
        const broker = new FsBroker({name: 'm', mode: 'audit', namespace: ns, cwd: '/app', denied: new DeniedSet([serverId])});
        try {
          await assert.rejects(broker.handle('rename', [own, path.join(dirs.decl, 'moved')]), {code: 'EACCES'});
          await assert.rejects(broker.handle('rename', [path.join(dirs.decl, 'srv'), path.join(dirs.decl, 'moved2')]), {code: 'EACCES'});
          await assert.rejects(broker.handle('rename', [serverId, path.join(dirs.decl, 'id')]), {code: 'EACCES'});
          await assert.rejects(broker.handle('writeFile', [serverId, 'ffffffffffffffff']), {code: 'EACCES'});
          await assert.rejects(broker.handle('link', [serverId, path.join(dirs.decl, 'hard')]), {code: 'EACCES'});
          assert.strictEqual(fs.readFileSync(serverId, 'utf8'), '0123456789abcdef');
          assert.deepStrictEqual(fs.readdirSync(dirs.decl), ['srv']);
        } finally {
          await broker.closeAll();
        }
      } finally {
        tmp.remove(base);
      }
    });

    it('a guard named through a symlinked parent matches the real directories', async function() {
      const base = tmp.mkdtemp('ch-guard-');
      try {
        const real = path.join(base, 'real');
        const link = path.join(base, 'link');
        fs.mkdirSync(path.join(real, '.pins'), {recursive: true});
        try { fs.symlinkSync(real, link, 'dir'); } catch (e) { if (e.code === 'EPERM') this.skip(); throw e; }
        const g = new AncestorGuard([path.join(link, '.identity-secret')]);
        assert.strictEqual(await g.matches(real), true, 'the real parent');
        const t = new DeniedTree(path.join(link, '.pins'));
        assert.strictEqual(await t.matches(path.join(real, '.pins', 'x.json')), true, 'under the real .pins');
      } finally {
        tmp.remove(base);
      }
    });

    it('POSIX: "\\" part of a name', async function() {
      if (process.platform === 'win32') this.skip();
      const t = new DeniedTree('/srv/ch/.pins', {platform: 'linux'});
      assert.strictEqual(await t.matches('/srv/ch/.pins/x'), true);
      assert.strictEqual(await t.matches('/srv/ch/.pins\\x'), false);
    });
  });

  // A protected place by another spelling of its names: by text on every
  // host (another case or form, by the folded key), and, where a lookup on
  // its way folds, by (dev, ino) -- a made-up
  // volume here, whose folders fold a name as it likes
  describe('every host: a protected place by another spelling of its names', () => {
    const LINUX = {platform: 'linux'};
    // (a host where no name is there, for the rows read by their text
    // alone: no lookup reaches the machine's own folders)
    const gone = () => Promise.reject(Object.assign(new Error('ENOENT'), {code: 'ENOENT'}));
    const TEXT = Object.assign({hostFs: {realpath: gone, stat: gone, lstat: gone}}, LINUX);
    it('by text: the pin records, the folders above the protected files, a protected file not there yet', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const t = new DeniedTree('/srv/ch/.pins', TEXT);
      for (const v of ['/srv/ch/.pins/x', '/srv/ch/.PINS/x', '/srv/CH/.Pins/', '/srv/ch/.pi\u00adns/x', '/srv/\uff43h/.pins/x']) assert.strictEqual(await t.matches(v), true, v);
      for (const v of ['/srv/ch/.pinsx/a', '/srv/chx/.pins', '/srv/ch']) assert.strictEqual(await t.matches(v), false, v);
      const g = new AncestorGuard(['/srv/ch/moddata/.identity-secret'], TEXT);
      for (const v of ['/srv/ch/moddata', '/srv/ch/MODDATA', '/SRV', '/srv/c\u200bh']) assert.strictEqual(await g.matches(v), true, v);
      for (const v of ['/srv/ch/moddata/sub', '/srv/chx']) assert.strictEqual(await g.matches(v), false, v);
      const d = new DeniedSet(['/srv/ch/moddata/.identity-secret'], TEXT);
      for (const v of ['/srv/ch/moddata/.identity-secret', '/srv/ch/moddata/.IDENTITY-SECRET', '/srv/ch/ModData/.Identity-Secret']) assert.strictEqual(await d.matches(v), true, v);
      assert.strictEqual(await d.matches('/srv/ch/moddata/.identity-secrets'), false);
    });

    it('by text: the install\'s auth.json in another case or form', async () => {
      const base = tmp.mkdtemp('ch-guard-');
      try {
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), inst: path.join(base, 'inst')};
        Object.values(dirs).forEach((x) => fs.mkdirSync(x));
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
        await ns.prepare();
        const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/app', installSecrets: dirs.inst, deniedTrees: []});
        try {
          for (const n of ['auth.json', 'AUTH.JSON', 'Auth.Json', '\uff41uth.json', 'au\u00adth.json']) assert.strictEqual(await broker.inDeniedTree(path.join(dirs.inst, n)), true, n);
          for (const n of ['auth.jsonx', 'other.json']) assert.strictEqual(await broker.inDeniedTree(path.join(dirs.inst, n)), false, n);
          // (by the Windows rules: a name Windows trims to auth.json, the key
          // folded on either side of the trim)
          const {protectKey: winKey} = hostRules({platform: 'win32'});
          for (const n of ['auth.json.', 'auth.json\u200b.', 'auth.json.\u200b', 'auth.json \u200b']) assert.strictEqual(winKey(`C:\\inst\\${n}`), winKey('C:\\inst\\auth.json'), n);
        } finally {
          await broker.closeAll();
        }
      } finally {
        tmp.remove(base);
      }
    });

    it('a data folder the install\'s dot-folder rule refuses is refused at start, by the same key', () => {
      const inst = process.platform === 'win32' ? 'C:\\inst' : '/inst';
      const at = (...n) => path.join(inst, ...n);
      for (const first of ['.cache', '\u00ad.cache', '\uff0ecache', 'auth.json', 'AUTH.JSON', '...']) {
        assert.ok(installSecretOf(at(first, 'data'), at(first, 'data'), inst) != null, JSON.stringify(first));
      }
      for (const first of ['cache', 'auth.jsonx']) assert.strictEqual(installSecretOf(at(first, 'data'), at(first, 'data'), inst), null, first);
      assert.strictEqual(installSecretOf(path.join(path.sep, 'elsewhere', 'data'), path.join(path.sep, 'elsewhere', 'data'), inst), null, 'outside the install');
    });

    it('by text: a name spelled with the Kelvin sign for K, or the capital sharp s for SS, or the capital theta symbol', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      // (\u212a, the Kelvin sign: "K" by its canonical form; \u1e9e, the
      // capital sharp s, and \u03f4, the capital theta symbol: each its own
      // capital, but "ss" and "\u03b8" in lower case, as Unicode's case
      // folding takes them)
      const t = new DeniedTree('/srv/ch/keep/.pins', TEXT);
      for (const v of ['/srv/ch/\u212aeep/.pins/x', '/srv/ch/KEEP/.pins/x']) assert.strictEqual(await t.matches(v), true, v);
      const ss = new DeniedTree('/srv/ch/moss/.pins', TEXT);
      for (const v of ['/srv/ch/mo\u1e9e/.pins/x', '/srv/ch/MOSS/.pins/x']) assert.strictEqual(await ss.matches(v), true, v);
      const th = new DeniedTree('/srv/ch/\u03b8/.pins', TEXT);
      assert.strictEqual(await th.matches('/srv/ch/\u03f4/.pins/x'), true);
      const g = new AncestorGuard(['/srv/ch/keys/.identity-secret'], TEXT);
      assert.strictEqual(await g.matches('/srv/ch/\u212aeys'), true);
      const d = new DeniedSet(['/srv/ch/keys/.identity-secret'], TEXT);
      assert.strictEqual(await d.matches('/srv/ch/\u212aeys/.identity-secret'), true);
      assert.strictEqual(await d.matches('/srv/ch/\u212aeyz/.identity-secret'), false);
    });

    // (a made-up volume: each folder a (dev, ino), found by its names as
    // fold takes them; every look counted; refuse(p): the error code a look
    // at p fails with -- true for EIO -- or false)
    function volume(folders, fold, refuse = () => false) {
      const ids = new Map();
      const keyOf = (p) => p.split('/').map(fold).join('/');
      let next = 1n;
      for (const f of folders) {
        let at = '';
        for (const n of f.split('/').filter((x) => x !== '')) {
          at += `/${n}`;
          if (!ids.has(keyOf(at))) ids.set(keyOf(at), next++);
        }
      }
      const calls = [];
      const look = (p) => {
        const refused = refuse(p);
        if (refused) throw Object.assign(new Error(`${refused === true ? 'EIO' : refused}: ${p}`), {code: refused === true ? 'EIO' : refused});
        const ino = ids.get(keyOf(p));
        if (ino == null) throw Object.assign(new Error(`ENOENT: ${p}`), {code: 'ENOENT'});
        return {dev: 7n, ino, isDirectory: () => true, isSymbolicLink: () => false};
      };
      return {calls, hostFs: {
        realpath: async (p) => { calls.push(p); look(p); return p; },
        stat: async (p) => { calls.push(p); return look(p); },
        lstat: async (p) => { calls.push(p); return look(p); }}};
    }
    const FOLDERS = ['/srv/ch/store/.pins', '/srv/ch/moddata'];
    // (a volume's own table: one this key doesn't make, "\u00f8" taken as "o")
    const ownTable = (n) => n.toLowerCase().replace(/\u00f8/g, 'o');

    it('by identity, where a lookup on the way folds: a spelling the volume takes as the same folder', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const v = volume(FOLDERS, ownTable);
      const t = new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: v.hostFs}, LINUX));
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/.pins/x.json'), true);
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/x.json'), false);
      const g = new AncestorGuard(['/srv/ch/moddata/.identity-secret'], Object.assign({hostFs: v.hostFs}, LINUX));
      assert.strictEqual(await g.matches('/srv/ch/m\u00f8ddata'), true);
      assert.strictEqual(await g.matches('/srv/ch/st\u00f8re'), false);
    });

    it('where no lookup on the way folds: the identity compare makes no look', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const v = volume(FOLDERS, (n) => n);
      // (a clock that stays put: no refresh past the first)
      const now = () => 1e6;
      const t = new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: v.hostFs, now}, LINUX));
      const g = new AncestorGuard(['/srv/ch/moddata/.identity-secret'], Object.assign({hostFs: v.hostFs, now}, LINUX));
      assert.strictEqual(await t.matches('/srv/ch/store/.pins/x'), true);
      assert.strictEqual(await g.matches('/srv/ch/moddata'), true);
      v.calls.length = 0;
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/.pins/x'), false);
      assert.strictEqual(await t.matches('/srv/ch/other/x'), false);
      assert.strictEqual(await g.matches('/srv/ch/m\u00f8ddata'), false);
      assert.deepStrictEqual(v.calls, []);
    });

    it('a look that can\'t tell whether a lookup folds is taken as folding', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      // (each name in another case refused with EIO)
      const v = volume(FOLDERS, ownTable, (p) => /[A-Z]/.test(p));
      const t = new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: v.hostFs}, LINUX));
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/.pins/x.json'), true);
      const g = new AncestorGuard(['/srv/ch/moddata/.identity-secret'], Object.assign({hostFs: v.hostFs}, LINUX));
      assert.strictEqual(await g.matches('/srv/ch/m\u00f8ddata'), true);
    });

    it('a look at a location\'s folder that fails is taken as the protected folder, unless the permission model refuses the look', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const now = () => 1e6;
      const at = (refuse) => {
        const v = volume(FOLDERS, ownTable, refuse);
        return new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: v.hostFs, now}, LINUX));
      };
      const there = '/srv/ch/st\u00f8re/.pins';
      const loc = `${there}/x.json`;
      assert.strictEqual(await at((p) => p === there).matches(loc), true, 'EIO');
      assert.strictEqual(await at((p) => p === there && 'EMFILE').matches(loc), true, 'EMFILE');
      assert.strictEqual(await at((p) => p === there && 'ERR_ACCESS_DENIED').matches(loc), false, 'refused');
      assert.strictEqual(await at((p) => p === there && 'ENOENT').matches(loc), false, 'not there');
      const v = volume(FOLDERS, ownTable, (p) => p === '/srv/ch/m\u00f8ddata' && 'EIO');
      const g = new AncestorGuard(['/srv/ch/moddata/.identity-secret'], Object.assign({hostFs: v.hostFs, now}, LINUX));
      assert.strictEqual(await g.matches('/srv/ch/m\u00f8ddata'), true, 'EIO above a protected file');
      // (a protected folder shallower than a write the model grants: the
      // folders above that grant, the location's at the folder's depth
      // among them, refuse a look, and the write is not in the folder)
      const granted = volume(['/srv/store', '/home/u/mods'], ownTable, (p) => (p === '/home' || p === '/home/u') && 'ERR_ACCESS_DENIED');
      const shallow = new DeniedTree('/srv/store', Object.assign({hostFs: granted.hostFs, now}, LINUX));
      assert.strictEqual(await shallow.matches('/home/u/mods/m/x'), false, 'a write below a deeper grant');
      assert.strictEqual(await shallow.matches('/srv/st\u00f8re/x'), true, 'the folder by another spelling');
    });

    it('a look on a protected folder\'s way that fails refuses the next write, unless the permission model refuses it, where the folders below are still looked at', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const failing = volume(FOLDERS, ownTable, (p) => p === '/srv/ch');
      await assert.rejects(new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: failing.hostFs}, LINUX)).matches('/srv/other/x'), {code: 'EIO'});
      await assert.rejects(new AncestorGuard(['/srv/ch/moddata/.identity-secret'], Object.assign({hostFs: failing.hostFs}, LINUX)).matches('/srv/other'), {code: 'EIO'});
      // (the folders above a grant: the model refuses a look at them)
      const above = volume(FOLDERS, ownTable, (p) => (p === '/srv' || p === '/srv/ch') && 'ERR_ACCESS_DENIED');
      const t = new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: above.hostFs}, LINUX));
      assert.strictEqual(await t.matches('/srv/other/x'), false);
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/.pins/x.json'), true);
      assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/x.json'), false);
    });

    it('a protected folder not there yet, by another spelling of the folder above it', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      // (no .pins yet: the store is the deepest folder there)
      const v = volume(['/srv/ch/store', '/srv/ch/moddata'], ownTable);
      const t = new DeniedTree('/srv/ch/store/.pins', Object.assign({hostFs: v.hostFs}, LINUX));
      for (const loc of ['/srv/ch/st\u00f8re/.pins', '/srv/ch/st\u00f8re/.PINS/x.json', '/srv/ch/ST\u00d8RE/.Pins/a/b']) assert.strictEqual(await t.matches(loc), true, loc);
      for (const loc of ['/srv/ch/st\u00f8re', '/srv/ch/st\u00f8re/.pinsx', '/srv/ch/st\u00f8re/other/.pins']) assert.strictEqual(await t.matches(loc), false, loc);
    });

    it('protected folders at one depth: one look per call', async function() {
      // (POSIX paths, by POSIX rules: the Windows rules' rows are above)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/srv/ch/a', '/srv/ch/b', '/srv/ch/c', '/srv/ch/store'], ownTable);
      const now = () => 1e6;
      const trees = ['/srv/ch/a', '/srv/ch/b', '/srv/ch/c'].map((d) => new DeniedTree(d, Object.assign({hostFs: v.hostFs, now}, LINUX)));
      for (const t of trees) await t.refresh();
      v.calls.length = 0;
      // (one call's checks, as the broker makes them: one memo for the call)
      const memo = new Map();
      for (const t of trees) assert.strictEqual(await t.matches('/srv/ch/st\u00f8re/x', memo), false);
      assert.deepStrictEqual(v.calls, ['/srv/ch/st\u00f8re']);
    });

    for (const mode of ['enforce', 'audit']) {
      it(`${mode}: a write into the pin records spelled in another case is refused and said`, async () => {
        const base = tmp.mkdtemp('ch-guard-');
        try {
          const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
          Object.values(dirs).forEach((x) => fs.mkdirSync(x));
          const pins = path.join(dirs.data, 'store', '.pins');
          fs.mkdirSync(pins, {recursive: true});
          // (the records in another case: the same folder where the volume
          // folds names, another one where it doesn't)
          const other = path.join(dirs.data, 'STORE', '.PINS');
          fs.mkdirSync(other, {recursive: true});
          const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
          await ns.prepare();
          const said = [];
          const broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', pinsDir: pins, report: (rule, target) => said.push(`${rule} ${target}`)});
          try {
            await assert.rejects(broker.handle('mkdir', ['/data/STORE/.PINS/y', {recursive: true}]), {code: 'EACCES'});
            await assert.rejects(broker.handle('writeFile', ['/data/STORE/.PINS/z.json', '{}']), {code: 'EACCES'});
            await assert.rejects(broker.handle('mkdtemp', ['/data/STORE/.PINS/t']), {code: 'EACCES'});
            assert.deepStrictEqual(fs.readdirSync(pins), []);
            assert.deepStrictEqual(fs.readdirSync(other), []);
            assert.ok(said.length > 0 && said.every((x) => x.startsWith('denied ')), said.join(' | '));
          } finally {
            await broker.closeAll();
          }
        } finally {
          tmp.remove(base);
        }
      });
    }
  });
});

// The protected places' checks where the answer must not depend on the host:
// an outside path under enforce judged by its text alone, and a path past
// 32,767 UTF-16 units or a name past 255 refused by its text; the looks on
// the protected ways shared between one broker's checks; a check that fails
// answered as a refusal; and the identity compares, the Windows rules'
// among them.
describe('stdio 09: the protected places\' checks, by text where the answer must not depend on the host', () => {
  const LINUX = {platform: 'linux'};
  const W = {platform: 'win32'};
  // (a made-up volume whose folders fold a name as `fold` says: each call
  // said by its kind and path; `refuse` fails a look at a path with a code)
  function volume(folders, fold, refuse = () => false, pathMod = path.posix) {
    const ids = new Map();
    const keyOf = (p) => p.split(/[\\/]/).map(fold).join('/');
    let next = 1n;
    for (const f of folders) {
      const root = pathMod.parse(f).root;
      let at = root;
      for (const n of f.slice(root.length).split(/[\\/]/).filter((x) => x !== '')) {
        at = pathMod.join(at, n);
        if (!ids.has(keyOf(at))) ids.set(keyOf(at), next++);
      }
    }
    const calls = [];
    const look = (p) => {
      const code = refuse(p);
      if (code) throw Object.assign(new Error(`${code}: ${p}`), {code, errno: -1});
      const ino = ids.get(keyOf(p));
      if (ino == null) throw Object.assign(new Error(`ENOENT: ${p}`), {code: 'ENOENT'});
      return {dev: 7n, ino, isDirectory: () => true, isSymbolicLink: () => false};
    };
    return {calls, hostFs: {
      realpath: async (p) => { calls.push(`realpath ${p}`); look(p); return p; },
      stat: async (p) => { calls.push(`stat ${p}`); return look(p); },
      lstat: async (p) => { calls.push(`lstat ${p}`); return look(p); }}};
  }
  // (a volume's own table: one the text key doesn't make, "\u00f8" taken as "o")
  const ownTable = (n) => n.toLowerCase().replace(/\u00f8/g, 'o');
  const lstats = (v) => v.calls.filter((c) => c.startsWith('lstat '));

  // A broker over made-up folders whose protected places' checks look at the
  // volume v, on a clock that stays put once they have looked.
  async function withBroker(mode, trees, v, body) {
    const base = tmp.mkdtemp('ch-guard-');
    try {
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
      Object.values(dirs).forEach((x) => fs.mkdirSync(x));
      fs.mkdirSync(path.join(dirs.data, 'a'));
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
      await ns.prepare();
      const said = [];
      const broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', deniedTrees: trees, report: (rule, target) => said.push(`${rule} ${target}`)});
      const guards = [].concat(broker.deniedTrees || [], broker.ancestors != null ? [broker.ancestors] : []);
      for (const g of guards) Object.assign(g.rules, {hostFs: v.hostFs, now: () => 1e6});
      try {
        await body({broker, said, guards});
      } finally {
        await broker.closeAll();
      }
    } finally {
      tmp.remove(base);
    }
  }
  const answer = (p) => p.then(() => null, (e) => e);

  // The broker's own calls on the host (checked-fs), each with its path
  // arguments, while `body` runs.
  async function hostCallsDuring(body) {
    const cfs = require('../../lib/fs-broker/checked-fs');
    const calls = [];
    const saved = {};
    for (const [k, f] of Object.entries(cfs)) {
      if (typeof(f) !== 'function') continue;
      saved[k] = f;
      cfs[k] = function(...a) {
        calls.push([k].concat(a.filter((x) => typeof(x) === 'string' || Buffer.isBuffer(x)).map(String)));
        return f.apply(this, a);
      };
    }
    try {
      await body();
    } finally {
      Object.assign(cfs, saved);
    }
    return calls;
  }

  it('enforce: an outside path by another spelling of a protected folder is answered by its text alone, the same whatever a look there would find, and is never looked at', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const there = '/chq/ch/st\u00f8re/.pins';
    for (const failed of [false, 'EACCES', 'ELOOP', 'EIO', 'ENOENT']) {
      const v = volume(['/chq/ch/store/.pins'], ownTable, (p) => p === there && failed);
      await withBroker('enforce', ['/chq/ch/store/.pins'], v, async ({broker, said, guards}) => {
        for (const g of guards) await g.refresh();
        assert.ok(lstats(v).length > 0, 'the protected way looked at, at refresh');
        assert.ok(guards[0].fold.ident != null, 'a lookup on the way folds');
        v.calls.length = 0;
        for (const [op, args] of [['stat', [`${there}/x.json`]], ['readFile', [`${there}/x.json`]], ['writeFile', [`${there}/x.json`, '{}']],
          ['mkdir', [there]], ['mkdir', ['/chq/ch/st\u00f8re']]]) {
          const e = await answer(broker.handle(op, args));
          assert.strictEqual(e && e.code, 'ENOENT', `${failed} ${op} ${args[0]}: ${e && e.code}`);
        }
        assert.deepStrictEqual(v.calls, [], `${failed}: no look at the module's path`);
        assert.ok(said.length > 0 && said.every((x) => !x.startsWith('denied ')), `${failed}: ${said.join(' | ')}`);
      });
    }
  });

  it('audit: an outside read by another spelling of a protected folder is refused by the folder\'s identity', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const v = volume(['/chq/ch/store/.pins'], ownTable);
    await withBroker('audit', ['/chq/ch/store/.pins'], v, async ({broker, said}) => {
      const e = await answer(broker.handle('stat', ['/chq/ch/st\u00f8re/.pins/x.json']));
      assert.strictEqual(e && e.code, 'EACCES');
      assert.ok(said.includes('denied /chq/ch/st\u00f8re/.pins/x.json'), said.join(' | '));
    });
  });

  for (const mode of ['enforce', 'audit']) {
    it(`${mode}: a look on a protected folder's own way that fails refuses the call as any refusal`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable, (p) => p === '/chq/ch' && 'EIO');
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said}) => {
        const e = await answer(broker.handle('stat', ['/elsewhere/x']));
        assert.strictEqual(e && e.code, 'EACCES', String(e));
        assert.ok(!String(e.message).includes('/chq'), e.message);
        assert.ok(said.includes('denied /elsewhere/x'), said.join(' | '));
      });
    });

    it(`${mode}: a check that fails on the runtime's side refuses the call as any refusal, tells the operator the error alone, and the next call is answered`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      let broken = true;
      const lstat = v.hostFs.lstat;
      v.hostFs.lstat = async (p, ...rest) => {
        if (broken && p === '/chq/ch') throw new TypeError('a check went wrong');
        return lstat(p, ...rest);
      };
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said}) => {
        const e = await answer(broker.handle('stat', ['/elsewhere/x']));
        assert.strictEqual(e && e.code, 'EACCES', String(e));
        assert.ok(!String(e.message).includes('TypeError') && !String(e.message).includes('went wrong'), e.message);
        assert.ok(said.includes('denied /elsewhere/x'), said.join(' | '));
        const told = said.filter((l) => l.startsWith('check-failed '));
        assert.deepStrictEqual(told, ['check-failed TypeError: a check went wrong']);
        assert.ok(!told[0].includes('/elsewhere'), 'no path the module gave');
        // (the look that failed is kept by no one: the next call looks again)
        broken = false;
        v.calls.length = 0;
        const next = await answer(broker.handle('stat', ['/elsewhere/x']));
        assert.strictEqual(next && next.code, 'ENOENT', String(next));
        assert.ok(lstats(v).includes('lstat /chq/ch'), v.calls.join(' | '));
      });
    });

    it(`${mode}: a check that fails in a recursive listing refuses the listing, and leaves no entry out`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said}) => {
        const t = broker.deniedTrees[0];
        const matches = t.matches.bind(t);
        t.matches = async (p, ...rest) => {
          if (p.endsWith(`${path.sep}a`)) throw Object.assign(new Error('EIO: a look'), {code: 'EIO', errno: -5});
          return matches(p, ...rest);
        };
        const e = await answer(broker.handle('readdir', ['/data', {recursive: true}]));
        assert.strictEqual(e && e.code, 'EACCES', String(e));
        assert.ok(said.includes('denied /data'), said.join(' | '));
      });
    });

    it(`${mode}: a recursive listing's checks look at each place once per folder`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const base = tmp.mkdtemp('ch-walk-');
      try {
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
        Object.values(dirs).forEach((x) => fs.mkdirSync(x));
        const tree = path.join(base, 'home', 'store', '.pins');
        // (the protected folder by another spelling, which only a look tells)
        const other = path.join(base, 'home', 'støre', '.pins');
        fs.mkdirSync(other, {recursive: true});
        fs.mkdirSync(path.join(dirs.data, 'l'));
        for (let i = 0; i < 6; i++) {
          fs.writeFileSync(path.join(other, `x${i}`), '');
          fs.symlinkSync(path.join(other, `x${i}`), path.join(dirs.data, 'l', `x${i}`));
        }
        const v = volume([tree], ownTable);
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: []});
        await ns.prepare();
        const broker = new FsBroker({name: 'm', mode, namespace: ns, cwd: '/', deniedTrees: [tree], report: () => {}});
        const guards = [].concat(broker.deniedTrees || [], broker.ancestors != null ? [broker.ancestors] : []);
        for (const g of guards) Object.assign(g.rules, {hostFs: v.hostFs, now: () => 1e6});
        try {
          for (const g of guards) await g.refresh();
          v.calls.length = 0;
          const listed = await broker.handle('readdir', ['/data', {recursive: true}]);
          assert.ok(Array.isArray(listed) && listed.includes('l'), String(listed));
          const looks = lstats(v).filter((l) => l === `lstat ${other}`);
          assert.ok(looks.length >= 1, 'the folder where the links lead is looked at');
          assert.strictEqual(looks.length, 1, `looked at ${looks.length} times for one folder`);
        } finally {
          await broker.closeAll();
        }
      } finally {
        tmp.remove(base);
      }
    });

    it(`${mode}: a path refused as too long is answered with its text cut to a fixed length`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const long = `/data/${`${'d'.repeat(250)}/`.repeat(400)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
        for (const [op, args] of [['stat', [long]], ['rename', ['/data/a', long]], ['copyFile', ['/data/a', long]], ['symlink', [long, '/data/l']]]) {
          const e = await answer(broker.handle(op, args));
          assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${op}: ${e && e.code}`);
          for (const k of ['path', 'dest']) if (e[k] != null) assert.ok(e[k].length <= 4096, `${op} ${k}: ${e[k].length}`);
          assert.ok(e.message.length <= 4096, `${op} message: ${e.message.length}`);
        }
      });
    });

    // (the folders on the way made as deep as the system takes them: a look
    // past them is refused as too long on every system, never answered as
    // a folder missing on the way -- macOS's realpath refuses a long path
    // whole, Linux's walks it)
    const deepFolders = (data) => {
      let at = data;
      for (let i = 0; i < 20; i++) {
        at = path.join(at, 'd'.repeat(250));
        try { fs.mkdirSync(at); } catch (e) { if (e.code === 'ENAMETOOLONG') return; throw e; }
      }
      throw new Error('every folder made: the path is not too long here');
    };

    it(`${mode}: a path under the cap that the system refuses as too long is answered with its text cut to a fixed length`, async function() {
      // (POSIX paths, by POSIX rules: a path past the system's own limit)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const long = `/data/${`${'d'.repeat(250)}/`.repeat(20)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
        deepFolders(broker.ns.roots.find((r) => r.name === 'data').host);
        const e = await answer(broker.handle('stat', [long]));
        assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${e && e.code}`);
        assert.ok(e.path.length <= 4096, `path: ${e.path.length}`);
        assert.ok(e.message.length <= 4096, `message: ${e.message.length}`);
      });
    });

    it(`${mode}: a copy whose destination the system refuses as too long is answered with its destination cut to a fixed length`, async function() {
      // (POSIX paths, by POSIX rules: a path past the system's own limit)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const long = `/data/${`${'d'.repeat(250)}/`.repeat(20)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
        fs.writeFileSync(path.join(broker.ns.roots.find((r) => r.name === 'data').host, 'copy-from'), 'y');
        deepFolders(broker.ns.roots.find((r) => r.name === 'data').host);
        const e = await answer(broker.handle('copyFile', ['/data/copy-from', long]));
        assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${e && e.code}`);
        assert.ok(e.dest != null && e.dest.length <= 4096, `dest: ${e.dest && e.dest.length}`);
        assert.ok(e.message.length <= 4096, `message: ${e.message.length}`);
      });
    });

    it(`${mode}: a link's target that is not text is refused`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
        const {OPS} = require('../../lib/fs-broker/broker');
        for (const target of [{toString: null}, 7, ['a']]) {
          const e = await answer(broker.handle('symlink', [target, '/data/l']));
          assert.strictEqual(e && e.code, 'EINVAL', `${JSON.stringify(target)}: ${e && e.code}`);
          const own = await answer(OPS.symlink.run.call(broker, [target, '/data/l']));
          assert.strictEqual(own && own.code, 'EINVAL', `${JSON.stringify(target)}, the operation's own: ${own && own.code}`);
        }
        assert.ok(!fs.existsSync(path.join(broker.ns.roots.find((r) => r.name === 'data').host, 'l')), 'no link made');
      });
    });

    it(`${mode}: a path the namespace can't take is refused before any other is placed`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
        for (const g of guards) await g.refresh();
        const data = broker.ns.roots.find((r) => r.name === 'data').host;
        fs.symlinkSync('x', path.join(data, 'from-link'));
        v.calls.length = 0;
        let e;
        const calls = await hostCallsDuring(async () => { e = await answer(broker.handle('link', ['/data/from-link', `/data/b\0${'x'.repeat(40000)}`])); });
        assert.strictEqual(e && e.code, 'ERR_INVALID_ARG_VALUE', `${e && e.code}`);
        assert.deepStrictEqual(calls, [], 'no host call');
        assert.deepStrictEqual(v.calls, [], 'no look');
        // (every operation that names more than one path, at each of them)
        const {CAP_PATHS} = require('../../lib/fs-broker/broker');
        for (const [op, rows] of Object.entries(CAP_PATHS)) {
          if (rows.length < 2) continue;
          for (const [at, , form] of rows) {
            if (form === 'target') continue;
            const args = rows.map(([i, , f]) => [i, f === 'target' ? 'x' : '/data/from-link']).sort((p, q) => p[0] - q[0]).map((p) => p[1]);
            args[at] = `/data/b\0${'x'.repeat(40000)}`;
            v.calls.length = 0;
            let got;
            const seen = await hostCallsDuring(async () => { got = await answer(broker.handle(op, args)); });
            assert.strictEqual(got && got.code, 'ERR_INVALID_ARG_VALUE', `${op} [${at}]: ${got && got.code}`);
            assert.deepStrictEqual(seen, [], `${op} [${at}]: no host call`);
            assert.deepStrictEqual(v.calls, [], `${op} [${at}]: no look`);
          }
        }
      });
    });

    it(`${mode}: a link's target that is not text is refused whatever its name holds`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
        let e;
        const calls = await hostCallsDuring(async () => { e = await answer(broker.handle('symlink', [{}, '/data/l\0x'])); });
        assert.strictEqual(e && e.code, 'EINVAL', `${e && e.code}`);
        assert.strictEqual(e.syscall, 'symlink');
        assert.deepStrictEqual(calls, [], 'no host call');
        assert.ok(!fs.existsSync(path.join(broker.ns.roots.find((r) => r.name === 'data').host, 'l')), 'no link made');
      });
    });

    it(`${mode}: a path past the cap is answered as not there, with nothing looked at`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
        for (const g of guards) await g.refresh();
        v.calls.length = 0;
        let got;
        const calls = await hostCallsDuring(async () => { got = await broker.handle('exists', [`/data/${'n'.repeat(256)}`]); });
        assert.strictEqual(got, false);
        assert.deepStrictEqual(calls, [], 'no host call');
        assert.deepStrictEqual(v.calls, [], 'no look');
      });
    });

    it(`${mode}: a path past 32,767 UTF-16 units or a name past 255 is refused by its text, before any look`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const name = 'n'.repeat(256);
      const dots = '.'.repeat(256);
      const target = 't'.repeat(256);
      const whole = `/data/${`${'d'.repeat(250)}/`.repeat(131)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
        for (const g of guards) await g.refresh();
        v.calls.length = 0;
        const calls = await hostCallsDuring(async () => {
          for (const [op, args] of [['stat', [`/data/${name}`]], ['stat', [`/chq/ch/${name}`]], ['stat', [whole]], ['mkdir', [`/data/a/${dots}`]],
            ['readFile', [Buffer.from(`/chq/ch/st\u00f8re/.pins/${name}`)]], ['rename', [`/data/${name}`, '/data/b']], ['mkdtemp', [`/data/${name}`]]]) {
            const e = await answer(broker.handle(op, args));
            assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${op} ${String(args[0]).slice(0, 40)}: ${e && e.code}`);
          }
          assert.deepStrictEqual(v.calls, [], 'no look by the protected places\' checks');
          // (a link's target: the link's own name, in the module's folder,
          // is placed as any; the target is never walked)
          const e = await answer(broker.handle('symlink', [target, '/data/l']));
          assert.strictEqual(e && e.code, 'ENAMETOOLONG', `symlink: ${e && e.code}`);
        });
        const long = calls.filter((c) => c.slice(1).some((x) => x.includes(name) || x.includes(dots) || x.includes(target) || x.length > 32767));
        assert.deepStrictEqual(long, [], 'no host call with the path');
        assert.deepStrictEqual(v.calls.filter((c) => c.includes(target)), [], 'no look at the target');
        assert.ok(!fs.existsSync(path.join(broker.ns.roots.find((r) => r.name === 'data').host, 'l')), 'no link made');
        // (a name of 255 units: a name like any other)
        const e = await answer(broker.handle('stat', [`/data/${'n'.repeat(255)}`]));
        assert.strictEqual(e && e.code, 'ENOENT');
      });
    });

    it(`${mode}: every path a call names is held to the cap before any of them is placed`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const long = `/data/${`${'d'.repeat(250)}/`.repeat(160)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
        for (const g of guards) await g.refresh();
        const c = fs.constants;
        for (const [op, args] of [['rename', ['/chq/ch/store/.pins/a', long]], ['link', ['/chq/ch/store/.pins/a', long]],
          ['copyFile', ['/chq/ch/store/.pins/a', long]], ['symlink', [long, '/chq/ch/store/.pins/l']],
          ['open', [long, c.O_CREAT | c.O_EXCL | c.O_WRONLY]], ['readdir', [long]]]) {
          v.calls.length = 0;
          const calls = await hostCallsDuring(async () => {
            const e = await answer(broker.handle(op, args));
            assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${op}: ${e && e.code}`);
          });
          assert.deepStrictEqual(v.calls, [], `${op}: no look by the protected places' checks`);
          assert.deepStrictEqual(calls, [], `${op}: no host call`);
        }
      });
    });

    it(`${mode}: a folder made from a prefix is held to the cap with the characters the system adds to it`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const prefix = `/data/${'n'.repeat(252)}`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
        for (const g of guards) await g.refresh();
        v.calls.length = 0;
        let e;
        const calls = await hostCallsDuring(async () => {
          e = await answer(broker.handle('mkdtemp', [prefix]));
        });
        assert.strictEqual(e && e.code, 'ENAMETOOLONG', String(e && e.code));
        assert.strictEqual(e.path, prefix);
        assert.deepStrictEqual(v.calls, [], 'no look by the protected places\' checks');
        assert.deepStrictEqual(calls, [], 'no host call');
      });
    });

    it(`${mode}: a path past the cap is refused as too long whatever else the call is wrong in, and what the operator is told of a call is bounded`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      const long = `/data/${`${'d'.repeat(250)}/`.repeat(160)}x`;
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said}) => {
        const e = await answer(broker.handle('open', [long, 0x40000000]));
        assert.strictEqual(e && e.code, 'ENAMETOOLONG', String(e && e.code));
        assert.deepStrictEqual(said.filter((l) => l.includes('dddd')), [], 'nothing told of a path past the cap');
        // (a refused path under the cap, long: told, and bounded)
        const under = `/chq/ch/store/.pins/${`${'p'.repeat(200)}/`.repeat(140)}x`;
        assert.ok(under.length < 32767);
        const r = await answer(broker.handle('stat', [under]));
        assert.strictEqual(r && r.code, 'EACCES', String(r && r.code));
        const told = said.filter((l) => l.startsWith('denied /chq/ch/store/.pins/pp'));
        assert.strictEqual(told.length, 1, said.map((l) => l.slice(0, 80)).join(' | '));
        assert.ok(told[0].length <= 'denied '.length + 4096, `told at ${told[0].length}`);
      });
    });

    it(`${mode}: a check that fails keeps its own place in the operator's report`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      let broken = false;
      const lstat = v.hostFs.lstat;
      v.hostFs.lstat = async (p, ...rest) => {
        if (broken && p === '/chq/ch') throw new TypeError('a check went wrong');
        return lstat(p, ...rest);
      };
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said, guards}) => {
        // (the operator's report full of other refusals: their kind's budget spent)
        for (let i = 0; i <= 100; i++) await answer(broker.handle('stat', [`/chq/ch/store/.pins/r${i}`]));
        assert.ok(said.includes('not-shown /chq/ch/store/.pins/r100'), 'the refusals\' budget is spent');
        broken = true;
        for (const g of guards) g.rules.now = () => 1e6 + 5000;
        const e = await answer(broker.handle('stat', ['/elsewhere/x']));
        assert.strictEqual(e && e.code, 'EACCES', String(e));
        assert.ok(said.includes('check-failed TypeError: a check went wrong'), said.slice(-3).join(' | '));
        // (and when its own place is full, the operator is told so)
        const notShown = () => said.filter((l) => l.startsWith('not-shown TypeError: a check went wrong')).length;
        const before = notShown();
        let n = 0;
        v.hostFs.lstat = async (p, ...rest) => {
          if (p === '/chq/ch') throw new TypeError(`a check went wrong ${n}`);
          return lstat(p, ...rest);
        };
        for (; n <= 100; n++) {
          for (const g of guards) g.rules.now = () => 1e6 + 5000 * (n + 2);
          await answer(broker.handle('stat', ['/elsewhere/x']));
        }
        assert.strictEqual(notShown(), before + 1, said.slice(-2).join(' | '));
      });
    });

    it(`${mode}: an error of the runtime's own keeps its own place in the operator's report`, async function() {
      // (POSIX paths, by POSIX rules)
      if (process.platform === 'win32') return this.skip();
      const v = volume(['/chq/ch/store/.pins'], ownTable);
      let broken = false;
      const lstat = v.hostFs.lstat;
      v.hostFs.lstat = async (p, ...rest) => {
        if (broken && p === '/chq/ch') throw new TypeError('a check went wrong');
        return lstat(p, ...rest);
      };
      await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, said, guards}) => {
        const fd = await broker.handle('open', ['/data/a/f', 'w']);
        const e = broker.fds.get(fd);
        // (the runtime's own errors, each of another name, past their place)
        for (let i = 0; i <= 100; i++) {
          e.fh.sync = async() => { throw Object.assign(new Error('broke'), {name: `Broke${i}`}); };
          const r = await answer(broker.handle('fsync', [fd]));
          assert.strictEqual(r && r.code, 'EACCES', String(r));
        }
        assert.strictEqual(said.filter((l) => l.startsWith('internal-error ')).length, 100);
        assert.strictEqual(said.filter((l) => l.startsWith('not-shown ')).length, 1);
        // (a check that fails is still told)
        broken = true;
        for (const g of guards) g.rules.now = () => 1e6 + 5000;
        const r = await answer(broker.handle('stat', ['/elsewhere/x']));
        assert.strictEqual(r && r.code, 'EACCES', String(r));
        assert.ok(said.includes('check-failed TypeError: a check went wrong'), said.slice(-3).join(' | '));
      });
    });
  }

  it('enforce: a moved root answers the same whether a folder where it leads can be looked at or not', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const codes = [];
    const looked = [];
    for (const failing of [null, 'EACCES', 'ENOENT']) {
      const base = tmp.mkdtemp('ch-moved-');
      try {
        const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
        Object.values(dirs).forEach((x) => fs.mkdirSync(x));
        const tree = path.join(base, 'home', 'store', '.pins');
        // (where the root leads: the protected folder by another spelling)
        const other = path.join(base, 'home', 'støre');
        fs.mkdirSync(path.join(other, '.pins'), {recursive: true});
        const v = volume([tree], ownTable, (p) => (failing != null && p === path.join(other, '.pins') ? failing : false));
        const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [{path: dirs.decl, access: 'rw'}], protectedPaths: []});
        await ns.prepare();
        const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/', deniedTrees: [tree], report: () => {}});
        const guards = [].concat(broker.deniedTrees || [], broker.ancestors != null ? [broker.ancestors] : []);
        for (const g of guards) Object.assign(g.rules, {hostFs: v.hostFs, now: () => 1e6});
        try {
          for (const g of guards) await g.refresh();
          fs.rmdirSync(dirs.decl);
          fs.symlinkSync(path.join(other, '.pins'), dirs.decl);
          v.calls.length = 0;
          let e;
          const calls = await hostCallsDuring(async () => { e = await answer(broker.handle('stat', [path.join(dirs.decl, 'x')])); });
          codes.push(e && e.code);
          looked.push(...lstats(v).map((l) => `${failing}: ${l}`));
          looked.push(...calls.filter((c) => c[0] === 'realpath' && typeof(c[1]) === 'string' && c[1].startsWith(other)).map((c) => `${failing}: ${c.join(' ')}`));
        } finally {
          await broker.closeAll();
        }
      } finally {
        tmp.remove(base);
      }
    }
    assert.ok(codes.every((c) => c === codes[0]) && codes[0] != null, codes.join(' '));
    assert.deepStrictEqual(looked, [], 'no look where the root leads');
  });

  it('every row of the up-front cap table answers a path past the cap as too long, with no host call', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const {CAP_PATHS} = require('../../lib/fs-broker/broker');
    const v = volume(['/chq/ch/store/.pins'], ownTable);
    const long = `/data/${`${'d'.repeat(250)}/`.repeat(140)}x`;
    for (const mode of ['enforce', 'audit']) await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker, guards}) => {
      for (const g of guards) await g.refresh();
      for (const [op, rows] of Object.entries(CAP_PATHS)) {
        for (const [at] of rows) {
          const args = op === 'symlink' ? ['t', '/data/l'] : ['/data/a', '/data/b'];
          args[at] = long;
          if (op === 'open' || op === 'readFile') args[1] = 'r';
          if (op === 'writeFile') args.splice(1, 1, 'x', 'w');
          // (an operation that takes the path alone gets it alone: fs-broker 58)
          if (op === 'realpath' || op === 'readlink' || op === 'mkdtemp' || op === 'unlink') args.length = 1;
          v.calls.length = 0;
          let e;
          const calls = await hostCallsDuring(async () => { e = await answer(broker.handle(op, args)); });
          assert.strictEqual(e && e.code, 'ENAMETOOLONG', `${mode} ${op} [${at}]: ${e && e.code}`);
          assert.deepStrictEqual(calls, [], `${mode} ${op} [${at}]: no host call`);
          assert.deepStrictEqual(v.calls, [], `${mode} ${op} [${at}]: no look`);
        }
      }
    });
  });

  it('audit: a moved root that leads into a protected folder by another spelling is refused', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const base = tmp.mkdtemp('ch-moved-');
    try {
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
      Object.values(dirs).forEach((x) => fs.mkdirSync(x));
      const tree = path.join(base, 'home', 'store', '.pins');
      const other = path.join(base, 'home', 'støre');
      fs.mkdirSync(path.join(other, '.pins'), {recursive: true});
      const v = volume([tree], ownTable);
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [{path: dirs.decl, access: 'rw'}], protectedPaths: []});
      await ns.prepare();
      const broker = new FsBroker({name: 'm', mode: 'audit', namespace: ns, cwd: '/', deniedTrees: [tree], report: () => {}});
      const guards = [].concat(broker.deniedTrees || [], broker.ancestors != null ? [broker.ancestors] : []);
      for (const g of guards) Object.assign(g.rules, {hostFs: v.hostFs, now: () => 1e6});
      try {
        for (const g of guards) await g.refresh();
        fs.rmdirSync(dirs.decl);
        fs.symlinkSync(path.join(other, '.pins'), dirs.decl);
        const e = await answer(broker.handle('stat', [path.join(dirs.decl, 'x')]));
        assert.strictEqual(e && e.code, 'EACCES', String(e && e.code));
      } finally {
        await broker.closeAll();
      }
    } finally {
      tmp.remove(base);
    }
  });

  it('enforce: a moved root that leads into a protected folder is refused, with nothing looked up where it leads', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const base = tmp.mkdtemp('ch-moved-');
    try {
      const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), decl: path.join(base, 'decl')};
      Object.values(dirs).forEach((x) => fs.mkdirSync(x));
      const tree = path.join(base, 'home', 'store', '.pins');
      fs.mkdirSync(tree, {recursive: true});
      const v = volume([tree], ownTable);
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [{path: dirs.decl, access: 'rw'}], protectedPaths: []});
      await ns.prepare();
      const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/', deniedTrees: [tree], report: () => {}});
      const guards = [].concat(broker.deniedTrees || [], broker.ancestors != null ? [broker.ancestors] : []);
      for (const g of guards) Object.assign(g.rules, {hostFs: v.hostFs, now: () => 1e6});
      try {
        for (const g of guards) await g.refresh();
        fs.rmdirSync(dirs.decl);
        fs.symlinkSync(tree, dirs.decl);
        v.calls.length = 0;
        let e;
        const calls = await hostCallsDuring(async () => { e = await answer(broker.handle('stat', [path.join(dirs.decl, 'x')])); });
        assert.strictEqual(e && e.code, 'EACCES', String(e && e.code));
        const looked = lstats(v).filter((l) => l.startsWith(`lstat ${tree}`));
        looked.push(...calls.filter((c) => c[0] === 'realpath' && typeof(c[1]) === 'string' && c[1].startsWith(tree)).map((c) => c.join(' ')));
        assert.deepStrictEqual(looked, [], 'no look where the root leads');
      } finally {
        await broker.closeAll();
      }
    } finally {
      tmp.remove(base);
    }
  });

  it('a non-system error is answered by its code and the module\'s own path and destination, cut to a fixed length', () => {
    const {rewrite} = require('../../lib/fs-broker/errors');
    const e = Object.assign(new Error(`${'m'.repeat(10000)} /host/own/p`), {code: 'ERR_SOMETHING', path: '/host/own/p', dest: '/host/own/q'});
    const placed = {host: '/host/own/p', virtual: `/data/${'p'.repeat(5000)}`};
    const dest = {host: '/host/own/q', virtual: `/data/${'q'.repeat(5000)}`};
    const out = rewrite(e, 'open', placed, dest, false);
    assert.strictEqual(out.code, 'ERR_SOMETHING');
    assert.ok(out.message.length <= 4096, `message: ${out.message.length}`);
    assert.ok(out.path.length <= 4096, `path: ${out.path.length}`);
    assert.ok(out.dest.length <= 4096, `dest: ${out.dest.length}`);
    // (the module's own names, cut, and none of the error's own text)
    assert.ok(placed.virtual.startsWith(out.path), out.path.slice(0, 40));
    assert.ok(dest.virtual.startsWith(out.dest), out.dest.slice(0, 40));
    assert.ok(!out.message.includes('mmm') && !out.message.includes('/host/'), out.message.slice(0, 80));
    assert.ok(out.message.startsWith('ERR_SOMETHING, open \'/data/ppp'), out.message.slice(0, 40));
  });

  it('a system error is answered with its whole text cut to a fixed length', () => {
    const {nodeError} = require('../../lib/fs-broker/errors');
    const out = nodeError('EACCES', 's'.repeat(5000), `/data/${'p'.repeat(5000)}`, `/data/${'q'.repeat(5000)}`);
    assert.strictEqual(out.code, 'EACCES');
    assert.ok(out.message.length <= 4096, `message: ${out.message.length}`);
    assert.ok(out.message.startsWith('EACCES: permission denied, sss'), out.message.slice(0, 40));
    assert.ok(out.syscall.length <= 4096 && out.path.length <= 4096 && out.dest.length <= 4096);
  });

  it('an operation the broker doesn\'t have is refused as invalid, whatever its name', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const v = volume(['/chq/ch/store/.pins'], ownTable);
    for (const mode of ['enforce', 'audit']) await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
      for (const op of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        const e = await answer(broker.handle(op, ['/data/a']));
        assert.strictEqual(e && e.code, 'EINVAL', `${mode} ${op}: ${e && e.code}`);
      }
      for (const op of [{toString: null}, ['stat'], 7]) {
        const e = await answer(broker.handle(op, ['/data/a']));
        assert.strictEqual(e && e.code, 'EINVAL', `${mode} ${typeof(op)}: ${e && e.code}`);
        assert.strictEqual(e.syscall, 'call', `${mode} ${typeof(op)}: ${e.syscall}`);
      }
    });
  });

  it('an operation the broker doesn\'t have is answered with its name cut to a fixed length', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const v = volume(['/chq/ch/store/.pins'], ownTable);
    for (const mode of ['enforce', 'audit']) await withBroker(mode, ['/chq/ch/store/.pins'], v, async ({broker}) => {
      const e = await answer(broker.handle('o'.repeat(10000), ['/data/a']));
      assert.strictEqual(e && e.code, 'EINVAL', `${mode}: ${e && e.code}`);
      assert.ok(e.syscall.length <= 4096, `${mode} syscall: ${e.syscall.length}`);
      assert.ok(e.message.length <= 4096, `${mode} message: ${e.message.length}`);
    });
  });

  it('every operation that names a path has its row in the up-front cap table', () => {
    const {OPS, CAP_PATHS} = require('../../lib/fs-broker/broker');
    assert.ok(CAP_PATHS != null && typeof(CAP_PATHS) === 'object', 'the table is there');
    // (exists answers false, as for any path it can't place, and its place
    // holds it to the cap before any look; connectTarget and connectDone:
    // not a namespace path; the rest take a descriptor)
    const noRow = new Set(['exists', 'connectTarget', 'connectDone', 'close', 'read', 'write', 'fstat', 'ftruncate',
      'fsync', 'fdatasync', 'fchmod', 'fchown', 'futimes']);
    const missing = Object.keys(OPS).filter((op) => !noRow.has(op) && CAP_PATHS[op] == null);
    assert.deepStrictEqual(missing, [], 'an operation with no row');
    const stale = Object.keys(CAP_PATHS).filter((op) => OPS[op] == null || noRow.has(op));
    assert.deepStrictEqual(stale, [], 'a row with no operation');
  });

  it('the looks on a protected way are shared between one broker\'s checks, never with another broker\'s, and a check knows no more than one window old', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    let t = 1e6;
    const v = volume(['/chq/ch/store/.pins'], ownTable);
    const one = Object.assign({hostFs: v.hostFs, now: () => t, looks: new Map()}, LINUX);
    await new DeniedTree('/chq/ch/store/.pins', one).refresh();
    assert.ok(lstats(v).length > 0);
    v.calls.length = 0;
    t += 500;
    const b = new DeniedTree('/chq/ch/store/.pins', one);
    const g = new AncestorGuard(['/chq/ch/store/.pins/.guarded'], one);
    await b.refresh();
    await g.refresh();
    assert.deepStrictEqual(lstats(v), [], 'the first check\'s looks, half a window old');
    assert.strictEqual(await b.matches('/chq/ch/st\u00f8re/.pins/x'), true);
    // (another broker's checks: their own looks)
    await new DeniedTree('/chq/ch/store/.pins', Object.assign({}, one, {looks: new Map()})).refresh();
    assert.ok(lstats(v).length > 0, 'another broker looks for itself');
    // (a window after the first looks: looked at again)
    t += 600;
    v.calls.length = 0;
    await b.refresh();
    assert.ok(lstats(v).length > 0, 'looked at again');
  });

  it('a broker\'s checks share one map of the looks on the protected ways, its own', async function() {
    if (process.platform === 'win32') return this.skip();
    const v = volume(['/chq/ch/store/.pins', '/chq/ch/keys'], ownTable);
    const looks = [];
    for (const mode of ['enforce', 'audit']) {
      await withBroker(mode, ['/chq/ch/store/.pins', '/chq/ch/keys'], v, async ({guards}) => {
        assert.ok(guards.length > 1);
        assert.ok(guards.every((g) => g.rules.looks === guards[0].rules.looks));
        looks.push(guards[0].rules.looks);
      });
    }
    assert.notStrictEqual(looks[0], looks[1]);
  });

  it('by identity: an install\'s top-level entry by another spelling of the install folder; by text alone, no look', async function() {
    // (POSIX paths, by POSIX rules)
    if (process.platform === 'win32') return this.skip();
    const v = volume(['/chq/store/.env'], ownTable);
    const n = new TopLevelNames('/chq/store', (name) => name.startsWith('.'), Object.assign({hostFs: v.hostFs, now: () => 1e6}, LINUX));
    assert.strictEqual(await n.matches('/chq/st\u00f8re/.env'), true);
    assert.strictEqual(await n.matches('/chq/st\u00f8re/plain'), false);
    v.calls.length = 0;
    assert.strictEqual(await n.matches('/chq/st\u00f8re/.env', new Map(), true), false);
    assert.deepStrictEqual(v.calls, []);
  });

  it('the Windows rules: a protected folder by a spelling the volume takes as it -- a short name, a folder above in another case -- on a drive and on a share; by text alone, no look', async () => {
    const short = (n) => ({'PINS~1': '.PINS', 'MODDA~1': 'MODDATA'})[n.toUpperCase()] || n.toUpperCase();
    for (const pins of ['C:\\ch\\moddata\\.pins', '\\\\srv\\share\\ch\\moddata\\.pins']) {
      const v = volume([pins], short, () => false, path.win32);
      const o = Object.assign({hostFs: v.hostFs, now: () => 1e6}, W);
      const parent = path.win32.dirname(pins);
      const t = new DeniedTree(pins, o);
      assert.strictEqual(await t.matches(path.win32.join(parent, 'PINS~1', 'x.json')), true, pins);
      assert.strictEqual(await t.matches(path.win32.join(parent, 'pins~1')), true, pins);
      assert.strictEqual(await t.matches(path.win32.join(parent, 'OTHER~1', 'x.json')), false, pins);
      const g = new AncestorGuard([path.win32.join(pins, '.identity-secret')], o);
      const above = path.win32.join(path.win32.dirname(parent), 'MODDA~1');
      assert.strictEqual(await g.matches(above), true, above);
      v.calls.length = 0;
      assert.strictEqual(await t.matches(path.win32.join(parent, 'PINS~1', 'x.json'), new Map(), true), false, pins);
      assert.strictEqual(await g.matches(above, new Map(), true), false, above);
      assert.deepStrictEqual(v.calls, [], pins);
    }
  });

  it('the Windows key trims a name\'s trailing dots and spaces, its stream and its case', () => {
    const {key} = hostRules(W);
    for (const [p, k] of [['C:\\a. . .', 'C:\\A'], ['C:\\a...\\b  ', 'C:\\A\\B'], ['C:\\........x', 'C:\\........X'],
      ['C:\\x. . . . \\y', 'C:\\X\\Y'], ['C:\\x:alt. ', 'C:\\X']]) {
      assert.strictEqual(key(p), k, p);
    }
  });
});
