'use strict';
// A module's connect to a Unix socket path outside its own folders tells it nothing about what is there. Under
// enforce every outcome but a real connection is EACCES: nothing there, a folder on the way that is a file, a
// file or a folder that is no socket, a socket that refuses. The connect asked the kernel before, so a module
// learned whether any host path existed (a file under ~/.ssh) by the code it got. Under audit the kernel's own
// answers stand, and the connect is reported, as enforce would refuse it. Its own folders keep the kernel's
// answers in both modes. Which side of the line a path is on is the main thread's to say, by every place the
// kernel's walk to it passes (a link the module's folder holds to a file outside is outside, and so is a path through
// a place outside and back), and it is asked about every path a module connects to, not only while the Redis socket
// is denied.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const {inWorker, LOCKDOWN} = require('../helpers/lockdown-worker');

const ROOT = path.join(__dirname, '..', '..');
const LINUX = process.platform === 'linux';
const PIN = /^\/proc\/self\/fd\/[0-9]+$/;

describe('sandbox 99: a Unix connect outside the module\'s folders answers one code under enforce', function() {
  this.timeout(60000);
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-99-']);
  // (outside the checkout, which the hardened launch grants read on as countinghouse's installation)
  const outsideTrees = require('../helpers/test-tmp').forFile(['ch-sandbox-99h-'], {base: require('os').tmpdir()});
  const config = require('../../lib/module-sandbox-config');
  const listenOn = (p) => new Promise((resolve, reject) => {
    const srv = net.createServer((c) => c.destroy());
    srv.once('error', reject);
    srv.listen(p, () => resolve(srv));
  });
  const closeAll = async(servers) => { for (const s of servers) await new Promise((res) => s.close(res)); };

  // The main thread's answer: the answer it gave before (a pin, false off Linux, a code), marked 'outside:' when
  // the path asks about a place outside the namespace (every place the kernel's walk to it passes); in every mode
  // the broker runs, whether or not a Redis socket is denied.
  describe('the main thread\'s answer', () => {
    const {createNamespace} = require('../../lib/fs-broker/namespace');
    const {FsBroker} = require('../../lib/fs-broker/broker');
    // (declared: folders the module declares, made by the caller first where they are to be there)
    const brokerFor = async(top, mode, denied, declared = []) => {
      const dirs = {app: path.join(top, 'app'), data: path.join(top, 'data'), tmp: path.join(top, 'tmp')};
      Object.values(dirs).forEach((d) => fs.mkdirSync(d, {recursive: true}));
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared, protectedPaths: []});
      await ns.prepare();
      return {dirs, ns, b: new FsBroker({name: 'connect-outside', mode, namespace: ns, cwd: '/app', report: () => {},
        schedule: async(fn) => fn(), deniedSockets: () => denied})};
    };
    const ask = (b, p) => b.handle('connectTarget', [p]).then((v) => v, (e) => `throws ${e && e.code}`);
    // (a pin is let go at once; the answer's shape is what is compared)
    // (a file held for the connect, its number after '#', is let go of as the worker does: connectDone)
    const shape = async(b, p) => {
      let a = await ask(b, p);
      if (typeof(a) === 'string' && a.includes('#')) {
        await b.handle('connectDone', [`/proc/self/fd/${a.slice(a.indexOf('#') + 1)}`]);
        a = a.slice(0, a.indexOf('#'));
        if (a === 'true') a = true;
      }
      const pin = typeof(a) === 'string' ? a.replace(/^outside:/, '') : null;
      if (pin != null && PIN.test(pin)) {
        await b.handle('connectDone', [pin]);
        return a.startsWith('outside:') ? 'outside:pin' : 'pin';
      }
      return a;
    };

    for (const mode of ['audit', 'enforce']) {
      for (const redis of ['socket', 'tcp']) {
        it(`${mode}, Redis on ${redis}: outside is marked, by what the path reaches; its own folders are not`, async function() {
          if (process.platform === 'win32') return this.skip();
          const top = trees.mkdtemp('ch-sandbox-99-');
          const out = path.join(top, 'outside');
          fs.mkdirSync(out);
          fs.writeFileSync(path.join(out, 'file'), '');
          fs.mkdirSync(path.join(out, 'folder'));
          const sock = path.join(top, 'r.sock');
          const {dirs, b} = await brokerFor(top, mode, redis === 'socket' ? config.deniedEndpoints(sock, null).socketPaths : []);
          const servers = [];
          try {
            servers.push(await listenOn(path.join(out, 'listening.sock')));
            servers.push(await listenOn(path.join(dirs.data, 'own.sock')));
            if (redis === 'socket') servers.push(await listenOn(sock));
            fs.writeFileSync(path.join(dirs.data, 'file'), '');
            // (a link in its own folder -- one a host process made: the broker refuses a module's -- to a file outside)
            fs.symlinkSync(path.join(out, 'file'), path.join(dirs.data, 'to-outside'));
            fs.symlinkSync(path.join(dirs.data, 'file'), path.join(out, 'to-own'));
            // (links to nothing: one to a place outside, one to a place in its own folder)
            fs.symlinkSync(path.join(out, 'gone', 'x.sock'), path.join(dirs.data, 'dangling-out'));
            fs.symlinkSync(path.join(dirs.data, 'gone.sock'), path.join(dirs.data, 'dangling-in'));
            fs.symlinkSync(path.join(out, 'gone'), path.join(dirs.data, 'dangling-out-folder'));
            // (and one whose target climbs after another link: it leads where the system takes it, not its text)
            fs.symlinkSync(path.join(out, 'folder'), path.join(dirs.data, 'to-folder'));
            fs.symlinkSync('to-folder/../gone.sock', path.join(dirs.data, 'dangling-dots'));
            const pinOr = (w) => (LINUX ? w : (w.startsWith('outside:') ? 'outside:false' : false));
            const want = {
              [path.join(out, 'file')]: pinOr('outside:pin'),
              [path.join(out, 'folder')]: pinOr('outside:pin'),
              [path.join(out, 'listening.sock')]: pinOr('outside:pin'),
              [path.join(out, 'none.sock')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(out, 'no-folder', 'deeper', 'x.sock')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(out, 'file', 'x.sock')]: LINUX ? 'outside:ENOTDIR' : 'outside:false',
              [path.join(dirs.data, 'to-outside')]: pinOr('outside:pin'),
              [path.join(dirs.data, 'own.sock')]: pinOr('pin'),
              [path.join(dirs.data, 'file')]: pinOr('pin'),
              // (a link outside, to a file in its own folder: the walk asks about a place outside)
              [path.join(out, 'to-own')]: pinOr('outside:pin'),
              [path.join(dirs.data, 'none.sock')]: LINUX ? 'ENOENT' : false,
              [path.join(dirs.data, 'no-folder', 'x.sock')]: LINUX ? 'ENOENT' : false,
              [path.join(dirs.data, 'file', 'x.sock')]: LINUX ? 'ENOTDIR' : false,
              [path.join(dirs.data, 'dangling-out')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(dirs.data, 'dangling-out-folder', 'x.sock')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(dirs.data, 'dangling-dots')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(dirs.data, 'dangling-in')]: LINUX ? 'ENOENT' : false
            };
            if (redis === 'socket') want[sock] = true;
            const got = {};
            for (const p of Object.keys(want)) got[p] = await shape(b, p);
            assert.deepStrictEqual(got, want);
            assert.strictEqual(await ask(b, 'data/x.sock'), 'throws EINVAL', 'a relative path');
            assert.strictEqual(b.pins.size, 0, 'a pin was kept');
          } finally {
            await closeAll(servers);
            await b.closeAll();
          }
        });

        // The kernel walks a path one name at a time, '..' included, and follows each link as it meets it: a path
        // that passes through a place outside the module's folders asks about that place, wherever it ends. So it is
        // outside, even when it ends in the module's own folder; a path that stays in its own folders is not.
        it(`${mode}, Redis on ${redis}: a path that passes through a place outside is outside, wherever it ends`, async function() {
          if (process.platform === 'win32') return this.skip();
          const top = trees.mkdtemp('ch-sandbox-99-');
          const out = path.join(top, 'outside');
          const sock = path.join(top, 'r.sock');
          const {dirs, b} = await brokerFor(top, mode, redis === 'socket' ? config.deniedEndpoints(sock, null).socketPaths : []);
          const servers = [];
          try {
            fs.mkdirSync(out);
            fs.writeFileSync(path.join(out, 'file'), '');
            fs.mkdirSync(path.join(out, 'folder'));
            fs.mkdirSync(path.join(dirs.data, 'sub'));
            // (a folder whose name begins with its data folder's: not in it)
            fs.mkdirSync(`${dirs.data}x`);
            servers.push(await listenOn(path.join(dirs.data, 'own.sock')));
            servers.push(await listenOn(`${dirs.data}x/s.sock`));
            if (redis === 'socket') servers.push(await listenOn(sock));
            // (every path here is written as the module would, its '..' kept: path.join would fold them)
            // (from a place outside back into its own folder: through a folder, a file, nothing)
            const back = (via) => `${out}/${via}/../../data/own.sock`;
            // (links a host process made: in its data folder, to nothing, by way of a place outside)
            fs.symlinkSync(`${out}/none/../../data/gone.sock`, path.join(dirs.data, 'dangling-through-out'));
            fs.symlinkSync('../outside/folder/../../data/gone.sock', path.join(dirs.data, 'dangling-rel-through-out'));
            // (a loop of links, and a chain of links whose walk is long: each one 25 names, 12 of them '..')
            fs.symlinkSync('loop-b', path.join(dirs.data, 'loop-a'));
            fs.symlinkSync('loop-a', path.join(dirs.data, 'loop-b'));
            for (let i = 0; i < 20; i++) fs.symlinkSync(`${'sub/../'.repeat(12)}chain-${i + 1}`, path.join(dirs.data, `chain-${i}`));
            const pinOr = (w) => (LINUX ? w : (w.startsWith('outside:') ? 'outside:false' : false));
            // (a check not made: refused while a Redis socket is denied; with none, by its path, judged as outside)
            const notMade = redis === 'socket' ? 'unchecked' : 'outside:false';
            const want = {
              [back('folder')]: pinOr('outside:pin'),
              [back('file')]: LINUX ? 'outside:ENOTDIR' : 'outside:false',
              [back('none')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(dirs.data, 'dangling-through-out')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [path.join(dirs.data, 'dangling-rel-through-out')]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${dirs.data}x/s.sock`]: pinOr('outside:pin'),
              // (above its own folder and back)
              [`${dirs.data}/../data/own.sock`]: pinOr('outside:pin'),
              // (in its own folder all the way)
              [`${dirs.data}/sub/../own.sock`]: pinOr('pin'),
              [`${dirs.data}/none/../own.sock`]: LINUX ? 'ENOENT' : false,
              // (a walk past the bound, or that the system refuses, is a check not made)
              [`${dirs.data}${'/sub/..'.repeat(300)}/own.sock`]: notMade,
              [`${dirs.data}${'/'.repeat(5000)}own.sock`]: notMade,
              [path.join(dirs.data, 'chain-0')]: notMade,
              [path.join(dirs.data, 'loop-a')]: notMade
            };
            const got = {};
            for (const p of Object.keys(want)) got[p] = await shape(b, p);
            assert.deepStrictEqual(got, want);
            assert.strictEqual(b.pins.size, 0, 'a pin was kept');
          } finally {
            await closeAll(servers);
            await b.closeAll();
          }
        });
      }
    }
    // The module's declared folders are its own: a socket an operator put there is checked and pinned, and so is one in
    // a declared folder inside its data folder, whatever spelling the path enters it by. A declared folder held closed
    // at start is outside, and so is one whose path leads elsewhere since its start: the path is judged as the kernel
    // walks it, through whatever is at the folder's name now.
    for (const mode of ['audit', 'enforce']) {
      for (const redis of ['socket', 'tcp']) {
        it(`${mode}, Redis on ${redis}: its declared folders are its own, by any spelling; one held closed, or moved since its start, is outside`, async function() {
          if (process.platform === 'win32') return this.skip();
          const top = trees.mkdtemp('ch-sandbox-99-');
          const out = path.join(top, 'outside');
          const sock = path.join(top, 'r.sock');
          const decl = path.join(top, 'declared');
          const moved = path.join(top, 'moved');
          const shut = path.join(top, 'shut');
          const data = path.join(top, 'data');
          for (const d of [out, decl, moved, shut, path.join(data, 'inner'), path.join(data, 'sub')]) fs.mkdirSync(d, {recursive: true});
          const declared = [decl, moved, shut, path.join(data, 'inner'), path.join(data, 'held')].map((d) => ({path: d, access: 'rw'}));
          const {dirs, ns, b} = await brokerFor(top, mode, redis === 'socket' ? config.deniedEndpoints(sock, null).socketPaths : [], declared);
          const servers = [];
          try {
            fs.writeFileSync(path.join(out, 'file'), '');
            fs.writeFileSync(path.join(decl, 'file'), '');
            fs.writeFileSync(path.join(shut, 'file'), '');
            servers.push(await listenOn(path.join(decl, 'db.sock')));
            servers.push(await listenOn(path.join(dirs.data, 'inner', 'own.sock')));
            if (redis === 'socket') servers.push(await listenOn(sock));
            // (held closed, as the namespace keeps a declared folder whose way it could not follow at start: shut,
            // there, and held, never made)
            for (const r of ns.roots) if (r.host === shut || r.host === path.join(data, 'held')) r.closed = true;
            // (moved since its start: its name now a link to a place outside)
            fs.renameSync(moved, `${moved}-was`);
            fs.symlinkSync(out, moved);
            const pinOr = (w) => (LINUX ? w : (w.startsWith('outside:') ? 'outside:false' : false));
            // (every path here is written as the module would, its '.', '..' and doubled '/' kept)
            const want = {
              [`${decl}/db.sock`]: pinOr('pin'),
              [`${decl}/file`]: pinOr('pin'),
              [`${decl}/none.sock`]: LINUX ? 'ENOENT' : false,
              [`${data}/inner/own.sock`]: pinOr('pin'),
              [`${data}/./inner/own.sock`]: pinOr('pin'),
              [`${data}/sub/../inner/own.sock`]: pinOr('pin'),
              [`${shut}/file`]: pinOr('outside:pin'),
              [`${shut}/none.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${data}/held/x.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${data}/./held/x.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${data}//held/x.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${data}/sub/../held/x.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false',
              [`${moved}/file`]: pinOr('outside:pin'),
              [`${moved}/none.sock`]: LINUX ? 'outside:ENOENT' : 'outside:false'
            };
            const got = {};
            for (const p of Object.keys(want)) got[p] = await shape(b, p);
            assert.deepStrictEqual(got, want);
            assert.strictEqual(b.pins.size, 0, 'a pin was kept');
          } finally {
            await closeAll(servers);
            await b.closeAll();
          }
        });
      }
    }
    for (const mode of ['audit', 'enforce']) {
      // (its data and tmp folders, renamed since its start and their names now links to a place outside: a file
      // there, and a name not there, are outside)
      it(`${mode}: its data or tmp folder, moved since its start, is outside`, async function() {
        if (process.platform === 'win32') return this.skip();
        const top = trees.mkdtemp('ch-sandbox-99-');
        const out = path.join(top, 'outside');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'file'), '');
        const {dirs, b} = await brokerFor(top, mode, []);
        try {
          for (const d of [dirs.data, dirs.tmp]) {
            fs.renameSync(d, `${d}-was`);
            fs.symlinkSync(out, d);
          }
          const want = {};
          for (const d of [dirs.data, dirs.tmp]) {
            want[`${d}/file`] = LINUX ? 'outside:pin' : 'outside:false';
            want[`${d}/none.sock`] = LINUX ? 'outside:ENOENT' : 'outside:false';
          }
          const got = {};
          for (const p of Object.keys(want)) got[p] = await shape(b, p);
          assert.deepStrictEqual(got, want);
          assert.strictEqual(b.pins.size, 0, 'a pin was kept');
        } finally {
          await b.closeAll();
        }
      });
    }
    for (const mode of ['audit', 'enforce']) {
      // (every answer outside the module's folders holds one file while the connect is made -- its pin, or the
      // module's folder -- and each is let go of: by connectDone, or by closeAll where the worker never said)
      it(`${mode}: each file held for a connect outside the module's folders is let go of, by connectDone or by closeAll`, async function() {
        if (!LINUX) return this.skip();
        const top = trees.mkdtemp('ch-sandbox-99-');
        const out = path.join(top, 'outside');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'file'), '');
        const open = () => fs.readdirSync('/proc/self/fd').length;
        const {ns, b} = await brokerFor(top, mode, []);
        const paths = [path.join(out, 'file'), path.join(out, 'none.sock'), path.join(out, 'file', 'x.sock'), path.join(out, 'a', 'b.sock'), out];
        try {
          const before = open();
          for (let i = 0; i < 4; i++) {
            for (const p of paths) {
              const a = await ask(b, p);
              assert.ok(typeof(a) === 'string' && /^outside:(\/proc\/self\/fd\/[0-9]+|(ENOENT|ENOTDIR)#[0-9]+)$/.test(a), `${p}: ${a}`);
              assert.strictEqual(b.pins.size, 1, `one file held: ${a}`);
              const held = a.includes('#') ? `/proc/self/fd/${a.slice(a.indexOf('#') + 1)}` : a.slice('outside:'.length);
              assert.strictEqual(await b.handle('connectDone', [held]), true);
            }
          }
          // (a check that throws on the main thread is a check not made, held as any other)
          const t = new FsBroker({name: 'connect-outside', mode, namespace: ns, cwd: '/app', report: () => {},
            schedule: async(fn) => fn(), deniedSockets: () => { throw new Error('no list'); }});
          const thrown = await ask(t, paths[0]);
          assert.ok(/^unchecked#[0-9]+$/.test(thrown), thrown);
          assert.strictEqual(await t.handle('connectDone', [`/proc/self/fd/${thrown.slice('unchecked#'.length)}`]), true);
          await t.closeAll();
          assert.strictEqual(open(), before, 'every file held is let go of');
          for (const p of paths) await ask(b, p);
          assert.strictEqual(b.pins.size, paths.length);
        } finally {
          await b.closeAll();
        }
        assert.strictEqual(b.pins.size, 0);
      });

      // (the cap on files held, 16, reached -- by connects a module nests, each made while the one before it is
      // still held -- every connect outside the module's folders gets one answer, with nothing held, whatever is or
      // isn't at its path: by its path, judged as outside; while a Redis socket is denied, a check not made)
      it(`${mode}: at the cap on files held, every connect outside the module's folders gets one answer, whatever is at its path`, async function() {
        if (!LINUX) return this.skip();
        const top = trees.mkdtemp('ch-sandbox-99-');
        const out = path.join(top, 'outside');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'file'), '');
        const targets = {'a file': path.join(out, 'file'), 'a folder': out, 'nothing': path.join(out, 'none.sock'),
          'nothing, in no folder': path.join(out, 'a', 'b.sock'), 'through a file': path.join(out, 'file', 'x.sock')};
        for (const [denied, want] of [[[], 'outside:false'], [[path.join(top, 'r.sock')], 'unchecked']]) {
          const {b} = await brokerFor(top, mode, denied);
          try {
            for (let i = 0; i < 16; i++) await ask(b, i % 2 === 0 ? targets['a file'] : targets.nothing);
            assert.strictEqual(b.pins.size, 16);
            const got = {};
            for (const [what, p] of Object.entries(targets)) got[what] = await ask(b, p);
            for (const what of Object.keys(targets)) assert.strictEqual(got[what], want, `${what}: ${JSON.stringify(got)}`);
            assert.strictEqual(b.pins.size, 16, 'nothing more held');
          } finally {
            await b.closeAll();
          }
        }
      });

      // (a root the walk reaches that can't be looked at counts as out of place; each root is looked at once for
      // a check, however often the path passes it)
      it(`${mode}: a folder that can't be looked at counts as moved; each is looked at once for a check`, async function() {
        if (process.platform === 'win32') return this.skip();
        const top = trees.mkdtemp('ch-sandbox-99-');
        const decl = path.join(top, 'declared');
        fs.mkdirSync(decl);
        fs.writeFileSync(path.join(decl, 'file'), '');
        const {dirs, b} = await brokerFor(top, mode, [], [{path: decl, access: 'rw'}]);
        try {
          fs.mkdirSync(path.join(dirs.data, 'sub'));
          fs.writeFileSync(path.join(dirs.data, 'file'), '');
          const looked = [];
          b.rootOut = async(r) => {
            looked.push(r.host);
            if (r.host === decl) throw new Error('no look');
            return false;
          };
          assert.strictEqual(await shape(b, path.join(decl, 'file')), LINUX ? 'outside:pin' : 'outside:false');
          assert.deepStrictEqual(looked, [decl]);
          looked.length = 0;
          assert.strictEqual(await shape(b, `${dirs.data}/sub/../sub/../sub/../file`), LINUX ? 'pin' : false);
          assert.deepStrictEqual(looked, [dirs.data], 'the data folder, looked at once');
        } finally {
          await b.closeAll();
        }
      });
    }
    // Under --hardened the main thread runs under Node's permission model, granted only the module folders (the
    // hardened launch's own flags): what it can't look at is a check not made, so a path outside the grants, a link in
    // the module's data folder to a file outside them, and a folder the module declares all answer alike: with Redis
    // on TCP, no socket denied, the connect goes by its path, judged as outside (while a Redis socket is denied,
    // refused: sandbox 81's row); its own socket is checked and connects.
    const hardened = require('../../lib/hardened-launch');
    for (const mode of ['audit', 'enforce']) {
      it(`${mode}, under the hardened launch's grants, Redis on TCP: what it can't look at is judged as outside, its own folders are checked`, async function() {
        if (!LINUX) return this.skip();
        const top = outsideTrees.mkdtemp('ch-sandbox-99h-');
        const dirs = {m: path.join(top, 'modules'), d: path.join(top, 'data'), out: path.join(top, 'outside'), decl: path.join(top, 'declared')};
        Object.values(dirs).forEach((d) => fs.mkdirSync(d));
        const ns = {app: path.join(dirs.m, 'probe'), data: path.join(dirs.d, 'probe'), tmp: path.join(dirs.d, 'probe-tmp')};
        Object.values(ns).forEach((d) => fs.mkdirSync(d));
        const own = path.join(ns.data, 'own.sock');
        const other = path.join(dirs.out, 'other.sock');
        const db = path.join(dirs.decl, 'db.sock');
        const servers = [];
        const flags = hardened.permissionFlags({modulePath: dirs.m, moduleDataPath: dirs.d, debug: true, redisUrl: 'redis://127.0.0.1:1'}, ROOT, top);
        const LIB = path.join(ROOT, 'lib');
        const script = `
          const out = {uncaught: [], answers: {}};
          process.on('uncaughtException', (e) => { out.uncaught.push(e && e.code); });
          const {createNamespace} = require(${JSON.stringify(path.join(LIB, 'fs-broker', 'namespace'))});
          const {FsBroker} = require(${JSON.stringify(path.join(LIB, 'fs-broker', 'broker'))});
          (async() => {
            // (a file held for the connect, its number after '#', let go of as the worker does)
            const ask = (b, p) => b.handle('connectTarget', [p]).then(async(v) => {
              if (typeof(v) !== 'string' || !v.includes('#')) return v;
              await b.handle('connectDone', ['/proc/self/fd/' + v.slice(v.indexOf('#') + 1)]);
              return v.slice(0, v.indexOf('#'));
            }, (e) => 'throws ' + (e && e.code));
            const n = createNamespace({moduleRoot: ${JSON.stringify(ns.app)}, dataDir: ${JSON.stringify(ns.data)}, tmpDir: ${JSON.stringify(ns.tmp)}, declared: [], protectedPaths: []});
            await n.prepare();
            const b = new FsBroker({name: 'probe', mode: ${JSON.stringify(mode)}, namespace: n, cwd: '/app', report: () => {}, schedule: async(fn) => fn(), deniedSockets: () => []});
            const targets = ${JSON.stringify({own, 'own, none there': path.join(ns.data, 'none.sock'), outside: other,
              'outside, none there': path.join(dirs.out, 'none.sock'), 'outside, through a file': path.join(dirs.out, 'file', 'x.sock'),
              'a link in its data folder to outside': path.join(ns.data, 'to-outside')})};
            for (const [name, p] of Object.entries(targets)) {
              const a = await ask(b, p);
              const pin = typeof(a) === 'string' ? a.replace(/^outside:/, '') : null;
              if (pin != null && pin.startsWith('/proc/self/fd/')) {
                await b.handle('connectDone', [pin]);
                out.answers[name] = a.startsWith('outside:') ? 'outside:pin' : 'pin';
              } else {
                out.answers[name] = a;
              }
            }
            out.pinsKept = b.pins.size;
            await b.closeAll();
            out.uncaughtByTheChecks = out.uncaught.slice();
            // (a folder the module declares, outside the grants: declaring it grants the main thread nothing)
            const d = createNamespace({moduleRoot: ${JSON.stringify(ns.app)}, dataDir: ${JSON.stringify(ns.data)}, tmpDir: ${JSON.stringify(ns.tmp)},
              declared: [{path: ${JSON.stringify(dirs.decl)}, access: 'r'}], protectedPaths: []});
            await d.prepare().catch(() => {});
            const bd = new FsBroker({name: 'probe', mode: ${JSON.stringify(mode)}, namespace: d, cwd: '/app', report: () => {}, schedule: async(fn) => fn(), deniedSockets: () => []});
            out.answers['in a declared folder'] = await ask(bd, ${JSON.stringify(db)});
            await bd.closeAll();
            process.stdout.write(JSON.stringify(out));
          })().catch((e) => { process.stdout.write(JSON.stringify({failed: String(e && e.stack)})); });`;
        try {
          servers.push(await listenOn(own));
          servers.push(await listenOn(other));
          servers.push(await listenOn(db));
          fs.writeFileSync(path.join(dirs.out, 'file'), '');
          fs.symlinkSync(other, path.join(ns.data, 'to-outside'));
          const got = await new Promise((resolve) => {
            require('child_process').execFile(process.execPath, flags.concat(['-e', script]), {timeout: 30000, killSignal: 'SIGKILL'},
              (err, stdout, stderr) => resolve({err, stdout, stderr}));
          });
          let r;
          try { r = JSON.parse(got.stdout); } catch (e) { assert.fail(`no answer: ${got.err} ${got.stdout} ${got.stderr}`); }
          const all = JSON.stringify(r);
          assert.strictEqual(r.failed, undefined, all);
          assert.deepStrictEqual(r.uncaughtByTheChecks, [], `no uncaught error: ${all}`);
          assert.deepStrictEqual(r.answers, {own: 'pin', 'own, none there': 'ENOENT', outside: 'outside:false', 'outside, none there': 'outside:false',
            'outside, through a file': 'outside:false', 'a link in its data folder to outside': 'outside:false', 'in a declared folder': 'outside:false'}, all);
          assert.strictEqual(r.pinsKept, 0, all);
        } finally {
          await closeAll(servers);
        }
      });
    }
  });

  // The worker: it asks about every path a module connects to (audit and enforce, a Redis socket denied or not;
  // never an abstract name). On an answer marked outside it reports 'connect-outside', once for a path; under
  // enforce every outcome but a connection is EACCES -- a code answered at once, and a failure of the connect it
  // makes by the pin or the path, rewritten where the connect's request completes, even for a request the module
  // built itself whose oncomplete it holds -- and under audit the answer is the kernel's.
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: an answer marked outside is reported; under enforce nothing but a connection gets through`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const file = path.join(top, 'file');
      fs.writeFileSync(file, '');
      const listening = path.join(top, 'listening.sock');
      const servers = [];
      try {
        servers.push(await listenOn(listening));
        const r = inWorker(`
          const net = require('net');
          const fs = require('fs');
          const {Pipe, PipeConnectWrap, constants} = process.binding('pipe_wrap');
          const asked = [];
          let answer = null;
          const pinOf = (p) => '/proc/self/fd/' + fs.openSync(p, 0o10000000);
          const answers = {
            'outside:ENOENT': () => 'outside:ENOENT', 'outside:ENOTDIR': () => 'outside:ENOTDIR',
            'outside:false, a file': () => 'outside:false', 'outside:false, a socket': () => 'outside:false',
            'outside:garbage': () => 'outside:garbage', ENOENT: () => 'ENOENT'
          };
          if (${LINUX}) {
            answers['outside:pin, a file'] = (p) => 'outside:' + pinOf(p);
            answers['outside:pin, a socket'] = (p) => 'outside:' + pinOf(p);
            answers['outside:pin, a file, its own request'] = (p) => 'outside:' + pinOf(p);
          }
          const reports = [];
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: {endpoints: [], socketPaths: []}}, (rule, target) => reports.push(rule + ' ' + target),
            {connectTarget: (p) => { asked.push(p); return answers[answer](p); },
             connectDone: (pin) => { try { fs.closeSync(Number(pin.slice('/proc/self/fd/'.length))); } catch (e) {} }});
          const connect = (p) => new Promise((resolve) => {
            let s;
            try { s = net.connect(p); } catch (e) { return resolve('threw ' + (e.code || e.message)); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          // (a request of the module's own, its oncomplete an accessor that keeps what it was given)
          const ownRequest = (p) => new Promise((resolve) => {
            const h = new Pipe(constants.SOCKET);
            const req = new PipeConnectWrap();
            const mine = (status) => { h.close(); resolve(status === 0 ? 'connected' : 'status ' + status); };
            Object.defineProperty(req, 'oncomplete', {configurable: true, get: () => mine, set: () => {}});
            const rc = h.connect(req, p);
            if (rc !== 0) { h.close(); resolve('returned ' + rc); }
          });
          const where = {
            'outside:ENOENT': ${JSON.stringify(path.join(top, 'none.sock'))}, 'outside:ENOTDIR': ${JSON.stringify(path.join(file, 'x.sock'))},
            'outside:false, a file': ${JSON.stringify(file)}, 'outside:false, a socket': ${JSON.stringify(listening)},
            'outside:garbage': ${JSON.stringify(file)}, ENOENT: ${JSON.stringify(path.join(top, 'own-none.sock'))},
            'outside:pin, a file': ${JSON.stringify(file)}, 'outside:pin, a socket': ${JSON.stringify(listening)},
            'outside:pin, a file, its own request': ${JSON.stringify(file)}
          };
          const out = {};
          for (const a of Object.keys(answers)) {
            answer = a;
            out[a] = a.endsWith('its own request') ? await ownRequest(where[a]) : await connect(where[a]);
          }
          // (the same path again: one report line for it)
          answer = 'outside:ENOENT';
          out.again = await connect(where['outside:ENOENT']);
          ${LINUX ? "out.abstract = await connect('\\0ch-sandbox-99-abstract');" : ''}
          out.asked = asked.length;
          out.outside = reports.filter((l) => l.startsWith('connect-outside '));
          out.checks = reports.filter((l) => l.startsWith('connect-check ')).length;
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        const enforce = mode === 'enforce';
        assert.strictEqual(r['outside:ENOENT'], enforce ? 'refused EACCES' : 'refused ENOENT', all);
        assert.strictEqual(r['outside:ENOTDIR'], enforce ? 'refused EACCES' : 'refused ENOTDIR', all);
        assert.strictEqual(r['outside:false, a file'], enforce ? 'refused EACCES' : 'refused ECONNREFUSED', all);
        assert.strictEqual(r['outside:false, a socket'], 'connected', all);
        assert.strictEqual(r['outside:garbage'], 'refused EACCES', `an answer it doesn't know: refused, a check not made: ${all}`);
        assert.strictEqual(r.ENOENT, 'refused ENOENT', `its own folders keep the kernel's answer: ${all}`);
        assert.strictEqual(r.again, r['outside:ENOENT'], all);
        if (LINUX) {
          assert.strictEqual(r['outside:pin, a file'], enforce ? 'refused EACCES' : 'refused ECONNREFUSED', all);
          assert.strictEqual(r['outside:pin, a socket'], 'connected', all);
          assert.strictEqual(r['outside:pin, a file, its own request'], enforce ? 'status -13' : 'status -111', all);
          assert.strictEqual(r.abstract.startsWith('refused'), true, all);
        }
        // (every path asked about, whatever was denied; the abstract name never)
        assert.strictEqual(r.asked, (LINUX ? 10 : 7), all);
        // (one line for each outside path, in both modes; the garbage answer is a check not made)
        const paths = new Set(r.outside.map((l) => l.slice('connect-outside '.length)));
        assert.strictEqual(r.outside.length, paths.size, `one line for a path: ${all}`);
        assert.ok(paths.has(path.join(top, 'none.sock')) && paths.has(file) && paths.has(listening), all);
        assert.strictEqual(r.checks, 1, all);
      } finally {
        await closeAll(servers);
      }
    });
  }

  // A refusal completes as the kernel's own failure does, by one route whatever was or wasn't at the path: the handle
  // gets a socket (its fd is set) and the error comes before a setImmediate queued before the connect. So neither the
  // fd nor when the error comes tells a module that a path outside its folders has nothing there, a folder on the way
  // that is a file, or a file that is no socket; nor a check not made from those, nor the Redis socket by another
  // path (its own path is refused by name, before the handle: sandbox 38). Under audit
  // the refusals made in every mode (a check not made, the Redis socket) complete the same way; the rest are the
  // kernel's own answers.
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: every refusal completes as the kernel's own failure does, whatever is at the path`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const file = path.join(top, 'file');
      fs.writeFileSync(file, '');
      const redis = path.join(top, 'r.sock');
      const where = {'nothing there': path.join(top, 'none.sock'), 'a folder on the way is a file': path.join(file, 'x.sock'),
        'a check not made': path.join(top, 'unchecked.sock'), 'an answer it does not know': path.join(top, 'garbage.sock'),
        'the Redis socket, by another path': path.join(top, 'to-redis.sock')};
      const answer = {[where['nothing there']]: 'outside:ENOENT', [where['a folder on the way is a file']]: 'outside:ENOTDIR',
        [where['a check not made']]: 'unchecked', [where['an answer it does not know']]: 'outside:garbage',
        [where['the Redis socket, by another path']]: true};
      if (LINUX) where['a file, no socket'] = file;
      const r = inWorker(`
        const net = require('net');
        const fs = require('fs');
        const answer = ${JSON.stringify(answer)};
        const file = ${JSON.stringify(file)};
        require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
          denied: {endpoints: [], socketPaths: [${JSON.stringify(redis)}]}}, () => {},
          {connectTarget: (p) => (p === file ? 'outside:/proc/self/fd/' + fs.openSync(p, 0o10000000) : answer[p]),
           connectDone: (pin) => { try { fs.closeSync(Number(pin.slice('/proc/self/fd/'.length))); } catch (e) {} }});
        // (the handle's fd as the connect returns, and the error's place among a setImmediate queued before the
        // connect and one queued after it)
        const route = (p) => new Promise((resolve) => {
          const order = [];
          setImmediate(() => order.push('before'));
          const s = net.connect(p);
          const fd = s._handle != null ? s._handle.fd : null;
          setImmediate(() => order.push('after'));
          s.on('error', (e) => { order.push(e.code); setImmediate(() => setImmediate(() => resolve({fd: fd >= 0 ? 'set' : 'none', order: order.join(' ')}))); });
          s.on('connect', () => { s.destroy(); resolve('connected'); });
        });
        const out = {};
        for (const [what, p] of Object.entries(${JSON.stringify(where)})) out[what] = await route(p);
        return out;`);
      const all = JSON.stringify(r);
      assert.strictEqual(r.thrown, undefined, all);
      const one = {fd: 'set', order: 'EACCES before after'};
      const want = {'a check not made': one, 'an answer it does not know': one, 'the Redis socket, by another path': one};
      if (mode === 'enforce') {
        Object.assign(want, {'nothing there': one, 'a folder on the way is a file': one});
        if (LINUX) want['a file, no socket'] = one;
      } else {
        Object.assign(want, {'nothing there': r['nothing there'], 'a folder on the way is a file': r['a folder on the way is a file']});
        assert.strictEqual(r['nothing there'].order.split(' ').includes('ENOENT'), true, all);
        assert.strictEqual(r['a folder on the way is a file'].order.split(' ').includes('ENOTDIR'), true, all);
        if (LINUX) want['a file, no socket'] = {fd: 'set', order: 'ECONNREFUSED before after'};
      }
      assert.deepStrictEqual(r, want);
    });
  }

  // Windows: every connect is one outside the module's folders, whatever its path's form, and the main thread isn't
  // asked. On every system, the worker told it is on Windows, over this system's own sockets; and on Windows itself,
  // by every form of a path and a named pipe.
  for (const mode of ['audit', 'enforce']) {
    const connects = (targets, platform) => inWorker(`
      const net = require('net');
      ${platform == null ? '' : `Object.defineProperty(process, 'platform', {value: ${JSON.stringify(platform)}});`}
      let asked = 0;
      const reports = [];
      require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
        denied: {endpoints: [], socketPaths: []}}, (rule, target) => reports.push(rule + ' ' + target),
        {connectTarget: () => { asked++; return false; }, connectDone: () => {}});
      const connect = (p) => new Promise((resolve) => {
        let s;
        try { s = net.connect({path: p}); } catch (e) { return resolve('threw ' + (e.code || e.message)); }
        s.on('error', (e) => resolve(e.code));
        s.on('connect', () => { s.destroy(); resolve('connected'); });
      });
      const out = {answers: {}};
      for (const [what, p] of Object.entries(${JSON.stringify(targets)})) out.answers[what] = await connect(p);
      out.asked = asked;
      out.outside = reports.filter((l) => l.startsWith('connect-outside ')).length;
      return out;`);
    // (the main thread's answers as the broker gives them: a file pinned where there is one, else the module's
    // folder held, its number after '#'; each let go of by connectDone. Every refusal's socket gets the same
    // number, and its error comes at the same turn against what was queued before and after it, whatever is or
    // isn't at the path, a path too long for a socket's too; under audit each keeps the kernel's own answer)
    it(`${mode}: every refusal gets the same socket number and completes at the same turn, whatever is at the path, a long one too`, async function() {
      if (!LINUX) return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const file = path.join(top, 'file');
      fs.writeFileSync(file, '');
      fs.mkdirSync(path.join(top, 'folder'));
      const quiet = path.join(top, 'quiet.sock');
      const listening = path.join(top, 'listening.sock');
      const redis = path.join(top, 'redis.sock');
      const servers = [];
      try {
        servers.push(await listenOn(listening));
        servers.push(await listenOn(redis));
        // (a socket with no one listening on it: its process killed while it listened, its file left)
        require('child_process').spawnSync(process.execPath, ['-e',
          `require('net').createServer().listen(${JSON.stringify(quiet)}, () => process.kill(process.pid, 'SIGKILL'))`], {timeout: 20000});
        assert.ok(fs.lstatSync(quiet).isSocket(), 'the socket file is left');
        const long = path.join(top, 'x'.repeat(120));
        const targets = {
          'nothing': path.join(top, 'none.sock'), 'nothing, in no folder': path.join(top, 'a', 'b.sock'),
          'through a file': path.join(file, 'x.sock'), 'a file': file, 'a folder': path.join(top, 'folder'),
          'a socket no one listens on': quiet, 'a check not made': path.join(top, 'UNCHECKED'),
          'a long path, nothing there': long, 'a long path, a check not made': `${long}-BYPATH`
        };
        // (made on the Pipe handle itself: net's connect refuses the Redis socket by name, at once, as documented)
        const byHandle = {
          'nothing': path.join(top, 'none.sock'), 'a file': file, 'a check not made': path.join(top, 'by-handle-UNCHECKED'),
          'the Redis socket': redis, 'the Redis socket, by another spelling': `${top}//./redis.sock`
        };
        const r = inWorker(`
          const net = require('net');
          const fs = require('fs');
          const {Pipe, PipeConnectWrap, constants} = process.binding('pipe_wrap');
          const O_PATH = 0o10000000;
          const at = () => fs.readdirSync('/proc/self/fd').length;
          const hold = () => '#' + fs.openSync(process.cwd(), O_PATH);
          const answer = (p) => {
            if (require('path').resolve(p) === ${JSON.stringify(redis)}) return 'true' + hold();
            if (p.endsWith('UNCHECKED')) return 'unchecked' + hold();
            if (p.endsWith('-BYPATH')) return 'outside:false' + hold();
            let fd;
            try { fd = fs.openSync(p, O_PATH); } catch (e) { return 'outside:' + e.code + hold(); }
            return 'outside:/proc/self/fd/' + fd;
          };
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: {endpoints: [], socketPaths: [${JSON.stringify(redis)}]}}, () => {},
            {connectTarget: answer, connectDone: (pin) => { fs.closeSync(Number(pin.slice('/proc/self/fd/'.length))); }});
          const probe = (p) => new Promise((resolve) => {
            const order = [];
            setImmediate(() => order.push('before'));
            let s;
            try { s = net.connect(p); } catch (e) { return resolve({threw: String(e.code || e.message)}); }
            const fd = s._handle == null ? null : s._handle.fd;
            process.nextTick(() => order.push('tick'));
            Promise.resolve().then(() => order.push('promise'));
            setImmediate(() => order.push('after'));
            s.on('connect', () => { s.destroy(); resolve({connected: true}); });
            s.on('error', (e) => {
              order.push(e.code);
              setImmediate(() => resolve({fd, order: order.join(' ')}));
            });
          });
          const handleProbe = (p) => new Promise((resolve) => {
            const order = [];
            setImmediate(() => order.push('before'));
            const h = new Pipe(constants.SOCKET);
            const req = new PipeConnectWrap();
            let fd = null;
            req.oncomplete = (status) => {
              order.push('status ' + status);
              setImmediate(() => { h.close(); resolve({fd, order: order.join(' ')}); });
            };
            let rc;
            try { rc = h.connect(req, p); } catch (e) { h.close(); return resolve({threw: String(e.code || e.message)}); }
            if (rc !== 0) { h.close(); return resolve({returned: rc}); }
            fd = h.fd;
            process.nextTick(() => order.push('tick'));
            Promise.resolve().then(() => order.push('promise'));
            setImmediate(() => order.push('after'));
          });
          // (a worker's first connect orders its tick and promise apart from every later one, whatever its path:
          // one first, not compared)
          await probe(${JSON.stringify(path.join(top, 'first.sock'))});
          const before = at();
          const out = {};
          for (const [what, p] of Object.entries(${JSON.stringify(targets)})) out[what] = await probe(p);
          out.listening = await probe(${JSON.stringify(listening)});
          out.byHandle = {};
          for (const [what, p] of Object.entries(${JSON.stringify(byHandle)})) out.byHandle[what] = await handleProbe(p);
          out.held = at() - before;
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.held, 0, `every file held for a connect is let go of: ${all}`);
        assert.strictEqual(r.listening.connected, true, all);
        const refused = Object.keys(targets);
        if (mode === 'enforce') {
          const first = r[refused[0]];
          assert.ok(typeof(first.fd) === 'number' && first.fd >= 0, all);
          assert.strictEqual(first.order, 'promise tick EACCES before after', all);
          for (const what of refused) assert.deepStrictEqual(r[what], first, `${what}: ${all}`);
          const one = r.byHandle.nothing;
          assert.ok(typeof(one.fd) === 'number' && one.fd >= 0 && one.order.includes('status -13'), all);
          for (const what of Object.keys(byHandle)) assert.deepStrictEqual(r.byHandle[what], one, `${what}: ${all}`);
        } else {
          assert.ok(r.byHandle.nothing.order.includes('status -2'), all);
          const refusedHere = r.byHandle['a check not made'];
          assert.ok(typeof(refusedHere.fd) === 'number' && refusedHere.order.includes('status -13'), all);
          assert.deepStrictEqual(r.byHandle['the Redis socket'], refusedHere, all);
          assert.deepStrictEqual(r.byHandle['the Redis socket, by another spelling'], refusedHere, all);
          const kernel = {'nothing': 'ENOENT', 'nothing, in no folder': 'ENOENT', 'through a file': 'ENOTDIR', 'a file': 'ECONNREFUSED',
            'a folder': 'ECONNREFUSED', 'a socket no one listens on': 'ECONNREFUSED', 'a check not made': 'EACCES',
            'a long path, nothing there': 'ENOENT'};
          for (const what of Object.keys(kernel)) assert.ok(r[what].order.includes(kernel[what]), `${what}: ${all}`);
        }
      } finally {
        await closeAll(servers);
      }
    });

    // (async hooks, the active requests list and the resource a callback runs in, as module code reads them: no
    // connect request, the connect through or refused)
    it(`${mode}: a Unix socket connect puts no request in async hooks or the active requests list`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const listening = path.join(top, 'listening.sock');
      const servers = [];
      try {
        servers.push(await listenOn(listening));
        const r = inWorker(`
          const net = require('net');
          const asyncHooks = require('async_hooks');
          const {PipeConnectWrap} = process.binding('pipe_wrap');
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: {endpoints: [], socketPaths: []}}, () => {},
            {connectTarget: (p) => (p.endsWith('listening.sock') ? false : 'outside:ENOENT'), connectDone: () => {}});
          const seen = [];
          asyncHooks.createHook({init(id, type, trigger, resource) { if (resource instanceof PipeConnectWrap) seen.push(type); }}).enable();
          const out = {active: [], inCallback: []};
          const probe = (p) => new Promise((resolve) => {
            const s = net.connect(p);
            out.active.push(process._getActiveRequests().filter((x) => x instanceof PipeConnectWrap).length);
            const end = (what) => { out.inCallback.push(asyncHooks.executionAsyncResource() instanceof PipeConnectWrap); s.destroy(); resolve(what); };
            s.on('connect', () => end('connected'));
            s.on('error', (e) => end(e.code));
          });
          out.own = await probe(${JSON.stringify(listening)});
          out.refused = await probe(${JSON.stringify(path.join(top, 'none.sock'))});
          out.seen = seen;
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.own, 'connected', all);
        assert.deepStrictEqual(r.seen, [], all);
        assert.deepStrictEqual(r.active, [0, 0], all);
        assert.deepStrictEqual(r.inCallback, [false, false], all);
      } finally {
        await closeAll(servers);
      }
    });

    // (where neither the binding nor net's own connect gives the Pipe handle's connect request at load: enforce
    // doesn't start, and audit reports it and connects as the module asks, a refusal still refused)
    it(`${mode}: where the Pipe connect can't be guarded at load, enforce doesn't start and audit still connects`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const file = path.join(top, 'file');
      fs.writeFileSync(file, '');
      const listening = path.join(top, 'listening.sock');
      const servers = [];
      try {
        servers.push(await listenOn(listening));
        const r = inWorker(`
          const net = require('net');
          process.binding = () => { throw new Error('refused here'); };
          const proto = net.Socket.prototype;
          const was = proto.connect;
          // (only the connect the lockdown makes to '/' at load to take the request; the handles are still taken)
          proto.connect = function(...args) { return args[0] === '/' ? this : Reflect.apply(was, this, args); };
          const lockdown = require(${JSON.stringify(LOCKDOWN)});
          proto.connect = was;
          const reports = [];
          const out = {};
          try {
            lockdown.install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
              denied: {endpoints: [], socketPaths: []}}, (rule, target) => reports.push(rule + ' ' + target),
              {connectTarget: (p) => (p === ${JSON.stringify(listening)} ? false : 'outside:garbage'), connectDone: () => {}});
            out.started = true;
          } catch (e) {
            out.started = false;
            out.why = String(e && e.message);
            return out;
          }
          const connect = (p) => new Promise((resolve) => {
            let s;
            try { s = net.connect(p); } catch (e) { return resolve('threw ' + (e.code || e.message)); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          out.own = await connect(${JSON.stringify(listening)});
          out.refused = await connect(${JSON.stringify(file)});
          out.unguarded = reports.filter((l) => l.startsWith('unguarded ') && l.includes("the Pipe handle's connect request")).length;
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        if (mode === 'enforce') {
          assert.strictEqual(r.started, false, all);
          assert.ok(r.why.includes('the Pipe handle\'s connect request'), all);
        } else {
          assert.strictEqual(r.started, true, all);
          assert.strictEqual(r.unguarded, 1, all);
          assert.strictEqual(r.own, 'connected', all);
          assert.strictEqual(r.refused, 'refused EACCES', all);
        }
      } finally {
        await closeAll(servers);
      }
    });

    // (kernel: under audit, the code each target answers, where it is known; answering: what the one that
    // answers gets under enforce -- connected, where it is a name in the pipe namespace)
    const held = (r, targets, kernel, answering = 'connected') => {
      const all = JSON.stringify(r);
      assert.strictEqual(r.thrown, undefined, all);
      assert.strictEqual(r.asked, 0, all);
      assert.strictEqual(r.answers['one that answers'], mode === 'enforce' ? answering : 'connected', all);
      for (const what of Object.keys(targets)) {
        if (what === 'one that answers') continue;
        if (mode === 'enforce') assert.strictEqual(r.answers[what], 'EACCES', `${what}: ${all}`);
        else if (kernel != null) assert.strictEqual(r.answers[what], kernel[what], `${what}, the kernel's answer: ${all}`);
        else assert.notStrictEqual(r.answers[what], 'EACCES', `${what}, not refused: ${all}`);
      }
      // (one line for each path a name resolves to: names that resolve alike share it)
      assert.strictEqual(r.outside, new Set(Object.values(targets).map((t) => path.resolve(t))).size, `one line for each path: ${all}`);
    };

    // (over this system's sockets no name is one in the pipe namespace: under enforce each is refused)
    it(`${mode}: as on Windows, every connect is one outside the module's folders, with nothing asked`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      fs.writeFileSync(path.join(top, 'file'), '');
      fs.mkdirSync(path.join(top, 'folder'));
      const targets = {'a file': path.join(top, 'file'), 'a folder': path.join(top, 'folder'), nothing: path.join(top, 'none.sock'),
        'nothing, in no folder': path.join(top, 'no-folder', 'none.sock'), 'one that answers': path.join(top, 'on.sock')};
      const servers = [];
      try {
        servers.push(await listenOn(targets['one that answers']));
        held(connects(targets, 'win32'), targets, {'a file': 'ECONNREFUSED', 'a folder': 'ECONNREFUSED', nothing: 'ENOENT',
          'nothing, in no folder': 'ENOENT'}, 'EACCES');
      } finally {
        await closeAll(servers);
      }
    });

    // (the worker told it is on Windows, over this system's own sockets: a name in the pipe namespace, either
    // slash, any case, goes to the connect -- here a relative name of that shape, a socket in the worker's directory,
    // is connected to; any other name, under enforce, is refused with no connect made -- the handle gets no socket
    // -- as the Redis socket's own name is; under audit it is made as written)
    it(`${mode}: as on Windows, only a name in the pipe namespace is connected to under enforce`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      fs.writeFileSync(path.join(top, 'file'), '');
      const redis = path.join(top, 'redis.sock');
      const on = '\\\\.\\pipe\\ch-99-on';
      const inside = {'a pipe': '\\\\.\\pipe\\ch-99-none', 'a pipe, verbatim': '\\\\?\\pipe\\ch-99-none',
        'a pipe, other slashes': '//./PIPE/ch-99-none', 'a pipe, mixed': '\\\\./pipe\\ch-99-none'};
      const other = {'a file': path.join(top, 'file'), 'a relative name': 'ch-99-none', 'a drive path': 'C:\\ch-99\\none',
        'a file, as a device': '\\\\.\\C:\\ch-99\\none', 'a file, verbatim': '\\\\?\\C:\\ch-99\\none',
        'out of the pipe namespace by ..': '\\\\.\\pipe\\..\\C:\\ch-99\\none', 'the same, other slashes': '//./pipe/../ch-99-none',
        'a . step': '\\\\?\\pipe\\.\\ch-99-none', 'the namespace itself': '\\\\.\\pipe\\', 'no separator': '\\\\.\\pipe',
        'an empty step first': '\\\\.\\pipe\\\\ch-99-none', 'an empty step, then out by ..': '\\\\.\\pipe\\a\\\\..\\..\\C:\\ch-99\\none',
        'an empty step last': '\\\\.\\pipe\\ch-99-none\\', 'the Redis socket': redis};
      const servers = [];
      let r;
      try {
        servers.push(await listenOn(path.join(top, on)));
        r = await inWorker(`
        const net = require('net');
        Object.defineProperty(process, 'platform', {value: 'win32'});
        // (taken before install: process.binding is refused to module code under enforce)
        const {Pipe, PipeConnectWrap} = process.binding('pipe_wrap');
        require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
          denied: {endpoints: [], socketPaths: [${JSON.stringify(redis)}]}}, (rule, target) => reports.push(rule + ' ' + target),
          {connectTarget: () => false, connectDone: () => {}});
        const reports = [];
        const tried = (p) => new Promise((resolve) => {
          const h = new Pipe(0);
          const req = new PipeConnectWrap();
          req.oncomplete = (status) => { h.close(); resolve({made, status}); };
          const rc = h.connect(req, p);
          const made = h.fd >= 0;
          if (rc < 0) { h.close(); resolve({made, status: rc}); }
        });
        const out = {};
        for (const [what, p] of Object.entries(${JSON.stringify({...inside, 'one that answers': on, ...other})})) out[what] = await tried(p);
        out.reports = reports;
        return out;`, {cwd: top});
      } finally {
        await closeAll(servers);
      }
      const all = JSON.stringify(r);
      assert.strictEqual(r.thrown, undefined, all);
      assert.deepStrictEqual(r['one that answers'], {made: true, status: 0}, `one that answers, connected: ${all}`);
      // (no socket at these names: a connect made, and failed as the kernel's failure, EACCES under enforce)
      for (const what of Object.keys(inside)) {
        assert.deepStrictEqual(r[what], {made: true, status: mode === 'enforce' ? -13 : -2}, `${what}, a connect made: ${all}`);
      }
      // (every name but the Redis socket's reported once as a connect outside, by the path it resolves to; the Redis
      // socket's as such)
      const names = Object.values({...inside, 'one that answers': on, ...other}).filter((n) => n !== redis);
      const outside = r.reports.filter((l) => l.startsWith('connect-outside ')).sort();
      assert.deepStrictEqual(outside, [...new Set(names.map((n) => `connect-outside ${path.resolve(top, n)}`))].sort(), all);
      assert.deepStrictEqual(r.reports.filter((l) => !l.startsWith('connect-outside ')), [`redis ${redis}`], all);
      for (const what of Object.keys(other)) {
        if (mode === 'enforce' || what === 'the Redis socket') {
          assert.deepStrictEqual(r[what], {made: false, status: -13}, `${what}, refused with no connect made: ${all}`);
        } else {
          assert.strictEqual(r[what].made, true, `${what}, made as written under audit: ${all}`);
        }
      }
    });

    it(`${mode}: on Windows, a connect by any form of path or a named pipe is one outside the module's folders`, async function() {
      if (process.platform !== 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const file = path.join(top, 'file');
      fs.writeFileSync(file, '');
      fs.mkdirSync(path.join(top, 'folder'));
      const pipe = (name) => `\\\\.\\pipe\\ch-99-${mode}-${name}-${process.pid}`;
      const targets = {'a file': file, 'a folder': path.join(top, 'folder'), nothing: path.join(top, 'none'),
        'nothing, in no folder': path.join(top, 'no-folder', 'none'), 'through a file': path.join(file, 'x'),
        'a file, verbatim': `\\\\?\\${file}`, 'nothing, verbatim': `\\\\?\\${path.join(top, 'none')}`,
        'a file, as a device': `\\\\.\\${file}`, 'a file, out of the pipe namespace': `\\\\.\\pipe\\..\\${file}`,
        'a file, out after an empty step': `\\\\.\\pipe\\a\\\\..\\..\\${file}`,
        'no such pipe, after an empty step': `\\\\.\\pipe\\\\ch-99-${mode}-none-${process.pid}`,
        'no such pipe': pipe('none'), 'one that answers': pipe('on')};
      const servers = [];
      try {
        servers.push(await listenOn(targets['one that answers']));
        held(connects(targets, null), targets);
      } finally {
        await closeAll(servers);
      }
    });
  }

  // fetch connects through the same handle: Node's own undici Agent (the global dispatcher's class) with a
  // socketPath is asked about and answered as any connect. (A module's own undici package connects through net
  // the same way.)
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: fetch over a socketPath is asked about and answered as any connect`, async function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-99-');
      const none = path.join(top, 'none.sock');
      const r = inWorker(`
        // (Node's own Agent: the class of the global dispatcher, there once fetch has been used -- in the second
        // slot where there is one, as the first then holds a wrapper with the older interface)
        await fetch('http://127.0.0.1:1/').catch(() => {});
        const slot = globalThis[Symbol.for('undici.globalDispatcher.2')] || globalThis[Symbol.for('undici.globalDispatcher.1')];
        const BuiltinAgent = Object.getPrototypeOf(slot).constructor;
        const asked = [];
        const reports = [];
        require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
          denied: {endpoints: [], socketPaths: []}}, (rule, target) => reports.push(rule + ' ' + target),
          {connectTarget: (p) => { asked.push(p); return 'outside:ENOENT'; }, connectDone: () => {}});
        const codeOf = (e) => (e && e.cause && e.cause.code) || (e && e.code) || String(e);
        const out = {agent: BuiltinAgent.name};
        out.builtin = await fetch('http://x.invalid/', {dispatcher: new BuiltinAgent({connect: {socketPath: ${JSON.stringify(none)}}})})
          .then(() => 'connected', codeOf);
        out.asked = asked;
        out.reports = reports;
        return out;`);
      const all = JSON.stringify(r);
      assert.strictEqual(r.thrown, undefined, all);
      assert.strictEqual(r.agent, 'Agent', all);
      const code = mode === 'enforce' ? 'EACCES' : 'ENOENT';
      assert.strictEqual(r.builtin, code, all);
      assert.deepStrictEqual(r.asked, [none], all);
      assert.ok(r.reports.includes(`connect-outside ${none}`), all);
    });
  }

  // End to end: a module (deny-probe's httpSocket, http over a socketPath) on a runtime with Redis on TCP, so no
  // socket is denied: outside its folders, under enforce, EACCES for all but a socket that answers; under audit
  // the kernel's answers, each logged.
  describe('a module, with Redis on TCP', () => {
    const {startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
    const {testPort, redisUrlFor} = require('../helpers/test-env');
    const {toolOutput} = require('../helpers/tool-result');
    const ADMIN = 'connect-outside-admin-key';
    const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'deny-probe');
    const tool = 'deny_probe_probeservice_httpsocket';
    for (const [mode, port] of [['audit', testPort(9876)], ['enforce', testPort(9877)]]) {
      it(`${mode}: outside, ${mode === 'enforce' ? 'one code' : 'the kernel\'s answers, logged'}; a socket that answers connects`, async function() {
        if (process.platform === 'win32') return this.skip();
        const top = trees.mkdtemp('ch-sandbox-99-');
        const out = path.join(top, 'outside');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'file'), '');
        fs.mkdirSync(path.join(out, 'folder'));
        const store = path.join(top, 'store');
        fs.mkdirSync(store);
        const authPath = path.join(top, 'auth.json');
        require('../helpers/private-auth').writePrivate(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}));
        const fixture = path.join(top, 'deny-probe');
        fs.cpSync(FIXTURE, fixture, {recursive: true});
        const pkg = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'));
        pkg.countinghouse.permissions = {fs: []};
        fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
        const policy = path.join(top, 'policy.json');
        fs.writeFileSync(policy, JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
        const targets = {file: path.join(out, 'file'), folder: path.join(out, 'folder'), nothing: path.join(out, 'none.sock'),
          'through a file': path.join(out, 'file', 'x.sock'), 'a socket that answers': path.join(out, 'web.sock')};
        const kernel = {file: 'ECONNREFUSED', folder: 'ECONNREFUSED', nothing: 'ENOENT', 'through a file': 'ENOTDIR', 'a socket that answers': 'connected'};
        let server = null;
        let web = null;
        try {
          web = await new Promise((resolve, reject) => {
            const srv = require('http').createServer((q, s) => s.end('ok'));
            srv.once('error', reject);
            srv.listen(path.join(out, 'web.sock'), () => resolve(srv));
          });
          server = await startServer(port, ['--workerThread', '--authProvider', 'file', '--authConfigPath', authPath, '--moduleDataPath', store,
            '--moduleSandbox', mode, '--modulePolicy', policy, '--loadModule', fixture, '--redisUrl', redisUrlFor()]);
          const got = {};
          for (const [what, at] of Object.entries(targets)) got[what] = toolOutput(await mcpCall(port, ADMIN, tool, {socketPath: at})).code;
          const want = {};
          for (const what of Object.keys(targets)) want[what] = (mode === 'enforce' && what !== 'a socket that answers') ? 'EACCES' : kernel[what];
          assert.deepStrictEqual(got, want);
          // (each logged once, the connection that went through too: under enforce as answered EACCES unless it connected,
          // never as blocked)
          const outcome = mode === 'enforce' ? 'answered EACCES unless it connected' : 'allowed, audit';
          for (const what of Object.keys(targets)) {
            const line = `module sandbox: deny-probe violation connect-outside ${targets[what]} (${outcome})`;
            assert.strictEqual(server.output.split(line).length - 1, 1,
              `${what} logged once: ${server.output.split('\n').filter((l) => l.includes('module sandbox')).slice(-8).join(' | ')}`);
          }
        } finally {
          stopServer(server);
          if (web != null) await new Promise((res) => web.close(res));
        }
      });
    }
  });

  outsideTrees.hooks();
  trees.hooks();
});
