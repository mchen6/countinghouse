'use strict';
// CouchDBAuthProvider: wraps the CouchDB-backed authentication logic that
// used to live inline in lib/user-auth.js (before the AuthProvider
// refactor -- see docs/design-decisions.md's AuthProvider
// section) as a pluggable AuthProvider (lib/auth/provider.js)
// implementation. This is the only place in the repo that still needs a
// real CouchDB instance -- nano is deliberately NOT a package.json
// dependency anymore, it's required lazily below, only when this
// provider is actually selected (--authProvider couchdb).
//
// Behavior mirrors the original doUserAuth's non-debug branch: `_users`
// db (CouchDB's own reserved system db name, reused for application user
// records -- a pre-existing quirk this port doesn't change), view
// `user`/`byAppKeyWithBasicInfo`, `key: apiKey`, value = [userName,
// balance, devices, admin] where devices = [{deviceID, priceRecord}, ...]
// -- see lib/couchdb-adapter/init-db.js for the from-scratch design-doc
// that produces this shape. balance/priceRecord are read but not part of
// authenticate()'s result -- that's MeteringProvider's domain now, not
// AuthProvider's (see provider.js's header comment). `admin` (the 4th
// tuple element, may be undefined/null for a document predating this
// field or one that never set it -- treated as not-admin either way) is
// part of the result: it gates the module-lifecycle routes
// (lib/routes/admin-only.js), independent of device access.
//
// A small in-process cache (never expires, restart to pick up changes)
// avoids hitting CouchDB on every single call -- the original had a
// similar goal via a shared Redis cache, but AuthProvider is
// deliberately independent of MeteringProvider's Redis usage now (see
// docs/cross-cutting-matrix.md), so this uses a plain in-memory map
// instead, matching how FileAuthProvider/SqliteAuthProvider already
// treat their own config as static-until-restart.
function requireNano() {
  try {
    return require('nano');
  } catch (e) {
    throw new Error('CouchDBAuthProvider requires the "nano" package, which is not installed. Run: npm install nano');
  }
}

const CountinghouseError = require('../countinghouse-error').CountinghouseError;
// nano's promise API, the only one nano 11 has (it dropped callbacks: a callback given is never called), and nano 7 to
// 10 have too. ask() -> its promise -> callback(err, value), called once, outside the promise's chain: a throw in the
// callback is the caller's own, never taken for the promise's rejection and answered a second time. A throw in ask() is
// an error answered; so is an ask() that gives no promise (a nano before 7 answers with a request object), said as that,
// and an answer with no rows. (A view not installed is CouchDB's own 404, answered as it is.)
const answered = (ask, callback) => Promise.resolve().then(() => {
  const p = ask();
  if (p == null || typeof(p.then) !== 'function') throw new Error('CouchDB\'s answer has no rows: nano 7 or later is needed');
  return p;
}).then((v) => {
  if (v == null || !Array.isArray(v.rows)) throw new Error('CouchDB\'s answer has no rows');
  return v;
}).then((v) => process.nextTick(callback, null, v), (e) => process.nextTick(callback, e));
const AuthProvider = require('../auth/provider');
const {meterId} = require('../key-fingerprint');
const CACHE_MAX = 4096;

function CouchDBAuthProvider(opts) {
  AuthProvider.call(this);
  opts = opts || {};
  // (no built-in URL, and so no built-in admin credential: the operator names the CouchDB, with its user and password)
  if (typeof(opts.dbUrl) !== 'string' || opts.dbUrl === '') {
    throw Object.assign(new Error('--authProvider couchdb needs --dbUrl <url>: the CouchDB holding the users, with its user and password; there is no default'), {code: 'AUTH_CONFIG_INVALID'});
  }

  // (checked first: Node's own dump of a URL it can't parse prints it whole, its password included; db-url.js)
  const problem = require('./db-url').dbUrlProblem(opts.dbUrl);
  if (problem != null) throw Object.assign(new Error(problem), {code: 'AUTH_CONFIG_INVALID'});
  const nano = requireNano();
  this.dbUrl = opts.dbUrl;
  this.usersDB = nano(this.dbUrl).db.use('_users');

  // meterId(apiKey) -> {userName, devices, admin}, never the key itself
  // (CLAUDE.md, C-meter-keys-3), at most CACHE_MAX, the least recently used
  // let go. A Map, not an object: a key such as "constructor" found
  // Object.prototype's member (review R1-5).
  this._cache = new Map();
}

require('util').inherits(CouchDBAuthProvider, AuthProvider);

CouchDBAuthProvider.prototype._lookup = function(apiKey, callback) {
  if (typeof(apiKey) !== 'string') return callback(null, null);
  const id = meterId(apiKey);
  const hit = this._cache.get(id);
  if (hit !== undefined) {
    this._cache.delete(id);   // (set again: the most recently used last)
    this._cache.set(id, hit);
    return callback(null, hit);
  }

  answered(() => this.usersDB.view('user', 'byAppKeyWithBasicInfo', {key: apiKey}), (err, doc) => {
    if (err) return callback(err);
    if (doc.rows.length === 0) return callback(null, null);

    const userName    = doc.rows[0].value[0];
    const devicesRaw  = doc.rows[0].value[2];
    const adminRaw    = doc.rows[0].value[3];
    let devices = [];
    if (Array.isArray(devicesRaw)) {
      devices = devicesRaw.map((d) => { return d.deviceID; });
    }

    const entry = {userName: userName, devices: devices, admin: adminRaw === true};
    this._cache.delete(id);
    if (this._cache.size >= CACHE_MAX) this._cache.delete(this._cache.keys().next().value);
    this._cache.set(id, entry);
    return callback(null, entry);
  });
};

// Every user, for the identity index (lib/identity.js): the whole view. The
// stable id is the view's 5th value when the design document emits doc.id;
// the one init-db installs today emits four, so every user falls back to
// their key until it is re-run.
CouchDBAuthProvider.prototype.entries = function(callback) {
  answered(() => this.usersDB.view('user', 'byAppKeyWithBasicInfo', {}), (err, doc) => {
    if (err) return callback(err);
    const list = (doc.rows || []).filter((row) => typeof(row.key) === 'string').map((row) => ({
      apiKey: row.key, userName: row.value[0], isAdmin: row.value[3] === true, id: row.value[4] != null ? String(row.value[4]) : undefined
    }));
    return callback(null, list);
  });
};

CouchDBAuthProvider.prototype.authenticate = function(apiKey, deviceID, serviceID, actionName, callback) {
  this._lookup(apiKey, (err, entry) => {
    if (err) return callback(err);
    if (entry == null) return callback(null, {ok: false, userName: null, isAdmin: false, err: new CountinghouseError('SYSTEM_ERROR_UNKNOWN_USER')});

    if (deviceID != null) {
      // '*' wildcard grant: not part of the original CouchDB schema, but
      // supported here for consistency with FileAuthProvider/
      // SqliteAuthProvider (see lib/couchdb-adapter/init-db.js's header
      // comment) -- harmless if no document ever uses it.
      const hasDevice = entry.devices.indexOf('*') !== -1 || entry.devices.indexOf(deviceID) !== -1;
      if (hasDevice !== true) return callback(null, {ok: false, userName: entry.userName, isAdmin: entry.admin, err: new CountinghouseError('USER_HAS_NO_DEVICE')});
    }

    return callback(null, {ok: true, userName: entry.userName, isAdmin: entry.admin, err: null});
  });
};

// The cache is what makes a change need a restart; emptying it makes the next
// call for each key read CouchDB again.
CouchDBAuthProvider.prototype.reload = function(callback) {
  this._cache.clear();
  return callback(null, {ok: true, entries: null, changed: 0, note: 'cache cleared; each key is read from CouchDB on its next call'});
};

CouchDBAuthProvider.prototype.listDevices = function(apiKey, callback) {
  this._lookup(apiKey, (err, entry) => {
    if (err) return callback(err);
    return callback(null, {devices: entry != null ? entry.devices : []});
  });
};

CouchDBAuthProvider.CACHE_MAX = CACHE_MAX;
module.exports = CouchDBAuthProvider;
