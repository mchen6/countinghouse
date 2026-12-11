'use strict';

// A declared folder is where it was found at start, by where its declared
// way led and the folder holding it there: where its declared way now leads
// elsewhere, every call into it answers as outside, whatever is there, and
// nothing is made there.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const brokerLib = require('../../lib/fs-broker/broker');
const {FsBroker} = brokerLib;
const tmp = require('../helpers/test-tmp').forFile(['root-identity-']);

const WIN = process.platform === 'win32';
// (a declared folder as a module names it: on Windows its path on the
// working directory's drive, with no drive letter and '/' between names;
// a path with a drive letter is outside, as the namespace takes it)
const declaredAs = (p) => (WIN ? p.slice(2).split(path.sep).join('/') : p);
const sameDrive = (p) => !WIN || p.slice(0, 2).toUpperCase() === process.cwd().slice(0, 2).toUpperCase();

// (a name the broker takes but the volume doesn't: 256 bytes, past the 255
// a name holds here; a recursive mkdir makes the folders above it, then
// fails)
const PAST_VOLUME = '\u00e9'.repeat(128);
const answer = (pr) => pr.then(() => 'ok', (e) => e.code || String(e));

// base holds app, data, tmp; v1/work (the declared folder's place at start,
// holding x), H (another folder, outside every root), and cur, an
// operator's link to v1. `declare` names the declared folder (cur/work
// unless given); `make` adds to the layout before the namespace is prepared.
async function setup(ctx, mode, {declare, make, hooks} = {}) {
  const base = fs.realpathSync(tmp.mkdtemp('root-identity-'));
  if (!sameDrive(base)) ctx.skip();
  const dirs = {base, app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'),
    v1: path.join(base, 'v1'), H: path.join(base, 'H'), cur: path.join(base, 'cur')};
  for (const k of ['app', 'data', 'tmp']) fs.mkdirSync(dirs[k]);
  fs.mkdirSync(path.join(dirs.v1, 'work'), {recursive: true});
  fs.writeFileSync(path.join(dirs.v1, 'work', 'x'), 'in place');
  fs.mkdirSync(dirs.H);
  fs.symlinkSync(dirs.v1, dirs.cur, 'dir');
  if (make != null) make(dirs);
  const declared = declaredAs(declare != null ? declare(dirs) : path.join(dirs.cur, 'work'));
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode,
    declared: [{path: declared, access: 'rw'}], protectedPaths: []});
  await namespace.prepare();
  const reports = [];
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', hooks, report: (rule, target) => reports.push(`${rule} ${target}`)});
  return {dirs, declared, broker, reports, done: () => broker.closeAll()};
}

// (cur, the operator's link, led to `to` instead)
const repoint = (dirs, to) => { fs.unlinkSync(dirs.cur); fs.symlinkSync(to, dirs.cur, 'dir'); };

describe('fs-broker 54: a declared folder is where it was found at start', function() {
  this.timeout(30000);
  tmp.hooks();

  for (const mode of ['enforce', 'audit']) {
    // (a write outside answers by the mode; a look outside, ENOENT in both)
    const out = mode === 'enforce' ? 'ENOENT' : 'EACCES';

    it(`(${mode}) where its way now leads to another folder, a recursive mkdir in it answers as outside and makes nothing`, async function() {
      const t = await setup(this, mode, {make: (d) => fs.mkdirSync(path.join(d.H, 'work'))});
      try {
        repoint(t.dirs, t.dirs.H);
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/n1/n2`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.H, 'work', 'n1')), said: t.reports.some((r) => r.startsWith('escape '))},
          {got: out, there: false, said: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) the same where the other folder has no such folder: nothing is made there`, async function() {
      const t = await setup(this, mode);
      try {
        repoint(t.dirs, t.dirs.H);
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/m1/m2`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.H, 'work'))}, {got: out, there: false});
      } finally { await t.done(); }
    });

    it(`(${mode}) a look into it answers alike whatever the other folder holds`, async function() {
      const got = {};
      for (const holds of ['x', 'nothing']) {
        const t = await setup(this, mode, {make: (d) => {
          fs.mkdirSync(path.join(d.H, 'work'));
          if (holds === 'x') fs.writeFileSync(path.join(d.H, 'work', 'x'), 'outside');
        }});
        try {
          repoint(t.dirs, t.dirs.H);
          got[holds] = [await answer(t.broker.handle('stat', [`${t.declared}/x`])), await answer(t.broker.handle('readFile', [`${t.declared}/x`]))];
        } finally { await t.done(); }
      }
      assert.deepStrictEqual(got, {x: ['ENOENT', 'ENOENT'], nothing: ['ENOENT', 'ENOENT']});
    });

    it(`(${mode}) led elsewhere between its check and the call: answers as outside, and the operator is told what may be left there`, async function() {
      const got = {};
      // (the other folder holding a folder of the declared one's name, or not)
      for (const holds of ['work', 'nothing']) {
        let t = null;
        const hooks = {afterCheck: async(syscall) => { if (syscall === 'mkdir') repoint(t.dirs, t.dirs.H); }};
        t = await setup(this, mode, {hooks, make: (d) => { if (holds === 'work') fs.mkdirSync(path.join(d.H, 'work')); }});
        try {
          const made = [path.join(t.dirs.H, 'work', 'w1', 'w2'), path.join(t.dirs.H, 'work', 'w1')].concat(holds === 'work' ? [] : [path.join(t.dirs.H, 'work')]);
          got[holds] = {got: await answer(t.broker.handle('mkdir', [`${t.declared}/w1/w2`, {recursive: true}])),
            told: t.reports.includes(`escape ${t.declared}/w1/w2 (may be left: ${made.join(', ')})`),
            inPlace: fs.existsSync(path.join(t.dirs.v1, 'work', 'w1'))};
        } finally { await t.done(); }
      }
      assert.deepStrictEqual(got, {work: {got: out, told: true, inPlace: false}, nothing: {got: out, told: true, inPlace: false}});
    });

    it(`(${mode}) a folder above it renamed, and another made at its name: answers as outside`, async function() {
      const t = await setup(this, mode);
      try {
        fs.renameSync(t.dirs.v1, `${t.dirs.v1}-old`);
        fs.mkdirSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.v1, 'work', 'q'))}, {got: out, there: false});
      } finally { await t.done(); }
    });

    it(`(${mode}) there at start and gone since, the folder holding it the one found then: a write in it answers that it isn't there, and nothing is said`, async function() {
      const t = await setup(this, mode);
      try {
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        const got = await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, said: t.reports, there: fs.existsSync(path.join(t.dirs.v1, 'work'))}, {got: 'ENOENT', said: [], there: false});
      } finally { await t.done(); }
    });

    it(`(${mode}) gone since start and made again by the module in the same place: in place, and works`, async function() {
      const t = await setup(this, mode);
      try {
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        const made = await answer(t.broker.handle('mkdir', [t.declared]));
        const inner = await answer(t.broker.handle('mkdir', [`${t.declared}/a/b`, {recursive: true}]));
        const write = await answer(t.broker.handle('writeFile', [`${t.declared}/a/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({made, inner, write, said: t.reports, there: fs.existsSync(path.join(t.dirs.v1, 'work', 'a', 'f'))},
          {made: 'ok', inner: 'ok', write: 'ok', said: [], there: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) removed and made again between two calls: in place`, async function() {
      const t = await setup(this, mode);
      try {
        const first = await answer(t.broker.handle('mkdir', [`${t.declared}/a/b`, {recursive: true}]));
        const was = fs.statSync(path.join(t.dirs.v1, 'work')).ino;
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        // (a file made first, so the folder made again isn't given the id the
        // first had, as a volume may)
        fs.writeFileSync(path.join(t.dirs.v1, 'taken'), '');
        fs.mkdirSync(path.join(t.dirs.v1, 'work'));
        if (fs.statSync(path.join(t.dirs.v1, 'work')).ino === was) {
          this.test.title += ' -- skipped: the volume gave the folder made again the id the first had';
          return this.skip();
        }
        const second = [await answer(t.broker.handle('mkdir', [`${t.declared}/c/d`, {recursive: true}])),
          await answer(t.broker.handle('writeFile', [`${t.declared}/c/f`, 'module', 'w', 0o666]))];
        assert.deepStrictEqual({first, second, said: t.reports, there: fs.existsSync(path.join(t.dirs.v1, 'work', 'c', 'f'))},
          {first: 'ok', second: ['ok', 'ok'], said: [], there: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) gone since start, and the folder holding it renamed and another made at its name: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.v1, 'work')});
      try {
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        fs.renameSync(t.dirs.v1, `${t.dirs.v1}-old`);
        fs.mkdirSync(t.dirs.v1);
        const got = await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, told: t.reports.some((r) => r.startsWith('escape ')), there: fs.existsSync(path.join(t.dirs.v1, 'work'))}, {got: out, told: true, there: false});
      } finally { await t.done(); }
    });

    it(`(${mode}) declared by a link at its own name, the folder it leads to gone since: a write in it answers that it isn't there, and nothing is said`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.base, 'lw'), make: (d) => fs.symlinkSync(path.join(d.v1, 'work'), path.join(d.base, 'lw'), 'dir')});
      try {
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        const got = await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, said: t.reports}, {got: 'ENOENT', said: []});
      } finally { await t.done(); }
    });

    it(`(${mode}) a recursive mkdir through a link in /data that leads into it to nothing answers with its own reason, and nothing is said`, async function() {
      const t = await setup(this, mode, {make: (d) => fs.symlinkSync(path.join(d.v1, 'work', 'none', 'sub'), path.join(d.data, 'lnk'), 'dir')});
      try {
        const got = await answer(t.broker.handle('mkdir', ['/data/lnk/c', {recursive: true}]));
        assert.deepStrictEqual({said: t.reports, there: fs.existsSync(path.join(t.dirs.v1, 'work', 'none'))}, {said: [], there: false}, got);
        assert.notStrictEqual(got, 'ok');
      } finally { await t.done(); }
    });

    it(`(${mode}) declared by a link at its own name, that link pointed at another folder: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.base, 'lw'), make: (d) => { fs.symlinkSync(path.join(d.v1, 'work'), path.join(d.base, 'lw'), 'dir'); fs.mkdirSync(path.join(d.H, 'work')); }});
      try {
        fs.unlinkSync(path.join(t.dirs.base, 'lw'));
        fs.symlinkSync(path.join(t.dirs.H, 'work'), path.join(t.dirs.base, 'lw'), 'dir');
        const got = [await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}])), await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]))];
        assert.deepStrictEqual({got, there: fs.readdirSync(path.join(t.dirs.H, 'work'))}, {got: [out, out], there: []});
      } finally { await t.done(); }
    });

    it(`(${mode}) declared by a link at its own name, that link pointed at a folder beside the first: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.base, 'lw'), make: (d) => { fs.symlinkSync(path.join(d.v1, 'work'), path.join(d.base, 'lw'), 'dir'); fs.mkdirSync(path.join(d.v1, 'other')); }});
      try {
        fs.unlinkSync(path.join(t.dirs.base, 'lw'));
        fs.symlinkSync(path.join(t.dirs.v1, 'other'), path.join(t.dirs.base, 'lw'), 'dir');
        const got = [await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}])), await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]))];
        assert.deepStrictEqual({got, there: fs.readdirSync(path.join(t.dirs.v1, 'other'))}, {got: [out, out], there: []});
      } finally { await t.done(); }
    });

    it(`(${mode}) a declared folder replaced by a file at the same path: answers as outside`, async function() {
      const t = await setup(this, mode);
      try {
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        fs.writeFileSync(path.join(t.dirs.v1, 'work'), 'a file');
        const got = await answer(t.broker.handle('writeFile', [t.declared, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, told: t.reports.some((r) => r.startsWith('escape ')), there: fs.readFileSync(path.join(t.dirs.v1, 'work'), 'utf8')},
          {got: out, told: true, there: 'a file'});
      } finally { await t.done(); }
    });

    it(`(${mode}) declared by its real path, a link put where a folder above it was: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.v1, 'work'), make: (d) => fs.mkdirSync(path.join(d.H, 'work'))});
      try {
        fs.renameSync(t.dirs.v1, `${t.dirs.v1}-old`);
        fs.symlinkSync(t.dirs.H, t.dirs.v1, 'dir');
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.H, 'work', 'q'))}, {got: out, there: false});
      } finally { await t.done(); }
    });

    // (identity, process-wide, stubbed in before() and restored in after())
    describe(`(${mode}) on a volume that gives no file ids`, () => {
      let saved = null;
      before(() => {
        saved = {...brokerLib.identity};
        Object.assign(brokerLib.identity, {known: () => false, sameKnownFile: () => false, differentKnownFile: () => false, untoldFile: () => true});
      });
      after(() => { if (saved != null) Object.assign(brokerLib.identity, saved); });

      it(`(${mode}) on a volume that gives no file ids, where its way now leads to another folder: answers as outside`, async function() {
        const t = await setup(this, mode, {make: (d) => fs.mkdirSync(path.join(d.H, 'work'))});
        try {
          repoint(t.dirs, t.dirs.H);
          const got = await answer(t.broker.handle('mkdir', [`${t.declared}/n1/n2`, {recursive: true}]));
          assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.H, 'work', 'n1'))}, {got: out, there: false});
        } finally { await t.done(); }
      });
    });

    // (fs/promises' mkdir, symlink and link, process-wide, wrapped in
    // before() and restored in after(): `ahead` runs just ahead of the call,
    // after every check)
    describe(`(${mode}) where its way leads elsewhere once checked`, () => {
      const fsp = require('fs/promises');
      const kept = {};
      let ahead = null;
      let refused = null;
      let refusals = 0;
      before(() => {
        for (const k of ['mkdir', 'symlink', 'link']) {
          kept[k] = fsp[k];
          fsp[k] = async(...args) => { if (ahead != null) { const f = ahead; ahead = null; f(); } return kept[k](...args); };
        }
        kept.realpath = fsp.realpath;
        fsp.realpath = async(p, ...rest) => {
          if (refused != null && (String(p) === refused || String(p) === declaredAs(refused))) {
            refusals += 1;
            throw Object.assign(new Error(`Access to this API has been restricted: ${p}`), {code: 'ERR_ACCESS_DENIED'});
          }
          return kept.realpath(p, ...rest);
        };
      });
      after(() => { Object.assign(fsp, kept); ahead = null; refused = null; refusals = 0; });

      for (const [call, args] of [['mkdir', (d) => [`${d}/w1`]], ['symlink', (d) => ['x', `${d}/w1`]], ['link', (d) => [`${d}/x`, `${d}/w1`]]]) {
        it(`(${mode}) where its way leads elsewhere once checked: a ${call} in it answers as outside, and the operator is told what may be left there`, async function() {
          const t = await setup(this, mode, {make: (d) => { fs.mkdirSync(path.join(d.H, 'work')); fs.writeFileSync(path.join(d.H, 'work', 'x'), 'outside'); }});
          try {
            ahead = () => repoint(t.dirs, t.dirs.H);
            const got = await answer(t.broker.handle(call, args(t.declared)));
            assert.deepStrictEqual({got, told: t.reports.includes(`escape ${t.declared}/w1 (may be left: ${path.join(t.dirs.H, 'work', 'w1')})`)}, {got: out, told: true});
          } finally { await t.done(); }
        });
      }

      it(`(${mode}) where its way leads elsewhere once checked: a recursive mkdir refused part-way answers as outside`, async function() {
        if (WIN) this.skip(); // (NTFS holds a name of 255 UTF-16 units, as the broker does: none passes the one and fails the other)
        const t = await setup(this, mode, {make: (d) => fs.mkdirSync(path.join(d.H, 'work'))});
        try {
          ahead = () => repoint(t.dirs, t.dirs.H);
          const got = await answer(t.broker.handle('mkdir', [`${t.declared}/a/b/${PAST_VOLUME}`, {recursive: true}]));
          assert.deepStrictEqual({got, said: t.reports.some((r) => r.startsWith('escape '))}, {got: out, said: true});
        } finally { await t.done(); }
      });

      it(`(${mode}) a link in /data into it led elsewhere once checked: a recursive mkdir through it that is refused answers as outside`, async function() {
        if (WIN) this.skip(); // (NTFS holds a name of 255 UTF-16 units, as the broker does: none passes the one and fails the other)
        const t = await setup(this, mode, {make: (d) => {
          fs.mkdirSync(path.join(d.v1, 'work', 'sub'));
          fs.mkdirSync(path.join(d.H, 'dir'));
          fs.symlinkSync(path.join(d.v1, 'work', 'sub'), path.join(d.data, 'lnk'), 'dir');
        }});
        try {
          ahead = () => { fs.unlinkSync(path.join(t.dirs.data, 'lnk')); fs.symlinkSync(path.join(t.dirs.H, 'dir'), path.join(t.dirs.data, 'lnk'), 'dir'); };
          const got = await answer(t.broker.handle('mkdir', [`/data/lnk/${PAST_VOLUME}`, {recursive: true}]));
          assert.deepStrictEqual({got, said: t.reports.some((r) => r.startsWith('escape '))}, {got: out, said: true});
        } finally { await t.done(); }
      });

      // (Node's permission model refusing the folder itself, from just ahead
      // of the call)
      for (const [above, access, want] of [['a root the module can write', 'rw', {got: out, told: true, refused: true}],
        ['no root the module can write', 'r', {got: 'ok', told: false, refused: true, made: true}]]) {
        const title = want.got === out ? 'a mkdir in it answers as outside' : 'a mkdir in it works, and nothing is said';
        it(`(${mode}) Node refusing to resolve it once checked, with the folder above it in ${above}: ${title}`, async function() {
          const base = fs.realpathSync(tmp.mkdtemp('root-identity-'));
          if (!sameDrive(base)) this.skip();
          const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp'), proj: path.join(base, 'proj')};
          Object.values(dirs).forEach((d) => fs.mkdirSync(d));
          const held = path.join(dirs.proj, 'mid', 'inner');
          fs.mkdirSync(held, {recursive: true});
          const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode, protectedPaths: [],
            declared: [{path: declaredAs(dirs.proj), access}, {path: declaredAs(path.dirname(held)), access: 'r'}, {path: declaredAs(held), access: 'rw'}]});
          await namespace.prepare();
          const reports = [];
          const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
          try {
            refusals = 0;
            ahead = () => { refused = held; };
            const got = await answer(broker.handle('mkdir', [`${declaredAs(held)}/w1`]));
            const seen = {got, told: reports.some((r) => r.startsWith(`escape ${declaredAs(held)}/w1`)), refused: refusals >= 1};
            if (want.made != null) seen.made = fs.existsSync(path.join(held, 'w1'));
            assert.deepStrictEqual(seen, want);
          } finally {
            ahead = null;
            refused = null;
            await broker.closeAll();
          }
        });
      }
    });

    it(`(${mode}) one that couldn't be looked at at start, and answers otherwise now: answers as outside`, async function() {
      if (typeof(process.getuid) === 'function' && process.getuid() === 0) this.skip(); // (a folder's mode holds no one back who runs as root)
      if (WIN) this.skip(); // (nor, on Windows, anyone: no folder's mode holds a call back there)
      let shut = null;
      let t = null;
      try {
        t = await setup(this, mode, {declare: (d) => path.join(d.v1, 'work'), make: (d) => { shut = d.v1; fs.chmodSync(d.v1, 0o000); }});
        fs.chmodSync(shut, 0o755);
        fs.rmSync(path.join(t.dirs.v1, 'work'), {recursive: true});
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.v1, 'work'))}, {got: out, there: false});
      } finally {
        if (shut != null) fs.chmodSync(shut, 0o755);
        if (t != null) await t.done();
      }
    });

    it(`(${mode}) still where it was: a mkdir, a symlink and a link in it work`, async function() {
      const t = await setup(this, mode);
      try {
        const got = [await answer(t.broker.handle('mkdir', [`${t.declared}/m`])), await answer(t.broker.handle('symlink', ['x', `${t.declared}/s`])),
          await answer(t.broker.handle('link', [`${t.declared}/x`, `${t.declared}/l`]))];
        assert.deepStrictEqual({got, there: ['m', 's', 'l'].map((n) => fs.existsSync(path.join(t.dirs.v1, 'work', n)))},
          {got: ['ok', 'ok', 'ok'], there: [true, true, true]});
      } finally { await t.done(); }
    });

    // (unchanged)
    it(`(${mode}) still where it was: a recursive mkdir in it works`, async function() {
      const t = await setup(this, mode);
      try {
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/a/b`, {recursive: true}]));
        assert.deepStrictEqual({got, made: fs.existsSync(path.join(t.dirs.v1, 'work', 'a', 'b'))}, {got: 'ok', made: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) led to the same folder by another way: still in place`, async function() {
      const t = await setup(this, mode, {make: (d) => fs.symlinkSync(d.v1, path.join(d.base, 'v1-again'), 'dir')});
      try {
        repoint(t.dirs, path.join(t.dirs.base, 'v1-again'));
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/a`, {recursive: true}]));
        assert.deepStrictEqual({got, made: fs.existsSync(path.join(t.dirs.v1, 'work', 'a'))}, {got: 'ok', made: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) still where it was: a folder whose name starts with two dots is made in it`, async function() {
      const t = await setup(this, mode);
      try {
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/..cache/x`, {recursive: true}]));
        assert.deepStrictEqual({got, made: fs.existsSync(path.join(t.dirs.v1, 'work', '..cache', 'x'))}, {got: 'ok', made: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) still where it was: a recursive mkdir through a link in it that leads nowhere answers with its own reason`, async function() {
      const t = await setup(this, mode);
      try {
        fs.symlinkSync('nothing', path.join(t.dirs.v1, 'work', 'd'));
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/d/a`, {recursive: true}]));
        assert.deepStrictEqual({got, said: t.reports}, {got: 'ENOTDIR', said: []});
      } finally { await t.done(); }
    });

    it(`(${mode}) not there at start, and a folder above it renamed and another made at its name: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'later')});
      try {
        fs.renameSync(t.dirs.v1, `${t.dirs.v1}-old`);
        fs.mkdirSync(path.join(t.dirs.v1, 'later'), {recursive: true});
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/q/r`, {recursive: true}]));
        assert.deepStrictEqual({got, there: fs.existsSync(path.join(t.dirs.v1, 'later', 'q'))}, {got: out, there: false});
      } finally { await t.done(); }
    });

    it(`(${mode}) not there at start: a recursive mkdir in it refused for its own reason answers with that reason`, async function() {
      if (typeof(process.getuid) === 'function' && process.getuid() === 0) this.skip(); // (a folder's mode holds no one back who runs as root)
      if (WIN) this.skip(); // (nor, on Windows, anyone: no folder's mode holds a call back there)
      let t = null;
      try {
        t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'later')});
        fs.chmodSync(t.dirs.v1, 0o555);
        const got = await answer(t.broker.handle('mkdir', [`${t.declared}/a`, {recursive: true}]));
        assert.deepStrictEqual({got, said: t.reports}, {got: 'EACCES', said: []});
      } finally {
        if (t != null) {
          fs.chmodSync(t.dirs.v1, 0o755);
          await t.done();
        }
      }
    });

    it(`(${mode}) a declared file saved again in its place, written beside it and renamed over it: still in place`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'work', 'x')});
      try {
        fs.writeFileSync(path.join(t.dirs.v1, 'work', 'x.new'), 'saved');
        fs.renameSync(path.join(t.dirs.v1, 'work', 'x.new'), path.join(t.dirs.v1, 'work', 'x'));
        const read = await t.broker.handle('readFile', [t.declared]).then(String, (e) => e.code);
        const write = await answer(t.broker.handle('writeFile', [t.declared, 'module', 'w', 0o666]));
        assert.deepStrictEqual({read, write, now: fs.readFileSync(path.join(t.dirs.v1, 'work', 'x'), 'utf8')}, {read: 'saved', write: 'ok', now: 'module'});
      } finally { await t.done(); }
    });

    it(`(${mode}) a declared file with a link put at its own name, to a file elsewhere: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'work', 'x'), make: (d) => fs.writeFileSync(path.join(d.H, 'x2'), 'outside')});
      try {
        fs.unlinkSync(path.join(t.dirs.v1, 'work', 'x'));
        fs.symlinkSync(path.join(t.dirs.H, 'x2'), path.join(t.dirs.v1, 'work', 'x'));
        const got = await answer(t.broker.handle('writeFile', [t.declared, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, there: fs.readFileSync(path.join(t.dirs.H, 'x2'), 'utf8')}, {got: out, there: 'outside'});
      } finally { await t.done(); }
    });

    for (const [where, to] of [['another folder', (d) => path.join(d.H, 'f')], ['the same folder', (d) => path.join(d.v1, 'other-file')]]) {
      it(`(${mode}) a declared file by a link at its own name, that link pointed at a file in ${where}: answers as outside`, async function() {
        const t = await setup(this, mode, {declare: (d) => path.join(d.base, 'lf'), make: (d) => {
          fs.writeFileSync(path.join(d.v1, 'f'), 'in place');
          fs.writeFileSync(to(d), 'outside');
          fs.symlinkSync(path.join(d.v1, 'f'), path.join(d.base, 'lf'));
        }});
        try {
          fs.unlinkSync(path.join(t.dirs.base, 'lf'));
          fs.symlinkSync(to(t.dirs), path.join(t.dirs.base, 'lf'));
          const got = await answer(t.broker.handle('writeFile', [t.declared, 'module', 'w', 0o666]));
          assert.deepStrictEqual({got, there: fs.readFileSync(to(t.dirs), 'utf8')}, {got: out, there: 'outside'});
        } finally { await t.done(); }
      });
    }

    it(`(${mode}) a declared file replaced by a folder at the same path: answers as outside`, async function() {
      for (const put of [(d, x) => fs.mkdirSync(x), (d, x) => fs.symlinkSync(d.H, x, 'dir')]) {
        const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'work', 'x'), make: (d) => fs.writeFileSync(path.join(d.H, 'h'), 'outside')});
        try {
          const x = path.join(t.dirs.v1, 'work', 'x');
          fs.unlinkSync(x);
          put(t.dirs, x);
          const got = [await answer(t.broker.handle('readdir', [t.declared, {}])), await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]))];
          assert.deepStrictEqual({got, told: t.reports.some((r) => r.startsWith('escape ')), there: fs.readdirSync(x).sort()},
            {got: ['ENOENT', out], told: true, there: fs.lstatSync(x).isSymbolicLink() ? ['h'] : []});
        } finally { await t.done(); }
      }
    });

    it(`(${mode}) a declared file, the folder holding it renamed and another made at its name: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'work', 'x')});
      try {
        fs.renameSync(path.join(t.dirs.v1, 'work'), path.join(t.dirs.v1, 'work-old'));
        fs.mkdirSync(path.join(t.dirs.v1, 'work'));
        fs.writeFileSync(path.join(t.dirs.v1, 'work', 'x'), 'other');
        const got = await answer(t.broker.handle('writeFile', [t.declared, 'module', 'w', 0o666]));
        assert.deepStrictEqual({got, there: fs.readFileSync(path.join(t.dirs.v1, 'work', 'x'), 'utf8')}, {got: out, there: 'other'});
      } finally { await t.done(); }
    });

    it(`(${mode}) not there at start, then made by the module: in place, and works`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'later')});
      try {
        const made = await answer(t.broker.handle('mkdir', [t.declared]));
        const inner = await answer(t.broker.handle('mkdir', [`${t.declared}/a/b`, {recursive: true}]));
        const write = await answer(t.broker.handle('writeFile', [`${t.declared}/a/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({made, inner, write, there: fs.existsSync(path.join(t.dirs.v1, 'later', 'a', 'f'))},
          {made: 'ok', inner: 'ok', write: 'ok', there: true});
      } finally { await t.done(); }
    });

    it(`(${mode}) not there at start, made as a file, then replaced by a folder: answers as outside`, async function() {
      const t = await setup(this, mode, {declare: (d) => path.join(d.cur, 'later')});
      try {
        const steps = [];
        for (const [call, args] of [['writeFile', [t.declared, 'module', 'w', 0o666]], ['readFile', [t.declared]], ['unlink', [t.declared]]]) {
          steps.push(await answer(t.broker.handle(call, args)));
        }
        fs.unlinkSync(path.join(t.dirs.v1, 'later'));
        fs.mkdirSync(path.join(t.dirs.v1, 'later'));
        const write = await answer(t.broker.handle('writeFile', [`${t.declared}/f`, 'module', 'w', 0o666]));
        assert.deepStrictEqual({steps, write, told: t.reports.some((r) => r.startsWith('escape ')), there: fs.readdirSync(path.join(t.dirs.v1, 'later'))},
          {steps: ['ok', 'ok', 'EBUSY'], write: out, told: true, there: []});
      } finally { await t.done(); }
    });

    // (in place, its answers name paths as the module does: never the host's)
    it(`(${mode}) in place, a recursive mkdir answers with the first folder it made, as the module names it`, async function() {
      const t = await setup(this, mode);
      try {
        const got = await t.broker.handle('mkdir', [`${t.declared}/a/b`, {recursive: true}]);
        assert.deepStrictEqual({got, made: fs.existsSync(path.join(t.dirs.v1, 'work', 'a', 'b')), told: t.reports},
          {got: `${t.declared}/a`, made: true, told: []});
      } finally { await t.done(); }
    });

    it(`(${mode}) in place, a call's error names the path as the module gave it`, async function() {
      const t = await setup(this, mode);
      try {
        const e = await t.broker.handle('readFile', [`${t.declared}/none`]).then(() => null, (err) => err);
        // (on Windows the host's path, with its drive, is another text than the module's)
        assert.deepStrictEqual({code: e && e.code, path: e && e.path, said: e != null && String(e.message).includes(`${t.declared}/none`),
          host: WIN && e != null && String(e.message).includes(t.dirs.base)},
        {code: 'ENOENT', path: `${t.declared}/none`, said: true, host: false});
      } finally { await t.done(); }
    });
  }
});
