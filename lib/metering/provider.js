'use strict';
// MeteringProvider: the interface every metering/billing backend implements.
// Originally extracted from metering logic that lived inline in
// lib/session.js (Session.prototype.updateRedisUserRecord, since retired --
// see docs/design-decisions.md's AuthProvider section) and
// lib/user-auth.js's old balance/priceRecord lookup -- see redis-provider.js
// for the built-in implementation.
function MeteringProvider() {}

// Records that `tool` was called on behalf of `apiKey` at cost `cost`
// (platform-defined units -- the existing Redis implementation treats this
// as a balance decrement), and applies it (deduct balance, decrement a
// free-call count, etc. depending on the backend). `callback(err, result)`;
// `result` is backend-specific but should at least include `charged` (the
// amount actually deducted, which may be 0 if a free-call allowance
// covered it) and the caller's resulting `balance` where that concept
// applies; never the key (as checkBalance's, below).
MeteringProvider.prototype.recordCall = function(apiKey, tool, cost, callback) {
  throw new Error('MeteringProvider.recordCall must be implemented by a subclass');
};

// Returns the current balance/standing for `apiKey`. `callback(err, result)`;
// `result` includes at least `balance` (which may be `null` for backends,
// like pay-per-call models, where a running balance isn't a meaningful
// concept), and never the key: a result reaches answers (GET /balance) and
// logs, and a raw key never does (CLAUDE.md; B-meter-keys).
MeteringProvider.prototype.checkBalance = function(apiKey, callback) {
  throw new Error('MeteringProvider.checkBalance must be implemented by a subclass');
};

// Whether a charge for `apiKey` can be recorded now: callback(null), or
// callback(a catalogued retryable refusal). A billed call asks before it runs
// (the owner's decision, 11-27). A backend that records nothing can always.
MeteringProvider.prototype.chargeable = function(apiKey, callback) {
  return callback(null);
};

// A charge recordCall failed, placed for the billing journal
// (lib/metering/journal.js keepLost): 'owed' only when the backend knows the
// charge did not land (the journal then settles it, once, when the store
// takes writes again); 'unsure' when it may have (a reply lost after the
// write was sent: settling it could charge twice, so an operator decides).
// A backend that can't tell answers 'unsure'.
MeteringProvider.prototype.lostKind = function(err) {
  return 'unsure';
};
// A charge still unanswered when the runtime exits, placed the same way:
// 'owed' only when the backend knows an unanswered charge can't have
// landed; else 'unsure'.
MeteringProvider.prototype.pendingKind = function() {
  return 'unsure';
};

// Checks whether `apiKey` is currently within its allowed call rate.
// `callback(err, result)`; `result` includes at least `limited` (boolean).
// opts.billed: the call will be charged. The limiter counts it first, so a
// call over its budget gets the limit's answer and the ledger is not asked;
// within the budget, chargeable() is asked next, and its refusal answers
// the call, which has been counted.
MeteringProvider.prototype.rateLimit = function(apiKey, callback, opts) {
  throw new Error('MeteringProvider.rateLimit must be implemented by a subclass');
};

// deviceID/serviceID/actionName can't contain this exact sequence in
// practice (deviceIDs are UUIDs, serviceIDs are URNs using single/double
// colons, actionNames are plain identifiers), so it's a safe, reversible
// delimiter for encoding the legacy three-part lookup key into the single
// opaque `tool` string the MeteringProvider interface expects.
const LEGACY_TOOL_DELIMITER = ':::';

function encodeLegacyTool(deviceID, serviceID, actionName) {
  return deviceID + LEGACY_TOOL_DELIMITER + serviceID + LEGACY_TOOL_DELIMITER + actionName;
}

function decodeLegacyTool(tool) {
  const parts = String(tool).split(LEGACY_TOOL_DELIMITER);
  if (parts.length !== 3) return null;
  return {deviceID: parts[0], serviceID: parts[1], actionName: parts[2]};
}

// Statics, so every backend (and anything naming a billable action) shares
// one encoding without loading a backend.
// A stored balance (Redis's hash field, a string) that no charge can be
// added to: not a finite number, padded, or one that underflows ("1e-5000",
// which Redis refuses and Number reads as 0). One rule for both stores: the
// Redis provider's scripts and the local ledger (LEDGER_RECORD_INVALID).
// (and a binary or octal one, "0b101", "0o17", which Number reads and Lua's
// tonumber, the scripts' read, does not)
function badBalance(s) {
  return s != null && (s === '' || /^\s|\s$/.test(s) || /^[+-]?0[bBoO]/.test(s) || !Number.isFinite(Number(s))
    || (Number(s) === 0 && /[1-9]/.test(s.split(/[eE]/)[0])));
}
MeteringProvider.badBalance = badBalance;
MeteringProvider.encodeLegacyTool = encodeLegacyTool;
MeteringProvider.decodeLegacyTool = decodeLegacyTool;

// What a module is told about a hop's charge (its platformMetering, R2-1
// Task 5, the review of #163): the tool, the charge, the balance and any
// free calls left, never the key a provider's answer carries. Applied on the
// main thread before the answer leaves for a worker; null stays null.
function forModule(result) {
  if (result == null || typeof(result) !== 'object') return null;
  const out = {};
  for (const k of ['tool', 'charged', 'balance', 'remainingFreeCalls']) if (result[k] !== undefined) out[k] = result[k];
  return out;
}

module.exports = MeteringProvider;
module.exports.forModule = forModule;
