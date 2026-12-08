'use strict';
// --remoteCredentials and --modulePolicy name files the server reads by the
// path as given. A spelling lib/config-files.js places is placed once, by
// its folder's real path: what the server reads and what the file broker
// protects is that one file, and a link on the way to its folder changed
// after the start leads neither anywhere else; a file that is itself a
// link, repointed, is read and protected at its new target, as for any
// spelling. Every other spelling is read as given, each time: a policy
// swapped in through a link (a mounted config map's update) is read anew.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createForWorker, protectedPaths} = require('../../lib/fs-broker');
// (outside countinghouse's own tree, as an operator's folders are, and
// outside /tmp, which a module sees as its own)
const TMP = require('os').tmpdir();
const outTmp = require('../helpers/test-tmp').forFile(['cfgplace-'], {base: process.platform === 'win32' || !/^\/tmp(\/|$)/.test(TMP) ? TMP : '/var/tmp'});

const WIN = process.platform === 'win32';

// <base>/data/x holds the files the server reads, and <base>/cfg and
// <base>/other files of their own; a link in <base>/cfg leads into
// <base>/data/x.
function layout(ctx) {
  if (WIN) { ctx.skip(); return null; }
  const base = fs.realpathSync(outTmp.mkdtemp('cfgplace-'));
  const x = path.join(base, 'data', 'x');
  fs.mkdirSync(path.join(x, 'sub'), {recursive: true});
  fs.mkdirSync(path.join(base, 'other', 'sub'), {recursive: true});
  fs.mkdirSync(path.join(base, 'cfg'));
  fs.mkdirSync(path.join(base, 'mods', 'y'), {recursive: true});
  fs.writeFileSync(path.join(base, 'mods', 'y', 'package.json'), '{"name": "y"}');
  for (const [dir, which] of [[x, 'real'], [path.join(base, 'cfg'), 'by name'], [path.join(base, 'other'), 'other']]) {
    fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({'https://example.invalid': [`FAKE_TOKEN_${which.replace(' ', '_').toUpperCase()}`]}));
    fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({modules: {[which]: {}}}));
  }
  fs.symlinkSync(path.join(x, 'sub'), path.join(base, 'cfg', 'to-sub'));
  return {base, x, cfg: path.join(base, 'cfg'), mods: path.join(base, 'mods'), store: path.join(base, 'store')};
}

const answer = (pr) => pr.then(() => 'ok', (e) => (e && e.code) || String(e));

describe('fs-broker 57: a config file the server reads is placed once, by its folder\'s real path', function() {
  this.timeout(30000);
  outTmp.hooks();

  const FILES = [['--remoteCredentials', 'remoteCredentials', 'creds.json'], ['--modulePolicy', 'modulePolicy', 'policy.json']];

  for (const [flag, key, file] of FILES) {
    for (const mode of ['enforce', 'audit']) {
      it(`(${mode}) ${flag}: the file the server reads can't be written by a module, and is left as it was`, async function() {
        const l = layout(this);
        if (l == null) return;
        const said = [];
        // (path.join would take the ".." by name: the spelling is built by hand)
        const options = {modulePath: l.mods, moduleDataPath: l.store, [key]: `${l.cfg}/to-sub/../${file}`};
        const before = fs.readFileSync(path.join(l.x, file), 'utf8');
        let fsb = null;
        let start = 'ok';
        try {
          fsb = await createForWorker({name: 'y', mode, modulePath: path.join(l.mods, 'y'), declared: [{path: l.x, access: 'rw'}],
            knownModules: [{name: 'y', root: path.join(l.mods, 'y')}], knownDataPath: l.store, options, report: (rule, text) => said.push(`${rule} ${text}`)});
        } catch (e) {
          start = (e && e.code) || String(e);
        }
        try {
          const wrote = fsb == null ? null : await answer(fsb.broker.handle('writeFile', [path.join(l.x, file), 'y', 'w', 0o666]));
          assert.deepStrictEqual({start, refused: said.filter((s) => s.endsWith(`refused ${l.x} (overlaps countinghouse's ${path.join(l.x, file)})`)).length, wrote,
            file: fs.readFileSync(path.join(l.x, file), 'utf8')}, {start: 'ok', refused: 1, wrote: 'EACCES', file: before}, said.join('\n'));
        } finally {
          if (fsb != null) await fsb.bridge.close().catch(() => {});
        }
      });
    }
  }

  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) a module can't declare the folder that holds a config file the server reads`, async function() {
      const l = layout(this);
      if (l == null) return;
      const {place} = require('../../lib/config-files');
      fs.mkdirSync(path.join(l.cfg, 'plain-sub'));
      // (as framework.js keeps it: placed, with the spelling given)
      const given = {modulePolicy: `${l.cfg}/plain-sub/../policy.json`};
      const options = Object.assign({modulePath: l.mods, moduleDataPath: l.store, configFilesGiven: given}, given, place(given, '/'));
      assert.strictEqual(options.modulePolicy, path.join(l.cfg, 'policy.json'));
      const said = [];
      let fsb = null;
      let start = 'ok';
      try {
        fsb = await createForWorker({name: 'y', mode, modulePath: path.join(l.mods, 'y'), declared: [{path: l.cfg, access: 'rw'}],
          knownModules: [{name: 'y', root: path.join(l.mods, 'y')}], knownDataPath: l.store, options, report: (rule, text) => said.push(`${rule} ${text}`)});
      } catch (e) {
        start = (e && e.code) || String(e);
      }
      try {
        const moved = fsb == null ? null : await answer(fsb.broker.handle('rename', [path.join(l.cfg, 'plain-sub'), path.join(l.cfg, 'moved')]));
        assert.deepStrictEqual({start, refused: said.filter((s) => s.endsWith(`refused ${l.cfg} (overlaps countinghouse's ${path.join(l.cfg, 'policy.json')})`)).length, moved,
          sub: fs.statSync(path.join(l.cfg, 'plain-sub')).isDirectory()}, {start: 'ok', refused: 1, moved: mode === 'enforce' ? 'ENOENT' : 'EACCES', sub: true}, said.join('\n'));
      } finally {
        if (fsb != null) await fsb.bridge.close().catch(() => {});
      }
    });
  }

  it('places each config file spelling lib/config-files.js places; leaves other paths as given', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    fs.symlinkSync(path.join(l.x, 'policy.json'), path.join(l.cfg, 'link-policy.json'));
    fs.mkdirSync(path.join(l.cfg, 'plain-sub'));
    assert.deepStrictEqual(place({remoteCredentials: `${l.cfg}/to-sub/../creds.json`, modulePolicy: `${l.cfg}/to-sub/../policy.json`}, '/'),
      {remoteCredentials: path.join(l.x, 'creds.json'), modulePolicy: path.join(l.x, 'policy.json')});
    assert.deepStrictEqual(place({remoteCredentials: 'to-sub/../creds.json'}, l.cfg), {remoteCredentials: path.join(l.x, 'creds.json')});
    assert.deepStrictEqual(place({remoteCredentials: `${l.cfg}/plain-sub/../creds.json`, modulePolicy: path.join(l.cfg, 'link-policy.json')}, '/'),
      {remoteCredentials: path.join(l.cfg, 'creds.json')});
    assert.deepStrictEqual(place({remoteCredentials: path.join(l.cfg, 'creds.json'), modulePolicy: 'policy.json'}, l.cfg), {});
    // (a spelling that ends in a separator, by its real path: a file's is refused, as the kernel refuses it)
    assert.throws(() => place({modulePolicy: `${l.cfg}/to-sub/../policy.json/`}, '/'), /ENOTDIR/);
    assert.deepStrictEqual(place({}, '/'), {});
  });

  it('a policy updated as a mounted config map is read anew; its path stays protected', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    // <base>/k8s/policy.json -> ..data/policy.json, ..data -> ..t1
    const k8s = path.join(l.base, 'k8s');
    fs.mkdirSync(path.join(k8s, '..t1'), {recursive: true});
    fs.mkdirSync(path.join(k8s, '..t2'));
    fs.writeFileSync(path.join(k8s, '..t1', 'policy.json'), JSON.stringify({modules: {first: {}}}));
    fs.writeFileSync(path.join(k8s, '..t2', 'policy.json'), JSON.stringify({modules: {second: {}}}));
    fs.symlinkSync('..t1', path.join(k8s, '..data'));
    fs.symlinkSync(path.join('..data', 'policy.json'), path.join(k8s, 'policy.json'));
    const options = {modulePath: l.mods, moduleDataPath: l.store, modulePolicy: path.join(k8s, 'policy.json')};
    assert.deepStrictEqual(place(options, '/'), {});
    const policy = require('../../lib/module-policy');
    assert.deepStrictEqual(Object.keys(policy.load(options.modulePolicy).modules), ['first']);
    // (the update: ..data swapped by a rename over it, the old folder gone)
    fs.symlinkSync('..t2', path.join(k8s, '..data.new'));
    fs.renameSync(path.join(k8s, '..data.new'), path.join(k8s, '..data'));
    fs.rmSync(path.join(k8s, '..t1'), {recursive: true});
    assert.deepStrictEqual(Object.keys(policy.load(options.modulePolicy).modules), ['second']);
    assert.ok(protectedPaths(options).includes(path.join(k8s, 'policy.json')));
  });

  it('a file that can\'t be placed stops the start, in the words its reader says it can\'t be read', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    // (its folder missing; a missing file in a folder found is placed, and
    // its reader refuses it at the start)
    const missing = `${l.cfg}/to-sub/../none/missing.json`;
    assert.deepStrictEqual(place({modulePolicy: `${l.cfg}/to-sub/../missing.json`}, '/'), {modulePolicy: path.join(l.x, 'missing.json')});
    assert.throws(() => place({remoteCredentials: missing}, '/'), {message: `--remoteCredentials ${missing}: not a readable JSON file (ENOENT)`});
    let said = null;
    try { require('../../lib/module-policy').load(missing); } catch (e) { said = e.message; }
    assert.throws(() => place({modulePolicy: missing}, '/'), {message: said});
  });

  it('a link changed after the start leads neither the reading nor the protection anywhere else', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    // (as framework.js keeps them: each by its place, and the spelling given)
    const given = {remoteCredentials: `${l.cfg}/to-sub/../creds.json`, modulePolicy: `${l.cfg}/to-sub/../policy.json`};
    const options = Object.assign({modulePath: l.mods, moduleDataPath: l.store, configFilesGiven: given}, place(given, '/'));
    // (as an operator could: to-sub now leads to <base>/other/sub)
    fs.unlinkSync(path.join(l.cfg, 'to-sub'));
    fs.symlinkSync(path.join(l.base, 'other', 'sub'), path.join(l.cfg, 'to-sub'));
    const prot = protectedPaths(options);
    assert.ok(prot.includes(path.join(l.x, 'creds.json')) && prot.includes(path.join(l.x, 'policy.json')), prot.join('\n'));
    // (and the spelling given, by its name)
    assert.ok(prot.includes(path.join(l.cfg, 'creds.json')) && prot.includes(path.join(l.cfg, 'policy.json')), prot.join('\n'));
    assert.ok(!prot.some((p) => p.startsWith(path.join(l.base, 'other'))), prot.join('\n'));
    assert.deepStrictEqual(Object.keys(require('../../lib/module-policy').load(options.modulePolicy).modules), ['real']);
    const creds = require('../../lib/remote/credentials');
    assert.deepStrictEqual([...creds.loadFile(options.remoteCredentials).origins.get('https://example.invalid')], ['FAKE_TOKEN_REAL']);
  });

  it('a folder on the way, swapped for a link after the start, leads the reading nowhere else', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    fs.mkdirSync(path.join(l.cfg, 'plain-sub'));
    const given = {modulePolicy: `${l.cfg}/plain-sub/../policy.json`};
    const options = Object.assign({configFilesGiven: given}, given, place(given, '/'));
    fs.rmdirSync(path.join(l.cfg, 'plain-sub'));
    fs.symlinkSync(path.join(l.x, 'sub'), path.join(l.cfg, 'plain-sub'));
    assert.deepStrictEqual(Object.keys(require('../../lib/module-policy').load(options.modulePolicy).modules), ['by name']);
  });

  it('a link on the way to a placed file, in a folder modules write in, stops the start', function() {
    const l = layout(this);
    if (l == null) return;
    const {place} = require('../../lib/config-files');
    const {readOnlyInWriteFolders} = require('../../lib/hardened-launch');
    fs.mkdirSync(l.store);
    fs.symlinkSync(path.join(l.x, 'sub'), path.join(l.store, 'lnk'));
    const given = {modulePolicy: `${l.store}/lnk/../policy.json`};
    const options = Object.assign({modulePath: l.mods, moduleDataPath: l.store, configFilesGiven: given}, given, place(given, '/'));
    assert.strictEqual(options.modulePolicy, path.join(l.x, 'policy.json'));
    assert.strictEqual(readOnlyInWriteFolders(options, l.base, {hardened: false, underModel: false}),
      `the module data folder (--moduleDataPath), ${l.store}, holds ${path.join(l.store, 'lnk')}, a link on the way to --modulePolicy (${given.modulePolicy}); ` +
      'give --modulePolicy by a path that doesn\'t pass through the module data folder');
  });

  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) a module can't declare a folder that holds a link on the way to a placed file`, async function() {
      const l = layout(this);
      if (l == null) return;
      const {place} = require('../../lib/config-files');
      // <base>/w/b/lnk leads into <base>/data/x
      const b = path.join(l.base, 'w', 'b');
      fs.mkdirSync(b, {recursive: true});
      fs.mkdirSync(path.join(l.x, 'sub', 'deep'));
      fs.symlinkSync(path.join(l.x, 'sub', 'deep'), path.join(b, 'lnk'));
      const given = {modulePolicy: `${b}/lnk/../../policy.json`};
      const options = Object.assign({modulePath: l.mods, moduleDataPath: l.store, configFilesGiven: given}, given, place(given, '/'));
      assert.strictEqual(options.modulePolicy, path.join(l.x, 'policy.json'));
      const said = [];
      let fsb = null;
      let start = 'ok';
      try {
        fsb = await createForWorker({name: 'y', mode, modulePath: path.join(l.mods, 'y'), declared: [{path: b, access: 'rw'}],
          knownModules: [{name: 'y', root: path.join(l.mods, 'y')}], knownDataPath: l.store, options, report: (rule, text) => said.push(`${rule} ${text}`)});
      } catch (e) {
        start = (e && e.code) || String(e);
      }
      try {
        const moved = fsb == null ? null : await answer(fsb.broker.handle('rename', [path.join(b, 'lnk'), path.join(b, 'moved')]));
        assert.deepStrictEqual({start, refused: said.filter((s) => s.endsWith(`refused ${b} (holds ${path.join(b, 'lnk')}, on a path countinghouse runs through)`)).length, moved,
          link: fs.readlinkSync(path.join(b, 'lnk'))}, {start: 'ok', refused: 1, moved: mode === 'enforce' ? 'ENOENT' : 'EACCES', link: path.join(l.x, 'sub', 'deep')}, said.join('\n'));
      } finally {
        if (fsb != null) await fsb.bridge.close().catch(() => {});
      }
    });
  }

  it('a broker made without a start refuses a file that can\'t be placed, in its reader\'s words', async function() {
    const l = layout(this);
    if (l == null) return;
    const missing = `${l.cfg}/to-sub/../none/missing.json`;
    let said = null;
    try { require('../../lib/module-policy').load(missing); } catch (e) { said = e.message; }
    const made = await createForWorker({name: 'y', mode: 'enforce', modulePath: path.join(l.mods, 'y'), declared: [],
      knownModules: [{name: 'y', root: path.join(l.mods, 'y')}], knownDataPath: l.store, options: {modulePath: l.mods, moduleDataPath: l.store, modulePolicy: missing},
      report: () => {}}).then((fsb) => fsb.bridge.close().catch(() => {}).then(() => 'made'), (e) => e.message);
    assert.strictEqual(made, said);
  });

  it('a relaunched server takes its parent\'s places as they are, only under --hardened, for the spellings it was given and by the same last name', function() {
    if (WIN) { this.skip(); return; }
    const {place} = require('../../lib/config-files');
    const given = {hardened: true, remoteCredentials: '/srv/a/l/../creds.json', modulePolicy: '/srv/conf/policy.json'};
    assert.deepStrictEqual(place(given, '/', {handed: {remoteCredentials: '/srv/real/creds.json'}}), {remoteCredentials: '/srv/real/creds.json'});
    const refused = (options, handed, flag) => assert.throws(() => place(options, '/', {handed}),
      (e) => e.message.startsWith(`--hardened: the hand-over from the relaunching process doesn't match ${flag}${options[flag.slice(2)] == null ? ';' : ' '}`), JSON.stringify({options, handed}));
    refused(Object.assign({}, given, {hardened: false}), {remoteCredentials: '/srv/real/creds.json'}, '--remoteCredentials');
    refused(given, {remoteCredentials: '/srv/real/other.json'}, '--remoteCredentials');
    refused(given, {remoteCredentials: '/srv/real/creds.json', modulePolicy: '/srv/real/policy.json'}, '--modulePolicy');
    refused(given, {}, '--remoteCredentials');
    refused({hardened: true}, {modulePolicy: '/srv/real/policy.json'}, '--modulePolicy');
    assert.deepStrictEqual(place({hardened: true, modulePolicy: '/srv/conf/policy.json'}, '/', {handed: {}}), {});
    // (a spelling placed by its whole real path, whose last name it doesn't keep)
    assert.deepStrictEqual(place({hardened: true, modulePolicy: '/srv/a/l/..'}, '/', {handed: {modulePolicy: '/srv/real'}}), {modulePolicy: '/srv/real'});
  });

  it('a message names a placed file by the spelling given, as a whole path only', () => {
    const {asSpelled} = require('../../lib/config-files');
    const options = {modulePolicy: '/srv/x/policy.json', configFilesGiven: {modulePolicy: '/srv/cfg/l/../policy.json'}};
    assert.strictEqual(asSpelled('--modulePolicy: cannot read /srv/x/policy.json: ENOENT', options), '--modulePolicy: cannot read /srv/cfg/l/../policy.json: ENOENT');
    assert.strictEqual(asSpelled('refused /srv/x (overlaps countinghouse\'s /srv/x/policy.json)', options), 'refused /srv/x (overlaps countinghouse\'s /srv/cfg/l/../policy.json)');
    for (const other of ['denied /srv/x/policy.json.bak', 'denied /srv/x/policy.json/extra', 'denied /mnt/srv/x/policy.json']) assert.strictEqual(asSpelled(other, options), other);
  });

  // <base>/data/x/policy.json is itself a link, to p1.json, repointed after
  // the start to <base>/free/p2.json, in a folder a module may write: the
  // folder is placed, the last name read through each time, as for any
  // spelling
  function linkedPolicy(l) {
    fs.mkdirSync(path.join(l.base, 'free'));
    fs.writeFileSync(path.join(l.x, 'p1.json'), JSON.stringify({modules: {first: {}}}));
    fs.writeFileSync(path.join(l.base, 'free', 'p2.json'), JSON.stringify({modules: {second: {}}}));
    fs.unlinkSync(path.join(l.x, 'policy.json'));
    fs.symlinkSync('p1.json', path.join(l.x, 'policy.json'));
    const given = {modulePolicy: `${l.cfg}/to-sub/../policy.json`};
    return Object.assign({modulePath: l.mods, moduleDataPath: l.store, configFilesGiven: given}, given, place(given, '/'));
  }
  function repoint(l) {
    fs.symlinkSync(path.join(l.base, 'free', 'p2.json'), path.join(l.x, 'policy.new'));
    fs.renameSync(path.join(l.x, 'policy.new'), path.join(l.x, 'policy.json'));
  }
  const {place} = require('../../lib/config-files');

  it('a placed policy that is a link, repointed after the start, is read at its new target', function() {
    const l = layout(this);
    if (l == null) return;
    const options = linkedPolicy(l);
    const policy = require('../../lib/module-policy');
    assert.deepStrictEqual(Object.keys(policy.load(options.modulePolicy).modules), ['first']);
    repoint(l);
    assert.deepStrictEqual(Object.keys(policy.load(options.modulePolicy).modules), ['second']);
  });

  for (const mode of ['enforce', 'audit']) {
    it(`(${mode}) a placed policy that is a link, repointed after the start: a module can't write its new target`, async function() {
      const l = layout(this);
      if (l == null) return;
      const options = linkedPolicy(l);
      const free = path.join(l.base, 'free');
      let fsb = null;
      let start = 'ok';
      try {
        fsb = await createForWorker({name: 'y', mode, modulePath: path.join(l.mods, 'y'), declared: [{path: free, access: 'rw'}],
          knownModules: [{name: 'y', root: path.join(l.mods, 'y')}], knownDataPath: l.store, options, report: () => {}});
      } catch (e) {
        start = (e && e.code) || String(e);
      }
      try {
        const target = path.join(free, 'p2.json');
        const before = fs.readFileSync(target, 'utf8');
        const write = (p) => (fsb == null ? Promise.resolve(null) : answer(fsb.broker.handle('writeFile', [p, 'y', 'w', 0o666])));
        // (the test tries the write until it is refused, putting the file
        // back after each try, for at most 10 s)
        const first = await write(target);
        fs.writeFileSync(target, before);
        repoint(l);
        let wrote = 'ok';
        for (const until = Date.now() + 10000; wrote === 'ok' && Date.now() < until;) {
          wrote = await write(target);
          if (wrote === 'ok') {
            fs.writeFileSync(target, before);
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        const other = await write(path.join(free, 'other.json'));
        assert.deepStrictEqual({start, first, wrote: wrote !== 'ok', other, file: fs.readFileSync(target, 'utf8')},
          {start: 'ok', first: 'ok', wrote: true, other: 'ok', file: before}, String(wrote));
      } finally {
        if (fsb != null) await fsb.bridge.close().catch(() => {});
      }
    });
  }

  it('the path as given: on POSIX a relative one from the working folder; on Windows, resolved', () => {
    const {asGiven} = require('../../lib/config-files');
    if (WIN) {
      assert.strictEqual(asGiven('a\\l\\..\\f.json', 'C:\\w'), 'C:\\w\\a\\f.json');
      assert.strictEqual(asGiven('C:\\a\\l\\..\\f.json', 'C:\\w'), 'C:\\a\\f.json');
    } else {
      assert.strictEqual(asGiven('a/l/../f.json', '/w'), '/w/a/l/../f.json');
      assert.strictEqual(asGiven('/a/l/../f.json', '/w'), '/a/l/../f.json');
    }
  });
});
