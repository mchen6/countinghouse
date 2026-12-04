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
// read(rows) maps the rows inside the chain, so a row that can't be read is an error answered, never a throw outside it.
// An answer that doesn't come within LOOKUP_MS is a refusal (a CouchDB that takes the connection and never answers). An
// error is answered as a new one with nano's message and status only, every form of the keys in hide replaced: nano's
// own error carries the request, the looked-up key in its URL.
// The whole view (entries) has a bound of its own, LIST_MS: a big user database takes longer than one key. A request
// answered at its bound is not aborted (nano's view takes no signal), so the requests still out are capped, by
// provider: MAX_WAITING lookups (and LIST_WAITING lists, apart), past which one is refused at once rather than open
// another. A slot is taken before the request goes out (a burst in one turn can't pass the cap) and freed when the
// request settles, or after ABANDON_MS at the latest (Node's fetch gives up on a response's headers by then; a request
// stalled past it is counted gone, so a CouchDB back after an outage is asked again within minutes, never refused until
// a restart).
const LOOKUP_MS = 10000;
const LIST_MS = 60000;
const MAX_WAITING = 64;
const LIST_WAITING = 4;
const ABANDON_MS = 300000;
let lookupMs = LOOKUP_MS;
let listMs = LIST_MS;
let maxWaiting = MAX_WAITING;
// (every form a key may take in an error: as written, JSON, escaped JSON, URL- and form-encoded)
const keyForms = (s) => {
  const json = JSON.stringify(s);
  const form = (v) => new URLSearchParams({k: v}).toString().slice(2);
  return [json, encodeURIComponent(json), form(json), json.slice(1, -1), s, encodeURIComponent(s), form(s)];
};
// (total: a key it can't put in every form -- a lone surrogate, which encodeURIComponent refuses -- gives the plain
// failure, never a throw in the chain's last handler)
const cleanError = (e, hide) => {
  let out;
  try {
    if (!(e instanceof Error)) return new Error('CouchDB lookup failed');
    let m = String(e.message);
    for (const s of hide) {
      for (const f of keyForms(s).sort((x, y) => y.length - x.length)) {
        if (f !== '') m = m.split(f).join('<key>');
      }
    }
    out = new Error(m);
  } catch (unformed) {
    out = new Error('CouchDB lookup failed');
  }
  if (e != null && e.statusCode != null) out.statusCode = e.statusCode;
  if (e != null && typeof(e.code) === 'string') out.code = e.code;
  return out;
};
// slots: {n, max} -- the provider's own, lookups and lists apart
const answered = (slots, ask, read, callback, hide = [], ms = lookupMs) => {
  let done = false;
  let timer = null;
  const once = (err, value) => {
    if (done) return;
    done = true;
    if (timer != null) clearTimeout(timer);
    process.nextTick(callback, err, value);
  };
  if (slots.n >= slots.max) return once(new Error(`CouchDB isn't answering: ${slots.max} lookups are still waiting`));
  // (the slot taken now, before anything is asked; freed once, whichever comes first)
  slots.n++;
  let held = true;
  const free = () => { if (held) { held = false; slots.n--; } };
  const gone = setTimeout(free, ABANDON_MS);
  if (typeof(gone.unref) === 'function') gone.unref();
  timer = setTimeout(() => once(new Error(`CouchDB didn't answer within ${ms / 1000} s`)), ms);
  if (typeof(timer.unref) === 'function') timer.unref();
  Promise.resolve().then(() => {
    const p = ask();
    if (p == null || typeof(p.then) !== 'function') throw new Error('CouchDB\'s answer has no rows: nano 7 or later is needed');
    return p;
  }).then((v) => {
    free();
    clearTimeout(gone);
    if (v == null || !Array.isArray(v.rows)) throw new Error('CouchDB\'s answer has no rows');
    return read(v.rows);
  }, (e) => { free(); clearTimeout(gone); throw e; }).then((value) => once(null, value), (e) => once(cleanError(e, hide)));
};
// A view row as the design document emits it: {key, value: [userName, balance, devices, admin, id?]}, or a throw
const UNREADABLE_ROW = 'CouchDB\'s row for this key can\'t be read: its user document is malformed';
// One row read, for a lookup and for the list alike: -> {apiKey, userName, devices, admin, id}, or a throw. A userName
// may be missing (identity takes an entry without one as null) but is never anything but text; devices may be missing
// (none), else a list of {deviceID: text}.
const readRow = (row) => {
  if (row == null || typeof(row) !== 'object' || typeof(row.key) !== 'string' || !Array.isArray(row.value)) throw new Error(UNREADABLE_ROW);
  const value = row.value;
  if (value[0] != null && typeof(value[0]) !== 'string') throw new Error(UNREADABLE_ROW);
  const devicesRaw = value[2];
  if (devicesRaw != null && !Array.isArray(devicesRaw)) throw new Error(UNREADABLE_ROW);
  const devices = (devicesRaw || []).map((d) => {
    if (d == null || typeof(d) !== 'object' || typeof(d.deviceID) !== 'string') throw new Error(UNREADABLE_ROW);
    return d.deviceID;
  });
  return {apiKey: row.key, userName: value[0] == null ? null : value[0], devices, admin: value[3] === true, id: value[4] != null ? String(value[4]) : undefined};
};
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
  // (this provider's requests still out, lookups and lists apart)
  this._slots = {n: 0, max: maxWaiting};
  this._listSlots = {n: 0, max: LIST_WAITING};
}

require('util').inherits(CouchDBAuthProvider, AuthProvider);

// (a provider built without its constructor, as a test builds one, gets its slots on first use)
CouchDBAuthProvider.prototype._slotsFor = function(name) {
  if (this[name] == null) this[name] = name === '_listSlots' ? {n: 0, max: LIST_WAITING} : {n: 0, max: maxWaiting};
  return this[name];
};

CouchDBAuthProvider.prototype._lookup = function(apiKey, callback) {
  if (typeof(apiKey) !== 'string') return callback(null, null);
  const id = meterId(apiKey);
  const hit = this._cache.get(id);
  if (hit !== undefined) {
    this._cache.delete(id);   // (set again: the most recently used last)
    this._cache.set(id, hit);
    return callback(null, hit);
  }

  // (the row whose key IS the key asked: CouchDB matches view keys by ICU collation, so the real key with an ignorable
  // character added -- a soft hyphen, a zero-width one, a control character -- finds the real user's row; never taken)
  const read = (rows) => {
    const mine = rows.filter((r) => r != null && typeof(r) === 'object' && r.key === apiKey);
    if (mine.length === 0) return null;
    // (two documents for one key: which user it is can't be told -- refused, never the first one taken)
    if (mine.length > 1) throw new Error('CouchDB has more than one user document for this key');
    const row = readRow(mine[0]);
    return {userName: row.userName, devices: row.devices, admin: row.admin};
  };
  answered(this._slotsFor('_slots'), () => this.usersDB.view('user', 'byAppKeyWithBasicInfo', {key: apiKey}), read, (err, entry) => {
    if (err) return callback(err);
    if (entry == null) return callback(null, null);
    this._cache.delete(id);
    if (this._cache.size >= CACHE_MAX) this._cache.delete(this._cache.keys().next().value);
    this._cache.set(id, entry);
    return callback(null, entry);
  }, [apiKey]);
};

// Every user, for the identity index (lib/identity.js): the whole view. The
// stable id is the view's 5th value when the design document emits doc.id;
// the one init-db installs today emits four, so every user falls back to
// their key until it is re-run.
CouchDBAuthProvider.prototype.entries = function(callback) {
  // (a row that can't be read, or a key held by more than one document, is left out, as a lookup of that key refuses it
  // too: never the whole list failed for one document; how many were left out is said, once a reading)
  const read = (rows) => {
    const count = new Map();
    for (const row of rows) if (row != null && typeof(row) === 'object' && typeof(row.key) === 'string') count.set(row.key, (count.get(row.key) || 0) + 1);
    let left = 0;
    const list = rows.flatMap((row) => {
      let read;
      try { read = readRow(row); } catch (e) { left++; return []; }
      if (count.get(row.key) > 1) { left++; return []; }
      return [{apiKey: read.apiKey, userName: read.userName, isAdmin: read.admin, id: read.id}];
    });
    if (left === 1) require('../logger').W('CouchDB: 1 user document left out of the list of users (malformed, or more than one for the same key); its key can\'t sign in until it\'s fixed');
    else if (left > 1) require('../logger').W(`CouchDB: ${left} user documents left out of the list of users (malformed, or more than one for the same key); their keys can't sign in until they're fixed`);
    return list;
  };
  answered(this._slotsFor('_listSlots'), () => this.usersDB.view('user', 'byAppKeyWithBasicInfo', {}), read, callback, [], listMs);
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
// (a test's: the lookup's bound, null for its own)
CouchDBAuthProvider.forTests = {lookupMs: (ms) => { lookupMs = (ms == null) ? LOOKUP_MS : ms; }, listMs: (ms) => { listMs = (ms == null) ? LIST_MS : ms; }, maxWaiting: (n) => { maxWaiting = (n == null) ? MAX_WAITING : n; }};
// (identity's deadline on a start's or a reload's build stays above it: lib/identity.js BUILD_DEADLINE_MS)
CouchDBAuthProvider.LIST_MS = LIST_MS;
module.exports = CouchDBAuthProvider;
