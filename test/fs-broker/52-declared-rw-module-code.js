'use strict';
// A module's start compares each folder or file it declares writable with
// every other module's code the runtime knows, by its real path and as
// written, either way round: one that holds such code, or is inside it, is
// refused as a declared path over countinghouse's own is, saying why. And
// the other way round: a module whose code is inside, or holds, a path
// another module declares writable doesn't start. A read-only declaration
// changes nothing, so it is never compared. Under off nothing is. Which
// module's code is whose is decided by its path, never by its name.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createForWorker} = require('../../lib/fs-broker');
// (the modules' folders and the store, outside countinghouse's own tree, as
// a runtime's are)
const outTmp = require('../helpers/test-tmp').forFile(['declcode-'], {base: require('os').tmpdir()});

const WIN = process.platform === 'win32';
// (a declared path as a module declares it: on Windows without its drive
// letter; the folders on the cwd's drive)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();
const CODE = 'module.exports = "x";\n';
const SID = 'b'.repeat(32);

// The layout: --modulePath <base>/mods, the store <base>/store, y's code
// in mods/y; W, a folder outside both, holding x's code at W/x, which
// mods/x leads to (an operator's link) unless `x` says otherwise.
function layout(ctx, x) {
  const base = fs.realpathSync(outTmp.mkdtemp('declcode-'));
  if (!sameDrive(base)) { ctx.skip(); return null; }
  const mods = path.join(base, 'mods');
  const W = path.join(base, 'W');
  const y = path.join(mods, 'y');
  fs.mkdirSync(y, {recursive: true});
  fs.writeFileSync(path.join(y, 'package.json'), '{"name": "y"}');
  const xCode = path.join(W, 'x');
  fs.mkdirSync(xCode, {recursive: true});
  fs.writeFileSync(path.join(xCode, 'index.js'), CODE);
  fs.writeFileSync(path.join(xCode, 'package.json'), '{"name": "x"}');
  let xRoot = xCode;
  if (x !== 'loadModule') {
    xRoot = path.join(mods, 'x');
    try { fs.symlinkSync(xCode, xRoot, 'dir'); } catch (e) {
      if (WIN && (e.code === 'EPERM' || e.code === 'EACCES')) { ctx.skip(); return null; }
      throw e;
    }
  }
  return {base, mods, W, y, xCode, xRoot, store: path.join(base, 'store')};
}

const codeOf = (l) => fs.readFileSync(path.join(l.xCode, 'index.js'), 'utf8');
const answer = (pr) => pr.then(() => 'ok', (e) => (e && e.code) || String(e));

// One module's start, by itself: what it answers (ok, or the error's code)
// and its message, its file broker closed again
async function startOne(cfg) {
  let fsb = null;
  try {
    fsb = await createForWorker(Object.assign({declared: [], report: () => {}}, cfg));
    return {start: 'ok', message: '', fsb};
  } catch (e) {
    return {start: (e && e.code) || String(e), message: String(e && e.message), fsb: null};
  } finally {
    if (fsb != null && cfg.keep !== true) await fsb.bridge.close().catch(() => {});
  }
}

describe('fs-broker 52: a declared writable path and another module\'s code', function() {
  this.timeout(30000);
  outTmp.hooks();

  // y's start: y declares `declared`; the runtime knows x (by its root, as
  // the manager's list gives it), or loads it with --loadModule
  async function startY(l, mode, declared, opts = {}) {
    const said = [];
    const options = {modulePath: l.mods, moduleDataPath: l.store, hardened: opts.hardened === true};
    if (opts.loadModule) options.localModulePath = [l.xCode];
    const knownModules = [{name: 'y', root: l.y}].concat(opts.loadModule ? [] : [{name: 'x', root: l.xRoot}]);
    let fsb = null;
    let start = 'ok';
    try {
      fsb = await createForWorker({name: 'y', mode, modulePath: l.y, declared, knownModules, knownDataPath: l.store, session: opts.session,
        options, report: (rule, text) => said.push(`${rule} ${text}`)});
    } catch (e) {
      start = (e && e.code) || String(e);
    }
    return {fsb, said, start, done: async() => { if (fsb != null) await fsb.bridge.close().catch(() => {}); }};
  }
  const refusedFor = (said, p) => said.filter((s) => s.startsWith(`refused ${p} (`));

  for (const mode of ['enforce', 'audit']) {
    for (const hardened of mode === 'audit' ? [false, true] : [false]) {
      const m = `${mode}${hardened ? ' with --hardened' : ''}`;

      it(`(${m}) a writable folder that holds another module's code, reached through a link in --modulePath, is refused, saying why, and that code is left as it was`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const y = await startY(l, mode, [{path: declaredAs(l.W), access: 'rw'}], {hardened});
        try {
          const wrote = y.fsb == null ? null : await answer(y.fsb.broker.handle('writeFile', [declaredAs(path.join(l.xCode, 'index.js')), 'y', 'w', 0o666]));
          assert.deepStrictEqual({start: y.start, refused: refusedFor(y.said, declaredAs(l.W)).length, wrote: wrote !== 'ok', code: codeOf(l)},
            {start: 'ok', refused: 1, wrote: true, code: CODE});
          assert.match(refusedFor(y.said, declaredAs(l.W))[0], /overlaps the code of module x/);
        } finally {
          await y.done();
        }
      });

      it(`(${m}) a writable folder inside another module's code, and a writable file of it, are refused`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        fs.mkdirSync(path.join(l.xCode, 'lib'));
        const inside = declaredAs(path.join(l.xCode, 'lib'));
        const file = declaredAs(path.join(l.xCode, 'index.js'));
        const y = await startY(l, mode, [{path: inside, access: 'rw'}, {path: file, access: 'rw'}], {hardened});
        try {
          assert.deepStrictEqual({start: y.start, inside: refusedFor(y.said, inside).length, file: refusedFor(y.said, file).length, code: codeOf(l)},
            {start: 'ok', inside: 1, file: 1, code: CODE});
        } finally {
          await y.done();
        }
      });

      it(`(${m}) one loaded with --loadModule from inside a writable folder: that folder is refused`, async function() {
        const l = layout(this, 'loadModule');
        if (l == null) return;
        const y = await startY(l, mode, [{path: declaredAs(l.W), access: 'rw'}], {hardened, loadModule: true});
        try {
          assert.deepStrictEqual({start: y.start, refused: refusedFor(y.said, declaredAs(l.W)).length}, {start: 'ok', refused: 1});
        } finally {
          await y.done();
        }
      });

      it(`(${m}) in a worker started for one session, the same folder is refused`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const y = await startY(l, mode, [{path: declaredAs(l.W), access: 'rw'}], {hardened, session: SID});
        try {
          assert.deepStrictEqual({start: y.start, refused: refusedFor(y.said, declaredAs(l.W)).length, code: codeOf(l)}, {start: 'ok', refused: 1, code: CODE});
        } finally {
          await y.done();
        }
      });

      it(`(${m}) a read-only declaration of that folder, and a writable folder beside the code, are kept`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const beside = path.join(l.base, 'W2');
        fs.mkdirSync(beside);
        const y = await startY(l, mode, [{path: declaredAs(l.W), access: 'r'}, {path: declaredAs(beside), access: 'rw'}], {hardened});
        try {
          const wrote = y.fsb == null ? null : await answer(y.fsb.broker.handle('writeFile', [declaredAs(path.join(beside, 'f')), 'y', 'w', 0o666]));
          assert.deepStrictEqual({start: y.start, refused: y.said.filter((s) => s.startsWith('refused ')), wrote}, {start: 'ok', refused: [], wrote: 'ok'});
        } finally {
          await y.done();
        }
      });

      // (the other order: y runs, declaring W writable, and x starts from
      // a folder inside it; the manager's list carries each module's
      // writable declarations, as main read them)
      it(`(${m}) a module whose code is inside a folder another module declares writable doesn't start, saying why`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        let start = 'ok';
        let message = '';
        let fsb = null;
        try {
          fsb = await createForWorker({name: 'x', mode, modulePath: l.xRoot, declared: [], knownDataPath: l.store,
            knownModules: [{name: 'x', root: l.xRoot}, {name: 'y', root: l.y, writable: [declaredAs(l.W)]}],
            options: {modulePath: l.mods, moduleDataPath: l.store, hardened}, report: () => {}});
        } catch (e) {
          start = (e && e.code) || String(e);
          message = String(e && e.message);
        } finally {
          if (fsb != null) await fsb.bridge.close().catch(() => {});
        }
        assert.deepStrictEqual({start, namesY: /\by\b/.test(message), namesW: message.includes(declaredAs(l.W))}, {start: 'MODULE_SANDBOX_REFUSED', namesY: true, namesW: true});
      });

      // (a module checked before it is loaded -- validation -- carries the
      // name it will load under, which may be a loaded module's: its own
      // code is the folder it starts from, never another one by that name)
      it(`(${m}) one starting from another folder under a loaded module's name: a writable folder over the loaded one's code is refused`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const cand = path.join(l.base, 'cand', 'x');
        fs.mkdirSync(cand, {recursive: true});
        fs.writeFileSync(path.join(cand, 'index.js'), CODE);
        const said = [];
        const got = await startOne({name: 'x', mode, modulePath: cand, declared: [{path: declaredAs(l.W), access: 'rw'}], knownDataPath: l.store,
          knownModules: [{name: 'x', root: l.xRoot}], options: {modulePath: l.mods, moduleDataPath: l.store, hardened},
          report: (rule, text) => said.push(`${rule} ${text}`)});
        assert.deepStrictEqual({start: got.start, refused: refusedFor(said, declaredAs(l.W)).length}, {start: 'ok', refused: 1});
      });

      it(`(${m}) one starting under the name of the loaded module that declares a folder writable, from inside that folder, doesn't start`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const cand = path.join(l.W, 'y');
        fs.mkdirSync(cand);
        fs.writeFileSync(path.join(cand, 'index.js'), CODE);
        const got = await startOne({name: 'y', mode, modulePath: cand, knownDataPath: l.store,
          knownModules: [{name: 'y', root: l.y, writable: [declaredAs(l.W)]}], options: {modulePath: l.mods, moduleDataPath: l.store, hardened}});
        assert.strictEqual(got.start, 'MODULE_SANDBOX_REFUSED');
      });
    }
  }

  // (the manager's list: each module the runtime knows, with what main read
  // it declares writable, one entry per file broker, under the folder it
  // runs from; two starting at once each see the other)
  describe('the manager\'s list', () => {
    const ModuleManager = require('../../lib/module-manager');
    const list = () => ({modules: {}, spawningModules: new Map()});

    it('carries what a module declared writable, read-only ones left out', () => {
      const mm = list();
      ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: '/srv/W', access: 'rw'}, {path: '/srv/R', access: 'r'}]}, '/mods/y', 'k1');
      ModuleManager.prototype.addSpawning.call(mm, 'y', 't1', '/mods/y');
      assert.deepStrictEqual(ModuleManager.prototype.knownModuleRoots.call(mm), [{name: 'y', root: path.resolve('/mods/y'), writable: ['/srv/W']}]);
    });

    it('keeps carrying it once the module is in no list, until its file broker is forgotten', () => {
      const mm = list();
      ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: '/srv/W', access: 'rw'}]}, '/mods/y', 'k1');
      ModuleManager.prototype.addSpawning.call(mm, 'y', 't1', '/mods/y');
      // (its load failed, or it was unloaded, its worker still ending)
      ModuleManager.prototype.retireSpawning.call(mm, 'y', 't1');
      const left = ModuleManager.prototype.knownModuleRoots.call(mm);
      ModuleManager.prototype.forgetWritable.call(mm, 'y', 'k1');
      assert.deepStrictEqual({left, after: ModuleManager.prototype.knownModuleRoots.call(mm)},
        {left: [{name: 'y', root: path.resolve('/mods/y'), writable: ['/srv/W']}], after: []});
    });

    it('carries it only on the folder that module runs from, not on another known by its name', () => {
      const mm = list();
      // (x known from its old folder -- a start plan's entry, say -- and
      // starting from a new one)
      mm.startLoad = [{name: 'x', path: '/old/x'}];
      ModuleManager.prototype.noteWritable.call(mm, 'x', {fs: [{path: '/new', access: 'rw'}]}, '/new/x', 'k1');
      ModuleManager.prototype.addSpawning.call(mm, 'x', 't1', '/new/x');
      const known = ModuleManager.prototype.knownModuleRoots.call(mm);
      assert.deepStrictEqual(known.map((k) => [k.root, k.writable]).sort(), [[path.resolve('/new/x'), ['/new']], [path.resolve('/old/x'), undefined]].sort());
    });

    it('carries what every file broker of a module can write, and drops each one\'s as it is forgotten', () => {
      const mm = list();
      ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: '/srv/A', access: 'rw'}]}, '/mods/y', 's1');
      ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: '/srv/B', access: 'rw'}]}, '/mods/y', 's2');
      ModuleManager.prototype.addSpawning.call(mm, 'y', 't1', '/mods/y');
      const writable = () => ModuleManager.prototype.knownModuleRoots.call(mm)[0].writable;
      const both = writable();
      ModuleManager.prototype.forgetWritable.call(mm, 'y', 's1');
      const one = writable();
      ModuleManager.prototype.forgetWritable.call(mm, 'y', 's2');
      assert.deepStrictEqual({both, one, none: writable()}, {both: ['/srv/A', '/srv/B'], one: ['/srv/B'], none: undefined});
    });

    for (const mode of ['enforce', 'audit']) {
      it(`(${mode}) two starting at once, x from inside the folder y declares writable: y's folder is refused, and x doesn't start`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const mm = list();
        const W = declaredAs(l.W);
        ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: W, access: 'rw'}]}, l.y, 'k-y');
        ModuleManager.prototype.addSpawning.call(mm, 'y', 't-y', l.y);
        ModuleManager.prototype.noteWritable.call(mm, 'x', {fs: []}, l.xRoot, 'k-x');
        ModuleManager.prototype.addSpawning.call(mm, 'x', 't-x', l.xRoot);
        const known = ModuleManager.prototype.knownModuleRoots.call(mm);
        const options = {modulePath: l.mods, moduleDataPath: l.store};
        const said = [];
        let y = null;
        let x = null;
        let xStart = 'ok';
        try {
          y = await createForWorker({name: 'y', mode, modulePath: l.y, declared: [{path: W, access: 'rw'}], knownModules: known, knownDataPath: l.store,
            options, report: (rule, text) => said.push(`${rule} ${text}`)});
          try {
            x = await createForWorker({name: 'x', mode, modulePath: l.xRoot, declared: [], knownModules: known, knownDataPath: l.store, options, report: () => {}});
          } catch (e) {
            xStart = (e && e.code) || String(e);
          }
        } finally {
          if (y != null) await y.bridge.close().catch(() => {});
          if (x != null) await x.bridge.close().catch(() => {});
        }
        assert.deepStrictEqual({yRefused: refusedFor(said, W).length, xStart, code: codeOf(l)}, {yRefused: 1, xStart: 'MODULE_SANDBOX_REFUSED', code: CODE});
      });

      it(`(${mode}) once y's file broker is made, a folder it declared that was refused is no longer counted: x then starts`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const mm = list();
        const W = declaredAs(l.W);
        const options = {modulePath: l.mods, moduleDataPath: l.store};
        ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: W, access: 'rw'}]}, l.y, 'k-y');
        ModuleManager.prototype.addSpawning.call(mm, 'y', 't-y', l.y);
        ModuleManager.prototype.addSpawning.call(mm, 'x', 't-x', l.xRoot);
        const y = await startOne({name: 'y', mode, modulePath: l.y, declared: [{path: W, access: 'rw'}], knownModules: ModuleManager.prototype.knownModuleRoots.call(mm),
          knownDataPath: l.store, options, keep: true});
        try {
          ModuleManager.prototype.forgetWritable.call(mm, 'y', 'k-y');
          ModuleManager.prototype.keptWritable.call(mm, 'y', y.fsb, l.y, y.fsb);
          const x = await startOne({name: 'x', mode, modulePath: l.xRoot, knownModules: ModuleManager.prototype.knownModuleRoots.call(mm), knownDataPath: l.store, options});
          assert.deepStrictEqual({y: y.start, x: x.start}, {y: 'ok', x: 'ok'});
        } finally {
          if (y.fsb != null) await y.fsb.bridge.close().catch(() => {});
        }
      });

      // (y's folder, not there yet, through a link: what y can write is the
      // place the link led to when y started, whatever the link says later)
      it(`(${mode}) a writable folder declared through a link and not there yet is counted by the place y was given: x installed there later doesn't start`, async function() {
        const l = layout(this, 'link');
        if (l == null) return;
        const M = path.join(l.base, 'M');
        const E = path.join(l.base, 'E');
        const L = path.join(l.base, 'L');
        fs.mkdirSync(M);
        fs.mkdirSync(E);
        fs.symlinkSync(M, L, 'dir');
        const W = declaredAs(path.join(L, 'sub'));
        const options = {modulePath: l.mods, moduleDataPath: l.store};
        const mm = list();
        ModuleManager.prototype.noteWritable.call(mm, 'y', {fs: [{path: W, access: 'rw'}]}, l.y, 'k-y');
        ModuleManager.prototype.addSpawning.call(mm, 'y', 't-y', l.y);
        const y = await startOne({name: 'y', mode, modulePath: l.y, declared: [{path: W, access: 'rw'}], knownModules: ModuleManager.prototype.knownModuleRoots.call(mm),
          knownDataPath: l.store, options, keep: true});
        try {
          const noted = ModuleManager.prototype.knownModuleRoots.call(mm);
          ModuleManager.prototype.forgetWritable.call(mm, 'y', 'k-y');
          ModuleManager.prototype.keptWritable.call(mm, 'y', y.fsb, l.y, y.fsb);
          const kept = ModuleManager.prototype.knownModuleRoots.call(mm);
          // (the link repointed; x installed where it led)
          fs.unlinkSync(L);
          fs.symlinkSync(E, L, 'dir');
          const xRoot = path.join(M, 'sub');
          fs.mkdirSync(xRoot);
          fs.writeFileSync(path.join(xRoot, 'index.js'), CODE);
          const xWith = (known) => startOne({name: 'x', mode, modulePath: xRoot, knownModules: known.concat([{name: 'x', root: xRoot}]), knownDataPath: l.store, options});
          assert.deepStrictEqual({y: y.start, noted: (await xWith(noted)).start, kept: (await xWith(kept)).start}, {y: 'ok', noted: 'ok', kept: 'MODULE_SANDBOX_REFUSED'});
        } finally {
          if (y.fsb != null) await y.fsb.bridge.close().catch(() => {});
        }
      });
    }
  });

  it('(off) nothing is compared: the folder is kept', async function() {
    const l = layout(this, 'link');
    if (l == null) return;
    const y = await startY(l, 'off', [{path: declaredAs(l.W), access: 'rw'}]);
    try {
      assert.deepStrictEqual({start: y.start, refused: y.said.filter((s) => s.startsWith('refused '))}, {start: 'ok', refused: []});
    } finally {
      await y.done();
    }
  });
});
