'use strict';
// Main thread: everything the module sandbox decides before a module's worker
// starts -- whether enforce refuses it, its effective permissions, the
// Worker's env and heap limit, and the lockdown config the worker receives on
// set-options (lib/module-lockdown.js). Re-reads package.json and the policy
// file on every call, so an edit takes effect on module restart.
const fs   = require('fs');
const path = require('path');

const modulePermissions = require('./module-permissions');
const modulePolicy      = require('./module-policy');
const moduleTreeCheck   = require('./module-tree-check');


// A module worker's young generation and stack, under audit and enforce
// (the review of #186), so its memory is bounded in all its parts, not the
// old generation alone. The young generation is a quarter of the heap, 8 to
// 64 MB (a 256 MB heap: 64); the stack is Node's default for a worker,
// 4 MB, stated so a change in Node does not move it. Under off a worker gets
// none: off decides nothing.
const youngFor = (heapMb) => Math.max(8, Math.min(64, Math.floor(heapMb / 4)));
const STACK_MB = 4;

function readPackage(modulePath) {
  try {
    return {pkg: JSON.parse(fs.readFileSync(path.join(modulePath, 'package.json'), 'utf8')), error: null};
  } catch (e) {
    return {pkg: null, error: `package.json could not be read: ${e.message}`};
  }
}

// The Redis endpoint a worker may not connect to (R2-1, the always-denied
// set): the host and port of --redisUrl, or its socket path, read as every
// reader reads it (lib/redis-url.js deniedTargetOf): a bare path, and the
// unix: and redis+unix: forms the start refuses, their path decoded, so a
// refused form is denied too. What isn't a Redis URL denies nothing (the
// start refuses it).
// A host given by a name also denies the addresses the main thread resolved
// it to (resolveDenied, #207): the worker's handle guards block an address,
// never a name, so a module that resolves the name itself and connects to
// the address is refused there.
const hostOf = (u) => u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
const deniedTargetOf = (redisUrl) => require('./redis-url').deniedTargetOf(redisUrl);
// The path a socket's path resolves to, or null: the kernel's real path when it exists. Before it does -- a Redis that
// makes its socket, or its own folder (systemd's RuntimeDirectory), after the start -- a link at the path is followed
// (readlink; a relative target from what its folder resolves to, as the kernel climbs a '..' from the folder's real
// path) and a missing name taken with what its folder resolves to, each step one of hops;
// a loop, or more steps than hops, leads nowhere (null: the path as given is denied alone).
const SOCKET_LINK_HOPS = 40;
function resolvedSocketPath(p, hops) {
  try { return fs.realpathSync.native(p); } catch (e) { /* missing, or a link to what is missing: below */ }
  if (hops <= 0) return null;
  let target = null;
  try { target = fs.readlinkSync(p); } catch (e) { target = null; }
  if (target != null) {
    if (path.isAbsolute(target)) return resolvedSocketPath(target, hops - 1);
    const from = resolvedSocketPath(path.dirname(p), hops - 1);
    // (joined as written: the kernel, or the steps below, take its '..' from that real folder)
    return from == null ? null : resolvedSocketPath(`${from}${path.sep}${target}`, hops - 1);
  }
  const folder = path.dirname(p);
  if (folder === p) return null;
  const up = resolvedSocketPath(folder, hops - 1);
  return up == null ? null : path.join(up, path.basename(p));
}

function deniedEndpoints(redisUrl, resolved = cachedFor(redisUrl)) {
  const out = {endpoints: [], socketPaths: []};
  const target = deniedTargetOf(redisUrl);
  if (target == null) return out;
  if (target.socket != null) {
    out.socketPaths.push(target.socket);
    // (and by the path it resolves to, the kernel's: the worker compares paths as written, so a socket configured
    // through a link -- a /var/run/... that is /run/... -- was reached by the path it resolves to; resolvedSocketPath
    // takes it before the socket exists too. Any other path to the same socket -- a link the system has or a module
    // makes, a /proc/self/root/... spelling, a hard link -- the main thread answers at each connect, by what the kernel
    // reaches: lib/fs-broker/broker.js connectTarget)
    const real = resolvedSocketPath(target.socket, SOCKET_LINK_HOPS);
    if (real != null && real !== target.socket) out.socketPaths.push(real);
    return out;
  }
  const u = target.url;
  const host = hostOf(u);
  const port = u.port !== '' ? parseInt(u.port) : 6379;
  if (host !== '') out.endpoints.push({host: host, port: port});
  for (const address of (resolved != null && Array.isArray(resolved.addresses) ? resolved.addresses : [])) {
    if (address !== host) out.endpoints.push({host: address, port: port});
  }
  return out;
}

// --redisUrl's host name, resolved within timeoutMs, by the system's
// resolver (lookup: dns.lookup's shape, all: true, which reads /etc/hosts)
// and by DNS itself (resolve4, resolve6: other servers, other answers), the
// addresses of all three together: a module may ask either. -> {addresses,
// problem} (problem: the first error's code, or TIMEOUT, when none
// answered; null when one did, or nothing needs resolving: a literal
// address, a socket path). Never rejects. A name with more addresses than
// any answer lists (round robin) is the residual the docs say.
const RESOLVE_MS = 5000;
function resolveDenied(redisUrl, opts = {}) {
  const dns = require('dns');
  const lookup = opts.lookup || dns.lookup;
  const resolve4 = opts.resolve4 || (opts.lookup != null ? null : dns.resolve4);
  const resolve6 = opts.resolve6 || (opts.lookup != null ? null : dns.resolve6);
  const timeoutMs = opts.timeoutMs || RESOLVE_MS;
  const target = deniedTargetOf(redisUrl);
  if (target == null || target.socket != null) return Promise.resolve({addresses: [], problem: null});
  const host = hostOf(target.url);
  if (host === '' || require('net').isIP(host) !== 0) return Promise.resolve({addresses: [], problem: null});
  // one source: its addresses, or {problem}; never rejects, bounded
  const ask = (fn, args, read) => new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish({problem: 'TIMEOUT'}), timeoutMs);
    if (typeof(timer.unref) === 'function') timer.unref();
    try {
      fn(...args, (err, answer) => finish(err != null ? {problem: String(err.code || 'ERROR')} : {addresses: read(answer)}));
    } catch (err) {
      finish({problem: String(err.code || 'ERROR')});
    }
  });
  const sources = [ask(lookup, [host, {all: true, verbatim: true}], (list) => (Array.isArray(list) ? list.map((a) => (a != null ? a.address : null)) : []))];
  if (typeof(resolve4) === 'function') sources.push(ask(resolve4, [host], (list) => (Array.isArray(list) ? list : [])));
  if (typeof(resolve6) === 'function') sources.push(ask(resolve6, [host], (list) => (Array.isArray(list) ? list : [])));
  return Promise.all(sources).then((answers) => {
    const addresses = [];
    let answered = false;
    for (const a of answers) {
      if (a.addresses == null) continue;
      answered = true;
      for (const address of a.addresses) if (typeof(address) === 'string' && !addresses.includes(address)) addresses.push(address);
    }
    const failed = answers.find((a) => a.problem != null);
    return {addresses: addresses, problem: answered ? null : (failed != null ? failed.problem : 'ERROR')};
  });
}

// The last resolution, for the workers started after it. Resolved before the
// first module loads (framework.js), then every REFRESH_MS: a worker holds
// the addresses of its start (a name moved to another address meanwhile is
// caught again only by the name check, until the network broker).
const REFRESH_MS = 5 * 60 * 1000;
// (the modules whose unapproved declarations were already said)
const warnedUnapproved = new Set();
let cache = null;   // {url, addresses, problem}
let refreshing = null;
const listeners = [];
// at most this many addresses known for the name (a resolver that answers
// with hundreds is not followed further; said once)
const ADDRESSES_MAX = 64;
const cachedFor = (redisUrl) => (cache != null && cache.url === redisUrl ? cache : null);
// fn({addresses, port}) on every refresh that adds an address, with the new
// ones only (the tests'; the workers are told by trackWorker's set)
function onDeniedChange(fn) { if (typeof(fn) === 'function') listeners.push(fn); }
const portOf = (redisUrl) => {
  const target = deniedTargetOf(redisUrl);
  return target != null && target.url != null && target.url.port !== '' ? parseInt(target.url.port) : 6379;
};
// Every worker a lockdown was installed in (a module's and a validation's),
// from its set-options on: told the addresses known now at once (one built
// before a refresh is caught up), every later refresh's new ones, and
// forgotten when it ends (the security review of #227).
const tracked = new Set();
let trackedUrl = null;
const tell = (wm, addresses, port) => {
  try { wm.sendMessageToWorker({command: 'denied-addresses', addresses: addresses, port: port}); } catch (e) { tracked.delete(wm); }
};
function trackWorker(wm, worker, redisUrl) {
  if (wm == null || typeof(wm.sendMessageToWorker) !== 'function') return;
  trackedUrl = redisUrl;
  tracked.add(wm);
  if (worker != null && typeof(worker.once) === 'function') worker.once('exit', () => tracked.delete(wm));
  const known = cachedFor(redisUrl);
  if (known != null && known.addresses.length > 0) tell(wm, known.addresses.slice(), portOf(redisUrl));
}
async function refreshDenied(redisUrl, opts) {
  const r = await resolveDenied(redisUrl, opts);
  // the addresses known before are kept (a worker never forgets one): what
  // resolves now is added
  const before = cachedFor(redisUrl);
  const known = before != null ? before.addresses.slice() : [];
  const fresh = r.addresses.filter((a) => !known.includes(a));
  const added = fresh.slice(0, Math.max(0, ADDRESSES_MAX - known.length));
  if (added.length < fresh.length) {
    try { require('./logger').W(`module sandbox: the Redis host name resolves to more than ${ADDRESSES_MAX} addresses; the first ${ADDRESSES_MAX} are denied to workers by address, the rest by name only`); } catch (e) { /* not serving */ }
  }
  cache = {url: redisUrl, addresses: known.concat(added), problem: r.problem};
  // said when it changes, not on every refresh
  const LOG = (() => { try { return require('./logger'); } catch (e) { return null; } })();
  const was = before != null ? before.problem : null;
  try {
    if (r.problem != null && r.problem !== was) LOG.W(`module sandbox: the Redis host name could not be resolved (${r.problem}); workers are denied it by name${cache.addresses.length > 0 ? ' and the addresses resolved before' : ' only'}`);
    if (added.length > 0 && (before != null || r.problem == null)) LOG.I(`module sandbox: the Redis host name's addresses denied to workers: ${cache.addresses.length}${before != null ? ` (${added.length} new)` : ''}`);
    else if (r.problem == null && was != null) LOG.I('module sandbox: the Redis host name resolves again');
  } catch (e) { /* not serving */ }
  if (added.length > 0 && before != null) {
    const port = portOf(redisUrl);
    if (trackedUrl === redisUrl) for (const wm of tracked) tell(wm, added.slice(), port);
    for (const fn of listeners) { try { fn({addresses: added.slice(), port: port}); } catch (e) { /* the next refresh tells it again */ } }
  }
  if (refreshing == null) {
    refreshing = setInterval(() => { refreshDenied(redisUrl, opts).catch(() => {}); }, REFRESH_MS);
    if (typeof(refreshing.unref) === 'function') refreshing.unref();
  }
  return cache;
}

// What the lockdown refuses under audit when --hardened is on, by its rule
// (lib/module-lockdown.js HARDENED_RULES, which this matches: sandbox 82),
// and a vm code cache, which it drops: for the main thread's line, which
// says a violation was blocked or allowed. -> whether this one was refused
const HARDENED_RULES = Object.freeze(['builtin', 'native', 'process.binding', 'process._linkedBinding', 'descriptor', 'report',
  'compile-cache', 'module.register', 'module.registerHooks', 'process.kill', 'process._kill', 'listen-path']);
// What a module's worker refuses under audit as under enforce, by its report:
// lib/sandbox-refusal.js's lists (the ones the lockdown refuses by), and a
// call to set an uncaught-exception capture callback (lib/lean-worker.js).
// The main thread logs these as blocked.
const auditLists = require('./sandbox-refusal');
const AUDIT_REFUSED_BUILTINS = new Set([...auditLists.REFUSED_IN_AUDIT, ...auditLists.NOT_FOUND_IN_AUDIT, ...(auditLists.REPL_LOADS_DOMAIN ? ['repl'] : [])]);
function refusedInAudit(rule, target) {
  if (rule === 'process.uncaught') return true;
  return rule === 'builtin' && AUDIT_REFUSED_BUILTINS.has(target);
}

function refusedUnderHardened(rule, target) {
  return HARDENED_RULES.includes(rule) || (rule === 'vm' && target === 'cachedData');
}

// opts: {mode: 'off'|'audit'|'enforce', modulePolicy: file|null, serverEnv: object, redisUrl: string|null,
//   credentialNames: Set|undefined (M3: the names a credentials allowance reads, never copied from serverEnv),
//   hardened: true under --hardened (the lockdown then refuses under audit the routes past the file broker it lists, HARDENED_RULES)}
function build(modulePath, name, opts) {
  if (opts.mode === 'off') return null;

  const moduleRoot = fs.realpathSync.native(path.resolve(modulePath));
  const read = readPackage(moduleRoot);
  const parsed = modulePermissions.parseDeclaration(read.pkg);
  let policy = modulePolicy.EMPTY;
  const notes = [];
  // (a configured policy that can't be used refuses the spawn)
  if (opts.modulePolicy != null) {
    try {
      policy = modulePolicy.load(opts.modulePolicy);
    } catch (e) {
      if (e == null || typeof(e.unusable) !== 'string') throw e;
      throw Object.assign(new Error(`the --modulePolicy file ${opts.modulePolicy} ${e.unusable}`), {code: 'MODULE_POLICY_UNUSABLE'});
    }
  }

  const tree = moduleTreeCheck.checkTree(moduleRoot);
  // (a directory link, refused under enforce, said under audit: the _stat
  // PR, the reviewer's ruling)
  const linkProblems = tree.dirLinks.map((rel) => `${name} holds a directory link at ${rel}; links aren't allowed under --moduleSandbox enforce`)
    .concat(tree.brokenLinks.map((rel) => `${name} holds a link at ${rel} that doesn't resolve, which could become a directory link; not allowed under --moduleSandbox enforce`))
    .concat(tree.manifestLinks.map((rel) => `${name} holds a linked package.json at ${rel}; not allowed under --moduleSandbox enforce`))
    .concat(tree.outsideMains.map((rel) => `${name}: ${rel}'s "main" leads outside the module; not allowed under --moduleSandbox enforce`))
    .concat((tree.duplicateKeys || []).map((at) => `${name}: ${at} is written twice; not allowed under --moduleSandbox enforce`))
    .concat((tree.escapedKeys || []).map((at) => `${name}: ${at} is written with an escape; not allowed under --moduleSandbox enforce`))
    .concat((tree.notUtf8 || []).map((rel) => `${name}: ${rel} is not valid UTF-8; not allowed under --moduleSandbox enforce`));
  const problems = [].concat(read.error != null ? [read.error] : [], parsed.problems, tree.problems, linkProblems);

  // The verified package.json name; the request's name has already been
  // checked against it (lib/module-manager.js nameMismatch).
  const key = (read.pkg != null && typeof(read.pkg.name) === 'string') ? read.pkg.name : name;
  const entry = policy.modules[key] != null ? policy.modules[key] : null;
  const eff = modulePermissions.narrow(parsed.declared, entry, policy.limits, opts.mode);
  const env = modulePermissions.resolveEnv(eff.envNames, eff.envOverrides, opts.serverEnv, opts.credentialNames);
  // A declared COUNTINGHOUSE_* name is left out and the load says so.
  modulePermissions.deniedEnvNames(eff.envNames).forEach((name) => notes.push(`env ${name} denied: COUNTINGHOUSE_* is never handed to a module`));
  // So is a name Node reads itself, approved or not.
  modulePermissions.nodeReadEnvNames(parsed.declared.env).forEach((name) => notes.push(`env ${name} denied: Node reads it itself, so it is never handed to a module`));
  // So is a name a credentials allowance reads (M3), unless the policy sets
  // the module's own value for it.
  modulePermissions.credentialDeniedNames(eff.envNames, eff.envOverrides, opts.credentialNames).forEach((name) =>
    notes.push(`env ${name} denied: a credentials allowance reads it; only a value --modulePolicy sets for this module is given`));

  const summary = {fs: eff.fs, net: eff.net, env: Object.keys(env), limits: eff.limits};
  // (under enforce, what a module declares and the policy doesn't approve
  // is withheld: the warning names each such declaration -- not a name that
  // is never handed over, approved or not -- and the way out. The load says
  // it once per module (warnOnce); a validation never uses that once up.)
  let warning = null;
  if (opts.mode === 'enforce') {
    const never = new Set([...modulePermissions.deniedEnvNames(parsed.declared.env), ...modulePermissions.nodeReadEnvNames(parsed.declared.env),
      ...modulePermissions.credentialDeniedNames(parsed.declared.env, {}, opts.credentialNames)]);
    // (a declaration with any grant under it -- a narrower path, a host under
    // a declared wildcard -- is approved: a deliberate narrowing is never
    // warned about)
    const under = (grant, declared) => grant === declared || grant.startsWith(declared.endsWith('/') ? declared : `${declared}/`);
    const withheld = [
      ...parsed.declared.fs.filter((d) => !eff.fs.some((g) => under(g.path, d.path))).map((d) => `files under ${d.path}`),
      ...parsed.declared.net.filter((d) => !eff.net.some((g) => g.host === d.host || modulePermissions.hostMatches(d.host, g.host))).map((d) => `the host ${d.host}`),
      ...parsed.declared.env.filter((n) => !never.has(n) && !eff.envNames.includes(n)).map((n) => `the env var ${n}`)];
    if (withheld.length > 0 && entry == null) {
      warning = `module sandbox: ${key} declares ${withheld.join(', ')} but --modulePolicy approves none of it, so under --moduleSandbox enforce the module doesn't get them; if it should, add an entry for ${key} to the --modulePolicy file ("approve": "as-declared"), or start with --moduleSandbox audit`;
    } else if (withheld.length > 0) {
      warning = `module sandbox: ${key} declares ${withheld.join(', ')} but its --modulePolicy entry doesn't approve it, so under --moduleSandbox enforce the module doesn't get it; if it should, add it to ${key}'s entry in the --modulePolicy file, or start with --moduleSandbox audit`;
    }
  }
  return {
    warning,
    refusal: problems.length > 0 ? problems.join('; ') : null,
    notes: notes.concat(eff.ignored, tree.warnings.map((w) => `warning: ${w}`)),
    workerOptions: {env: env, resourceLimits: {maxOldGenerationSizeMb: eff.limits.heapMb,
      maxYoungGenerationSizeMb: youngFor(eff.limits.heapMb), stackSizeMb: STACK_MB}},
    fs: eff.fs,
    // declaresNet: what the module declares, before a policy narrows it: the
    // worker warms postman-request on it (#425's final review), so a policy
    // that grants none under audit still finds the library loaded
    lockdown: {mode: opts.mode, hardened: opts.hardened === true, moduleName: name, moduleRoot: moduleRoot, net: eff.net,
      declaresNet: parsed.declared.net.length > 0, denied: deniedEndpoints(opts.redisUrl)},
    limits: eff.limits,
    logLine: `module sandbox: ${name} effective permissions ${JSON.stringify(summary)}`
  };
}

// -> true the first time a warning is asked for, false after: keyed on its
// text, so a load says it once, a validation never, and a set still withheld
// after the policy changed is said again
const warnOnce = (key) => {
  if (warnedUnapproved.has(key)) return false;
  warnedUnapproved.add(key);
  return true;
};

module.exports = {HARDENED_RULES, refusedUnderHardened, refusedInAudit, build, warnOnce, deniedEndpoints, resolvedSocketPath: (p) => resolvedSocketPath(p, SOCKET_LINK_HOPS), resolveDenied, refreshDenied, onDeniedChange, trackWorker,
  resetForTests: () => { warnedUnapproved.clear(); cache = null; listeners.length = 0; tracked.clear(); trackedUrl = null; if (refreshing != null) clearInterval(refreshing); refreshing = null; }};
