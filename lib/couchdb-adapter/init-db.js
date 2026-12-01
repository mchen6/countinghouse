#!/usr/bin/env node
'use strict';
// Creates the `_users` db (if missing) and installs the `_design/user`
// design document + `byAppKeyWithBasicInfo` view that
// couchdb-auth-provider.js queries, on a fresh CouchDB instance. Written
// from scratch against the documented query contract this repo has
// always relied on (key: apiKey, value: [userName, balance, devices,
// admin]) -- there was never a copy of the original design document's
// real map function in this repo (or any write path to CouchDB at all),
// so this is a new implementation of the same contract, not a port of
// anything from a private registry/repo.
//
// Usage: node lib/couchdb-adapter/init-db.js --dbUrl <url>
//
// User documents, as far as couchdb-auth-provider.js's own map/query
// logic cares, are expected to look like:
//   {"type": "user", "appKey": "...", "userName": "...", "balance": 0,
//    "devices": [{"deviceID": "...", "priceRecord": {}}, ...], "admin": true}
// devices may also contain {"deviceID": "*"} for wildcard access -- an
// addition couchdb-auth-provider.js supports for consistency with
// FileAuthProvider/SqliteAuthProvider; the original schema had no such
// concept, and a document without it works exactly as before. `admin`
// (optional, defaults to falsy) is the same addition for the
// module-lifecycle routes (lib/routes/admin-only.js) -- independent of
// device access, same relationship as the other two backends.
//
// BUT: `_users` is CouchDB's own reserved system db, and it enforces its
// own validate_doc_update on every write regardless of what this repo's
// code reads -- verified live against a real CouchDB 3.5.2 instance that
// a document missing any of the below is rejected outright, before this
// codebase's map function ever sees it:
//   - "name": non-empty string (couchdb-auth-provider.js never reads
//     this field itself -- authenticate() matches on "appKey" -- but
//     CouchDB requires it to accept the write at all; using the same
//     value as appKey is a reasonable convention, not a requirement)
//   - "roles": [] (must exist and be an array, even if empty)
//   - "_id": must be exactly "org.couchdb.user:" + the "name" value
// A full, real, writable document looks like:
//   {"_id": "org.couchdb.user:someuser", "type": "user", "name": "someuser",
//    "roles": [], "appKey": "...", "userName": "...", "balance": 0,
//    "devices": [...], "admin": true}
// No built-in URL, and so no built-in admin credential: --dbUrl is required.
function parseArgs(argv) {
  let dbUrl = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dbUrl') dbUrl = argv[++i];
  }
  return {dbUrl: (typeof(dbUrl) === 'string' && dbUrl !== '') ? dbUrl : null};
}
// What is printed never carries the URL's user or password: a URL as its origin and path, and any text (an error from
// nano) with every user:password@ taken out
const shownUrl = (url) => { try { const u = new URL(url); u.username = ''; u.password = ''; return u.toString(); } catch (e) { return '<the --dbUrl given>'; } };
const shownText = (text) => String(text).replace(/\/\/[^/@\s]*@/g, '//');

// map's source is transmitted to CouchDB as a string (via
// Function.prototype.toString below) and run there, not in this process
// -- `emit` is a CouchDB view-server global, not a real function here.
//
// Deliberately an anonymous function *expression*, not a named function
// declaration -- verified live against a real CouchDB 3.5.2 instance
// (this path had never been exercised against one before) that a named
// declaration's .toString() output ("function byAppKeyWithBasicInfoMap(doc)
// {...}") fails CouchDB's map-function compilation with "Expression does
// not eval to a function", while the exact same body as an anonymous
// expression ("function(doc) {...}") compiles and queries correctly.
// CouchDB's query server evaluates the map source as an expression, and a
// named function *declaration* is a statement, not an expression, in that
// context -- the variable name here is just for readability in this file,
// it never reaches CouchDB.
// emit is CouchDB's, in the query server that runs this function's source
/* global emit */
const byAppKeyWithBasicInfoMap = function(doc) {
  if (doc.type === 'user' && doc.appKey != null) {
    emit(doc.appKey, [doc.userName, doc.balance, doc.devices, doc.admin]);
  }
};

const DESIGN_DOC = {
  _id: '_design/user',
  views: {
    byAppKeyWithBasicInfo: {
      map: byAppKeyWithBasicInfoMap.toString()
    }
  }
};

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dbUrl == null) {
    console.error('init-db needs --dbUrl <url>: the CouchDB to set up, with its admin user and password; there is no default');
    process.exit(2);
  }
  // (checked here first: Node's own dump of a URL it can't parse prints the whole URL, its password included; db-url.js)
  const problem = require('./db-url').dbUrlProblem(opts.dbUrl);
  if (problem != null) {
    console.error(`init-db: ${problem}`);
    process.exit(2);
  }
  let nano;
  try {
    nano = require('nano');
  } catch (e) {
    console.error('This script requires the "nano" package, which is not installed. Run: npm install nano');
    process.exit(1);
  }
  // (the client made here first: its refusal of the URL is said without the URL's user or password)
  try {
    nano(opts.dbUrl);
  } catch (e) {
    console.error(`init-db: --dbUrl could not be used: ${shownText(e && e.message)}`);
    process.exit(2);
  }
  setUp(opts.dbUrl, nano).then((shown) => {
    console.log(`ok: _users db ready, _design/user/byAppKeyWithBasicInfo view installed at ${shown}`);
  }, (e) => {
    console.error(`${(e && e.step) || 'init-db failed'}: ${shownText(e && e.message)}`);
    process.exit(1);
  });
}

// _users made (one there already is no error: 412), and _design/user written, updated in place when it is there (so a
// run again replaces it, never a rev conflict). nano's promise API, the only one nano 11 has (a callback given is never
// called), and nano 7 to 10 have too. -> the URL as shown (no user or password); a failure carries its step's words.
async function setUp(dbUrl, nano) {
  const server = nano(dbUrl);
  const step = (words) => (e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), {step: words}); };
  await server.db.create('_users').catch((e) => { if (!(e && e.statusCode === 412)) step('failed to create _users db')(e); });
  const usersDB = server.db.use('_users');
  // (none there is a 404; any other failure is said as itself, never taken for none and met as a conflict on the write)
  const existing = await usersDB.get('_design/user').catch((e) => { if (e && e.statusCode === 404) return null; return step('failed to read _design/user')(e); });
  const doc = JSON.parse(JSON.stringify(DESIGN_DOC));
  if (existing != null) doc._rev = existing._rev;
  await usersDB.insert(doc).catch(step('failed to write _design/user'));
  return shownUrl(dbUrl);
}

// (run as a script; a test takes its helpers)
if (require.main === module) main();
module.exports = {parseArgs, shownUrl, shownText, setUp};
