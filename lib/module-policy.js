'use strict';
// The operator's --modulePolicy file: ceilings for every module and per-module
// entries that narrow a module's declared permissions
// (lib/module-permissions.js#narrow). Loaded at startup to fail fast, and
// again on every module spawn so an edit takes effect on module restart.
const fs = require('fs');
const jsonSyntaxWhere = require('./json-syntax-where');

// One list of limits, shared with the declarations (diskMb and diskEntries included).
const LIMIT_KEYS = Object.keys(require('./module-permissions').DEFAULT_LIMITS);
const EMPTY = Object.freeze({limits: Object.freeze({}), modules: Object.freeze(Object.create(null))});

// Each error load() throws carries `unusable`: why the file can't be used,
// worded for the spawn's refusal (lib/module-sandbox-config.js build): a Node
// error code, a JSON position, or a reason that names a key, never a value.
function fail(where, message) {
  throw Object.assign(new Error(`--modulePolicy: ${where} ${message}`), {unusable: `is not valid: ${where} ${message}`});
}

function checkArray(v, where) {
  if (v != null && !Array.isArray(v)) fail(where, 'must be an array');
}

function checkObject(v, where, isRequired = false) {
  if (isRequired && v == null) fail(where, 'must be an object');
  if (v != null && (typeof(v) !== 'object' || Array.isArray(v))) fail(where, 'must be an object');
}

function validateLimits(limits, where) {
  if (limits == null) return;
  if (typeof(limits) !== 'object' || Array.isArray(limits)) fail(where, 'must be an object');
  Object.keys(limits).forEach((k) => {
    if (LIMIT_KEYS.indexOf(k) === -1) fail(`${where}.${k}`, `is not a known limit (${LIMIT_KEYS.join(', ')})`);
    if (!Number.isInteger(limits[k]) || limits[k] <= 0) fail(`${where}.${k}`, 'must be a positive integer');
  });
}

// Some V8 JSON errors quote the input, and the policy file holds env values:
// keep only where the error is (lib/json-syntax-where.js).
function load(file) {
  let raw;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
    raw = JSON.parse(text);
  } catch (e) {
    const where = (e instanceof SyntaxError) ? jsonSyntaxWhere(e, text) : '';
    const reason = (e instanceof SyntaxError) ? `not valid JSON${where}` : e.message;
    const code = (e != null && typeof(e.code) === 'string' && /^E[A-Z0-9_]+$/.test(e.code)) ? ` (${e.code})` : '';
    throw Object.assign(new Error(`--modulePolicy: cannot read ${file}: ${reason}`),
      {unusable: (e instanceof SyntaxError) ? `is not valid JSON${where}` : `can't be read${code}`});
  }
  checkObject(raw, 'the file', true);
  validateLimits(raw.limits, 'limits');
  checkObject(raw.modules, 'modules', false);
  const modules = Object.create(null);
  Object.keys(raw.modules || {}).forEach((name) => {
    const e = raw.modules[name];
    checkObject(e, `modules.${name}`, true);
    if (e.approve != null && e.approve !== 'as-declared') fail(`modules.${name}.approve`, 'must be "as-declared"');
    checkArray(e.fs, `modules.${name}.fs`);
    checkArray(e.net, `modules.${name}.net`);
    checkObject(e.env, `modules.${name}.env`);
    validateLimits(e.limits, `modules.${name}.limits`);
    modules[name] = e;
  });
  return {limits: raw.limits || {}, modules: modules};
}

module.exports = {EMPTY, load};
