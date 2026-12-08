'use strict';
// MIGRATION.md's 9.0.0 script, as an operator runs it: the block between
// its export-auth-sqlite markers is taken from the file itself, saved, and
// run with this Node against a sqlite store in the shape the removed
// provider made (built here, with node:sqlite). What it writes is read back
// by the file provider, so the two can't drift apart.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const tmp = require('../helpers/test-tmp').forFile(['ch-auth73-']);

const ROOT = path.join(__dirname, '..', '..');

function scriptFromMigration() {
  const text = fs.readFileSync(path.join(ROOT, 'MIGRATION.md'), 'utf8');
  const m = /<!-- export-auth-sqlite:begin -->\n```js\n([\s\S]*?)```\n<!-- export-auth-sqlite:end -->/.exec(text);
  assert.ok(m != null, 'MIGRATION.md has no export-auth-sqlite block');
  return m[1];
}

// (keys made here, never a realistic literal)
const key = (n) => ['t73', n, 'k'.repeat(12)].join('-');

function store(file, {old} = {}) {
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(old ? 'CREATE TABLE users (apiKey TEXT PRIMARY KEY, userName TEXT)'
    : 'CREATE TABLE users (apiKey TEXT PRIMARY KEY, userName TEXT, admin INTEGER DEFAULT 0, id TEXT)');
  db.exec('CREATE TABLE user_devices (apiKey TEXT NOT NULL, deviceID TEXT NOT NULL, PRIMARY KEY (apiKey, deviceID))');
  // (a store made before 6.1.0 has no module_identities table)
  if (!old) db.exec('CREATE TABLE module_identities (moduleName TEXT PRIMARY KEY, apiKey TEXT NOT NULL)');
  if (old) {
    db.prepare('INSERT INTO users VALUES (?, ?)').run(key(1), null);
  } else {
    db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(key(1), 'ops', 1, 'ops-stable');
    db.prepare('INSERT INTO users (apiKey, userName) VALUES (?, ?)').run(key(2), 'reader');
    db.prepare('INSERT INTO user_devices VALUES (?, ?)').run(key(1), '*');
    db.prepare('INSERT INTO user_devices VALUES (?, ?)').run(key(2), 'dev-a');
    db.prepare('INSERT INTO user_devices VALUES (?, ?)').run(key(2), 'dev-b');
    db.prepare('INSERT INTO user_devices VALUES (?, ?)').run(key(9), 'dev-z');
    db.prepare('INSERT INTO module_identities VALUES (?, ?)').run('mod-one', key(2));
  }
  db.close();
}

function run(dir, from, to) {
  const script = path.join(dir, 'export-auth-sqlite.js');
  if (!fs.existsSync(script)) fs.writeFileSync(script, scriptFromMigration());
  return spawnSync(process.execPath, [script, from, to], {cwd: dir, encoding: 'utf8', timeout: 60000});
}

describe('auth 73: MIGRATION.md\'s sqlite export, run as written', function() {
  this.timeout(120000);

  it('writes auth.json owner-only, with every user, grant, admin, id and binding; an orphan grant is counted', () => {
    const dir = tmp.mkdtemp('ch-auth73-');
    store(path.join(dir, 'auth.sqlite3'));
    const r = run(dir, 'auth.sqlite3', 'auth.json');
    assert.ok(r.status === 0, `status ${r.status}: ${r.stderr}`);
    assert.match(r.stdout, /wrote 2 entries/);
    assert.match(r.stdout, /skipped 1 grant row/);
    const out = path.join(dir, 'auth.json');
    if (process.platform !== 'win32') assert.ok((fs.statSync(out).mode & 0o777) === 0o600, (fs.statSync(out).mode & 0o777).toString(8));
    const config = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepStrictEqual(Object.keys(config).sort(), [key(1), key(2)]);
    assert.deepStrictEqual(config[key(1)], {userName: 'ops', devices: ['*'], admin: true, id: 'ops-stable'});
    assert.deepStrictEqual(config[key(2)], {userName: 'reader', devices: ['dev-a', 'dev-b'], runsModules: ['mod-one']});
    // (no key on either stream)
    for (const n of [1, 2, 9]) assert.ok(!r.stdout.includes(key(n)) && !r.stderr.includes(key(n)), `key ${n} printed`);
  });

  it('the file provider reads what it wrote: the key authenticates, with its grant and binding', (done) => {
    const dir = tmp.mkdtemp('ch-auth73-');
    store(path.join(dir, 'auth.sqlite3'));
    assert.ok(run(dir, 'auth.sqlite3', 'auth.json').status === 0);
    const FileAuthProvider = require('../../lib/auth/file-provider');
    const p = new FileAuthProvider({configPath: path.join(dir, 'auth.json')});
    p.authenticate(key(2), 'dev-b', 'svc', 'act', (err, a) => {
      if (err) return done(err);
      assert.ok(a.ok === true, JSON.stringify(Object.keys(a)));
      p.identityForModule('mod-one', (e2, ident) => {
        if (e2) return done(e2);
        assert.ok(ident.apiKey === key(2), 'mod-one is not bound to the reader');
        done();
      });
    });
  });

  it('a store from before the admin and id columns and the module bindings table: a user with no name gets none', () => {
    const dir = tmp.mkdtemp('ch-auth73-');
    store(path.join(dir, 'old.sqlite3'), {old: true});
    const r = run(dir, 'old.sqlite3', 'auth.json');
    assert.ok(r.status === 0, `status ${r.status}: ${r.stderr}`);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8')), {[key(1)]: {devices: []}});
  });

  it('an auth.json already there is never replaced: one line, status 1', () => {
    const dir = tmp.mkdtemp('ch-auth73-');
    store(path.join(dir, 'auth.sqlite3'));
    fs.writeFileSync(path.join(dir, 'auth.json'), '{}\n', {mode: 0o600});
    const r = run(dir, 'auth.sqlite3', 'auth.json');
    assert.ok(r.status === 1, `status ${r.status}`);
    assert.match(r.stderr, /auth\.json already exists; nothing written/);
    assert.ok(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8') === '{}\n', 'replaced');
  });

  it('opens the store read-only: the database file is unchanged', () => {
    const dir = tmp.mkdtemp('ch-auth73-');
    const db = path.join(dir, 'auth.sqlite3');
    store(db);
    const before = fs.readFileSync(db);
    assert.ok(run(dir, 'auth.sqlite3', 'auth.json').status === 0);
    assert.ok(Buffer.compare(before, fs.readFileSync(db)) === 0, 'the database changed');
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['auth.json', 'auth.sqlite3', 'export-auth-sqlite.js']);
  });

  tmp.hooks();
});
