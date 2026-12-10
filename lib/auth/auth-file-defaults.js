'use strict';
// What decides where auth.json is and whether it is made, in one place, with
// no other loads: the file auth provider (lib/auth/file-provider.js), the
// --hardened parent's create and check (framework.js), the child's grant
// (lib/hardened-launch.js) and the broker's protected lists
// (lib/fs-broker) must agree on both (B-meter-keys 4r).
const path = require('path');

// The default auth.json: in the working directory (dir, when given).
function defaultConfigPath(dir = process.cwd()) {
  return path.join(dir, 'auth.json');
}

// COUNTINGHOUSE_API_KEY, when set and not empty: a whole configuration alone,
// so no demo auth.json is made beside it. -> the key, or null.
function envKeyOf() {
  const k = process.env.COUNTINGHOUSE_API_KEY;
  return (k != null && k !== '') ? k : null;
}

// The auth store's file --authConfigPath names, resolved against cwd, else
// the file provider's default, auth.json; null for CouchDB, a remote store
// with no file here (lib/cli-options.js refuses a value that is not one
// path). What the broker protects (lib/fs-broker) is the file that holds
// the keys.
function authConfigPathOf(options, cwd = process.cwd()) {
  if (options.authProvider === 'couchdb') return null;
  const given = options.authConfigPath;
  if (typeof(given) === 'string' && given !== '') return path.resolve(cwd, given);
  return defaultConfigPath(cwd);
}

// The auth store as a message names it (where to edit a grant): its file,
// or CouchDB's database, which has no file here -- never "null", which
// options.authConfigPath is when the default applies (the final pass's
// gateway part, A13)
function authStoreName(options, cwd = process.cwd()) {
  const file = authConfigPathOf(options, cwd);
  return file != null ? file : 'the CouchDB database';
}

// The auth store's files: its file; [] for CouchDB.
function authStoreFilesOf(options, cwd = process.cwd()) {
  const file = authConfigPathOf(options, cwd);
  return (file == null) ? [] : [file];
}

// The default database of the sqlite auth store removed in 9.0.0,
// auth.sqlite3 in the working directory (dir), and its -wal, -shm and
// -journal files: refused to modules
// whatever --authProvider is (lib/fs-broker denied.js and protectedPaths).
function sqliteDefaultFilesOf(dir = process.cwd()) {
  const db = path.join(dir, 'auth.sqlite3');
  return ['', '-wal', '-shm', '-journal'].map((s) => db + s);
}

// The auth.json the file provider reads outside --debug, resolved against
// cwd, or null when it reads none: under --debug (the start's own file is
// providerAuthPathOf's), in the single-identity profile (its provider is in
// memory), or with the CouchDB provider. An empty --authConfigPath is the
// default, as the provider takes it.
function fileAuthPathOf(options, cwd = process.cwd()) {
  if (options.debug === true || options.singleIdentity === true) return null;
  if (options.authProvider === 'couchdb') return null;
  return authConfigPathOf(options, cwd);
}

// --debug with no auth file (docs/composite-tools.md): the file provider,
// no --authConfigPath and no COUNTINGHOUSE_API_KEY (as envKeyOf reads it),
// outside the single-identity profile. No auth file is read or made there:
// a module that declares calls binds to the debug key. -> true or false.
function debugWithoutAuthFile(options) {
  if (options.debug !== true || options.singleIdentity === true || options.authConfigPath != null) return false;
  if (options.authProvider != null && options.authProvider !== 'file') return false;
  return envKeyOf() == null;
}

// The auth file this start's provider reads, resolved against cwd, or null
// when it reads none. Outside --debug, fileAuthPathOf's. Under --debug only
// the file --authConfigPath names is read (framework.js stops a start whose
// named file is not there); with COUNTINGHOUSE_API_KEY alone the provider
// holds that key and reads no file. None in the single-identity profile or
// for another provider. The --hardened grant, its checks and the parent's
// preparation follow it (lib/hardened-launch.js, framework.js), and so does
// the file provider (lib/auth/index.js).
function providerAuthPathOf(options, cwd = process.cwd()) {
  if (options.debug !== true) return fileAuthPathOf(options, cwd);
  if (options.singleIdentity === true || options.authConfigPath == null) return null;
  if (options.authProvider != null && options.authProvider !== 'file') return null;
  return authConfigPathOf(options, cwd);
}
module.exports = {defaultConfigPath, envKeyOf, authConfigPathOf, authStoreName, authStoreFilesOf, sqliteDefaultFilesOf, fileAuthPathOf, debugWithoutAuthFile,
  providerAuthPathOf};
