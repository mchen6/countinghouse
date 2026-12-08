'use strict';

// A protected place answers alike whether a name in it is there or not, by
// whichever way the module names it: under enforce as outside (ENOENT),
// under audit as refused (EACCES).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {DeniedSet} = require('../../lib/fs-broker/denied');
const tmp = require('../helpers/test-tmp').forFile(['protected-alike-']);

const LINUX = process.platform === 'linux';
const WIN = process.platform === 'win32';

// base holds app, data, tmp (the module's roots) and w (a declared folder);
// prot, a protected tree holding D/x and D2/F/x; inst, an install holding
// .keep/x; own, a folder whose a/secret and b/secret are always denied (b/ is
// never made); free, a folder nothing protects, holding D/x. Each of prot,
// inst, own and free has an operator's link to it beside it (to-prot, ...);
// data holds links to prot and to free (in-prot, in-free), as an operator
// could have left them. to-nothing, beside them, and data's in-nothing are
// links to nothing.
async function setup(mode) {
  const base = fs.realpathSync(tmp.mkdtemp('protected-alike-'));
  const at = (...p) => path.join(base, ...p);
  for (const d of ['app', 'data', 'tmp', 'w', 'prot/D', 'prot/D2/F', 'inst/.keep', 'own/a', 'free/D']) fs.mkdirSync(at(d), {recursive: true});
  for (const f of ['prot/D/x', 'prot/D2/F/x', 'inst/.keep/x', 'own/a/secret', 'free/D/x']) fs.writeFileSync(at(f), 'there');
  for (const d of ['prot', 'inst', 'own', 'free']) fs.symlinkSync(at(d), at(`to-${d}`), 'dir');
  fs.symlinkSync(at('prot'), at('data', 'in-prot'), 'dir');
  fs.symlinkSync(at('free'), at('data', 'in-free'), 'dir');
  fs.symlinkSync(at('gone'), at('to-nothing'), 'dir');
  fs.symlinkSync(at('gone'), at('data', 'in-nothing'), 'dir');
  const namespace = createNamespace({moduleRoot: at('app'), dataDir: at('data'), tmpDir: at('tmp'), mode,
    declared: [{path: at('w'), access: 'rw'}], protectedPaths: []});
  await namespace.prepare();
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {},
    deniedTrees: [at('prot')], installSecrets: at('inst'),
    denied: new DeniedSet([at('own', 'a', 'secret'), at('own', 'b', 'secret')], {platform: namespace.platform})});
  // (a path with its ".." kept: path.join would take it off by its text)
  const raw = (...p) => [base, ...p].join('/');
  return {base, at, raw, broker, done: () => broker.closeAll()};
}

// The module's whole answer, its path's own spelling taken out: its code
// and every other field it carries.
async function answerOf(broker, op, p) {
  try {
    await broker.handle(op, [p]);
    return {ok: true};
  } catch (e) {
    const out = {};
    for (const k of Object.getOwnPropertyNames(e)) {
      if (k === 'stack') continue;
      out[k] = (typeof(e[k]) === 'string') ? e[k].split(p).join('<p>') : e[k];
    }
    return out;
  }
}

// each [there, not there] pair answers alike, with code expected
async function alike(t, pairs, expected) {
  for (const op of ['stat', 'lstat']) {
    for (const [there, missing] of pairs) {
      const a = await answerOf(t.broker, op, there);
      const b = await answerOf(t.broker, op, missing);
      assert.deepStrictEqual(b, a, `${op}: ${missing} (not there) against ${there} (there)`);
      assert.strictEqual(a.code, expected, `${op}: ${there}: ${JSON.stringify(a)}`);
    }
  }
}

describe('fs-broker 56: a protected place answers alike whether a name in it is there or not', function() {
  this.timeout(60000);
  tmp.hooks();
  before(function() { if (WIN) this.skip(); }); // (links made by the test; the Windows path rules have their own files)

  for (const mode of ['enforce', 'audit']) {
    const refused = mode === 'enforce' ? 'ENOENT' : 'EACCES';

    it(`${mode}: a protected folder named by another path to it`, async function() {
      if (!LINUX) return this.skip();
      const t = await setup(mode);
      try {
        const via = (p) => `/proc/self/root${t.at(p)}`;
        await alike(t, [[via('prot/D/x'), via('prot/E/x')], [via('prot/D2/F/x'), via('prot/E/F/x')], [via('prot/D2/F/x'), via('prot/D2/G/H/x')]], refused);
      } finally { await t.done(); }
    });

    it(`${mode}: a protected folder named through an operator's link, at one name not there and more`, async() => {
      const t = await setup(mode);
      try {
        const via = (p) => t.at('to-prot', p);
        await alike(t, [[via('D/x'), via('E/x')], [via('D2/F/x'), via('E/F/x')], [via('D2/F/x'), via('D2/G/H/x')]], refused);
      } finally { await t.done(); }
    });

    it(`${mode}: the install's own entries and an always-denied file, named through an operator's link`, async() => {
      const t = await setup(mode);
      try {
        await alike(t, [[t.at('to-inst', '.keep', 'x'), t.at('to-inst', '.gone', 'x')], [t.at('to-own', 'a', 'secret'), t.at('to-own', 'b', 'secret')]], refused);
      } finally { await t.done(); }
    });

    it(`${mode}: a protected folder reached through a link in the module's own folder, at one name not there and more`, async() => {
      const t = await setup(mode);
      try {
        await alike(t, [['/data/in-prot/D/x', '/data/in-prot/E/x'], ['/data/in-prot/D2/F/x', '/data/in-prot/E/F/x']], refused);
      } finally { await t.done(); }
    });

    it(`${mode}: a declared folder replaced by a link to a protected folder since it was found`, async() => {
      const t = await setup(mode);
      try {
        fs.renameSync(t.at('w'), t.at('w-was'));
        fs.symlinkSync(t.at('prot'), t.at('w'), 'dir');
        await alike(t, [[t.at('w', 'D', 'x'), t.at('w', 'E', 'x')], [t.at('w', 'D2', 'F', 'x'), t.at('w', 'E', 'F', 'x')]], 'EACCES');
      } finally { await t.done(); }
    });

    // (where a path leads can't be told: refused under audit, whatever is
    // there; outside under enforce. A ".." in the module's own path is taken
    // off by its text before the broker: one past a name not there reaches
    // it only in a link's target, the walk's own rows below)
    it(`${mode}: a link to nothing on the way answers as a protected folder does`, async() => {
      const t = await setup(mode);
      try {
        await alike(t, [[t.at('to-prot', 'D', 'x'), t.at('to-nothing', 'x')]], refused);
        await alike(t, [['/data/in-prot/D/x', '/data/in-nothing/x']], refused);
      } finally { await t.done(); }
    });

    // (a declared folder reached through a link in a writable folder, whose
    // way another process re-points after the start: a call into it answers
    // as outside, one answer never looked at, whether the way now leads to
    // nothing or to a folder -- the protected places judged or not)
    it(`${mode}: a declared folder whose way is re-pointed after the start answers as outside (ENOENT), whether it now leads to nothing or to a folder`, async() => {
      const got = {};
      for (const leads of ['nothing', 'folder']) {
        const base = fs.realpathSync(tmp.mkdtemp('protected-alike-'));
        const at = (...p) => path.join(base, ...p);
        for (const d of ['app', 'data', 'tmp', 'prot', 'W/real/cache', 'elsewhere/cache']) fs.mkdirSync(at(d), {recursive: true});
        fs.writeFileSync(at('elsewhere', 'cache', 'f'), 'there');
        fs.symlinkSync('real', at('W', 'l'));
        const cache = at('W', 'l', 'cache');
        const namespace = createNamespace({moduleRoot: at('app'), dataDir: at('data'), tmpDir: at('tmp'), mode,
          declared: [{path: at('W'), access: 'rw'}, {path: cache, access: 'rw'}], protectedPaths: []});
        await namespace.prepare();
        const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: () => {}, deniedTrees: [at('prot')]});
        try {
          fs.unlinkSync(at('W', 'l'));
          fs.symlinkSync(leads === 'nothing' ? at('gone') : at('elsewhere'), at('W', 'l'));
          got[leads] = {stat: (await answerOf(broker, 'stat', path.join(cache, 'f'))).code, lstat: (await answerOf(broker, 'lstat', path.join(cache, 'f'))).code};
        } finally { await broker.closeAll(); }
      }
      assert.deepStrictEqual(got, {nothing: {stat: 'ENOENT', lstat: 'ENOENT'}, folder: {stat: 'ENOENT', lstat: 'ENOENT'}});
    });

    // (the controls: a folder nothing protects. Under enforce it answers as
    // outside whatever is there, by any way it is named; under audit a look
    // outside is the host's own answer)
    it(`${mode}: a folder nothing protects, named through an operator's link or a link in the module's own folder`, async() => {
      const t = await setup(mode);
      try {
        const pairs = [[t.at('to-free', 'D', 'x'), t.at('to-free', 'E', 'x')], [t.at('to-free', 'D', 'x'), t.at('to-free', 'E', 'F', 'x')],
          ['/data/in-free/D/x', '/data/in-free/E/x'], ['/data/in-free/D/x', '/data/in-free/E/F/x']];
        if (mode === 'enforce') return await alike(t, pairs, 'ENOENT');
        for (const op of ['stat', 'lstat']) {
          for (const [there, missing] of pairs) {
            assert.deepStrictEqual((await answerOf(t.broker, op, there)).ok, true, `${op}: ${there}`);
            assert.strictEqual((await answerOf(t.broker, op, missing)).code, 'ENOENT', `${op}: ${missing}`);
          }
        }
      } finally { await t.done(); }
    });
  }
});

describe('fs-broker 56: a path\'s nearest folder that is there (lib/real-or-ancestor.js)', () => {
  const {realOrAncestor, realOrAncestorSync} = require('../../lib/real-or-ancestor');
  const SYNC = {realpath: (p) => fs.realpathSync.native(p), lstat: (p) => fs.lstatSync(p)};
  const ASYNC = {realpath: (p) => fs.promises.realpath(p), lstat: (p) => fs.promises.lstat(p)};
  // both drivers, the same answer: a path, or the code thrown
  async function walked(p, fsOps) {
    const pair = [];
    for (const run of [() => realOrAncestorSync(p, path, fsOps ? fsOps.sync : SYNC), () => realOrAncestor(p, path, fsOps ? fsOps.async : ASYNC)]) {
      try { pair.push(await run()); } catch (e) { pair.push(`throws ${e.code}`); }
    }
    assert.strictEqual(pair[1], pair[0], `${p}: the async walk against the sync one`);
    return pair[0];
  }
  let t = null;
  before(async function() { if (WIN) this.skip(); t = await setup('audit'); });
  after(async() => { if (t != null) await t.done(); });

  it('a path not there: its nearest folder there, by its real path, and the rest as given', async() => {
    assert.strictEqual(await walked(t.at('to-prot', 'E', 'F', 'x')), t.at('prot', 'E', 'F', 'x'));
    assert.strictEqual(await walked(t.at('prot', 'D', 'x')), t.at('prot', 'D', 'x'));
  });

  it('a ".." after a link is the kernel\'s, never taken off by its text', async() => {
    assert.strictEqual(await walked(t.raw('data', 'in-prot', '..', 'E')), t.at('E'));
  });

  it('a link to nothing on the way, or a ".." past a name not there: thrown', async() => {
    assert.strictEqual(await walked(t.at('to-nothing', 'x')), 'throws ENOENT');
    assert.strictEqual(await walked(t.raw('prot', 'E', '..', 'D')), 'throws ENOENT');
  });

  // (Node's permission model refusing the walk of a path whose name it
  // grants -- here no model is on, so every name counts as granted: where
  // the path leads was never learned, so it is closed, refused)
  it('a walk refused by the permission model, of a path whose name is granted: closed', async() => {
    const {locateOutside, hostRules} = require('../../lib/fs-broker/denied');
    const refusedByNode = () => Object.assign(new Error('Access to this API has been restricted.'), {code: 'ERR_ACCESS_DENIED'});
    const hostFs = {realpath: async() => { throw refusedByNode(); }, lstat: async() => { throw refusedByNode(); }, stat: async() => { throw refusedByNode(); }};
    assert.ok(process.permission == null, 'this row runs with no permission model on');
    for (const follow of [true, false]) {
      const at = await locateOutside(t.at('prot', 'D', 'x'), follow, hostRules({hostFs}));
      assert.deepStrictEqual([at.closed, at.loc], [true, t.at('prot', 'D', 'x')], `follow ${follow}`);
    }
  });

  it('any error but a name not there: thrown', async() => {
    const refused = () => Object.assign(new Error('refused'), {code: 'EACCES'});
    const fsOps = {sync: {realpath: () => { throw refused(); }, lstat: SYNC.lstat}, async: {realpath: async() => { throw refused(); }, lstat: ASYNC.lstat}};
    assert.strictEqual(await walked(t.at('prot', 'E', 'x'), fsOps), 'throws EACCES');
  });
});
