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
// granted already. A folder that is a filesystem root, is or holds the
// user's home, is or holds the countinghouse installation, the key file's or
// the key database's folder, --modulePath, --moduleDataPath or the store, or
// is, holds or is inside the installation's code (the folders its
// package.json ships, its node_modules) or a dependency's code root beside
// it, refuses the start: a grant there would let the server rewrite what
// --hardened keeps it from (a folder inside the module folders stays
// granted: the owner's ruling). Each
// side is compared by its kernel real path; a real path that can't be read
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

// options, installDir, cwd; realpath: the kernel's real path of the folder
// to grant (the parent's recorder's, so the child is handed what was
// resolved here; everything else is resolved by fs.realpathSync.native and
// not handed over); homedir: the tests'; codeRoots: the dependencies' code
// roots beside the installation that --hardened grants read on
// (identity.codeRootsFor, permissionFlags)
// -> {dir: the folder to grant (null: none needed), refusal: one line or null}
function settingsFolder(options, installDir, cwd, realpath = fs.realpathSync.native, {homedir = os.homedir, codeRoots = []} = {}) {
  if (options.settingsFile == null) return {dir: null, refusal: null};
  const win = process.platform === 'win32';
  const sep = path.sep;
  // (Windows compares without case, as its file system does; ASCII letters
  // only, a fold that keeps every string's length)
  const fold = (p) => (win ? p.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)) : p);
  const within = (inner, outer) => fold(inner) === fold(outer) || fold(inner).startsWith(fold(outer).endsWith(sep) ? fold(outer) : fold(outer) + sep);
  const real = (p) => fs.realpathSync.native(p);
  // A path that may not be made yet (the key file, made after the probe): its
  // nearest folder that is there by its real path, the rest as given;
  // anything but "not there" is a real path that can't be read.
  const realOrAncestor = (p) => {
    let cur = path.resolve(p);
    const rest = [];
    for (;;) {
      try { return path.join(real(cur), ...rest.slice().reverse()); } catch (e) {
        if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) throw e;
        const up = path.dirname(cur);
        if (up === cur) throw e;
        rest.push(path.basename(cur));
        cur = up;
      }
    }
  };
  const file = path.resolve(cwd, options.settingsFile);
  const codeOf = (e) => (e != null && typeof(e.code) === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : 'an unexpected error');
  const unreadable = (what, e) => ({dir: null, refusal: `--hardened: the real path of ${what} cannot be read (${codeOf(e)}), so the settings file's folder can't be checked before it is granted write: the start is refused`});
  let dir;
  try { dir = realpath(path.dirname(file)); } catch (e) { return unreadable(`the settings file's folder (${path.dirname(file)})`, e); }
  // the store: granted already
  if (options.store === 'local' && options.storePath != null) {
    let store;
    try { store = real(path.resolve(cwd, options.storePath)); } catch (e) { return unreadable(`--storePath (${options.storePath})`, e); }
    if (within(dir, store)) return {dir: null, refusal: null};
  }
  const refused = (what) => ({dir: null, refusal: `--hardened: the settings file's folder, ${dir}, ${what}; --hardened grants write only on a folder of the settings file's own: move the file (--settingsFile) into a folder of its own, one that doesn't hold countinghouse's installation, module folders or store`});
  if (fold(path.parse(dir).root) === fold(dir)) return refused('is the root of a file system');
  // (a home folder that isn't there can't be the folder, which is)
  let home = null;
  try { home = real(homedir()); } catch (e) {
    if (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) return unreadable(`your home folder (${homedir()})`, e);
  }
  if (home != null && fold(home) === fold(dir)) return refused('is your home folder');
  // (/home, /Users, C:\Users: write there covers the home's own files)
  if (home != null && within(home, dir)) return refused(`holds your home folder, ${home}`);
  // the installation's code: the folders its package.json ships, and its
  // node_modules (a package.json that can't be read refuses: fail closed)
  let shipped;
  try {
    const files = JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).files;
    shipped = (Array.isArray(files) ? files : []).filter((f) => typeof(f) === 'string' && f.endsWith('/')).map((f) => path.join(installDir, f));
  } catch (e) {
    return {dir: null, refusal: `--hardened: the countinghouse installation's package.json (${path.join(installDir, 'package.json')}) cannot be read (${codeOf(e)}), so the settings file's folder can't be checked before it is granted write: the start is refused`};
  }
  const inInstall = (p) => within(path.resolve(p), path.resolve(installDir));
  const code = shipped.concat([path.join(installDir, 'node_modules')]).filter((p) => fs.existsSync(p))
    .map((p) => ['the countinghouse installation\'s code', p, false, true])
    .concat(codeRoots.filter((r) => !inInstall(r)).map((r) => ['a dependency of the countinghouse installation', r, false, true]));
  const held = HELD_BY_NO_SETTINGS_FOLDER.map((row) => [row.what, row.path(options, installDir, cwd), row.mayBeMissing === true, false])
    .filter(([, p]) => p != null).concat(code);
  for (const [what, p, mayBeMissing, inside] of held) {
    let r;
    try { r = mayBeMissing ? realOrAncestor(p) : real(p); } catch (e) { return unreadable(`${what} (${p})`, e); }
    if (fold(r) === fold(dir)) return refused(`is ${what}`);
    if (within(r, dir)) return refused(`holds ${what}, ${r}`);
    if (inside && within(dir, r)) return refused(`is inside ${what}, ${r}`);
  }
  return {dir, refusal: null};
}

// realpath: how directories are resolved (default fs.realpathSync.native); the
// relaunch passes a recorder so the child gets these results (see below).
// A settings file's folder that may not be granted throws, its .refusal the
// line to say (exit 2: framework.js).
// out (optional): out.settingsFile, the settings file through the folder
// granted, by its real path, when one is (Node's permission model checks a
// path as it is spelled: the server reaches the file by this spelling,
// handed over, framework.js)
function permissionFlags(options, installDir, cwd, realpath, out) {
  const read  = [installDir, path.resolve(cwd, options.modulePath), path.resolve(cwd, options.moduleDataPath)];
  // Dependencies npm hoisted beside an installed countinghouse (identity.codeRootsFor);
  // those inside the install directory are covered by its grant already.
  const codeRoots = require('./fs-broker/identity').codeRootsFor(installDir, realpath || fs.realpathSync.native, require('./fs-broker').moduleRootsOf(options));
  codeRoots.forEach((r) => {
    // (inside by the host's separator: on Windows "/" alone granted every
    // dependency of the install directory again, and their names extend
    // each other's, nodejs/node#66812)
    if (r !== installDir && !r.startsWith(installDir + path.sep) && !r.startsWith(`${installDir}/`) && !read.includes(r)) read.push(r);
  });
  const write = [path.resolve(cwd, options.modulePath), path.resolve(cwd, options.moduleDataPath)];
  // the local store's files (LM1): read and written by the main thread
  if (options.store === 'local' && options.storePath != null) {
    read.push(path.resolve(cwd, options.storePath));
    write.push(path.resolve(cwd, options.storePath));
  }
  // The file auth provider (the default; unused under --debug, and in the
  // single-identity profile, whose provider is in memory: lib/auth) reads
  // auth.json. Read only: on a first run the parent writes the demo one
  // before the relaunch (framework.js; lib/auth/file-provider.js
  // makeForHardened, prepareForHardened on Windows), so the child holds no
  // write on the file that holds every key.
  const authFile = require('./auth/auth-file-defaults').fileAuthPathOf(options, cwd);
  if (authFile != null) read.push(authFile);
  if (options.deviceConfigPath != null) read.push(path.resolve(cwd, options.deviceConfigPath));
  else read.push(path.resolve(cwd, 'config', 'devices'));
  if (options.modulePolicy != null) read.push(path.resolve(cwd, options.modulePolicy));
  // an operator's modules' settings, read at each load (lib/module-settings.js)
  if (options.moduleSettings != null) read.push(path.resolve(cwd, options.moduleSettings));
  // the operator's remote credential allowance (RC1-min), the file alone
  if (options.remoteCredentials != null) read.push(path.resolve(cwd, options.remoteCredentials));
  // the settings file's own folder, where the settings tool writes (above)
  const settings = settingsFolder(options, installDir, cwd, realpath || fs.realpathSync.native, {codeRoots});
  if (settings.refusal != null) throw Object.assign(new Error(settings.refusal), {refusal: settings.refusal});
  if (settings.dir != null) {
    read.push(settings.dir);
    write.push(settings.dir);
    if (out != null) out.settingsFile = path.join(settings.dir, path.basename(path.resolve(cwd, options.settingsFile)));
  }

  const flags = ['--permission', '--allow-worker'];
  // sqlite3 is a native addon. framework.js loads it for the module registry
  // (lib/device-db) only under --moduleRegistry with no --loadModule, and the
  // sqlite auth provider loads it too. One flag covers both, and nothing
  // else is granted it.
  let addons = require('./cli-options').usesModuleRegistry(options);
  if (options.authProvider === 'sqlite') {
    const db = require('./auth/auth-file-defaults').authConfigPathOf(options, cwd);
    read.push(path.dirname(db));
    write.push(path.dirname(db));
    addons = true;
  }
  if (addons) flags.push('--allow-addons');
  if (options.authoringTools === true) flags.push('--allow-child-process');
  // Node 26 adds a network permission: under --permission without it, the
  // server can neither listen nor reach Redis. --hardened has never
  // restricted the network (Node 24 has no such permission), so it grants
  // it where Node has the flag, until the network broker (sandbox parts 3
  // and 4). Node's ExperimentalWarning for the flag is left visible.
  if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--allow-net');
  read.forEach((p) => flags.push(`--allow-fs-read=${p}`));
  write.forEach((p) => flags.push(`--allow-fs-write=${p}`));
  return flags;
}

// Node grants a subtree only for a directory that exists when it starts; a
// grant for a missing path covers that path alone. So --moduleDataPath is
// created here, before the relaunch, or no module could create its data
// directory under --permission.
function prepareGrants(options, cwd) {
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
// the folder granted (permissionFlags' out), for the child
function relaunch(flags, known, ceiling, settingsFile) {
  const realpaths = require('./hardened-realpaths');
  // found before there is a child: a failure is this process's own, said
  // as it is, not a child that dies reading an empty fd 3 (M2)
  const linkPlaces = require('./fs-broker').serverLinkPlaces();
  const child = spawn(process.execPath, flags.concat(process.execArgv, process.argv.slice(1)),
    {stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: Object.assign({}, process.env, realpaths.childEnv())});
  // (a throw once the child exists, before this process can wait for it,
  // would end this process and leave the server running alone, its stops
  // never passed on: the child is ended first)
  try {
    realpaths.send(child, known || {}, linkPlaces, ceiling, settingsFile);
    forwardStops(process, child, process.platform);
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

// The launcher's stop signals -> the runtime, which drains (lib/shutdown.js).
// POSIX: forwarded as they came (a signal sent to the launcher alone reaches
// the runtime; one sent to the process group reaches it twice, and the
// runtime takes a repeat within its window as the same stop). Windows: a
// console's Ctrl+C or Ctrl+Break reaches the runtime itself, and
// child.kill() there terminates it outright, mid-drain; so the launcher
// takes those events (it would otherwise die of them, and the runtime with
// it) and forwards nothing, waiting for the runtime's own exit.
function forwardStops(proc, child, platform) {
  if (platform === 'win32') {
    for (const sig of ['SIGINT', 'SIGBREAK']) proc.on(sig, () => {});
    return;
  }
  for (const sig of ['SIGINT', 'SIGTERM']) proc.on(sig, () => child.kill(sig));
}

module.exports = {forwardStops, insideRoot, permissionFlags, settingsFolder, prepareGrants, precompute, relaunch, grantOverlaps, probeGrants, refusalMessage, startProblem};
