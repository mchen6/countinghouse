'use strict';
// The local MeteringProvider (LM1, docs/superpowers/specs/2026-11-11-local-
// mode-design.md sections 1 and 4; plan 2026-11-11-lm1-store-and-
// identity.md, Task 4): the same three methods as RedisMeteringProvider,
// for --store local.
//
// Without --meter (the client-machine default): one user has no balance to
// run out of and no neighbour to be limited for. recordCall records every
// call (in memory, per key and tool: the usage records and the receipt are
// the counters', lib/usage) and charges nothing; checkBalance answers no
// balance; rateLimit never limits. Nothing keyed by an API key is written:
// in the single-identity profile the key exists only in memory.
//
// With --meter (an operator testing a hosted configuration locally, with
// an auth file): today's semantics. A key's record is {balance,
// toolPriceRecord: {<tool>: {count}}}, as the Redis hash holds it: a free
// call is spent first, then the balance drops by the cost (below zero
// too: there is no balance gate, as on Redis). Records persist in
// <storePath>/metering.json under each key's meterId (lib/key-fingerprint
// .js), never the key: no file under --storePath holds a key (the
// reviewer's ruling, 2026-11-11). Each charge is a read-modify-write under
// the store lock, so processes sharing the store, or an operator seeding a
// balance with bin/countinghouse-meter.js meanwhile, lose nothing.
// --apiKeyRateLimit is rolling-rate-limiter's in-memory window per key.
const util = require('util');
const path = require('path');
const MeteringProvider = require('./provider');
const {meterId, keyFingerprint} = require('../key-fingerprint');
const {CountinghouseError, setRetryAfter} = require('../countinghouse-error');
const {chargeMark} = require('./charge-mark');
const {probeWrite} = require('../store/json-file');
const LOG = require('../logger');
// A billed call refused while the ledger can't be written: retry in 5 s.
const RETRY_MS = 5000;
// The ledger as it can be used now, read again first -> null, or the refusal
// (R-store-aside-locked; the same from a charged call's gate, chargeable(),
// and from a balance request, each passing it through as itself,
// lib/rate-limit-gate.js ledgerRefusal): LEDGER_UNREADABLE (retryable) when it can't be read now;
// LEDGER_CORRUPT (not retryable) when it is corrupt and this process never
// saw it whole. Corrupt, with a map that saw it whole: usable, from the map
// (its own next write replaces the file).
function unusable(file) {
  try { file.reload(); } catch (e) { return new CountinghouseError('LEDGER_UNREADABLE'); }
  if (file.isUnknownCorrupt()) return new CountinghouseError('LEDGER_CORRUPT');
  return null;
}

// --apiKeyRateLimit and --globalRateLimit in memory: rolling-rate-limiter
// itself, in its in-memory mode, so the answers are the Redis-backed
// limiter's to the call (a refused call is counted, timeLeft 0 when
// allowed; review of B2).
function slidingWindow(maxInInterval, intervalMs) {
  return require('rolling-rate-limiter')({interval: intervalMs, maxInInterval: maxInInterval});
}

function LocalMeteringProvider(opts) {
  MeteringProvider.call(this);
  const o = opts || {};
  this.meter = (o.meter === true);
  // meterId(key) -> Map(tool -> count), without --meter: a raw key is never
  // a Map key (the limiter PR's medium, 5)
  this.calls = new Map();
  this.file = null;
  if (this.meter) {
    const ledger = path.join(o.storePath, 'metering.json');
    const file = require('../store/json-file').openJsonFile(ledger);
    this.file = file;
    // Whether a charge can be written now: marked by a charge whose write
    // failed, cleared by a write of the ledger that succeeds (at most one a
    // second, never waiting for the lock). (the owner's decision, 11-27)
    this._firstProbe = (cb) => probeWrite(o.storePath, cb);
    this._chargeMark = chargeMark({
      now: o.now,
      // (not known to take a write until one does: the first billed call
      // asks, before it runs, whether the store's directory takes a synced
      // write -- a probe file of its own, no lock taken, no ledger written)
      unproven: true,
      firstProbe: (cb) => this._firstProbe(cb),
      probe: (cb) => file.writeNow(cb),
      refusal: () => setRetryAfter(new CountinghouseError('LEDGER_UNWRITABLE'), RETRY_MS, RETRY_MS),
      // (a hold of the store lock taken over, twice: the disk is not the cause; a charge is issued once, never retried, so it
      // is lost, and charged calls are refused until a write succeeds)
      marked: (code) => (code === 'ELOCKLOST'
        ? `the usage ledger at ${ledger} could not be written (ELOCKLOST): this process could not confirm its hold on the store lock before this charge was written, so it wasn't recorded; charged calls are refused until a write succeeds`
        : `the usage ledger at ${ledger} could not be written (${code}); charged calls are refused until a write succeeds: check the disk (space, permissions)`),
      cleared: () => `the usage ledger at ${ledger} can be written again; charged calls are served`
    });
  }
  // the clock (a test's, or monotonic), and the keys whose record is refused
  // now, by meterId -> the reason said (once per key and reason)
  this._clock = typeof(o.now) === 'function' ? o.now : () => performance.now();
  this._recordReadAt = -Infinity;
  this._recordsRefused = new Map();
  // (the window, said with each refusal: a retry hint is clamped to it)
  this._rateWindowMs = o.rateLimitIntervalMs || 1000;
  this._rateLimiter = (this.meter && o.rateLimitMaxPerInterval != null)
    ? slidingWindow(o.rateLimitMaxPerInterval, this._rateWindowMs) : null;
}

util.inherits(LocalMeteringProvider, MeteringProvider);

// A key's own record that no charge can be written to -> its problem, or
// null: the Redis provider's record checks (redis-provider.js
// RECORD_CHECKS), refused LEDGER_RECORD_INVALID, not retryable, never read as
// balance 0 and no free calls. A record that isn't one (Redis: not a hash), a
// free-call record that isn't an object or JSON of one (Redis: not a table),
// a balance that isn't a number (provider.js badBalance; a number in the
// file, finite). No record yet is a new key's, at 0. `balanceOnly`: what
// Redis's checkBalance reads, the record and its balance.
function recordProblem(stored, {balanceOnly = false} = {}) {
  if (stored == null) return null;
  if (typeof(stored) !== 'object' || Array.isArray(stored)) return 'the usage record is not one';
  const b = stored.balance;
  if (b != null && !(typeof(b) === 'number' ? Number.isFinite(b) : typeof(b) === 'string' && !MeteringProvider.badBalance(b))) return 'the balance is not a number';
  if (balanceOnly) return null;
  const tools = stored.toolPriceRecord;
  if (typeof(tools) === 'string') {
    // (as stored in Redis: JSON of an object or a list; "null" too is none, cjson's null no table)
    let parsed;
    try { parsed = JSON.parse(tools); } catch (e) { return 'toolPriceRecord is not valid JSON'; }
    if (parsed === null || typeof(parsed) !== 'object') return 'toolPriceRecord is not valid JSON';
    // (one Redis's cjson decodes but won't encode again -- 1e999 -- is no
    // record a free call can be written back to: JSON.parse reads it as
    // Infinity, which a write would turn into null)
    if (!finiteThroughout(parsed)) return 'toolPriceRecord is not valid JSON';
  } else if (tools != null && (typeof(tools) !== 'object' || !finiteThroughout(tools))) return 'toolPriceRecord is not valid JSON';
  return null;
}
// every number in a parsed value finite (a value too deep to walk: not one)
function finiteThroughout(v) {
  try {
    const walk = (x) => (typeof(x) === 'number' ? Number.isFinite(x) : (x !== null && typeof(x) === 'object') ? Object.values(x).every(walk) : true);
    return walk(v);
  } catch (e) { return false; }
}
const recordRefusal = () => new CountinghouseError('LEDGER_RECORD_INVALID');
// A key's record refused is read again from the file at most this often, so
// one repaired by hand (countinghouse-meter, another process) is served
// again with no restart, as the Redis provider's probe of a marked record
// does; and no stream of refused calls reads the file each time.
const RECORD_REREAD_MS = 1000;

// A record as Redis's hash holds it, every field kept; toolPriceRecord may
// be stored as a JSON string, as Redis stores it (review of B2).
function asRecord(stored) {
  const r = (stored != null && typeof(stored) === 'object') ? Object.assign({}, stored) : {};
  let tools = r.toolPriceRecord;
  if (typeof(tools) === 'string') {
    try { tools = JSON.parse(tools); } catch (e) { tools = {}; }
  }
  r.toolPriceRecord = (tools != null && typeof(tools) === 'object') ? tools : {};
  r.balance = (r.balance != null && Number.isFinite(+r.balance)) ? +r.balance : 0;
  return r;
}

// One charge applied to a record (asRecord's): a free call of the tool's
// spent first, else the balance drops by the cost -> the answer
function applyCharge(r, tool, cost) {
  const entry = r.toolPriceRecord[tool];
  if (entry != null && typeof(entry.count) === 'number' && entry.count > 0) {
    entry.count -= 1;
    return {tool: tool, charged: 0, balance: r.balance, remainingFreeCalls: entry.count};
  }
  r.balance -= +cost;
  return {tool: tool, charged: cost, balance: r.balance};
}

// The field of a record holding the highest seq of one journal source
// settled into it (lib/metering/journal.js; the Redis provider's hash field
// of the same name)
const settledField = (source) => `settled:${source}`;

LocalMeteringProvider.prototype.recordCall = function(apiKey, tool, cost, callback) {
  if (apiKey == null) return callback(new Error('apiKey is required'));
  if (!this.meter) {
    const id = meterId(apiKey);
    const byTool = this.calls.get(id) || new Map();
    byTool.set(tool, (byTool.get(tool) || 0) + 1);
    this.calls.set(id, byTool);
    return callback(null, {tool: tool, charged: 0, balance: null});
  }
  // A charge of exactly 0 while the ledger can't be used -- corrupt with no
  // copy here, or its last read failed (read again first, as chargeable()
  // does, so a ledger readable again is used again), or its last write
  // failed (marked: its probe, a charged call's, says when it can be
  // written again): nothing to record, so the file is not touched -- never
  // written, nor even tried (the store never replaces a file whose map it
  // doesn't know), and no lost charge of 0 is said. What is skipped: such a
  // call's free-call count, as nothing is charged. (Any other cost -- a
  // credit, one that is not the number 0 -- goes on, and fails as it did.)
  const unusableNow = () => this._chargeMark.marked() || ((this.file.isUnknownCorrupt() || this.file.isUnreadable()) && unusable(this.file) != null);
  if (typeof(cost) === 'number' && cost === 0 && unusableNow()) {
    return callback(null, {tool: tool, charged: 0, balance: null});
  }
  // The whole decision under the store lock, on the record as the file
  // holds it now: another process's charge, or a balance seeded meanwhile,
  // is never lost (review of B2), as HINCRBYFLOAT never loses one.
  let answer = null;
  this.file.update(meterId(apiKey), (stored) => {
    // (a record no charge can be written to: thrown, so the ledger is not
    // written -- json-file update() writes only after fn returns; a corrupt
    // file it was to replace may be copied aside first, as before any
    // write -- and only this key's call fails: the ledger is not marked)
    const why = recordProblem(stored);
    this._sayRecord(apiKey, meterId(apiKey), why);
    if (why != null) throw recordRefusal();
    const r = asRecord(stored);
    answer = applyCharge(r, tool, cost);
    return r;
  }, (err) => {
    // (a charge that failed to be written marks the ledger: the next billed
    // call is refused until a write succeeds -- a write's own failure, a
    // rename still refused at update()'s deadline, a lock held past it; a
    // read that failed and a corrupt file are the ledger's other states,
    // refused as they are)
    if (err != null && err.storeRead !== true && err.unknownCorrupt !== true && err.code !== 'LEDGER_RECORD_INVALID') this._chargeMark.mark(err);
    return (err != null ? callback(err) : callback(null, answer));
  });
};

// An owed charge of the billing journal, applied exactly once (the design's
// "settle"): entry {id: '<source>:<seq>', meter, tool, cost}, `meter` the
// record's own name. Under the store lock, in the one write that charges
// it, the record's `settled:<source>` field is compared and set: an entry at
// or below the seq it holds was settled already (a crash between this write
// and the journal's `settled` line), and is answered so without a write.
// Entries of one source settle in seq order (journal.owedToSettle), so one
// number per source is enough. The charge is recordCall's: a free call
// first, else the balance. -> callback(null, {applied: true, ...answer} |
// {applied: false}) | callback(err): LEDGER_RECORD_INVALID when the record
// can't take it (the entry is refused, for the operator); any other error
// is the ledger's (marked, as a charge's is), tried again later.
// opts.perEntry: the operator's settle of one unsure entry (the meter
// command), marked by a field of that entry's own (`settled:<id>`), not its
// source's: an unsure entry is settled out of seq order, after later owed
// entries of its source may have been.
LocalMeteringProvider.prototype.settleOwed = function(entry, callback, opts) {
  if (!this.meter) return callback(new Error('no ledger: nothing to settle into'));
  const at = String(entry.id).lastIndexOf(':');
  const source = String(entry.id).slice(0, at);
  const seq = Number(String(entry.id).slice(at + 1));
  if (at <= 0 || !Number.isSafeInteger(seq) || seq < 1) return callback(new Error('a journal entry id is not <source>:<seq>'));
  const field = settledField(opts != null && opts.perEntry === true ? entry.id : source);
  let answer = null;
  this.file.update(entry.meter, (stored) => {
    answer = null;
    // (the mark first: an entry it covers was settled already, and is
    // answered so even when the record has gone bad since -- never refused,
    // which would send the operator to charge it again by hand)
    const mark = (stored != null && typeof(stored) === 'object' && !Array.isArray(stored)) ? Number(stored[field]) : NaN;
    if (Number.isSafeInteger(mark) && mark >= 0 && seq <= mark) return stored;
    // (a record gone -- the operator removed it -- is never made again at
    // minus the cost: refused, for the operator)
    if (stored == null) throw recordRefusal();
    if (recordProblem(stored) != null) throw recordRefusal();
    const held = stored != null ? stored[field] : undefined;
    const done = held == null ? 0 : Number(held);
    // (a field no seq: the record can't say what it settled, so it takes nothing)
    if (!Number.isSafeInteger(done) || done < 0) throw recordRefusal();
    if (seq <= done) return stored;
    const r = asRecord(stored);
    answer = applyCharge(r, entry.tool, entry.cost);
    r[field] = seq;
    return r;
  }, (err) => {
    if (err != null && err.storeRead !== true && err.unknownCorrupt !== true && err.code !== 'LEDGER_RECORD_INVALID') this._chargeMark.mark(err);
    if (err != null) return callback(err);
    return callback(null, answer == null ? {applied: false} : Object.assign({applied: true}, answer));
  });
};

// Every failed charge of the local ledger did not land: update() writes the
// record by a temp file renamed over the ledger, and answers an error only
// when that rename did not happen (a write, a lock or a read that failed; a
// record refused before any write). The rename is the commit point.
LocalMeteringProvider.prototype.lostKind = function(err) {
  return 'owed';
};
// A charge still unanswered at exit is an update() waiting for the store
// lock (its write is synchronous once it holds it): never written.
LocalMeteringProvider.prototype.pendingKind = function() {
  return 'owed';
};

LocalMeteringProvider.prototype.chargeable = function(apiKey, callback) {
  // (without --meter nothing is recorded: every call can be)
  if (!this.meter) return callback(null);
  if (this.file.isUnknownCorrupt() || this.file.isUnreadable()) {
    const refusal = unusable(this.file);
    if (refusal != null) return callback(refusal);
  }
  return this._chargeMark.check((refusal) => {
    if (refusal != null) return callback(refusal);
    if (apiKey == null) return callback(null);
    // (the key's own record, as the file was last read: refused before the
    // call runs; recordCall checks it again under the store lock. One
    // refused is read again first, at most once a second: a record repaired
    // meanwhile is served.)
    const id = meterId(apiKey);
    let why = recordProblem(this.file.data[id]);
    // (one a charge found bad under the lock, the map read before it still
    // holding it good -- a hand edit since: refused too, never run
    // uncharged, and read again as one refused here is)
    if (why == null && this._recordsRefused.has(id)) why = this._recordsRefused.get(id);
    if (why != null && this._clock() - this._recordReadAt >= RECORD_REREAD_MS) {
      this._recordReadAt = this._clock();
      const unreadable = unusable(this.file);
      if (unreadable != null) return callback(unreadable);
      why = recordProblem(this.file.data[id]);
    }
    this._sayRecord(apiKey, id, why);
    return callback(why != null ? recordRefusal() : null);
  });
};

// A key's record refused, said once per key and reason by its fingerprint
// (never the key), and said again when it can be used: the log names the
// record, as LEDGER_RECORD_INVALID's text says, and as the Redis provider's
// per-key mark does.
LocalMeteringProvider.prototype._sayRecord = function(apiKey, id, why) {
  const was = this._recordsRefused.get(id);
  if (why === (was === undefined ? null : was)) return;
  const fp = keyFingerprint(apiKey);
  try {
    if (why != null) LOG.W(`the usage record of ${fp} can't be used (${why}); its charged calls are refused until it is repaired`);
    else LOG.I(`the usage record of ${fp} can be used again; its charged calls are served`);
  } catch (e) { /* no logger */ }
  if (why != null) this._recordsRefused.set(id, why); else this._recordsRefused.delete(id);
};

LocalMeteringProvider.prototype.checkBalance = function(apiKey, callback) {
  if (apiKey == null) return callback(new Error('apiKey is required'));
  if (!this.meter) return callback(null, {balance: null});
  // (a ledger that can't be used: its refusal, never a throw into the route,
  // never a balance from a map that never saw it whole; the store logs why,
  // once: R-store-aside-locked)
  const refusal = unusable(this.file);
  if (refusal != null) return callback(refusal);
  const stored = this.file.data[meterId(apiKey)];
  const why = recordProblem(stored, {balanceOnly: true});
  if (why != null) { this._sayRecord(apiKey, meterId(apiKey), why); return callback(recordRefusal()); }
  return callback(null, {balance: asRecord(stored).balance});
};

LocalMeteringProvider.prototype.rateLimit = function(apiKey, callback, opts) {
  // (the key's budget first, every call counted, billed or not, refused or
  // not -- a call that isn't billed still counts, CLAUDE.md; then a billed
  // call within it asks whether its charge can be written, in chargeable()'s
  // one order: corrupt, unreadable, then the mark. Over the budget, the
  // limit's answer, and the ledger is not read: the owner's ruling on the
  // final review, 11-29)
  if (this.meter && opts != null && opts.billed === true) {
    return this._limit(apiKey, (err, result) => {
      if (err == null && result != null && result.limited === true) return callback(null, result);
      // (asked inside the limiter's own callback, a later tick: a throw is
      // answered as the call's error, never left uncaught; the answer goes
      // out on its own tick, outside the mark's probe handler, so a throw of
      // the caller's own after a pass stays the caller's; and a limiter that
      // errored is answered with the ledger's own refusal when it has one,
      // never RUNTIME_BUSY for a ledger an operator must repair)
      try {
        return this.chargeable(apiKey, (refusal) => process.nextTick(() => (refusal != null ? callback(refusal) : callback(err, err == null ? result : undefined))));
      } catch (e) {
        return callback(err != null ? err : e);
      }
    });
  }
  return this._limit(apiKey, callback);
};

LocalMeteringProvider.prototype._limit = function(apiKey, callback) {
  // (the key's budget alone: a ledger that can't be used refuses a charged
  // call at chargeable(), before it runs, never run with its charge lost; a
  // call nothing charges is not refused for it -- the billing rule, one
  // answer per cost on every path)
  if (this._rateLimiter == null) return callback(null, {limited: false});
  // (its window keyed by the key's fingerprint, never the key)
  this._rateLimiter(meterId(apiKey), (err, timeLeft, actionsLeft) => {
    if (err) return callback(err);
    return callback(null, {limited: (timeLeft != null && timeLeft > 0), timeLeft: timeLeft, actionsLeft: actionsLeft, windowMs: this._rateWindowMs});
  });
};

// The calls recorded for a key and tool without --meter (tests, the usage
// report's in-memory source).
LocalMeteringProvider.prototype.callCount = function(apiKey, tool) {
  const byTool = this.calls.get(meterId(apiKey));
  return (byTool != null && byTool.get(tool) != null) ? byTool.get(tool) : 0;
};

LocalMeteringProvider.prototype.close = function() {
  if (this.file != null) this.file.close();
};

LocalMeteringProvider.slidingWindow = slidingWindow;

module.exports = LocalMeteringProvider;
// (the record check countinghouse-meter set applies before it writes a balance)
module.exports.recordProblem = recordProblem;
