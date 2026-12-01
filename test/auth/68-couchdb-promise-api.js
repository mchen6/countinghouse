// auth 68: the CouchDB provider and init-db use nano's promise API, the only one nano 11 has (it dropped callbacks:
// a callback given is never called). Before, the provider's lookups never answered and init-db installed no view and
// exited silently. Unit level: a fake nano that, like nano 11, answers with promises only and ignores any callback,
// put in place of require('nano') for this file (in hooks).
const assert = require('assert');
const Module = require('module');
const path = require('path');

// A user's document as the view emits it: key apiKey, value [userName, balance, devices, admin, id?]
const ROWS = [{key: 'k-ok-0123456789', value: ['u1', 0, [{deviceID: 'dev-a'}], true]}, {key: 'k-two-012345678', value: ['u2', 0, [{deviceID: '*'}], false]}];

function fakeNano(seen) {
  const db = (name) => ({
    view: (ddoc, view, qs) => {
      seen.push(['view', name, ddoc, view, qs]);
      const rows = (qs && qs.key != null) ? ROWS.filter((r) => r.key === qs.key) : ROWS;
      return Promise.resolve({rows});
    },
    get: (id) => { seen.push(['get', name, id]); return Promise.reject(Object.assign(new Error('missing'), {statusCode: 404})); },
    insert: (doc) => { seen.push(['insert', name, doc._id]); return Promise.resolve({ok: true}); },
    info: () => Promise.resolve({db_name: name})
  });
  return () => ({db: {create: (name) => { seen.push(['create', name]); return Promise.resolve({ok: true}); }, use: db}});
}

describe('auth 68: CouchDB through nano\'s promise API (nano 11 has no callbacks)', function() {
  this.timeout(5000);
  const seen = [];
  const FAKE = path.join(__dirname, '..', 'fixtures', 'fake-nano.js');
  let realResolve;
  let loggerWas;
  before(() => {
    const LOG = require('../../lib/logger');
    loggerWas = LOG.logger;
    LOG.createLogger();
    realResolve = Module._resolveFilename;
    Module._resolveFilename = function(request, ...rest) { return request === 'nano' ? FAKE : realResolve.call(this, request, ...rest); };
    require.cache[FAKE] = {id: FAKE, filename: FAKE, loaded: true, exports: fakeNano(seen)};
  });
  after(() => {
    require('../../lib/logger').logger = loggerWas;
    Module._resolveFilename = realResolve;
    delete require.cache[FAKE];
  });

  it('authenticate(): a known key with its device is let in; another device, or an unknown key, is not', async () => {
    const Provider = require('../../lib/couchdb-adapter/couchdb-auth-provider');
    const p = new Provider({dbUrl: 'http://127.0.0.1:5984'});
    const auth = (key, device) => new Promise((resolve, reject) => p.authenticate(key, device, null, null, (err, r) => (err ? reject(err) : resolve(r))));
    const ok = await auth('k-ok-0123456789', 'dev-a');
    assert.deepStrictEqual([ok.ok, ok.userName, ok.isAdmin], [true, 'u1', true]);
    assert.strictEqual((await auth('k-ok-0123456789', 'dev-b')).ok, false);
    assert.strictEqual((await auth('k-unknown-000000', 'dev-a')).ok, false);
    const devices = await new Promise((resolve, reject) => p.listDevices('k-two-012345678', (err, r) => (err ? reject(err) : resolve(r))));
    assert.deepStrictEqual(devices, {devices: ['*']});
  });

  it('entries(): every user of the view', async () => {
    const Provider = require('../../lib/couchdb-adapter/couchdb-auth-provider');
    const p = new Provider({dbUrl: 'http://127.0.0.1:5984'});
    const list = await new Promise((resolve, reject) => p.entries((err, r) => (err ? reject(err) : resolve(r))));
    assert.deepStrictEqual(list.map((e) => [e.apiKey, e.userName, e.isAdmin]), [['k-ok-0123456789', 'u1', true], ['k-two-012345678', 'u2', false]]);
  });

  it('a lookup that fails answers its error, once', async () => {
    const Provider = require('../../lib/couchdb-adapter/couchdb-auth-provider');
    const p = new Provider({dbUrl: 'http://127.0.0.1:5984'});
    p.usersDB = {view: () => Promise.reject(new Error('connect ECONNREFUSED'))};
    const got = await new Promise((resolve) => p.authenticate('k-x-0123456789', 'dev-a', null, null, (err) => resolve(err)));
    assert.match(String(got && got.message), /ECONNREFUSED/);
    // (a view that throws, or a nano before 7 answering with no promise: an error answered, never a throw)
    for (const [view, said] of [[() => { throw new Error('view threw'); }, 'view threw'], [() => ({on() {}}), 'CouchDB\'s answer has no rows: nano 7 or later is needed'],
      [() => Promise.resolve({}), 'CouchDB\'s answer has no rows']]) {
      const q = new Provider({dbUrl: 'http://127.0.0.1:5984'});
      q.usersDB = {view};
      const err = await new Promise((resolve) => q.authenticate('k-y-0123456789', 'dev-a', null, null, (e) => resolve(e)));
      assert.strictEqual(err && err.message, said);
    }
  });

  it('init-db: creates _users and installs the view, through promises', async () => {
    const initDb = require('../../lib/couchdb-adapter/init-db');
    seen.length = 0;
    await initDb.setUp('http://127.0.0.1:5984', require('nano'));
    assert.deepStrictEqual(seen.map((s) => s.slice(0, 3)), [['create', '_users'], ['get', '_users', '_design/user'], ['insert', '_users', '_design/user']]);
  });

  it('init-db: a read of _design/user that fails other than "not there" is said as itself, never written over', async () => {
    const initDb = require('../../lib/couchdb-adapter/init-db');
    const nano = require('nano');
    const failing = () => { const s = nano(); const use = s.db.use; s.db.use = (n) => Object.assign(use(n), {get: () => Promise.reject(Object.assign(new Error('internal'), {statusCode: 500}))}); return s; };
    await assert.rejects(initDb.setUp('http://127.0.0.1:5984', failing), (e) => e.step === 'failed to read _design/user' && e.message === 'internal');
  });
});
