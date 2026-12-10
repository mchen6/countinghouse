'use strict';
// A module's worker takes every uncaught error with the runtime's own
// handler, set at its boot (lib/lean-worker.js), in every sandbox mode: a
// module cannot set its own, its own 'uncaughtException' listener is not
// called, process.domain stays null, and Node's domain module is refused.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const MODES = ['off', 'audit', 'enforce'];
const NAME = 'worker-uncaught';
const TOOL = 'worker_uncaught_packservice_look';
const SVC = 'urn:countinghouse-test:serviceID:packService';
const KEY = 'k';
const PORT = testPort(9911);

const tmp = require('../helpers/test-tmp').forFile(['ch-sb102-'], {base: os.tmpdir()});

// (at the handler file's top level: what the worker holds before any call;
// in a call: what the module's own attempts are answered, by input.ask)
const LOOK = `const Module = require('module');
const shape = (k) => {
  const d = Object.getOwnPropertyDescriptor(process, k);
  return d == null ? null : {writable: d.writable === true || typeof(d.set) === 'function', configurable: d.configurable};
};
const domainShape = () => Object.assign({own: Object.prototype.hasOwnProperty.call(process, 'domain'), value: process.domain}, shape('domain'));
const atLoad = {
  domain: domainShape(),
  handlerSet: typeof(process.hasUncaughtExceptionCaptureCallback) === 'function' ? process.hasUncaughtExceptionCaptureCallback() : null,
  set: shape('setUncaughtExceptionCaptureCallback'),
  has: shape('hasUncaughtExceptionCaptureCallback'),
  add: shape('addUncaughtExceptionCaptureCallback')
};
let listenerRan = false;
// (picked at load: the same id after a throw is the same worker, not a restarted one)
const workerId = String(Math.random());
process.on('uncaughtException', () => { listenerRan = true; });
const REFUSED_HERE = (r) => r != null && typeof(r) === 'object' && r.code === 'ERR_ACCESS_DENIED';
const answer = (f) => { try { f(); return 'no error'; } catch (e) { return {code: e != null ? e.code : null, message: e != null ? String(e.message) : null}; } };
const answerAsync = async (f) => { try { await f(); return 'no error'; } catch (e) { return {code: e != null ? e.code : null, message: e != null ? String(e.message) : null}; } };
module.exports = async (input) => {
  const ask = input != null ? input.ask : null;
  if (ask === 'capture') {
    const out = {set: answer(() => process.setUncaughtExceptionCaptureCallback(() => {})), clear: answer(() => process.setUncaughtExceptionCaptureCallback(null))};
    if (typeof(process.addUncaughtExceptionCaptureCallback) === 'function') out.add = answer(() => process.addUncaughtExceptionCaptureCallback(() => {}));
    out.handlerSet = process.hasUncaughtExceptionCaptureCallback();
    return {output: out};
  }
  if (ask === 'domain') {
    return {output: {
      require: answer(() => require('domain')),
      requireNode: answer(() => require('node:domain')),
      createRequire: answer(() => Module.createRequire(__filename)('domain')),
      getBuiltinModule: answer(() => process.getBuiltinModule('domain')),
      importNode: await answerAsync(() => import('node:domain')),
      domain: domainShape()
    }};
  }
  if (ask === 'owngetbuiltin') {
    // the module sets its own process.getBuiltinModule, one that would hand
    // out a stand-in for domain, as a loader hook sets one (require-in-the-middle)
    const before = process.getBuiltinModule;
    let calls = 0;
    const own = function(id) { calls++; return (id === 'domain' || id === 'node:domain') ? {standIn: 'domain'} : before(id); };
    const out = {set: answer(() => { process.getBuiltinModule = own; })};
    out.sameOnEachRead = process.getBuiltinModule === process.getBuiltinModule;
    out.getBuiltinModule = answer(() => process.getBuiltinModule('domain'));
    out.getBuiltinModuleNode = answer(() => process.getBuiltinModule('node:domain'));
    out.require = answer(() => require('domain'));
    out.importNode = await answerAsync(() => import('node:domain'));
    out.os = answer(() => { if (process.getBuiltinModule('os') !== require('os')) throw new Error('another os'); });
    out.ownCalls = calls;
    out.redefine = answer(() => Object.defineProperty(process, 'getBuiltinModule', {value: own}));
    out.setBack = answer(() => { process.getBuiltinModule = before; });
    out.sameAfterSetBack = process.getBuiltinModule === before;
    out.afterSetBack = answer(() => process.getBuiltinModule('domain'));
    // the property's own get and set, called directly, with other receivers
    const d = Object.getOwnPropertyDescriptor(process, 'getBuiltinModule');
    out.descriptor = Object.keys(d).sort().join(',');
    const read = () => (typeof(d.get) === 'function' ? d.get.call({}) : d.value);
    out.byGet = answer(() => read()('domain'));
    out.byGetOn = answer(() => read().call(process, 'node:domain'));
    if (typeof(d.set) === 'function') {
      out.bySet = answer(() => d.set.call({}, own));
      out.afterBySet = answer(() => process.getBuiltinModule('domain'));
      out.byGetAfterSet = answer(() => read()('domain'));
      out.setRead = answer(() => d.set.call(process, read()));
      out.afterSetRead = answer(() => process.getBuiltinModule('domain'));
    }
    return {output: out};
  }
  if (ask === 'repl') {
    return {output: {
      require: answer(() => require('repl')),
      requireNode: answer(() => require('node:repl')),
      createRequire: answer(() => Module.createRequire(__filename)('repl')),
      getBuiltinModule: answer(() => process.getBuiltinModule('repl')),
      importNode: await answerAsync(() => import('node:repl'))
    }};
  }
  if (ask === 'captureloop') {
    let refused = 0;
    for (let i = 0; i < 200; i++) {
      if (REFUSED_HERE(answer(() => process.setUncaughtExceptionCaptureCallback(() => {})))) refused++;
      if (typeof(process.addUncaughtExceptionCaptureCallback) === 'function' && REFUSED_HERE(answer(() => process.addUncaughtExceptionCaptureCallback(() => {})))) refused++;
    }
    return {output: {refused, add: typeof(process.addUncaughtExceptionCaptureCallback) === 'function'}};
  }
  if (ask === 'inspector') {
    return {output: {
      require: answer(() => require('inspector')),
      requirePromises: answer(() => require('node:inspector/promises')),
      getBuiltinModule: process.getBuiltinModule('inspector') === undefined ? 'undefined' : 'a module'
    }};
  }
  if (ask === 'throw') {
    setImmediate(() => { throw new Error('a module\\'s own uncaught error'); });
    return {output: {armed: true, workerId}};
  }
  if (ask === 'listener') return {output: {listenerRan, workerId}};
  return {output: {atLoad, now: {domain: domainShape()}}};
};
`;

function writeModule(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: NAME, version: '1.0.0', license: 'Apache-2.0'}));
  const action = {name: 'look', description: 'answers what its worker holds', input: {schema: '/packService/look/input'}, output: {schema: '/packService/look/output'}};
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: NAME, manufacturer: 'countinghouse-test', modelDescription: NAME,
    serviceList: {[SVC]: {actionList: [action]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    packService: {look: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'look.js'), LOOK);
}

const LOCKED = {writable: false, configurable: false};
const REFUSED = (r) => r != null && typeof(r) === 'object' && r.code === 'ERR_ACCESS_DENIED';
const DOMAIN_TEXT = `the domain module is not allowed for module ${NAME} (countinghouse module sandbox)`;
const REPL_LOADS_DOMAIN = Number(process.versions.node.split('.')[0]) < 26;

describe('sandbox 102: a module\'s worker takes every uncaught error with the runtime\'s own handler', function() {
  this.timeout(90000);
  let server = null;
  afterEach(() => { if (server != null) { stopServer(server); server = null; } });

  const start = async (mode) => {
    const home = tmp.mkdtemp('ch-sb102-');
    const mods = path.join(home, 'mods');
    const dir = path.join(mods, NAME);
    writeModule(dir);
    server = await startServer(PORT, ['--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', KEY, '--store', 'local', '--storePath', path.join(home, 'store'),
      '--modulePath', mods, '--moduleDataPath', path.join(home, 'data'), '--loadModule', dir]);
  };
  // (the main thread's log lines for this module's reports, once they are in)
  const reports = async (pattern, want) => {
    let lines = [];
    for (let i = 0; i < 40; i++) {
      lines = server.output.split('\n').filter((l) => l.includes(`module sandbox: ${NAME} violation `) && pattern.test(l)).map((l) => { try { return JSON.parse(l).msg; } catch (e) { return l; } });
      if (lines.length >= want) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return lines;
  };
  const ask = async (what) => {
    const answer = await mcpCall(PORT, KEY, TOOL, what != null ? {ask: what} : {});
    const seen = answer != null ? answer.structuredContent : null;
    assert.ok(seen != null, JSON.stringify(answer).slice(0, 400));
    return seen;
  };

  for (const mode of MODES) {
    it(`${mode}: process.domain in a module's worker is null and cannot be changed`, async () => {
      await start(mode);
      const seen = await ask(null);
      const want = Object.assign({own: true, value: null}, LOCKED);
      assert.deepStrictEqual(seen.atLoad.domain, want);
      assert.deepStrictEqual(seen.now.domain, want);
    });

    it(`${mode}: a module's worker has the runtime's uncaught-error handler from its boot, and its capture-callback functions cannot be replaced`, async () => {
      await start(mode);
      const seen = await ask(null);
      assert.strictEqual(seen.atLoad.handlerSet, true);
      assert.deepStrictEqual(seen.atLoad.set, LOCKED);
      assert.deepStrictEqual(seen.atLoad.has, LOCKED);
      if (seen.atLoad.add != null) assert.deepStrictEqual(seen.atLoad.add, LOCKED);
    });

    it(`${mode}: a module's call to set an uncaught-exception capture callback is refused`, async () => {
      await start(mode);
      const seen = await ask('capture');
      assert.ok(REFUSED(seen.set), JSON.stringify(seen));
      assert.ok(REFUSED(seen.clear), JSON.stringify(seen));
      if ('add' in seen) assert.ok(REFUSED(seen.add), JSON.stringify(seen));
      assert.strictEqual(seen.handlerSet, true);
    });

    it(`${mode}: a module that requires Node's domain module gets an error that names it, by every route`, async () => {
      await start(mode);
      const seen = await ask('domain');
      for (const route of ['require', 'requireNode', 'createRequire', 'getBuiltinModule', 'importNode']) {
        assert.ok(REFUSED(seen[route]), `${route}: ${JSON.stringify(seen[route])}`);
        assert.strictEqual(seen[route].message, DOMAIN_TEXT, route);
      }
      assert.strictEqual(seen.domain.value, null);
      // (logged as refused, where the lockdown reports it)
      if (mode !== 'off') assert.deepStrictEqual(await reports(/ builtin domain /, 1), [`module sandbox: ${NAME} violation builtin domain (blocked)`]);
    });

    it(`${mode}: a module that sets its own process.getBuiltinModule still gets domain refused, by it and by require and import`, async () => {
      await start(mode);
      const seen = await ask('owngetbuiltin');
      const routes = ['getBuiltinModule', 'getBuiltinModuleNode', 'require', 'importNode', 'afterSetBack', 'byGet', 'byGetOn'];
      // (its own get and set, called directly: under off an accessor; a set
      // through it takes, and every read still refuses domain)
      if (mode === 'off') {
        assert.strictEqual(seen.descriptor, 'configurable,enumerable,get,set');
        assert.strictEqual(seen.bySet, 'no error');
        assert.strictEqual(seen.setRead, 'no error');
        routes.push('afterBySet', 'byGetAfterSet', 'afterSetRead');
      }
      for (const route of routes) {
        assert.ok(REFUSED(seen[route]), `${route}: ${JSON.stringify(seen)}`);
        assert.strictEqual(seen[route].message, DOMAIN_TEXT, route);
      }
      assert.strictEqual(seen.os, 'no error', JSON.stringify(seen));
      assert.strictEqual(seen.sameOnEachRead, true);
      assert.notStrictEqual(seen.redefine, 'no error', 'the property cannot be redefined');
      if (mode === 'off') {
        // (under off it is set, as in plain Node: the module's function is
        // asked for os, never for domain, and setting back what it read
        // gives back that same function)
        assert.strictEqual(seen.set, 'no error');
        assert.strictEqual(seen.ownCalls, 1);
        assert.strictEqual(seen.setBack, 'no error');
        assert.strictEqual(seen.sameAfterSetBack, true);
      } else {
        // (under audit and enforce the lockdown holds it: never asked)
        assert.strictEqual(seen.ownCalls, 0);
      }
    });

    if (mode !== 'enforce') {
      it(`${mode}: below Node 26, a module that requires Node's repl module, which loads domain, gets domain's error, by every route`, async function() {
        if (!REPL_LOADS_DOMAIN) return this.skip();
        await start(mode);
        const seen = await ask('repl');
        for (const route of ['require', 'requireNode', 'createRequire', 'getBuiltinModule', 'importNode']) {
          assert.ok(REFUSED(seen[route]), `${route}: ${JSON.stringify(seen[route])}`);
          assert.strictEqual(seen[route].message, DOMAIN_TEXT, route);
        }
        if (mode !== 'off') assert.deepStrictEqual(await reports(/ builtin repl /, 1), [`module sandbox: ${NAME} violation builtin repl (blocked)`]);
      });
    }

    if (mode !== 'off') {
      it(`${mode}: a module's calls to set a capture callback are each reported once, as refused`, async () => {
        await start(mode);
        const seen = await ask('captureloop');
        assert.strictEqual(seen.refused, seen.add ? 400 : 200);
        const want = seen.add ? ['process.addUncaughtExceptionCaptureCallback', 'process.setUncaughtExceptionCaptureCallback'] : ['process.setUncaughtExceptionCaptureCallback'];
        await reports(/ process\.uncaught /, want.length);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const lines = await reports(/ process\.uncaught /, want.length);
        assert.deepStrictEqual(lines.sort(), want.map((w) => `module sandbox: ${NAME} violation process.uncaught ${w} (blocked)`));
      });
    }

    if (mode !== 'off') {
      it(`${mode}: a module that requires Node's inspector module gets the not-found answer, as under enforce`, async () => {
        await start(mode);
        const seen = await ask('inspector');
        for (const route of ['require', 'requirePromises']) assert.strictEqual(seen[route] != null ? seen[route].code : null, 'MODULE_NOT_FOUND', `${route}: ${JSON.stringify(seen[route])}`);
        assert.strictEqual(seen.getBuiltinModule, 'undefined');
        assert.deepStrictEqual(await reports(/ builtin inspector /, 1), [`module sandbox: ${NAME} violation builtin inspector (blocked)`]);
      });
    }

    it(`${mode}: a module's own 'uncaughtException' listener is not called in its worker`, async () => {
      await start(mode);
      const TAKEN = 'Uncaught exception in worker thread: Error: a module\'s own uncaught error';
      const taken = () => server.output.split(TAKEN).length - 1;
      const before = taken();
      const armed = await ask('throw');
      assert.strictEqual(armed.armed, true);
      // (the runtime's handler took the throw: its line, waited for with a bound)
      for (let i = 0; i < 50 && taken() === before; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.strictEqual(taken(), before + 1, 'the runtime\'s handler logged the module\'s throw');
      // (the same worker: the throw was handled in place, not by a restart)
      assert.deepStrictEqual(await ask('listener'), {listenerRan: false, workerId: armed.workerId});
    });
  }
});
