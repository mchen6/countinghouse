'use strict';
// A path argument is read as Node's fs reads it: a URL object is the path it
// names, and a string is a path, even one that starts with file: -- Node
// never decodes a string as a URL. So 'file:x-' is the file of that name in
// the module's cwd (/app), and 'file:///app/x' a relative path that names no
// file there, never /app/x. The worker's patch hands the broker a URL's path
// (lib/fs-broker/patch.js p()), so the broker reads every string as a path
// (lib/fs-broker/namespace.js pathString); and a granted read takes a file:
// string as the path it spells (patch.js absolutePath).
//
// The patch's side in a plain worker over a client that records what the
// broker is asked; then end to end, a runtime under audit and under enforce
// with deny-probe reading through its own fs.
const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const {runBrokered} = require('../helpers/brokered-worker');

const WIN = process.platform === 'win32';
const ADMIN   = 'file-url-strings-admin-key';
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'deny-probe');
const NAME    = 'deny-probe';
const tool    = (a) => `deny_probe_probeservice_${a.toLowerCase()}`;
// (a module a runtime loads: outside the runtime's own tree)
const tmp = require('../helpers/test-tmp').forFile(['ch-fu47-'], {base: os.tmpdir()});

describe('fs-broker 47: a string that starts with file: is a path, as Node reads one; a URL object the path it names', function() {
  this.timeout(180000);

  it('the patch hands the broker a URL\'s path and a string as it is; a granted read takes a string as the path it spells', async () => {
    const m = await runBrokered(path.join(__dirname, 'scripts', 'file-url-strings.js'), {patch: false});
    assert.strictEqual(m.ok, true, JSON.stringify(m));
    const r = m.r;
    // (a URL object: its path, a fragment not part of it. POSIX: file:///app/x.txt is no path on Windows, where a
    // module's own URLs carry its virtual drive -- the end-to-end cases below)
    if (!WIN) {
      assert.deepStrictEqual(r.url, {value: 'from the broker', asked: ['readFile /app/x.txt']});
      assert.deepStrictEqual(r.urlFragment, {value: 'from the broker', asked: ['readFile /app/x.txt']});
    }
    // (a URL object's path, and the separator rule on it, POSIX)
    if (!WIN) {
      assert.deepStrictEqual(r.tmpUrl, {value: 'from the broker', asked: ['readFile /tmp/y']});
      assert.deepStrictEqual(r.lstatFragment.asked, ['lstat /data/link'], 'a fragment is not part of the path: the link');
      assert.deepStrictEqual(r.lstatQuery.asked, ['lstat /data/link/'], 'the separator before a query stays');
      assert.deepStrictEqual(r.mkdtempUrls, ['mkdtemp /data/a b-', 'mkdtemp /data/caf\u00e9-', 'mkdtemp /data/sub/', 'mkdtemp /data/sub/']);
    }
    assert.strictEqual(r.mkdtempString, 'mkdtemp file:///data/a%20b-');
    // (bytes: the path they spell, with a module's Buffer.from replaced)
    assert.deepStrictEqual(r.bytes.asked, ['lstat /data/b'], JSON.stringify(r.bytes));
    // (a string: as it is)
    assert.deepStrictEqual(r.relative, {value: 'from the broker', asked: ['readFile file:x-']});
    assert.deepStrictEqual(r.absoluteString, {value: 'from the broker', asked: ['readFile file:///app/x.txt']});
    // (a replaced global URL changes nothing: the URL's path is what the broker is asked)
    if (!WIN) assert.deepStrictEqual(r.globCwdUrl.asked.slice(0, 1), ['readdir /app/'], JSON.stringify(r.globCwdUrl));
    // (another scheme: refused as Node refuses it, the broker never asked)
    assert.deepStrictEqual(r.otherScheme, {value: 'throws ERR_INVALID_URL_SCHEME', asked: []});
    // (the grant: its own path is read by the original; a file: string of it is no path the grant holds, so the broker
    // is asked, with the string as it is)
    assert.deepStrictEqual(r.granted, {value: '//', asked: []});
    assert.strictEqual(r.grantedAsUrlString.value, 'fr', JSON.stringify(r.grantedAsUrlString));
    assert.strictEqual(r.grantedAsUrlString.asked.length, 1, JSON.stringify(r.grantedAsUrlString));
    assert.ok(/^readFile file:\/\//.test(r.grantedAsUrlString.asked[0]), JSON.stringify(r.grantedAsUrlString));
  });

  // A copy of deny-probe that declares no file outside its namespace (the fixture's /opt path stands for "somewhere
  // outside the namespace"; nothing here reads there), with a file named file:x- beside its code (not on Windows,
  // where a name holds no ':').
  const world = (mode) => {
    const base = tmp.mkdtemp(`ch-fu47-${mode}-`);
    const w = {base, authPath: path.join(base, 'auth.json'), store: path.join(base, 'store'),
      policy: path.join(base, 'policy.json'), fixture: path.join(base, NAME)};
    fs.cpSync(FIXTURE, w.fixture, {recursive: true});
    const pkgPath = path.join(w.fixture, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    pkg.countinghouse.permissions.fs = [];
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    fs.writeFileSync(path.join(w.fixture, 'x.txt'), 'the file x.txt');
    if (!WIN) fs.writeFileSync(path.join(w.fixture, 'file:x-'), 'the file named file:x-');
    require('../helpers/private-auth').writePrivate(w.authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}));
    // (under enforce a declaration is granted only by the operator's policy)
    fs.writeFileSync(w.policy, JSON.stringify({modules: {[NAME]: {approve: 'as-declared'}}}));
    return w;
  };

  [['audit', testPort(9861)], ['enforce', testPort(9862)]].forEach(([mode, port]) => {
    describe(`${mode}: end to end, the module's own fs`, () => {
      let server = null;
      // (a call the server can't answer says what its module lines said)
      const read = (input) => mcpCall(port, ADMIN, tool('read'), input).then(toolOutput, (e) => {
        const lines = (server != null && typeof(server.output) === 'string') ? server.output.split('\n').filter((l) => /module|deny-probe/.test(l)).slice(-15) : [];
        throw new Error(`${e.message}\n${lines.join('\n')}`);
      });

      before(async () => {
        const w = world(mode);
        server = await startServer(port, ['--testLateLoads', '--workerThread', '--authProvider', 'file', '--authConfigPath', w.authPath,
          '--moduleDataPath', w.store, '--moduleSandbox', mode, '--modulePolicy', w.policy, '--loadModule', w.fixture]);
      });
      after(() => stopServer(server));

      it('a URL object reads the file it names', async () => {
        // (../../x.txt from handlers/probeService/read.js's own URL: /app/x.txt)
        assert.deepStrictEqual(await read({path: '../../x.txt', url: true}), {content: 'the file x.txt', code: null});
        assert.deepStrictEqual(await read({path: '../../x.txt#fragment', url: true}), {content: 'the file x.txt', code: null});
      });
      it('a file: URL\'s text as a string is a relative path, which names no file in /app', async () => {
        const got = await read({path: 'file:///app/x.txt'});
        assert.strictEqual(got.content, null, 'not the file the URL would name');
        // (Windows: the relative name holds a ':', which no file name there does; refused by its own code)
        if (!WIN) assert.strictEqual(got.code, 'ENOENT');
        else assert.ok(typeof(got.code) === 'string' && got.code !== 'null', JSON.stringify(got));
      });
      it('\'file:x-\' is the file of that name in /app, as Node reads it (not on Windows: no such name)', async function() {
        if (WIN) return this.skip();
        assert.deepStrictEqual(await read({path: 'file:x-'}), {content: 'the file named file:x-', code: null});
      });
    });
  });
  tmp.hooks();
});
