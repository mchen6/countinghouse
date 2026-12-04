// auth 67: CouchDB has no built-in URL, and so no built-in admin credential. --authProvider
// couchdb without --dbUrl, or with one that is not a URL, is refused (AUTH_CONFIG_INVALID, exit 2 at start), before nano
// is needed; init-db.js needs a --dbUrl that is a URL too, and what it prints never carries the URL's user or password.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const CouchDBAuthProvider = require('../../lib/couchdb-adapter/couchdb-auth-provider');
const initDb = require('../../lib/couchdb-adapter/init-db');
const {testPort} = require('../helpers/test-env');
// (the start is refused before it listens; a port all the same, as the port guard asks of every spawned server)
const PORT = testPort(9772);

describe('auth 67: CouchDB: no built-in URL or admin credential; nothing printed carries one', () => {
  it('the provider without a --dbUrl is refused, naming the option', () => {
    for (const opts of [undefined, {}, {dbUrl: ''}, {dbUrl: null}]) {
      assert.throws(() => new CouchDBAuthProvider(opts), (e) => e.code === 'AUTH_CONFIG_INVALID'
        && e.message === '--authProvider couchdb needs --dbUrl <url>: the CouchDB holding the users, with its user and password; there is no default');
    }
  });

  it('the options carry no built-in --dbUrl', () => {
    const o = Object.create(require('../../lib/cli-options'));
    o.setOptions({_: []});
    assert.strictEqual(o.dbUrl, null);
  });

  it('init-db without --dbUrl exits 2, naming it; with one it never prints its user or password', () => {
    const script = path.join(__dirname, '..', '..', 'lib', 'couchdb-adapter', 'init-db.js');
    const r = spawnSync(process.execPath, [script], {encoding: 'utf8'});
    assert.strictEqual(r.status, 2, r.stderr);
    assert.strictEqual(r.stderr.trim(), 'init-db needs --dbUrl <url>: the CouchDB to set up, with its admin user and password; there is no default');
    assert.strictEqual(initDb.parseArgs([]).dbUrl, null);
    // (built at run time: no user:password URL literal in the source)
    const pass = 's'.repeat(12);
    assert.strictEqual(initDb.shownUrl(`http://admin:${pass}@127.0.0.1:5984`), 'http://127.0.0.1:5984/');
    assert.strictEqual(initDb.shownText(`connect ECONNREFUSED http://admin:${pass}@127.0.0.1:5984/_users`), 'connect ECONNREFUSED http://127.0.0.1:5984/_users');
  });

  it('a start with --authProvider couchdb and no --dbUrl exits 2, under --debug too (where the provider is made only at a reload)', () => {
    const framework = path.join(__dirname, '..', '..', 'framework.js');
    for (const extra of [[], ['--debug']]) {
      const r = spawnSync(process.execPath, [framework, '--authProvider', 'couchdb', '--port', String(PORT), '--no-workerThread', ...extra], {encoding: 'utf8', timeout: 30000});
      assert.strictEqual(r.status, 2, `${extra.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /--authProvider couchdb needs --dbUrl <url>: the CouchDB holding the users, with its user and password; there is no default/);
    }
  });

  // A --dbUrl Node can't parse (a mistyped port; a password with a raw "/") is refused before anything parses it: Node's
  // own dump of such a URL prints it whole, the password included. Built at run time.
  const BAD_LINE = '--dbUrl is not a valid URL: check its port, and percent-encode any / ? # @ or : in its user and password';
  const SCHEME_LINE = '--dbUrl must begin with http:// or https://';
  const pass = `pw${'q'.repeat(10)}`;
  // (a mistyped port; a raw "/" in the password; digits then a raw "/", which parses, its password read as a path)
  const badUrls = () => [`http://admin:${pass}@127.0.0.1:59x4`, `http://admin:ab/${pass}@127.0.0.1:5984`, `http://admin:1234/${pass}@127.0.0.1:5984`];
  // (no "http://": "admin:" read as the scheme)
  const noScheme = () => `admin:${pass}@127.0.0.1:5984`;

  it('a --dbUrl that is not a URL: init-db exits 2 with no password printed', () => {
    const script = path.join(__dirname, '..', '..', 'lib', 'couchdb-adapter', 'init-db.js');
    for (const url of badUrls()) {
      const r = spawnSync(process.execPath, [script, '--dbUrl', url], {encoding: 'utf8', timeout: 30000});
      assert.strictEqual(r.status, 2, r.stderr);
      assert.strictEqual(r.stderr.trim(), `init-db: ${BAD_LINE}`);
      assert.ok(!(r.stdout + r.stderr).includes(pass), r.stderr);
    }
    const r = spawnSync(process.execPath, [script, '--dbUrl', noScheme()], {encoding: 'utf8', timeout: 30000});
    assert.strictEqual(r.status, 2, r.stderr);
    assert.strictEqual(r.stderr.trim(), `init-db: ${SCHEME_LINE}`);
    assert.ok(!(r.stdout + r.stderr).includes(pass), r.stderr);
  });

  it('a --dbUrl that is not a URL: the provider refuses it, and a start exits 2, with no password printed', () => {
    for (const url of badUrls()) {
      assert.throws(() => new CouchDBAuthProvider({dbUrl: url}), (e) => e.code === 'AUTH_CONFIG_INVALID' && e.message === BAD_LINE && !String(e.stack).includes(pass));
    }
    assert.throws(() => new CouchDBAuthProvider({dbUrl: noScheme()}), (e) => e.code === 'AUTH_CONFIG_INVALID' && e.message === SCHEME_LINE);
    const framework = path.join(__dirname, '..', '..', 'framework.js');
    // (the two that parse are the ones the start line would have logged whole)
    for (const [url, line] of [[badUrls()[0], BAD_LINE], [badUrls()[2], BAD_LINE], [noScheme(), SCHEME_LINE]]) {
      const r = spawnSync(process.execPath, [framework, '--authProvider', 'couchdb', '--dbUrl', url, '--port', String(PORT), '--no-workerThread'], {encoding: 'utf8', timeout: 30000});
      assert.strictEqual(r.status, 2, r.stderr);
      assert.ok(r.stderr.includes(line), r.stderr);
      assert.ok(!(r.stdout + r.stderr).includes(pass), r.stderr);
    }
  });
});
