'use strict';
// --hardened: re-launch this server under Node's permission model
// (docs/superpowers/specs/2026-10-15-module-sandbox-foundation-design.md,
// section 5). The flags have to be given when Node starts, so framework.js
// calls relaunch() before doing anything else and the child, which sees
// process.permission, carries on normally.
const fs    = require('fs');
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

// realpath: how directories are resolved (default fs.realpathSync.native); the
// relaunch passes a recorder so the child gets these results (see below).
function permissionFlags(options, installDir, cwd, realpath) {
  const read  = [installDir, path.resolve(cwd, options.modulePath), path.resolve(cwd, options.moduleDataPath)];
  // Dependencies npm hoisted beside an installed countinghouse (identity.codeRootsFor);
  // those inside the install directory are covered by its grant already.
  require('./fs-broker/identity').codeRootsFor(installDir, realpath || fs.realpathSync.native, require('./fs-broker').moduleRootsOf(options)).forEach((r) => {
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
// index.js serverLinkPlaces). childArgs: flags passed on to the child (a
// trusted ceiling's bound for a cap not given: lib/settings-tool.js
// startLimits), right after the entry script, before the start's own
// arguments: a `--` among those ends the options, and a bound after it would
// never be read. Each is a cap the start did not give, so nothing later sets it.
function relaunch(flags, known, childArgs) {
  const realpaths = require('./hardened-realpaths');
  // found before there is a child: a failure is this process's own, said
  // as it is, not a child that dies reading an empty fd 3 (M2)
  const linkPlaces = require('./fs-broker').serverLinkPlaces();
  const child = spawn(process.execPath, flags.concat(process.execArgv, process.argv.slice(1, 2), childArgs || [], process.argv.slice(2)),
    {stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: Object.assign({}, process.env, realpaths.childEnv())});
  // (a throw once the child exists, before this process can wait for it,
  // would end this process and leave the server running alone, its stops
  // never passed on: the child is ended first)
  try {
    realpaths.send(child, known || {}, linkPlaces);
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

module.exports = {forwardStops, insideRoot, permissionFlags, prepareGrants, precompute, relaunch, grantOverlaps, probeGrants, refusalMessage, startProblem};
