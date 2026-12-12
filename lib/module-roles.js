'use strict';
// Roles, scenarios and parts (local-mode spec §3). package.json
// countinghouse.role is "scenario" or "part"; absent, the module is listed as
// every module is today. --loadModule <dir> of a scenario also loads every
// module named (before the slash) in its countinghouse.calls, found from the
// scenario's own directory, recursively for parts that call parts, each module
// once, the parts unlisted. A part loaded directly stays listed, so a part can
// be exercised alone.
//
// A scenario lists its actions under their bare names (ci_failure_triage);
// every other listed module keeps the long form <device>_<service>_<action>
// (reviewer, 2026-11-11). A scenario is not loaded when one of its parts is
// missing (PART_MISSING) or when one of its bare names is already a listed
// tool's or a runtime built-in's (TOOL_NAME_TAKEN). Other modules load normally.
//
// Pure: it reads package.json and api.json files and decides; the module
// manager loads what it returns.
const fs = require('fs');
const path = require('path');
const {toolNameFor, promptNameFor} = require('./mcp/tool-name');

const ROLES = ['scenario', 'part'];
// the refusal of a package.json field that is not a string, by field
const FIELD_CODES = Object.freeze({name: 'MODULE_PACKAGE_NAME_TYPE_ERROR', version: 'MODULE_VERSION_INFO_INVALID'});

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };
const packageOf = (dir) => readJson(path.join(dir, 'package.json'));
const apiOf = (dir) => readJson(path.join(dir, 'api.json'));
const friendlyNameOf = (dir) => { const api = apiOf(dir); return api != null && api.device != null ? api.device.friendlyName : null; };

// A package.json whose "name" is not a string, or whose "version" is given
// and is not one: the field ('name' or 'version'), else null. Asked before
// either is used, so a value that is not a string is never shown.
function fieldNotString(pkg) {
  if (pkg == null || typeof(pkg) !== 'object' || typeof(pkg.name) !== 'string') return 'name';
  if (pkg.version !== undefined && typeof(pkg.version) !== 'string') return 'version';
  return null;
}

function roleOf(pkg) {
  const role = pkg != null && pkg.countinghouse != null ? pkg.countinghouse.role : null;
  return ROLES.includes(role) ? role : null;
}

// The modules a package calls: the names before the slash in its countinghouse.calls, each once.
function partsOf(pkg) {
  const calls = pkg != null && pkg.countinghouse != null && Array.isArray(pkg.countinghouse.calls) ? pkg.countinghouse.calls : [];
  return [...new Set(calls.filter((c) => typeof c === 'string' && c.includes('/')).map((c) => c.slice(0, c.indexOf('/'))))];
}

// A part's directory, from the calling module's directory: the package of that
// name, or of that name under any npm scope (parts are published scoped:
// @countinghouse/ch-step-redact is called as ch-step-redact), on Node's own
// node_modules search path; only one whose api.json is that module counts.
// partDirs (M4, #413 section 7.2): the directories a module-form request
// or a start under --modulesRoot gives; a part is then looked for only
// among them, by its api.json friendly name, with no node_modules search
// (a package planted in ~/node_modules is never found).
function resolvePart(name, fromDir, partDirs) {
  if (partDirs instanceof Map) return partDirs.has(name) ? partDirs.get(name) : null;
  // a list given directly: only among those, never the node_modules search
  if (Array.isArray(partDirs)) {
    return partDirs.find((dir) => fs.existsSync(path.join(dir, 'package.json')) && friendlyNameOf(dir) === name) || null;
  }
  const candidates = [];
  try { candidates.push(path.dirname(require.resolve(`${name}/package.json`, {paths: [fromDir]}))); } catch (_) { /* not under its bare name */ }
  for (const nm of nodeModulesFrom(fromDir)) {
    let entries = [];
    try { entries = fs.readdirSync(nm); } catch (_) { continue; }
    for (const scope of entries.filter((e) => e.startsWith('@'))) candidates.push(path.join(nm, scope, name));
  }
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json')) && friendlyNameOf(dir) === name) || null;
}

// Every node_modules directory Node would search from `dir`: one per ancestor
// that is not itself a node_modules directory.
function nodeModulesFrom(dir) {
  const out = [];
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (path.basename(d) !== 'node_modules') out.push(path.join(d, 'node_modules'));
    if (path.dirname(d) === d) return out;
  }
}

// The names a module's actions are listed under (lib/mcp/tool-name.js
// toolNameFor, as the registry names them). An action with no description is
// never listed, so it takes no name.
//
// Only the current spec format's shapes are read: serviceList an object,
// actionList an array, each action an object. Anything else (a pre-5.0.0
// api.json, whose actionList is an object; a hand-broken one) takes no names
// here and is left to the loader, which validates the spec and says what is
// wrong. Expansion must never throw: a module's api.json that can't be read
// refuses that module.
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
function toolNamesOf(dir, role) {
  const api = apiOf(dir);
  if (!isObject(api) || !isObject(api.device) || !isObject(api.device.serviceList)) return [];
  const device = typeof api.device.friendlyName === 'string' && api.device.friendlyName !== '' ? api.device.friendlyName : path.basename(dir);
  const names = [];
  for (const [urn, svc] of Object.entries(api.device.serviceList)) {
    if (!isObject(svc) || !Array.isArray(svc.actionList)) continue;
    for (const action of svc.actionList) {
      if (!isObject(action) || typeof action.name !== 'string') continue;
      if (typeof action.description !== 'string' || action.description.trim() === '') continue;
      names.push(toolNameFor(role, device, urn, action.name));
    }
  }
  return names;
}

// The names a module's prompts are listed under (lib/mcp/tool-name.js
// promptNameFor), so a clash is refused at load as a tool name's is: never
// renamed at listing, which would let a hidden pack rename a listed one's
// (the reviewer's #340 review, 3).
function promptNamesOf(dir, role) {
  const api = apiOf(dir);
  if (!isObject(api) || !isObject(api.device) || !Array.isArray(api.device.promptList)) return [];
  const device = typeof api.device.friendlyName === 'string' && api.device.friendlyName !== '' ? api.device.friendlyName : path.basename(dir);
  return api.device.promptList.filter((p) => isObject(p) && typeof p.name === 'string').map((p) => promptNameFor(role, device, p.name));
}

// One given module's closure: itself and, recursively, every module it
// calls (a scenario's or a part's countinghouse.calls), each once ->
// {ok: true, modules: [{dir, real, pkg}]} | {ok: false, part}. `top`: the
// given module's package.json as its caller read and checked it, the one
// its load entry takes.
function closureOf(dir, partDirs, top) {
  const visited = new Map();
  // (what stops it: {part} a part not found, {part, unreadable} a part whose
  // package.json can't be read, {part, field} a part whose field is not a string)
  const walk = (d, asPart, known) => {
    // (by the kernel's real path, as modules-in-place confines it)
    const real = fs.realpathSync.native(d);
    if (visited.has(real)) return null;
    const pkg = known !== undefined ? known : packageOf(d);
    visited.set(real, {dir: d, real, pkg});
    if (asPart != null && pkg == null) return {part: asPart, unreadable: true};
    const field = asPart != null ? fieldNotString(pkg) : null;
    if (field != null) return {part: asPart, field};
    if (roleOf(pkg) == null) return null;
    for (const part of partsOf(pkg)) {
      const partDir = resolvePart(part, d, partDirs);
      if (partDir == null) return {part};
      const missing = walk(partDir, part);
      if (missing != null) return missing;
    }
    return null;
  };
  const missing = walk(dir, null, top);
  return missing != null ? Object.assign({ok: false}, missing) : {ok: true, modules: [...visited.values()]};
}

// --loadModule's directories -> {load: [{path, name, version, listed}], refused:
// [{name, path, code, part?, tool?, with?}]}. Each given module brings its
// closure; a module given directly is listed whatever the order, a module
// only some given module calls is not. A scenario with a part missing anywhere
// in its closure (PART_MISSING), or whose bare tool name is a listed tool's, a
// built-in's or an earlier scenario's (TOOL_NAME_TAKEN), or whose prompt
// name is a listed module's, an earlier scenario's or another module's
// (PROMPT_NAME_TAKEN), is refused with its closure, except what an accepted
// module's closure also holds.
// `reserved`: the runtime's built-in tool names (and another module's, at a
// runtime load); `reservedPrompts`: another module's prompt names.
// `partDirs`: where parts are looked for, and only there (resolvePart).
function expandLoadList(dirs, {reserved = [], reservedPrompts = [], partDirs: partDirList} = {}) {
  // the given directories by friendly name, read once (the first of two
  // under one name; a request refuses that itself)
  let partDirs = partDirList;
  if (Array.isArray(partDirList)) {
    partDirs = new Map();
    for (const dir of partDirList) {
      if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
      const f = friendlyNameOf(dir);
      if (typeof(f) === 'string' && !partDirs.has(f)) partDirs.set(f, dir);
    }
  }
  const refused = [];
  const given = [];
  const seenGiven = new Set();
  for (const dir of dirs) {
    const pkg = packageOf(dir);
    if (pkg == null) continue;
    // (refused by its path: its name may be the field that is not a string)
    const field = fieldNotString(pkg);
    if (field != null) { refused.push({name: null, path: dir, code: FIELD_CODES[field], field}); continue; }
    // (by the kernel's real path, as modules-in-place confines it)
    const real = fs.realpathSync.native(dir);
    if (seenGiven.has(real)) continue;
    seenGiven.add(real);
    const closure = closureOf(dir, partDirs, pkg);
    if (!closure.ok && closure.unreadable === true) {
      refused.push({name: pkg.name, path: dir, code: 'LOAD_MODULE_FAIL', part: closure.part, unreadable: true});
      continue;
    }
    if (!closure.ok && closure.field != null) {
      refused.push({name: pkg.name, path: dir, code: FIELD_CODES[closure.field], part: closure.part, field: closure.field});
      continue;
    }
    if (!closure.ok) { refused.push({name: pkg.name, path: dir, code: 'PART_MISSING', part: closure.part}); continue; }
    given.push({dir, real, pkg, role: roleOf(pkg), modules: closure.modules});
  }

  // Bare names: free of every listed non-scenario tool, every built-in, and every earlier scenario.
  const taken = new Map(reserved.map((n) => [n, 'a runtime built-in']));
  const takenPrompts = new Map(reservedPrompts.map((n) => [n, 'another module']));
  for (const g of given.filter((x) => x.role !== 'scenario')) {
    for (const n of toolNamesOf(g.dir, g.role)) taken.set(n, g.pkg.name);
    for (const n of promptNamesOf(g.dir, g.role)) takenPrompts.set(n, g.pkg.name);
  }
  const accepted = [];
  for (const g of given) {
    if (g.role === 'scenario') {
      const names = toolNamesOf(g.dir, 'scenario');
      const clash = names.find((n) => taken.has(n));
      if (clash != null) { refused.push({name: g.pkg.name, path: g.dir, code: 'TOOL_NAME_TAKEN', tool: clash, with: taken.get(clash)}); continue; }
      const prompts = promptNamesOf(g.dir, 'scenario');
      const promptClash = prompts.find((n) => takenPrompts.has(n));
      if (promptClash != null) { refused.push({name: g.pkg.name, path: g.dir, code: 'PROMPT_NAME_TAKEN', prompt: promptClash, with: takenPrompts.get(promptClash)}); continue; }
      for (const n of names) taken.set(n, g.pkg.name);
      for (const n of prompts) takenPrompts.set(n, g.pkg.name);
    }
    accepted.push(g);
  }

  // A runtime holds one version of a module (packs in place, part 2): a
  // module is placed once by name, from the first tree that brings it. The
  // same name at the same version from another tree (each pack version has a
  // tree of its own) is that module again; at another version, the later
  // scenario is refused whole, before any of its modules is placed.
  // owners: module name -> the given modules that brought it (a pack's
  // unload removes what no other loaded one owns).
  // names: each accepted directory, as given -> its module's name.
  const listedNames = new Set(accepted.map((g) => g.pkg.name));
  const names = new Map(accepted.map((g) => [g.dir, g.pkg.name]));
  const load = [];
  const placed = new Map();   // name -> load entry
  const owners = new Map();
  for (const g of accepted) {
    const conflict = g.modules.find((m) => placed.has(m.pkg.name) && placed.get(m.pkg.name).version !== m.pkg.version);
    if (conflict != null) {
      refused.push({name: g.pkg.name, path: g.dir, code: 'PART_VERSION_CONFLICT', part: conflict.pkg.name,
        versions: [placed.get(conflict.pkg.name).version, conflict.pkg.version]});
      continue;
    }
    for (const m of g.modules) {
      if (!owners.has(m.pkg.name)) owners.set(m.pkg.name, new Set());
      owners.get(m.pkg.name).add(g.pkg.name);
      if (placed.has(m.pkg.name)) continue;
      const entry = {path: m.dir, name: m.pkg.name, version: m.pkg.version, listed: listedNames.has(m.pkg.name)};
      placed.set(m.pkg.name, entry);
      load.push(entry);
    }
  }
  return {load, refused, owners, names};
}

// A name clash's refusal, in words (lib/module-manager.js at start,
// lib/modules-in-place.js at a runtime load).
function refusedWhy(r) {
  if (r.unreadable === true) return `${r.name} calls ${r.part}, whose package.json could not be read`;
  if (r.field != null && r.part != null) return `${r.name} calls ${r.part}, whose package.json "${r.field}" is not a string`;
  if (r.field != null) return `${r.path}/package.json: its "${r.field}" is not a string`;
  if (r.code === 'PART_MISSING') return `${r.name} calls ${r.part}, which is not installed beside it`;
  if (r.code === 'PROMPT_NAME_TAKEN') return `${r.name}: its prompt ${r.prompt} is already ${r.with === 'another module' ? 'another module\'s prompt' : `the prompt of ${r.with}`}`;
  return `${r.name}: its tool ${r.tool} is already ${r.with === 'a runtime built-in' ? 'a runtime built-in' : `the tool of ${r.with}`}`;
}

module.exports = {fieldNotString, FIELD_CODES, roleOf, partsOf, resolvePart, toolNamesOf, promptNamesOf, expandLoadList, refusedWhy, friendlyNameOf};
