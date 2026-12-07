'use strict';
// What happens after a module's worker exits unexpectedly -- a resource
// limit kill or a crash (docs/superpowers/specs/2026-10-15-module-sandbox-
// foundation-design.md, section 4): restart with backoff, suspend after
// repeated exits, and answer calls meanwhile with MODULE_RESTARTING or
// MODULE_SUSPENDED instead of an unknown device. Pure apart from the injected
// clock and timers, so the policy is tested on a fake clock
// (test/sandbox/06-supervisor.js). Deliberate exits never reach this: an
// operator action calls clear().
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS  = 60000;
const SUSPEND_AFTER   = 3;
const WINDOW_MS       = 10 * 60 * 1000;

function ModuleSupervisor(opts) {
  opts = opts || {};
  this.now        = opts.now        || Date.now;
  this.setTimer   = opts.setTimer   || setTimeout;
  this.clearTimer = opts.clearTimer || clearTimeout;
  this.restart    = opts.restart;
  this.log        = opts.log        || function() {};
  this.records    = {};   // name -> record
}

ModuleSupervisor.prototype.backoffFor = function(nthExit) {
  return Math.min(BACKOFF_BASE_MS * Math.pow(2, nthExit - 1), BACKOFF_MAX_MS);
};

ModuleSupervisor.prototype.recordFor = function(name) {
  if (this.records[name] == null) {
    this.records[name] = {state: 'running', modulePath: null, version: null, exits: [], waits: 0,
                          lastReason: null, nextRestartAt: null, timer: null, specs: {}, packageInfo: null};
  }
  return this.records[name];
};

ModuleSupervisor.prototype.track = function(name, info) {
  const r = this.recordFor(name);
  r.modulePath = info.modulePath;
  r.version    = info.version;
  r.state      = 'running';
  r.nextRestartAt = null;
  r.waits      = 0;
  // r.specs is kept: answering and listing ignore it while running, and a
  // restarted worker that exits again before its devices are back online
  // has none of its own (see previousSpecs).
};

// The specs kept from the last exit, for the module manager to carry over
// the devices a restarted worker has not brought back online yet.
ModuleSupervisor.prototype.previousSpecs = function(name) {
  const r = this.records[name];
  return (r != null) ? r.specs : {};
};

// packageInfo: the package.json the main thread held for the worker (its
// devices' listing: role, and its name for the unlisted parts); a worker that
// exited before its devices registered has none, and the last one is kept.
// (An operator's restart, reload or upgrade clears the record first.)
ModuleSupervisor.prototype.exited = function(name, reason, deviceSpecs, packageInfo) {
  const r = this.recordFor(name);
  const now = this.now();
  r.exits = r.exits.filter((e) => now - e.at <= WINDOW_MS);
  r.exits.push({at: now, reason: reason});
  r.lastReason = reason;
  r.specs = Object.assign({}, deviceSpecs || {});
  if (packageInfo != null) r.packageInfo = packageInfo;

  if (r.timer != null) {
    this.clearTimer(r.timer);
    r.timer = null;
  }

  if (r.exits.length >= SUSPEND_AFTER) {
    r.state = 'suspended';
    r.nextRestartAt = null;
    return {action: 'suspend'};
  }

  const delayMs = this.backoffFor(r.exits.length);
  r.state = 'restarting';
  r.nextRestartAt = now + delayMs;
  r.timer = this.setTimer(() => {
    r.timer = null;
    if (r.state === 'restarting') this.restart(name, r);
  }, delayMs);
  return {action: 'restart', delayMs: delayMs, at: r.nextRestartAt};
};

// A start that couldn't start yet (MODULE_START_WAITING: a call still
// running over a folder it needs, which no restart of this module ends): a
// restart, or a load (info: what to start, {modulePath, version}, and the
// package.json its kept devices are listed by): tried again after the
// backoff, paced by the waits in a row, and never counted as an exit -- a
// module is never suspended for another's call.
ModuleSupervisor.prototype.waiting = function(name, reason, deviceSpecs, info) {
  const r = this.recordFor(name);
  const now = this.now();
  r.waits = (r.waits || 0) + 1;
  r.lastReason = reason;
  if (deviceSpecs != null) r.specs = Object.assign({}, deviceSpecs);
  if (info != null) {
    r.modulePath = info.modulePath;
    r.version = info.version;
    if (info.packageInfo != null) r.packageInfo = info.packageInfo;
  }
  if (r.timer != null) {
    this.clearTimer(r.timer);
    r.timer = null;
  }
  const delayMs = this.backoffFor(r.waits);
  r.state = 'restarting';
  r.nextRestartAt = now + delayMs;
  r.timer = this.setTimer(() => {
    r.timer = null;
    if (r.state === 'restarting') this.restart(name, r);
  }, delayMs);
  return {action: 'restart', delayMs: delayMs, at: r.nextRestartAt};
};

ModuleSupervisor.prototype.clear = function(name) {
  const r = this.records[name];
  if (r == null) return;
  if (r.timer != null) this.clearTimer(r.timer);
  delete this.records[name];
};

// A restart spawn started from the restart callback asks this before it
// registers its worker: clear() (an operator action) deletes the record it
// was started for, and the spawn must then stand down. track() updates the
// existing record in place, so it does not make a spawn stale.
ModuleSupervisor.prototype.isCurrent = function(name, record) {
  return this.records[name] === record;
};

// Straight to suspended, for a restart that cannot succeed by retrying (a
// module the sandbox refuses).
ModuleSupervisor.prototype.suspend = function(name, reason) {
  const r = this.records[name];
  if (r == null) return false;
  if (r.timer != null) {
    this.clearTimer(r.timer);
    r.timer = null;
  }
  r.state = 'suspended';
  r.lastReason = reason;
  r.nextRestartAt = null;
  return true;
};

ModuleSupervisor.prototype.errorForDevice = function(deviceID) {
  for (const name in this.records) {
    const r = this.records[name];
    if (r.state === 'running' || r.specs[deviceID] == null) continue;
    return {code: r.state === 'suspended' ? 'MODULE_SUSPENDED' : 'MODULE_RESTARTING',
            module: name, reason: r.lastReason, retryAt: r.nextRestartAt};
  }
  return null;
};

// The package.json kept for a module at its last exit, or null: what its
// retained devices are listed by while it is down (F3-5).
ModuleSupervisor.prototype.packageInfoOf = function(name) {
  const r = this.records[name];
  return (r != null) ? r.packageInfo : null;
};

ModuleSupervisor.prototype.retainedSpecs = function() {
  const out = {};
  for (const name in this.records) {
    const r = this.records[name];
    if (r.state !== 'running') Object.assign(out, r.specs);
  }
  return out;
};

ModuleSupervisor.prototype.status = function(name) {
  const r = this.records[name];
  if (r == null) return null;
  return {state: r.state, lastReason: r.lastReason, exits: r.exits.slice(), nextRestartAt: r.nextRestartAt};
};

// Where the module was last loaded from, for an operator restart that names
// only the module.
ModuleSupervisor.prototype.recorded = function(name) {
  const r = this.records[name];
  return (r == null) ? null : {modulePath: r.modulePath, version: r.version};
};

ModuleSupervisor.BACKOFF_BASE_MS = BACKOFF_BASE_MS;
ModuleSupervisor.BACKOFF_MAX_MS  = BACKOFF_MAX_MS;
ModuleSupervisor.SUSPEND_AFTER   = SUSPEND_AFTER;
ModuleSupervisor.WINDOW_MS       = WINDOW_MS;

module.exports = ModuleSupervisor;
// its suspension rule, which a per-session worker's exits follow too (lib/session-workers.js)
module.exports.SUSPEND_AFTER = SUSPEND_AFTER;
module.exports.WINDOW_MS = WINDOW_MS;
