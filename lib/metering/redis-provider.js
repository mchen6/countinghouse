'use strict';
// Default MeteringProvider implementation, backed by Redis: one hash per
// key, named by the key's fingerprint (lib/key-fingerprint.js meterId),
// never the key -- a Redis dump, a KEYS listing or a replica must not hand
// out keys (CLAUDE.md; B-meter-keys) -- with a `balance` field. Seeded with
// bin/countinghouse-meter.js --store redis. AuthProvider's providers are
// deliberately independent of it -- see docs/design-decisions.md's
// AuthProvider section. No answer carries the key.

const util          = require('util');
// Fails a command at once while Redis is down and reconnects however long it
// was down; the limiter has a deadline (review M5).
const {createClient, rateLimiter} = require('../redis-resilient');
const {meterId, keyFingerprint} = require('../key-fingerprint');
const MeteringProvider = require('./provider');
const options        = require('../cli-options');
const {CountinghouseError, setRetryAfter} = require('../countinghouse-error');
const {chargeMark} = require('./charge-mark');

// Each metering command's deadline: a Redis that is connected but stalled
// fails a charge within it (and marks the provider), rather than holding it.
const METER_DEADLINE_MS = 3000;
// A billed call refused while the ledger can't be reached: retry in 5 s.
const RETRY_MS = 5000;
const unreachable = () => setRetryAfter(new CountinghouseError('LEDGER_UNREACHABLE'), RETRY_MS, RETRY_MS);
// The probe that clears the mark: a write, so a Redis that answers reads but
// refuses writes (OOM, READONLY, MISCONF) keeps it; a key of its own, in the
// ledger's db, gone in a minute (never a meterId's: those begin "sha256:").
const PROBE_KEY = 'countinghouse:metering-probe';
// How long a client never yet connected is refused without an outage said:
// a start's own connect, not a Redis down. Past it, marked and said once.
const FIRST_CONNECT_MS = 10000;
// An error about one key's own record (a hash of the wrong type, a free-call
// record that isn't JSON) is that key's, never the store's: it does not mark
// the provider, or one tenant's bad record would refuse every tenant. Any
// other error -- the connection, a deadline, a refused write, one not known
// -- marks it (fail closed).
const RECORD_ERRORS = new Set(['WRONGTYPE', 'BADRECORD']);
// A Redis error's code word: node_redis's, or the one inside an error
// raised in a script, as Redis 6.2 and older wrap it ("ERR Error running
// script (call to f_...): @user_script:3: WRONGTYPE ..."), which node_redis
// reads as ERR. It is the code classified, and the one a mark's line says.
function redisCode(err) {
  if (err == null) return null;
  // (a shared error, READONLY or OOM, placed twice and dashed: "...:
  // @user_script:1: @user_script: 1: -READONLY ...")
  const inner = (err.code === 'ERR' && typeof(err.message) === 'string') ? /@user_script: ?\d+: (?:@user_script: ?\d+: )?-?([A-Z][A-Z0-9_]*)\b/.exec(err.message) : null;
  return inner != null ? inner[1] : err.code;
}
const coded = (err) => ({code: redisCode(err)});
const recordError = (err) => err != null && RECORD_ERRORS.has(redisCode(err));
// (a balance as the scripts refuse it: lib/metering/provider.js badBalance,
// the local ledger's rule too)
const {badBalance} = MeteringProvider;
// A key's record checked inside each script, so every fault of the record
// itself answers as such on any Redis (6.2 and older wrap an error raised in
// a script as "ERR Error running script ..."): a key that isn't a hash
// (WRONGTYPE), a free-call record that isn't JSON or a balance that isn't a
// number (BADRECORD). Any other error -- a refused write, memory -- passes as
// Redis says it. Leaves `record` (the free-call record) and balanceBy(n).
// (Redis 6 and older place and dash a shared error -- READONLY, OOM --
// from redis.pcall, "@user_script: 1: -READONLY ...\r\n", as checked
// against 6.2.24: taken off, so its code word comes first again)
const UNPLACED = `
local function unplaced(e)
  e = string.gsub(e, '^[^%s]*: ?%d+: ', '')
  e = string.gsub(e, '^%-', '')
  return (string.gsub(e, '[\\r\\n]+$', ''))
end
`;
// The key's free-call record, read and checked (BADRECORD): leaves `record`.
// Shared by the charge scripts and countinghouse-meter set's.
const FREE_CALL_RECORD = `
local raw = redis.call('HGET', KEYS[1], 'toolPriceRecord')
local record = {}
if raw then
  local ok, parsed = pcall(cjson.decode, raw)
  -- (one Redis's cjson decodes but won't encode -- 1e999, NaN -- is no
  -- record a free call can be written back to)
  if not ok or type(parsed) ~= 'table' or not pcall(cjson.encode, parsed) then
    return redis.error_reply('BADRECORD toolPriceRecord is not valid JSON')
  end
  record = parsed
end
`;
const RECORD_CHECKS = `${UNPLACED}
local t = redis.call('TYPE', KEYS[1])['ok']
if t ~= 'none' and t ~= 'hash' then
  return redis.error_reply('WRONGTYPE the usage record is not a hash')
end
${FREE_CALL_RECORD}local balance = redis.call('HGET', KEYS[1], 'balance')
if balance then
  local n = tonumber(balance)
  if not n or n ~= n or n == math.huge or n == -math.huge
      or string.find(balance, '^%s') or string.find(balance, '%s$') then
    return redis.error_reply('BADRECORD the balance is not a number')
  end
end
local function balanceBy(n)
  local r = redis.pcall('HINCRBYFLOAT', KEYS[1], 'balance', n)
  if type(r) == 'table' and r.err then
    local e = unplaced(r.err)
    -- (a balance Redis's own parser refuses, however Lua's read it)
    if string.find(e, 'hash value is not a float', 1, true) or string.find(e, 'increment would produce', 1, true) then
      return nil, 'BADRECORD the balance is not a number'
    end
    return nil, e
  end
  return r
end
`;

// countinghouse-meter set's one step (bin/countinghouse-meter.js), the
// check and the write together: a key that isn't a hash is refused with its
// type (WRONGTYPE <type>), never deleted; a free-call record that can't be
// used is refused (BADRECORD), unless ARGV[2] is '1' (--resetFreeCalls, an
// operator's explicit act), which writes it empty with the balance: the
// key's remaining free calls cleared for good. A balance is set whatever the
// one there was. KEYS[1] the key's record (meterId); ARGV[1] the balance.
const SET_BALANCE_SCRIPT = `
local t = redis.call('TYPE', KEYS[1])['ok']
if t ~= 'none' and t ~= 'hash' then
  return redis.error_reply('WRONGTYPE ' .. t)
end
if ARGV[2] == '1' then
  redis.call('HSET', KEYS[1], 'balance', ARGV[1], 'toolPriceRecord', '{}')
  return 1
end
${FREE_CALL_RECORD}
redis.call('HSET', KEYS[1], 'balance', ARGV[1])
return 1
`;

// One key's record, probed: a hash (or none yet) whose free-call record is
// JSON, then a zero write to its balance -- it succeeds only where a charge
// would. Answers WRONGTYPE or BADRECORD as the record script does.
const RECORD_PROBE_SCRIPT = `${RECORD_CHECKS}
local after, failed = balanceBy(0)
if failed then return redis.error_reply(failed) end
return after
`;
// A key whose own record failed (of the wrong type, a free-call record that
// isn't JSON): refused before its billed calls run, LEDGER_RECORD_INVALID,
// not retryable -- a record stays so until someone repairs it, and a retry
// would only loop (business, 11-27). LEDGER_UNWRITABLE is for store-wide
// write failures that pass.
const recordRefusal = () => new CountinghouseError('LEDGER_RECORD_INVALID');

// The tool-name encoding is the provider interface's (lib/metering/
// provider.js), so code that needs only the name (the local store, LM1)
// loads no Redis client library.
const {encodeLegacyTool} = MeteringProvider;

// recordCall's whole decision runs inside this script because it has to be
// one step. It used to be an HMGET followed by an HMSET, and calls that
// overlapped -- a composite fanning hops out through Promise.all is enough --
// all read the same balance and all wrote the same result, so ten hops
// charged for two. The same race let one free-call quota be spent by every
// overlapping caller at once.
//
// KEYS[1] the key's record (meterId); ARGV[1] tool, ARGV[2] cost.
//
// Returns [free, balance, remainingFreeCalls]. balance travels as a string
// because a Lua number is truncated to an integer on its way out of Redis.
const RECORD_CALL_SCRIPT = `
local tool = ARGV[1]
${RECORD_CHECKS}
local entry = record[tool]
if type(entry) == 'table' and type(entry.count) == 'number' and entry.count > 0 then
  entry.count = entry.count - 1
  -- (encodable: RECORD_CHECKS refused one that isn't, and a finite count less one stays so)
  redis.call('HSET', KEYS[1], 'toolPriceRecord', cjson.encode(record))
  return {1, redis.call('HGET', KEYS[1], 'balance') or '0', entry.count}
end
local after, failed = balanceBy(-tonumber(ARGV[2]))
if failed then return redis.error_reply(failed) end
return {0, after, 0}
`;

// An owed charge of the billing journal settled (lib/metering/journal.js):
// recordCall's charge and the record's `settled:<source>` mark, compared and
// set in one script, so an entry is charged once however often it is sent
// (a reply lost, a settle run again after a stop). The charge is written
// before the mark: once a script has written, Redis lets it finish (no OOM
// refusal midway), so the mark is never left without its charge; a failed
// charge writes nothing.
//
// KEYS[1] the record (meterId); ARGV[1] tool, ARGV[2] cost, ARGV[3] the mark's
// field, ARGV[4] the entry's seq. Returns [0] when the mark holds this seq
// or a later one (settled already), else [1, free, balance, remainingFreeCalls].
const SETTLE_SCRIPT = `
local tool = ARGV[1]
-- (the mark first: an entry it covers was settled already, answered so even
-- when the record has gone bad since)
local kind = redis.call('TYPE', KEYS[1])['ok']
if kind == 'hash' then
  local m = tonumber(redis.call('HGET', KEYS[1], ARGV[3]))
  if m and m == math.floor(m) and m >= 0 and tonumber(ARGV[4]) <= m then return {0} end
end
-- (a record gone -- the operator removed the key's record -- is never made
-- again at minus the cost: refused, for the operator)
if kind == 'none' then return redis.error_reply('BADRECORD the usage record is gone') end
${RECORD_CHECKS}
local seq = tonumber(ARGV[4])
local done = redis.call('HGET', KEYS[1], ARGV[3])
if done then
  local n = tonumber(done)
  if not n or n ~= math.floor(n) or n < 0 then
    return redis.error_reply('BADRECORD a settled mark is not a seq')
  end
  if seq <= n then return {0} end
end
local entry = record[tool]
if type(entry) == 'table' and type(entry.count) == 'number' and entry.count > 0 then
  entry.count = entry.count - 1
  redis.call('HSET', KEYS[1], 'toolPriceRecord', cjson.encode(record))
  redis.call('HSET', KEYS[1], ARGV[3], ARGV[4])
  return {1, 1, redis.call('HGET', KEYS[1], 'balance') or '0', entry.count}
end
local after, failed = balanceBy(-tonumber(ARGV[2]))
if failed then return redis.error_reply(failed) end
redis.call('HSET', KEYS[1], ARGV[3], ARGV[4])
return {1, 0, after, 0}
`;

// Whether a failed charge surely did not land, for the billing journal:
// - a reply Redis gave whose code says the command did not run or wrote
//   nothing (NOT_RUN_CODES: the script refused the record, or Redis refused
//   the script -- OOM, READONLY, a load or a script still running): every
//   write in the scripts comes last, after every check. Any other reply --
//   a bare ERR, which a proxy in front of Redis (twemproxy, Envoy) may
//   synthesize after a command that ran -- is not placed;
// - a command node_redis never sent (an AbortError of a queue not yet sent:
//   the client not connected, closed, or its first connect given up): its
//   message lacks node_redis's "It might have been processed." (index.js
//   flush_and_error), which it adds to every command it had sent.
// Anything else -- a command sent whose reply was lost (UNCERTAIN_STATE, a
// connection dropped, a deadline: REDIS_COMMAND_TIMEOUT), or an error of a
// kind not known -- may have landed: unsure, never owed.
const MAY_HAVE_RUN = /It might have been processed\./;
const NOT_RUN_CODES = new Set(['BADRECORD', 'WRONGTYPE', 'OOM', 'READONLY', 'MISCONF', 'LOADING', 'BUSY', 'NOSCRIPT', 'NOPERM', 'NOAUTH', 'MASTERDOWN']);
function surelyNotLanded(err) {
  if (err == null || typeof(err) !== 'object') return false;
  // (placed by the error's own fields, node_redis's names: the library is
  // named only where a store is made -- store 02)
  if (err.name === 'AbortError') return (err.code === 'NR_CLOSED' || err.code === 'CONNECTION_BROKEN') && !MAY_HAVE_RUN.test(String(err.message));
  return err.name === 'ReplyError' && NOT_RUN_CODES.has(redisCode(err));
}

function RedisMeteringProvider(opts) {
  MeteringProvider.call(this);
  opts = opts || {};

  this.redisClient = opts.redisClient || createClient(
    opts.redisUrl || options.redisUrl,
    {db: opts.redisDb != null ? opts.redisDb : 12},
    undefined, {commandDeadlineMs: METER_DEADLINE_MS}
  );
  // Whether a charge can be recorded now: marked by a charge that fails, or
  // by a client that isn't connected; cleared by a probe write that
  // succeeds (the probe key set, at most one a second: under Redis ACLs the
  // runtime's user needs write access to that key, PROBE_KEY, or the mark
  // never clears). Its lines name the code only, never a URL or a
  // credential.
  const client = this.redisClient;
  this._chargeMark = chargeMark({
    now: opts.now,
    probe: (cb) => client.set(PROBE_KEY, '1', 'PX', 60000, (err) => cb(err)),
    refusal: unreachable,
    marked: (code) => `the usage ledger (Redis) can't be reached (${code}); charged calls are refused until it answers`,
    cleared: () => 'the usage ledger (Redis) answers again; charged calls are served'
  });
  // One key's own record that failed a charge: a mark of its own, by its
  // meterId (never the key), so only that key is refused; probed at most
  // once a second with RECORD_PROBE_SCRIPT, and forgotten once clear.
  this._recordMarks = new Map();
  this._now = opts.now;
  this._everReady = client.ready === true;
  // (monotonic unless a test gives one: as the marks')
  this._clock = typeof(opts.now) === 'function' ? opts.now : () => performance.now();
  this._startedAt = this._clock();
  if (typeof(client.on) === 'function') client.on('ready', () => { this._everReady = true; });

  this._rateLimiter = null;
  // (the window, said with each refusal: a retry hint is clamped to it)
  this._rateWindowMs = opts.rateLimitIntervalMs || 1000;
  if (opts.rateLimitMaxPerInterval != null) {
    this._rateLimiter = rateLimiter({
      redis: this.redisClient,
      namespace: 'meteringRateLimiter',
      interval: this._rateWindowMs,
      maxInInterval: opts.rateLimitMaxPerInterval
    });
  }
}

util.inherits(RedisMeteringProvider, MeteringProvider);

RedisMeteringProvider.prototype.checkBalance = function(apiKey, callback) {
  // guard here (not just at each HTTP/MCP call site) so any caller gets a
  // clean error instead of node_redis's confusing "invalid argument type"
  // message when apiKey is null/undefined.
  if (apiKey == null) return callback(new Error('apiKey is required'));

  this.redisClient.hmget(meterId(apiKey), 'balance', (err, results) => {
    // (a store that can't answer: the catalogued, retryable refusal, never
    // node_redis's own code or message)
    if (err) {
      if (recordError(err)) {
        this._markRecord(apiKey, coded(err));
        return callback(recordRefusal());
      }
      this._chargeMark.mark(coded(err));
      return callback(unreachable());
    }
    if (badBalance(results[0])) {
      this._markRecord(apiKey, {code: 'BADRECORD'});
      return callback(recordRefusal());
    }
    const balance = (results[0] != null) ? +results[0] : 0;
    return callback(null, {balance: balance});
  });
};

// Free calls are counted per tool under the record's `toolPriceRecord`
// field, keyed by the caller-supplied `tool` identifier; a call with none
// left is charged to `balance`. (The old `devices` field and its seeding
// from a legacy price record are gone: nothing wrote it since the
// AuthProvider refactor, and under a record named by meterId nothing ever
// could -- B-meter-keys (1); no shims, CLAUDE.md.)
RedisMeteringProvider.prototype.recordCall = function(apiKey, tool, cost, callback) {
  if (apiKey == null) return callback(new Error('apiKey is required'));

  return this.redisClient.eval(RECORD_CALL_SCRIPT, 1, meterId(apiKey), tool, cost, (err, reply) => {
    // (a charge that fails marks the provider: the next billed call is
    // refused until a probe write succeeds)
    if (err) {
      if (recordError(err)) this._markRecord(apiKey, coded(err));
      else this._chargeMark.mark(coded(err));
      return callback(err);
    }
    if (reply[0] !== 1) {
      // (a paid charge recorded: that key's balance can be charged, whatever
      // its mark said -- a free call writes no balance, so shows nothing)
      const own = this._recordMarks.get(meterId(apiKey));
      if (own != null) own.mark.clear();
    }

    if (reply[0] === 1) {
      return callback(null, {
        tool: tool, charged: 0, balance: +reply[1],
        remainingFreeCalls: reply[2]
      });
    }
    return callback(null, {tool: tool, charged: cost, balance: +reply[1]});
  });
};

RedisMeteringProvider.prototype.lostKind = function(err) {
  return surelyNotLanded(err) ? 'owed' : 'unsure';
};

// An owed charge of the billing journal, applied once (SETTLE_SCRIPT): entry
// {id: '<source>:<seq>', meter, tool, cost}. -> callback(null, {applied:
// true, ...answer} | {applied: false}) | callback(err): LEDGER_RECORD_INVALID
// when the record can't take it (the entry is refused, for the operator);
// any other error is the store's (marked, as a charge's is), tried again
// later -- safely, a lost reply included: the mark refuses a second charge.
// opts.perEntry: as the local provider's (a field of the entry's own).
RedisMeteringProvider.prototype.settleOwed = function(entry, callback, opts) {
  const at = String(entry.id).lastIndexOf(':');
  const source = String(entry.id).slice(0, at);
  const seq = Number(String(entry.id).slice(at + 1));
  if (at <= 0 || !Number.isSafeInteger(seq) || seq < 1) return callback(new Error('a journal entry id is not <source>:<seq>'));
  const field = `settled:${opts != null && opts.perEntry === true ? entry.id : source}`;
  return this.redisClient.eval(SETTLE_SCRIPT, 1, entry.meter, entry.tool, entry.cost, field, seq, (err, reply) => {
    if (err) {
      if (recordError(err)) return callback(recordRefusal());
      this._chargeMark.mark(coded(err));
      return callback(err);
    }
    if (reply[0] !== 1) return callback(null, {applied: false});
    if (reply[1] === 1) return callback(null, {applied: true, tool: entry.tool, charged: 0, balance: +reply[2], remainingFreeCalls: reply[3]});
    return callback(null, {applied: true, tool: entry.tool, charged: entry.cost, balance: +reply[2]});
  });
};

RedisMeteringProvider.prototype.chargeable = function(apiKey, callback) {
  // (a client that isn't connected fails every command at once: refused
  // before any is sent, and marked, so the probe says when it is back)
  if (this.redisClient.ready !== true) {
    // (not yet connected the first time: refused, retryably, but no outage
    // to mark or say -- until FIRST_CONNECT_MS has passed, a wrong
    // --redisUrl's, say, then marked and said as any)
    if (!this._everReady && this._clock() - this._startedAt < FIRST_CONNECT_MS) return callback(unreachable());
    this._chargeMark.mark({code: 'NR_CLOSED'});
  }
  return this._chargeMark.check((refusal) => {
    if (refusal != null) return callback(refusal);
    const own = (apiKey != null) ? this._recordMarks.get(meterId(apiKey)) : null;
    return own != null ? own.mark.check(callback) : callback(null);
  });
};

// A charge or a balance that failed on the key's own record: that key marked.
RedisMeteringProvider.prototype._markRecord = function(apiKey, err) {
  const id = meterId(apiKey);
  let own = this._recordMarks.get(id);
  if (own == null) {
    const fp = keyFingerprint(apiKey);
    const client = this.redisClient;
    const marks = this._recordMarks;
    const store = this._chargeMark;
    // (forgotten once the mark has cleared, never before: a failure while
    // its probe was out keeps it, and says nothing twice)
    own = {mark: chargeMark({
      now: this._now,
      // (a probe that fails is a failure of its own: one that isn't the
      // record's is the store's too, marked there)
      probe: (cb) => client.eval(RECORD_PROBE_SCRIPT, 1, id, (e) => {
        if (e != null) {
          if (!recordError(e)) store.mark(coded(e));
          // (cleared and forgotten while out -- a paid charge landed -- its
          // failure is that key's mark again, never one no check finds)
          const now = marks.get(id);
          if (now == null) marks.set(id, own);
          (now != null ? now : own).mark.mark(coded(e));
        }
        cb(e);
      }),
      // (final only while the last failure was the record's own; while its
      // probe is out, or after one the store failed, refused retryably)
      // (an asker whose own probe failed is answered by that failure: the
      // mark's code may be a newer mark's by then)
      refusal: ({probing, err}) => {
        const code = (err != null) ? redisCode(err) : own.mark.code();
        return (probing || !RECORD_ERRORS.has(code)) ? unreachable() : recordRefusal();
      },
      marked: (code) => `the usage record of ${fp} can't be read (${code}); its charged calls are refused until it is repaired`,
      cleared: () => {
        marks.delete(id);
        return `the usage record of ${fp} can be read again; its charged calls are served`;
      }
    })};
    this._recordMarks.set(id, own);
  }
  own.mark.mark(err);
};

RedisMeteringProvider.prototype.rateLimit = function(apiKey, callback, opts) {
  // (the key's budget first, every call counted; then a billed call within it
  // asks whether its charge can be recorded. Over the budget, the limit's
  // answer, and the charge is not asked about: the owner's ruling on the
  // final review, 11-29)
  if (opts != null && opts.billed === true) {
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

RedisMeteringProvider.prototype._limit = function(apiKey, callback) {
  if (this._rateLimiter == null) return callback(null, {limited: false});

  // (the limiter's Redis key is its namespace and this id: the key's
  // fingerprint, never the key -- the limiter PR's medium, 5)
  this._rateLimiter(meterId(apiKey), (err, timeLeft, actionsLeft) => {
    if (err) return callback(err);
    return callback(null, {
      limited: (timeLeft != null && timeLeft > 0),
      timeLeft: timeLeft,
      actionsLeft: actionsLeft,
      windowMs: this._rateWindowMs
    });
  });
};

RedisMeteringProvider.encodeLegacyTool = encodeLegacyTool;

module.exports = RedisMeteringProvider;
// (for the tests: the code read from an error, the scripts' place-stripping function)
module.exports.redisCode = redisCode;
// (the billing journal's placing of a failed charge, for its tests)
module.exports.surelyNotLanded = surelyNotLanded;
module.exports.UNPLACED = UNPLACED;
module.exports.SET_BALANCE_SCRIPT = SET_BALANCE_SCRIPT;
module.exports.FIRST_CONNECT_MS = FIRST_CONNECT_MS;
