// auth 67: CouchDB has no built-in URL, and so no built-in admin credential (R-1-1-gateway-mustfix b). --authProvider
// couchdb without --dbUrl is refused (AUTH_CONFIG_INVALID, exit 2 at start), before nano is needed; init-db.js needs
// --dbUrl too, and what it prints never carries the URL's user or password.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const CouchDBAuthProvider = require('../../lib/couchdb-adapter/couchdb-auth-provider');
const initDb = require('../../lib/couchdb-adapter/init-db');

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
    assert.strictEqual(initDb.shownUrl('http://admin:s3cret-pass@127.0.0.1:5984'), 'http://127.0.0.1:5984/');
    assert.strictEqual(initDb.shownText('connect ECONNREFUSED http://admin:s3cret-pass@127.0.0.1:5984/_users'), 'connect ECONNREFUSED http://127.0.0.1:5984/_users');
  });
});
