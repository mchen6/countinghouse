// Stop-condition check for examples/repo-review: does ctx identity pass-through
// behave the same at four levels (outer call + three inner hops) as it does at
// two? Mirrors test/auth/13-ctx-billing-identity.js's setup exactly -- non-debug
// and multi-tenant, because under --debug every key resolves to an admin
// session and neither half of the authorize/bill split is observable.
const assert  = require('assert');
const {deviceIDForName} = require('../../lib/call-address');
const fs      = require('fs');
const path    = require('path');
const exec    = require('child_process').exec;
const request = require('supertest');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PORT      = 9594;
const url       = `http://127.0.0.1:${PORT}`;
const AUTH_PATH = `/tmp/countinghouse-verify-4hop-${process.pid}.json`;

const CALLER      = `caller-4hop-${process.pid}`;
// The module identity's user name (what the bill shows as authorizedAs) and
// its API key, which differ: a user name reaches every caller.
const AS_IDENTITY     = 'repo-review-internal';
const AS_IDENTITY_KEY = 'repo-review-internal-demo-key-not-secret';

const REVIEW_DEVICE = deviceIDForName('repo-review');
const SCAN_DEVICE   = deviceIDForName('repo-scan');
const DETECT_DEVICE = deviceIDForName('secret-detect');
const AUDIT_DEVICE  = deviceIDForName('dep-audit');

// The caller is granted the composite device ONLY. If authorization used the
// caller's identity, every inner hop would fail; if it uses the module's, they
// succeed. Same encapsulation assertion as the 2-hop test, one hop deeper.
function writeAuth() {
  const config = {};
  config[CALLER]      = {userName: 'caller', devices: [REVIEW_DEVICE]};
  // "runsModules" is what binds AS_IDENTITY as repo-review's ctx.call
  // identity (DeviceManager.prototype.verifyComposition, load-time) -- since
  // repo-review's package.json declares "countinghouse.calls", the module
  // now refuses to come online without this, same as the real auth.json.
  config[AS_IDENTITY_KEY] = {userName: AS_IDENTITY, devices: [SCAN_DEVICE, DETECT_DEVICE, AUDIT_DEVICE],
                              runsModules: ['repo-review']};
  // (owner-only: the runtime reads an auth file only so, it holds keys)
  fs.writeFileSync(AUTH_PATH, JSON.stringify(config, null, 2), {mode: 0o600});
}

function startServer(cb) {
  writeAuth();
  // (--moduleSandbox audit: repo-scan reads outside its own directory, which
  // the default enforce doesn't allow -- examples/repo-review/README.md)
  const server = exec(`"./bin/countinghouse" --workerThread --moduleSandbox audit --bindAddr 127.0.0.1 --port ${PORT
       } --authProvider file --authConfigPath ${AUTH_PATH} --mcpToolCallCost 1` +
       ' --loadModule ./examples/repo-review/repo-scan' +
       ' --loadModule ./examples/repo-review/secret-detect' +
       ' --loadModule ./examples/repo-review/dep-audit' +
       ' --loadModule ./examples/repo-review/repo-review',
       // Anchored to the repo root rather than the caller's cwd, so this runs
       // the same from anywhere -- every path above is repo-relative.
       {cwd: REPO_ROOT}, () => {});

  // Wait for the server's own ready line -- every module discovered and the
  // composite's verdict delivered -- rather than a fixed number of seconds.
  let out = '';
  let done = false;
  const finish = (err) => { if (!done) { done = true; clearTimeout(timer); cb(err); } };
  const timer = setTimeout(() => {
    finish(new Error(`server on ${PORT} was not ready within 90 s:\n${out.slice(-2000)}`));
  }, 90000);
  server.stdout.on('data', (chunk) => {
    out += chunk;
    if (/countinghouse ready/.test(out)) finish();
  });
  server.on('exit', (code) => { finish(new Error(`server exited (code ${code}) before it was ready:\n${out.slice(-2000)}`)); });
}

function balanceOf(key, cb) {
  request(url).get('/balance').set('X-CH-Key', key).end((err, res) => {
    if (err) return cb(err);
    return cb(null, (res.body != null) ? res.body.balance : null);
  });
}

function settledBalance(key, cb) {
  const deadline = Date.now() + 20000;
  let last = null, stable = 0;
  (function poll() {
    balanceOf(key, (err, balance) => {
      if (err) return cb(err);
      stable = (last !== null && balance === last) ? stable + 1 : 1;
      last = balance;
      if (stable >= 3) return cb(null, balance);
      if (Date.now() >= deadline) return cb(new Error(`balance for ${key} never settled (last ${balance})`));
      setTimeout(poll, 200);
    });
  })();
}

function callReview(key, cb) {
  request(url).post('/mcp')
  .set('Content-Type', 'application/json').set('X-CH-Key', key)
  .send({jsonrpc: '2.0', id: 1, method: 'tools/call',
         params: {name: 'repo_review_reviewservice_review',
                  // Named explicitly: repo-scan has no inferred default root.
                  arguments: {path: REPO_ROOT, include: ['lib/**/*.js', 'package.json', 'package-lock.json']}}})
  .end((err, res) => {
    if (err) return cb(err);
    return cb(null, res.body != null ? res.body.result : null);
  });
}

function listTools(key, cb) {
  request(url).post('/mcp')
  .set('Content-Type', 'application/json').set('X-CH-Key', key)
  .send({jsonrpc: '2.0', id: 9, method: 'tools/list'})
  .end((err, res) => {
    if (err) return cb(err);
    return cb(null, res.body.result.tools.map((t) => t.name));
  });
}

function fail(msg, e) {
  console.error(`\nFAIL: ${msg}`);
  if (e) console.error(e);
  cleanup(() => process.exit(1));
}

function cleanup(cb) {
  exec(`pkill -f "[f]ramework.js.*${AUTH_PATH}"`, () => {
    try { fs.unlinkSync(AUTH_PATH); } catch (e) { /* already gone */ }
    setTimeout(cb, 1500);
  });
}

console.log('starting countinghouse WITHOUT --debug, multi-tenant, 4 modules...');
startServer((startErr) => {
  if (startErr) return fail('server did not start', startErr);

  listTools(CALLER, (err, names) => {
    if (err) return fail('tools/list failed', err);
    // The runtime's own built-ins (countinghouse_*) are listed to every key.
    const deviceTools = names.filter((n) => !n.startsWith('countinghouse_'));
    console.log(`\n[1] tools/list for the caller: ${JSON.stringify(deviceTools)}`);
    assert.deepStrictEqual(deviceTools, ['repo_review_reviewservice_review'],
      'only the composite tool must be exposed to a caller granted only that device');
    console.log('    OK -- repo_review is the only externally visible tool.');

    settledBalance(CALLER, (e1, callerBefore) => {
      if (e1) return fail('caller balance never settled', e1);
      settledBalance(AS_IDENTITY_KEY, (e2, internalBefore) => {
        if (e2) return fail('internal balance never settled', e2);
        console.log(`\n[2] balances before: caller=${callerBefore} internal=${internalBefore}`);

        callReview(CALLER, (e3, result) => {
          if (e3) return fail('tools/call failed', e3);
          if (result == null) return fail('no result at all');
          if (result.isError !== false) return fail(`call errored: ${JSON.stringify(result).slice(0, 1500)}`);

          const out = result.structuredContent;
          console.log(`\n[3] all ${out.bill.length} inner hops succeeded with no caller grant to the inner devices.`);
          out.bill.forEach((b) => console.log(`    hop ${b.hop} ${b.tool.padEnd(22)} charged=${b.charged} balance=${b.balance} billedTo=${b.billedTo} authorizedAs=${b.authorizedAs}`));

          assert.strictEqual(out.bill.length, 3, 'expected exactly 3 inner hops');
          out.bill.forEach((b) => {
            // the outer caller's opaque id (R2-1), the same on every hop
            assert.match(String(b.billedTo), /^u_[A-Za-z0-9_-]{22}$/, `hop ${b.hop} must be billed to the real outer caller, by its id`);
            assert.strictEqual(b.billedTo, out.bill[0].billedTo, `hop ${b.hop} billed to another caller`);
            assert.strictEqual(b.authorizedAs, AS_IDENTITY, `hop ${b.hop} must be authorized as the module`);
            assert.strictEqual(b.charged, 1, `hop ${b.hop} must be charged exactly once`);
          });
          // The decisive shape check: three hops, three independent, monotonic
          // balance records -- not one charge replayed or a hop metered twice.
          const balances = out.bill.map((b) => b.balance);
          assert.deepStrictEqual(balances, [balances[0], balances[0] - 1, balances[0] - 2],
            `per-hop balances must step by exactly one charge each, got ${JSON.stringify(balances)}`);
          console.log('    OK -- ctx.caller reaches hop 3 exactly as it reaches hop 1.');

          settledBalance(CALLER, (e4, callerAfter) => {
            if (e4) return fail('caller balance never settled after', e4);
            settledBalance(AS_IDENTITY_KEY, (e5, internalAfter) => {
              if (e5) return fail('internal balance never settled after', e5);

              const callerPaid   = callerBefore - callerAfter;
              const internalPaid = internalBefore - internalAfter;
              console.log(`\n[4] caller paid ${callerPaid} (outer call + 3 hops), module identity paid ${internalPaid}`);

              assert.strictEqual(callerPaid, 4,
                `caller must pay the outer call plus all three hops, paid ${callerPaid}`);
              assert.strictEqual(internalPaid, 0,
                `the module identity must not be billed at all, but paid ${internalPaid}`);
              console.log('    OK -- identical to the 2-hop behaviour, one hop deeper.');

              console.log('\nRESULT: 4-hop ctx identity pass-through matches 2-hop behaviour. No stop condition triggered.');
              cleanup(() => process.exit(0));
            });
          });
        });
      });
    });
  });
});
