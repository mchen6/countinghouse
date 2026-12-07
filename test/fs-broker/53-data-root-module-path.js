'use strict';
// A module's start compares its data root -- and, in a worker started for
// one session, that session's folder -- with every module's folder installed
// in a --modulePath folder (one that holds a package.json, loaded or not),
// every --loadModule directory, every other module's code the runtime
// knows and every --modulePath folder, by its real path and as given: one
// that is, holds, or is inside such a module's folder, --loadModule
// directory or code, or is, or holds, a --modulePath folder,
// doesn't start, whatever the mode but off, before anything is made there.
// A data root beside the modules in a --modulePath folder starts.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createForWorker} = require('../../lib/fs-broker');
// (the folders outside countinghouse's own tree, as a runtime's are)
const outTmp = require('../helpers/test-tmp').forFile(['dataroot-'], {base: require('os').tmpdir()});

const SID = 'a'.repeat(32);
const CODE = 'module.exports = "v";\n';

// X: --moduleDataPath; mods: --modulePath (under X, as `mods` says); in it
// modules named data, tmp and sessions, each with its package.json, and the
// starting module's own code
function layout(mods) {
  const X = fs.realpathSync(outTmp.mkdtemp('dataroot-'));
  const modDir = path.join(X, ...mods);
  fs.mkdirSync(modDir, {recursive: true});
  const victims = {};
  for (const v of ['data', 'tmp', 'sessions']) {
    const d = path.join(modDir, v);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'index.js'), CODE);
    fs.writeFileSync(path.join(d, 'package.json'), `{"name": "${v}"}`);
    victims[v] = d;
  }
  const own = path.join(modDir, 'own-code');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'index.js'), CODE);
  fs.writeFileSync(path.join(own, 'package.json'), '{"name": "own"}');
  return {X, modDir, victims, own};
}

// (each folder in --modulePath and what it holds, by name)
const snapshot = (l) => {
  const out = {};
  for (const n of fs.readdirSync(l.modDir).sort()) {
    const p = path.join(l.modDir, n);
    out[n] = fs.statSync(p).isDirectory() ? fs.readdirSync(p).sort().map((f) => `${f}${fs.statSync(path.join(p, f)).isFile() ? `=${fs.readFileSync(path.join(p, f), 'utf8')}` : '/'}`) : 'file';
  }
  return out;
};

async function start(l, name, mode, opts = {}) {
  let fsb = null;
  let code = 'ok';
  let message = '';
  try {
    fsb = await createForWorker({name, mode, modulePath: l.own, declared: [], knownModules: [{name, root: l.own}].concat(opts.knownModules || []), knownDataPath: l.X, session: opts.session,
      options: Object.assign({modulePath: opts.modulePath || l.modDir, moduleDataPath: opts.moduleDataPath || l.X, hardened: opts.hardened === true}, opts.loadModule ? {localModulePath: opts.loadModule} : {}),
      report: () => {}});
  } catch (e) {
    code = (e && e.code) || String(e);
    message = String(e && e.message);
  } finally {
    if (fsb != null) await fsb.bridge.close().catch(() => {});
  }
  return {code, message};
}

describe('fs-broker 53: a module\'s data root and the folders modules are installed in', function() {
  this.timeout(30000);
  outTmp.hooks();

  for (const [mode, hardened] of [['enforce', false], ['audit', false], ['audit', true]]) {
    const m = `${mode}${hardened ? ' with --hardened' : ''}`;

    it(`(${m}) a module whose data root is --modulePath itself doesn't start, saying why, and nothing installed there is touched`, async () => {
      const l = layout(['modules']);
      const before = snapshot(l);
      const got = await start(l, 'modules', mode, {hardened});
      assert.deepStrictEqual({code: got.code, names: got.message.includes(l.modDir), after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', names: true, after: before});
    });

    it(`(${m}) the same with a scoped name, its data root --modulePath`, async () => {
      const l = layout(['@s', 'modules']);
      const before = snapshot(l);
      const got = await start(l, '@s/modules', mode, {hardened});
      assert.deepStrictEqual({code: got.code, after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', after: before});
    });

    it(`(${m}) in a worker started for one session, the same, nothing made in the session's folder's place`, async () => {
      const l = layout(['modules']);
      const before = snapshot(l);
      const got = await start(l, 'modules', mode, {hardened, session: SID});
      assert.deepStrictEqual({code: got.code, after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', after: before});
    });

    it(`(${m}) a data root inside a module's folder installed in --modulePath, that module not loaded, doesn't start, and nothing is made there`, async () => {
      // (--moduleDataPath mods/data/store: inside the module "data"'s folder)
      const l = layout(['mods']);
      const before = snapshot(l);
      const got = await start(l, 'other', mode, {hardened, moduleDataPath: path.join(l.victims.data, 'store')});
      assert.deepStrictEqual({code: got.code, after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', after: before});
    });

    it(`(${m}) a data root beside the modules in --modulePath starts`, async () => {
      // (--moduleDataPath mods/store, a folder with no package.json)
      const l = layout(['mods']);
      const got = await start(l, 'other', mode, {hardened, moduleDataPath: path.join(l.modDir, 'store')});
      assert.strictEqual(got.code, 'ok');
    });

    it(`(${m}) a data root holding a --modulePath folder doesn't start`, async () => {
      // (--modulePath X/a/mods, the module named a: its data root X/a holds it)
      const l = layout(['a', 'mods']);
      const before = snapshot(l);
      const got = await start(l, 'a', mode, {hardened});
      assert.deepStrictEqual({code: got.code, after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', after: before});
    });

    it(`(${m}) a data root holding a --loadModule directory doesn't start`, async () => {
      // (--modulePath elsewhere; the module "data" loaded from X/modules/data)
      const l = layout(['modules']);
      const elsewhere = fs.realpathSync(outTmp.mkdtemp('dataroot-'));
      const before = snapshot(l);
      const got = await start(l, 'modules', mode, {hardened, modulePath: elsewhere, loadModule: [l.victims.data]});
      assert.deepStrictEqual({code: got.code, after: snapshot(l)}, {code: 'MODULE_SANDBOX_REFUSED', after: before});
    });

    it(`(${m}) a data root apart from every such folder starts as before`, async () => {
      const l = layout(['mods']);
      const got = await start(l, 'store-only', mode, {hardened});
      assert.strictEqual(got.code, 'ok');
    });
  }

  // (a data root whose real path can't be read before anything is made
  // there -- here the read answering EACCES through the link: it is never
  // judged only as given and made first)
  describe('a data root whose real path can\'t be read', () => {
    const realpaths = require('../../lib/hardened-realpaths');
    const {realpathSync} = realpaths;
    let unreadable = null;
    before(() => {
      realpaths.realpathSync = (p) => {
        if (unreadable != null && String(p).startsWith(unreadable)) throw Object.assign(new Error(`EACCES: permission denied, realpath '${p}'`), {code: 'EACCES'});
        return realpathSync(p);
      };
    });
    after(() => { realpaths.realpathSync = realpathSync; unreadable = null; });

    for (const mode of ['enforce', 'audit']) {
      it(`(${mode}) one reached through a link into a module's folder doesn't start, and nothing is made there`, async () => {
        const l = layout(['mods']);
        const link = path.join(l.X, 'link');
        fs.symlinkSync(l.victims.data, link, 'dir');
        const before = snapshot(l);
        unreadable = link;
        const got = await start(l, 'other', mode, {moduleDataPath: path.join(link, 'store')});
        unreadable = null;
        assert.deepStrictEqual({code: got.code, says: got.message.includes('cannot resolve the module\'s data directory'), after: snapshot(l), store: fs.existsSync(path.join(l.victims.data, 'store'))},
          {code: 'MODULE_SANDBOX_REFUSED', says: true, after: before, store: false});
      });
    }
  });

  // (a folder in --modulePath that can't be read: its modules can't be
  // counted, so nothing starts beside it -- never taken for one with none)
  for (const mode of ['enforce', 'audit']) it(`(${mode}) a @scope folder in --modulePath that can't be read: the module doesn't start, saying why, and nothing is made`, async function() {
    if (process.platform === 'win32' || process.getuid() === 0) return this.skip();
    const l = layout(['mods']);
    const scope = path.join(l.modDir, '@scope');
    fs.mkdirSync(scope);
    fs.chmodSync(scope, 0o000);
    let got;
    try {
      got = await start(l, 'other', mode, {moduleDataPath: path.join(l.X, 'store')});
    } finally {
      fs.chmodSync(scope, 0o755);
    }
    assert.deepStrictEqual({code: got.code, says: got.message.includes(`cannot read ${scope} in --modulePath (EACCES), so the modules installed there can't be counted`), store: fs.existsSync(path.join(l.X, 'store'))},
      {code: 'MODULE_SANDBOX_REFUSED', says: true, store: false});
  });

  // (one that can be listed but not searched: named itself, not the first
  // module in it)
  for (const mode of ['enforce', 'audit']) it(`(${mode}) a @scope folder in --modulePath that can be listed but not searched: the module doesn't start, naming that folder`, async function() {
    if (process.platform === 'win32' || process.getuid() === 0) return this.skip();
    const l = layout(['mods']);
    const scope = path.join(l.modDir, '@scope');
    const inside = path.join(scope, 'm');
    fs.mkdirSync(inside, {recursive: true});
    fs.writeFileSync(path.join(inside, 'package.json'), '{"name": "@scope/m"}');
    fs.chmodSync(scope, 0o600);
    let got;
    try {
      got = await start(l, 'other', mode, {moduleDataPath: path.join(l.X, 'store')});
    } finally {
      fs.chmodSync(scope, 0o755);
    }
    assert.deepStrictEqual({code: got.code, says: got.message.includes(`cannot read ${scope} in --modulePath (EACCES)`), store: fs.existsSync(path.join(l.X, 'store'))},
      {code: 'MODULE_SANDBOX_REFUSED', says: true, store: false});
  });

  // (an entry the runtime can't search -- a volume's lost+found, say -- or
  // a link that leads nowhere: no module, as for the manager; nothing can be
  // made inside it)
  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) an entry in --modulePath that can't be searched is no module: the module starts`, async function() {
      if (process.platform === 'win32' || process.getuid() === 0) return this.skip();
      const l = layout(['mods']);
      const stray = path.join(l.modDir, 'lost+found');
      fs.mkdirSync(stray);
      fs.chmodSync(stray, 0o000);
      let got;
      try {
        got = await start(l, 'other', mode, {moduleDataPath: path.join(l.X, 'store')});
      } finally {
        fs.chmodSync(stray, 0o755);
      }
      assert.deepStrictEqual({code: got.code, message: got.message}, {code: 'ok', message: ''});
    });

    it(`(${mode}) a link in --modulePath that loops is no module: the module starts`, async function() {
      if (process.platform === 'win32') return this.skip();
      const l = layout(['mods']);
      fs.symlinkSync('loop', path.join(l.modDir, 'loop'));
      const got = await start(l, 'other', mode, {moduleDataPath: path.join(l.X, 'store')});
      assert.deepStrictEqual({code: got.code, message: got.message}, {code: 'ok', message: ''});
    });

    // (a module's folder whose real path can't be read: it can't be
    // compared, so nothing starts -- never compared only as given)
    it(`(${mode}) a --loadModule directory whose real path can't be read: the module doesn't start, saying why, and nothing is made`, async function() {
      if (process.platform === 'win32' || process.getuid() === 0) return this.skip();
      const l = layout(['mods']);
      const shut = path.join(l.X, 'shut');
      const m = path.join(shut, 'm');
      fs.mkdirSync(m, {recursive: true});
      fs.writeFileSync(path.join(m, 'package.json'), '{"name": "m"}');
      fs.chmodSync(shut, 0o600);
      let got;
      try {
        got = await start(l, 'other', mode, {moduleDataPath: path.join(l.X, 'store'), loadModule: [m]});
      } finally {
        fs.chmodSync(shut, 0o755);
      }
      assert.deepStrictEqual({code: got.code, says: got.message.includes(`cannot resolve ${m} (EACCES), a module's folder, so it can't be compared with the module's data folder`), store: fs.existsSync(path.join(l.X, 'store'))},
        {code: 'MODULE_SANDBOX_REFUSED', says: true, store: false});
    });
  }

  // (another module's code the runtime knows from outside --modulePath and
  // every --loadModule directory: a supervised one's, one loaded at run time;
  // under enforce the overlap with the code the runtime knows refuses it
  // first, as before)
  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) a data root inside the code of a module the runtime knows, loaded from elsewhere, doesn't start, saying why, and nothing is made there`, async () => {
      const l = layout(['mods']);
      const z = path.join(l.X, 'elsewhere', 'z');
      fs.mkdirSync(z, {recursive: true});
      fs.writeFileSync(path.join(z, 'index.js'), CODE);
      fs.writeFileSync(path.join(z, 'package.json'), '{"name": "z"}');
      const got = await start(l, 'other', mode, {moduleDataPath: path.join(z, 'store'), knownModules: [{name: 'z', root: z}]});
      const says = mode === 'enforce' ? got.message.includes('and its own code overlap') : got.message.includes('the code of module z');
      assert.deepStrictEqual({code: got.code, says, files: fs.readdirSync(z).sort()},
        {code: 'MODULE_SANDBOX_REFUSED', says: true, files: ['index.js', 'package.json']});
    });
  }

  // (and the other way round: a data root holding the code of a module the
  // runtime knows -- the one under its tmp here)
  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) a data root holding the code of a module the runtime knows doesn't start, saying why, and that code is kept`, async () => {
      const l = layout(['mods']);
      const store = path.join(l.X, 'store');
      const b = path.join(store, 'other', 'tmp', 'b');
      fs.mkdirSync(b, {recursive: true});
      fs.writeFileSync(path.join(b, 'index.js'), CODE);
      fs.writeFileSync(path.join(b, 'package.json'), '{"name": "b"}');
      const got = await start(l, 'other', mode, {moduleDataPath: store, knownModules: [{name: 'b', root: b}]});
      const says = mode === 'enforce' ? got.message.includes('and its own code overlap') : got.message.includes('the code of module b');
      assert.deepStrictEqual({code: got.code, says, files: fs.readdirSync(b).sort()},
        {code: 'MODULE_SANDBOX_REFUSED', says: true, files: ['index.js', 'package.json']});
    });
  }

  it('(off) nothing is compared: it starts', async () => {
    const l = layout(['modules']);
    const got = await start(l, 'modules', 'off');
    assert.strictEqual(got.code, 'ok');
  });
});
