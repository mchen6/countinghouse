'use strict';
// #482's high, round 2: a runtime-issued error that LEAVES A MODULE HANDLER
// is the module's answer (kind module, 500), whatever its code's row says,
// except the settings gate's claims (SETTING_REQUIRED, SETTING_NOT_READY),
// which a handler passes through as the end caller's. True by construction
// at the one boundary every case crosses (CountinghouseError.answerable, the
// copy handler-answer makes), so it holds for every refusal a composer gets
// from ctx.call and ctx.serviceClient, before the invoke or from the part.
// Tested through a real buildCtx, its ctx.call and ctx.serviceClient, and
// the real handler-answer path (Service.doActionCall), with only the
// main-thread service client stubbed. Also: the retry hint is the limiters'
// alone, private and clamped; the mark crosses a reply, a task's failure
// record and a job's public record; a crash fallback drops it.
const assert = require('assert');
const optionsScope = require('../helpers/options-scope');
const {preloadLibs} = require('../helpers/preload-libs');
const {CountinghouseError, statusOf, kindOf, setRetryAfter, retryAfterOf, fromHandler} = require('../../lib/countinghouse-error');
const {CODES} = require('../../lib/error-catalogue');
const {buildCtx} = require('../../lib/handler-ctx');
const Service = require('../../lib/service');

const CALLEE = 'compose-callee/calleeService.double';
// (single-thread mode checks the hop's target among the composition's
// declared targets: deviceID|serviceID|action)
const TARGET = `${require('../../lib/call-address').deviceIDForName('compose-callee')}|urn:countinghouse-test:serviceID:calleeService|double`;
const boundDevice = () => ({_compositionSettled: true, _composition: {identity: '(bound)', allowed: {[CALLEE]: true}, targets: [TARGET]}});

// a handler's answer, through the real path (handler-answer's fail)
function answer(invoke) {
  const stubDevice = {deviceID: 'stub', resolveSchemaFromPath: function() {}};
  const service = new Service(stubDevice, 'urn:test:serviceID:svc', {actionList: []});
  const action = {name: 'act', invoke: invoke, input: null, output: null};
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer')), 2000);
    service.doActionCall(action, {}, (err, data) => { clearTimeout(timer); resolve({err: err, data: data}); });
  });
}
// the main thread's device query and service client, stubbed: the part's
// spec query refusing (before the invoke), the client refusing, or a client
// whose invoke the part refuses
const PART_SPEC = {device: {serviceList: {'urn:countinghouse-test:serviceID:calleeService': {actionList: [{name: 'double'}]}}}};
function withServiceClient(behave, fn) {
  const impl = require('../../lib/countinghouse-util');
  const saved = {createServiceClient: impl.createServiceClient, queryDeviceSpec: impl.queryDeviceSpec};
  impl.queryDeviceSpec = behave.query || ((id, cb) => cb(null, PART_SPEC));
  impl.createServiceClient = behave.client || ((o, cb) => cb(null, {deviceID: o.deviceID, serviceID: o.serviceID, invoke: (req, done) => done(null, {})}));
  return Promise.resolve().then(fn).finally(() => Object.assign(impl, saved));
}
const queryRefuses = (code) => ({query: (id, cb) => cb(new CountinghouseError(code, id))});
const refusedBefore = (code) => ({client: (o, cb) => cb(new CountinghouseError(code, o.deviceID))});
const partRefuses = (err) => ({client: (o, cb) => cb(null, {deviceID: o.deviceID, serviceID: o.serviceID, invoke: (req, done) => done(err, null)})});
const callRefusal = async () => {
  try { await buildCtx(boundDevice(), {ctx: {appKey: 'k'}}, {}).call(CALLEE, {}); } catch (e) { return e; }
  throw new Error('ctx.call did not reject');
};
const shape = (e) => [e.code, statusOf(e), kindOf(e)];
const TMP = require('../helpers/test-tmp').forFile(['ch-v34-']);

describe('validation 34: what leaves a module handler is the module\'s answer (#482\'s high, round 2)', () => {
  // (single-thread mode, in this describe only: never at load, #477)
  let keptOptions;
  before(() => {
    keptOptions = optionsScope.snapshot();
    require('../../lib/cli-options').setOptions({workerThread: false});
  });
  after(() => optionsScope.restore(keptOptions));
  // every lib a case requires, loaded once after the options above, under
  // its own bound: a case's first load ran past its 2 s timeout under load
  // (test/helpers/preload-libs.js)
  before(preloadLibs(['device-manager', 'job-control-common', 'mcp/gateway', 'mcp/tool-registry', 'listing-scope',
    'sessions', 'session-module-record', 'metering/local-provider', 'store', 'rate-limit-gate']));

  // (a code the part's handler threw crosses with its mark; ctx.call issues a fresh error from it, which kept the code and lost
  // the mark: the composer then held the part's own throw as the runtime's -- on either path, the one place both pass)
  it('ctx.call: a code the part\'s handler threw reaches the composer still marked the handler\'s, never the runtime\'s', () =>
    withServiceClient(partRefuses(CountinghouseError.fromReplyFields({errCode: 'RUNTIME_BUSY', errMsg: 'the part chose these words', errFromHandler: true})), async () => {
      const refusal = await callRefusal();
      assert.strictEqual(refusal.code, 'RUNTIME_BUSY');
      assert.strictEqual(fromHandler(refusal), true, 'the mark kept');
      assert.deepStrictEqual([kindOf(refusal), statusOf(refusal)], ['module', 500]);
    }));

  it('ctx.call: a refusal before the invoke (the part\'s device query, DEVICE_NOT_FOUND), passed on by the composer, answers 500, kind module', () =>
    withServiceClient(queryRefuses('DEVICE_NOT_FOUND'), async () => {
      const refusal = await callRefusal();
      assert.deepStrictEqual(shape(refusal), ['DEVICE_NOT_FOUND', 404, 'caller'], 'premise: as the composer holds it');
      const a = await answer(() => { throw refusal; });
      assert.deepStrictEqual(shape(a.err), ['DEVICE_NOT_FOUND', 500, 'module']);
    }));

  // (the medium on round 2, 7: the module's answer, whatever its row says,
  // retryable too)
  it('a passed-on RUNTIME_BUSY is the module\'s answer: 500, kind module, not retryable, no hint', () =>
    withServiceClient(partRefuses(setRetryAfter(new CountinghouseError('RUNTIME_BUSY'), 500, 1000)), async () => {
      const a = await answer(async() => { throw await callRefusal(); });
      assert.deepStrictEqual([...shape(a.err), a.err.retryable, retryAfterOf(a.err)], ['RUNTIME_BUSY', 500, 'module', false, undefined]);
      const crossed = CountinghouseError.fromReplyFields(CountinghouseError.replyFields(a.err));
      assert.strictEqual(CountinghouseError.fromReply(crossed).retryable, false, 'the runtime\'s copy of it across a reply');
    }));

  // (#482's high, round 3, 1: one rule, whatever the code: what left a
  // handler is not retried, as it is not retryable)
  it('a job\'s run is not retried for any error that left a handler, whatever its code, across a reply too', async () => {
    const {notRetried} = require('../../lib/job-control-common');
    for (const code of ['SERVICE_NOT_FOUND', 'DEVICE_NOT_FOUND', 'MODULE_RELOADING', 'ACTION_NOT_FOUND', 'RUNTIME_BUSY']) {
      const a = await withServiceClient(refusedBefore(code), async () => answer(async() => {
        throw await new Promise((resolve) => buildCtx(boundDevice(), {}, {}).serviceClient({deviceID: 'd', serviceID: 's'}, (e) => resolve(e)));
      }));
      assert.strictEqual(fromHandler(a.err), true, `premise: ${code} left a handler`);
      assert.strictEqual(notRetried(a.err.code, a.err), true, code);
      const crossed = CountinghouseError.fromReplyFields(CountinghouseError.replyFields(a.err));
      assert.strictEqual(notRetried(crossed.code, crossed), true, `${code} across a reply`);
    }
    // (the runtime's own, never through a handler: as before)
    assert.strictEqual(notRetried('MODULE_RELOADING', new CountinghouseError('MODULE_RELOADING')), false);
  });

  it('ctx.call: the part\'s own refusal of the composer\'s input (INPUT_DATA_VALIDATION_FAIL), rethrown or called back, answers 500, kind module', () =>
    withServiceClient(partRefuses(new CountinghouseError('INPUT_DATA_VALIDATION_FAIL')), async () => {
      const refusal = await callRefusal();
      const thrown = await answer(() => { throw refusal; });
      const calledBack = await answer((args, cb) => cb(refusal));
      const returned = await answer(async() => refusal);
      for (const a of [thrown, calledBack, returned]) assert.deepStrictEqual(shape(a.err), ['INPUT_DATA_VALIDATION_FAIL', 500, 'module']);
    }));

  it('ctx.serviceClient: SERVICE_NOT_FOUND before the invoke, passed on, answers 500, kind module', () =>
    withServiceClient(refusedBefore('SERVICE_NOT_FOUND'), async () => {
      const refusal = await new Promise((resolve) => buildCtx(boundDevice(), {}, {}).serviceClient({deviceID: 'd', serviceID: 'bad'}, (e) => resolve(e)));
      const a = await answer(() => refusal);
      assert.deepStrictEqual(shape(a.err), ['SERVICE_NOT_FOUND', 500, 'module']);
    }));

  it('a hop\'s RATE_LIMIT_EXCEEDED (the binding identity\'s budget, single-thread) is the composer\'s: 500, no retry hint', () =>
    withServiceClient(partRefuses(setRetryAfter(new CountinghouseError('RATE_LIMIT_EXCEEDED'), 900, 1000)), async () => {
      const a = await answer(async() => { throw await callRefusal(); });
      assert.deepStrictEqual(shape(a.err), ['RATE_LIMIT_EXCEEDED', 500, 'module']);
      assert.strictEqual(retryAfterOf(a.err), undefined);
    }));

  it('the settings gate\'s claims pass through as the end caller\'s: SETTING_REQUIRED keeps its row', () =>
    withServiceClient(partRefuses(new CountinghouseError('SETTING_REQUIRED')), async () => {
      const a = await answer(async() => { throw await callRefusal(); });
      assert.deepStrictEqual(shape(a.err), ['SETTING_REQUIRED', CODES.SETTING_REQUIRED.httpStatus, 'caller']);
    }));

  it('the mark crosses a reply, a task\'s failure record and a job\'s public record', async () => {
    const a = await withServiceClient(queryRefuses('DEVICE_NOT_FOUND'), async () => answer(async() => { throw await callRefusal(); }));
    assert.strictEqual(fromHandler(a.err), true);
    const fields = CountinghouseError.replyFields(a.err);
    assert.strictEqual(fields.errFromHandler, true);
    const crossed = CountinghouseError.fromReplyFields(fields);
    assert.deepStrictEqual(shape(crossed), ['DEVICE_NOT_FOUND', 500, 'module'], 'across a reply');
    assert.deepStrictEqual([statusOf(CountinghouseError.fromReply(crossed)), kindOf(CountinghouseError.fromReply(crossed))], [500, 'module'], 'a copy of it');
    const common = require('../../lib/job-control-common');
    const text = common.runFailure(common.handlerAnswer(new Error(common.failureText(a.err, {era: 'modern'}))), 'j1', true);
    const task = require('../../lib/mcp/gateway').taskFailureFor({job: {id: 'j1', failedReason: text}});
    assert.deepStrictEqual(shape(task), ['DEVICE_NOT_FOUND', 500, 'module'], 'a task\'s failure');
    const reason = common.runFailure(common.handlerAnswer(new Error(common.failureText(a.err))), 'j1', true);
    // (BullMQ keeps the stack the runner stores, its head the stored text; no
    // stacktrace is answered)
    const record = common.publicRecord({job: {id: 'j1', failedReason: reason, stacktrace: [`UnrecoverableError: ${reason}\n    at x (y.js:1:1)`]}});
    assert.strictEqual(record.job.failedKind, 'module');
    assert.ok(!record.job.failedReason.includes('\u001f'), 'no runner mark in the public record');
    assert.ok(!record.job.failedReason.includes('fromHandler'));
    assert.deepStrictEqual(record.job.stacktrace, [], 'no stacktrace');
    // (a legacy task's statusMessage, from the same reason: the medium on
    // round 2, 1)
    const legacy = require('../../lib/mcp/gateway').jobToTaskFor({state: 'failed', job: {id: 'j1', failedReason: reason, timestamp: 0, opts: {}}});
    assert.ok(!legacy.statusMessage.includes('fromHandler'), legacy.statusMessage);
    assert.ok(legacy.statusMessage.startsWith('DEVICE_NOT_FOUND: '));
  });

  it('a SETTING_REQUIRED\'s names are read back for a task, and never reach a job\'s public record', () => {
    const common = require('../../lib/job-control-common');
    const err = CountinghouseError.withFields('SETTING_REQUIRED', {missingSettings: ['apiToken', 'region']});
    const reason = common.runFailure(common.handlerAnswer(new Error(common.failureText(err, {era: 'modern'}))), 'j2', true);
    assert.deepStrictEqual(common.decodeFailedReason(reason, 'j2').missingSettings, ['apiToken', 'region']);
    const task = require('../../lib/mcp/gateway').taskFailureFor({job: {id: 'j2', failedReason: reason}});
    assert.deepStrictEqual([task.code, task.fields.missingSettings], ['SETTING_REQUIRED', ['apiToken', 'region']]);
    const record = common.publicRecord({job: {id: 'j2', failedReason: common.runFailure(common.handlerAnswer(new Error(common.failureText(err))), 'j2', true)}});
    assert.ok(!record.job.failedReason.includes('\u001f') && !record.job.failedReason.includes('missingSettings'), record.job.failedReason);
    assert.strictEqual(record.job.failedKind, undefined);
  });

  it('a crash fallback carries no mark of the error it replaces', () => {
    const sent = [];
    let first = true;
    CountinghouseError.postReply((env) => { if (first) { first = false; throw new Error('cannot clone'); } sent.push(env); },
      {id: 1, errMsg: 'x', errCode: 'DEVICE_NOT_FOUND', errFromHandler: true, data: {f: () => 0}});
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].errFromHandler, undefined);
  });

  // #482's high, round 2, 3: the hint is the limiters' alone
  it('the retry hint is held privately, written only by a limiter, clamped to its window, never read from properties', () => {
    const e = setRetryAfter(new CountinghouseError('RATE_LIMIT_EXCEEDED'), 1e30, 1000);
    assert.strictEqual(retryAfterOf(e), 1, 'clamped to the 1 s window');
    // (no window reported: no hint at all, never a wrong one; #482's high,
    // round 3, 5)
    for (const windowMs of [undefined, null, 0, -1, NaN, Infinity, '1000']) {
      assert.strictEqual(retryAfterOf(setRetryAfter(new CountinghouseError('RATE_LIMIT_EXCEEDED'), 900, windowMs)), undefined, String(windowMs));
    }
    const forged = new CountinghouseError('RATE_LIMIT_EXCEEDED');
    Object.defineProperty(forged, 'retryAfterMs', {value: 1e30, enumerable: true});
    const saved = Object.getOwnPropertyDescriptor(Error.prototype, 'retryAfterMs');
    Object.defineProperty(Error.prototype, 'retryAfterMs', {value: 5000, configurable: true});
    try {
      assert.strictEqual(retryAfterOf(forged), undefined);
    } finally {
      if (saved != null) Object.defineProperty(Error.prototype, 'retryAfterMs', saved); else delete Error.prototype.retryAfterMs;
    }
    assert.strictEqual(retryAfterOf(setRetryAfter(new CountinghouseError('RUNTIME_BUSY'), 2500, 3000)), 3);
    // (a per-key limiter configured to a longer window: the hint is its own,
    // within that window; the medium on round 2, 2)
    assert.strictEqual(retryAfterOf(setRetryAfter(new CountinghouseError('RATE_LIMIT_EXCEEDED'), 45000, 60000)), 45);
  });

  // #482's high, round 2, 7: one shape everywhere
  it('every rate-limited route\'s 429 carries Retry-After: the gate passes the limiter\'s refusal', async () => {
    const gate = require('../../lib/rate-limit-gate');
    const cdif = {rateLimit: (k, cb) => cb(null, {limited: true, timeLeft: 600, windowMs: 1000})};
    const got = await new Promise((resolve) => gate.check(cdif, 'k', (limited, refusal) => resolve({limited, refusal})));
    assert.strictEqual(got.limited, true);
    assert.deepStrictEqual([got.refusal.code, retryAfterOf(got.refusal)], ['RATE_LIMIT_EXCEEDED', 1]);
    const headers = {};
    const res = {setHeader: (k, v) => { headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }};
    gate.guard(cdif, {appKey: 'k'}, res, () => { throw new Error('let through'); });
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual([res.code, headers['Retry-After'], res.body.code], [429, '1', 'RATE_LIMIT_EXCEEDED']);
    // (the limiter's window, as the provider reports it: a 60 s window's 45 s)
    const long = {rateLimit: (k, cb) => cb(null, {limited: true, timeLeft: 45000, windowMs: 60000})};
    const got45 = await new Promise((resolve) => gate.check(long, 'k', (limited, refusal) => resolve(refusal)));
    assert.strictEqual(retryAfterOf(got45), 45);
    // (a provider that reports no window: refused, with no Retry-After)
    const unsaid = {rateLimit: (k, cb) => cb(null, {limited: true, timeLeft: 600})};
    const bare = {};
    const res2 = {setHeader: (k, v) => { bare[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }};
    gate.guard(unsaid, {appKey: 'k'}, res2, () => { throw new Error('let through'); });
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual([res2.code, bare['Retry-After'], res2.body.code], [429, undefined, 'RATE_LIMIT_EXCEEDED']);
    // (the hint's _meta and data key, in seconds, is one exported constant:
    // #482's high, round 3, 6)
    assert.strictEqual(require('../../lib/mcp/gateway').RETRY_AFTER_META_KEY, 'countinghouse/retryAfter');
    // (the runtime-wide limiter's window is the store's constant)
    assert.strictEqual(require('../../lib/store').GLOBAL_LIMIT_WINDOW_MS, 1000);
  });

  // the limiter PR's medium, 4: a limiter that can't answer refuses (fail
  // closed, CLAUDE.md's invariants), RUNTIME_BUSY -- the runtime's, not the
  // caller's -- never "not limited"
  it('a limiter that errors refuses RUNTIME_BUSY: the gate, and invokeDeviceAction\'s per-key and runtime-wide limiters; nothing dispatched', async () => {
    const gate = require('../../lib/rate-limit-gate');
    const broken = {rateLimit: (k, cb) => cb(new Error('the limiter failed'))};
    const got = await new Promise((resolve) => gate.check(broken, 'k', (limited, refusal) => resolve({limited, refusal})));
    assert.strictEqual(got.limited, true, 'refused, never let through');
    assert.strictEqual(got.refusal && got.refusal.code, 'RUNTIME_BUSY');
    const res = {setHeader: () => {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }};
    gate.guard(broken, {appKey: 'k'}, res, () => { throw new Error('let through'); });
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual([res.code, res.body.code], [503, 'RUNTIME_BUSY']);
    const CdifInterface = require('../../lib/countinghouse-interface');
    const run = (fake) => new Promise((resolve) => {
      const dispatched = [];
      fake.deviceManager = {emit: (...a) => dispatched.push(a)};
      const session = {appKey: 'k', callbackWithoutTimer: (err) => resolve({err, dispatched})};
      CdifInterface.prototype.invokeDeviceAction.call(fake, 'd', 's', 'a', {input: {}}, session);
      setTimeout(() => resolve({err: null, dispatched}), 200);
    });
    const perKey = await run({rateLimiter: null, rateLimit: (k, cb) => cb(new Error('the limiter failed'))});
    assert.deepStrictEqual([perKey.err && perKey.err.code, perKey.dispatched.length], ['RUNTIME_BUSY', 0], 'per-key');
    const global = await run({rateLimiter: (id, cb) => cb(new Error('the limiter failed')), rateLimit: (k, cb) => cb(null, {limited: false})});
    assert.deepStrictEqual([global.err && global.err.code, global.dispatched.length], ['RUNTIME_BUSY', 0], 'runtime-wide');
    // (no limiter configured is not a failure: not limited, dispatched)
    const none = await run({rateLimiter: null, rateLimit: (k, cb) => cb(null, {limited: false})});
    assert.deepStrictEqual([none.err, none.dispatched.length], [null, 1]);
  });

  it('the local metering provider says its window with a refusal', async () => {
    const Local = require('../../lib/metering/local-provider');
    const p = new Local({meter: true, storePath: TMP.mkdtemp('ch-v34-'), rateLimitMaxPerInterval: 1, rateLimitIntervalMs: 60000});
    const ask = () => new Promise((resolve, reject) => p.rateLimit('k', (e, r) => (e != null ? reject(e) : resolve(r))));
    await ask();
    const second = await ask();
    assert.deepStrictEqual([second.limited, second.windowMs], [true, 60000]);
    assert.ok(second.timeLeft > 1000, 'premise: a long wait');
  });

  // the medium on round 2, 6: a per-session device out of the map
  // (restarting, spawning) is refused at the route as one in it is
  it('REST reaches no per-session device, in the map or out of it', () => {
    const {restReaches} = require('../../lib/listing-scope');
    const cliOptions = require('../../lib/cli-options');
    const saved = cliOptions.sessionSocket;
    cliOptions.sessionSocket = '/nonexistent.invalid/sock';
    try {
      const perSession = {name: 'session-mod', countinghouse: {state: 'per-session'}};
      const shared = {name: 'shared-mod', countinghouse: {}};
      const cdif = (pkg) => ({deviceManager: {deviceMap: {}, moduleOfDevice: () => pkg.name, packageOfModule: () => pkg, moduleManager: {}}});
      assert.strictEqual(restReaches(cdif(perSession), 'd'), false, 'out of the map, per-session');
      assert.strictEqual(restReaches(cdif(shared), 'd'), true);
    } finally {
      cliOptions.sessionSocket = saved;
    }
  });

  // #482's high, round 3, 3: a per-session device out of the map
  // (restarting, spawning) is still per-session to a job's run with no
  // session: the one answer, never the shared path (ensureDeviceState)
  it('a job\'s run with no session of a per-session device out of the map is the one answer, before any worker or device state', async () => {
    const DeviceManager = require('../../lib/device-manager');
    const cliOptions = require('../../lib/cli-options');
    const visibility = require('../../lib/module-visibility');
    const savedSocket = cliOptions.sessionSocket;
    const saved = visibility.configure({moduleOf: () => 'session-mod', isGone: () => true, changed: () => {}});
    cliOptions.sessionSocket = '/nonexistent.invalid/sock';
    try {
      const pkg = {name: 'session-mod', countinghouse: {state: 'per-session'}};
      const dm = {deviceMap: {}, moduleOfDevice: () => 'session-mod', packageOfModule: () => pkg, moduleManager: {unlisted: new Set()},
        workerFor() { throw new Error('reached workerFor'); }, ensureDeviceState() { throw new Error('reached ensureDeviceState'); }, discoveredTag: (e) => e};
      const err = await new Promise((resolve) => DeviceManager.prototype.invokeJobsNow.call(dm, 'd', 's', 'a', {}, 'j', resolve, null, {}));
      assert.strictEqual(err && err.code, 'MODULE_NOT_LISTED');
      // (one WITH a session, out of the map: the shared path's missing-device
      // answer, as before round 3; never workerFor, which answers nothing
      // for a device that is no record: the medium on round 3, 1)
      const missing = new CountinghouseError('DEVICE_NOT_FOUND', 'd');
      const withSession = Object.assign({}, dm, {ensureDeviceState: (id, cb) => cb(missing)});
      const answered = await new Promise((resolve) => DeviceManager.prototype.invokeJobsNow.call(withSession, 'd', 's', 'a', {}, 'j', resolve, null, {session: 'a'.repeat(32)}));
      assert.ok(answered === missing, String(answered && answered.message));
    } finally {
      cliOptions.sessionSocket = savedSocket;
      visibility.configure(saved);
    }
  });

  // #482's high, round 3, 3: a sessionless MCP call in shared mode is
  // refused at the gateway's start (handleToolsCall: sessionIdOf undefined),
  // before any key, grant or limiter is read
  it('a sessionless tools/call in shared mode is the one answer before any limiter is asked', async () => {
    const sessions = require('../../lib/sessions');
    const gateway = require('../../lib/mcp/gateway');
    const asked = [];
    const cdif = {rateLimit: (k, cb) => { asked.push('rateLimit'); cb(null, {limited: false}); }, rateLimiter: () => asked.push('global'), deviceManager: {deviceMap: {}}};
    sessions.attach(new (require('events'))());
    try {
      const resp = await new Promise((resolve) => gateway.handle({jsonrpc: '2.0', id: 8, method: 'tools/call', params: {name: 'session_mod_svc_act', arguments: {}}}, cdif, 'k', (err, r) => resolve(r)));
      assert.strictEqual(resp.result._meta['countinghouse/code'], 'MODULE_NOT_LISTED', JSON.stringify(resp));
      assert.deepStrictEqual(asked, []);
    } finally {
      sessions.resetForTests();
    }
  });

  // #482's high, round 2, 6: a job's run with no session, as a sessionless call
  it('a job\'s run of a per-session module with no session is the one answer, not retried', async () => {
    const DeviceManager = require('../../lib/device-manager');
    const {SessionModuleRecord} = require('../../lib/session-module-record');
    const {notRetried} = require('../../lib/job-control-common');
    const visibility = require('../../lib/module-visibility');
    const saved = visibility.configure({moduleOf: () => 'session-mod', isGone: () => true, changed: () => {}});
    try {
      const rec = Object.assign(Object.create(SessionModuleRecord.prototype), {packageInfo: {name: 'session-mod', countinghouse: {}}});
      const dm = {deviceMap: {d: rec}, moduleManager: {unlisted: new Set()}, workerFor() { throw new Error('reached workerFor'); }, discoveredTag: (e) => e};
      const err = await new Promise((resolve) => DeviceManager.prototype.invokeJobsNow.call(dm, 'd', 's', 'a', {}, 'j', resolve, null, {}));
      assert.strictEqual(err && err.code, 'MODULE_NOT_LISTED');
      assert.strictEqual(notRetried(err.code, err), true);
    } finally {
      visibility.configure(saved);
    }
  });
  TMP.hooks();
});
