'use strict';
// --hardened: re-launch this server under Node's permission model
// (docs/superpowers/specs/2026-10-15-module-sandbox-foundation-design.md,
// section 5). The flags have to be given when Node starts, so framework.js
// calls relaunch() before doing anything else and the child, which sees
// process.permission, carries on normally.
const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const spawn = require('child_process').spawn;

// Symlinks resolved, so a link under the root cannot point a module outside it.
// Under --hardened the root's real path comes from the parent (a granted
// directory that Node may refuse to realpath; lib/hardened-realpaths.js).
function real(p) {
  try { return require('./hardened-realpaths').realpathSync(p); } catch (e) { return path.resolve(p); }
}

function insideRoot(modulePath, root) {
  const p = real(modulePath);
  const r = real(root);
  return p === r || p.startsWith(r + path.sep);
}

// The settings file's folder under --hardened (the owner's ruling, 12-04):
// the settings tool writes there -- the file (a temporary file renamed over
// it), settings.lock (a temporary file linked to it) and history.jsonl, each
// with names made at the time -- so it needs read and write on the folder,
// not on a file. It is granted only when the folder is the settings file's
// own. A settings file inside --storePath needs nothing more: the store is
// granted already, and the file is reached through the store's own
// spelling. It is still refused when the store is or holds the device config
// folder or a file the runtime is granted only to read, or is inside the
// device config folder. A folder that is a filesystem root, holds a * in its
// real path, is or holds the user's home, is or holds the countinghouse
// installation, the key file's or the key database's folder, --modulePath or
// --moduleDataPath, holds the store, or is, holds or is inside the
// installation's code (the folders its package.json ships, the folder of
// each file it ships below its top, its node_modules) or a dependency's
// code root beside it, or that holds a link anywhere inside it, refuses the
// start: a grant there would let the server rewrite what --hardened keeps it
// from (a folder inside the module folders stays granted: the owner's
// ruling). Folders are compared by their kernel real paths and by identity
// (dev and ino, lib/file-identity.js): one folder can have two real paths (a
// bind mount, macOS's /System/Volumes/Data). A path that can't be read
// refuses the start (fail closed).
// What the folder may not be or hold, one row each:
const HELD_BY_NO_SETTINGS_FOLDER = Object.freeze([
  {what: 'the countinghouse installation', path: (o, installDir) => installDir},
  // (made after the grant probe on a first start: its nearest folder there)
  {what: 'the key file\'s folder', path: (o, i, cwd) => { const f = authDefaults().fileAuthPathOf(o, cwd); return f == null ? null : path.dirname(f); }, mayBeMissing: true},
  {what: 'the key database\'s folder', path: (o, i, cwd) => (o.authProvider === 'sqlite' ? path.dirname(authDefaults().authConfigPathOf(o, cwd)) : null), mayBeMissing: true},
  {what: 'the module folder (--modulePath)', path: (o, i, cwd) => path.resolve(cwd, o.modulePath)},
  {what: 'the module data folder (--moduleDataPath)', path: (o, i, cwd) => path.resolve(cwd, o.moduleDataPath)},
  {what: 'the store (--storePath)', path: (o, i, cwd) => (o.store === 'local' && o.storePath != null ? path.resolve(cwd, o.storePath) : null)}
]);
const authDefaults = () => require('./auth/auth-file-defaults');

// The home folders a start has: the environment's (os.homedir: HOME,
// USERPROFILE) and the account's own (os.userInfo). Each one found adds
// refusals, so an environment variable can add a home but never take one
// away. When the account names none (os.userInfo throws: no entry for the
// user), the environment's counts only if it is there: one naming a folder
// that isn't would take the home refusal away. None found refuses the start
// (settingsFolder). With no account entry the account's home can't be
// known, so an environment home that is there is taken as the one home: the
// only case where the environment decides which home is refused. (homedir,
// userInfo, exists: the tests')
function homeFolders({homedir = os.homedir, userInfo = os.userInfo, exists = fs.existsSync} = {}) {
  const read = (f) => { try { const h = f(); return typeof(h) === 'string' && h !== '' ? h : null; } catch (e) { return null; } };
  const env = read(homedir);
  const account = read(() => userInfo().homedir);
  if (account == null) return env != null && exists(env) ? [env] : [];
  return env == null || env === account ? [account] : [env, account];
}

// (a glob's characters, in a package.json `files` entry)
const GLOB = /[*?[\]{}!]/;
// The installation's folders of code, from its package.json `files`: each
// folder entry (with its slash or without it: "lib" names the folder when
// it is one), and the folder of each file entry below the top
// (spec/schema.json: spec); a top-level file names the installation
// itself, which has its own row. A glob counts from its literal part.
// isFolder(entry): whether the entry is a folder of the installation (a
// stat that fails but for "not there" is thrown: fail closed).
function shippedFolders(files, isFolder) {
  const out = [];
  for (const f of (Array.isArray(files) ? files : [])) {
    if (typeof(f) !== 'string' || f === '') continue;
    const literal = f.split(GLOB)[0];
    const named = literal === f && (f.endsWith('/') || isFolder(f));
    const dir = named ? f : path.posix.dirname(literal.endsWith('/') ? `${literal}.` : literal);
    const clean = dir.replace(/\/+$/, '');
    if (clean !== '' && clean !== '.' && !out.includes(clean)) out.push(clean);
  }
  return out;
}

// options, installDir, cwd; realpath: the kernel's real path of the folder
// to grant (the parent's recorder's, so the child is handed what was
// resolved here; everything else is resolved by fs.realpathSync.native and
// not handed over); homedirs: the tests' (homeFolders); codeRoots: the
// dependencies' code roots beside the installation that --hardened grants
// read on (identity.codeRootsFor, permissionFlags); fsOps, maxEntries,
// ceiling: the tests' (the stat calls, to stand in for a bind mount; the
// walk's cap; the ceiling's path, readOnlyConfigs)
// -> {dir: the folder to grant (null: none needed), refusal: one line or
//     null, file: the settings file as the server reaches it -- through the
//     folder granted, or the store's own spelling -- or null}
// (the most entries the walk for links reads: a folder of the file's own
// holds a few; past this the start is refused, never left to run long)
const SETTINGS_FOLDER_ENTRIES = 10000;
// The folders --hardened grants write on for one file of the runtime's own,
// each checked as above: the settings file's, and the sqlite key
// database's, which SQLite writes its journals beside. The database's
// folder is held to the settings folder's refusals but its own row; it is
// never reached through the store (the server opens the database by the
// path it is given). The folders it is compared with are there by then
// (prepareGrants makes them, before permissionFlags). file: the file, or
// null when there is none.
const OWN_FOLDERS = Object.freeze({
  settings: Object.freeze({
    file: (o, cwd) => (o.settingsFile == null ? null : path.resolve(cwd, o.settingsFile)),
    folder: 'the settings file\'s folder', own: 'the settings file\'s own', ownRow: null, viaStore: true,
    fix: 'move the file (--settingsFile) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store, the device config or a file it is granted only to read',
    readOnly: (o, cwd, ceiling) => readOnlyConfigs(o, cwd, 'the settings file\'s folder', ceiling === undefined ? {hardened: true} : {hardened: true, ceiling})}),
  keyDatabase: Object.freeze({
    file: (o, cwd) => (o.authProvider === 'sqlite' ? authDefaults().authConfigPathOf(o, cwd) : null),
    folder: 'the key database\'s folder', own: 'the key database\'s own', ownRow: 'the key database\'s folder', viaStore: false,
    fix: 'move the database (--authConfigPath) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store'})
});
// The config files the runtime is granted only to read (permissionFlags),
// which such a folder may not hold, by path, there or not, nor be inside
// (the device config, a folder): [what, path, more of the fix, inside?].
// folder: how the device config's own way out names the folder. Each path
// as the server reads it: the device config's files at path.join(folder,
// name) (lib/device-config.js), which takes a ".." by name; the others as
// given, where the kernel takes a ".." after the link before it (a
// relative one from cwd; --moduleSettings comes resolved, lib/cli-options).
// (the device config where the default puts it, named so)
const DEVICES_BY_DEFAULT = 'the device config folder (config/devices in the working folder; --deviceConfigPath moves it)';
function readOnlyFiles(o, cwd, folder) {
  const asGiven = (p) => (process.platform === 'win32' ? path.resolve(cwd, p) : path.isAbsolute(p) ? p : `${cwd}/${p}`);
  return [
    [o.deviceConfigPath != null ? '--deviceConfigPath' : DEVICES_BY_DEFAULT,
      path.resolve(cwd, o.deviceConfigPath != null ? o.deviceConfigPath : path.join('config', 'devices')),
      `, or move the device config (--deviceConfigPath) out of ${folder}`, true],
    ['--remoteCredentials', o.remoteCredentials],
    ['--moduleSettings', o.moduleSettings],
    ['--modulePolicy', o.modulePolicy],
    // (a folder: ch-local's words for the forms, lib/locale.js)
    ['--localesPath', o.localesPath, '', true]
  ].filter(([, p]) => p != null).map(([what, p, more = '', inside = false]) => [what, inside ? p : asGiven(String(p)), more, inside]);
}
// readOnlyFiles, and the other files the runtime only reads: the auth file
// while the file provider reads it (none under another provider or in the
// single-identity profile; under --debug only the one --authConfigPath
// names), and the operator's
// ceiling; under --hardened also the Redis socket's paths (--redisUrl a
// path), which only --hardened grants. Each
// [what, path, more, inside?, lenient?, fixed?]: lenient, the ceiling's,
// compared by name and by the identities it can read where its real path
// can't be read (readOnlyInWriteFolders); fixed, the ceiling's and the
// socket's, a path the operator doesn't choose here, so the way out moves
// the folder instead. ceiling: the tests' (a path, or null for none)
// The ceiling's path to compare: where lib/settings-ceiling.js knows it
// without asking PowerShell; on Windows before ProgramData was asked, by
// the environment's ProgramData, for this comparison only (an environment
// variable here only adds a refusal), or none when it is unset
function ceilingToCompare(env = process.env, platform = process.platform) {
  const known = require('./settings-ceiling').knownCeilingFile(platform);
  if (known != null || platform !== 'win32') return known;
  const pd = env.ProgramData;
  return typeof(pd) === 'string' && pd !== '' ? path.win32.join(pd, 'countinghouse', 'ceiling.json') : null;
}
function readOnlyConfigs(o, cwd, folder, {hardened = false, ceiling = ceilingToCompare()} = {}) {
  const out = readOnlyFiles(o, cwd, folder);
  // (under --debug the file provider still reads a file --authConfigPath
  // names: lib/device-manager.js)
  const auth = authDefaults().fileAuthPathOf(o.debug === true && o.authConfigPath != null ? Object.assign({}, o, {debug: false}) : o, cwd);
  if (auth != null) out.push([o.authConfigPath != null ? 'the auth file (--authConfigPath)' : 'the auth file (auth.json in the working folder; --authConfigPath moves it)', auth, '', false]);
  if (ceiling != null) out.push([`the operator's ceiling (${ceiling})`, ceiling, '', false, true, true]);
  if (hardened) {
    require('./module-sandbox-config').deniedEndpoints(o.redisUrl, null).socketPaths
      .forEach((p) => out.push(['the Redis socket (--redisUrl)', process.platform === 'win32' ? path.resolve(cwd, p) : path.isAbsolute(p) ? p : `${cwd}/${p}`, '', false, false, true]));
  }
  return out;
}
// The folders modules write in (--modulePath, --moduleDataPath, the local
// store's --storePath, each granted write under --hardened) against the
// files the runtime only reads (readOnlyConfigs): a folder that is, holds or
// is inside one of them refuses the start, by the kernel's real path and by
// identity, there or not. framework.js asks in every mode but off, and in
// every mode under --hardened by hand; permissionFlags under --hardened
// (not in its relaunched server, whose parent asked). A path that can't be
// read refuses (fail closed). The ceiling's is lenient (below): where its
// real path or an identity can't be read, what can be is compared, and a
// walk to it that meets a name it can't examine, too many links or too long
// a name keeps the names found before; any other error on that walk, or an
// end of the walk that can't be read, refuses, as for the other files.
// -> the refusal, one line, or null. deps: {hardened, ceiling, fsOps,
// underModel}
// (a name whose path is printed beside it: the path dropped from the name
// where the two are the same; a name with its path, the path once; a name
// the second time, without its parenthesis)
const namedOnce = (what, given, r) => (r === given && what.endsWith(` (${given})`) ? what.slice(0, -(given.length + 3)) : what);
const withPath = (what, p) => (what.endsWith(` (${p})`) ? what : `${what} (${p})`);
const short = (name) => name.replace(/ \(.*\)$/, '');
function readOnlyInWriteFolders(options, cwd, {hardened = false, ceiling, fsOps = fs, underModel = process.permission != null} = {}) {
  const strict = pathTools(fsOps);
  const soft = pathTools(fsOps, {lenient: true});
  const {idOf, realOrAncestor, fold, withinByName} = strict;
  const say = hardened ? '--hardened: ' : '';
  const codeOf = (e) => (e != null && typeof(e.code) === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : 'an unexpected error');
  const whyOf = (e) => (e != null && typeof(e.why) === 'string' ? e.why : codeOf(e));
  // (a path Node's permission model won't let a start by hand examine
  // refuses it, as any path that can't be read does)
  const unreadable = (what, p, e) => {
    const examined = (e != null && typeof(e.examined) === 'string') ? e.examined : p;
    if (!(hardened && underModel && e != null && e.code === 'ERR_ACCESS_DENIED')) {
      // (a name that carries its own path names the one examined instead)
      const named = examined !== p && what.endsWith(` (${p})`) ? what.slice(0, -(p.length + 3)) : what;
      return `${say}the real path of ${withPath(named, examined)} cannot be read (${whyOf(e)}), so it can't be checked against the folders modules write in: the start is refused`;
    }
    const on = examined === p ? '' : ` on ${examined}`;
    return `${say}the real path of ${withPath(what, p)} cannot be read (ERR_ACCESS_DENIED${on}), so it can't be checked against the folders modules write in: the start is refused; start without Node's permission flags (--hardened sets them), or grant read on ${examined}`;
  };
  // (each by both spellings: the one it is made and granted by, by name, and
  // the kernel's, a ".." after a link the link's target's parent)
  const asGiven = (p) => (process.platform === 'win32' ? path.resolve(cwd, p) : path.isAbsolute(p) ? p : `${cwd}/${p}`);
  const writes = [['the module folder (--modulePath)', options.modulePath], ['the module data folder (--moduleDataPath)', options.moduleDataPath]];
  if (options.store === 'local' && options.storePath != null) writes.push(['the store (--storePath)', options.storePath]);
  const reads = readOnlyConfigs(options, cwd, 'it', ceiling === undefined ? {hardened} : {hardened, ceiling});
  const real = [];
  for (const [what, given] of writes) {
    for (const p of new Set([path.resolve(cwd, String(given)), asGiven(String(given))])) {
      // (its identity read here, so a stat that fails names it)
      try { const w = realOrAncestor(p); idOf(w); if (!real.some(([x, y]) => x === what && y === w)) real.push([what, w]); } catch (e) { return unreadable(what, p, e); }
    }
  }
  // each one's real path; then each compared with each folder, by name
  // first, then by identity; then each name on the way to it, link or
  // folder, where it sits
  const found = [];
  for (const [spelled, p, , inside, lenient, fixed] of reads) {
    const tools = lenient ? soft : strict;
    let r;
    try { r = tools.realOrAncestor(p); } catch (e) { return unreadable(spelled, p, e); }
    found.push({spelled, p, inside, fixed, tools, r, what: namedOnce(spelled, p, r)});
  }
  const byName = {same: (a, b) => fold(a) === fold(b), within: withinByName};
  const out = (f, where) => (f.fixed ? `move ${short(where)} elsewhere` : `move ${short(f.what)} out of ${short(where)}`);
  for (const by of [byName, null]) {
    for (const f of found) {
      const {same, within} = by != null ? by : f.tools;
      for (const [where, w] of real) {
        try {
          if (same(f.r, w)) return `${say}${f.spelled} is ${where}, ${w}; use another folder for one of them`;
          if (within(f.r, w)) return `${say}${where}, ${w}, holds ${f.what}, ${f.r}; ${out(f, where)}`;
          if (f.inside && within(w, f.r)) return `${say}${where}, ${w}, is inside ${f.what}, ${f.r}; move ${short(where)} out of it`;
        } catch (e) { return unreadable(f.spelled, f.p, e); }
      }
    }
  }
  for (const f of found) {
    // (a file the kernel reads in full whose walk, taken to its end, doesn't
    // end at it: the walk and the kernel disagree, so it can't be read; read
    // before the walk, so a file made meanwhile isn't taken for one)
    let whole = false;
    try { f.tools.real(f.p); whole = true; } catch (e) {
      // (not there in full: its way ends by name; any other error a check
      // that can't be made, so it refuses, the ceiling's aside, lenient as
      // its real path is)
      if (f.tools !== soft && (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR'))) return unreadable(f.spelled, f.p, e);
    }
    let way;
    try { way = f.tools.namesOnTheWay(f.p); } catch (e) { return unreadable(f.spelled, f.p, e); }
    const {names} = way;
    if (whole && !way.cut) {
      const last = names[names.length - 1];
      if (last != null && last.kind === 'missing') return unreadable(f.spelled, f.p, {code: last.code, examined: last.name});
      let ends;
      try { ends = f.tools.same(f.tools.real(way.end), f.r); } catch (e) {
        if (e != null && typeof(e) === 'object' && typeof(e.examined) !== 'string') e.examined = way.end;
        return unreadable(f.spelled, f.p, e);
      }
      if (!ends) return unreadable(f.spelled, f.p, {examined: way.end, why: 'the way to it, walked name by name, doesn\'t end at it'});
    }
    for (const [where, w] of real) {
      for (const {name, kind} of names) {
        try {
          if (f.tools.within(path.dirname(name), w)) return `${say}${where}, ${w}, holds ${name}, ${kind === 'missing' ? 'a name not there yet' : `a ${kind}`} on the way to ${withPath(f.spelled, f.p)}; ${f.fixed ? out(f, where) : `give ${short(f.what)} by a path that doesn't pass through ${short(where)}`}`;
        } catch (e) { return unreadable(f.spelled, f.p, e); }
      }
    }
  }
  return null;
}
function settingsFolder(options, installDir, cwd, realpath = fs.realpathSync.native, deps = {}) {
  return ownFolder(OWN_FOLDERS.settings, options, installDir, cwd, realpath, deps);
}
// The sqlite key database's folder (OWN_FOLDERS.keyDatabase): -> {dir: the
// folder to grant (null: none, no database), refusal: one line or null}
function keyDatabaseFolder(options, installDir, cwd, realpath = fs.realpathSync.native, deps = {}) {
  const r = ownFolder(OWN_FOLDERS.keyDatabase, options, installDir, cwd, realpath, deps);
  return {dir: r.dir, refusal: r.refusal};
}
// (the links a walk to a read-only config takes before it can't be read: as
// many as Linux's own walk takes)
const MAX_WALKED_LINKS = 40;
// How ownFolder and readOnlyInWriteFolders compare paths: by name (on
// Windows without case), and by identity ("dev:ino", followed through
// links), each by the kernel's real path. fsOps: the tests' (the stat calls,
// to stand in for a bind mount). lenient: for the ceiling alone, a path
// that can't be read is taken by the real path of the nearest folder above
// it that can be, the rest by name (none: as given), an identity that can't
// be read is left out, and a walk that meets a name it can't examine, too
// many links or too long a name keeps the names found before, never refused
// for those (an unreadable /etc/countinghouse would refuse every start); any
// other error on the walk refuses, as it does strictly
function pathTools(fsOps = fs, {lenient = false} = {}) {
  const {BIG, fileKey} = require('./file-identity');
  const win = process.platform === 'win32';
  const sep = path.sep;
  // (Windows compares without case, as its file system does; ASCII letters
  // only, a fold that keeps every string's length)
  const fold = (p) => (win ? p.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : p);
  const withinByName = (inner, outer) => fold(inner) === fold(outer) || fold(inner).startsWith(fold(outer).endsWith(sep) ? fold(outer) : fold(outer) + sep);
  // A folder's identity, "dev:ino", followed through links: none when it
  // isn't there, or its file system gives no inode (0: FAT, some network
  // and FUSE mounts), so two folders never compare alike by a missing one.
  // Any other error is thrown, naming the path it was met on.
  const keyOf = (st) => (st != null && st.ino !== 0n ? fileKey(st) : null);
  const idOf = (p) => {
    try { return keyOf(fsOps.statSync(p, BIG)); } catch (e) {
      if (lenient || (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) return null;
      if (e != null && typeof(e) === 'object') e.examined = path.resolve(p);
      throw e;
    }
  };
  // the identities of p and of each folder above it
  const chainOf = (p) => {
    const out = [];
    let cur = path.resolve(p);
    for (;;) {
      const k = idOf(cur);
      if (k != null) out.push(k);
      const up = path.dirname(cur);
      if (up === cur) return out;
      cur = up;
    }
  };
  const same = (a, b) => { if (fold(a) === fold(b)) return true; const k = idOf(a); return k != null && k === idOf(b); };
  // whether `inner` is `outer` or inside it: by name, or by identity (outer,
  // or a folder above inner, is the same folder)
  const within = (inner, outer) => { if (withinByName(inner, outer)) return true; const k = idOf(outer); return k != null && chainOf(inner).includes(k); };
  const real = (p) => fs.realpathSync.native(p);
  const lstat = (p) => (typeof(fsOps.lstatSync) === 'function' ? fsOps.lstatSync : fs.lstatSync)(p);
  // A path that may not be made yet (the key file, made after the probe): its
  // nearest folder that is there by its real path, the rest as given;
  // anything but "not there" is a real path that can't be read. Taken off
  // name by name as spelled, never resolved by name first, so a ".." after a
  // link is the kernel's. A link to nothing on the way, or a ".." past a name
  // that isn't there, can't be told where it will lead: it can't be read
  // either (fail closed).
  const strictRealOrAncestor = (p) => {
    // (POSIX: p absolute; Windows takes a ".." by name itself)
    const names = win ? null : p.split('/');
    let cur = win ? path.resolve(p) : p;
    const rest = [];
    for (;;) {
      try { return path.join(real(cur), ...rest.slice().reverse()); } catch (e) {
        if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
        // (a name that can't be examined can't be told a link or not: it
        // can't be read either)
        let link = false;
        try { link = lstat(cur).isSymbolicLink(); } catch (x) {
          if (x == null || (x.code !== 'ENOENT' && x.code !== 'ENOTDIR')) { if (x != null && typeof(x) === 'object') x.examined = path.resolve(cur); throw x; }
        }
        if (link) throw e;
        let last;
        if (win) {
          const up = path.dirname(cur);
          if (up === cur) throw e;
          last = path.basename(cur);
          cur = up;
        } else {
          if (names.length <= 1) throw e;
          last = names.pop();
          cur = names.join('/') || '/';
        }
        if (last === '..') throw e;
        if (last !== '' && last !== '.') rest.push(last);
      }
    }
  };
  // (lenient: the nearest folder above it whose real path can be read, the
  // rest as given; none, the path as given)
  const realOrAncestor = !lenient ? strictRealOrAncestor : (p) => {
    try { return strictRealOrAncestor(p); } catch (e) {
      const rest = [];
      let cur = path.resolve(p);
      for (;;) {
        const up = path.dirname(cur);
        if (up === cur) return path.resolve(p);
        rest.push(path.basename(cur));
        cur = up;
        try { return path.join(real(cur), ...rest.slice().reverse()); } catch (x) { /* (further up) */ }
      }
    }
  };
  // Each name on the way to p, the last included, where it sits, as the
  // kernel walks it: from the root by its real path, a link's target's names
  // walked in its place (an absolute one from its root, a relative one from
  // the link's folder), a ".." the parent of the folder reached (POSIX's
  // reading; Windows takes a ".." by name first). -> {names: [{name, kind:
  // link, folder (any name not a link) or missing}], end, cut}, end the
  // folder or file the walk reached. It stops after a
  // name that isn't there (what follows is by name, which realOrAncestor
  // gives). A name that can't be examined, or more links than
  // MAX_WALKED_LINKS, can't be read (lenient, for a name that can't be
  // examined, too many links or too long a name: the names found before,
  // cut; anything else can't be read there either).
  const readlink = (p, o) => (typeof(fsOps.readlinkSync) === 'function' ? fsOps.readlinkSync : fs.readlinkSync)(p, o);
  // (a link's target as the kernel follows it: its bytes; one that isn't
  // UTF-8 can't be named here, so it can't be read)
  const targetOf = (p) => {
    if (win) return readlink(p);
    const raw = readlink(p, {encoding: 'buffer'});
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) throw Object.assign(new Error('a link target that is not UTF-8'), {code: 'EILSEQ', why: 'EILSEQ: a link\'s target on the way isn\'t UTF-8'});
    return text;
  };
  const namesOf = (rest) => rest.split(win ? /[\\/]/ : '/');
  // (lenient: where the ceiling's own read is untrusted too)
  const UNEXAMINED = new Set(['EACCES', 'EPERM', 'ERR_ACCESS_DENIED', 'ELOOP', 'ENAMETOOLONG']);
  const namesOnTheWay = (p) => {
    const out = [];
    const full = win ? path.resolve(p) : p;
    const root = path.parse(full).root;
    let cur = root;
    let links = 0;
    let at = null;
    try {
      at = real(root);
      const names = namesOf(full.slice(root.length));
      while (names.length > 0) {
        const name = names.shift();
        if (name === '' || name === '.') continue;
        if (name === '..') { at = path.dirname(at); continue; }
        const entry = path.join(at, name);
        cur = entry;
        let st;
        try { st = lstat(entry); } catch (e) {
          if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) { out.push({name: entry, kind: 'missing', code: e.code}); return {names: out, end: null, cut: false}; }
          throw e;
        }
        const link = st.isSymbolicLink();
        out.push({name: entry, kind: link ? 'link' : 'folder'});
        if (!link) { at = entry; continue; }
        if (++links > MAX_WALKED_LINKS) throw Object.assign(new Error('too many links'), {code: 'ELOOP'});
        let target = targetOf(entry);
        if (win) target = path.resolve(at, target);
        if (path.isAbsolute(target)) {
          const top = path.parse(target).root;
          at = real(top);
          names.unshift(...namesOf(target.slice(top.length)));
        } else {
          names.unshift(...namesOf(target));
        }
      }
    } catch (e) {
      if (lenient && e != null && UNEXAMINED.has(e.code)) return {names: out, end: null, cut: true};
      if (e != null && typeof(e) === 'object' && typeof(e.examined) !== 'string') e.examined = cur;
      throw e;
    }
    return {names: out, end: at, cut: false};
  };
  return {BIG, keyOf, fold, withinByName, idOf, chainOf, same, within, real, realOrAncestor, namesOnTheWay};
}

function ownFolder(kind, options, installDir, cwd, realpath = fs.realpathSync.native,
  {homedirs = homeFolders, codeRoots = [], fsOps = fs, maxEntries = SETTINGS_FOLDER_ENTRIES, ceiling} = {}) {
  const file = kind.file(options, cwd);
  if (file == null) return {dir: null, refusal: null, file: null};
  const {BIG, keyOf, fold, withinByName, idOf, chainOf, same, within, real, realOrAncestor} = pathTools(fsOps);
  const name = path.basename(file);
  const codeOf = (e) => (e != null && typeof(e.code) === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : 'an unexpected error');
  const checkedBefore = `so ${kind.folder} can't be checked before it is granted write: the start is refused`;
  const unreadable = (what, e) => ({dir: null, file: null, refusal: (e != null && typeof(e.examined) === 'string')
    ? `--hardened: ${e.examined} cannot be examined (${codeOf(e)}), ${checkedBefore}`
    : `--hardened: the real path of ${what} cannot be read (${codeOf(e)}), ${checkedBefore}`});
  let dir;
  try { dir = realpath(path.dirname(file)); } catch (e) { return unreadable(`${kind.folder} (${path.dirname(file)})`, e); }
  // the store: granted already, by the spelling it is granted by
  // (permissionFlags), which the server then reaches the file through
  if (kind.viaStore && options.store === 'local' && options.storePath != null) {
    const spelled = path.resolve(cwd, options.storePath);
    let store;
    try { store = real(spelled); } catch (e) { return unreadable(`--storePath (${options.storePath})`, e); }
    // (by real path alone: an identity match only ever adds refusals, below)
    if (withinByName(dir, store)) {
      // The store is granted write as it is: it may not hold a config file
      // the runtime is granted only to read, nor be inside the device
      // config, as a folder of the file's own may not; by real path, and by
      // identity on the way to each.
      const inStore = (what, fix) => ({dir: null, file: null,
        refusal: `--hardened: the settings file (--settingsFile) is in the store (--storePath), ${store}, which --hardened grants write on, and the store ${what}; ${fix}`});
      const soft = pathTools(fsOps, {lenient: true});
      for (const [spelled, p, , inside, lenient, fixed] of (kind.readOnly != null ? kind.readOnly(options, cwd, ceiling) : [])) {
        const tools = lenient ? soft : {realOrAncestor, same, within};
        try {
          const r = tools.realOrAncestor(p);
          const what = namedOnce(spelled, p, r);
          if (tools.same(r, store)) return inStore(`is ${spelled}`, 'use another folder for one of them');
          if (tools.within(r, store)) return inStore(`holds ${what}, ${r}`, fixed ? 'move the store elsewhere' : `move ${short(what)} out of the store`);
          if (inside && tools.within(store, r)) return inStore(`is inside ${what}, ${r}`, 'move the store out of it');
        } catch (e) { return unreadable(withPath(spelled, p), e); }
      }
      return {dir: null, refusal: null, file: path.join(spelled, path.relative(store, dir), name)};
    }
  }
  const refused = (what, more = '') => ({dir: null, refusal: `--hardened: ${kind.folder}, ${dir}, ${what}; --hardened grants write only on a folder of ${kind.own}: ${kind.fix}${more}`, file: null});
  if (fold(path.parse(dir).root) === fold(dir)) return refused('is the root of a file system');
  // (Node reads everything after a * in a grant as a wildcard)
  if (dir.includes('*')) return refused('holds a * in its path, which Node\'s --allow-fs-write reads as a wildcard');
  // every home folder found, the environment's and the account's (a home
  // folder that isn't there can't be the folder, which is)
  const homes = homedirs();
  if (homes.length === 0) return {dir: null, refusal: `--hardened: no home folder could be found (the account names none, and the environment names none that is there), ${checkedBefore}`, file: null};
  // what this folder may not be, hold or be inside: [what, real path, inside?]
  // (the cheap checks first, by name and by identity, so the refusal that
  // says most comes before the walk for links below)
  const checked = [];
  for (const h of homes) {
    let home;
    try { home = real(h); } catch (e) {
      if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return unreadable(`your home folder (${h})`, e);
      continue;
    }
    checked.push(['your home folder', home, false, `your home folder (${h})`]);
  }
  // the installation's code: its shipped folders, and its node_modules (a
  // package.json that can't be read refuses: fail closed)
  let shipped;
  try {
    const isFolder = (f) => {
      try { return fs.statSync(path.join(installDir, f)).isDirectory(); } catch (e) {
        if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return false;
        throw e;
      }
    };
    shipped = shippedFolders(JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).files, isFolder).map((f) => path.join(installDir, f));
  } catch (e) {
    return {dir: null, refusal: `--hardened: the countinghouse installation's package.json (${path.join(installDir, 'package.json')}) cannot be read (${codeOf(e)}), ${checkedBefore}`, file: null};
  }
  const inInstall = (p) => withinByName(path.resolve(p), path.resolve(installDir));
  const code = shipped.concat([path.join(installDir, 'node_modules')]).filter((p) => fs.existsSync(p))
    .map((p) => ['the countinghouse installation\'s code', p, false, true])
    .concat(codeRoots.filter((r) => !inInstall(r)).map((r) => ['a dependency of the countinghouse installation', r, false, true]));
  const held = HELD_BY_NO_SETTINGS_FOLDER.filter((row) => row.what !== kind.ownRow).map((row) => [row.what, row.path(options, installDir, cwd), row.mayBeMissing === true, false])
    .filter(([, p]) => p != null).concat(code);
  for (const [what, p, mayBeMissing, inside] of held) {
    let r;
    try { r = mayBeMissing ? realOrAncestor(p) : real(p); } catch (e) { return unreadable(`${what} (${p})`, e); }
    checked.push([what, r, inside, `${what} (${p})`]);
  }
  const soft = pathTools(fsOps, {lenient: true});
  for (const [what, p, more, inside, lenient] of (kind.readOnly != null ? kind.readOnly(options, cwd, ceiling) : [])) {
    let r;
    try { r = (lenient ? soft : {realOrAncestor}).realOrAncestor(p); } catch (e) { return unreadable(withPath(what, p), e); }
    checked.push([namedOnce(what, p, r), r, inside, withPath(what, p), more, lenient, what]);
  }
  for (const [what, r, inside, named, more, lenient, full = what] of checked) {
    const tools = lenient ? soft : {same, within};
    try {
      if (tools.same(r, dir)) return refused(`is ${full}`, more);
      if (withinByName(r, dir)) return refused(`holds ${what}, ${r}`, more);
      if (inside && tools.within(dir, r)) return refused(`is inside ${what}, ${r}`);
    } catch (e) { return unreadable(named, e); }
  }
  // No link anywhere inside it (the owner's ruling, 12-04): the grant is the
  // folder, and the kernel follows a link in it wherever it leads (conf/rt ->
  // the installation, then conf/rt/lib/x.js), and the server could replace
  // the link itself (a "current" link the server was started through). A
  // Windows junction is a link here too (lstat says so), and so is a hard
  // link to a file outside the folder: one whose names aren't all inside
  // it (the settings tool's own lock links two names inside it). Checked
  // at the start only. Afterwards, under the relaunch's flags, Node's
  // permission model refuses the server a symbolic link to a target outside
  // the grant it is made in, by any spelling, and a hard link to a file it
  // may only read (probed on Node 22.16, 22.23, 24.0, 24.14, 24.15 and
  // 24.22; test/sandbox/18 pins both). It does not refuse a symbolic link
  // whose absolute target is inside that grant (22.16 and 24.0), a hard link
  // to a file in another write grant, a link renamed in from another write
  // grant, or fs.cpSync of a tree that holds links, which makes them anew
  // (22.23, 24.14 and later): such a link is one this check never saw (the
  // follow-ups in the PR that added it). The walk also notes every
  // folder and file inside, by identity: a protected folder or file that is
  // one of them (a bind mount, a volume mounted on a folder) is held by this
  // folder, below.
  const inside = new Set();
  const multiplyNamed = new Map();
  let entries = 0;
  let at = dir;
  try {
    const top = idOf(dir);
    if (top != null) inside.add(top);
    const pending = [dir];
    while (pending.length > 0) {
      const d = pending.pop();
      at = d;
      for (const entry of fsOps.readdirSync(d)) {
        entries += 1;
        if (entries > maxEntries) return refused(`holds more than ${maxEntries} entries, too many to search for links`);
        const p = path.join(d, entry);
        at = p;
        const st = fsOps.lstatSync(p, BIG);
        if (st.isSymbolicLink()) return refused(`holds a link, ${p}`);
        const k = keyOf(st);
        if (k != null) inside.add(k);
        if (st.isDirectory()) {
          pending.push(p);
        } else if (k == null && st.nlink > 1n) {
          // (a file with another name, on a file system that gives no
          // identity: where its other names are can't be told, so it is
          // taken for a link to a file outside)
          return refused(`holds a file with more than one name whose identity can't be read, ${p}`);
        } else if (k != null && st.nlink > 1n) {
          const seen = multiplyNamed.get(k) || {names: 0, nlink: st.nlink, first: p};
          seen.names += 1;
          multiplyNamed.set(k, seen);
        }
      }
    }
  } catch (e) {
    return {dir: null, file: null, refusal: `--hardened: ${kind.folder}, ${dir}, can't be searched for links (${codeOf(e)} at ${at}), ${checkedBefore}`};
  }
  for (const seen of multiplyNamed.values()) {
    if (BigInt(seen.names) < seen.nlink) return refused(`holds a hard link to a file outside it, ${seen.first}`);
  }
  // what the walk found: a protected folder or file this folder holds by
  // identity alone (it, or a folder above it, is one inside this one)
  for (const [what, r, , named, more, lenient] of checked) {
    try {
      if ((lenient ? soft.chainOf : chainOf)(r).some((k) => inside.has(k))) return refused(`holds ${what}, ${r}`, more);
    } catch (e) { return unreadable(named, e); }
  }
  return {dir, refusal: null, file: path.join(dir, name)};
}

// The grants a process under --permission needs to read its hand-over
// (lib/hardened-realpaths.js receive), which the relaunch gives first; the
// tests' own children that receive one take them from here.
// --allow-worker: the reader is a worker thread. --allow-net, where Node
// has the flag: Node 26 adds a network permission, under which the reader's
// net.Socket on fd 3 is refused, and without which the server can neither
// listen nor reach Redis. --hardened has never restricted the network (Node
// 24 has no such permission), so it grants it until the network broker
// (sandbox parts 3 and 4); the reader then needs another way to its
// hand-over (without the grant its net.Socket on fd 3 is refused,
// ERR_ACCESS_DENIED, and every receiving test on Node 26 fails: fs-broker 10
// and 27, sandbox 09 and 19, stdio 14). Node's ExperimentalWarning for the
// flag is left visible.
function readerFlags() {
  return ['--allow-worker'].concat(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []);
}

// (whether a path is a folder that is there, through links)
function folderThere(p) {
  try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

// The grants with every one inside another of the same list dropped: the
// outer grant covers it, when it is a folder that is there (Node grants a
// path that isn't there alone). Node's permission model refuses a stat, a
// readdir and a native realpath of a granted folder when a grant inside it
// was given before it. Inside is decided twice, and both must hold: by name as it is
// spelled (on Windows too: whether the permission model folds case there is
// not pinned, and a grant kept is never a wider one), and by real path
// (realpath, the kernel's, on the nearest folder that is there), so a grant
// whose name is inside another's but that is a link leading out stays. A
// path whose real path can't be read stays too. Dropping a grant another
// one covers never widens what is granted. The grants kept are given
// outermost first: one whose name is inside another kept one's (on Windows
// without case) after it, the deepest last, the rest in their order.
// platform, isFolder: tests'.
function outermostGrants(paths, realpath = fs.realpathSync.native, platform = process.platform, isFolder = folderThere) {
  const win = platform === 'win32';
  const sep = win ? '\\' : '/';
  const pathOf = win ? path.win32 : path.posix;
  const fold = (p) => (win ? p.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : p);
  const under = (inner, outer) => inner !== outer && inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  const insideFolded = (inner, outer) => under(fold(inner), fold(outer));
  const realOf = (p) => {
    let cur = pathOf.resolve(p);
    const rest = [];
    for (;;) {
      try { return pathOf.join(realpath(cur), ...rest.slice().reverse()); } catch (e) {
        if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return null;
        const up = pathOf.dirname(cur);
        if (up === cur) return null;
        rest.push(pathOf.basename(cur));
        cur = up;
      }
    }
  };
  const named = paths.map((p) => pathOf.resolve(p));
  const reals = paths.map(realOf);
  const covers = paths.map((p, j) => reals[j] != null && isFolder(reals[j]));
  const kept = paths.map((p, i) => i).filter((i) => reals[i] == null || !paths.some((q, j) => j !== i && covers[j] &&
    under(named[i], named[j]) && under(reals[i], reals[j])));
  // (how many kept grants hold each one's name: a stable sort on it puts
  // every folder before what its name holds)
  const depth = (i) => kept.filter((j) => j !== i && insideFolded(named[i], named[j])).length;
  return kept.map((i) => ({i, d: depth(i)})).sort((a, b) => a.d - b.d || a.i - b.i).map((k) => paths[k.i]);
}

// realpath: how directories are resolved (default fs.realpathSync.native); the
// relaunch passes a recorder so the child gets these results (see below).
// A settings file's folder or a key database's folder that may not be
// granted throws, its .refusal the line to say (exit 2: framework.js).
// out (optional): out.settingsFile, the settings file as the server reaches
// it: through the folder granted, by its real path, or through the store's
// own spelling (Node's permission model checks a path as it is spelled: the
// server reaches the file by this spelling, handed over, framework.js);
// out.keyDatabase, the sqlite key database by the real path of the folder
// granted, as the server opens it (handed over likewise)
function permissionFlags(options, installDir, cwd, realpath, out) {
  // what gave each granted path, as the * check below names it: an option
  // and the path it resolves to (the first to give a path names it); a code
  // root found by its real path by its kind -- {dependency: its package name,
  // or null when npm would not allow it} or {own: true}, a file of
  // countinghouse itself -- never a path under it
  const gave = new Map();
  const by = (what, p) => { if (!gave.has(p)) gave.set(p, what); return p; };
  const read  = [by('the countinghouse installation', installDir), by('--modulePath', path.resolve(cwd, options.modulePath)), by('--moduleDataPath', path.resolve(cwd, options.moduleDataPath))];
  // Dependencies npm hoisted beside an installed countinghouse (identity.codeRootsFor);
  // those inside the install directory are covered by its grant already.
  const identity = require('./fs-broker/identity');
  const codeRoots = identity.codeRootsFor(installDir, realpath || fs.realpathSync.native, require('./fs-broker').moduleRootsOf(options));
  const names = identity.codeRootNamesFor(installDir, realpath || fs.realpathSync.native);
  const kindOf = (r) => (names.has(r) ? {dependency: NPM_NAME.test(names.get(r)) ? names.get(r) : null} : {own: true});
  codeRoots.forEach((r) => {
    // (inside by the host's separator: on Windows "/" alone granted every
    // dependency of the install directory again, and their names extend
    // each other's, nodejs/node#66812)
    if (r !== installDir && !r.startsWith(installDir + path.sep) && !r.startsWith(`${installDir}/`) && !read.includes(r)) read.push(by(kindOf(r), r));
  });
  const write = [path.resolve(cwd, options.modulePath), path.resolve(cwd, options.moduleDataPath)];
  // the local store's files (LM1): read and written by the main thread
  if (options.store === 'local' && options.storePath != null) {
    read.push(by('--storePath', path.resolve(cwd, options.storePath)));
    write.push(path.resolve(cwd, options.storePath));
  }
  // A Redis on a Unix socket (--redisUrl a path): the main thread compares
  // each module's connect to a Unix socket with that socket's file
  // (lib/fs-broker/broker.js connectTarget), so it reads the socket's
  // attributes, by the path given and the path it resolves to. Read only,
  // those two paths only; with none (Redis over TCP) nothing is granted.
  // A module's connect to a socket outside the grants can't be checked, and
  // is refused.
  require('./module-sandbox-config').deniedEndpoints(options.redisUrl, null).socketPaths
    .forEach((p) => read.push(by('the Redis socket (--redisUrl)', p)));
  // The file auth provider (the default; unused under --debug, and in the
  // single-identity profile, whose provider is in memory: lib/auth) reads
  // auth.json. Read only: on a first run the parent writes the demo one
  // before the relaunch (framework.js; lib/auth/file-provider.js
  // makeForHardened, prepareForHardened on Windows), so the child holds no
  // write on the file that holds every key.
  const authFile = require('./auth/auth-file-defaults').fileAuthPathOf(options, cwd);
  if (authFile != null) read.push(by('the auth file (--authConfigPath)', authFile));
  if (options.deviceConfigPath != null) read.push(by('--deviceConfigPath', path.resolve(cwd, options.deviceConfigPath)));
  else read.push(by(DEVICES_BY_DEFAULT, path.resolve(cwd, 'config', 'devices')));
  if (options.modulePolicy != null) read.push(by('--modulePolicy', path.resolve(cwd, options.modulePolicy)));
  // an operator's modules' settings, read at each load (lib/module-settings.js)
  if (options.moduleSettings != null) read.push(by('--moduleSettings', path.resolve(cwd, options.moduleSettings)));
  // the operator's remote credential allowance (RC1-min), the file alone
  if (options.remoteCredentials != null) read.push(by('--remoteCredentials', path.resolve(cwd, options.remoteCredentials)));
  // ch-local's words for the forms (lib/locale.js), read by the server alone
  // (a protected path under audit and enforce: lib/fs-broker protectedPaths):
  // each language's file there at the start, by the path given and its real
  // path, never the folder; a file not there is left out, and that language
  // is English
  if (options.localesPath != null) {
    const folder = path.resolve(cwd, options.localesPath);
    let realFolder = null;
    try { realFolder = (realpath || fs.realpathSync.native)(folder); } catch (e) { realFolder = null; }
    for (const language of require('./locale').LANGUAGES.filter((l) => l !== 'en')) {
      if (realFolder == null) break;
      const inFolder = path.join(realFolder, `${language}.json`);
      let real = null;
      try { real = fs.realpathSync.native(inFolder); } catch (e) { real = null; }
      // (only a file whose real path is in the folder, as lib/locale.js reads it)
      if (real == null || path.dirname(real) !== realFolder) continue;
      for (const p of new Set([path.join(folder, `${language}.json`), inFolder, real])) read.push(by('--localesPath', p));
    }
  }
  // a file it only reads in a folder it grants write on (above)
  const placed = readOnlyInWriteFolders(options, cwd, {hardened: true});
  if (placed != null) throw Object.assign(new Error(placed), {refusal: placed});
  // the settings file's own folder, where the settings tool writes (above)
  const settings = settingsFolder(options, installDir, cwd, realpath || fs.realpathSync.native, {codeRoots});
  if (settings.refusal != null) throw Object.assign(new Error(settings.refusal), {refusal: settings.refusal});
  if (settings.dir != null) {
    read.push(by('the settings file\'s folder (--settingsFile)', settings.dir));
    write.push(settings.dir);
  }
  if (out != null && settings.file != null) out.settingsFile = settings.file;

  const flags = ['--permission'].concat(readerFlags());
  // sqlite3 is a native addon. framework.js loads it for the module registry
  // (lib/device-db) only under --moduleRegistry with no --loadModule, and the
  // sqlite auth provider loads it too. One flag covers both, and nothing
  // else is granted it.
  let addons = require('./cli-options').usesModuleRegistry(options);
  // (as given here, for the * check to name; then by its real path, below)
  const keyDatabase = options.authProvider === 'sqlite';
  const db = keyDatabase ? require('./auth/auth-file-defaults').authConfigPathOf(options, cwd) : null;
  if (keyDatabase) {
    read.push(by('the sqlite auth database\'s folder (--authConfigPath)', path.dirname(db)));
    write.push(path.dirname(db));
  }
  if (keyDatabase) addons = true;
  if (addons) flags.push('--allow-addons');
  if (options.authoringTools === true) flags.push('--allow-child-process');
  // Node reads everything from a * on in a grant as a wildcard (the
  // settings file's folder refuses one itself, settingsFolder): no grant
  // holds one
  const star = starRefusal(read.concat(write).map((p) => [gave.has(p) ? gave.get(p) : null, p]));
  if (star != null) throw Object.assign(new Error(star), {refusal: star});
  // the key database's folder, held to the settings folder's refusals
  // (keyDatabaseFolder), and granted by the real path it checked, never
  // through a link a later start could find pointing elsewhere: the server
  // opens the database by that path, handed over (out.keyDatabase,
  // framework.js). Not on Windows, where nothing is handed over: there the
  // server refuses the store under --hardened (its access list can't be
  // read: lib/auth/private-store.js), and the grant stays as given.
  if (keyDatabase) {
    const keys = keyDatabaseFolder(options, installDir, cwd, realpath || fs.realpathSync.native, {codeRoots});
    if (keys.refusal != null) throw Object.assign(new Error(keys.refusal), {refusal: keys.refusal});
    if (process.platform !== 'win32') {
      read[read.lastIndexOf(path.dirname(db))] = by('the sqlite auth database\'s folder (--authConfigPath)', keys.dir);
      write[write.lastIndexOf(path.dirname(db))] = keys.dir;
      if (out != null) out.keyDatabase = path.join(keys.dir, path.basename(db));
    }
  }
  // (a grant inside another of its kind dropped: given before the folder
  // holding it, it would cost that folder its stat, readdir and realpath;
  // decided on the kernel's real paths, never the recorder's, which would
  // hand the child the folders above its grants)
  outermostGrants(read).forEach((p) => flags.push(`--allow-fs-read=${p}`));
  outermostGrants(write).forEach((p) => flags.push(`--allow-fs-write=${p}`));
  return flags;
}

// A package name npm installs (validate-npm-package-name's pattern, 214 characters at most, with the capitals an
// older package may still have): only such a name is shown
const NPM_NAME = /^(?=.{1,214}$)(?:@[A-Za-z0-9-*~][A-Za-z0-9-*._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;
const WILDCARD_REACH = 'Node\'s permission model reads a * as a wildcard, so the grant would reach more than that folder.';

// The first granted path holding a *, as a refusal -- [what, path]: what
// gave it, an option or a folder named with its path; a code root found by
// its real path, {dependency: name or null} or {own: true}, named by its
// kind, never by a path under it -- or null when none does.
// (an option by its name, the path after it in brackets; any other
// subject, the path after it between commas)
function starRefusal(grants) {
  for (const [what, p] of grants) {
    if (typeof(p) !== 'string' || !p.includes('*')) continue;
    if (what != null && typeof(what) === 'object') {
      if (what.own === true) return `--hardened: a file of countinghouse itself is installed, by its real path, under a folder whose name holds a *. ${WILDCARD_REACH} Move or relink countinghouse so that no folder in its real path holds a *, or run without --hardened.`;
      if (typeof(what.dependency) === 'string') return `--hardened: a dependency of countinghouse (${what.dependency}) is installed, by its real path, under a folder whose name holds a *. ${WILDCARD_REACH} Move or relink that dependency, or countinghouse, so that no folder in its real path holds a *, or run without --hardened.`;
      return `--hardened: a dependency of countinghouse, whose name can't be shown, is installed, by its real path, under a folder whose name holds a *. ${WILDCARD_REACH} Look for a * in the real paths of the folders in countinghouse's node_modules. Move or relink that dependency, or countinghouse, so that no folder in its real path holds a *, or run without --hardened.`;
    }
    const reach = `Node's permission model reads a * as a wildcard, so the grant would reach every path that starts with ${p.slice(0, p.indexOf('*'))}. Use a path without a *, or run without --hardened.`;
    // (a path with no recorded source: named as a granted path)
    if (typeof(what) !== 'string') return `--hardened: a granted path, ${p}, holds a *. ${reach}`;
    const subject = what.startsWith('--') ? `${what} (${p})` : `${what}, ${p},`;
    return `--hardened: ${subject} has a * in its path. ${reach}`;
  }
  return null;
}

// Node grants a subtree only for a directory that exists when it starts; a
// grant for a missing path covers that path alone. So --moduleDataPath is
// created here, before the relaunch, or no module could create its data
// directory under --permission.
function prepareGrants(options, cwd) {
  // (a folder this makes -- --modulePath, --moduleDataPath, --storePath --
  // is refused before it is made when its own path holds a *. A * in another
  // granted path is refused later, by permissionFlags, after these folders
  // are made)
  const made = [['--modulePath', path.resolve(cwd, options.modulePath)], ['--moduleDataPath', path.resolve(cwd, options.moduleDataPath)]];
  if (options.store === 'local' && options.storePath != null) made.push(['--storePath', path.resolve(cwd, options.storePath)]);
  const star = starRefusal(made);
  if (star != null) throw Object.assign(new Error(star), {refusal: star});
  // The module folder, which the child would create first thing anyway: the
  // probe must see it as the child will (H1, probeGrants).
  fs.mkdirSync(path.resolve(cwd, options.modulePath), {recursive: true});
  // the local store, which --permission grants only if it exists (LM1)
  if (options.store === 'local' && options.storePath != null) {
    const store = path.resolve(cwd, options.storePath);
    if (!fs.existsSync(store)) fs.mkdirSync(store, {recursive: true, mode: 0o700});
  }
  const dir = path.resolve(cwd, options.moduleDataPath);
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.chmodSync(dir, 0o700);
}

// The paths in --allow-fs-read/--allow-fs-write flags, each once.
function grantedPaths(flags) {
  const out = [];
  flags.forEach((f) => {
    const m = /^--allow-fs-(?:read|write)=(.+)$/.exec(f);
    if (m != null && !out.includes(m[1])) out.push(m[1]);
  });
  return out;
}

// Pairs of grants where the second extends the first's name (/x/ch and
// /x/ch_data; /nm/redis and /nm/redis-commands), not a path inside it: the
// shape Node's permission model mishandles (nodejs/node#66812). On Windows
// paths compare without case, as the file system does, so a case-only
// difference (C:\X\ch beside c:\x\ch_data) still gets the layout's own
// message, not the generic refusal (the back-sweep, 11-18). platform: tests.
function grantOverlaps(flags, platform = process.platform) {
  const paths = grantedPaths(flags).slice().sort();
  const win = platform === 'win32';
  // ASCII letters only: a fold that keeps every string's length, so b[a.length]
  // is still the character after a's name (toLowerCase turns one character
  // into two for some)
  const fold = (p) => (win ? p.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : p);
  const isSep = (c) => c === '/' || (win && c === '\\');
  const pairs = [];
  paths.forEach((a) => paths.forEach((b) => {
    // a name extended (X beside X_data), not a directory inside it (X/y; on
    // Windows X\y as well), and never a root's grant (C:\ or /), whose name
    // ends in a separator
    if (b.length > a.length && !isSep(a[a.length - 1]) && fold(b).startsWith(fold(a)) && !isSep(b[a.length])) pairs.push([a, b]);
  }));
  return pairs;
}

// Runs, under exactly these flags, the one call countinghouse makes on a
// granted directory itself: a sync realpath (the install directory at
// startup, each dependency directory in the code-root walk), in the native
// form countinghouse uses (FB3; lib/hardened-realpaths.js). Node 24.22 and
// later refuse it when another grant extends the directory's name
// (nodejs/node#66812); the native form is refused on earlier 24.x too
// (24.21.0, measured), as the async one is. stat, lstat, readdir and
// existsSync of such a directory are refused on earlier Node too, where
// these layouts work, because
// countinghouse only makes them on paths inside it; probing them would refuse
// working setups. Behaviour, not a version check, so it stays right when Node
// fixes the bug. opts.spawnSync and opts.existsDir are for tests.
//
// Also, for each directory in opts.writable, the child's first act on its
// module folder (framework.js): mkdirSync(recursive) and accessSync(W_OK).
// Those are refused for --modulePath X beside --moduleDataPath X_data on
// every 24.x, the parent's precomputed real path does not spare them, and
// the relaunched child used to die on them naming nothing (review H1).
// Node decides on a granted path as it was when the process started: a
// folder missing then is not refused later, one present is. So the module
// folder must exist before the probe starts (prepareGrants), as it does when
// the child starts.
const WRITABLE_MARK = ':writable:';
const PROBE = `const fs = require('fs'); const refused = [];
const args = process.argv.slice(1); const cut = args.indexOf('${WRITABLE_MARK}');
const real = cut === -1 ? args : args.slice(0, cut); const writable = cut === -1 ? [] : args.slice(cut + 1);
for (const p of real) {
  try { fs.realpathSync.native(p); } catch (e) { refused.push({path: p, op: 'realpathSync', code: e.code}); }
}
for (const p of writable) {
  try { fs.mkdirSync(p, {recursive: true}); fs.accessSync(p, fs.constants.W_OK); } catch (e) { refused.push({path: p, op: 'mkdir/access', code: e.code}); }
}
process.stdout.write(JSON.stringify({refused}));`;

// opts.skip: directories the child will not realpath itself (the parent's
// precomputed ones), so their refusal does not matter. opts.writable: the
// module folder(s) the child creates and checks for write access at start;
// probed whether skipped or not.
function probeGrants(flags, opts) {
  opts = opts || {};
  const skip = opts.skip || {};
  const writable = opts.writable || [];
  const run = opts.spawnSync || require('child_process').spawnSync;
  const isDir = opts.existsDir || ((p) => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } });
  const dirs = grantedPaths(flags).filter((p) => !Object.prototype.hasOwnProperty.call(skip, p)).filter(isDir);
  if (dirs.length === 0 && writable.length === 0) return {ok: true, refused: []};
  const args = writable.length > 0 ? dirs.concat([WRITABLE_MARK], writable) : dirs;
  const r = run(process.execPath, flags.concat(['-e', PROBE], args), {encoding: 'utf8', timeout: 20000});
  let answer = null;
  try { answer = JSON.parse(String(r.stdout || '')); } catch (e) { answer = null; }
  if (r.status !== 0 || answer == null || !Array.isArray(answer.refused)) {
    const why = (r.error != null ? r.error.message : '') || String(r.stderr || '').trim() || `exit ${r.status}`;
    return {ok: false, refused: [], error: why.slice(0, 500)};
  }
  return {ok: answer.refused.length === 0, refused: answer.refused};
}

function refusalMessage(probe, overlaps, version) {
  const lines = [`--hardened: Node ${version}'s permission model refuses this server's file grants, so it would fail after relaunching.`];
  if (probe.error != null) {
    lines.push(`  The grant check could not run: ${probe.error}`);
  } else {
    probe.refused.slice(0, 5).forEach((r) => lines.push(`  refused: ${r.op} ${r.path} (${r.code})`));
  }
  if (overlaps.length > 0) {
    lines.push('  Granted paths whose name another grant extends (nodejs/node#66812, https://github.com/nodejs/node/issues/66812):');
    overlaps.slice(0, 10).forEach(([a, b]) => lines.push(`    ${a} and ${b}`));
  } else {
    lines.push('  See nodejs/node#66812 (https://github.com/nodejs/node/issues/66812).');
  }
  lines.push('  What to do: give the granted paths you configured (--moduleDataPath, --modulePath, the auth, device' +
    ' config, policy and remote credentials paths) names that do not extend another grant\'s, e.g. $HOME/.countinghouse/module_data;' +
    ' or run without --hardened.');
  return lines.join('\n');
}

// What the child would realpath at startup that is a grant root: the
// install directory (both spellings countinghouse uses), the module roots and
// the protected paths; and the in-place roots (--modulesRoot),
// which lib/modules-in-place.js resolves by this record (rootRealOf: the
// Reviewer's high review of #442, 2). Unused while framework.js refuses
// in-place loading under --hardened (this release); kept for when it is
// supported, with the roots granted. The code-root walk is recorded by
// permissionFlags. Paths that do not exist are left to the child, which
// answers as before.
function precompute(options, installDir, rec) {
  const broker = require('./fs-broker');
  const inPlaceRoots = [].concat(options.modulesRoot || []).filter((p) => typeof(p) === 'string').map((p) => path.resolve(process.cwd(), p));
  [installDir, broker.INSTALL_DIR].concat(broker.moduleRootsOf(options), broker.protectedPaths(options), inPlaceRoots).forEach((p) => {
    try { rec.realpath(p); } catch (e) { /* missing: the child sees the same */ }
  });
}

// known: the parent's real paths (lib/hardened-realpaths.js), sent on fd 3,
// with the links on each of the server's own paths, found here, where it
// may still look: the child may not, above its grants (lib/fs-broker/
// index.js serverLinkPlaces). The child's arguments are the start's own.
// ceiling: the operator's ceiling as this process read it, for the child
// (lib/settings-ceiling.js handOver); settingsFile: the settings file through
// the folder granted (permissionFlags' out), for the child; sqliteStore: the
// sqlite auth database as this process checked it (lib/auth/private-store.js
// parentChecked), for the child
function relaunch(flags, known, ceiling, settingsFile, sqliteStore) {
  const realpaths = require('./hardened-realpaths');
  // found before there is a child: a failure is this process's own, said
  // as it is, not a child that dies reading an empty fd 3 (M2)
  const linkPlaces = require('./fs-broker').serverLinkPlaces();
  realpaths.handOverText(known || {}, linkPlaces, ceiling, settingsFile, sqliteStore);
  // SIGUSR1 opens Node's debugger in a process that doesn't block it, and
  // code run there has that process's rights: this one runs without
  // --permission. With a listener, Node delivers the signal to it instead
  // (Windows has no SIGUSR1: there the listener is a plain event listener,
  // never called). The server is started with --disable-sigusr1 where Node
  // has the flag: every supported Node does, except one built without the
  // inspector, which has no debugger for the signal to open.
  process.on('SIGUSR1', () => {});
  const noDebugSignal = process.allowedNodeEnvironmentFlags.has('--disable-sigusr1') ? ['--disable-sigusr1'] : [];
  const child = spawn(process.execPath, flags.concat(noDebugSignal, process.execArgv, process.argv.slice(1)),
    {stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: Object.assign({}, process.env, realpaths.childEnv())});
  // (a throw once the child exists, before this process can wait for it,
  // would end this process and leave the server running alone, its stops
  // never passed on: the child is ended first)
  try {
    realpaths.send(child, known || {}, linkPlaces, ceiling, settingsFile, sqliteStore);
    forwardStops(process, child, process.platform, {killAfterMs: require('./shutdown').killAfterMs()});
  } catch (e) {
    try { child.kill('SIGKILL'); } catch (x) { /* already gone */ }
    throw e;
  }
  child.on('error', (e) => {
    console.error(`--hardened: could not start the server under --permission: ${e.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => process.exit(code != null ? code : (signal != null ? 1 : 0)));
}

// Asked by framework.js when it starts under Node's permission model: null
// for a --hardened relaunch (its parent handed it the names on every path
// the server runs through), else why this start is refused. A process
// restricted another way (node --permission by hand) may not look for them,
// and does not serve without knowing them (the review of #282, M1).
function startProblem() {
  try {
    require('./fs-broker').serverLinkPlaces();
    return null;
  } catch (e) {
    return String(e && e.message);
  }
}

// What may not reach a --hardened server from outside its own grants: a
// Node permission flag -- --allow-* (a --no- form too), --permission and
// its forms -- or a flag that names a file of flags (an env file, which
// may set NODE_OPTIONS; a config file, which may hold a permission
// section: --experimental-config-file, and Node 26's --config-file). Node
// refuses the config files in NODE_OPTIONS today; they are named so that a
// Node that takes them is refused too.
const PERMISSION_FLAG = /^--(?:no-)?(?:allow-|(?:experimental-)?permission(?:$|-))/;
// (an env file; Node's names for a config file of flags, which may set any
// of Node's flags, --permission-audit included)
const ENV_FILE_FLAGS = ['--env-file', '--env-file-if-exists'];
const CONFIG_FILE_FLAGS = ['--config-file', '--experimental-config-file', '--experimental-default-config-file'];
const ENV_FILES = new Set(ENV_FILE_FLAGS);
const FLAG_FILE_FLAGS = ENV_FILE_FLAGS.concat(CONFIG_FILE_FLAGS);
const FLAG_FILES = new Set(FLAG_FILE_FLAGS);
// What the refusal says a flag would do: a V8 flag that shares the prefix
// reaches V8's internals; any other, Node's permission model
const flagDoes = (flag) => (flag === '--allow-natives-syntax'
  ? 'which lets code call V8\'s internals outside Node\'s permission model'
  : 'which would loosen Node\'s permission model for the server');
// the first such flag among words, by its name alone (the letters and
// dashes of it, never what follows), or null
function permissionFlagIn(words) {
  const {flagName} = require('./fs-broker/worker-entry');
  for (const w of words) {
    const name = flagName(w);
    if (name == null) continue;
    const plain = /^--[A-Za-z-]*/.exec(name)[0];
    if (PERMISSION_FLAG.test(plain) || FLAG_FILES.has(plain)) return plain;
  }
  return null;
}

// Under --hardened, why env's NODE_OPTIONS stops the start, or null. The
// server is started in this process's environment (relaunch), so a
// permission flag there would reach it and change what Node's permission
// model allows it; one there with --permission already restricts this
// process with grants of its own. The words are split as Node splits them
// (worker-entry.js nodeOptionWords); and should a Node split them
// otherwise, the text with every quote and backslash dropped and "_" read
// as "-" holding a permission flag, or a flag naming a file of flags, as a
// flag (after "--") anywhere refuses too, naming none of it; a path or a
// value that only holds such a word ("/srv/permission-hooks") starts. Either names NODE_OPTIONS and the flag alone.
function nodeOptionsRefusal(env) {
  const text = (env != null && typeof(env.NODE_OPTIONS) === 'string') ? env.NODE_OPTIONS : '';
  if (text === '') return null;
  const flag = permissionFlagIn(require('./fs-broker/worker-entry').nodeOptionWords(text));
  if (flag != null) return `--hardened: NODE_OPTIONS holds ${flag}, ${flagDoes(flag)}. Remove it from NODE_OPTIONS, or run without --hardened.`;
  const plain = text.replace(/["\\]/g, '').replace(/_/g, '-');
  if (/--(?:no-)?(?:allow-|(?:experimental-)?permission|env-file|(?:experimental-(?:default-)?)?config-file)/.test(plain)) {
    return '--hardened: NODE_OPTIONS holds something Node may read as a permission flag (--allow-*, --permission) or as a file of flags. Remove it from NODE_OPTIONS, or run without --hardened.';
  }
  return null;
}

// Under --hardened, why the node command line (execArgv: node's own flags,
// before the script) stops the start, or null. The relaunch passes them on
// to the server after the grants it chose, so a permission flag there
// (--allow-*, --permission) or a config file of flags, which may hold a
// permission section (--experimental-config-file, Node 26's --config-file,
// and --experimental-default-config-file's node.config.json), would change what
// Node's permission model allows it. An env file there is NODE_OPTIONS' to
// judge: before the script, what it sets lands in the environment
// (nodeOptionsRefusal). Names the flag alone. Asked of the first process,
// before the relaunch; the server it starts runs with the grants among its
// own flags.
// The words after the script (scriptArgs) are passed on too. Every Node
// reads an env file there (--env-file, --env-file-if-exists), and applies
// its NODE_OPTIONS with nothing in the environment or execArgv to show it;
// some read a config file of flags there (24.21 by its exact name; 22 and
// 24.15 --experimental-default-config-file by any word that starts with
// it). So a word there that starts with any of their names stops the start.
// A word of node's own with one leading dash is read as with two: V8 takes
// its flags so (-allow-natives-syntax). A config file's name there is read
// by the start of the word too, as Node 22 and 24.15 read
// --experimental-default-config-file, a word V8 takes as an option's value
// included (--logfile --experimental-default-config-fileX).
function commandLineRefusal(execArgv, scriptArgs) {
  for (const w of execArgv || []) {
    const word = asNodeFlag(w);
    let flag = permissionFlagIn([word]);
    if (flag == null || ENV_FILES.has(flag)) flag = flagFileIn([word], CONFIG_FILE_FLAGS);
    if (flag != null) return `--hardened: the node command line holds ${flag}, ${flagDoes(flag)}. Start node without it, or run without --hardened.`;
  }
  const flag = flagFileIn(scriptArgs, FLAG_FILE_FLAGS);
  if (flag != null && ENV_FILES.has(flag)) return `--hardened: the command line after the script holds ${flag}, which Node reads there too, as an env file whose NODE_OPTIONS could loosen Node's permission model for the server. Remove it, or run without --hardened.`;
  if (flag != null) return `--hardened: the command line after the script holds ${flag}, which some Node versions read there too, as a file of flags that could loosen Node's permission model for the server. Remove it, or run without --hardened.`;
  return null;
}

// a word of node's own flags as V8 reads it: one leading dash is two
const asNodeFlag = (w) => ((typeof(w) === 'string' && w.length > 1 && w[0] === '-' && w[1] !== '-') ? `-${w}` : w);
// the first word among words whose flag name starts with one of names (as
// some Node versions read a flag-file name), or null: that name, the
// longest such (--env-file-if-exists, not --env-file)
function flagFileIn(words, names) {
  const {flagName} = require('./fs-broker/worker-entry');
  for (const w of words || []) {
    const name = flagName(w);
    if (name == null) continue;
    let found = null;
    for (let i = 0; i < names.length; i++) {
      if (name.startsWith(names[i]) && (found == null || names[i].length > found.length)) found = names[i];
    }
    if (found != null) return found;
  }
  return null;
}

// Under --hardened, a process already under Node's permission model that no
// relaunch handed over to (node --permission by hand): why it stops, or
// null. Its own grants are the operator's choice, as whoever picks a
// process's flags picks its grants; but under --permission-audit the model
// refuses nothing, so the start would be "hardened" with nothing enforced.
// That flag is looked for on node's own command line. A file whose contents
// don't show in the process stops the start too, as it may set the model
// unseen: a config file of flags anywhere on the command line, and an env
// file after the script (before it, what an env file sets lands in the
// environment, nodeOptionsRefusal's to judge). NODE_OPTIONS is not looked
// at here: nodeOptionsRefusal, asked first of every --hardened start,
// refuses both there already. Asked of every --hardened start under the
// model, the relaunched server's included, whose flags and words are its
// launcher's, already asked.
function byHandRefusal(execArgv, scriptArgs) {
  const {flagName} = require('./fs-broker/worker-entry');
  for (const w of (execArgv || []).map(asNodeFlag)) {
    const name = flagName(w);
    if (name == null) continue;
    const plain = /^--[A-Za-z-]*/.exec(name)[0];
    if (plain === '--permission-audit') return '--hardened: this process runs under --permission-audit, which reports what Node\'s permission model would refuse and refuses nothing. Start node without it, or run without --hardened.';
    const config = flagFileIn([w], CONFIG_FILE_FLAGS);
    if (config != null) return unseenUnderModel(config);
  }
  const flag = flagFileIn(scriptArgs, FLAG_FILE_FLAGS);
  return flag != null ? unseenUnderModel(flag) : null;
}
const unseenUnderModel = (flag) => `--hardened: this process runs under Node's permission model with ${flag} on its command line, a file Node reads settings or flags from, whose contents don't show in the process, so --hardened can't tell what the model refuses. Start node without it, or run without --hardened.`;

// The launcher's stop signals -> the runtime, which drains (lib/shutdown.js).
// POSIX: forwarded as they came (a signal sent to the launcher alone reaches
// the runtime; one sent to the process group reaches it twice, and the
// runtime takes a repeat within its window as the same stop). Windows: a
// console's Ctrl+C or Ctrl+Break reaches the runtime itself, and
// child.kill() there terminates it outright, mid-drain; so the launcher
// takes those events (it would otherwise die of them, and the runtime with
// it) and forwards nothing, waiting for the runtime's own exit.
// On POSIX the first stop forwarded also arms a bound (o.killAfterMs, the
// runtime's longest stop and a margin: lib/shutdown.js killAfterMs): a
// runtime still there when it passes -- its exit held by a call blocked in
// the system, which the runtime can't end from inside -- is killed (SIGKILL),
// and that is said. A later stop forwards again but never re-arms or
// shortens it. On Windows nothing is forwarded, so no bound is armed: the
// runtime's own stop ends it there.
// o: {killAfterMs, say(text), setTimer(fn, ms)} (the last two a test's)
function forwardStops(proc, child, platform, o = {}) {
  if (platform === 'win32') {
    for (const sig of ['SIGINT', 'SIGBREAK']) proc.on(sig, () => {});
    return;
  }
  const say = (typeof(o.say) === 'function') ? o.say : (text) => console.error(text);
  const setTimer = (typeof(o.setTimer) === 'function') ? o.setTimer : setTimeout;
  let armed = false;
  const arm = () => {
    if (armed || !(Number.isFinite(o.killAfterMs) && o.killAfterMs > 0)) return;
    armed = true;
    const t = setTimer(() => {
      if (child.exitCode != null || child.signalCode != null) return;
      say(`--hardened: the server did not end within ${Math.ceil(o.killAfterMs / 1000)} s of its stop; it was killed: a call still running is cut, and a charge not yet written may be lost`);
      try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
    }, o.killAfterMs);
    if (t != null && typeof(t.unref) === 'function') t.unref();
  };
  for (const sig of ['SIGINT', 'SIGTERM']) {
    proc.on(sig, () => {
      child.kill(sig);
      arm();
    });
  }
}

module.exports = {readOnlyInWriteFolders, ceilingToCompare, outermostGrants, byHandRefusal, commandLineRefusal, forwardStops, insideRoot, nodeOptionsRefusal, permissionFlags, readerFlags, starRefusal, settingsFolder, keyDatabaseFolder, homeFolders, prepareGrants, precompute, relaunch, grantOverlaps, probeGrants, refusalMessage, startProblem};
