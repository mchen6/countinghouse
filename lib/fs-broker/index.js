'use strict';
// Builds one module worker's file broker at spawn (docs/superpowers/specs/
// 2026-10-17-module-sandbox-fs-broker-design.md, section 3): its data
// directories, its prepared namespace, its broker on the shared scheduler,
// and the bridge the worker receives in workerData.
const fs = require('fs');
// (fs/promises, checked under the permission model)
const checkedFs = require('./checked-fs');
const path = require('path');
const moduleData = require('../module-data');
const {createNamespace} = require('./namespace');
const {FsBroker} = require('./broker');
const {FsScheduler} = require('./scheduler');
const {createBridge} = require('./server');
const spawnWalk = require('./spawn-walk');
const ownership = require('../data-ownership');
const {Quota} = require('./quota');
const {DeniedSet, deniedPathsFor} = require('./denied');
const {moduleText} = require('../module-text');

const INSTALL_DIR = path.join(__dirname, '..', '..');
let scheduler = null;
let spawned = 0;

// The always-denied files (lib/fs-broker/denied.js), one set for every
// broker, from the server's own options -- not the per-spawn copy a
// validation passes, whose moduleDataPath is a throwaway directory.
let denied = null;
function deniedSet() {
  if (denied == null) denied = new DeniedSet(deniedPathsFor(require('../cli-options')));
  return denied;
}

function sharedScheduler() {
  if (scheduler == null) scheduler = new FsScheduler({globalCap: FsScheduler.capFor(process.env.UV_THREADPOOL_SIZE)});
  return scheduler;
}

// The roots' locks every broker in the process shares (lib/fs-broker/
// root-locks.js): two brokers over overlapping folders never act between
// each other's check and act
let rootLocks = null;
function sharedRootLocks() {
  if (rootLocks == null) rootLocks = new (require('./root-locks').RootLocks)();
  return rootLocks;
}

// ch-local's home (the directory of --settingsFile), or null. It holds the
// daemon's session secret (run/), the launcher (bin/), the install, every
// module's code and data, and the settings protocol, so it is no module's
// (#253, the reviewer's ruling): no module may declare it, anything in it or
// above it (protectedPaths); every path in it is always denied, reads and
// writes, except the module's own namespace roots (its /app, /data, /tmp:
// the broker's deniedHome); the settings file and its history are also
// known by identity (deniedPathsFor), so a hard link elsewhere is refused;
// and it and every directory above it are refused to renames (the ancestor
// guard).
function settingsHomeOf(options) {
  if (options == null || typeof(options.settingsFile) !== 'string' || options.settingsFile === '') return null;
  return path.dirname(path.resolve(process.cwd(), options.settingsFile));
}

// The links countinghouse is reached through, each by its place
// (lib/fs-broker/install-links.js; #280's follow-up): no module is given a
// writable root that holds one (lib/fs-broker/namespace.js prepare). Whoever
// repoints such a link chooses what the next start runs, or where it keeps
// its modules, its data, its store, its policy. The paths walked:
//   - the install, as it is run (a link in it only under --preserve-symlinks);
//   - the file the runtime was started from, as it was named: Node runs the
//     main file by its real path, but the operator's command still goes
//     through the link (a "current" link, npm's bin link). bin/countinghouse
//     is a shell script that runs framework.js by its real path, so it says
//     how it was started itself (COUNTINGHOUSE_STARTED_FROM);
//   - every configured path (protectedPaths) and every module root
//     (--modulePath, each --loadModule), the server's own and the spawn's.
// They are not protected paths: one of those is a denied tree, followed to
// its real path, and a link's leads to what it protects, which for the
// install stays readable but for its secrets.
//
// Not only the links: every name on such a path is on the host's way to it
// (install-links.js). For
// the install, the start file and a configured path every name is taken:
// besides the links and what a ".." left, those are the directories above
// the path or above what its links lead to, refused to a declaration
// already, and, for the start file, the directories above a launcher that
// is no link. For a module root only the links and what a ".." left: a
// module may be given a writable root above another module's code, as
// before, and the broker refuses writes in that code and renames of it and
// of the directories above it.
//
// A path's walk is kept once its whole path has resolved, and then holds
// for the process's life, like the real paths: a link repointed while the
// server runs is seen at the next start. A path that did not resolve (its
// end not there yet) is walked again at the next spawn. Under --hardened
// the names are the parent's (the relaunched server may not lstat above its
// grants), handed over by path. A process restricted another way, or a
// path the parent handed nothing for, cannot be looked for, and the spawn
// is refused: it never goes on without them (M1).
const walks = new Map();   // path -> its walk, once complete
const unique = (list) => [...new Set(list)];
const insideOf = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
// How the runtime was started, as it was named: the main file Node was
// given, and what the launcher says (bin/countinghouse). Either only adds a
// path to walk.
function startedFrom() {
  const named = [process.argv[1], process.env.COUNTINGHOUSE_STARTED_FROM];
  return named.filter((p) => typeof(p) === 'string' && p.length <= 4096 && path.isAbsolute(p)).map((p) => path.resolve(p));
}
// The paths walked, each {path, all}: all, every name on it is taken; not
// all (a module root), its links and what a ".." left.
// The server's own, from its own options:
function serverWalks() {
  const global = require('../cli-options');
  const full = unique([path.resolve(INSTALL_DIR)].concat(startedFrom(), protectedPaths(global), spellingsGiven(global)));
  const roots = unique(moduleRootsOf(global)).filter((p) => !full.includes(p));
  return full.map((p) => ({path: p, all: true})).concat(roots.map((p) => ({path: p, all: false})));
}
// and a spawn's own. One inside the server's module data path is reached
// through that path's names and no other: what is there is the runtime's to
// make (a validation's throwaway data directory, one a validation). So it
// is not walked, or kept, for itself; under --hardened it could not be.
function spawnWalks(options, server) {
  const global = require('../cli-options');
  const have = server.map((w) => w.path);
  const dataPath = typeof(global.moduleDataPath) === 'string' ? path.resolve(process.cwd(), global.moduleDataPath) : null;
  const skip = (p) => have.includes(p) || (dataPath != null && insideOf(p, dataPath));
  const full = unique(protectedPaths(options).concat(spellingsGiven(options))).filter((p) => !skip(p));
  const roots = unique(moduleRootsOf(options)).filter((p) => !skip(p) && !full.includes(p));
  return full.map((p) => ({path: p, all: true})).concat(roots.map((p) => ({path: p, all: false})));
}
// one path's names: its links first
// The broker's refusal (module-manager answers it as the runtime's own).
// Its text can name links under the module's data, names the module chose:
// the one module-text rule (lib/module-text.js), so none forges a log line
// (the Reviewer's second high review of #445, R1 and 7).
function sandboxRefused(text) {
  return Object.assign(new Error(moduleText(text)), {code: 'MODULE_SANDBOX_REFUSED'});
}

// A start under enforce whose walk was cut (createForWorker): retryable, in
// the catalogue's words; why is in the operator's log alone, and whether
// the runtime tries it again (cfg.retried: a module's load or restart, the
// supervisor's; a session's worker or a validate is its caller's to retry).
const STARTS_REFUSED = 'under enforce the start is refused';
const STARTS_RETRIED = ' (tried again after its backoff; the wait ends when the call returns, or when the runtime\'s process is killed)';
function startWaiting() {
  return Object.assign(new Error(require('../error-catalogue').CODES.MODULE_START_WAITING.en), {code: 'MODULE_START_WAITING'});
}

function namesOn(w) {
  const handed = require('../hardened-realpaths').linkPlaces();
  if (handed != null && Object.prototype.hasOwnProperty.call(handed, w.path)) return handed[w.path];
  let walk = walks.get(w.path);
  if (walk == null) {
    try {
      walk = require('./install-links').walkLinks(w.path);
    } catch (err) {
      if (err.code !== 'ERR_ACCESS_DENIED') throw err;
      throw sandboxRefused(`countinghouse cannot look for the links on ${w.path} under Node's permission model (--permission): ` +
        'start it with --hardened, which finds them before it restricts itself');
    }
    if (walk.complete) walks.set(w.path, walk);
  }
  return unique(walk.places.concat(w.all ? walk.passed : walk.left));
}
function protectedLinks(options) {
  const server = serverWalks();
  const out = [];
  for (const w of server.concat(spawnWalks(options, server))) for (const place of namesOn(w)) if (!out.includes(place)) out.push(place);
  return out;
}
// (the paths a spawn with these options has walked)
function pathsWalked(options) {
  const server = serverWalks();
  return server.concat(spawnWalks(options, server)).map((w) => w.path);
}
// The server's own paths' names, found now, for the --hardened hand-over
// (lib/hardened-launch.js relaunch): {path: names}.
function serverLinkPlaces() {
  const out = {};
  for (const w of serverWalks()) out[w.path] = namesOn(w);
  return out;
}

// What no module may declare, or declare an ancestor of (spec section 1).
function protectedPaths(options) {
  const cwd = process.cwd();
  return [INSTALL_DIR, options.modulePath, options.moduleDataPath, settingsHomeOf(options),
    // the local store (metering, kv, the profile's identity secret; LM1)
    (options.store === 'local') ? options.storePath : null,
    // the auth store's file
    ...require('../auth/auth-file-defaults').authStoreFilesOf(options, cwd),
    // auth.sqlite3 and its side files
    ...require('../auth/auth-file-defaults').sqliteDefaultFilesOf(cwd),
    options.deviceConfigPath || path.join(cwd, 'config', 'devices'),
    // an operator's modules' settings (module settings, section 4.7)
    options.moduleSettings,
    // ch-local's words for the forms (lib/locale.js), which word the user's
    // confirmation
    options.localesPath].filter((p) => p != null).map((p) => path.resolve(cwd, p)).concat(
    // the policy, and where each credential may be sent (lib/remote/
    // credentials.js), each where the server reads it, and by the spelling
    // given too: placedFiles
    placedFiles(options, cwd));
}
// --remoteCredentials and --modulePolicy: each by its name, and where
// framework.js placed it at start when it did (lib/config-files.js), with
// the spelling given (configFilesGiven); in a broker made without a start,
// placed here, and refused when it can't be.
function placedFiles(options, cwd) {
  const {FILES, place} = require('../config-files');
  const started = options.configFilesGiven != null && typeof(options.configFilesGiven) === 'object';
  const placed = started ? {} : place(options, cwd);
  const given = started ? options.configFilesGiven : {};
  const out = [];
  for (const [, key] of FILES) {
    if (options[key] == null) continue;
    out.push(path.resolve(cwd, String(options[key])));
    if (placed[key] != null) out.push(placed[key]);
    if (typeof(given[key]) === 'string') out.push(path.resolve(cwd, given[key]));
  }
  return out;
}
// Each spelling of theirs that holds a "..", walked as given (install-links
// walkLinks): its links are protected too.
function spellingsGiven(options) {
  const {FILES, asGiven, hasDotDot} = require('../config-files');
  const started = options.configFilesGiven != null && typeof(options.configFilesGiven) === 'object';
  const given = started ? options.configFilesGiven : options;
  return FILES.map(([, key]) => given[key]).filter((p) => typeof(p) === 'string' && hasDotDot(p)).map((p) => asGiven(p, process.cwd()));
}

// Every module root this server knows (--modulePath and each --loadModule),
// never a countinghouse code root (identity.codeRootsFor).
// The protected trees for a spawn: from the server's own options (a
// validation's spawn options swap --moduleDataPath for a throwaway, and the
// real one must stay protected meanwhile: #260's review, G1) and the spawn's,
// with every module root (--modulePath and each --loadModule, G2); the
// module's own /app is excepted by the broker. Not the install: it is
// readable but for its secrets (installSecrets).
function deniedTreesFor(options) {
  const global = require('../cli-options');
  const all = [].concat(protectedPaths(global), protectedPaths(options), moduleRootsOf(global), moduleRootsOf(options));
  const install = path.resolve(INSTALL_DIR);
  return [...new Set(all)].filter((p) => p !== install);
}

function moduleRootsOf(options) {
  const cwd = process.cwd();
  const local = [].concat(options.localModulePath || []);
  return [options.modulePath].concat(local).filter((p) => typeof(p) === 'string').map((p) => path.resolve(cwd, p));
}

// A directory's real path, with the sync realpath: one syscall at spawn.
// Under --permission, Node refuses operations on a granted directory itself
// when another grant extends its name (/x/countinghouse beside
// /x/countinghouse_module_data; nodejs/node#66812): async ones always, sync
// ones from 24.22. So under --hardened the answer comes from the parent's
// precomputed real paths (lib/hardened-realpaths.js;
// test/fs-broker/10-permission-prefix.js). Resolving the directory itself,
// not a file inside it, keeps a module from choosing its own /app with a
// symlinked package.json.
function realDir(dir) {
  return require('../hardened-realpaths').realpathSync(dir);
}

// Every module's folder installed in these --modulePath folders: each
// entry, and each @scope/entry, that holds a package.json (the manager's
// own test, moduleData.holdsPackageAsync), loaded or not; read without
// blocking the main thread. Only a folder that isn't there holds none: one
// that can't be read refuses, naming it (fail closed)
async function installedIn(folders) {
  const unreadable = (at, e) => sandboxRefused(`cannot read ${at} in --modulePath (${(e && e.code) || 'no code'}), so the modules installed there can't be counted: the module doesn't start -- make it readable, or remove it from --modulePath`);
  // (one that can't be read because the folder it is in can't be searched
  // is reported as that folder)
  const inUnsearchable = async(at, e) => e != null && e.code === 'EACCES' && !(await checkedFs.access(path.dirname(at), fs.constants.X_OK).then(() => true, () => false));
  const named = async(at, e) => unreadable((await inUnsearchable(at, e)) ? path.dirname(at) : at, e);
  const entries = (d) => checkedFs.readdir(d).catch(async(e) => { if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return []; throw await named(d, e); });
  // (an entry that can't be searched, or a link that leads nowhere, is no
  // module here as for the manager: nothing can be made inside it)
  const holds = (c) => moduleData.holdsPackageAsync(c).catch(async(e) => {
    if (await inUnsearchable(c, e)) throw unreadable(path.dirname(c), e);
    if (e != null && (e.code === 'EACCES' || e.code === 'ELOOP')) return false;
    throw unreadable(c, e);
  });
  const found = await Promise.all(folders.map(async(f) => {
    const tops = (await entries(f)).map((e) => path.join(f, e));
    const all = (await Promise.all(tops.map(async(at) => (path.basename(at).startsWith('@') ? (await entries(at)).map((x) => path.join(at, x)) : [at])))).flat();
    return (await Promise.all(all.map(async(c) => ((await holds(c)) ? c : null)))).filter((c) => c != null);
  }));
  return found.flat();
}

// (a folder by its real path, where it has one, and as given; without
// blocking the main thread. Under --hardened the parent's recorded answer
// first (realDir); one not there yet is as given; one whose real path can't
// be read refuses, naming it (fail closed))
async function spellingsOf(p) {
  const given = path.resolve(p);
  const realpaths = require('../hardened-realpaths');
  const real = realpaths.has(given) ? realpaths.realpathSync(given) : await checkedFs.realpath(given).catch((e) => {
    if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    throw sandboxRefused(`cannot resolve ${given} (${(e && e.code) || 'no code'}), a module's folder, so it can't be compared with the module's data folder: the module doesn't start -- make it readable, or remove it`);
  });
  return real == null || real === given ? [given] : [real, given];
}

// (every other module's code the runtime knows, each {name, path}: each
// root the manager knows and each --loadModule directory, but this module's
// own code -- by its path, never by a name, which another module's code can
// share; none under off, which decides nothing)
function otherCodeOf(cfg, knownModules) {
  if (cfg.mode === 'off') return [];
  const own = rootSpellings(cfg.modulePath, false);
  const isOwn = (p) => rootSpellings(p, false).some((q) => own.includes(q));
  const out = [];
  for (const k of knownModules) if (!isOwn(k.root)) out.push({name: k.name != null ? k.name : path.basename(k.root), path: path.resolve(k.root)});
  for (const p of [].concat(cfg.options.localModulePath || []).filter((q) => typeof(q) === 'string' && q !== '')) {
    if (!isOwn(p) && !out.some((o) => o.path === path.resolve(p))) out.push({name: path.basename(p), path: path.resolve(p)});
  }
  return out;
}

// A module's /data and /tmp never overlap its own code, either way round:
// under enforce /app stays read-only by every name, so what the load-time
// tree check read is what runs (a root inside its /data could have an
// ancestor renamed and linked away); under audit it is said; in every mode
// an overlapping /tmp is never emptied, which would delete the module's own
// files. Judged first on the planned paths, before anything is made or
// emptied there, and again on the real ones once made (the high reviews of
// #451 and #452): a directory not made yet by its nearest existing
// ancestor's real path -- under --hardened's permission model never above
// the --moduleDataPath grant root, which is answered from the parent's
// recorded real paths, the path as given above it; containment by the
// platform's own rule (a drive letter's case, a drive's root).
function plannedDirs(cfg) {
  return (cfg.session != null) ? moduleData.sessionDirsFor(cfg.options.moduleDataPath, cfg.name, cfg.session)
    : moduleData.dirsFor(cfg.options.moduleDataPath, cfg.name);
}

function realOrPlanned(p, base) {
  const inside = require('./identity').insideHostFor(process.platform);
  let at = path.resolve(p);
  const rest = [];
  for (;;) {
    // (above the grant root, resolved where that can be done -- a link
    // into the module's code there is seen before anything is made; under
    // --hardened's permission model never resolved there, an ancestor it
    // grants nothing on: the path as given, the real one judged again once
    // made)
    const above = !inside(at, base);
    if (above && process.permission != null) return path.resolve(p);
    try { return path.join(realDir(at), ...rest.reverse()); } catch (e) {
      if (above && e != null && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return path.resolve(p);
      if (!above && (e == null || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR'))) throw sandboxRefused(`cannot resolve the module's data directory ${p}: ${e && e.code}`);
    }
    if (path.dirname(at) === at) return path.resolve(p);
    rest.push(path.basename(at));
    at = path.dirname(at);
  }
}

// A known root's spellings -- its real path, and as given -- taken once,
// when the runtime first resolves it, never per spawn (the high review of
// #452, 8). A root realDir can't answer yet, under --hardened say or not
// made yet, counts as given this time and is asked again the next.
const spellingCache = new Map();
function rootSpellings(p, cached = true) {
  const given = path.resolve(p);
  const known = cached ? spellingCache.get(given) : undefined;
  if (known !== undefined) return known;
  let r;
  try { r = realDir(given); } catch (e) { return [given]; }
  const found = r === given ? [given] : [r, given];
  if (cached) spellingCache.set(given, found);
  return found;
}

// (a data or tmp directory, by its real path or the one it will have, in
// one of the install's top-level names the broker never lets a module use
// -- a dot entry, auth.json -- judged by the broker's own rules: refused
// under enforce, said under audit, once each; the final pass, A8)
function installSecretOf(dir, real, install = realDir(path.resolve(INSTALL_DIR)), what = 'data directory') {
  const rules = require('./denied').hostRules();
  const rel = rules.pathMod.relative(install, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${rules.pathMod.sep}`) || rules.pathMod.isAbsolute(rel)) return null;
  const first = rel.split(rules.pathMod.sep)[0];
  // (the same key the broker's check of each call takes)
  // (its own text compared too)
  if (!(first.startsWith('.') || rules.protectKey(first).startsWith('.') || rules.protectKey(first) === rules.protectKey('auth.json'))) return null;
  return `the module's ${what} (${dir}) is under countinghouse's install, in ${first}, whose files are never a module's -- set --moduleDataPath outside it`;
}

// Tests only: a start's walk cut sooner than the stuck-host rule's bound,
// so a server test sees a start refused for a held folder without waiting
// that long (module-loading 49). Read once at load, and only under the test
// suite's own variable, as the broker's delay is (broker.js testDelayMs);
// never above the rule's own bound (lib/module-lifecycle.js IDLE_BOUND_MS),
// so the variable can only cut a walk sooner, which refuses a start.
function testWalkBoundMs(env) {
  if (env.COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG == null) return null;
  const v = env.COUNTINGHOUSE_TEST_WALK_BOUND_MS;
  if (typeof(v) !== 'string' || v === '') return null;
  const n = Number(v);
  return (Number.isInteger(n) && n >= 0) ? Math.min(n, require('../module-lifecycle').IDLE_BOUND_MS) : null;
}
const TEST_WALK_BOUND_MS = testWalkBoundMs(process.env);
// Tests only: whether a module's start holds the folders its walk took
// before going on, and until when, so another start that shares one waits
// past its bound (module-loading 50): the modules named in
// COUNTINGHOUSE_TEST_WALK_HOLD_MODULE (comma-separated), each until the file
// <COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE>/<its name> exists, at most
// COUNTINGHOUSE_TEST_WALK_HOLD_MS (with no release directory, that long).
// Read at each walk, and only under the test suite's own variable: without
// it, never read. It only delays: nothing is granted or skipped.
// -> {ms, release: file or null}, or null
function testWalkHold(env, name) {
  if (env.COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG !== '1') return null;
  const names = env.COUNTINGHOUSE_TEST_WALK_HOLD_MODULE;
  if (typeof(name) !== 'string' || typeof(names) !== 'string' || !names.split(',').includes(name)) return null;
  const v = env.COUNTINGHOUSE_TEST_WALK_HOLD_MS;
  const n = (typeof(v) === 'string' && v !== '') ? Number(v) : NaN;
  if (!(Number.isInteger(n) && n > 0)) return null;
  const dir = env.COUNTINGHOUSE_TEST_WALK_HOLD_RELEASE;
  return {ms: n, release: (typeof(dir) === 'string' && path.isAbsolute(dir)) ? path.join(dir, name) : null};
}
const TEST_HOLD_POLL_MS = 50;

async function createForWorker(cfg) {
  const moduleRoot = realDir(path.resolve(cfg.modulePath));
  // (what refuses the spawn under enforce refuses it under audit with
  // --hardened too: a module's writes to its /data or /tmp reaching code,
  // its own or another module's, the install's secrets, or a file outside
  // through a link, get past what --hardened guards)
  const refusesSpawn = cfg.mode === 'enforce' || (cfg.mode === 'audit' && cfg.options.hardened === true);
  const insideHost = require('./identity').insideHostFor(process.platform);
  // (this module's own code, and every other module's the runtime knows --
  // each --loadModule directory, each module the manager has loaded,
  // supervises or runs per session (cfg.knownModules) -- compared whole, both
  // ways round; and a data directory holding a --modulePath folder. Each
  // spelling, real and as given: a root realDir can't answer, under
  // --hardened say, counts as given. The reviewer's ruling on #452)
  const spellings = (p) => rootSpellings(p, false);
  const flat = (lists) => lists.reduce((a, b) => a.concat(b), []);
  const strings = (v) => [].concat(v || []).filter((p) => typeof(p) === 'string' && p !== '');
  // (cfg.knownModules: [{name, root}], each module the manager knows)
  const knownModules = [].concat(cfg.knownModules || []).filter((k) => k != null && typeof(k.root) === 'string');
  const ownSpellings = spellings(cfg.modulePath);
  const codeRootsHere = flat([ownSpellings].concat(strings(cfg.options.localModulePath).map(rootSpellings), knownModules.map((k) => rootSpellings(k.root))));
  const folders = flat(strings(cfg.options.modulePath).map(spellings));
  const overlapping = new Set();
  const judgeOverlap = (what, dir, real) => {
    const here = [real, path.resolve(dir)];
    if (!here.some((p) => codeRootsHere.some((root) => insideHost(p, root) || insideHost(root, p)) || folders.some((folder) => insideHost(folder, p)))) return;
    const text = `the module's ${what} (${dir}) and its own code overlap -- set --moduleDataPath apart from the module`;
    if (refusesSpawn) throw sandboxRefused(text);
    if (overlapping.has(what)) return;
    overlapping.add(what);
    if (cfg.mode === 'audit') cfg.report('overlap', text);
  };
  // (and the other way round, at every spawn: this module's own code inside,
  // or holding, the data of a module the runtime knows -- one loaded later
  // from inside a running module's /data; the high review of #452, 1. The
  // data under the real --moduleDataPath (cfg.knownDataPath), a validation's
  // own throwaway one notwithstanding; said once under audit)
  const knownDataBase = typeof(cfg.knownDataPath) === 'string' ? cfg.knownDataPath : cfg.options.moduleDataPath;
  // (an overlap found this way round: nothing of this spawn's is adopted as
  // the runtime's own below, in any mode)
  let crossed = false;
  for (const k of knownModules) {
    if (k.name === cfg.name || !moduleData.safeName(k.name)) continue;
    // (its data root, and its /data and /tmp as they really are: an
    // operator's link there is left as it is, its target theirs too)
    let theirs;
    try {
      const planned = moduleData.dirsFor(knownDataBase, k.name);
      theirs = rootSpellings(planned.root).concat(spellings(planned.data), spellings(planned.tmp));
    } catch (e) { continue; }
    if (!ownSpellings.some((own) => theirs.some((data) => insideHost(own, data) || insideHost(data, own)))) continue;
    const text = `the module's own code (${cfg.modulePath}) and ${k.name}'s data overlap -- install it outside any module's data directory`;
    crossed = true;
    if (refusesSpawn) throw sandboxRefused(text);
    if (cfg.mode === 'audit') { cfg.report('overlap', text); break; }
  }
  // (and the declared paths of every other module the runtime knows, that
  // module able to write them -- cfg.knownModules' writable, from main's own
  // reading of each module's declarations, never from anything a worker
  // says: this module's own code inside, or holding, one of them, by its
  // real path or as given, doesn't start, whatever the mode but off. The
  // other order -- this module declaring a path over another's code -- is
  // the namespace's, below: cfg.otherCode)
  if (cfg.mode !== 'off') {
    for (const k of knownModules) {
      // (this module's own code, by its path, never by its name)
      if (!Array.isArray(k.writable) || rootSpellings(k.root, false).some((r) => ownSpellings.includes(r))) continue;
      const held = strings(k.writable).find((w) => rootSpellings(w, false).some((ws) => ownSpellings.some((own) => insideHost(own, ws) || insideHost(ws, own))));
      if (held != null) throw sandboxRefused(`the module's own code (${cfg.modulePath}) and ${held}, which ${k.name} can write, overlap -- install it apart from any folder a module declares writable`);
    }
  }
  let secretSaid = false;
  // (the install's real path, resolved once for this spawn)
  let installReal = null;
  const judgeSecret = (what, dir, real) => {
    if (cfg.mode === 'off') return;
    if (installReal == null) installReal = realDir(path.resolve(INSTALL_DIR));
    const text = installSecretOf(dir, real, installReal, what === '/tmp' ? 'tmp directory' : 'data directory');
    if (text == null) return;
    if (refusesSpawn) throw sandboxRefused(text);
    if (!secretSaid && cfg.mode === 'audit') { secretSaid = true; cfg.report('install-secret', text); }
  };
  // (each root, by the places given: {r, here}; the check below; the
  // modules' folders read once per start)
  let codeFolders = null;
  let knownCode = null;
  const refuseDataRootOverCode = async(roots) => {
    const isOwn = (sp) => sp.some((s) => ownSpellings.includes(s));
    if (codeFolders == null) {
      const listed = (await installedIn(strings(cfg.options.modulePath))).concat(strings(cfg.options.localModulePath));
      codeFolders = (await Promise.all(listed.map(spellingsOf))).filter((sp) => !isOwn(sp));
      // (and every other module's code the runtime knows, from wherever it
      // was loaded: a supervised module's, one loaded at run time)
      const known = (cfg.knownModules || []).filter((k) => k != null && typeof(k.root) === 'string');
      knownCode = (await Promise.all(known.map(async(k) => ({name: k.name != null ? k.name : path.basename(k.root), at: await spellingsOf(k.root)})))).filter((k) => !isOwn(k.at));
    }
    const code = codeFolders;
    const installFolders = flat(strings(cfg.options.modulePath).map(spellings));
    const meets = (sp, here) => sp.some((s) => here.some((h) => insideHost(h, s) || insideHost(s, h)));
    for (const {r, here} of roots) {
      const hit = code.find((f) => meets(f, here));
      const folder = hit != null ? hit[0] : installFolders.find((s) => here.some((h) => insideHost(s, h)));
      if (folder != null) throw sandboxRefused(`the module's data folder (${r}) and ${folder}, where modules are installed, overlap -- set --moduleDataPath apart from --modulePath and every --loadModule directory`);
      const other = knownCode.find((k) => meets(k.at, here));
      if (other != null) throw sandboxRefused(`the module's data folder (${r}) and ${other.at[0]}, the code of module ${other.name}, overlap -- set --moduleDataPath apart from every module's folder`);
    }
  };
  let dirs;
  try {
    // (an unusable name is ensureDirs's to say)
    if (moduleData.safeName(cfg.name)) {
      const planned = plannedDirs(cfg);
      const base = path.resolve(cfg.options.moduleDataPath);
      // (a planned path that can't be resolved refuses under enforce, and
      // under audit with --hardened; otherwise the real one, once made, is
      // judged)
      const plannedReal = (p) => { try { return realOrPlanned(p, base); } catch (e) { if (refusesSpawn) throw e; return null; } };
      const realData = plannedReal(planned.data);
      const realTmp = plannedReal(planned.tmp);
      if (realData != null) judgeOverlap('/data', planned.data, realData);
      if (realTmp != null) judgeOverlap('/tmp', planned.tmp, realTmp);
      // (before anything is made there)
      if (realData != null) judgeSecret('/data', planned.data, realData);
      if (realTmp != null) judgeSecret('/tmp', planned.tmp, realTmp);
      // (its data root -- and a session's own folder under it -- is, holds,
      // or is inside a module's folder installed in a --modulePath folder
      // (one that holds a package.json, loaded or not) or a --loadModule
      // directory, or is, or holds, a --modulePath folder: it doesn't start,
      // in every mode but off, before anything is made there. By its real
      // path or as given. A data root beside the modules in a --modulePath
      // folder is in none of them; this module's own code is judgeOverlap's,
      // above)
      if (cfg.mode !== 'off') {
        const roots = [moduleData.dirsFor(cfg.options.moduleDataPath, cfg.name).root].concat(cfg.session != null ? [moduleData.sessionDirsFor(cfg.options.moduleDataPath, cfg.name, cfg.session).root] : []);
        // (one whose real path can't be read refuses here, in every mode
        // but off, before anything is made: realOrPlanned)
        await refuseDataRootOverCode(roots.map((r) => ({r, here: [realOrPlanned(r, base), path.resolve(r)]})));
      }
    }
    // R1: a session worker's /data and /tmp are its session's partition
    dirs = (cfg.session != null) ? await moduleData.ensureSessionDirs(cfg.options.moduleDataPath, cfg.name, cfg.session)
      : await moduleData.ensureDirs(cfg.options.moduleDataPath, cfg.name);
    // (and the data root, and a session's folder, judged again by their
    // real paths now made, before anything else is done there)
    if (cfg.mode !== 'off') {
      const made = [moduleData.dirsFor(cfg.options.moduleDataPath, cfg.name).root].concat(cfg.session != null ? [moduleData.sessionDirsFor(cfg.options.moduleDataPath, cfg.name, cfg.session).root] : []);
      await refuseDataRootOverCode(made.map((r) => {
        let real = null;
        try { real = realDir(r); } catch (e) { /* not resolvable: judged as given */ }
        return {r, here: real != null ? [real, path.resolve(r)] : [path.resolve(r)]};
      }));
    }
  } catch (e) {
    if (e != null && e.code === 'MODULE_SANDBOX_REFUSED') throw e;
    // Every mode creates it, so a read-only $HOME (systemd ProtectHome, a
    // read-only container root) must say what to do (review I6).
    let where = cfg.options.moduleDataPath;
    try { where = moduleData.dirsFor(cfg.options.moduleDataPath, cfg.name).root; } catch (e2) { /* unsafe name: keep the base */ }
    throw new Error(`cannot create the module data directory ${where}: ${e.message} -- set --moduleDataPath to a writable directory`);
  }
  // (and the real ones, now made: each resolved once. Data under one of the
  // install's top-level dot directories, or its auth.json, whose files are
  // never a module's (the broker's installSecrets): every /data and /tmp
  // operation there would answer EACCES, so the spawn is refused, saying
  // why -- the final pass on the sandbox, A8)
  for (const [what, dir] of [['/data', dirs.data], ['/tmp', dirs.tmp]]) {
    let real;
    try { real = realDir(dir); } catch (e) { throw new Error(`the module's ${what === '/tmp' ? 'tmp' : 'data'} directory ${dir} cannot be resolved: ${e.message}`); }
    judgeOverlap(what, dir, real);
    judgeSecret(what, dir, real);
  }
  // The spawn walk (spec section 3): /tmp emptied in every mode, never
  // through a link; then, when counting, /data and /tmp measured and checked
  // for links that can lead outside.
  // A session worker takes its module's shared quota first (built: its build
  // walk finished; and held by this spawn, so not dropped meanwhile), then
  // empties its /tmp through it (lib/module-manager.js emptySessionTmp gives
  // back what its share counted there): never while a build walks it.
  const sessionQuota = (typeof(cfg.sharedQuota) === 'function' && cfg.mode !== 'off') ? await cfg.sharedQuota() : null;
  // Adopted (lib/data-ownership.js): a data or tmp from before ownership
  // marks, with no entry in its marker, becomes the runtime's own at its
  // first spawn only at the path the runtime would have made it (no link
  // from --moduleDataPath down) and only when the overlap judgement above
  // passed for it, both ways round (A-overlap-rm, the reviewer's ruling).
  // One its marker names as another directory (swapped since) is not.
  const marks = crossed ? null : await ownership.adopt(dirs.root, dirs, cfg.options.moduleDataPath, async (which) => !overlapping.has(`/${which}`));
  // (an overlapping /tmp is never emptied -- it holds module code -- and a
  // session's share of it stays counted: its files are still there; nor one
  // the runtime did not make, said once: emptyTmp)
  const owner = {holder: dirs.root, base: cfg.options.moduleDataPath, marks, say: (text) => { if (typeof(cfg.report) === 'function') cfg.report('unowned', text); }};
  if (overlapping.has('/tmp')) { /* kept */ } else if (typeof(cfg.emptyTmp) === 'function') await cfg.emptyTmp(dirs.tmp, sessionQuota, owner);
  else await spawnWalk.emptyTmp(dirs.tmp, owner);
  let usage = null;
  if (cfg.mode !== 'off') {
    usage = await spawnWalk.measure([[dirs.data, '/data'], [dirs.tmp, '/tmp']], {maxListed: 10});
    if (usage.links.length > 0) {
      const text = 'links that could lead outside the module\'s data (a symlink with an absolute target, or a hard link ' +
        `with a name outside /data and /tmp): ${usage.links.map((l) => moduleText(l, 200)).join(', ')}${usage.moreLinks > 0 ? ` and ${usage.moreLinks} more` : ''}` +
        ` -- remove or replace them under ${dirs.root}, then POST /restart-module`;
      // (under audit with --hardened too: the broker judges a write by its
      // name, inside /data, and through a hard link it lands on the file
      // outside)
      if (refusesSpawn) throw sandboxRefused(text);
      cfg.report('links', text);
    }
  }
  // Everything that can fail comes before the bridge, which holds open ports.
  const installDir = realDir(INSTALL_DIR);
  // from the install as countinghouse runs from it, not its real path: the
  // worker loads its own files and looks up its dependencies by that
  // spelling, so each root is listed under it and under its real path (#272:
  // on Windows an 8.3 short name, C:\Users\RUNNER~1\...)
  const codeRoots = require('./identity').codeRootsFor(path.resolve(INSTALL_DIR), require('../hardened-realpaths').realpathSync, moduleRootsOf(cfg.options).concat([moduleRoot]));
  // (and the install's real spellings, for the worker's stack names: C-lows)
  const installSpellings = require('./identity').installSpellingsFor(path.resolve(INSTALL_DIR), require('../hardened-realpaths').realpathSync);
  // (postman-request's own closure: the roots of the lockdown's one late
  // load under audit, lib/module-lockdown.js; none other)
  const lateRoots = cfg.mode === 'audit' ? require('./identity').lateRootsFor(path.resolve(INSTALL_DIR), require('../hardened-realpaths').realpathSync, moduleRootsOf(cfg.options).concat([moduleRoot]), fs) : [];
  const namespace = createNamespace({moduleRoot: moduleRoot, dataDir: dirs.data, tmpDir: dirs.tmp, mode: cfg.mode,
    declared: cfg.declared || [], protectedPaths: protectedPaths(cfg.options), protectedLinks: protectedLinks(cfg.options), otherCode: otherCodeOf(cfg, knownModules),
    hardened: cfg.options.hardened === true});
  // (the walk that pins the folders on the way to a read-only root reads
  // them while no broker over them changes any: shared, the locks of the
  // registered roots that overlap this spawn's declared folders, as given
  // and real; root-locks.js)
  // Each folder also by its real path, placed (under --hardened, the
  // parent's; one not there yet by the folder it will be made in:
  // root-locks.js placedReal), so a folder reached through a link takes the
  // lock of the one it leads to.
  // The spawn's folders are registered before the walk (dropped after it;
  // the broker registers its own): a folder another worker shares is then
  // live, and the walk waits for the calls that worker counted there while
  // it was alone, with none counted after -- and for a call still running
  // of a worker that ended, its own module's earlier one included, whose
  // broker stays registered until it returns (root-locks.js). The wait is
  // bounded: an operation stuck in the host would otherwise keep the module
  // from ever starting again. The walk's bound is its own, the stuck-host
  // rule's (lib/module-lifecycle.js IDLE_BOUND_MS; cfg.walkBoundMs, a
  // test's), from when the walk begins: nothing before it -- the
  // lifecycle's wait for the ended broker, a large /data measured -- spends
  // it, so no module can leave the walk none to wait with. A free lock is
  // still taken when it has passed: only a wait is cut, and the keys after
  // the one it was cut at are each taken if they need no wait. Past it,
  // under audit the start goes on, under enforce it is refused,
  // MODULE_START_WAITING (retryable: a module's load or restart is tried
  // again after the supervisor's backoff, never counted toward its
  // suspension; a session's worker or a validate is its caller's to retry),
  // saying which in the operator's log: when an ended worker's
  // call is what it waited for, naming the declared folder (the module's
  // own text, cleaned). (Every declared folder registers here, those the
  // walk then refuses included: that adds only waiting, never a missed
  // turn, and lasts only the walk.)
  const locks = sharedRootLocks();
  const {placedReal} = require('./root-locks');
  const spawnRoots = [];
  const spawnPaths = [];
  for (const d of cfg.declared || []) {
    if (d == null || typeof(d.path) !== 'string' || d.path === '') continue;
    const placed = placedReal(d.path);
    spawnRoots.push({real: placed, host: d.path, placed: path.resolve(d.path), writable: d.access === 'rw'});
    spawnPaths.push(d.path, path.resolve(d.path), placed);
  }
  // (the declared folder a key was cut at, as the module wrote it, by any
  // of its spellings: the one that is the key, else the nearest -- the
  // deepest holding it, or failing one, the shortest inside it)
  const declaredAt = (key) => {
    let holding = null;
    let inside = null;
    for (const s of spawnRoots) {
      for (const p of [s.real, s.host, s.placed]) {
        if (typeof(p) !== 'string' || p === '') continue;
        const folded = locks.paths.fold(p);
        if (folded === key) return s.host;
        if (!locks.paths.overlap(folded, key)) continue;
        if (folded.length < key.length) {
          if (holding == null || folded.length > holding.at) holding = {host: s.host, at: folded.length};
        } else if (inside == null || folded.length < inside.at) {
          inside = {host: s.host, at: folded.length};
        }
      }
    }
    return holding != null ? holding.host : (inside != null ? inside.host : '');
  };
  const dropSpawn = locks.register(spawnRoots);
  try {
    const {IDLE_BOUND_MS} = require('../module-lifecycle');
    // (the test suite's shorter bound only under enforce, where a cut walk
    // refuses the start: under audit it would let a start go on sooner)
    const walkBound = (typeof(cfg.walkBoundMs) === 'number') ? cfg.walkBoundMs
      : (TEST_WALK_BOUND_MS != null && cfg.mode === 'enforce') ? TEST_WALK_BOUND_MS : IDLE_BOUND_MS;
    const bound = new AbortController();
    // (a timer, even of 0: the takes of free locks settle first)
    const timer = setTimeout(() => bound.abort(), walkBound);
    if (typeof(timer.unref) === 'function') timer.unref();
    const wanted = locks.keysOver(spawnPaths);
    let walked;
    try {
      walked = await locks.acquire(wanted, null, bound.signal);
    } finally { clearTimeout(timer); }
    try {
      const hold = walked.cut ? null : testWalkHold(process.env, cfg.name);
      if (hold != null) {
        require('../logger').I(hold.release != null
          ? `test hook: ${cfg.name}'s walk holds its folders until ${hold.release} exists, at most ${hold.ms} ms`
          : `test hook: ${cfg.name}'s walk holds its folders ${hold.ms} ms`);
        const end = Date.now() + hold.ms;
        while (Date.now() < end && !(hold.release != null && fs.existsSync(hold.release))) {
          await new Promise((res) => setTimeout(res, hold.release != null ? Math.min(TEST_HOLD_POLL_MS, end - Date.now()) : end - Date.now()));
        }
      }
      if (walked.cut) {
        const log = (typeof(cfg.log) === 'function') ? cfg.log : (line) => require('../logger').E(new Error(line));
        const refused = cfg.mode === 'enforce';
        const tail = STARTS_REFUSED + (cfg.retried === true ? STARTS_RETRIED : '');
        log(locks.endedOver(walked.cutAt)
          ? `file broker: ${cfg.name}: an ended worker that shares ${moduleText(declaredAt(walked.cutAt), 200)} still has a call running, past the start's ${walkBound / 1000} s bound; ${refused ? tail : 'the module starts without waiting longer, and its calls there wait for it'}`
          : `file broker: ${cfg.name}: an operation still under way in a folder it shares with another worker outlasted the start's ${walkBound / 1000} s bound; ${refused ? tail : 'the module starts without waiting longer'}`);
        if (refused) throw startWaiting();
      }
      await namespace.prepare();
    } finally {
      locks.release(walked);
    }
  } finally {
    dropSpawn();
  }
  namespace.refused.forEach((r) => cfg.report('refused', `${r.path} (${r.reason})`));
  // (a read-only folder declared inside one the module can write, not there
  // yet or whose path can't be checked: kept read-only, never dropped; under
  // enforce the spawn is refused, saying why, under audit it is said)
  if (namespace.refusedAtStart.length > 0) {
    // (under audit with --hardened too: under audit the module could still
    // reach such a folder through a link of its own)
    if (refusesSpawn) throw sandboxRefused(namespace.refusedAtStart.map((r) => `the declared folder ${r.path} ${r.reason}`).join('; '));
    namespace.refusedAtStart.forEach((r) => cfg.report('declared', moduleText(`${r.path} (${r.reason}; refused under enforce)`)));
  }
  if (cfg.mode === 'audit') namespace.ownCodeWritable.forEach((p) => cfg.report('declared', `${p} (a writable path over the module's own code: refused under enforce)`));
  const key = `${cfg.name}#${++spawned}`;
  const sched = sharedScheduler();
  // One pool for /data and /tmp, counted from what the walk measured; not
  // counted under off.
  // R1: a session worker shares its module's (cfg.sharedQuota, all its
  // partitions together; lib/module-manager.js sessionQuota)
  const quota = (typeof(cfg.sharedQuota) === 'function') ? (usage == null ? null : sessionQuota)
    : (usage == null || cfg.limits == null) ? null : new Quota({maxBytes: cfg.limits.diskMb * 1024 * 1024,
      maxEntries: cfg.limits.diskEntries, enforce: cfg.mode === 'enforce', report: cfg.report, bytes: usage.bytes, entries: usage.entries});
  const broker = new FsBroker({name: cfg.name, mode: cfg.mode, namespace: namespace, cwd: '/app', report: cfg.report, rootLocks: locks,
    // the Redis socket --redisUrl names, as given and by the path it
    // resolves to, worked out again at each question (a Redis that restarts
    // makes its socket anew): what the worker's connect to a Unix socket
    // path is compared with (connectTarget)
    deniedSockets: () => require('../module-sandbox-config').deniedEndpoints(cfg.options != null ? cfg.options.redisUrl : null, null).socketPaths,
    // (the server's --hardened, from its own options, as each spawn passes
    // them: the broker's answer to a write it can't check, under audit)
    hardened: cfg.options != null && cfg.options.hardened === true,
    // (its /data ends with the worker: a session's, or a validation's, cfg.dataEnds)
    dataEnds: cfg.session != null || cfg.dataEnds === true,
    schedule: (fn) => sched.submit(key, fn), quota: quota, denied: cfg.mode === 'off' ? null : deniedSet(),
    // the names every live worker in this process held at its spawn
    // (pin-registry.js)
    pinRegistry: require('./pin-registry').sharedPinRegistry(),
    // the module's own package.json (its countinghouse.calls are its
    // declarations) and the pin records' directory (cfg.pinsDir,
    // lib/manifest-pins.js): no write the broker sees reaches them, under
    // audit too; the routes it does not see are the pin's to record
    ownManifest: cfg.mode === 'off' ? null : new DeniedSet([path.join(moduleRoot, 'package.json')]),
    pinsDir: cfg.mode === 'off' ? null : (cfg.pinsDir || null),
    // every protected path but the install (every module's code and data,
    // the local store, the auth and device config, the policy, the remote
    // credentials file, ch-local's
    // home), every path in each refused but the module's own base roots, and
    // each and the directories above it to renames (#253's follow-up). The
    // install is countinghouse's public code: reading it gives nothing away,
    // and in a checkout it is the whole repository a module may be pointed
    // at; it can't be declared (protectedPaths), under ch-local it is inside
    // the home, and writes to it are the audit-writes rule's
    deniedTrees: cfg.mode === 'off' ? null : deniedTreesFor(cfg.options),
    // the install's top-level dot entries and auth.json (#260's review)
    installSecrets: cfg.mode === 'off' ? null : path.resolve(INSTALL_DIR)});
  // (a bridge that can't be made: the broker's roots unregistered, never
  // held for a broker no worker reaches)
  let bridge;
  try {
    bridge = createBridge({broker: broker, scheduler: sched, key: key});
  } catch (e) {
    broker.unregisterRoots();
    throw e;
  }
  return {broker, bridge, namespace, dirs, moduleRoot, installDir, codeRoots, lateRoots, installSpellings,
    usage: usage == null ? null : {bytes: usage.bytes, entries: usage.entries}};
}

module.exports = {testWalkBoundMs, testWalkHold, rootSpellings, createForWorker, protectedPaths, protectedLinks, serverLinkPlaces, pathsWalked, settingsHomeOf, sharedScheduler, sharedRootLocks, deniedSet, realDir, moduleRootsOf, installSecretOf, INSTALL_DIR};
