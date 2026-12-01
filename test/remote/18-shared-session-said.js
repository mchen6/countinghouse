// remote 18: a runtime that serves keys says, once a module's remote, that it is reached through one connection and
// one session shared by every key, as its credential is; a single-identity
// runtime (ch-local's) serves one user and says nothing. Registry level: register's notes, as module-manager logs them.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {ROOT} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const REMOTE = testPort(9776);   // declared only: nothing binds it (C's block, test/ports.md)
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-18'], {base: require('os').tmpdir()});

// (host: another origin for the same port, declared only; withCredential false: a remote that sends none)
function probeAt(port, {host = '127.0.0.1', withCredential = true} = {}) {
  const dir = path.join(tmpDirs.mkdtemp('ch-remote-18-'), 'remote-probe');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), dir, {recursive: true});
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.countinghouse.remotes[0].url = `http://${host}:${port}/mcp`;
  if (!withCredential) delete pkg.countinghouse.remotes[0].credential;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
  return {dir, name: pkg.countinghouse.remotes[0].name};
}

describe('remote 18: a remote shared by every key is said so, once, where keys are served', function() {
  this.timeout(30000);
  const cli = require('../../lib/cli-options');
  const registry = require('../../lib/remote');
  const credentials = require('../../lib/remote/credentials');
  let PROBE = null;
  let SHARED = null;
  let saved = null;
  let singleWas;
  before(() => {
    require('../../lib/logger').createLogger();
    PROBE = probeAt(REMOTE);
    SHARED = `remote ${PROBE.name} (http://127.0.0.1:${REMOTE}) is reached through one connection and one session, shared by every key this runtime serves, as its credential is; if that server keeps state in a session, every key shares it`;
    saved = credentials.snapshot();
    singleWas = cli.singleIdentity;
    const file = path.join(tmpDirs.mkdtemp('ch-remote-18a-'), 'remote-credentials.json');
    fs.writeFileSync(file, JSON.stringify({[`http://127.0.0.1:${REMOTE}`]: ['CH_TEST_REMOTE_TOKEN'], [`http://localhost:${REMOTE}`]: ['CH_TEST_REMOTE_TOKEN']}));
    credentials.configure(file);
    process.env.CH_TEST_REMOTE_TOKEN = `ghp_${'C'.repeat(36)}`;
  });
  after(async () => {
    await registry.unregister('shared-probe');
    await registry.unregister('single-probe');
    await registry.unregister('plain-probe');
    await registry.unregister('moved-probe');
    credentials.restore(saved);
    cli.setOptions({workerThread: false});
    cli.singleIdentity = singleWas;
    delete process.env.CH_TEST_REMOTE_TOKEN;
  });

  it('a runtime that serves keys says it once, at the first load, and not at a reload', async () => {
    cli.setOptions({workerThread: false, debug: true});
    assert.notStrictEqual(cli.singleIdentity, true);
    const first = registry.register('shared-probe', PROBE.dir);
    assert.deepStrictEqual(first.problems, []);
    assert.strictEqual(first.notes.filter((n) => n === SHARED).length, 1, first.notes.join('\n'));
    await registry.unregister('shared-probe');
    const again = registry.register('shared-probe', PROBE.dir);
    assert.ok(!again.notes.includes(SHARED), again.notes.join('\n'));
  });

  it('a remote that gets no credential is said without "as its credential is"', async () => {
    cli.setOptions({workerThread: false, debug: true});
    const plain = probeAt(REMOTE, {withCredential: false});
    const r = registry.register('plain-probe', plain.dir);
    assert.deepStrictEqual(r.problems, []);
    const said = `remote ${plain.name} (http://127.0.0.1:${REMOTE}) is reached through one connection and one session, shared by every key this runtime serves; if that server keeps state in a session, every key shares it`;
    assert.strictEqual(r.notes.filter((n) => n === said).length, 1, r.notes.join('\n'));
  });

  it('a reload that moves the remote to another origin says it again, for the new origin', async () => {
    cli.setOptions({workerThread: false, debug: true});
    const first = registry.register('moved-probe', probeAt(REMOTE).dir);
    assert.strictEqual(first.notes.filter((n) => /shared by every key/.test(n)).length, 1, first.notes.join('\n'));
    await registry.unregister('moved-probe');
    const moved = probeAt(REMOTE, {host: 'localhost'});
    const again = registry.register('moved-probe', moved.dir);
    assert.deepStrictEqual(again.problems, []);
    assert.strictEqual(again.notes.filter((n) => n.startsWith(`remote ${moved.name} (http://localhost:${REMOTE}) is reached through one connection`)).length, 1, again.notes.join('\n'));
  });

  it('a single-identity runtime says nothing of it', async () => {
    cli.setOptions({workerThread: false, debug: true});
    cli.singleIdentity = true;
    const r = registry.register('single-probe', PROBE.dir);
    assert.ok(!r.notes.some((n) => /shared by every key/.test(n)), r.notes.join('\n'));
  });

  tmpDirs.hooks();
});
