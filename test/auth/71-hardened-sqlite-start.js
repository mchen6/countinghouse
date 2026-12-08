'use strict';
// Under --hardened with the sqlite auth store, the server runs under Node's
// permission model, which refuses a look at any folder it isn't granted: the
// store's check of the folders above the database (lib/auth/private-store.js
// dirProblem, a walk to /) can't run there. The parent checks before the
// relaunch and hands on what it checked in the relaunch's hand-over on fd 3
// (parentChecked; lib/hardened-realpaths.js); the server takes only that
// same database (childChecked). Pinned here: a start with the default folder
// works and its server gives the database the parent made its schema, as
// does a start after one whose server failed; without the parent's word --
// none in the hand-over, or only in an environment variable -- or with a
// forged one, a server under the permission model refuses to start (exit 2,
// the fix named); a database swapped while the parent checks it, or after,
// is refused; a database that is not a regular file (a FIFO) is refused on
// both sides, never waited on. Linux and macOS: on Windows the sqlite store
// is refused at every start under --hardened.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const {ROOT, startServer, stopServer} = require('../helpers/sandbox-server');
const {whenHardened} = require('../helpers/hardened-node');
const {testPort} = require('../helpers/test-env');
const testTmp = require('../helpers/test-tmp');

const WHAT = 'the sqlite auth database';
const VARIABLE = 'COUNTINGHOUSE_SQLITE_STORE_CHECKED';
const STORE = JSON.stringify(path.join(ROOT, 'lib', 'auth', 'private-store.js'));
const REALPATHS = JSON.stringify(path.join(ROOT, 'lib', 'hardened-realpaths.js'));
const realpaths = require('../../lib/hardened-realpaths');
// (a side that waits on a FIFO is ended here, and its row fails)
const WAIT = {timeout: 15000, killSignal: 'SIGKILL'};
const tmp = testTmp.forFile(['ch-hardened-sqlstart-'], {base: os.tmpdir()});

// A folder this user alone can write in, whatever the umask (the store's
// own rule), under the test's temporary tree.
function privateDir() {
  const dir = path.join(tmp.mkdtemp('ch-hardened-sqlstart-'), 'store');
  fs.mkdirSync(dir, {mode: 0o700});
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync.native(dir);
}

// The parent's side, not under the permission model -> {status, stdout: what
// it hands on, as JSON, stderr: the refusal}. hook: the body of an afterOpen
// hook, given `file`.
function parent(db, hook) {
  const hooks = hook != null ? `{afterOpen: (file) => { const fs = require('fs'); ${hook} }}` : '{}';
  return spawnSync(process.execPath, ['-e', `
    const r = require(${STORE}).parentChecked(${JSON.stringify(db)}, ${JSON.stringify(WHAT)}, ${hooks});
    if (r.refusal != null) { process.stderr.write(r.refusal); process.exit(2); }
    process.stdout.write(r.checked == null ? '' : JSON.stringify(r.checked))`], Object.assign({encoding: 'utf8'}, WAIT));
}

// The child's side, under the permission model as the relaunch runs it:
// granted the runtime's code and the database's files, never their folder,
// and given a hand-over on fd 3 (a file here, as receive reads one) holding
// `handed` as the store's word: JSON text parsed, other text as it is, null
// for none -> {status, stdout: 'ok', stderr}. env: more of the child's
// environment.
function child(db, handed, env = {}) {
  const files = [db, `${db}-journal`, `${db}-wal`, `${db}-shm`];
  let word;
  try { word = handed == null ? undefined : JSON.parse(handed); } catch (e) { word = handed; }
  const handOver = path.join(tmp.mkdtemp('ch-hardened-sqlstart-'), 'hand-over.json');
  fs.writeFileSync(handOver, realpaths.handOverText({}, {}, undefined, undefined, word));
  const fd = fs.openSync(handOver, 'r');
  try {
    return spawnSync(process.execPath, ['--permission', `--allow-fs-read=${ROOT}`].concat(files.map((f) => `--allow-fs-read=${f}`), files.map((f) => `--allow-fs-write=${f}`), ['-e', `
      require(${REALPATHS}).receive();
      const p = require(${STORE}).preparedStore(${JSON.stringify(db)}, ${JSON.stringify(WHAT)});
      if (p != null) { process.stderr.write(p); process.exit(2); }
      process.stdout.write('ok')`]), Object.assign({encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd],
      env: Object.assign({}, process.env, realpaths.childEnv(), env)}, WAIT));
  } finally {
    fs.closeSync(fd);
  }
}

// (the tables the database holds, read by the test's own sqlite3)
function tables(sqlite3, dbPath) {
  return new Promise((resolve, reject) => {
    const d = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY);
    d.all('SELECT name FROM sqlite_master WHERE type = \'table\' ORDER BY name', (err, rows) => d.close(() => (err ? reject(err) : resolve(rows.map((r) => r.name)))));
  });
}

const NOT_CHECKED = /can't be checked under Node's permission model, and were not checked before the relaunch for this file: start countinghouse with --hardened instead of under node --permission/;
const NOT_THE_FILE = /is not the file checked before the relaunch \(it was changed or replaced since\): start again/;

describe('auth 71: under --hardened the sqlite store\'s folders are checked before the relaunch', function() {
  this.timeout(120000);
  tmp.hooks();
  let sqlite3 = null;
  try { sqlite3 = require('sqlite3'); } catch (e) { sqlite3 = null; }
  before(function() {
    if (process.platform === 'win32' || sqlite3 == null) this.skip();
  });

  describe('a server', () => {
    let server = null;
    afterEach(() => { if (server != null) stopServer(server); server = null; });

    whenHardened(it)('starts under --hardened with the database in the default folder, and gives the database the parent made its schema', async () => {
      const dir = privateDir();
      const db = path.join(dir, 'auth.sqlite3');
      server = await startServer(testPort(9880), ['--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--authProvider', 'sqlite'], {cwd: dir});
      const st = fs.lstatSync(db);
      assert.ok(st.isFile() && (st.mode & 0o777) === 0o600, `a private file: ${(st.mode & 0o777).toString(8)}`);
      assert.deepStrictEqual(await tables(sqlite3, db), ['module_identities', 'user_devices', 'users'], 'the server\'s schema');
    });

    whenHardened(it)('a database the parent made, left empty by a start whose server failed, is taken by the next start and stays 0600', async () => {
      const dir = privateDir();
      const db = path.join(dir, 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      // (the server's side fails: no word from the parent)
      const failed = child(db, null);
      assert.strictEqual(failed.status, 2, failed.stdout);
      assert.match(failed.stderr, NOT_CHECKED);
      assert.strictEqual(fs.lstatSync(db).size, 0, 'left empty');
      server = await startServer(testPort(9883), ['--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--authProvider', 'sqlite'], {cwd: dir});
      assert.strictEqual(fs.lstatSync(db).mode & 0o777, 0o600);
      assert.deepStrictEqual(await tables(sqlite3, db), ['module_identities', 'user_devices', 'users'], 'the server\'s schema');
    });

    whenHardened(it)('starts under --hardened --debug with an auth file named, whose server builds its provider: the parent checks the database there too', async () => {
      const dir = privateDir();
      const db = path.join(dir, 'auth.sqlite3');
      server = await startServer(testPort(9884), ['--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--debug', '--authProvider', 'sqlite', '--authConfigPath', db], {cwd: dir});
      // (the start's grant check builds the provider, which makes its schema
      // after the ready line: waited for, with a bound; without the parent's
      // check the provider is refused and no schema ever comes)
      let seen = null;
      for (const until = Date.now() + 20000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
        try { seen = await tables(sqlite3, db); } catch (e) { seen = e.code || e.message; }
        if (Array.isArray(seen) && seen.length === 3) break;
      }
      assert.deepStrictEqual(seen, ['module_identities', 'user_devices', 'users'], 'the server\'s schema');
    });

    whenHardened(it)('starts under --hardened with the database named through a link to its folder: the server opens it by the folder\'s real path', async () => {
      const dir = privateDir();
      const link = path.join(path.dirname(dir), 'keys-link');
      fs.symlinkSync(dir, link);
      server = await startServer(testPort(9885), ['--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--authProvider', 'sqlite', '--authConfigPath', path.join(link, 'auth.sqlite3')], {cwd: dir});
      assert.deepStrictEqual(await tables(sqlite3, path.join(dir, 'auth.sqlite3')), ['module_identities', 'user_devices', 'users'], 'the server\'s schema');
    });

    whenHardened(it)('under --hardened the folders on the path as given are checked as a plain start checks them: a link in a folder others can write in refuses it', async () => {
      const dir = privateDir();
      // (a folder anyone may write in, not sticky, holding a link to the
      // private folder: whoever can replace the link picks the folder)
      const shared = path.join(path.dirname(dir), 'shared');
      fs.mkdirSync(shared);
      fs.chmodSync(shared, 0o777);
      fs.symlinkSync(dir, path.join(shared, 'keys'));
      const given = path.join(shared, 'keys', 'auth.sqlite3');
      const plain = require(path.join(ROOT, 'lib', 'auth', 'private-store.js')).storeProblem(given, WHAT);
      assert.ok(typeof(plain) === 'string' && plain.includes(`is under ${shared}, and group or others can write in it`), String(plain));
      server = await startServer(testPort(9886), ['--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--authProvider', 'sqlite', '--authConfigPath', given], {cwd: dir, expectExit: true});
      assert.strictEqual(server.exitCode, 2, server.output.slice(-2000));
      assert.ok(server.output.includes(plain), server.output.slice(-2000));
      assert.ok(!fs.existsSync(path.join(dir, 'auth.sqlite3')), 'no database made');
    });

    it('under the permission model without the parent\'s word refuses to start, naming the fix', async () => {
      const dir = privateDir();
      server = await startServer(testPort(9881), ['--workerThread', '--moduleSandbox', 'enforce', '--authProvider', 'sqlite'],
        {cwd: dir, expectExit: true, nodeArgs: ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-worker', '--allow-child-process', '--allow-addons']});
      assert.strictEqual(server.exitCode, 2, server.output.slice(-2000));
      assert.match(server.output, NOT_CHECKED);
    });

    it('under the permission model with the parent\'s word in an environment variable only refuses to start: the word comes in the hand-over', async () => {
      const dir = privateDir();
      const db = path.join(dir, 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      assert.ok(p.stdout !== '', 'a word to set');
      server = await startServer(testPort(9882), ['--workerThread', '--moduleSandbox', 'enforce', '--authProvider', 'sqlite'],
        {cwd: dir, expectExit: true, env: {[VARIABLE]: p.stdout}, nodeArgs: ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '--allow-worker', '--allow-child-process', '--allow-addons']});
      assert.strictEqual(server.exitCode, 2, server.output.slice(-2000));
      assert.match(server.output, NOT_CHECKED);
    });
  });

  describe('the handoff', () => {
    it('the parent makes the database (empty, 0600) and hands on its identity; the child takes it and drops the variable', () => {
      const db = path.join(privateDir(), 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      const id = JSON.parse(p.stdout);
      const st = fs.lstatSync(db, {bigint: true});
      // (its path and identity only: no size or mtime, which may change between the two looks)
      assert.deepStrictEqual(id, {path: db, dev: String(st.dev), ino: String(st.ino)});
      assert.strictEqual(Number(st.size), 0);
      assert.strictEqual(Number(st.mode) & 0o777, 0o600);
      assert.ok(!(VARIABLE in process.env), 'no environment variable');
      const c = child(db, p.stdout);
      assert.strictEqual(c.status, 0, c.stderr);
      assert.strictEqual(c.stdout, 'ok');
    });

    it('the child refuses with no word from the parent, another file\'s, or a malformed one', () => {
      const db = path.join(privateDir(), 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      const id = JSON.parse(p.stdout);
      for (const handed of [null, JSON.stringify(Object.assign({}, id, {path: `${db}x`})), 'not json', JSON.stringify(Object.assign({}, id, {ino: 5}))]) {
        const c = child(db, handed);
        assert.strictEqual(c.status, 2, `${handed}: ${c.stdout}`);
        assert.match(c.stderr, NOT_CHECKED, String(handed));
      }
    });

    it('a database replaced after the parent\'s check is refused by the child', () => {
      const db = path.join(privateDir(), 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      fs.renameSync(db, `${db}.old`);
      fs.closeSync(fs.openSync(db, 'wx', 0o600));
      const c = child(db, p.stdout);
      assert.strictEqual(c.status, 2, c.stdout);
      assert.match(c.stderr, NOT_THE_FILE);
    });

    it('a database replaced while the parent checks it is never handed on', () => {
      const db = path.join(privateDir(), 'auth.sqlite3');
      const p = parent(db, 'fs.renameSync(file, file + \'.old\'); fs.copyFileSync(file + \'.old\', file); fs.chmodSync(file, 0o600);');
      assert.strictEqual(p.status, 2, p.stdout);
      assert.match(p.stderr, /was changed or replaced while it was checked: start again/);
      assert.strictEqual(p.stdout, '', 'nothing handed on');
    });

    it('a database that is a FIFO is refused by the parent and by the child, never waited on', function() {
      const dir = privateDir();
      const db = path.join(dir, 'auth.sqlite3');
      if (spawnSync('mkfifo', ['-m', '600', db]).status !== 0) this.skip();
      const p = parent(db);
      assert.strictEqual(p.status, 2, `${p.signal || ''} ${p.stdout}`);
      assert.match(p.stderr, /is not a regular file/);
      const st = fs.lstatSync(db, {bigint: true});
      const c = child(db, JSON.stringify({path: db, dev: String(st.dev), ino: String(st.ino)}));
      assert.strictEqual(c.status, 2, `${c.signal || ''} ${c.stdout}`);
      assert.match(c.stderr, /is not a regular file/);
    });

    it('a database with a second name is refused by the child', () => {
      const db = path.join(privateDir(), 'auth.sqlite3');
      const p = parent(db);
      assert.strictEqual(p.status, 0, p.stderr);
      fs.linkSync(db, `${db}.second`);
      const c = child(db, p.stdout);
      assert.strictEqual(c.status, 2, c.stdout);
      assert.match(c.stderr, /has 2 names \(hard links\)/);
    });
  });
});
