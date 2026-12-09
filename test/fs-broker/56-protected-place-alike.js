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
async function setup(mode, more) {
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
  const reports = [];
  const broker = new FsBroker(Object.assign({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`),
    deniedTrees: [at('prot')], installSecrets: at('inst'),
    denied: new DeniedSet([at('own', 'a', 'secret'), at('own', 'b', 'secret')], {platform: namespace.platform})}, more ? more(at) : {}));
  // (a path with its ".." kept: path.join would take it off by its text)
  const raw = (...p) => [base, ...p].join('/');
  return {base, at, raw, broker, reports, done: () => broker.closeAll()};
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
        // (the rule that answered: the protected folder's under audit, outside's under enforce)
        for (const p of [via('D/x'), via('E/x')]) assert.ok(t.reports.includes(`${mode === 'audit' ? 'denied' : 'outside'} ${p}`), `${p}: ${t.reports.join(', ')}`);
        if (mode === 'enforce') assert.ok(!t.reports.some((r) => r.startsWith('denied ')), t.reports.join(', '));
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
    // way another process re-points after the start: a call into it gets
    // one answer, never looked at, whether the way now leads to nothing or
    // to a folder -- the protected places judged or not)
    it(`${mode}: a declared folder whose way is re-pointed after the start is refused alike, whether it now leads to nothing or to a folder`, async() => {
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

    // (an operator's link whose target takes a ".." past a name in a
    // protected folder: answered alike whether that name is a folder, a file
    // or not there -- refused, never walked)
    it(`${mode}: a link whose target takes a ".." past a name in a protected folder answers alike, whatever that name is`, async() => {
      const t = await setup(mode);
      try {
        fs.writeFileSync(t.at('prot', 'Fi'), 'a file');
        fs.symlinkSync(t.raw('prot', 'D', '..', '..', 'free'), t.at('data', 'dd-folder'));
        fs.symlinkSync(t.raw('prot', 'Fi', '..', '..', 'free'), t.at('data', 'dd-file'));
        fs.symlinkSync(t.raw('prot', 'E', '..', '..', 'free'), t.at('data', 'dd-absent'));
        await alike(t, [['/data/dd-folder/D/x', '/data/dd-absent/D/x'], ['/data/dd-folder/D/x', '/data/dd-file/D/x']], refused);
      } finally { await t.done(); }
    });

    // (a hard link whose source is past the module's own link to nothing in
    // its folder: not there, as anywhere in its folder; no protected place
    // is involved, so nothing is reported denied)
    it(`${mode}: a hard link from past the module's own link to nothing: not there (ENOENT), nothing denied`, async() => {
      const t = await setup(mode, (at) => { fs.mkdirSync(at('pins')); return {pinsDir: at('pins')}; });
      try {
        fs.symlinkSync('releases/v2', t.at('data', 'cur'));
        const code = await t.broker.handle('link', ['/data/cur/f', '/data/g']).then(() => 'ok', (e) => e.code);
        assert.strictEqual(code, 'ENOENT', t.reports.join(', '));
        assert.ok(!t.reports.some((r) => r.startsWith('denied ')), t.reports.join(', '));
        assert.deepStrictEqual(fs.readdirSync(t.at('data')).sort(), ['cur', 'in-free', 'in-nothing', 'in-prot']);
      } finally { await t.done(); }
    });

    // (the controls: a folder nothing protects. Under enforce it answers as
    // outside whatever is there, by any way it is named; under audit a look
    // outside is the host's own answer)
    it(`${mode}: a folder nothing protects, named through an operator's link or a link in the module's own folder`, async() => {
      const t = await setup(mode);
      try {
        const pairs = [[t.at('to-free', 'D', 'x'), t.at('to-free', 'E', 'x')], [t.at('to-free', 'D', 'x'), t.at('to-free', 'E', 'F', 'x')],
          ['/data/in-free/D/x', '/data/in-free/E/x'], ['/data/in-free/D/x', '/data/in-free/E/F/x']];
        if (mode === 'enforce') await alike(t, pairs, 'ENOENT');
        else {
          for (const op of ['stat', 'lstat']) {
            for (const [there, missing] of pairs) {
              assert.deepStrictEqual((await answerOf(t.broker, op, there)).ok, true, `${op}: ${there}`);
              assert.strictEqual((await answerOf(t.broker, op, missing)).code, 'ENOENT', `${op}: ${missing}`);
            }
          }
        }
        // (reported, in both modes: outside by an operator's link, escape
        // through the module's own folder; never denied)
        for (const [there, missing] of pairs) {
          for (const p of [there, missing]) assert.ok(t.reports.includes(`${p.startsWith('/data/') ? 'escape' : 'outside'} ${p}`), `${p}: ${t.reports.join(', ')}`);
        }
        assert.ok(!t.reports.some((r) => r.startsWith('denied ')), t.reports.join(', '));
      } finally { await t.done(); }
    });
  }

  tmp.hooks();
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

  // (a name the walk can't examine for any reason but its absence can't be
  // told a link or not: thrown, naming it, by both drivers)
  it('a name whose lstat fails other than missing: thrown, naming it', async() => {
    const p = t.at('prot', 'D', 'x');
    const refused = () => Object.assign(new Error('refused'), {code: 'EACCES'});
    const notThere = () => Object.assign(new Error('not there'), {code: 'ENOENT'});
    const fsOps = {
      sync: {realpath: (q) => { if (q === p) throw notThere(); return SYNC.realpath(q); }, lstat: (q) => { if (q === p) throw refused(); return SYNC.lstat(q); }},
      async: {realpath: async(q) => { if (q === p) throw notThere(); return ASYNC.realpath(q); }, lstat: async(q) => { if (q === p) throw refused(); return ASYNC.lstat(q); }},
    };
    const got = [];
    for (const run of [() => realOrAncestorSync(p, path, fsOps.sync), () => realOrAncestor(p, path, fsOps.async)]) {
      try { got.push(await run()); } catch (e) { got.push([e.code, e.examined]); }
    }
    assert.deepStrictEqual(got, [['EACCES', p], ['EACCES', p]]);
  });

  tmp.hooks();
});

describe('fs-broker 56: the denied set\'s own rules, and which audit answers are walked', function() {
  this.timeout(60000);
  let t = null;
  before(async function() { if (WIN) this.skip(); t = await setup('audit'); });
  after(async() => { if (t != null) await t.done(); });

  // (only a root whose held way moved is answered without a look; a check
  // that failed with no errno, or Node's refusal, is walked like any other
  // path that failed on its way out)
  describe('a check answer stubbed on this broker', () => {
    let answer = null;
    before(() => { t.broker.checkHost = async() => answer; });
    after(() => { delete t.broker.checkHost; });   // (back to the prototype's)

    it('audit: an unresolved answer with no errno of its own is walked; one marked unlooked is not', async() => {
      const as = {escape: true, unresolved: true, loc: null, ident: null, code: 'ENOENT', said: true};
      const got = {};
      for (const [name, chk] of [['no errno', as], ['unlooked', Object.assign({unlooked: true}, as)]]) {
        answer = chk;
        got[name] = (await answerOf(t.broker, 'stat', '/data/in-prot/E/x')).code;
      }
      assert.deepStrictEqual(got, {'no errno': 'EACCES', unlooked: 'ENOENT'});
    });
  });

  // (the model refusing a path by its name refuses every call on it: it
  // reaches nothing, and is located as given, not closed)
  describe('a permission model that refuses every name', () => {
    before(() => {
      assert.ok(process.permission == null, 'no permission model on before the row');
      process.permission = {has: () => false};
    });
    after(() => { delete process.permission; });

    it('a walk refused by the permission model, of a path it refuses by name: located as given, not closed', async() => {
      const {locateOutside, hostRules} = require('../../lib/fs-broker/denied');
      const refusedByNode = () => Object.assign(new Error('Access to this API has been restricted.'), {code: 'ERR_ACCESS_DENIED'});
      const hostFs = {realpath: async() => { throw refusedByNode(); }, lstat: async() => { throw refusedByNode(); }, stat: async() => { throw refusedByNode(); }};
      const got = [];
      for (const follow of [true, false]) {
        const at = await locateOutside(t.at('prot', 'D', 'x'), follow, hostRules({hostFs}));
        got.push([at.closed, at.loc]);
      }
      assert.deepStrictEqual(got, [[false, t.at('prot', 'D', 'x')], [false, t.at('prot', 'D', 'x')]]);
    });
  });

  // (a denied file configured by a spelling through a link: matched by that
  // spelling too, not only by its real path -- under enforce the text is
  // all there is to match)
  it('a denied file is matched by its configured spelling as well as its real path', async() => {
    const d = new DeniedSet([t.at('to-own', 'a', 'secret')]);
    assert.deepStrictEqual([await d.matches(t.at('to-own', 'a', 'secret'), null), await d.matches(t.at('own', 'a', 'secret'), null)], [true, true]);
  });

  // (a name on the way that can't be examined: the walk throws, and the
  // broker's locator catches it -- closed, located as given -- so a denied
  // set counts it as a denied file)
  it('a name on the way that can\'t be examined: located as given, closed, and counted as a denied file', async() => {
    const {locateOutside, hostRules} = require('../../lib/fs-broker/denied');
    const gone = t.at('free', 'gone');
    const p = path.join(gone, 'x');
    const refused = () => Object.assign(new Error('refused'), {code: 'EACCES'});
    const hostFs = {
      realpath: (q) => fs.promises.realpath(q),
      lstat: async(q, o) => { if (q === gone) throw refused(); return fs.promises.lstat(q, o); },
      stat: (q, o) => fs.promises.stat(q, o),
    };
    const got = [];
    for (const follow of [true, false]) {
      const at = await locateOutside(p, follow, hostRules({hostFs}));
      got.push([at.closed, at.loc]);
    }
    assert.deepStrictEqual(got, [[true, p], [true, p]]);
    const d = new DeniedSet([t.at('own', 'a', 'secret')], {hostFs});
    assert.strictEqual(await d.matchesOutside(p, true), true);
  });

  it('matchesOutside: a path whose walk can\'t tell where it leads counts as a denied file (closed)', async() => {
    const d = new DeniedSet([t.at('own', 'a', 'secret')]);
    assert.deepStrictEqual([await d.matchesOutside(t.at('to-nothing', 'x'), true), await d.matchesOutside(t.at('to-nothing', 'x'), false),
      await d.matchesOutside(t.at('free', 'D', 'x'), true)], [true, true, false]);
  });

  tmp.hooks();
});
