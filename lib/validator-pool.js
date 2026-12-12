// The validator pool (lean worker step 1(b), as the reviewer corrected it on
// #152, 2026-11-13): a module's input and output are validated in one of a
// few shared validator workers (lib/validator-worker.js), never on the main
// thread and never in the module's own worker.
//
// - Workers: --validatorWorkers (default one per spare CPU, 2 to 4), each
//   with resource limits. A worker that misses a request's deadline, or
//   ends, is replaced at once (only workers that keep ending before they are
//   ready back off). One more, the spare, is kept started and idle from the
//   start, to take a replaced one's place at once; it warms no module.
// - Homes (2026-11-14): a module's schemas are compiled at load on one
//   validator, its home (homeIndex: FNV-1a of its name, modulo the pool's
//   size), not on every one; each validator once held every module, about
//   1.1 MB per module per validator. A request goes to a free validator that
//   has its action compiled (its home first), else to its home when that is
//   free, else to any free validator, which compiles the action on that
//   first check (under the compile budget for a call with a deadline of its
//   own, else under the call's deadline; past it: refused, no strike, and
//   the compile goes on in the background), and keeps it. Homes decide
//   only where a request goes; the fairness rules below decide whether it
//   starts. A replacement compiles its slot's home modules in the background
//   before it takes a call; the spare, taking a place, serves at once and
//   compiles that slot's home modules as their checks come. Every validator
//   primes itself on a module of its own before it is ready
//   (lib/validator-worker.js), so a module's first compile there is quick.
// - Fairness between tenants (the review of #165): one queue per module,
//   served round-robin across modules; a module holds at most all but one
//   of the validators that are up (ready, and compiling nothing in the
//   background), besides any it still runs on one leaving the pool (a
//   resize's); one caller has one validation in flight across the pool.
//   A caller is a client call's R2-1 caller id (u_..., never a key), or, for
//   a hop, the CALLING MODULE (module:<name>), so a module cannot spread its
//   hops over its end users' ids. A worker takes one request at a time.
// - An input's stall is held against its caller, never the module: 3 in a
//   sliding 5 minutes and that caller's calls to that module are refused
//   VALIDATION_CALLER_THROTTLED for a minute, and a caller whose input
//   stalled lately never takes the pool's last free validator nor its
//   module's last share. A module's OWN output or compile stall cools the
//   module down for a second and, for ten seconds, refuses its requests with
//   under a quarter of their budget left unstarted.
// - The deadline, --validationTimeoutMs (default 1000), runs from when the
//   request is queued: queue wait plus run. Past it the call is refused
//   VALIDATION_TIMEOUT (naming the module, the action and the side, never a
//   key or a value) and logged; a request still queued is dropped, never
//   validated and never sent on; one running has its worker replaced, unless
//   its answer is already waiting on this thread: a pause of this thread is
//   not the validator's stall (runDeadline). A check whose action is not
//   compiled in the validator it lands on (a replacement, the spare that
//   took a place, a spill), for a call with a deadline of its own, waits for
//   that compile under the compile budget, never the call's deadline; the
//   check itself then has its own deadline from when it is sent. A request
//   queued behind such a compile of its caller's or its module's (which
//   holds the caller's one validation in flight, or the module's share)
//   waits until that compile's end, its bound moved once, and then two check
//   deadlines more (that compile's check, then its own); otherwise at most
//   timeoutMs. So at most timeoutMs, or up to a compile's end and two check
//   deadlines, queued; compileMs compiling; timeoutMs checking. A compile is the runtime's own
//   wait: past its budget the call is refused with no strike, never a
//   caller's stall. With no deadline of its own (a job run with no time
//   limit, a prompt's arguments, a question's answer), a compile counts
//   within the request's own deadline, as before.
// - A validator idle IDLE_WARM_MS or more (its memory may have been paged
//   out: a long-idle runtime's first check took seconds) is warmed up
//   before a request a client waits on: a fixed check of the worker's own,
//   never the caller's value nor any module's schema, under the compile
//   budget; the request's own deadline then starts. A warm-up past its
//   budget is the runtime's fault: the validator is replaced, with no strike
//   and no caller stall, and the request goes back to the head of its queue.
//   A request queued behind a warm-up of its caller's or its module's waits
//   for it as for a compile. With every validator then replaced and none up,
//   the wait for one to start is the runtime's own too: under the call's own
//   deadline and START_WAIT_LIMIT compile budgets, once per request. A
//   request with no deadline of its own (a question's answer, a prompt's
//   arguments, a check with no time limit) has, from its first warm-up, at
//   most START_WAIT_LIMIT compile budgets in all for its warm-ups and the
//   waits between them, then VALIDATION_TIMEOUT; one let go at
//   that bound leaves its validator warming up, never replaced for it.
// - A call's own deadline (notAfter, its request timer's) bounds every one
//   of those waits, a moment after it (CALL_DEADLINE_MARGIN_MS) so the
//   call's timer answers first: a check never outlives its call, and a call
//   past its deadline is never sent to its module.
// - Compiling has its own budget, --validationCompileMs (default 10000): a
//   module's actions are compiled at load (warm), and refused past it
//   (MODULE_ASSEMBLY_FAIL, stage schemaCompile). A call whose action is still
//   compiling in its validator past the compile budget (or, with no deadline
//   of its own, past its own deadline) is refused with no strike, and the
//   compile goes on in the background, up to three budgets from its start.
// - Strikes: an output's timeout and a compile's count against the module
//   (its own schema or output did it); an input's does not (any caller can
//   send a slow input), nor a wait in the queue. 3 strikes in 5 minutes
//   quarantine the module by name: VALIDATION_QUARANTINED until an operator
//   loads it again (a supervisor's restart does not clear it).
// - The value checked is the structured clone posted to the worker: exactly
//   what the module's worker receives.
'use strict';

const path = require('path');
const {Worker} = require('worker_threads');
const options = require('./cli-options');
// a validator outlives the request that may have started it (lib/unauth-limit.js)
const {outsideRequest} = require('./unauth-limit');
const LOG = require('./logger');
const {CountinghouseError} = require('./countinghouse-error');

const WORKER_FILE = path.join(__dirname, 'validator-worker.js');
const RESOURCE_LIMITS = {maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4};
// A validator unpacks a hop's result (lean worker step 2), as large as
// --maxOutputBytes (at most 256 MiB): its heap is four times the cap and 64 MB
// more (a value's heap is larger than its bytes; ajv works beside it), and
// never under RESOURCE_LIMITS'.
function resourceLimitsFor(maxOutputBytes) {
  const capMb = Number.isInteger(maxOutputBytes) && maxOutputBytes > 0 ? Math.ceil(maxOutputBytes / (1024 * 1024)) : 0;
  return Object.assign({}, RESOURCE_LIMITS, {maxOldGenerationSizeMb: Math.max(RESOURCE_LIMITS.maxOldGenerationSizeMb, capMb * 4 + 64)});
}
const STRIKES = 3;
const STRIKE_WINDOW_MS = 5 * 60 * 1000;
// A replaced validator's replacement starts at once. Only a worker that
// ends before it is ready (a crash at start) makes the next start wait,
// longer each time in a row, up to RESPAWN_MAX_MS (the review of #165).
const RESPAWN_BASE_MS = 100;
const RESPAWN_MAX_MS = 5000;
// After one of a module's OWN requests stalls a validator (an output's check
// or a compile: the module's own schema or answer), the module gets no
// validator for COOLDOWN_MS, and for STALL_MEMORY_MS a request of its with
// under MIN_START_SHARE of its budget left is not started. An input's stall
// does none of this (any caller can send one: the review of #165, HIGH 1).
const COOLDOWN_MS = 1000;
const MIN_START_SHARE = 0.25;
const MIN_START_MS = 50;
const STALL_MEMORY_MS = 10000;
// An input's stall is held against its CALLER, by the R2-1 caller id (u_...,
// never a key): CALLER_STALLS within CALLER_STALL_WINDOW_MS, and that
// caller's calls to that module are refused VALIDATION_CALLER_THROTTLED for
// CALLER_COOLDOWN_MS. No one else's are.
const CALLER_STALLS = 3;
const CALLER_STALL_WINDOW_MS = 5 * 60 * 1000;
const CALLER_COOLDOWN_MS = 60 * 1000;
// Validations one caller may have in flight across the pool (the review of
// #165, HIGH 2): one key's flood cannot hold the pool.
const PER_CALLER_IN_FLIGHT = 1;

// why a request was refused, when its validator's worker ended under it
const ENDED = 'its end';
// The why of a request its call's own deadline ended (said in the log only:
// the call's request timer has answered it by then)
const CALL_DEADLINE = 'its call\'s own deadline';
// How long after a call's own deadline its check is let go: the call's
// request timer answers first, in its own words
const CALL_DEADLINE_MARGIN_MS = 50;
// how long req's check has run: the larger of the wall clock's and a
// monotonic clock's measure, so a wall-clock step back never shortens it; a
// request never sent has run nothing
const ranOf = (req) => {
  const wall = (req.startedAt != null) ? Date.now() - req.startedAt : 0;
  const mono = (req.startedMono != null) ? performance.now() - req.startedMono : 0;
  return Math.max(wall, mono);
};
// req's call's own deadline now (ms since the epoch), or null: given as a
// number or read through a getter (a session's tightening moves it earlier)
const notAfterOf = (req) => {
  const n = (req.meta == null) ? null : (typeof req.meta.notAfter === 'function') ? req.meta.notAfter() : req.meta.notAfter;
  return Number.isFinite(n) ? n : null;
};
const hasNotAfter = (notAfter) => typeof notAfter === 'function' || Number.isFinite(notAfter);
// A validator idle this long is warmed up before a request a client waits
// on (the review of the long-idle runtime's refusals: a page-out can begin
// within a minute under memory pressure, and a warm validator's warm-up is
// one quick round trip; a busy one is never idle)
const IDLE_WARM_MS = 60 * 1000;
// A validator that can take a request now or once its current one is done:
// ready, not ending or draining, and not compiling in the background
const isUp = (s) => s != null && s.ready && !s.ending && !s.draining && s.background.size === 0;
// ms, or less: what is left of it before req's call's own deadline (and the
// margin after it), when the call has one
// (`now`: the caller's own reading of the clock, the one its bound is set from, so a bound capped here ends at the
// call's deadline exactly, never a moment past or short of it)
const capped = (req, ms, now = Date.now()) => {
  const n = notAfterOf(req);
  return (n != null) ? Math.max(0, Math.min(ms, n + CALL_DEADLINE_MARGIN_MS - now)) : ms;
};

// A refusal made here, decoded as a worker's reply is (replyFields, then
// fromReplyFields), so every caller sees it as it sees any other.
const asReply = (err, data = null) => [CountinghouseError.fromReplyFields(CountinghouseError.replyFields(err)), data];

// A quarantined module's refusal, with what clears it where this runtime
// runs: the user's own restart command on a shared runtime (a client's
// restart attaches to the same one), the client's restart under --stdio, an
// operator's load of the module elsewhere. Only a restart is named to a local
// user: a pack turned off and on clears a part only if nothing else loaded
// holds it.
// (The bare command: a calling module reads a hop's refusal, and the launcher
// is a path outside its root, as lib/held-back.js says of terminalCommand.)
function clearsText() {
  if (require('./sessions').shared() === true) return 'Restarting countinghouse clears this: run `ch-local restart` in your own terminal.';
  return options.stdio === true ? 'Restarting your client clears this.' : 'Loading the module again clears this.';
}
const quarantinedError = (name) => CountinghouseError.withFields('VALIDATION_QUARANTINED', {module: name, strikes: STRIKES, minutes: STRIKE_WINDOW_MS / 60000, clears: clearsText()});

// What a start that threw said (a system's or Node's message: a path or an
// errno, never a module's data, which no worker has been given yet).
function startErrorText(e) {
  return String((e != null && e.message != null) ? e.message : e);
}
// A start that threw for want of a thread or memory (Node's
// ERR_WORKER_INIT_FAILED, a RangeError), which may pass; anything else (an
// option that cannot be cloned, a bad limit) will not.
function wantsResources(e) {
  return e != null && (e.code === 'ERR_WORKER_INIT_FAILED' || e instanceof RangeError);
}

// The delay before a worker's replacement starts, after `recent` workers in a
// row ended before they were ready: none for a first, then 100 ms, doubling,
// up to 5 s.
function respawnDelay(recent) {
  if (recent <= 1) return 0;
  return Math.min(RESPAWN_MAX_MS, RESPAWN_BASE_MS * 2 ** (recent - 2));
}

// A module's home validator: FNV-1a (32 bits) of its name, modulo the
// pool's size. By name, so a module's restarts (a new key each) keep it, and
// by slot index, so a replaced validator's successor keeps its modules.
function homeIndex(name, size) {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(String(name), 'utf8')) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % size;
}

// The default pool size (the review of #165): one validator per spare CPU,
// at least 2 and at most 4.
function defaultValidatorWorkers(cpus = require('os').cpus().length) {
  return Math.max(2, Math.min(4, cpus - 1));
}

function ValidatorPool(opts) {
  const o = opts || {};
  this.size = Number.isInteger(o.size) && o.size > 0 ? o.size : 2;
  this.timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 1000;
  this.compileMs = Number.isFinite(o.compileMs) && o.compileMs > 0 ? o.compileMs : 10000;
  this.workerOptions = o.workerOptions || {};
  this.resourceLimits = resourceLimitsFor(o.maxOutputBytes);
  this.resizeWaitMs = Number.isFinite(o.resizeWaitMs) && o.resizeWaitMs > 0 ? o.resizeWaitMs : RESIZE_SLOT_WAIT_MS;
  this.perCaller = Number.isInteger(o.perCaller) && o.perCaller > 0 ? o.perCaller : PER_CALLER_IN_FLIGHT;
  // how long a load's request waits in the queue for a validator
  // (LOAD_QUEUE_MAX_MS; a test may give less)
  this.loadQueueMs = Number.isFinite(o.loadQueueMs) && o.loadQueueMs > 0 ? o.loadQueueMs : LOAD_QUEUE_MAX_MS;
  this.callerCooldownMs = Number.isFinite(o.callerCooldownMs) && o.callerCooldownMs > 0 ? o.callerCooldownMs : CALLER_COOLDOWN_MS;
  this.modules = new Map();      // key -> {name, apiText, schemaText}
  this.queues = new Map();       // key -> [request], in arrival order
  this.order = [];               // keys with requests, round-robin
  this.busy = new Map();         // key -> validators it holds
  this.strikes = new Map();      // module name -> [times]
  this.quarantined = new Set();  // module names
  this.respawns = [];            // times of replacements (the tests read it)
  this.startFailures = 0;        // workers in a row that ended before they were ready
  // the queued requests a warm-up overrun left to wait for a validator to start (requeueWarm): each one's mark ends
  // when a validator is up (dispatch) or takes it (start), or it is answered (finish)
  this.freshWaits = new Set();
  this.startThrows = 0;          // starts in a row that threw (spawn): their own backoff, never startFailures'
  this.callerBusy = new Map();   // caller id -> validations in flight
  this.callerStalls = new Map(); // caller id + module name -> [times its inputs stalled a validator]
  this.callerBlocked = new Map(); // caller id + module name -> until when its calls are refused
  this.callerStalledAt = new Map(); // caller id -> when its input last stalled a validator
  this.cooldown = new Map();     // key -> until when its requests wait (COOLDOWN_MS)
  this.stalledAt = new Map();    // key -> when one of its requests last stalled a validator
  this.logged = new Set();       // module name and level of an ajv line logged
  this.nextId = 1;
  this.stats = {sent: 0, warmups: 0};   // checks and warm-ups posted to a worker (the tests read them)
  this.lettingGo = new Set();    // requests past their call's deadline, refused a moment after it (refuseAtCallEnd)
  this.closed = false;
  this.slots = [];
  this.spare = null;
  // (the first starts: one that throws for any reason but want of a thread or
  // memory is a fault of the options, which no retry mends: the pool is not
  // made, and what it had started is ended)
  this.making = true;
  try {
    for (let i = 0; i < this.size; i++) this.slots.push(this.spawn(0));
    // One more, started and idle: a replaced validator's place is taken at
    // once by a ready one, so a replacement's start (about a second) never
    // leaves the pool short, when fairness needs a validator free.
    this.spare = this.spawn(0);
  } catch (e) {
    this.close();
    throw e;
  } finally {
    this.making = false;
  }
}

// replacement: true for a validator that takes a replaced one's place; it
// warms its slot's home modules before it takes a call. The first
// validators and the spare serve at once: a module is compiled at its load
// on its home (warm), and elsewhere as its checks land there.
ValidatorPool.prototype.spawn = function(delayMs, replacement = false) {
  // compiled: key -> Set of 'serviceID\nactionName', or 'all'
  // background: id -> key, a module's actions compiled in the background
  // (backgroundWarm), answered whatever the slot is doing
  // limitMb: the heap this slot's worker is started with (a resize replaces
  // a slot below the pool's current one); draining: a resize's, taking no
  // new request; sent: checks posted to it (the tests read it)
  // startError: what its last start threw, while it is tried again (null once a worker is made)
  const slot = {worker: null, startError: null, loaded: new Set(), compiled: new Map(), promptsDerived: new Set(), background: new Map(), current: null, ending: false, ready: false, replacement: replacement, sent: 0,
    limitMb: this.resourceLimits.maxOldGenerationSizeMb, draining: false, lastActiveAt: Date.now()};
  const start = () => {
    // a slot retired before its delayed start (a resize) never starts
    if (this.closed || slot.ending) return;
    // the limits current when it starts (a delayed start after a resize
    // takes the new ones)
    slot.limitMb = this.resourceLimits.maxOldGenerationSizeMb;
    let worker = null;
    try {
      worker = this.newWorker();
    } catch (e) {
      if (this.making && !wantsResources(e)) throw e;
      // no thread or memory to start one now (ERR_WORKER_INIT_FAILED, a RangeError), or a later start that throws: the
      // place is kept, its start tried again after the backoff (set before the log, which may throw); said for the first
      // in a row, then once per doubling
      this.startThrows += 1;
      const ms = Math.max(RESPAWN_BASE_MS, respawnDelay(this.startThrows));
      slot.startError = e;
      setTimeout(start, ms).unref();
      if ((this.startThrows & (this.startThrows - 1)) === 0) {
        LOG.E(new Error(`validator: a validator could not be started (${startErrorText(e)}); retrying in ${ms} ms`));
      }
      return;
    }
    slot.startError = null;
    this.startThrows = 0;
    worker.unref();
    slot.worker = worker;
    worker.on('message', (msg) => this.onMessage(slot, msg));
    // A worker that ends on its own (a crash, its memory limit) fails the
    // request it held, as a missed deadline does.
    const ended = () => { if (!slot.ending) this.fail(slot, ENDED); };
    worker.on('error', ended);
    worker.on('exit', ended);
  };
  if (delayMs > 0) setTimeout(start, delayMs).unref(); else start();
  return slot;
};

// The one place a validator's worker is made (a test's subclass may make it throw, as a start without a thread or memory does).
ValidatorPool.prototype.newWorker = function() {
  return outsideRequest(() => new Worker(WORKER_FILE, {workerData: {options: this.workerOptions}, resourceLimits: this.resourceLimits}));
};

// Registers a module's files under `key` (one per start of the module);
// sent to a worker on its first request there.
ValidatorPool.prototype.register = function(key, name, apiText, schemaText) {
  this.modules.set(key, {name: name, apiText: apiText, schemaText: schemaText, home: homeIndex(name, this.size)});
};

// The slot a module's requests go to first (homeIndex), or null for a key
// the pool does not hold.
ValidatorPool.prototype.homeOf = function(key) {
  const m = this.modules.get(key);
  return (m == null) ? null : this.slots[m.home] || null;
};

// The key's spec is no longer used (its worker ended). Its quarantine, kept
// by module name, stays.
// What a request for a key the validators do not hold (forgotten, or never
// loaded) answers: a call's check is refused, an api.json check fails
// closed (#177's re-review, item 4); a load's own safety or warm check of a
// spec it just gave them answers nothing.
const NOT_LOADED_SPEC = () => ({specError: {message: 'the module\'s spec is not loaded in the validators', validationErrors: []}});
function notLoadedAnswer(req) {
  if (req.kind === 'check') return asReply(new CountinghouseError('DEVICE_INVOKE_EXCEPTION', 'the module\'s validation is not loaded'));
  if (req.kind === 'devicespec') return NOT_LOADED_SPEC();
  return null;
}

ValidatorPool.prototype.forget = function(key) {
  for (const req of [...this.lettingGo]) {
    if (req.key !== key) continue;
    this.lettingGo.delete(req);
    this.finish(req, notLoadedAnswer(req));
  }
  this.modules.delete(key);
  this.cooldown.delete(key);
  this.stalledAt.delete(key);
  for (const req of (this.queues.get(key) || [])) {
    this.finish(req, notLoadedAnswer(req));
  }
  this.order = this.order.filter((k) => k !== key);
  this.queues.delete(key);
  for (const slot of this.slots) {
    slot.compiled.delete(key);
    slot.promptsDerived.delete(key);
    if (slot.loaded.delete(key) && slot.worker != null) slot.worker.postMessage({type: 'forget', key: key});
  }
};

ValidatorPool.prototype.isQuarantined = function(name) {
  return this.quarantined.has(name);
};

// An operator's load of the module: its strikes and quarantine end.
ValidatorPool.prototype.clearQuarantine = function(name) {
  this.strikes.delete(name);
  this.quarantined.delete(name);
};

const actionId = (serviceID, actionName) => `${serviceID}\n${actionName}`;

// -> Promise of null (the side passes) or [error, data], the call's answer.
// caller: the R2-1 caller id (u_...) of whoever the call is for, or null.
// It is never a key, and only counts here (the per-caller rules above).
// notAfter: the call's own deadline (ms since the epoch, or a getter of it), or null.
ValidatorPool.prototype.check = function(key, serviceID, actionName, which, args, caller = null, notAfter = null) {
  const refused = this.refusedUpFront(key, caller, actionName);
  if (refused != null) return Promise.resolve(refused);
  return this.request(key, 'check', {type: 'check', key: key, serviceID: serviceID, actionName: actionName, which: which, args: args},
    {action: actionName, which: which, actionId: actionId(serviceID, actionName), serviceID: serviceID, actionName: actionName, caller: caller,
      notAfter: hasNotAfter(notAfter) ? notAfter : null}, this.timeoutMs);
};

// -> the refusal when `caller`'s inputs to module `name` stalled validators
// too often lately (CALLER_STALLS), else null.
ValidatorPool.prototype.throttledFor = function(caller, name, actionName) {
  if (caller == null) return null;
  const until = this.callerBlocked.get(`${caller}\n${name}`) || 0;
  const left = until - Date.now();
  if (left <= 0) return null;
  return asReply(CountinghouseError.withFields('VALIDATION_CALLER_THROTTLED', {module: name, action: actionName,
    stalls: CALLER_STALLS, minutes: CALLER_STALL_WINDOW_MS / 60000, seconds: Math.ceil(left / 1000)}));
};

// A shared-runtime session's end (lib/sessions.js close): its per-caller
// entries, keyed <caller>#<session> (validationCallerOf), go with it; what
// is in flight finishes as it would.
ValidatorPool.prototype.forgetSession = function(sessionId) {
  const tail = `#${sessionId}`;
  const ofIt = (k) => String(k).split('\n')[0].endsWith(tail);
  for (const map of [this.callerStalls, this.callerBlocked, this.callerStalledAt]) {
    for (const k of [...map.keys()]) if (ofIt(k)) map.delete(k);
  }
};

// An input's stall, held against its caller only.
ValidatorPool.prototype.callerStalled = function(caller, name) {
  if (caller == null) return;
  const now = Date.now();
  this.callerStalledAt.set(caller, now);
  const at = `${caller}\n${name}`;
  const times = (this.callerStalls.get(at) || []).filter((t) => now - t < CALLER_STALL_WINDOW_MS);
  times.push(now);
  this.callerStalls.set(at, times);
  if (times.length >= CALLER_STALLS) {
    // the history is kept: the window slides on across the block, so a
    // caller cannot stall 3 times a minute (the review of #165)
    this.callerBlocked.set(at, now + this.callerCooldownMs);
    LOG.E(new Error(`validator: ${name}: one caller's inputs missed the deadline ${CALLER_STALLS} times in ${CALLER_STALL_WINDOW_MS / 60000} minutes; that caller's calls to it are refused for ${this.callerCooldownMs / 1000} s`));
  }
};

// A check's refusal before it is queued: the module not loaded, or
// quarantined, or the caller throttled on it. -> [error, data] or null.
ValidatorPool.prototype.refusedUpFront = function(key, caller = null, actionName = null) {
  const m = this.modules.get(key);
  if (m == null) return asReply(new CountinghouseError('DEVICE_INVOKE_EXCEPTION', 'the module\'s validation is not loaded'));
  if (this.quarantined.has(m.name)) return asReply(quarantinedError(m.name));
  return this.throttledFor(caller, m.name, actionName);
};

// Lean worker step 2 (the reviewer's ruling (a) of 2026-11-13): a hop's
// result, a v8.serialize buffer (an ArrayBuffer), checked against the
// callee's output schema in a validator and given back; it is transferred
// there and back, never copied, and never deserialised on this thread.
// -> Promise of {refused: null | [error, data], buffer: ArrayBuffer | null};
// buffer is the same bytes exactly when refused is null. The ArrayBuffer
// passed in is detached once it is sent. The same queues, deadline and
// strikes as check(): a stall is an output's timeout, a strike against the
// module that answered.
ValidatorPool.prototype.checkSerialized = function(key, serviceID, actionName, which, buffer, caller = null, notAfter = null) {
  const refused = this.refusedUpFront(key, caller, actionName);
  if (refused != null) return Promise.resolve({refused: refused, buffer: null});
  return this.request(key, 'check', {type: 'check', key: key, serviceID: serviceID, actionName: actionName, which: which, buffer: buffer},
    {action: actionName, which: which, actionId: actionId(serviceID, actionName), serviceID: serviceID, actionName: actionName, caller: caller, serialized: true,
      notAfter: hasNotAfter(notAfter) ? notAfter : null}, this.timeoutMs);
};

// -> Promise of null, a problem ({path, reason}), or {timeout: error}: the
// load-time schema-safety check (lib/schema-safety.js), run in a validator.
// A check that fails to run is a problem: the load fails closed.
// -> the [serviceID, action name] pairs of the tools the module's last safety
// check found its declared text leaves unusable (#400)
ValidatorPool.prototype.hiddenUnlisted = function(key) {
  const m = this.modules.get(key);
  return (m != null && Array.isArray(m.hiddenUnlisted)) ? m.hiddenUnlisted : [];
};
ValidatorPool.prototype.safety = function(key) {
  if (!this.modules.has(key)) return Promise.resolve(null);
  return this.request(key, 'safety', {type: 'safety', key: key}, {action: '(schema.json)', which: 'input'}, this.compileMs);
};

// -> Promise of null, {specError: {message, validationErrors}}, or {timeout:
// error}: a module's api.json against the device spec's own schema, run in a
// validator under the compile budget (lib/module-spec.js deviceSpec). A check
// that fails to run is a specError: the load fails closed.
// -> Promise of {schema, valid} (schema null: the pointer names no form;
// valid null: no content was given), null (a spec the validators do not
// hold), {failed} or {timeout: error}: a question's form and whether
// `content` answers it (ctx.ask, lib/module-ask.js), in a validator, under a
// validation's own deadline. Its caller fails closed on anything but a
// plain {schema, valid}.
ValidatorPool.prototype.question = function(key, pointer, content) {
  if (!this.modules.has(key)) return Promise.resolve(null);
  const msg = {type: 'question', key: key, pointer: pointer};
  if (content !== undefined) msg.content = content;
  return this.request(key, 'question', msg, {action: '(question)', which: 'input'}, this.timeoutMs);
};

ValidatorPool.prototype.deviceSpec = function(key) {
  // a spec the validators do not hold fails closed, never passes (#177's
  // re-review, item 4)
  if (!this.modules.has(key)) return Promise.resolve(NOT_LOADED_SPEC());
  return this.request(key, 'devicespec', {type: 'devicespec', key: key}, {action: '(api.json)', which: 'input'}, this.compileMs);
};

// -> Promise of null, or {timeout: error} / {failed: name}: every action of
// the module compiled at load, under the compile budget, on its home
// validator (a load's requests wait LOAD_HOME_WAIT_MS for their home, then
// take any free validator: a home kept busy or booting never fails a load).
// A module's schemas are held by one validator, not by every one. Its
// checks go there first; one that finds the home busy compiles its action
// where it runs instead.
ValidatorPool.prototype.warm = function(key) {
  if (!this.modules.has(key)) return Promise.resolve(null);
  return this.request(key, 'warm', {type: 'compile', key: key, actions: 'all'}, {action: '(every action)', which: 'input'}, this.compileMs);
};

// MCP completeness M10 (lib/prompt-arguments.js), never on the main thread:
// prompts(key) -> Promise of {prompts: {name: [args] | null}, resourceCompletions (M11), completions:
// {name: {argument: [string]}}} | {failed} |
// {timeout}: a module's prompts' arguments derived and compiled at load,
// under the compile budget. promptArgs(key, prompt, args) -> Promise of
// {errors: null | [{instancePath, message, argument?}]} | {failed} | {timeout}: one
// prompts/get's arguments checked, under a check's deadline.
ValidatorPool.prototype.prompts = function(key) {
  if (!this.modules.has(key)) return Promise.resolve({failed: 'the module\'s validation is not loaded'});
  return this.request(key, 'prompts', {type: 'prompts', key: key}, {action: '(prompts)', which: 'input'}, this.compileMs);
};
// promptArgs is a check in every way that bounds a caller: its caller's
// throttle and the module's quarantine apply, its deadline runs from when it
// is queued, and a validator that has not derived the module's prompts
// derives them first, within the call's own deadline (it names no deadline
// of a call, unlike a call's check: never the compile budget): past it that
// goes on in the background, never a strike or a replacement.
ValidatorPool.prototype.promptArgs = function(key, prompt, args, caller = null) {
  if (!this.modules.has(key)) return Promise.resolve({failed: 'the module\'s validation is not loaded'});
  return this.request(key, 'promptArgs', {type: 'promptArgs', key: key, prompt: prompt, args: args},
    {action: `(prompt ${String(prompt).slice(0, 64)})`, which: 'input', caller: caller}, this.timeoutMs);
};

// A call's deadline runs from when it is queued. A load's own requests (the
// schema safety check, the warm compile) wait for a validator for up to
// LOAD_QUEUE_MAX_MS: a load right after start must not fail because the
// validators are still booting. Their budget then runs from when a validator
// starts them.
const LOAD_QUEUE_MAX_MS = 30000;
// How long a load's request (safety, devicespec, warm) waits for its
// module's home before any free validator takes it.
const LOAD_HOME_WAIT_MS = 1000;
const LOAD_KINDS = new Set(['safety', 'devicespec', 'warm', 'prompts']);
ValidatorPool.prototype.request = function(key, kind, msg, meta, budgetMs) {
  return new Promise((resolve) => {
    // a question waits as a call's check does, and a prompt's arguments
    // check too: a client is waiting on each
    const queueMs = (kind === 'check' || kind === 'question' || kind === 'promptArgs') ? budgetMs : this.loadQueueMs;
    // (one clock read for both: the deadline and the queued time agree)
    const now = Date.now();
    const req = {key: key, kind: kind, msg: Object.assign({id: this.nextId++}, msg), meta: meta, resolve: resolve,
      done: false, slot: null, phase: 'queued', deadlineAt: now + queueMs, budgetMs: budgetMs, timer: null, queuedAt: now,
      // (the queue bound itself, said if it is waited out: never taken back
      // from two clock reads, which may be a millisecond apart; A-flake-qwait)
      queueBoundMs: queueMs};
    // (and never past its call's own deadline)
    const firstMs = capped(req, queueMs, now);
    req.deadlineAt = now + firstMs;
    req.queueBoundMs = firstMs;
    req.timer = setTimeout(() => this.onDeadline(req), firstMs);
    // past its wait for its home, a load's request may go anywhere: served then
    if (LOAD_KINDS.has(kind)) setTimeout(() => this.dispatch(), LOAD_HOME_WAIT_MS + 5).unref();
    if (!this.queues.has(key)) this.queues.set(key, []);
    this.queues.get(key).push(req);
    if (!this.order.includes(key)) this.order.push(key);
    this.dispatch();
  });
};

// Answers a request once; never again, whatever arrives later.
ValidatorPool.prototype.finish = function(req, answer) {
  if (req.done) return;
  req.done = true;
  clearTimeout(req.timer);
  this.freshWaits.delete(req);
  req.afterOverrun = false;
  // a serialized check's answer carries its bytes back only when it passed
  if (req.meta != null && req.meta.serialized === true) {
    return req.resolve({refused: answer, buffer: (answer == null && req.returned instanceof ArrayBuffer) ? req.returned : null});
  }
  req.resolve(answer);
};

// The next module to serve: round-robin among the modules holding fewer
// validators than their share (those up, less one). Never more, even when no
// other module is waiting: one that arrives must find a validator free at once.
// Whether `r` is held by the counts alone (nextPick, and compileAhead's test
// of what holds it): its module's share in use, its caller's validations in
// flight at the limit, or, for a caller whose input stalled lately, the
// pool's last free validator or its module's last share (the module's last
// share only where it has more than one: a share of one is all it has, and
// the pool's reserve keeps another module's).
ValidatorPool.prototype.countsHold = function(r, free, now = Date.now()) {
  const share = this.perModuleNow();
  const busy = this.heldNow(r.key);
  if (busy >= share) return true;
  const caller = (r.meta != null) ? r.meta.caller : null;
  if (caller == null) return false;
  if ((this.callerBusy.get(caller) || 0) >= this.perCaller) return true;
  const recent = now - (this.callerStalledAt.get(caller) || -Infinity) < STALL_MEMORY_MS;
  return recent && (free <= 1 || (share > 1 && busy >= share - 1));
};

// Whether `c`, running, is part of what holds `r` in the queue (countsHold's
// rules, each with c counted in it): r's module's share full with c in it;
// r's caller at its limit with c one of its validations in flight; or, for
// a caller whose input stalled lately, r's module's last share taken with c
// in it, or the pool's last free validator gone with c on one (c of r's
// module or r's caller).
ValidatorPool.prototype.holdsBy = function(c, r, free, now = Date.now()) {
  const share = this.perModuleNow();
  const busy = this.heldNow(r.key);
  const sameModule = c.key === r.key;
  // (c on a validator leaving the pool is no part of what its module holds against its share: heldNow)
  const inShare = sameModule && !this.leavingUncounted(c.slot);
  const caller = (r.meta != null) ? r.meta.caller : null;
  const sameCaller = caller != null && c.meta != null && c.meta.caller === caller;
  if (inShare && busy >= share) return true;
  if (sameCaller && (this.callerBusy.get(caller) || 0) >= this.perCaller) return true;
  const recent = caller != null && now - (this.callerStalledAt.get(caller) || -Infinity) < STALL_MEMORY_MS;
  if (!recent) return false;
  if (inShare && share > 1 && busy >= share - 1) return true;
  return (sameModule || sameCaller) && free <= 1;
};

// The validators a request may be sent to: ready, not ending, and not
// compiling in the background (a call never waits behind a warm-up).
ValidatorPool.prototype.servable = function(slot) {
  return slot.current == null && !slot.ending && !slot.draining && slot.ready && slot.background.size === 0;
};

// A module's share: all but one of the validators that are up (the review of
// #165), never fewer than one. Up as servable() has it, whatever each is
// running: one still compiling in the background (a replacement warming its
// home modules) takes no call, so it is no part of any module's share; were it
// counted, one module could hold every validator a check can go to while that
// compile runs. Its compile's end serves the queue again (onMessage).
ValidatorPool.prototype.perModuleNow = function() {
  return Math.max(1, this.slots.filter(isUp).length - 1);
};

// What a module holds against its share: every validator its requests run
// on, but for one leaving the pool (a resize draining it, or ending), which is
// no part of the share either -- while two or more are up, so that the share
// (those up, less one) still leaves the reserve free. With one up, the
// share's floor of one would hand a module running on a leaving validator
// the last one too: there it is counted, as before. One still running its
// request's warm-up holds that request (its `current`, never background
// work) and is counted.
ValidatorPool.prototype.leavingUncounted = function(slot) {
  return slot != null && (slot.draining || slot.ending) && this.slots.filter(isUp).length > 1;
};
ValidatorPool.prototype.heldNow = function(key) {
  let n = this.busy.get(key) || 0;
  for (const s of this.slots) if (this.leavingUncounted(s) && s.current != null && s.current.key === key) n--;
  return Math.max(0, n);
};

// The next request to serve: round-robin among the modules under their
// share, out of cool-down; within a module, the first request whose caller
// has fewer than perCaller validations in flight. -> {key, index} or null.
// A caller whose input stalled a validator in the last STALL_MEMORY_MS
// takes neither the pool's last free validator nor its module's last share:
// while replacements boot, another caller, of that module or another, finds
// one (the review of #165).
ValidatorPool.prototype.nextPick = function(freeSlots) {
  const free = freeSlots.length;
  const now = Date.now();
  const share = this.perModuleNow();
  for (const key of this.order) {
    const queue = this.queues.get(key) || [];
    const busy = this.heldNow(key);
    if (queue.length === 0 || busy >= share) continue;
    if ((this.cooldown.get(key) || 0) > now) continue;
    // a load's requests wait a little for the module's home
    const homeFree = freeSlots.includes(this.homeOf(key));
    const fits = (r) => {
      if (LOAD_KINDS.has(r.kind) && !homeFree && now - r.queuedAt < LOAD_HOME_WAIT_MS) return false;
      return !this.countsHold(r, free, now);
    };
    const index = queue.findIndex(fits);
    if (index !== -1) return {key, index};
  }
  return null;
};

// Fairness (nextPick) decides which request starts; homes decide only where:
// on a free validator that has the action compiled already (its home first),
// else on its home when that is free, else on any free one, which compiles
// it on this first check and keeps it. A compile is never paid where one is
// done: after its home was replaced, a module's checks go where it spilled
// until the new home has compiled them.
ValidatorPool.prototype.dispatch = function() {
  // (a validator up: the waits for a start are over)
  if (this.freshWaits.size > 0 && this.slots.some(isUp)) this.endFreshWaits();
  for (;;) {
    const free = this.slots.filter((s) => this.servable(s));
    if (free.length === 0) return;
    const pick = this.nextPick(free);
    if (pick == null) return;
    const key = pick.key;
    const queue = this.queues.get(key);
    const req = queue.splice(pick.index, 1)[0];
    if (queue.length === 0) this.queues.delete(key);
    // the module is served: to the back of the round
    this.order = this.order.filter((k) => k !== key);
    if (this.queues.has(key)) this.order.push(key);
    if (req.done) continue;
    // a request that could not be posted, or was answered at once, leaves
    // its slot free: the loop serves on
    this.start(this.placeFor(req, free), req);
  }
};

ValidatorPool.prototype.placeFor = function(req, free) {
  const home = this.homeOf(req.key);
  const homeFree = home != null && free.includes(home);
  const has = (slot) => {
    const c = slot.compiled.get(req.key);
    return c === 'all' || (c != null && req.meta != null && c.has(req.meta.actionId));
  };
  if (homeFree && has(home)) return home;
  return free.find(has) || (homeFree ? home : free[0]);
};

// A serialized check's bytes (msg.buffer) are moved, not copied; never the
// load's.
ValidatorPool.prototype.post = function(slot, msg) {
  const m = this.modules.get(msg.key);
  if (!slot.loaded.has(msg.key)) {
    slot.worker.postMessage({type: 'load', key: msg.key, name: m.name, apiText: m.apiText, schemaText: m.schemaText});
    slot.loaded.add(msg.key);
  }
  if (msg.buffer instanceof ArrayBuffer) return slot.worker.postMessage(msg, [msg.buffer]);
  slot.worker.postMessage(msg);
};

ValidatorPool.prototype.start = function(slot, req) {
  // a module whose own output or compile stalls validators, with too little
  // of its budget left to be worth one (MIN_START_SHARE); never for inputs
  const now = Date.now();
  // (a wait cut by its warm-ups' bound, or one on a warm-up's overrun, is its wait's, never its check's: its own budget
  // from its start -- below)
  const left = (req.waitCut === true || req.afterOverrun === true) ? req.budgetMs : req.deadlineAt - now;
  if (now - (this.stalledAt.get(req.key) || -Infinity) < STALL_MEMORY_MS && left < Math.max(MIN_START_MS, req.budgetMs * MIN_START_SHARE)) {
    return this.refuse(req, 'its wait in the queue', false);
  }
  const m = this.modules.get(req.key);
  if (m == null) return this.finish(req, notLoadedAnswer(req));
  const checkLike = req.kind === 'check' || req.kind === 'promptArgs';
  if (checkLike && this.quarantined.has(m.name)) return this.finish(req, asReply(quarantinedError(m.name)));
  if (checkLike) {
    const throttled = this.throttledFor(req.meta.caller, m.name, req.meta.action);
    if (throttled != null) return this.finish(req, throttled);
  }
  // its call already past its own deadline (one read through a getter moves): never started
  const notAfter = notAfterOf(req);
  if (notAfter != null && now >= notAfter) return this.refuseAtCallEnd(req);
  // (one with no deadline of its own, its warm-ups' bound already run out (warmLeft): refused as requeueWarm refuses
  // it, never warmed up or started again)
  if (this.warmLeft(req, now) <= 0) {
    // (those held behind it: their own time from now, as when one is let go at that bound)
    this.releaseHeld(req);
    req.queueBoundMs = START_WAIT_LIMIT * this.compileMs;
    return this.refuse(req, 'its wait in the queue', false);
  }
  slot.current = req;
  req.slot = slot;
  // (its wait for a validator to start, if it had one, is over: a later wait of its is a plain one -- onDeadline)
  req.freshWait = false;
  this.freshWaits.delete(req);
  // (its wait, if its warm-ups' bound cut it, is over too: read once here -- below)
  const waitCut = req.waitCut === true;
  req.waitCut = false;
  // (and its wait on a warm-up's overrun, if it had one: read once here, whatever starts it -- below)
  const afterOverrun = req.afterOverrun === true;
  req.afterOverrun = false;
  // (how long its validator had been idle: said if it is refused)
  req.idleMs = now - slot.lastActiveAt;
  if (!checkLike) {
    // a load's request: its budget from now
    clearTimeout(req.timer);
    req.deadlineAt = now + req.budgetMs;
    req.timer = setTimeout(() => this.onDeadline(req), req.budgetMs);
  } else if (req.moved === true && req.deadlineAt - now > req.budgetMs) {
    // its bound was moved for a compile it waited behind: from its start, its
    // own deadline again, never that wait's (a compile of its own, below,
    // has its own budget)
    clearTimeout(req.timer);
    const ms = capped(req, req.budgetMs, now);
    req.deadlineAt = now + ms;
    req.timer = setTimeout(() => this.onDeadline(req), ms);
  } else if (afterOverrun && checkLike) {
    // it waited on a warm-up's overrun (requeueWarm): sent back by it, or queued behind it. That wait, and the start
    // of a validator after it, are the runtime's own, never its check's: its own deadline from its start (capped by
    // its call's own deadline; a warm-up below sets its own). While it was queued, its bound was its queue's (a wait
    // for a start's included, and the budget it was given when one came up), so its refusal comes at most one check
    // budget after its start, never past its call's own deadline
    clearTimeout(req.timer);
    const ms = capped(req, req.budgetMs, now);
    req.deadlineAt = now + ms;
    req.timer = setTimeout(() => this.onDeadline(req), ms);
  } else if (waitCut) {
    // its wait in the queue was cut by its warm-ups' bound (requeueWarm): that
    // bound is its waits', never its check's -- its own deadline from its
    // start (a warm-up, below, sets its own; one with no deadline of its own
    // has nothing to cap it)
    clearTimeout(req.timer);
    req.deadlineAt = now + req.budgetMs;
    req.timer = setTimeout(() => this.onDeadline(req), req.budgetMs);
  }
  this.busy.set(req.key, (this.busy.get(req.key) || 0) + 1);
  const caller = (req.meta != null) ? req.meta.caller : null;
  if (caller != null) this.callerBusy.set(caller, (this.callerBusy.get(caller) || 0) + 1);
  // a client waits on it, and its validator has been idle long enough to be
  // paged out: warmed up first, off its own deadline
  if ((checkLike || req.kind === 'question') && req.warmed !== true && req.idleMs >= IDLE_WARM_MS) return this.warmUp(slot, req);
  return this.proceed(slot, req);
};

// A validator's warm-up before `req`: its worker's own fixed check
// (lib/validator-worker.js 'warmup'), under the compile budget and the call's
// own deadline; then the request, its own deadline from then (onMessage).
ValidatorPool.prototype.warmUp = function(slot, req) {
  req.phase = 'warmup';
  req.warmId = this.nextId++;
  req.warmStartedAt = Date.now();
  // (a request with no deadline of its own: its warm-ups, and its waits between them, at most a start's own bound in
  // all from its first -- warmLeft)
  if (req.warmSince == null) req.warmSince = req.warmStartedAt;
  clearTimeout(req.timer);
  // (one reading of the clock, the warm-up's start: its bound is that start plus what is left, never a moment past it)
  const full = capped(req, this.compileMs, req.warmStartedAt);
  const left = this.warmLeft(req, req.warmStartedAt);
  const ms = Math.min(full, left);
  // (cut by that bound, never the compile budget's: let go when it runs out, the validator not at fault -- decided
  // here, never from a later clock reading, which a timer may run a moment ahead of: onDeadline)
  req.warmCut = left < full;
  req.deadlineAt = req.warmStartedAt + ms;
  req.timer = setTimeout(() => this.onDeadline(req), ms);
  try {
    slot.worker.postMessage({type: 'warmup', id: req.warmId});
    this.stats.warmups++;
  } catch (e) {
    // (never posted: the request goes on as it would have, its own deadline
    // from now)
    req.warmed = true;
    clearTimeout(req.timer);
    const now = Date.now();
    const own = capped(req, req.budgetMs, now);
    req.deadlineAt = now + own;
    req.timer = setTimeout(() => this.onDeadline(req), own);
    return this.proceed(slot, req);
  }
};

// `req`, whose warm-up its validator could not finish (past the compile
// budget, or the worker ended): the runtime's own fault, never the module's
// nor the caller's. It goes back to the head of the round, its own deadline
// from now; the requests held behind it have their time from now. The
// caller replaces the validator.
ValidatorPool.prototype.requeueWarm = function(req, why) {
  const m = this.modules.get(req.key);
  // (it, and the requests waiting behind it -- held, or of its caller or its module and not yet held, their own bound
  // still to come -- may now wait for a validator to start: the runtime's own wait, under their calls' deadlines and
  // a start's own bound -- onDeadline)
  const caller = (req.meta != null) ? req.meta.caller : null;
  for (const queue of this.queues.values()) {
    for (const q of queue) {
      if (q.done || q.phase !== 'queued') continue;
      const sameCaller = caller != null && q.meta != null && q.meta.caller === caller;
      if (!(q.heldBy === req || q.key === req.key || sameCaller)) continue;
      // (it waited on this overrun, whatever wait it had before: its check's own deadline from its start)
      q.afterOverrun = true;
      // (one already waiting for a start keeps that wait, its own bound and its mark: once per request)
      if (q.freshWait === 'waiting' || q.startWaited === true) continue;
      q.freshWait = true;
      this.freshWaits.add(q);
    }
  }
  if (req.startWaited !== true) { req.freshWait = true; this.freshWaits.add(req); }
  // (it, and each request marked above, waited on this overrun: the runtime's own wait, never its check's -- started,
  // its check has its own deadline from its start (start). A mark that outlives endFreshWaits, which ends a wait for a
  // start the moment a validator is up, before the request may start)
  req.afterOverrun = true;
  // (as at a warm-up's end: its request compiles next where it is served, and they may be held behind that)
  this.releaseHeld(req, true);
  req.slot = null;
  req.phase = 'queued';
  clearTimeout(req.timer);
  // (one with no deadline of its own past a start's own bound since its first warm-up: refused, as a wait in the queue
  // of that bound)
  const now = Date.now();
  const left = this.warmLeft(req, now);
  // (logged first, guarded: a log that throws never leaves the validator unreplaced -- the caller replaces it next;
  // and saying what becomes of the request)
  try {
    LOG.E(new Error(`validator: ${(m != null) ? m.name : req.key.replace(/#.*$/, '')}/${req.meta.action}: its validator, idle ${Math.round(req.idleMs / 1000)} s, ${why}; the validator is replaced and ${(left <= 0) ? 'the request refused: its warm-up time has run out' : 'the request served by another'}`));
  } catch (e) { /* logged where it can be */ }
  if (left <= 0) {
    req.queueBoundMs = START_WAIT_LIMIT * this.compileMs;
    return this.refuse(req, 'its wait in the queue', false);
  }
  const ms = Math.min(capped(req, req.budgetMs, now), left);
  req.deadlineAt = now + ms;
  // (cut by that bound: refused as not validated within it, the whole of it)
  req.queueBoundMs = (ms === left) ? START_WAIT_LIMIT * this.compileMs : ms;
  // (that bound is its waits', never its check's: started, it has its own deadline from then -- start)
  req.waitCut = ms === left;
  req.timer = setTimeout(() => this.onDeadline(req), ms);
  if (!this.queues.has(req.key)) this.queues.set(req.key, []);
  this.queues.get(req.key).unshift(req);
  this.order = [req.key, ...this.order.filter((k) => k !== req.key)];
};

// What is left of a request's warm-up bound: with a deadline of its own, that deadline bounds it (capped) and this is
// Infinity; with none, a start's own bound (START_WAIT_LIMIT compile budgets) from its first warm-up, in all -- each
// overrun is the runtime's own, but never more than that, then the refusal.
ValidatorPool.prototype.warmLeft = function(req, now = Date.now()) {
  if (notAfterOf(req) != null || req.warmSince == null) return Infinity;
  return req.warmSince + START_WAIT_LIMIT * this.compileMs - now;
};

// `req` in `slot`, its warm-up (if any) done: its action compiled there if
// it isn't yet, then sent.
ValidatorPool.prototype.proceed = function(slot, req) {
  const compiled = slot.compiled.get(req.key);
  if (req.kind === 'promptArgs' && !slot.promptsDerived.has(req.key)) {
    req.compileStartedAt = Date.now();
    req.phase = 'compile';
    req.compileId = this.nextId++;
    try {
      this.post(slot, {type: 'prompts', id: req.compileId, key: req.key});
    } catch (e) {
      this.release(slot);
      return this.finish(req, {failed: 'unsendable'});
    }
    return;
  }
  if (req.kind === 'check' && compiled !== 'all' && !(compiled != null && compiled.has(req.meta.actionId))) {
    // The action is compiled first in this worker, under the compile budget
    // (a compile is the runtime's own wait, never the call's: a validator
    // that replaced one, or the spare that took its place, has not compiled
    // what its slot's modules had); the check then has its own deadline from
    // when it is sent (send). Past the budget, or the call's own deadline,
    // the call is refused with no strike, and the compile goes on in the
    // background (onDeadline).
    // (a check whose call names no deadline -- a job run with no time
    // limit -- compiles within its own deadline, as before; a prompt's
    // arguments and a question's answer are not checks)
    // (one clock read for the compile's start and its bound)
    const at = Date.now();
    if (notAfterOf(req) != null) {
      clearTimeout(req.timer);
      const compileMs = capped(req, this.compileMs, at);
      req.deadlineAt = at + compileMs;
      req.timer = setTimeout(() => this.onDeadline(req), compileMs);
      req.timedFromSend = true;
    }
    req.compileStartedAt = at;
    req.phase = 'compile';
    req.compileId = this.nextId++;
    try {
      this.post(slot, {type: 'compile', id: req.compileId, key: req.key, actions: [[req.meta.serviceID, req.meta.actionName]]});
    } catch (e) {
      this.release(slot);
      return this.finish(req, asReply(new CountinghouseError('DEVICE_INVOKE_EXCEPTION', 'the module\'s validation could not be loaded')));
    }
    return;
  }
  this.send(slot, req);
};

ValidatorPool.prototype.send = function(slot, req) {
  // its call past its own deadline by now (after a compile, or a tightening):
  // never sent to be checked
  const notAfter = notAfterOf(req);
  if (notAfter != null && Date.now() >= notAfter) {
    this.release(slot);
    // (the requests held behind its compile: their own time from now)
    this.releaseHeld(req);
    // (its phase kept: its log says the compile it ran)
    req.slot = null;
    this.refuseAtCallEnd(req);
    return setImmediate(() => this.dispatch());
  }
  req.phase = 'run';
  req.startedAt = Date.now();
  req.startedMono = performance.now();
  if (req.timedFromSend === true) {
    // compiled for it here: the check's own deadline from now
    clearTimeout(req.timer);
    const ms = capped(req, req.budgetMs, req.startedAt);
    req.deadlineAt = req.startedAt + ms;
    req.timer = setTimeout(() => this.onDeadline(req), ms);
    // and the requests held behind its compile: from now, time for its
    // check and then their own, never past their call's own deadline
    this.releaseHeld(req);
  }
  try {
    this.post(slot, req.msg);
    if (req.kind === 'check') { this.stats.sent++; slot.sent++; }
  } catch (e) {
    // the value cannot be cloned (a function, a Symbol): not validated, and
    // not sendable to the module's worker either
    this.release(slot);
    this.finish(req, req.kind === 'check' ? asReply(CountinghouseError.runtimeReason('DEVICE_INVOKE_EXCEPTION', 'the value could not be sent between threads')) : {failed: 'unsendable'});
    // the slot is free again: the queue goes on (from a compile's answer
    // nothing else would serve it)
    setImmediate(() => this.dispatch());
  }
};

// Every action of `key` compiled in `slot` in the background, with no
// deadline of a call: a compile it has not done or started (a replacement,
// for the modules homed on its slot).
ValidatorPool.prototype.backgroundWarm = function(slot, key) {
  if (slot == null || !slot.ready || slot.ending || slot.worker == null || slot.compiled.get(key) === 'all') return;
  for (const pending of slot.background.values()) if (pending.key === key && pending.actionId == null) return;
  const id = this.nextId++;
  try {
    this.post(slot, {type: 'compile', id: id, key: key, actions: 'all'});
    this.watchBackground(slot, id, {key: key, actionId: null});
  } catch (e) { /* compiled on demand instead */ }
};

// The slot is free again.
ValidatorPool.prototype.release = function(slot) {
  const req = slot.current;
  slot.current = null;
  slot.lastActiveAt = Date.now();
  if (req != null) {
    const n = (this.busy.get(req.key) || 1) - 1;
    if (n > 0) this.busy.set(req.key, n); else this.busy.delete(req.key);
    const caller = (req.meta != null) ? req.meta.caller : null;
    if (caller != null) {
      const c = (this.callerBusy.get(caller) || 1) - 1;
      if (c > 0) this.callerBusy.set(caller, c); else this.callerBusy.delete(caller);
    }
  }
};

ValidatorPool.prototype.onMessage = function(slot, msg) {
  if (msg == null) return;
  if (msg.type === 'log') {
    // one line per module per level across every validator (each worker
    // bounds its own; a module is compiled in more than one)
    const once = `${msg.name}\n${msg.level}`;
    if (this.logged.has(once)) return;
    this.logged.add(once);
    return LOG.W(msg.text);
  }
  if (msg.type === 'ready') {
    slot.ready = true;
    slot.lastActiveAt = Date.now();
    this.startFailures = 0;
    // A replacement compiles the modules homed on its slot in the background,
    // off any call's path (the review of #165), and takes no call until that
    // is done; their checks find another validator meanwhile. The spare
    // warms nothing: it takes a place at once, servable, and compiles that
    // slot's home modules as their checks come. The first validators serve
    // at once.
    if (slot.replacement) {
      const index = this.slots.indexOf(slot);
      for (const [key, m] of this.modules) if (m.home === index) this.backgroundWarm(slot, key);
    }
    return this.dispatch();
  }
  if (msg.type !== 'answer') return;
  if (slot.background.has(msg.id)) {
    const job = slot.background.get(msg.id);
    slot.background.delete(msg.id);
    slot.lastActiveAt = Date.now();
    clearTimeout(job.timer);
    // (a warm-up whose request was let go: nothing compiled)
    if (job.warmup === true) return this.dispatch();
    if (msg.failed == null && this.modules.has(job.key) && job.prompts === true) {
      slot.promptsDerived.add(job.key);
    } else if (msg.failed == null && this.modules.has(job.key)) {
      if (job.actionId == null) slot.compiled.set(job.key, 'all');
      else {
        if (!slot.compiled.has(job.key)) slot.compiled.set(job.key, new Set());
        const set = slot.compiled.get(job.key);
        if (set !== 'all') set.add(job.actionId);
      }
    }
    return this.dispatch();
  }
  const req = slot.current;
  if (req == null) return;
  if (req.phase === 'warmup' && msg.id === req.warmId) {
    slot.lastActiveAt = Date.now();
    // (its module forgotten meanwhile: answered as one never loaded)
    if (!this.modules.has(req.key)) {
      this.release(slot);
      this.releaseHeld(req, true);
      this.finish(req, notLoadedAnswer(req));
      return this.dispatch();
    }
    // warm: the request's own deadline from now (its compile, if it needs
    // one, under the compile budget: proceed); timed from its send only as
    // a call's check with a deadline of its own is
    req.warmed = true;
    if (req.kind === 'check' && notAfterOf(req) != null) req.timedFromSend = true;
    clearTimeout(req.timer);
    const now = Date.now();
    const ms = capped(req, req.budgetMs, now);
    req.deadlineAt = now + ms;
    req.timer = setTimeout(() => this.onDeadline(req), ms);
    // (the requests held behind its warm-up: time from now, as after a
    // compile, and held again if its request compiles next)
    this.releaseHeld(req, true);
    return this.proceed(slot, req);
  }
  if (req.phase === 'compile' && msg.id === req.compileId) {
    if (msg.failed == null && req.kind === 'promptArgs') {
      slot.promptsDerived.add(req.key);
    } else if (msg.failed == null) {
      if (!slot.compiled.has(req.key)) slot.compiled.set(req.key, new Set());
      const set = slot.compiled.get(req.key);
      if (set !== 'all') set.add(req.meta.actionId);
    }
    return this.send(slot, req);
  }
  if (req.msg.id !== msg.id) return;
  this.release(slot);
  if (req.kind === 'safety') {
    // the tools the module's declared text leaves unusable, kept with it
    // for the load to mark (hiddenUnlisted, #400): names only, at most one
    // per action the spec has
    const held = this.modules.get(req.key);
    if (held != null) {
      held.hiddenUnlisted = (msg.failed == null && Array.isArray(msg.hiddenUnlisted))
        ? msg.hiddenUnlisted.filter((p) => Array.isArray(p) && p.length === 2 && typeof(p[0]) === 'string' && typeof(p[1]) === 'string') : [];
    }
    this.finish(req, (msg.failed != null) ? {path: '', reason: `the check failed to run (${String(msg.failed).slice(0, 64)})`} : msg.problem);
  } else if (req.kind === 'devicespec') {
    this.finish(req, (msg.failed != null) ? {specError: {message: `the check failed to run (${String(msg.failed).slice(0, 64)})`, validationErrors: []}}
      : ((msg.specError != null) ? {specError: msg.specError} : null));
  } else if (req.kind === 'warm') {
    if (msg.failed == null) slot.compiled.set(req.key, 'all');
    this.finish(req, (msg.failed != null) ? {failed: String(msg.failed).slice(0, 64)} : null);
  } else if (req.kind === 'question') {
    this.finish(req, (msg.failed != null) ? {failed: String(msg.failed).slice(0, 64)} : (msg.question != null ? msg.question : {schema: null, valid: null}));
  } else if (req.kind === 'prompts') {
    if (msg.failed == null) slot.promptsDerived.add(req.key);
    this.finish(req, (msg.failed != null) ? {failed: String(msg.failed).slice(0, 300)} : {prompts: msg.prompts, completions: msg.completions, resourceCompletions: msg.resourceCompletions});
  } else if (req.kind === 'promptArgs') {
    this.finish(req, (msg.failed != null) ? {failed: String(msg.failed).slice(0, 64)} : {errors: msg.errors});
  } else if (msg.failed != null) {
    this.finish(req, asReply(new CountinghouseError('DEVICE_INVOKE_EXCEPTION', `the module's validation failed to run (${String(msg.failed).slice(0, 64)})`)));
  } else if (msg.refused == null) {
    if (msg.buffer instanceof ArrayBuffer) req.returned = msg.buffer;
    this.finish(req, null);
  } else {
    this.finish(req, [CountinghouseError.fromReplyFields(msg.refused.fields), msg.refused.data]);
  }
  this.dispatch();
};

// `req`, its call past its own deadline before it was started or sent,
// refused a moment after that deadline (CALL_DEADLINE_MARGIN_MS), as every
// other wait is: the call's own timer answers first.
ValidatorPool.prototype.refuseAtCallEnd = function(req) {
  const n = notAfterOf(req);
  const wait = (n != null) ? n + CALL_DEADLINE_MARGIN_MS - Date.now() : 0;
  if (wait <= 0) return this.refuse(req, CALL_DEADLINE, false);
  clearTimeout(req.timer);
  // (kept where forget and close find it, for that moment)
  this.lettingGo.add(req);
  req.timer = setTimeout(() => { this.lettingGo.delete(req); this.refuse(req, CALL_DEADLINE, false); }, wait);
  return undefined;
};

// A request running a compile under the compile budget that holds what
// `req` waits for: its caller's one validation in flight, or its module's
// share. -> that request, or null.
ValidatorPool.prototype.compileAhead = function(req) {
  // (a call's check with a deadline of its own: a prompt's arguments and a
  // question's answer keep their own deadline, as their compile does)
  if (req.meta == null || req.kind !== 'check' || notAfterOf(req) == null) return null;
  for (const slot of this.slots) {
    const c = (slot != null) ? slot.current : null;
    // (a compile under the compile budget, or a warm-up: both the runtime's own waits)
    const runtimeWait = (c != null) && ((c.phase === 'compile' && c.timedFromSend === true) || c.phase === 'warmup');
    if (c == null || c === req || !runtimeWait || c.meta == null) continue;
    // (and only when its own part in the counts is what holds the request)
    if (this.holdsBy(c, req, this.slots.filter((x) => this.servable(x)).length)) return c;
  }
  return null;
};

// The requests held behind `blocker`'s compile (compileAhead), which is
// done: each queued one's bound from now, two check deadlines (the
// blocker's check, then its own), never past its call's own deadline.
// again: a warm-up's, ended or overrun: they may be held again, by the
// compile that can follow it, and they stay the blocker's, so the end of
// that compile (send) gives them their time from then as well, though it
// ends before their bound does; otherwise a bound is moved once.
ValidatorPool.prototype.releaseHeld = function(blocker, again = false) {
  for (const queue of this.queues.values()) {
    for (const q of queue) {
      if (q.heldBy !== blocker || q.phase !== 'queued' || q.done) continue;
      q.heldBy = again ? blocker : null;
      q.moved = true;
      // (held again if the blocker's next step is a compile of its own: a
      // warm-up's request may compile next; each hold ends at its blocker's
      // budget, and none passes the request's own call's deadline)
      if (again) q.extended = false;
      clearTimeout(q.timer);
      const now = Date.now();
      const ms = capped(q, 2 * this.timeoutMs, now);
      q.deadlineAt = now + ms;
      q.queueBoundMs = q.deadlineAt - q.queuedAt;
      q.timer = setTimeout(() => this.onDeadline(q), ms);
    }
  }
};

// A validator is up: every wait for one to start is over. A request waiting
// under its start bound (onDeadline) has its own deadline from now, as one
// served at once would have; one only marked keeps its bound. A request has
// one such wait at most (startWaited). Stated limits: each of these waits as
// a plain one, refused at its check's bound as before this wait existed --
// a request that comes after the overrun; one whose mark a validator up
// ended, though that validator itself then warms up or compiles; and one
// whose replacement starts only after a backoff (workers ending before they
// were ready), past a start's bound.
ValidatorPool.prototype.endFreshWaits = function() {
  const now = Date.now();
  for (const q of this.freshWaits) {
    if (!q.done && q.phase === 'queued' && q.freshWait === 'waiting') {
      clearTimeout(q.timer);
      const ms = capped(q, q.budgetMs, now);
      q.deadlineAt = now + ms;
      q.queueBoundMs = q.deadlineAt - q.queuedAt;
      q.timer = setTimeout(() => this.onDeadline(q), ms);
    }
    q.freshWait = false;
  }
  this.freshWaits.clear();
};

// A request's deadline (or its compile's budget) passed. Queued: dropped,
// never validated or sent on. Running: its worker is replaced.
ValidatorPool.prototype.onDeadline = function(req) {
  if (req.done) return;
  // its call's own deadline, not its budget: the call's timer has answered it
  let notAfter = notAfterOf(req);
  let byCall = notAfter != null && Date.now() >= notAfter;
  if (req.phase === 'queued') {
    // (one with no deadline of its own past its warm-ups' bound: refused now, never held longer for a refusal at its
    // start -- no warm-up run first, no compile's end, no wait for a start)
    const spent = this.warmLeft(req) <= 0;
    // Held behind a warm-up whose own budget ends at the same moment (this
    // bound was moved to its end): the warm-up's deadline first, whichever
    // timer fires first, and its own timer cleared, so it runs once. An
    // overrun is the runtime's fault and gives this request its time from
    // then (requeueWarm), so a tie of the two timers never refuses it; a
    // warm-up let go at its call's deadline releases it as well. The overrun
    // would run in this same tick anyway: nothing is added to the bound. A
    // compile blocker is not run early: one that overruns is refused, and so
    // is this request. Safe from inside this request's own fired timer only
    // because every exit of that overrun releases its held requests
    // (releaseHeld, which re-arms this one's timer) before anything
    // dispatches: a request started from here with no timer of its own would
    // have nothing to refuse a stall. Keep that order.
    const h = req.heldBy;
    if (!byCall && !spent && h != null && !h.done && h.phase === 'warmup' && h.slot != null && h.slot.current === h && req.deadlineAt >= h.deadlineAt) {
      clearTimeout(h.timer);
      this.onDeadline(h);
      // (released by it: its bound moved on; else as any bound that ran out)
      if (req.done || req.phase !== 'queued' || req.deadlineAt > Date.now()) return;
      // (read again: that ran the overrun, and the call's deadline may be read through a getter)
      notAfter = notAfterOf(req);
      byCall = notAfter != null && Date.now() >= notAfter;
    }
    // Held only behind a compile of its caller's or its module's (a
    // compile's request keeps its caller's one validation in flight and its
    // module's share): the wait is the runtime's, so its bound is moved once,
    // to that compile's own end, never past its call's own deadline. A
    // compile that overruns is refused there, and so is this request, if it
    // still waits.
    // (held by the counts alone, behind a warm-up whose own bound has run out though its timer has not run yet: no
    // time is left to move the bound to, so it is refused as a plain wait below, and that warm-up is judged by its own
    // timer -- never run from inside this one's, where what its overrun frees could start this request with no timer
    // of its own. With the event loop late, that is a tick earlier than the overrun would have let it be served: a
    // stated limit)
    const blocker = (!byCall && !spent && req.extended !== true) ? this.compileAhead(req) : null;
    if (blocker != null) {
      // (one reading of the clock: the moved bound is the blocker's own end, never a moment past it)
      const now = Date.now();
      const ms = capped(req, blocker.deadlineAt - now, now);
      if (ms > 0) {
        req.extended = true;
        req.moved = true;
        req.heldBy = blocker;
        req.deadlineAt = now + ms;
        req.queueBoundMs = req.deadlineAt - req.queuedAt;
        req.timer = setTimeout(() => this.onDeadline(req), ms);
        return;
      }
    }
    // A request a warm-up overrun sent back (requeueWarm), or one waiting
    // behind it, with no validator up to take it (each replaced, the spare's
    // and its replacement's start, or its background compile, not done):
    // waiting for one to start is the runtime's own wait, so it waits under
    // its call's own deadline and a start's own bound (a start, then a
    // replacement's background compile: START_WAIT_LIMIT compile budgets),
    // once, never its check's budget; the moment one is up (dispatch), its
    // own deadline from then (endFreshWaits). One with no deadline of its
    // own is refused as before, and so is one with a validator up but busy,
    // or one past a start's bound: a plain queue wait.
    if (!byCall && !spent && !this.closed && req.freshWait === true && req.startWaited !== true && notAfter != null && !this.slots.some(isUp)) {
      const now = Date.now();
      const ms = capped(req, START_WAIT_LIMIT * this.compileMs, now);
      if (ms > 0) {
        req.freshWait = 'waiting';
        // (once per request: a later overrun never gives it another)
        req.startWaited = true;
        req.moved = true;
        req.deadlineAt = now + ms;
        req.queueBoundMs = req.deadlineAt - req.queuedAt;
        req.timer = setTimeout(() => this.onDeadline(req), ms);
        return;
      }
    }
    const queue = this.queues.get(req.key);
    if (queue != null) {
      const i = queue.indexOf(req);
      if (i !== -1) queue.splice(i, 1);
      if (queue.length === 0) { this.queues.delete(req.key); this.order = this.order.filter((k) => k !== req.key); }
    }
    if (spent) {
      // (those held behind it: their own time from now; refused as at that bound, the whole of it)
      this.releaseHeld(req);
      req.queueBoundMs = START_WAIT_LIMIT * this.compileMs;
    }
    return this.refuse(req, byCall ? CALL_DEADLINE : 'its wait in the queue', false);
  }
  if (req.slot != null && req.slot.current === req && req.phase === 'warmup') {
    const slot = req.slot;
    this.release(slot);
    // (one with no deadline of its own whose warm-up was cut by its warm-ups' bound, never the compile budget, as
    // warmUp decided: let go as at a call's deadline -- the validator not at fault, never replaced for it)
    const atBound = !byCall && req.warmCut === true;
    if (byCall || atBound) {
      // let go for its call; the validator finishes warming up before it
      // takes another request
      this.watchBackground(slot, req.warmId, {key: req.key, actionId: null, warmup: true, startedAt: req.warmStartedAt});
      this.releaseHeld(req, true);
      if (atBound) {
        req.phase = 'queued';
        req.queueBoundMs = START_WAIT_LIMIT * this.compileMs;
      }
      this.refuse(req, byCall ? CALL_DEADLINE : 'its wait in the queue', false);
      // (the other validators serve the queue meanwhile)
      return this.dispatch();
    }
    // Past the compile budget: the runtime's own fault (requeueWarm), and the
    // validator is replaced.
    try {
      this.requeueWarm(req, `did not warm up within ${this.compileMs} ms`);
    } finally {
      // (replaced whatever the requeue met)
      this.fail(slot, 'its warm-up');
    }
    return undefined;
  }
  if (req.slot != null && req.slot.current === req) {
    if (req.phase === 'compile') {
      // The call's own deadline passed while its action compiled: refused,
      // with no strike, and the compile goes on in the background, under the
      // compile budget (the review of #165). The validator takes no call
      // until it is done.
      const slot = req.slot;
      this.release(slot);
      // (its compile's three budgets counted from when it started, the call's
      // part of it included)
      this.watchBackground(slot, req.compileId, {key: req.key, actionId: req.meta.actionId, prompts: req.kind === 'promptArgs', startedAt: req.compileStartedAt});
      this.refuse(req, byCall ? CALL_DEADLINE : 'its action still compiling', false);
      // (the other validators serve the queue meanwhile)
      return this.dispatch();
    }
    const ran = ranOf(req);
    if (byCall && ran < req.budgetMs) {
      // refused for its call; its validator is judged on a full budget of
      // its own, as a check that started late is (runDeadline): armed before
      // the refusal, whose log may throw
      req.judgeTimer = setTimeout(() => this.runDeadline(req), req.budgetMs - ran);
      this.refuse(req, CALL_DEADLINE, false);
      return;
    }
    return this.runDeadline(req);
  }
};

// A running request's deadline: judged one turn of this thread's loop later.
// The deadline is a timer here and its clock is the wall's, and timers run
// before messages: after a pause of this thread longer than the deadline (a
// collection, a busy machine), the timer comes first though the validator
// answered long before. Judged at once, that terminated a validator which had
// done its work and struck the module for it. What the validator posted is
// read in between, and so is its end: either has settled the request and
// freed its slot, and there is nothing left to judge (never a second refusal,
// strike or replacement).
ValidatorPool.prototype.runDeadline = function(req) {
  const slot = req.slot;
  setImmediate(() => {
    if (slot.current !== req) return;
    // Started late (its wait in the queue used most of its deadline): it is
    // refused as a wait, never as a stall of its own, and its validator is
    // given a full budget from the start before it counts as stalled.
    // (its run time never shortened by a wall-clock step back: ranOf)
    const left = req.budgetMs - ranOf(req);
    if (left > 0) {
      if (!req.done && req.timedFromSend !== true) {
        // (armed before the refusal, whose log may throw)
        req.judgeTimer = setTimeout(() => this.runDeadline(req), Math.ceil(left));
        this.refuse(req, 'its wait in the queue', false);
        return;
      }
      // its own budget not run yet (a timer a moment early, or one whose
      // deadline runs from its send): judged when it has
      req.judgeTimer = setTimeout(() => this.runDeadline(req), Math.ceil(left));
      return;
    }
    this.fail(slot, 'its deadline');
  });
};

// A compile in `slot` with no call waiting on it (a replacement warming its
// slot's home modules, or a spilled check's compile that outlasted the
// check). The module's schemas were compiled within the budget at its load,
// so a slow one here is the machine, never a strike: past the budget it is
// logged, and past three budgets the validator is replaced.
const BACKGROUND_LIMIT = 3;
// A wait for a validator to start after a warm-up overrun (onDeadline), in
// compile budgets: its start, then its background compile's limit
const START_WAIT_LIMIT = BACKGROUND_LIMIT + 1;
ValidatorPool.prototype.watchBackground = function(slot, id, job) {
  const nameOf = () => { const m = this.modules.get(job.key); return (m != null) ? m.name : job.key.replace(/#.*$/, ''); };
  // (counted from when the compile started: one a call began goes on from
  // there, never three budgets more)
  const startedAt = Number.isFinite(job.startedAt) ? job.startedAt : Date.now();
  job.timer = setTimeout(() => {
    if (!slot.background.has(id) || slot.ending) return;
    // (a compile of a module forgotten meanwhile is dropped; a warm-up is the validator's own, whatever module it was for)
    if (job.warmup !== true && !this.modules.has(job.key)) { slot.background.delete(id); return this.dispatch(); }
    LOG.W(`validator: ${nameOf()}: ${job.warmup === true ? 'its validator warming up' : 'compiling'} in the background past ${this.compileMs} ms`);
    job.timer = setTimeout(() => {
      if (!slot.background.has(id) || slot.ending) return;
      slot.background.delete(id);
      LOG.E(new Error(`validator: ${nameOf()}: ${job.warmup === true ? 'its validator warming up' : 'compiling'} in the background past ${BACKGROUND_LIMIT * this.compileMs} ms; the validator is replaced`));
      this.fail(slot, 'its background compile');
    }, Math.max(0, startedAt + BACKGROUND_LIMIT * this.compileMs - Date.now()));
    job.timer.unref();
  }, Math.max(0, startedAt + this.compileMs - Date.now()));
  job.timer.unref();
  slot.background.set(id, job);
};

// The request `slot` holds missed its deadline, or the worker ended: the
// request is refused, then the worker replaced (after a backoff when it keeps
// happening) and the queue served. In that order, since starting a replacement
// can throw (no thread to be had): the request has its answer by then, and the
// queue is served all the same. Each is done whatever the one before it meets.
ValidatorPool.prototype.fail = function(slot, why) {
  let req = slot.current;
  this.release(slot);
  slot.ending = true;
  try {
    // (a warm-up its worker ended under: the runtime's own fault, no strike and
    // no caller stall: its request goes back to the head of the round; inside
    // the try, so the validator is replaced whatever it meets)
    if (req != null && req.phase === 'warmup' && !req.done) {
      const warming = req;
      req = null;
      this.requeueWarm(warming, `ended while it warmed up (${why})`);
    }
    const now = Date.now();
    const ownStall = req != null && (req.phase === 'compile' || req.kind === 'warm' || (req.kind === 'check' && req.meta.which === 'output'));
    if (ownStall) {
      // the module's own output or compile: it waits a cool-down before it
      // gets another validator
      this.cooldown.set(req.key, now + COOLDOWN_MS);
      this.stalledAt.set(req.key, now);
      setTimeout(() => this.dispatch(), COOLDOWN_MS + 5).unref();
      // a call answered already (it started late, and was refused as a wait)
      // whose check then ran a full budget: a stall all the same
      if (req.done) {
        const m = this.modules.get(req.key);
        const name = (m != null) ? m.name : req.key.replace(/#.*$/, '');
        LOG.E(new Error(`validator: ${name}/${req.meta.action}: ${req.meta.which} ran past a full budget (${why}); a strike against the module`));
        this.strike(name);
      }
    } else if (req != null && (req.kind === 'check' || req.kind === 'promptArgs') && req.meta.which === 'input') {
      // an input's (a prompts/get's arguments are one: the review of #321):
      // held against its caller, and nothing else
      const m = this.modules.get(req.key);
      this.callerStalled(req.meta.caller, (m != null) ? m.name : req.key.replace(/#.*$/, ''));
    }
    if (req != null && !req.done) {
      // Its own schema or output: a compile, a warm compile or an output's
      // check. Not an input's (any caller can send one), nor the safety check.
      this.refuse(req, why, ownStall);
    }
  } finally {
    try {
      if (slot.worker != null) slot.worker.terminate().catch(() => {});
      const index = this.slots.indexOf(slot);
      this.respawns.push(Date.now());
      if (this.respawns.length > 100) this.respawns.shift();
      // at once, unless workers keep ending before they are ready
      if (!slot.ready) this.startFailures += 1;
      const delay = slot.ready ? 0 : respawnDelay(this.startFailures);
      for (const job of slot.background.values()) clearTimeout(job.timer);
      slot.background.clear();
      if (slot === this.spare) {
        // the spare itself ended: another, after the backoff
        if (!this.closed) this.spare = this.spawn(delay);
      } else if (index !== -1 && !this.closed) {
        // the spare takes the place at once when it is ready (it warms nothing,
        // so it has nothing to finish) and no resize is replacing it; a new spare
        // starts after the backoff
        if (isUp(this.spare)) {
          // (no longer the spare before its successor starts: one validator never stands in both places)
          const spare = this.spare;
          this.spare = null;
          this.slots[index] = spare;
          this.spare = this.spawn(delay);
        } else {
          this.slots[index] = this.spawn(delay, true);
        }
      }
    } finally {
      this.dispatch();
    }
  }
};

ValidatorPool.prototype.refuse = function(req, why, strike) {
  const m = this.modules.get(req.key);
  const name = (m != null) ? m.name : req.key.replace(/#.*$/, '');
  // A request refused before any validator started it waited out its queue
  // bound: a call's deadline, or a load's loadQueueMs (30 s). That is the time
  // it was not validated within, never the compile budget it never reached
  // (#327's review: a load refused in the queue said "within 10000 ms").
  const queued = req.phase === 'queued';
  const queueMs = req.queueBoundMs;
  // (one whose validator ended was not timed: no bound is said)
  const whyNot = (ms) => (why === ENDED ? ', because the validator stopped before it answered' : ` within ${ms} ms`);
  // (answered first: a log that throws never leaves the request held)
  if (req.kind === 'warm') {
    const warmMs = queued ? queueMs : this.compileMs;
    this.finish(req, {timeout: CountinghouseError.withFields('VALIDATION_TIMEOUT', {module: name, action: req.meta.action,
      which: req.meta.which, ms: warmMs, why: whyNot(warmMs)})});
    // (the strike before the log: a log that throws never loses it)
    if (strike) this.strike(name);
    LOG.E(new Error(`validator: ${name}: its schemas were not compiled within ${warmMs} ms (${why})`));
    return;
  }
  // (a check refused while its action compiled: the compile budget it was not compiled within)
  const compiling = req.phase === 'compile';
  // (cut by its call's own deadline: the time its call had left when it was queued)
  const ms = (why === CALL_DEADLINE) ? Math.max(0, (notAfterOf(req) || req.queuedAt) - req.queuedAt) : queued ? queueMs
    : (compiling && req.timedFromSend === true) ? this.compileMs
    : (req.kind === 'check' || req.kind === 'question' || req.kind === 'promptArgs') ? this.timeoutMs : this.compileMs;
  const err = CountinghouseError.withFields('VALIDATION_TIMEOUT', {module: name, action: req.meta.action,
    which: req.meta.which, ms: ms, why: whyNot(ms)});
  this.finish(req, (req.kind === 'check') ? asReply(err) : {timeout: err});
  if (strike) this.strike(name);
  // (numbers only: how long its validator had been idle before it, in seconds, and how long it ran there)
  const now = Date.now();
  const timing = queued ? `; it waited ${now - req.queuedAt} ms in the queue`
    : `; its validator idle ${Number.isFinite(req.idleMs) ? Math.round(req.idleMs / 1000) : '?'} s before it, ${req.phase === 'warmup' ? `warming up ${now - req.warmStartedAt}` : compiling ? `compiling ${now - req.compileStartedAt}` : `checking ${now - (req.startedAt || now)}`} ms`;
  LOG.E(new Error(`validator: ${name}/${req.meta.action}: ${req.meta.which} not validated: ${why} (${ms} ms)${timing}${strike ? '; a strike against the module' : ''}`));
};

ValidatorPool.prototype.strike = function(name) {
  const now = Date.now();
  const times = (this.strikes.get(name) || []).filter((t) => now - t < STRIKE_WINDOW_MS);
  times.push(now);
  this.strikes.set(name, times);
  if (times.length >= STRIKES && !this.quarantined.has(name)) {
    this.quarantined.add(name);
    LOG.E(new Error(`validator: ${name}: quarantined after ${STRIKES} validation timeouts of its own outputs or compiles in ${STRIKE_WINDOW_MS / 60000} minutes; its calls are refused until an operator loads it again`));
  }
};

// A raise of maxOutputBytes confirmed for this start (part 3 P2, Task 5): a
// validator with the old heap would crash on the bigger value, so each slot
// whose heap is below resourceLimitsFor(maxOutputBytes) is replaced in turn,
// the spare first, then each validator: it takes no new request, its held
// request answers within its own deadline, and its place is taken by the
// (resized) spare when that is ready, or by a replacement, ready and warmed
// before the next slot. Resizes run one at a time; a smaller cap does
// nothing; a resize's replacements are no crash, and never counted in
// respawns (a replacement whose start throws counts toward the start
// backoff, as any start that throws does). -> Promise, resolved when every slot runs
// at the new limits (or the pool closed).
// A held request is bounded by its own deadline (and a slot that misses it
// is failed and replaced), and a replacement warms within the compile
// budgets; past this a resize stops where it is, never retiring a slot that
// still holds a request or leaving the pool short: what is resized stays
// (a larger heap is harmless), and the raise is not applied.
const RESIZE_SLOT_WAIT_MS = 5 * 60 * 1000;
ValidatorPool.prototype.resize = function(maxOutputBytes) {
  const run = () => this.resizeNow(maxOutputBytes);
  const p = (this.resizing || Promise.resolve()).then(run, run);
  this.resizing = p.catch(() => {});
  return p;
};

ValidatorPool.prototype.resizeNow = async function(maxOutputBytes) {
  const limits = resourceLimitsFor(maxOutputBytes);
  const target = limits.maxOldGenerationSizeMb;
  // every slot started from now on takes the larger limits (a slot started
  // with them is never replaced); the resize is done only when no live slot,
  // the spare included, runs below the target (a resize stopped part way is
  // finished by the next one, never taken as done: the review of #222)
  if (target > this.resourceLimits.maxOldGenerationSizeMb) this.resourceLimits = limits;
  const below = (s) => s != null && !s.ending && s.worker != null && s.limitMb < target;
  if (!below(this.spare) && !this.slots.some(below)) return;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
  // -> whether cond came true (or the pool closed)
  const until = async (cond) => {
    for (let w = 0; !this.closed && !cond() && w < this.resizeWaitMs; w += 10) await sleep(10);
    return this.closed || cond();
  };
  const stop = (slot, why) => {
    if (slot != null) slot.draining = false;
    this.dispatch();
    throw Object.assign(new Error(`the validators were not resized: ${why}`), {code: 'RESIZE_STOPPED'});
  };
  const warmedNow = (slot) => slot != null && (slot.ending || (slot.ready && slot.background.size === 0));
  // the slot it waits on, started and warmed; one whose start threw stops the resize at once (going on would retire
  // running validators while none can start), never waited out
  const threw = (slot) => slot != null && !slot.ending && slot.startError != null;
  const started = async (get, why) => {
    if (!(await until(() => warmedNow(get()) || threw(get())))) stop(null, why);
    if (!this.closed && threw(get())) stop(null, `a validator could not be started (${startErrorText(get().startError)})`);
  };
  const retire = (slot) => {
    slot.ending = true;
    for (const job of slot.background.values()) clearTimeout(job.timer);
    slot.background.clear();
    if (slot.worker != null) slot.worker.terminate().catch(() => {});
  };
  // its held request answered (or the slot ended on its own: fail() has
  // replaced it at the new limits); one still held at the wait's end stops
  // the resize, and is never terminated by it
  const drained = async (slot) => {
    slot.draining = true;
    if (!(await until(() => slot.current == null || slot.ending))) stop(slot, 'a validator still held its request');
    return !slot.ending && !this.closed;
  };
  // a slot whose start is still pending (a delayed replacement) starts with
  // the limits then in force: nothing to replace
  const pending = (slot) => slot.worker == null && !slot.ending;
  // the spare
  const spare = this.spare;
  if (spare != null && !pending(spare) && spare.limitMb < target && await drained(spare)) {
    if (this.spare === spare) {
      retire(spare);
      this.spare = this.spawn(0);
    }
  }
  await started(() => this.spare, 'the spare did not start');
  // each validator
  for (let i = 0; i < this.slots.length && !this.closed; i++) {
    const slot = this.slots[i];
    if (slot == null || pending(slot) || slot.limitMb >= target) continue;
    if (!(await drained(slot)) || this.slots[i] !== slot) continue;
    retire(slot);
    const s = this.spare;
    if (s != null && !s.ending && !s.draining && s.ready && s.background.size === 0 && s.limitMb >= target) {
      this.spare = null;
      this.slots[i] = s;
      this.spare = this.spawn(0);
      this.dispatch();
      await started(() => this.spare, 'a new spare did not start');
    } else {
      this.slots[i] = this.spawn(0, true);
      this.dispatch();
      await started(() => this.slots[i], 'a replacement did not start');
    }
  }
};

ValidatorPool.prototype.close = function() {
  this.closed = true;
  // (those waiting out their call's deadline answered now: nothing else would)
  for (const req of [...this.lettingGo]) {
    clearTimeout(req.timer);
    this.lettingGo.delete(req);
    this.refuse(req, CALL_DEADLINE, false);
  }
  for (const slot of this.slots.concat(this.spare != null ? [this.spare] : [])) {
    slot.ending = true;
    if (slot.worker != null) slot.worker.terminate().catch(() => {});
  }
  this.slots = [];
};

// The main thread's pool, started on first use.
let shared = null;
function pool() {
  if (shared == null) {
    shared = new ValidatorPool({size: options.validatorWorkers, timeoutMs: options.validationTimeoutMs,
      compileMs: options.validationCompileMs, maxOutputBytes: options.maxOutputBytes, workerOptions: options.getOptionsForWorker()});
  }
  return shared;
}

// A start with modules to load (--loadModule) starts the pool with the
// process (startup levers, (1)): the validators' boot then overlaps the main
// thread's own before it listens, rather than beginning with the first
// module's spec checks, which waited about 1.4 s for it (pack 1, 2 CPUs). A
// start with none starts no validator until one is needed, as before, and so
// does --no-workerThread, where no module's spec is checked in one.
// -> the pool, or null when none was started here.
function startEarly() {
  const dirs = options.localModulePath;
  const some = (typeof(dirs) === 'string' && dirs !== '') || (Array.isArray(dirs) && dirs.length > 0);
  if (!some || options.workerThread !== true || shared != null) return null;
  LOG.I(`validator pool: started with the process, for --loadModule (${options.validatorWorkers} validators and a spare)`);
  return pool();
}

// The shared pool when it has started, else null (a resize has nothing to
// replace: a pool started later takes the options then in force).
function started() { return shared; }

// The shared pool closed and forgotten: the next pool() starts a new one,
// with the options then in force. Never a closed pool left shared: one has
// no validators, so every request after it waits out its queue deadline
// (#321's CI: module-loading 23 closed it, and mcp-contract 24, later in
// the same mocha run, could not load a module's prompts).
function closeShared() {
  if (shared == null) return;
  const was = shared;
  shared = null;
  was.close();
}

// A session's raise of maxOutputBytes (shared runtime B2 Task 2): the shared
// pool grows for the largest effective cap, through resize (which never
// shrinks in release 1). Awaited before the raise applies, so a failed
// resize applies nothing (B2 Task 5). Nothing to grow before the pool starts:
// it is sized from the options when it does.
function growFor(maxOutputBytes) {
  if (shared == null) return Promise.resolve();
  return shared.resize(maxOutputBytes);
}

module.exports = {ValidatorPool, pool, startEarly, started, closeShared, growFor, respawnDelay, defaultValidatorWorkers, homeIndex, STRIKES, STRIKE_WINDOW_MS, CALLER_STALLS, STALL_MEMORY_MS, CALLER_COOLDOWN_MS, CALL_DEADLINE_MARGIN_MS, START_WAIT_LIMIT};
