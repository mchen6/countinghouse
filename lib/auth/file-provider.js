'use strict';
// Default AuthProvider implementation (see provider.js): a flat JSON file,
// no external database required. Shape:
//
//   {
//     "<apiKey>": {"userName": "...", "devices": ["<deviceID>", ...], "admin": true,
//                  "runsModules": ["<module name>", ...]}
//   }
//
// `runsModules` is optional and names the modules (by the package.json name
// the server loads them under) that run AS this identity
// when they compose (see AuthProvider.identityForModule). Absent on every
// pre-existing entry, which is why nothing needs migrating.
//
// `devices` may contain the literal string "*" to mean "every device" --
// authenticate() and listDevices() both pass that through rather than
// resolving it against the live device set (see provider.js's listDevices
// comment for why). `admin` is optional, defaults to false, and is a
// *separate* capability from `devices` -- it gates the module-lifecycle
// routes (lib/routes/admin-only.js), not device access.
//
// Two zero-config ergonomics on top of the file itself, in priority order:
//
// 1. COUNTINGHOUSE_API_KEY env var: if set, that value authenticates with
//    wildcard device access *and* admin rights, independent of (and in
//    addition to) whatever auth.json contains -- never written to the
//    file, doesn't require one to exist at all. Meant for quick/ephemeral/
//    containerized deployments where a single shared key is enough and
//    writing a file is friction.
// 2. If auth.json doesn't exist on disk AND COUNTINGHOUSE_API_KEY isn't
//    set, a random demo key with wildcard access is generated and written
//    to auth.json, owner-only (so it survives a restart -- otherwise every
//    restart would invalidate whatever key was already handed out); the
//    file's path is printed, never the key (read it there). An *empty*
//    existing auth.json (`{}`) is left alone -- that's a deliberate "no one
//    is authorized yet" state, not a first-run.
//
// Under --debug without --authConfigPath (noFile) no file is read or made:
// its only key is COUNTINGHOUSE_API_KEY, when set; with neither, a declared
// module binds to the debug key (lib/device-manager.js). Under --debug with
// --authConfigPath, the file it names is read, never made (readOnly).
//
// The file holds API keys in the clear: it is read only when it is this
// user's own, a regular file under one name, never through a link, mode
// 0600 (on Windows, its ACL: this user's alone), as lib/private-file.js
// judges the identity secret. Anything else refuses the start (exit 2) or
// the reload, naming the fix and never a key (B-meter-keys 4r).
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const CountinghouseError = require('../countinghouse-error').CountinghouseError;
const jsonSyntaxWhere = require('../json-syntax-where');
const LOG     = require('../logger');
const safeEqual = require('./safe-equal').safeEqual;
const AuthProvider = require('./provider');
const privateFile = require('../private-file');
const {fixFor} = require('../private-file');

// The auth file as lib/private-file.js reads a private file (its form left
// to JSON.parse, which says where it is wrong). On Windows under
// --hardened, the parent checks it before the relaunch (prepareForHardened).
const AUTH_FILE = {what: 'the auth file', fileKind: 'keys', form: /^[\s\S]*$/, formText: 'JSON', maxBytes: 16 * 1024 * 1024, ownOnly: true,
  variable: 'COUNTINGHOUSE_AUTH_ACL_CHECKED'};
// (the default path and COUNTINGHOUSE_API_KEY's rule: one place, shared
// with the --hardened parent and the child's grant)
const {defaultConfigPath, envKeyOf} = require('./auth-file-defaults');
// The auth file's refusals at a start, its demo write and the --hardened
// parent's check: AUTH_CONFIG_INVALID (exit 2)
const CONFIG_SPEC = Object.assign({}, AUTH_FILE, {refuse: (message) => Object.assign(new Error(message), {code: 'AUTH_CONFIG_INVALID'})});
// (readOnly: the named file is not there)
const notThere = (configPath) => CONFIG_SPEC.refuse(`${configPath}, the auth file --authConfigPath names, is not there; under --debug it is read, never made`);
// (readOnly: refused when it is not there, or can't be looked at)
function lookAtNamed(configPath) {
  try {
    fs.statSync(configPath);
  } catch (e) {
    if (e != null && e.code === 'ENOENT') throw notThere(configPath);
    throw CONFIG_SPEC.refuse(`${configPath}, the auth file --authConfigPath names, can't be looked at (${(e != null && typeof(e.code) === 'string') ? e.code : 'no error code'})`);
  }
}
// -> the file's text, or null when it is not there; throws, with code, when
// it is not this user's own and owner-only
// (ownerUnchecked: read without the owner, mode and ACL checks, every other
// one made -- the reload's read of a file it can't verify, from which it
// applies only what tightens)
function readAuthFile(file, code, {ownerUnchecked = false, sameAs = null} = {}) {
  // (lib/private-file.js says what a refusal is about: its fix is named, and
  // a refusal of this user's own file that others may only read -- 'mode', or
  // 'acl' on Windows -- is marked, so a reload can tighten from it anyway;
  // another user's file, or one others may write ('mode-w', 'acl-w'), never is)
  const spec = Object.assign({}, AUTH_FILE, {ownerUnchecked, sameAs,
    refuse: (message, kind) => Object.assign(new Error(`${message}${fixFor(kind, file)}`), {code, ownerCheck: kind === 'mode' || kind === 'acl'})});
  return privateFile.readChecked(file, spec, {settle: false});
}

function FileAuthProvider(opts) {
  AuthProvider.call(this);
  opts = opts || {};

  // (noFile: --debug without --authConfigPath: no file read or made; its only key is COUNTINGHOUSE_API_KEY, when set)
  this.noFile = opts.noFile === true;
  this.readOnly = opts.readOnly === true;
  this.configPath = this.noFile ? null : (opts.configPath || defaultConfigPath());
  this.envKey = envKeyOf();
  this.config = {};
  this._load();
}

require('util').inherits(FileAuthProvider, AuthProvider);

// Loaded once at construction, not re-read per call; reload() (POST
// /reload-auth) re-reads it on the operator's command.
FileAuthProvider.prototype._load = function() {
  if (this.noFile) {
    this.config = {};
    return;
  }
  if (this.readOnly) lookAtNamed(this.configPath);
  else if (!fs.existsSync(this.configPath)) {
    this.config = this._absent();
    return;
  }

  // (not this user's own and owner-only: the start is refused, exit 2)
  const raw = readAuthFile(this.configPath, 'AUTH_CONFIG_INVALID');
  if (raw == null) {
    this.config = this._absent();
    return;
  }

  this.config = this._parsed(raw);
};

// No auth.json (seen missing, or gone by the read): under --debug (readOnly)
// refused, as the named file is never made; else none beside
// COUNTINGHOUSE_API_KEY, a complete, deliberate configuration alone (see the
// header comment: no unused demo key made next to it); under --hardened refused, the parent making it
// before the relaunch (this child has no write grant on it, and on Windows
// no PowerShell for its ACL); else the demo config.
FileAuthProvider.prototype._absent = function() {
  // (readOnly, under --debug: the named file is read, never made, whenever it is found gone)
  if (this.readOnly) throw notThere(this.configPath);
  if (this.envKey != null) return {};
  if (process.permission != null) {
    if (process.platform === 'win32') throw privateFile.refuseAbsentUnderHardened(this.configPath, CONFIG_SPEC);
    throw CONFIG_SPEC.refuse(`${this.configPath} does not exist, and under --hardened it is created before the relaunch: start countinghouse with --hardened itself, not under --permission directly`);
  }
  return this._generateDemoConfig();
};

// The startup load's parse (and the config another start wrote first,
// _loadWritten): JSON it can't parse is logged and holds no keys (readOnly,
// under --debug: refused); two
// entries with one id are refused (exit 2, framework.js): the server must
// not run with two users sharing an id.
FileAuthProvider.prototype._parsed = function(raw) {
  let config;
  try {
    config = JSON.parse(raw);
  } catch (e) {
    const said = `${this.configPath} is not valid JSON${jsonSyntaxWhere(e, raw)}`;
    if (this.readOnly) throw CONFIG_SPEC.refuse(said);
    LOG.E(new Error(`FileAuthProvider: ${said}`));
    return {};
  }
  const fail = (message) => Object.assign(new Error(message), {code: 'AUTH_CONFIG_INVALID'});
  // (an object of entries, each an object, as a reload requires: a JSON array was read as keys "0", "1", ..., the first
  // entry, its admin included, under the key "0"; an entry that is no object was skipped. Refused, by position, never
  // by key, with the reload's own words)
  checkShape(config, this.configPath, fail);
  this._warnKeysAsNames(config);
  return config;
};

// What a start and a reload both require of the file's config: an object of entries, each an object, whose devices (when
// given) is an array, and whose ids are sound (checkIds). Entries are named by position, never by key. fail(message) ->
// the error to throw (the start's AUTH_CONFIG_INVALID, a reload's AUTH_RELOAD_INVALID).
function checkShape(config, configPath, fail) {
  if (config == null || typeof(config) !== 'object' || Array.isArray(config)) throw fail(`${configPath} must hold an object of entries`);
  Object.keys(config).forEach((apiKey, i) => {
    const entry = config[apiKey];
    if (entry == null || typeof(entry) !== 'object' || Array.isArray(entry)) throw fail(`entry #${i + 1} in ${configPath} is not an object`);
    if (entry.devices != null && !Array.isArray(entry.devices)) throw fail(`entry #${i + 1} in ${configPath}: devices must be an array`);
  });
  checkIds(config, configPath, fail);
}

// The optional stable `id` of an entry (R2-1, lib/identity.js): a string of
// 1-128 printable characters, unique across the entries. Errors name entries
// by position, never by key.
const ID_FORM = /^[\x20-\x7e]{1,128}$/;
function checkIds(config, configPath, fail) {
  if (config == null || typeof(config) !== 'object') return;
  const seen = new Map();
  Object.keys(config).forEach((apiKey, i) => {
    const entry = config[apiKey];
    if (entry == null || typeof(entry) !== 'object' || entry.id == null) return;
    if (typeof(entry.id) !== 'string' || !ID_FORM.test(entry.id)) {
      throw fail(`entry #${i + 1} in ${configPath}: id must be a string of 1 to 128 printable characters`);
    }
    if (seen.has(entry.id)) throw fail(`${configPath}: entries ${seen.get(entry.id)} and ${i + 1} share id; every id must be unique`);
    seen.set(entry.id, i + 1);
  });
}

// User names are shown to callers -- a composite's bill (billedTo,
// authorizedAs), check_balance -- so a key that doubles as one is handed to
// every caller. Warns, once per entry at load, for an entry whose key equals
// its userName and for one with no userName (which callers see unnamed).
// Names the entry by position -- its user name here IS the key -- and never
// prints a key; startup continues.
FileAuthProvider.prototype._warnKeysAsNames = function(config) {
  if (config == null || typeof(config) !== 'object') return;
  Object.keys(config).forEach((apiKey, i) => {
    const entry = config[apiKey];
    if (entry == null || typeof(entry) !== 'object') return;
    if (entry.userName == null) {
      LOG.W(`FileAuthProvider: entry #${i + 1} in ${this.configPath} has no userName, so callers see no user name. ` +
            'User names are shown to callers (bills, check_balance); add a userName.');
    } else if (entry.userName === apiKey) {
      LOG.W(`FileAuthProvider: entry #${i + 1} in ${this.configPath} uses its API key as its user name. ` +
            'User names are shown to callers (bills, check_balance), so give it a userName different from its key.');
    }
  });
};

// Read and check the file for reload(): the config it holds, or an error
// that names what is wrong by entry position, never by key. Stricter than
// the startup load (which takes an unreadable file as "no keys"), because a
// reload must never replace a working config with a broken one.
// -> {config, verified, why}: verified false when the file could not be
// checked as this user's own and owner-only -- that check failed (a
// `jq ... > tmp && mv` edit leaves a 0644 file), or can't be made (under
// --hardened on Windows the ACL is checked only by the parent, before the
// relaunch) -- and was read without it (every other check made); why says
// which, naming the fix. reload() then applies only what tightens.
FileAuthProvider.prototype._readChecked = function() {
  const fail = (message) => Object.assign(new Error(message), {code: 'AUTH_RELOAD_INVALID'});
  let raw;
  let why = null;
  let sameAs = null;
  // Under --hardened on Windows a reload can't check the file at all (no PowerShell can run) and still tightens from it:
  // kept so by ruling, as CLAUDE.md's invariant has it -- a tightening is never refused. Whoever can write the file
  // can only remove access on this runtime through it, and refusing would keep a leaked key working until a restart.
  // Each such reload warns once, naming the file (reload()); what would add or widen is refused (tightenOnly).
  if (process.platform === 'win32' && process.permission != null) {
    why = `${this.configPath}'s ACL cannot be checked by a reload under --hardened on Windows: restart countinghouse to apply what adds or widens`;
  } else {
    try {
      // (as the start reads it: this user's own and owner-only)
      raw = readAuthFile(this.configPath, 'AUTH_RELOAD_INVALID');
    } catch (e) {
      if (e.ownerCheck !== true) throw e;
      // (on Windows the refusal ends with the lines that fix it: the follow-up on a line of its own, never pasted with the last)
      why = process.platform === 'win32'
        ? `${e.message}\nThen reload again, or restart countinghouse, to apply what adds or widens`
        : `${e.message}; then reload again, or restart countinghouse, to apply what adds or widens`;
      // (the read past it is of the refused file itself: one swapped in since is refused; a refusal that carries no
      // identity of its file is never read past)
      if (e.fileId == null) throw e;
      sameAs = e.fileId;
    }
  }
  if (why != null) raw = readAuthFile(this.configPath, 'AUTH_RELOAD_INVALID', {ownerUnchecked: true, sameAs});
  if (raw == null) throw fail(`${this.configPath} could not be read (ENOENT)`);
  let config;
  try {
    config = JSON.parse(raw);
  } catch (e) {
    throw fail(`${this.configPath} is not valid JSON${jsonSyntaxWhere(e, raw)}`);
  }
  checkShape(config, this.configPath, fail);
  return {config, verified: why == null, why};
};

// A reload from a file that could not be verified (_readChecked): only what
// tightens is applied -- revoking must never wait for a restart (CLAUDE.md:
// a tightening is never refused) -- and what adds or widens is refused, by
// entry number, never by key:
//   - an entry removed: applied;
//   - devices: the old ones it keeps (old '*' and a new list: that list;
//     a new '*' over an old list: the old list kept, refused);
//   - admin dropped: applied; granted: refused;
//   - runsModules: removals applied, additions refused;
//   - a new key, a changed id or userName, any other field changed: refused.
// -> {config, applied, refused: [text]}.
function tightenOnly(before, next) {
  const out = {};
  let applied = 0;
  const refused = [];
  const nextKeys = Object.keys(next);
  const posOf = (k) => nextKeys.indexOf(k) + 1;
  const list = (v) => (Array.isArray(v) ? v : []);
  const KNOWN = new Set(['userName', 'devices', 'admin', 'id', 'runsModules']);
  const isEntry = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);
  const changedEntries = new Set();
  Object.keys(before).forEach((k) => {
    if (!Object.prototype.hasOwnProperty.call(next, k)) { applied++; changedEntries.add(k); return; }
    const at = `entry #${posOf(k)}`;
    // (an entry that is no object authenticates nothing: it stays as it is,
    // never made one from a file nobody verified)
    if (!isEntry(before[k])) {
      if (JSON.stringify(before[k]) !== JSON.stringify(next[k])) refused.push(`${at}: changed`);
      out[k] = before[k];
      return;
    }
    const o = before[k];
    const n = isEntry(next[k]) ? next[k] : {};
    const r = Object.assign({}, o);
    const appliedBefore = applied;
    if (JSON.stringify(n.id) !== JSON.stringify(o.id)) refused.push(`${at}: its id changed`);
    if (JSON.stringify(n.userName) !== JSON.stringify(o.userName)) refused.push(`${at}: its userName changed`);
    // devices
    const od = list(o.devices);
    const nd = list(n.devices);
    const oAll = od.includes('*');
    const nAll = nd.includes('*');
    let devices = od;
    if (oAll && !nAll) devices = nd.slice();
    else if (!oAll && nAll) refused.push(`${at}: devices widened`);
    else if (!oAll) {
      devices = od.filter((d) => nd.includes(d));
      if (nd.some((d) => !od.includes(d))) refused.push(`${at}: devices widened`);
    }
    if (JSON.stringify(devices) !== JSON.stringify(od)) { applied++; r.devices = devices; }
    // admin
    if (o.admin === true && n.admin !== true) { applied++; delete r.admin; if (Object.prototype.hasOwnProperty.call(n, 'admin')) r.admin = n.admin; }
    else if (o.admin !== true && n.admin === true) refused.push(`${at}: admin granted`);
    // runsModules
    const om = list(o.runsModules);
    const nm = list(n.runsModules);
    const kept = om.filter((m) => nm.includes(m));
    if (nm.some((m) => !om.includes(m))) refused.push(`${at}: runsModules widened`);
    if (kept.length !== om.length) { applied++; r.runsModules = kept; }
    // anything else: as it was
    new Set(Object.keys(o).concat(Object.keys(n))).forEach((f) => {
      if (!KNOWN.has(f) && JSON.stringify(o[f]) !== JSON.stringify(n[f])) refused.push(`${at}: ${f} changed`);
    });
    if (applied !== appliedBefore) changedEntries.add(k);
    out[k] = r;
  });
  nextKeys.forEach((k, i) => {
    if (!Object.prototype.hasOwnProperty.call(before, k)) refused.push(`entry #${i + 1}: a new key`);
  });
  // A module two or more entries claimed has no composition identity
  // (identityForModule refuses a conflict): a removal that leaves it one
  // claimant would hand it that entry's identity, a grant. It stays unbound:
  // taken from that claimant too (a narrowing).
  const claimants = (config) => {
    const by = new Map();
    Object.keys(config).forEach((k) => {
      const e = config[k];
      if (!isEntry(e)) return;
      list(e.runsModules).forEach((m) => { if (!by.has(m)) by.set(m, []); by.get(m).push(k); });
    });
    return by;
  };
  const was = claimants(before);
  const now = claimants(out);
  now.forEach((keys, m) => {
    if (keys.length !== 1 || (was.get(m) || []).length < 2) return;
    const k = keys[0];
    out[k] = Object.assign({}, out[k], {runsModules: list(out[k].runsModules).filter((x) => x !== m)});
    applied++;
    changedEntries.add(k);
  });
  return {config: out, applied, refused, changedEntries: changedEntries.size};
}

// Every entry, for the identity index (lib/identity.js): the key, the name
// callers see, the admin flag, and the stable id when the entry has one.
// COUNTINGHOUSE_API_KEY is an entry too, as _lookup answers it (every
// device, admin): its jobs name it by id, and find it again (B-meter-keys
// (2)); listed last, so the file's entries keep the positions a clash
// names, under its own name, never the key. A file entry for the same key is
// answered as _lookup answers it -- the env key first: its name, every
// device, admin -- keeping only the entry's stable id, in its place (the
// index and the door agree: #518's high, L4 c).
FileAuthProvider.prototype.entries = function(callback) {
  const asEnv = (apiKey) => this.envKey != null && safeEqual(apiKey, this.envKey);
  const list = Object.keys(this.config).map((apiKey) => {
    const entry = this.config[apiKey] || {};
    if (asEnv(apiKey)) return {apiKey: apiKey, userName: 'env-key-user', isAdmin: true, id: entry.id};
    return {apiKey: apiKey, userName: entry.userName != null ? entry.userName : null, isAdmin: entry.admin === true, id: entry.id};
  });
  if (this.envKey != null && !Object.prototype.hasOwnProperty.call(this.config, this.envKey)) list.push({apiKey: this.envKey, userName: 'env-key-user', isAdmin: true});
  return callback(null, list);
};

// Every device ID a grant names, '*' aside: no key, no user (lib/pre-8-device-ids.js,
// removed after release 1). callback(null, [deviceID]).
FileAuthProvider.prototype.grantedDeviceIDs = function(callback) {
  const ids = new Set();
  for (const apiKey of Object.keys(this.config)) {
    const devices = (this.config[apiKey] || {}).devices;
    if (Array.isArray(devices)) for (const d of devices) if (typeof(d) === 'string' && d !== '*') ids.add(d);
  }
  return callback(null, [...ids]);
};

// Swaps the config in one assignment, so a call sees either the old config
// or the new one, never a mix. A file that fails _readChecked leaves the old
// config in place. `changed` counts entries added, removed or modified.
FileAuthProvider.prototype.reload = function(callback) {
  if (this.noFile) return callback(null, {ok: true, entries: 0, changed: 0, note: 'under --debug without --authConfigPath no auth file is read'});
  let read;
  try {
    read = this._readChecked();
  } catch (e) {
    LOG.E(new Error(`FileAuthProvider: reload refused, keeping the current config: ${e.message}`));
    return callback(e);
  }
  const before = this.config || {};
  if (!read.verified) {
    const t = tightenOnly(before, read.config);
    this.config = t.config;
    const which = (t.refused.length > 0) ? ` (${t.refused.join('; ')})` : '';
    const note = `${read.why}. Applied ${t.applied} change(s) that tighten; refused ${t.refused.length} that add or widen${which}`;
    LOG.W(`FileAuthProvider: reload from a file not verified as this user's own: ${note}`);
    // (the reload tool's own shape: ok only when nothing was refused,
    // changed in entries, the rest in its note)
    return callback(null, {ok: t.refused.length === 0, entries: Object.keys(t.config).length, changed: t.changedEntries, note});
  }
  const next = read.config;
  const keys = new Set(Object.keys(before).concat(Object.keys(next)));
  let changed = 0;
  keys.forEach((k) => { if (JSON.stringify(before[k]) !== JSON.stringify(next[k])) changed++; });
  this.config = next;
  this._warnKeysAsNames(next);
  return callback(null, {ok: true, entries: Object.keys(next).length, changed: changed});
};

// The demo key, written owner-only (lib/private-file.js createPrivate: 0600,
// on Windows this user's ACL alone), never printed: its file's path is.
// -> {config, written}: written false when another start wrote the file
// first (its config is that file's). A write that fails throws: no key
// anyone was told of, and the start is refused rather than run keyless.
function writeDemoConfig(configPath) {
  const demoKey = `demo-${crypto.randomBytes(16).toString('hex')}`;
  const config = {};
  config[demoKey] = {userName: 'demo', devices: ['*']};
  let written;
  try {
    written = privateFile.createPrivate(path.dirname(configPath), configPath, `${JSON.stringify(config, null, 2)}\n`, CONFIG_SPEC, '--authConfigPath');
  } catch (e) {
    throw Object.assign(new Error(`FileAuthProvider: failed to write the demo config to ${configPath}: ${e.message}`), {code: 'AUTH_CONFIG_INVALID'});
  }
  if (written !== true) return {config: null, written: false};

  console.log(`\n` +
    `============================================================\n` +
    `countinghouse: no ${configPath} found.\n` +
    `Generated a demo API key with access to every device, written to\n` +
    `${configPath} (readable by you only); the key is not printed.\n` +
    `Read it there, and replace it before any real deployment.\n` +
    `\n` +
    `Edit ${configPath} to add real keys (keep it mode 0600), or set\n` +
    `COUNTINGHOUSE_API_KEY for single-key mode instead.\n` +
    `============================================================\n`);
  return {config, written: true};
}

FileAuthProvider.prototype._generateDemoConfig = function() {
  const made = writeDemoConfig(this.configPath);
  // (another start wrote it first: that file is the config)
  return made.written ? made.config : this._loadWritten();
};

// The config another start wrote while this one made its demo file.
FileAuthProvider.prototype._loadWritten = function() {
  const raw = readAuthFile(this.configPath, 'AUTH_CONFIG_INVALID');
  return raw != null ? this._parsed(raw) : {};
};

// On POSIX under --hardened: the demo auth.json made here, in the parent,
// before the relaunch (the child is granted it read-only:
// lib/hardened-launch.js); none beside COUNTINGHOUSE_API_KEY, nor when there
// is one. (On Windows, prepareForHardened below makes it.) -> true when it
// made the file.
// (readOnly, under --debug: the named file is never made; one not there is refused)
FileAuthProvider.makeForHardened = function(configPath, readOnly) {
  if (readOnly === true) {
    lookAtNamed(configPath);
    return false;
  }
  if (envKeyOf() != null || fs.existsSync(configPath)) return false;
  return writeDemoConfig(configPath).written;
};

// On Windows under --hardened the relaunched server can't run the PowerShell
// the ACL check needs: the parent checks the auth file first, as it does the
// identity secret (framework.js; lib/private-file.js prepareForHardened). A
// file not there is made here, the demo config, as the child can't make one
// (no PowerShell for its ACL); none beside COUNTINGHOUSE_API_KEY, which is a
// whole configuration alone (as _load).
// -> true when it made the file.
// (readOnly, under --debug: the named file is never made; one not there is refused)
FileAuthProvider.prepareForHardened = function(configPath, readOnly) {
  let made = false;
  if (readOnly === true) lookAtNamed(configPath);
  privateFile.prepareForHardened(configPath, CONFIG_SPEC, {
    create: () => {
      if (readOnly === true) throw notThere(configPath);
      if (envKeyOf() != null) return false;
      made = writeDemoConfig(configPath).written;
      return undefined;
    },
    check: () => { readAuthFile(configPath, 'AUTH_CONFIG_INVALID'); }
  });
  return made;
};

FileAuthProvider.prototype._lookup = function(apiKey) {
  if (typeof(apiKey) !== 'string') return null;
  if (this.envKey != null && safeEqual(apiKey, this.envKey)) {
    // COUNTINGHOUSE_API_KEY is already a trusted, wildcard-device-access
    // bypass for the single-shared-key/container use case -- extending
    // that same trust to admin keeps it usable end-to-end for a minimal
    // deployment that only ever has this one key.
    return {userName: 'env-key-user', devices: ['*'], admin: true};
  }
  // Own entries only: a key such as "constructor" or "__proto__" named an
  // Object.prototype member and authenticated (review R1-5).
  if (!Object.prototype.hasOwnProperty.call(this.config, apiKey) || this.config[apiKey] == null) return null;
  const entry = this.config[apiKey];
  return {
    // (an entry with no userName has none -- as entries() says -- never
    // its key: a user name is shown to
    // callers, bills and check_balance)
    userName: entry.userName != null ? entry.userName : null,
    devices:  Array.isArray(entry.devices) ? entry.devices : [],
    admin:    entry.admin === true
  };
};

FileAuthProvider.prototype.authenticate = function(apiKey, deviceID, serviceID, actionName, callback) {
  const entry = this._lookup(apiKey);
  if (entry == null) return callback(null, {ok: false, userName: null, isAdmin: false, err: new CountinghouseError('SYSTEM_ERROR_UNKNOWN_USER')});

  if (deviceID != null) {
    const hasDevice = entry.devices.indexOf('*') !== -1 || entry.devices.indexOf(deviceID) !== -1;
    if (hasDevice !== true) return callback(null, {ok: false, userName: entry.userName, isAdmin: entry.admin, err: new CountinghouseError('USER_HAS_NO_DEVICE')});
  }

  return callback(null, {ok: true, userName: entry.userName, isAdmin: entry.admin, err: null});
};

FileAuthProvider.prototype.listDevices = function(apiKey, callback) {
  const entry = this._lookup(apiKey);
  return callback(null, {devices: entry != null ? entry.devices : []});
};

// Scans entries rather than keeping an index: auth.json is loaded once at
// construction and is small, and an index would be a second thing to keep
// correct. COUNTINGHOUSE_API_KEY is deliberately not consulted -- it is a
// wildcard *caller* bypass, and making it an implicit composition identity
// for every module would grant inner hops nobody configured.
FileAuthProvider.prototype.identityForModule = function(moduleName, callback) {
  const claimants = [];

  for (const apiKey in this.config) {
    const entry = this.config[apiKey];
    if (entry == null || !Array.isArray(entry.runsModules)) continue;
    if (entry.runsModules.indexOf(moduleName) !== -1) claimants.push(apiKey);
  }

  if (claimants.length === 0) return callback(null, {apiKey: null, conflicts: null});
  if (claimants.length > 1)   return callback(null, {apiKey: null, conflicts: claimants});

  return callback(null, {apiKey: claimants[0], conflicts: null});
};

FileAuthProvider.defaultConfigPath = defaultConfigPath;
FileAuthProvider.tightenOnly = tightenOnly;

module.exports = FileAuthProvider;
