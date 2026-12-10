'use strict';
// Each kind of sandbox report has its own budget (lib/sandbox-report-kinds.js),
// in the file broker, the worker's lockdown and the main thread: many reports
// of one kind can't hide a report of another kind. The kinds are a fixed
// list: this file reads lib/ for every kind a reporter names, so a new one is
// listed (or reviewed here) as it's added.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const reportKinds = require('../../lib/sandbox-report-kinds');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

const LIB = path.join(ROOT, 'lib');
// a reporter's call with a literal rule: the lockdown's and identity's
// (once, violate, report, reportL2), the worker's own (sendViolation, a
// WorkerMessage's send), the broker's (this.report, this.tellOnce,
// this.reportFn) and the namespace's at start (cfg.report)
const CALL = /(?:(?<![\w.$])(?:once|violate|report|reportL2|sendViolation)|this\.(?:report|tellOnce|reportFn)|cfg\.report|\.sendSandboxViolationToParent)\(\s*'([^']*)'/g;
// [kind, why it's in no budget]
const SAID_STRAIGHT = [
  ['declared', 'the namespace, once per declaration as the worker starts (lib/fs-broker/index.js)'],
  ['install-secret', 'the namespace, once as the worker starts'],
  ['links', 'the namespace, once per link as the worker starts'],
  ['overlap', 'the namespace, once per declaration as the worker starts'],
  ['refused', 'the namespace, once per declaration as the worker starts'],
  ['unowned', 'the namespace, once per folder it won\'t delete'],
  ['quota', 'a quota\'s threshold, once each (lib/fs-broker/quota.js)']
];

function libFiles(dir) {
  const out = [];
  fs.readdirSync(dir, {withFileTypes: true}).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...libFiles(p));
    else if (e.name.endsWith('.js')) out.push(p);
  });
  return out;
}

const KEY = 'aabbcc';
const PROBE = path.join(ROOT, 'test', 'fixtures', 'sandbox-probe');
const TOOL = 'sandbox_probe_probeservice_attempt';
const PORT = testPort(9905);

describe('sandbox 100: a report of one kind still shows after another kind passes its budget', () => {
  it('every kind a reporter in lib/ names is on the list, or said outside any budget', () => {
    const named = new Map();
    libFiles(LIB).forEach((f) => {
      const text = fs.readFileSync(f, 'utf8');
      for (const m of text.matchAll(CALL)) {
        if (!named.has(m[1])) named.set(m[1], new Set());
        named.get(m[1]).add(path.relative(LIB, f));
      }
    });
    assert.ok(named.has('denied') && named.has('net') && named.has('peer-forged-reply'), 'the read finds the reporters');
    const straight = new Set(SAID_STRAIGHT.map(([k]) => k));
    const unlisted = [...named.keys()].filter((k) => !reportKinds.KINDS.includes(k) && !straight.has(k) && k !== reportKinds.NOT_SHOWN);
    assert.deepStrictEqual(unlisted.map((k) => `${k} (${[...named.get(k)].join(', ')})`), []);
    // and none listed that nothing makes (connect-outside: the lockdown's
    // connect to a socket outside the module's folders, made where its path
    // is checked)
    const unmade = reportKinds.KINDS.filter((k) => !named.has(k) && k !== 'connect-outside');
    assert.deepStrictEqual(unmade, []);
    assert.ok(!named.has('suppressed'), 'no reporter says the rest were suppressed');
  });

  it('kinds: a listed name is its own, process.<key> and module.<key> a family each, any other name one shared', () => {
    assert.strictEqual(reportKinds.kindOf('loadFile'), 'loadFile');
    assert.strictEqual(reportKinds.kindOf('process.dlopen'), 'process.*');
    assert.strictEqual(reportKinds.kindOf('module.constructor'), 'module.*');
    assert.strictEqual(reportKinds.kindOf('process.'), 'other');
    assert.strictEqual(reportKinds.kindOf('made-up'), 'other');
    assert.strictEqual(reportKinds.kindOf('__proto__'), 'other');
    assert.strictEqual(reportKinds.kindOf('not-shown'), 'other');
  });

  for (const mode of ['audit', 'enforce']) {
    describe(`under ${mode}`, function() {
      this.timeout(180000);
      let server = null;
      const tmp = path.join(os.tmpdir(), `ch-99-${process.pid}`);
      // (a server of its own for each row: the budgets are a worker's)
      beforeEach(async() => {
        server = await startServer(PORT, ['--debug', '--debugKey', KEY, '--authoringTools', '--workerThread',
          '--moduleSandbox', mode, '--loadModule', PROBE]);
      });
      afterEach(() => { if (server != null) stopServer(server); server = null; });
      const attempt = async(what, arg) => toolOutput(await mcpCall(PORT, KEY, TOOL, {what, arg}));
      const lineAt = async(text, from) => {
        await waitFor(() => server.output.indexOf(text, from) !== -1, 30000, text);
        return true;
      };

      it(`the lockdown's reports of one kind past its budget, then another kind's (${mode})`, async() => {
        const from = server.output.length;
        for (let i = 0; i < 150; i++) await attempt('loadFileOutside', path.join(tmp, `f${i}.js`));
        const r = await attempt('request', 'http://127.0.0.1:1/');
        assert.strictEqual(r.outcome, mode === 'enforce' ? 'blocked' : 'allowed', JSON.stringify(r));
        assert.ok(await lineAt('violation net 127.0.0.1:1', from));
        assert.ok(await lineAt('further loadFile violations not shown: 10 so far', from));
        const shown = server.output.slice(from).split('\n').filter((l) => l.includes('violation loadFile'));
        assert.strictEqual(shown.length, 100, shown.slice(-1).join(''));
      });
    });
  }
});
