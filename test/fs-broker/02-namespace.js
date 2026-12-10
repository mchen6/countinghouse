const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ns = require('../../lib/fs-broker/namespace');
const {mkdtemp} = require('../helpers/test-tmp');

// Paths that do not exist: prepare() keeps them as they are (real = host).
const CFG = {
  moduleRoot: '/srv/modules/weather', dataDir: '/srv/data/weather/data', tmpDir: '/srv/data/weather/tmp',
  declared: [{path: '/var/log/app', access: 'rw'}, {path: '/etc/weather', access: 'r'}],
  protectedPaths: ['/srv/countinghouse', '/srv/modules', '/srv/data', '/srv/countinghouse/auth.json']
};

async function prepared(cfg) {
  const n = ns.createNamespace(cfg);
  await n.prepare();
  return n;
}

function pick(r) {
  // a host path in "/" form (the test's roots are POSIX paths; on Windows
  // the namespace joins under them with the host's "\\")
  return {kind: r.kind, host: slash(r.host), name: r.root.name, writable: r.root.writable};
}

const WIN = process.platform === 'win32';
const slash = (p) => (WIN && typeof(p) === 'string' ? p.replace(/\\/g, '/') : p);
// (a declared root's host path, in "/" form: on Windows the host names it
// with the working directory's drive)
const declaredHostAs = (p) => (WIN ? slash(path.resolve(p).replace(/^[a-z]:/, (d) => d.toUpperCase())) : p);

describe('fs-broker 02: namespace', () => {
  it('maps the three virtual roots and declared paths, longest match first', async () => {
    const n = await prepared(CFG);
    assert.deepStrictEqual(pick(n.resolve('/app/handlers/x.js', '/')), {kind: 'root', host: '/srv/modules/weather/handlers/x.js', name: 'app', writable: false});
    assert.deepStrictEqual(pick(n.resolve('/data', '/')), {kind: 'root', host: '/srv/data/weather/data', name: 'data', writable: true});
    assert.deepStrictEqual(pick(n.resolve('/tmp/a/../b', '/')), {kind: 'root', host: '/srv/data/weather/tmp/b', name: 'tmp', writable: true});
    assert.deepStrictEqual(pick(n.resolve('/var/log/app/x.log', '/')), {kind: 'root', host: declaredHostAs('/var/log/app/x.log'), name: 'declared', writable: true});
    assert.deepStrictEqual(pick(n.resolve('/etc/weather/k', '/')), {kind: 'root', host: declaredHostAs('/etc/weather/k'), name: 'declared', writable: false});
  });

  it('does not treat a sibling with a common prefix as inside a root', async () => {
    const n = await prepared(CFG);
    assert.strictEqual(n.resolve('/database/x', '/').kind, 'outside');
    assert.strictEqual(n.resolve('/apps', '/').kind, 'outside');
  });

  it('synthesises ancestors that list only the next component, with its type', async () => {
    const n = await prepared(CFG);
    assert.deepStrictEqual(n.resolve('/', '/'), {kind: 'ancestor', virtual: '/',
      children: [{name: 'app', type: 'dir'}, {name: 'data', type: 'dir'}, {name: 'etc', type: 'dir'}, {name: 'tmp', type: 'dir'}, {name: 'var', type: 'dir'}]});
    assert.deepStrictEqual(n.resolve('/var/log', '/'), {kind: 'ancestor', virtual: '/var/log', children: [{name: 'app', type: 'dir'}]});
  });

  // A declared root is a host path, which on Windows carries a drive and is
  // outside the namespace there: declared roots do not work on Windows yet
  // (they fail closed; #204, out of scope for the first release).
  (WIN ? it.skip : it)('a declared root that is a file is listed as a file', async () => {
    // Not under os.tmpdir() (test/helpers/test-tmp.js): /tmp is itself a virtual root, and the validator
    // forbids declaring paths there.
    const base = mkdtemp('ns-');
    try {
      fs.writeFileSync(path.join(base, 'w.conf'), 'x');
      const n = await prepared(Object.assign({}, CFG, {declared: [{path: path.join(base, 'w.conf'), access: 'r'}]}));
      const parent = n.resolve(base, '/');
      assert.deepStrictEqual(parent.children, [{name: 'w.conf', type: 'file'}]);
    } finally { fs.rmSync(base, {recursive: true, force: true}); }
  });

  it('a declared root that covers an ancestor answers as that root', async () => {
    const n = await prepared(Object.assign({}, CFG, {declared: [{path: '/var', access: 'r'}, {path: '/var/log/app', access: 'rw'}]}));
    assert.strictEqual(n.resolve('/var/log', '/').kind, 'root');
    assert.strictEqual(n.resolve('/var/log/app/x', '/').root.writable, true);
  });

  it('resolves relative paths against the given cwd', async () => {
    const n = await prepared(CFG);
    assert.strictEqual(slash(n.resolve('handlers/x.js', '/app').host), '/srv/modules/weather/handlers/x.js');
    assert.strictEqual(n.resolve('x', '/home/u').kind, 'outside');
  });

  it('accepts a string or a Buffer, never a URL', async () => {
    const n = await prepared(CFG);
    assert.strictEqual(slash(n.resolve(Buffer.from('/data/x'), '/').host), '/srv/data/weather/data/x');
    // (the worker's patch reads a URL object as its path before the broker is
    // asked: lib/fs-broker/patch.js p(), fs-broker 47)
    assert.throws(() => n.resolve(new URL('file:///tmp/y'), '/'), (e) => e instanceof TypeError && /a string or Buffer/.test(e.message));
  });

  it('a string that starts with file: is a path, as Node reads one: never decoded as a URL', async () => {
    const n = await prepared(CFG);
    // (Node's fs decodes a URL object only; 'file:x-' is the file of that name in the cwd, and
    // 'file:///data/x' a relative path too: the worker's patch hands the broker a URL's path, never its href)
    assert.strictEqual(n.resolve('file:x-', '/app').virtual, '/app/file:x-');
    assert.strictEqual(n.resolve('file:///data/x', '/app').virtual, '/app/file:/data/x');
  });

  it('a declared root\'s host path is the host\'s own form of it: on Windows with its drive and "\\\\"; as declared elsewhere and in an emulated namespace', () => {
    const w = ns.declaredHost('/a/b', path.win32, true);
    assert.deepStrictEqual({ends: w.endsWith('\\a\\b'), slash: w.includes('/'), drive: !WIN || /^[A-Z]:\\/.test(w)}, {ends: true, slash: false, drive: true});
    assert.strictEqual(ns.declaredHost('/a/b', path.win32, false), '/a/b');
    assert.strictEqual(ns.declaredHost('/a/b', path.posix, true), '/a/b');
  });

  it('maps host paths back to virtual ones', async () => {
    const n = await prepared(CFG);
    assert.strictEqual(n.toVirtual('/srv/data/weather/tmp/q'), '/tmp/q');
    assert.strictEqual(n.toVirtual('/srv/modules/weather'), '/app');
    assert.strictEqual(n.toVirtual(WIN ? path.resolve('/var/log/app/x') : '/var/log/app/x'), '/var/log/app/x');
    assert.strictEqual(n.toVirtual('/etc/passwd'), null);
  });

  it('refuses a writable declared path over the module\'s own code, either way round (the _stat PR)', async () => {
    const declared = [{path: '/srv/modules/weather/lib', access: 'rw'}, {path: '/srv/modules', access: 'rw'}, {path: '/srv/modules/weather/docs', access: 'r'}];
    // (no protected path in the way: the own-code rule alone)
    const n = await prepared(Object.assign({}, CFG, {mode: 'enforce', declared, protectedPaths: []}));
    assert.deepStrictEqual(n.refused.filter((r) => /module's own code/.test(r.reason)).map((r) => r.path), ['/srv/modules/weather/lib', '/srv/modules']);
    // (under audit kept, and listed for the spawn to say)
    const a = await prepared(Object.assign({}, CFG, {mode: 'audit', declared, protectedPaths: []}));
    assert.deepStrictEqual(a.refused.filter((r) => /module's own code/.test(r.reason)), []);
    assert.deepStrictEqual(a.ownCodeWritable, ['/srv/modules/weather/lib', '/srv/modules']);
    // (audit under --hardened refuses them, as enforce does: a write there
    // would change what the load-time tree check read)
    const h = await prepared(Object.assign({}, CFG, {mode: 'audit', hardened: true, declared, protectedPaths: []}));
    assert.deepStrictEqual(h.refused.filter((r) => /module's own code/.test(r.reason)).map((r) => r.path), ['/srv/modules/weather/lib', '/srv/modules']);
    assert.deepStrictEqual(h.ownCodeWritable, []);
    // (off decides nothing: kept, unsaid)
    const o = await prepared(Object.assign({}, CFG, {mode: 'off', declared, protectedPaths: []}));
    assert.deepStrictEqual(o.refused.filter((r) => /module's own code/.test(r.reason)), []);
    // (and a caller that gives no mode fails closed: refused; the high
    // review of #452)
    const none = Object.assign({}, CFG, {declared, protectedPaths: []});
    delete none.mode;
    const u = await prepared(none);
    assert.deepStrictEqual(u.refused.filter((r) => /module's own code/.test(r.reason)).map((r) => r.path), ['/srv/modules/weather/lib', '/srv/modules']);
  });

  it('refuses a declared path that overlaps a protected path, either way round', async () => {
    const n = await prepared(Object.assign({}, CFG, {declared: [{path: '/srv', access: 'r'}, {path: '/srv/data/other', access: 'rw'}, {path: '/opt/ok', access: 'r'}]}));
    assert.deepStrictEqual(n.refused.map((r) => r.path), ['/srv', '/srv/data/other']);
    assert.strictEqual(n.resolve('/srv/data/other/x', '/').kind, 'outside');
    assert.strictEqual(n.resolve('/opt/ok/x', '/').kind, 'root');
  });

  // /home -> /var/home on Fedora Silverblue/CoreOS: textually disjoint, really the same.
  it('refuses an overlap that only shows after resolving symlinks', async () => {
    const base = mkdtemp('ns-');
    try {
      fs.mkdirSync(path.join(base, 'var', 'home', 'u', 'data'), {recursive: true});
      fs.symlinkSync(path.join(base, 'var', 'home'), path.join(base, 'home'));
      fs.mkdirSync(path.join(base, 'elsewhere'));
      fs.symlinkSync(path.join(base, 'var', 'home', 'u'), path.join(base, 'elsewhere', 'into-home'));
      const n = await prepared(Object.assign({}, CFG, {
        protectedPaths: [path.join(base, 'home', 'u', 'data')],
        declared: [{path: path.join(base, 'var'), access: 'r'}, {path: path.join(base, 'elsewhere', 'into-home'), access: 'rw'}]
      }));
      assert.deepStrictEqual(n.refused.map((r) => r.path).sort(), [path.join(base, 'elsewhere', 'into-home'), path.join(base, 'var')].sort());
    } finally { fs.rmSync(base, {recursive: true, force: true}); }
  });

  it('a root whose host path is a symlink maps its real paths back too', async () => {
    const base = mkdtemp('ns-');
    try {
      fs.mkdirSync(path.join(base, 'real-data'));
      fs.symlinkSync(path.join(base, 'real-data'), path.join(base, 'data-link'));
      const n = await prepared(Object.assign({}, CFG, {dataDir: path.join(base, 'data-link')}));
      assert.strictEqual(n.toVirtual(path.join(base, 'real-data', 'sub', 'x')), '/data/sub/x');
      assert.strictEqual(n.toVirtual(path.join(base, 'data-link', 'sub', 'x')), '/data/sub/x');
      assert.strictEqual(n.rootForReal(path.join(base, 'real-data', 'y')).name, 'data');
    } finally { fs.rmSync(base, {recursive: true, force: true}); }
  });
});
