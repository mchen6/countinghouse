'use strict';
// A module's spec on the main thread (lean worker, step 1(b):
// docs/superpowers/specs/2026-11-13-lean-worker-design.md section 4, as the
// reviewer revised it on #152, 2026-11-13).
//
// Read once per worker start, before the worker starts, from the module's own
// api.json and schema.json. The main thread keeps only what is cheap and
// structural: the device ID, the spec as text, the names of its services and
// actions (own names: a name only Object.prototype has is not one), and a
// hash of schema.json. It never compiles or walks a schema: JSON Schema
// validation of a module-authored schema cannot be bounded by any check made
// beforehand, so the schemas go, as text, to the validator pool
// (lib/validator-pool.js), which compiles them in a validator worker, under a
// deadline, on their first use.
//
// Every call the main thread sends to a module's worker (a client's call, a
// job's run, a hop routed through the main thread: lib/device-manager.js's
// sendCounted) is checked: here for its service, action and input's
// presence, then in a validator for its input, before the invoke is sent,
// and for its output on the reply. No module code runs in a validator, so a
// module cannot switch these checks off. The module's worker is told the call
// was checked (mainChecked) and skips its own validation. A direct peer
// channel's call is checked here too (lean worker step 4,
// lib/peer-channel-broker.js): its target and input bytes are the caller's
// announcement, checked at the callee's match, and its result is checked
// with the callee's bill request, before the main thread delivers it.
//
// The device the gateway lists is this spec: a worker's announcement is
// registered only if it matches it (matches), and then as this copy.
const fs          = require('fs');
const path        = require('path');
const crypto      = require('crypto');
const callAddress = require('./call-address');
const {CountinghouseError} = require('./countinghouse-error');

const hasOwn = (object, key) => object != null && Object.hasOwn(object, key);
const hashOf = (text) => (text == null) ? null : crypto.createHash('sha256').update(text).digest('hex');
let nextKey = 1;

// The pool, required on first use: a server-free caller of the structural
// parts never starts a validator.
// the pool's module, required once on first use (lib/require-once.js; still
// lazy, so no require cycle)
const validatorPoolLib = require('./require-once')(() => require('./validator-pool'));
const pool = () => validatorPoolLib().pool();
const FRAMEWORK_ARG_KEYS = require('./framework-arg-keys');

// The structural spec of `spec` (api.json, parsed) and schema.json's text:
// {deviceID, spec, specText, schemaHash, names, key, name, ...}, or {error}.
function fromText(spec, schemaText, name, modulePath) {
  try {
    const apiText = JSON.stringify(spec);
    const deviceID = callAddress.deviceIDForName(spec.device.friendlyName);
    // As CHDevice's constructor does, so the copy registered is the spec a
    // worker announces.
    spec.device.deviceID = deviceID;
    const names = Object.create(null);
    const serviceList = spec.device.serviceList;
    for (const serviceID in serviceList) {
      if (!hasOwn(serviceList, serviceID)) continue;
      const actions = new Set();
      const list = (serviceList[serviceID] != null && Array.isArray(serviceList[serviceID].actionList)) ? serviceList[serviceID].actionList : [];
      for (const action of list) if (action != null && typeof(action.name) === 'string') actions.add(action.name);
      names[serviceID] = actions;
    }
    return {deviceID: deviceID, spec: spec, specText: JSON.stringify(spec), schemaHash: hashOf(schemaText), names: names,
      key: `${String(name)}#${nextKey++}`, name: String(name), modulePath: modulePath, apiText: apiText, schemaText: schemaText};
  } catch (e) {
    return {error: e.message};
  }
}

// As fromText, from a parsed schema (tests); resolves.
function fromParts(spec, schemaDoc, name) {
  const named = name || (spec != null && spec.device != null ? spec.device.friendlyName : 'module');
  return Promise.resolve(fromText(spec, schemaDoc == null ? null : JSON.stringify(schemaDoc), named, null));
}

// A module directory's spec, read from its api.json and schema.json (absent
// is legal, as in a worker), and registered with the validator pool under a
// key of its own (one per start). A spec it cannot read resolves {error},
// and the module's device is then never registered (its worker fails the
// same files with its own error).
// api.json's largest size the main thread reads (the high review of #177):
// the spec is parsed here and checked in a validator, and a module's spec is
// a few kilobytes; one this large is refused before it is read.
const MAX_API_JSON_BYTES = 256 * 1024;

function build(modulePath, name) {
  let spec = null;
  let schemaText = null;
  try {
    const apiPath = path.join(modulePath, 'api.json');
    const size = fs.statSync(apiPath).size;
    if (size > MAX_API_JSON_BYTES) {
      return Promise.resolve({error: `api.json is ${size} bytes, over the ${MAX_API_JSON_BYTES / 1024} KB a module's spec may be`, refused: true});
    }
    spec = JSON.parse(fs.readFileSync(apiPath).toString());
    const schemaPath = path.join(modulePath, 'schema.json');
    if (fs.existsSync(schemaPath)) schemaText = fs.readFileSync(schemaPath).toString();
  } catch (e) {
    return Promise.resolve({error: e.message});
  }
  const own = fromText(spec, schemaText, name || path.basename(String(modulePath)), modulePath);
  if (own.error == null) register(own);
  return Promise.resolve(own);
}

// Gives a spec's files to the validator pool (build does; a test may).
function register(own) {
  pool().register(own.key, own.name, own.apiText, own.schemaText);
}

// The schema-safety check (lib/schema-safety.js) for a built spec, run in a
// validator: null, a problem ({path, reason}), or {timeout: error}.
// The same check's other answer is kept on own (own.hiddenUnlisted): the
// tools whose declared text leaves them unusable (#400).
function safety(own) {
  if (own == null || own.error != null) return Promise.resolve(null);
  return pool().safety(own.key).then((problem) => {
    const p = pool();
    own.hiddenUnlisted = typeof(p.hiddenUnlisted) === 'function' ? p.hiddenUnlisted(own.key) : [];
    return problem;
  });
}

// api.json checked against the device spec's own schema (spec/schema.json)
// in a validator, under the compile budget, never on the main thread (the
// high review of #177: uniqueItems is quadratic in an array's length): null,
// {specError: {message, validationErrors}}, or {timeout: error}.
function deviceSpec(own) {
  if (own == null || own.error != null) return Promise.resolve(null);
  return pool().deviceSpec(own.key);
}

// The module name, the stage, and every ajv error with its instancePath: a
// bare "invalid spec" leaves a module author with no way to find which
// action/service is wrong. validateDeviceSpec attaches the structured list
// (see lib/validator.js).
function specFailureDetail(error) {
  let detail = 'stage=validateDeviceSpec';
  if (error != null && Array.isArray(error.validationErrors) && error.validationErrors.length > 0) {
    detail += ` -- ${error.validationErrors.length} schema error(s): ${
              error.validationErrors.map((e) => `${e.instancePath} ${e.message}`).join(' | ')}`;
  } else {
    detail += ` -- ${(error != null) ? error.message : 'invalid'}`;
  }
  return detail;
}

// Every action of a built spec compiled in a validator at load, under the
// compile budget (--validationCompileMs): null, or a reason to refuse the
// load (lib/validator-pool.js warm).
function warm(own) {
  if (own == null || own.error != null) return Promise.resolve(null);
  return pool().warm(own.key);
}

// Every icon the spec declares, read and checked now, at the worker's start
// (MCP completeness M2; lib/declared-icons.js inline): kept on the record as
// own.icons, which tools/list inlines once the device is this spec's, so a
// list never reads a file, and a refused reload's icons never reach it.
// -> null, or the problem that refuses the start.
function icons(own) {
  if (own == null || own.error != null || own.modulePath == null) return null;
  const read = require('./declared-icons').inline(own.modulePath, own.spec);
  if (read.problem != null) return read.problem;
  own.icons = read.icons;
  return null;
}
// Its prompts' arguments, derived and compiled in a validator at the
// worker's start (MCP completeness M10; the main thread never walks a
// module's schema): kept on the record as own.prompts, {name: [args] |
// null}, for prompts/list, and own.completions, {name: {argument:
// [string]}}, the candidates completion/complete offers (M11). -> null, or
// the problem that refuses the start.
async function prompts(own) {
  if (own == null || own.error != null) return null;
  const answer = await pool().prompts(own.key);
  if (answer != null && answer.prompts != null) {
    own.prompts = answer.prompts;
    own.completions = answer.completions != null && typeof(answer.completions) === 'object' ? answer.completions : Object.create(null);
    // its resource templates' (M11): {"<serviceID>|<action>": {variable: [string]}}
    own.resourceCompletions = answer.resourceCompletions != null && typeof(answer.resourceCompletions) === 'object' ? answer.resourceCompletions : Object.create(null);
    return null;
  }
  if (answer != null && answer.timeout != null) return `its prompts' arguments were not compiled in time (${answer.timeout.message})`;
  return (answer != null && answer.failed != null) ? answer.failed : 'its prompts\' arguments could not be read';
}
// One prompts/get's arguments checked in a validator: -> Promise of
// {errors: null | [...]} | {failed} | {timeout}, or a refusal [error, data]
// (the caller throttled, the module quarantined). caller: as a check's.
function promptArgs(own, prompt, args, caller = null) {
  return pool().promptArgs(own.key, prompt, args, caller);
}
// An operator's load of the module ends its quarantine (lib/validator-pool.js).
function clearQuarantine(name) {
  pool().clearQuarantine(String(name));
}

// The spec is no longer used (its worker ended): the validators drop it.
function release(own) {
  if (own != null && own.key != null && own.error == null) pool().forget(own.key);
}

// Whether a worker's announced device is this spec's: the same device ID,
// the same spec, as text, and the same schema.json, by hash, read again now
// (LOW-7). A worker reads the same files, so a difference means they changed
// between the reads, or module code changed what its worker announces.
function matches(own, deviceID, announced) {
  if (own == null || own.error != null || own.deviceID !== deviceID) return false;
  try {
    if (JSON.stringify(announced) !== own.specText) return false;
    if (own.modulePath == null) return true;
    const schemaPath = path.join(own.modulePath, 'schema.json');
    const now = fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath).toString() : null;
    return hashOf(now) === own.schemaHash;
  } catch (e) {
    return false;
  }
}

// The answer to a call that fails its checks, as a worker's reply carries it
// (CountinghouseError.replyFields, then fromReplyFields): so a refusal made
// here and one made in a worker reach every caller the same.
function asReply(refused) {
  return [CountinghouseError.fromReplyFields(CountinghouseError.replyFields(refused[0])), refused[1]];
}

// The structural checks before a call is sent to a worker, in the order a
// worker checks: the service, the action, an input at all (own names: a
// service or action named like an Object.prototype member is not found).
// The input itself is checked next, in a validator (validate). Answers:
//   {refused: [error, data]}  the call's answer, as a reply carries it;
//   {key, ...}                validate the input, then send it;
//   null                      no spec for this device (or not this one's): a
//                             routed call is sent as before; a direct peer
//                             channel's is refused, nothing passes unchecked.
function checkInput(own, deviceID, serviceID, actionName, args) {
  if (own == null || own.error != null || own.deviceID !== deviceID) return null;
  if (!hasOwn(own.names, serviceID)) return {refused: asReply([new CountinghouseError('SERVICE_NOT_FOUND', serviceID), null])};
  if (!own.names[serviceID].has(actionName)) return {refused: asReply([new CountinghouseError('ACTION_NOT_FOUND', actionName), null])};
  if (args == null) return {refused: asReply([new CountinghouseError('INPUT_NOT_FOUND'), null])};
  return {key: own.key, serviceID: serviceID, actionName: actionName};
}

// One side of a checked call, validated in a validator: a promise of null
// (it passes) or the call's answer [error, data].
// caller: the R2-1 caller id (u_...) the call is for, or null.
// What a validator is sent for `value`: a shallow copy without the
// framework's own keys (lib/framework-arg-keys.js), never the call token,
// the caller's ctx or the usage call id. A validator never validates them, so
// this is least privilege, and its verdict is unchanged: every other key stays,
// so an unknown argument is still refused. Anything not a plain object is
// sent as it is.
function validatorView(value) {
  if (value == null || typeof(value) !== 'object' || Array.isArray(value)) return value;
  const view = {};
  for (const k of Object.keys(value)) if (FRAMEWORK_ARG_KEYS[k] !== true) view[k] = value[k];
  return view;
}

// notAfter: the call's own deadline (ms since the epoch), or null: no check of it outlives it.
function validate(checked, which, value, caller = null, notAfter = null) {
  // a copy that throws (a module's getter or Proxy trap) is refused as the
  // pool refuses a value it can't send, never handed on as it is: a getter
  // that throws only once would let the pool's own copy carry the framework
  // keys, the call token among them. Answered by the promise, never a throw.
  let view;
  try {
    view = validatorView(value);
  } catch (e) {
    return Promise.resolve(asReply([CountinghouseError.runtimeReason('DEVICE_INVOKE_EXCEPTION', 'the value could not be sent between threads'), null]));
  }
  return pool().check(checked.key, checked.serviceID, checked.actionName, which, view, caller, notAfter);
}

// A hop's result as v8.serialize bytes (lean worker step 2): checked in a
// validator, never deserialised here. -> Promise of {refused, buffer}
// (lib/validator-pool.js checkSerialized).
// A question's form, and whether `content` answers it (ctx.ask), in a
// validator: {schema, valid}, or null for a spec the validators do not
// hold; {failed} or {timeout} when the check did not run.
function question(own, pointer, content) {
  if (own == null || own.error != null || own.key == null) return Promise.resolve(null);
  return pool().question(own.key, pointer, content);
}

function validateSerialized(checked, which, buffer, caller = null, notAfter = null) {
  return pool().checkSerialized(checked.key, checked.serviceID, checked.actionName, which, buffer, caller, notAfter);
}

module.exports = {build, fromParts, fromText, register, safety, deviceSpec, question, specFailureDetail, MAX_API_JSON_BYTES, warm, icons, prompts, promptArgs, clearQuarantine, release, matches, checkInput, validate, validateSerialized, validatorView, hashOf};
