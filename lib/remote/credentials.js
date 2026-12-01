'use strict';
// RC1-min, spec section 3: a module cannot choose where a credential goes.
// The declaration names the variable it would like; the operator's
// --remoteCredentials file says where each variable may be sent, by exact
// origin. A variable is read only where both agree, and only here, on the
// main thread.
//
// M3 (module-level configuration, #413 sections 6.4 and 6.5): version 2 of
// the file binds a credential to one module:
//   {"version": 2, "modules": {"<package>": {"<origin>": {"<VARIABLE>": "COUNTINGHOUSE_CREDENTIAL_<n>"}}}}
// The value is read from the slot, an environment name with the prefix the
// runtime never hands to a module's worker (lib/module-permissions.js), so
// the file cannot make the runtime send any other variable of its
// environment (its identity secret, say) anywhere. The start's file fixes
// each slot to its (module, origin, variable) for the life of the runtime:
// a later entry (a module loaded in place, M4) may only repeat one.
// Version 1 ({"<origin>": ["VARIABLE", ...]}, process-wide) keeps its
// meaning, and is still the only form of a pack's own file.
const fs = require('fs');
const {plainHost, VARIABLE, isToolName, TOOLS_MAX, TOKEN, HOP_BY_HOP, TRANSPORT_OWN, URL_MAX, HEADERS_MAX, HEADER_NAME_MAX, HEADER_VALUE_MAX} = require('./declaration');
const {isLoopbackHost} = require('../loopback-names');

const loopbackHost = (hostname) => isLoopbackHost(plainHost(hostname));

const SLOT = /^COUNTINGHOUSE_CREDENTIAL_[1-9][0-9]{0,3}$/;
// npm's package name grammar (lower case; a scope; no leading . or _),
// at most 214 characters.
const PACKAGE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const isPackage = (name) => typeof(name) === 'string' && name.length <= 214 && PACKAGE.test(name);

const isObject = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);

// A variable every process needs and that holds no secret is no credential:
// a version 2 binding of one is an operator's error, refused, since every
// name a binding reads is denied to every worker (namesReadFrom) and
// denying these would break every module (#422's review).
const NOT_A_CREDENTIAL = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TEMP', 'TMP']);
const notACredential = (name) => NOT_A_CREDENTIAL.has(name) || name.startsWith('LC_');

// An origin as an allowance names one: scheme, host and port exactly (no
// path, no wildcard), https, or http to a loopback host (the tests' local
// server, which the declaration allows only under --debug). -> null, or
// why not.
function originProblem(origin) {
  let u = null;
  try { u = new URL(origin); } catch (e) { return `${JSON.stringify(origin)} is not an origin`; }
  if (u.origin !== origin || origin.includes('*')) return `${JSON.stringify(origin)} is not an origin (scheme, host and port only, no wildcard)`;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopbackHost(u.hostname))) {
    return `${JSON.stringify(origin)} must be https (http only to a loopback host)`;
  }
  return null;
}

// Version 1: -> Map<origin, Set<variable>>.
function parseV1(parsed, fail) {
  if (!isObject(parsed)) fail('must be an object of origin -> [variable names]');
  const allowance = new Map();
  for (const [origin, variables] of Object.entries(parsed)) {
    const problem = originProblem(origin);
    if (problem != null) fail(problem);
    if (!Array.isArray(variables) || variables.some((v) => typeof(v) !== 'string' || !VARIABLE.test(v))) {
      fail(`${JSON.stringify(origin)} must list environment variable names`);
    }
    allowance.set(origin, new Set(variables));
  }
  return allowance;
}

// One module's entry, {"<origin>": {"<VARIABLE>": <binding>}} (a binding: parseBinding's) -> Map(origin -> Map(variable
// -> {slot, url, headers, tools})). `at` names the entry in a problem; a value is never named (a slot is an environment
// name, not a value).
function parseEntry(entry, at, fail) {
  if (!isObject(entry)) fail(`${at} must be an object of origin -> {variable: slot}`);
  const out = new Map();
  for (const [origin, variables] of Object.entries(entry)) {
    const problem = originProblem(origin);
    if (problem != null) fail(`${at}: ${problem}`);
    if (!isObject(variables)) fail(`${at}[${JSON.stringify(origin)}] must be an object of variable -> slot`);
    const byVariable = new Map();
    for (const [variable, slot] of Object.entries(variables)) {
      if (!VARIABLE.test(variable)) fail(`${at}[${JSON.stringify(origin)}]: ${JSON.stringify(variable)} is not an environment variable name`);
      if (notACredential(variable)) {
        fail(`${at}[${JSON.stringify(origin)}]: ${variable} is not a credential (it holds no secret, and every worker needs it); bind the variable the module's remote declares for its key`);
      }
      byVariable.set(variable, parseBinding(slot, origin, `${at}[${JSON.stringify(origin)}].${variable}`, fail));
    }
    out.set(origin, byVariable);
  }
  return out;
}

// One binding: its slot, or {"slot", "url", "headers", "tools"}, the endpoint the key was given for -> {slot, url,
// headers, tools}. url: the remote's whole URL (path included) on the binding's origin; headers: its declared headers,
// names as written (compared without case); tools: the remote tools (1 to 64 names), or null for every tool. A bare
// slot binds no endpoint (a binding from before endpoints were bound: today's behaviour, never more; the bare form goes
// once every binding names its endpoint).
function parseBinding(value, origin, at, fail) {
  if (typeof(value) === 'string') {
    if (!SLOT.test(value)) fail(`${at} must name a slot, COUNTINGHOUSE_CREDENTIAL_<1-9999>`);
    return {slot: value, url: null, headers: null, tools: null};
  }
  if (!isObject(value) || JSON.stringify(Object.keys(value).sort()) !== '["headers","slot","tools","url"]') {
    fail(`${at} must be its slot, or exactly {"slot", "url", "headers", "tools"}`);
  }
  if (typeof(value.slot) !== 'string' || !SLOT.test(value.slot)) fail(`${at}.slot must name a slot, COUNTINGHOUSE_CREDENTIAL_<1-9999>`);
  let u = null;
  try { u = (typeof(value.url) === 'string' && value.url.length <= URL_MAX) ? new URL(value.url) : null; } catch (e) { u = null; }
  if (u == null || u.origin !== origin || u.href !== value.url) fail(`${at}.url must be the remote's whole URL on ${origin}, as written`);
  // (as a declaration's headers are checked, its own rules: a binding can say what a declaration says, and no name a
  // declaration refuses -- a hop-by-hop header, one the transport sets; the credential's own header a declaration
  // refuses too, which a binding, not naming it, can't check here: such a binding matches no declaration, never wider)
  if (!isObject(value.headers) || Object.keys(value.headers).length > HEADERS_MAX
    || !Object.entries(value.headers).every(([k, v]) => k.length <= HEADER_NAME_MAX && TOKEN.test(k) && !HOP_BY_HOP.has(k.toLowerCase())
    && !TRANSPORT_OWN.has(k.toLowerCase()) && typeof(v) === 'string' && v.length <= HEADER_VALUE_MAX && !/[^\t\x20-\x7e\x80-\xff]/.test(v))
    || new Set(Object.keys(value.headers).map((k) => k.toLowerCase())).size !== Object.keys(value.headers).length) {
    fail(`${at}.headers must be the remote's declared headers, name -> text, each name once (without case)`);
  }
  if (value.tools !== null && (!Array.isArray(value.tools) || value.tools.length < 1 || value.tools.length > TOOLS_MAX
    || !value.tools.every(isToolName) || new Set(value.tools).size !== value.tools.length)) {
    fail(`${at}.tools must be null, or a list of 1 to ${TOOLS_MAX} tool names, each once`);
  }
  return {slot: value.slot, url: value.url, headers: Object.assign({}, value.headers), tools: value.tools === null ? null : value.tools.slice()};
}
// What differs between the endpoint a key was given for and a declaration's, for the user to judge: the path (a query
// is never shown: it can carry a secret), each header gone, added or changed (its name only) -> [text]
function endpointChanges(bound, remote) {
  const out = [];
  const was = new URL(bound.url);
  if (remote.url.pathname !== was.pathname) out.push(`the path is now ${remote.url.pathname.slice(0, 200)}`);
  else if (remote.url.search !== was.search) out.push('its query changed');
  const lower = (h) => new Map(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), [k, v]]));
  const before = lower(bound.headers);
  const now = lower(remote.headers);
  for (const [k, [name]] of before) if (!now.has(k)) out.push(`the header ${name} is no longer sent`);
  for (const [k, [name, v]] of now) {
    if (!before.has(k)) out.push(`the header ${name} is now sent`);
    else if (before.get(k)[1] !== v) out.push(`the header ${name} has another value`);
  }
  // (differing in no part shown -- a bare '?', say: still said)
  if (out.length === 0) out.push('its URL changed');
  return out;
}
// headers as compared: names without case, in order -> text
const headersKey = (h) => JSON.stringify(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), v]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));

// Version 2: -> {modules: Map(package -> entry), slots: Map(slot ->
// {module, origin, variable, binding})}. One slot holds one binding; `binding` is the start's, which a later entry may
// only repeat or narrow (checkEntry).
function parseV2(parsed, fail) {
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== 'modules' || keys[1] !== 'version' || !isObject(parsed.modules)) {
    fail('version 2 is exactly {"version": 2, "modules": {"<package>": {"<origin>": {"<VARIABLE>": "COUNTINGHOUSE_CREDENTIAL_<n>"}}}}');
  }
  const modules = new Map();
  const slots = new Map();
  for (const [name, entry] of Object.entries(parsed.modules)) {
    if (!isPackage(name)) fail(`${JSON.stringify(name)} is not a package name`);
    const at = `modules[${JSON.stringify(name)}]`;
    const map = parseEntry(entry, at, fail);
    for (const [origin, byVariable] of map) {
      for (const [variable, bound] of byVariable) {
        if (slots.has(bound.slot)) fail(`${at}: ${bound.slot} is given to more than one credential`);
        slots.set(bound.slot, {module: name, origin: origin, variable: variable, binding: bound});
      }
    }
    modules.set(name, map);
  }
  return {modules, slots};
}

// -> {version: 1, origins: Map<origin, Set<variable>>} or {version: 2,
// modules, slots}. Throws an Error naming the option and the file for
// anything that is neither form.
function loadFile(file) {
  const fail = (why) => { throw new Error(`--remoteCredentials ${file}: ${why}`); };
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fail(`not a readable JSON file (${e.code || 'invalid JSON'})`); }
  if (isObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'version')) {
    if (parsed.version !== 2) fail('the only versioned form is {"version": 2, ...}');
    return Object.assign({version: 2}, parseV2(parsed, fail));
  }
  return {version: 1, origins: parseV1(parsed, fail)};
}

// The declared credential's value from env[name], with the declaration's
// header and scheme.
const sent = (c, value, source) => ({header: c.header, value: (c.scheme === '') ? value : `${c.scheme} ${value}`, scheme: c.scheme, source: source});

// Version 1. remote: a parsed remote (declaration.js). env: the main
// thread's environment. allowance: a Map<origin, Set<variable>>, or null.
// -> null (no credential block), {header, value, source} (source is the
// variable's name), or {missing: 'not-allowed' | 'unset', variable, origin}.
// The value appears in nothing else this returns.
function resolveCredential(remote, env, allowance) {
  const c = remote.credential;
  if (c == null) return null;
  const allowed = (allowance != null && allowance.get(remote.origin)) || new Set();
  // (one variable: the declared env; M6)
  if (!allowed.has(c.env)) return {missing: 'not-allowed', variable: c.env, origin: remote.origin};
  const token = env[c.env];
  if (typeof(token) === 'string' && token !== '') return sent(c, token, c.env);
  return {missing: 'unset', variable: c.env, origin: remote.origin};
}

// Version 2. entry: the module's own Map(origin -> Map(variable -> {slot, url, headers, tools})), or undefined when no
// binding names the module. Only the declared `env` is a credential. -> null, {header, value, source} (source: the
// declared variable), {missing: 'not-allowed', why: 'unbound' | 'new-origin' | 'new-variable' | 'new-endpoint' (with
// changes: [text]) | 'new-tools' (with tools: the names outside, or null for every tool), variable, origin}, or
// {missing: 'unset', variable, origin}.
function resolveModuleCredential(remote, env, entry) {
  const c = remote.credential;
  if (c == null) return null;
  const notAllowed = (why) => ({missing: 'not-allowed', why: why, variable: c.env, origin: remote.origin});
  if (!(entry instanceof Map) || entry.size === 0) return notAllowed('unbound');
  if (!entry.has(remote.origin)) return notAllowed('new-origin');
  const bound = entry.get(remote.origin).get(c.env);
  if (bound === undefined) return notAllowed('new-variable');
  // (the endpoint the key was given for: another server at the origin (a path), or other declared headers (the
  // read-only one dropped, say), gets none until the user allows it -- the Reviewer's ruling on 2b)
  if (bound.url !== null && (remote.url.href !== bound.url || headersKey(remote.headers) !== headersKey(bound.headers))) {
    return {...notAllowed('new-endpoint'), changes: endpointChanges(bound, remote)};
  }
  // (the tools it was given for, as a set: a declaration within them gets it; a wider one, or one with no list --
  // every tool -- gets none until the user allows it, naming the tools outside; a bound null is every tool)
  if (bound.url !== null && bound.tools !== null) {
    if (!Array.isArray(remote.tools)) return {...notAllowed('new-tools'), tools: null};
    const outside = remote.tools.filter((t) => !bound.tools.includes(t));
    if (outside.length > 0) return {...notAllowed('new-tools'), tools: outside};
  }
  const token = env[bound.slot];
  if (typeof(token) === 'string' && token !== '') return sent(c, token, c.env);
  return {missing: 'unset', variable: c.env, origin: remote.origin};
}

// The process's allowance, loaded once at start from --remoteCredentials
// (framework.js): null with no option.
let configured = null;
// Version 2: each module's allowance, module -> Map(origin -> Map(variable
// -> binding)); seeded from the start's file, set and dropped by module
// (a module loaded in place, M4).
let byModule = new Map();

function configure(file) {
  if (typeof(file) !== 'string' || file === '') throw new Error('--remoteCredentials needs a file');
  configured = loadFile(file);
  byModule = (configured.version === 2) ? new Map(configured.modules) : new Map();
  return configured;
}

const version = () => (configured != null ? configured.version : null);
// Version 1's process-wide Map<origin, Set<variable>>; null under version 2
// or with no option.
const allowance = () => (configured != null && configured.version === 1 ? configured.origins : null);
const moduleEntry = (name) => byModule.get(name);
const setModule = (name, entry) => { byModule.set(name, entry); };
// A module's allowance goes at its unload; the binding the start's file
// gave it stays (the medium review of M4a, finding 2): the module loaded
// again, in either form, has its key with no message naming it.
const dropModule = (name) => {
  if (configured != null && configured.version === 2 && configured.modules.has(name)) byModule.set(name, configured.modules.get(name));
  else byModule.delete(name);
};
// A module-form request that names a module and gives it no credentials is
// authoritative (#427's high review, 7): the module has none, the start's
// binding not put back (a revoke).
const clearModule = (name) => { byModule.delete(name); };

// A module's entry given after the start (the load message's `credentials`,
// M4), in the file's per-module shape: checked as the file is, and each
// binding must be one the start's file fixed, the same slot for the same
// module, origin and variable, and never wider than the start's: where the start bound an endpoint, the same URL and
// headers, and tools within its list (a bound null: any list). A bare slot at the start: anything narrows it.
// -> Map(origin -> Map(variable -> binding)). Throws otherwise.
function checkEntry(name, obj) {
  const fail = (why) => { throw new Error(`credentials for ${JSON.stringify(name)}: ${why}`); };
  if (!isPackage(name)) fail('not a package name');
  if (version() !== 2) fail('the runtime was not started with a version 2 --remoteCredentials file');
  const map = parseEntry(obj, 'the entry', fail);
  for (const [origin, byVariable] of map) {
    for (const [variable, b] of byVariable) {
      const fixed = configured.slots.get(b.slot);
      if (fixed == null) fail(`${b.slot} was not named by the start's file`);
      if (fixed.module !== name || fixed.origin !== origin || fixed.variable !== variable) {
        fail(`${b.slot} is fixed to another module, origin or variable`);
      }
      if (!withinStart(fixed.binding, b)) fail(`${variable}'s binding is wider than the start's`);
    }
  }
  return map;
}

// Is binding b the start's (s) or narrower? The same endpoint where s binds one; tools within s's (null: every tool)
function withinStart(s, b) {
  // (no start binding recorded for the slot: refused, never "anything narrows" -- fail closed)
  if (s == null) return false;
  if (s.url === null) return true;
  if (b.url !== s.url || headersKey(b.headers) !== headersKey(s.headers)) return false;
  if (s.tools === null) return true;
  return b.tools !== null && b.tools.every((t) => s.tools.includes(t));
}

// Every environment name an allowance in force reads a value from, which
// resolveEnv never copies to a worker: under version 1 the start's listed
// variables and each of `extra` (Map<origin, Set<variable>>, a pack's own
// file); under version 2 the start's slots alone (which the COUNTINGHOUSE_
// prefix covers already). -> Set.
// Under version 2: the slots, and every variable name the file binds
// (#422's high review, 2): the value is read from a slot, but the operator's
// own variable of that name (GITHUB_TOKEN, still exported after a
// migration) is the same key and must not reach a worker either. Under
// version 1: the start file's variables (a pack's own file went in M6).
function namesReadFrom() {
  if (version() === 2) {
    const names = new Set(configured.slots.keys());
    for (const b of configured.slots.values()) names.add(b.variable);
    return names;
  }
  return v1Names([allowance()]);
}

// The variables version 1 allowances (Map<origin, Set<variable>>) list.
function v1Names(allowances) {
  const names = new Set();
  for (const a of allowances) {
    if (!(a instanceof Map)) continue;
    for (const variables of a.values()) for (const v of variables) names.add(v);
  }
  return names;
}


// For tests: the module's state, and putting it back.
const snapshot = () => ({configured, byModule: new Map(byModule)});
const restore = (s) => { configured = s.configured; byModule = s.byModule; };

module.exports = {loadFile, resolveCredential, resolveModuleCredential, configure, allowance, version,
  moduleEntry, setModule, dropModule, clearModule, checkEntry, namesReadFrom, snapshot, restore, SLOT, isPackage, withinStart};
