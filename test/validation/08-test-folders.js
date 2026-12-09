// The test folders are listed once, in test/folders.json (reviewer,
// 2026-11-12): `npm test` (scripts/run-tests.js) and ci.yml's functional
// step both read it, so a PR adding a folder changes one line in one file
// instead of conflicting on the long script line. This pins that the list
// reproduces the two hand-kept lists it replaced, run for run.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {plan} = require('../../scripts/run-tests');

const ROOT = path.join(__dirname, '..', '..');
const asLine = (run) => (run.npm != null ? `npm run ${run.npm}` : `mocha ${run.exit ? '--exit ' : ''}${run.files.join(' ')}`);

// master 73984ad's `npm test`, split on &&, and its ci.yml functional step
// (one order, see below), plus the runs added since: jobs-local (LM1 B5),
// session-transport and session-runtime (the shared runtime's C1) and
// sessions (its B1). MCP completeness M13 added questions (ctx.ask), in the
// same run: a deliberate change to the list, as the ruling on folders.json
// allows an implementer.
const NPM_TEST = 'mocha ./test/test1.js && mocha ./test/test2.js && mocha ./test/test3.js && mocha ./test/test4.js && mocha --exit ./test/test5.js && mocha ./test/auth/*.js ./test/fs-broker/*.js ./test/device-config/*.js ./test/module-loading/*.js ./test/spec-format/*.js ./test/mcp-contract/*.js ./test/validation/*.js ./test/module-authoring/*.js ./test/store/*.js ./test/metering/*.js ./test/local-kv/*.js ./test/session-transport/*.js ./test/sessions/*.js ./test/questions/*.js && mocha ./test/jobs-local/*.js && mocha --exit ./test/composition/*.js && mocha --exit ./test/roles/*.js && mocha --exit ./test/usage/*.js && mocha --exit ./test/stdio/*.js && mocha --exit ./test/session-runtime/*.js && mocha --exit ./test/sandbox/*.js && mocha --exit ./test/remote/*.js && mocha --exit ./test/single-thread/*.js && mocha ./test/test8.js && npm run test:peer-standalone && mocha ./test/test6.js && mocha ./test/test7.js';
const CI_STEP = ['mocha ./test/test1.js', 'mocha ./test/test2.js', 'mocha ./test/test3.js', 'mocha ./test/test4.js', 'mocha --exit ./test/test5.js',
  'mocha ./test/auth/*.js ./test/fs-broker/*.js ./test/device-config/*.js ./test/module-loading/*.js ./test/spec-format/*.js ./test/mcp-contract/*.js ./test/validation/*.js ./test/module-authoring/*.js ./test/store/*.js ./test/metering/*.js ./test/local-kv/*.js ./test/session-transport/*.js ./test/sessions/*.js ./test/questions/*.js',
  'mocha ./test/jobs-local/*.js',
  // The old ci.yml ran remote before sandbox and the npm script sandbox before
  // remote; one list keeps one order (the npm script's). The folders do not
  // depend on each other.
  'mocha --exit ./test/composition/*.js', 'mocha --exit ./test/roles/*.js', 'mocha --exit ./test/usage/*.js', 'mocha --exit ./test/session-runtime/*.js', 'mocha --exit ./test/sandbox/*.js', 'mocha --exit ./test/remote/*.js',
  'mocha --exit ./test/single-thread/*.js', 'mocha ./test/test8.js', 'npm run test:peer-standalone', 'mocha ./test/test6.js'];

// mocha's options as a run in ROOT loads them (its config file found the way
// mocha finds it), in a child process whose platform reads as `platform`
function mochaOptions(platform) {
  const preload = `Object.defineProperty(process, 'platform', {value: ${JSON.stringify(platform)}});`;
  const r = require('child_process').spawnSync(process.execPath,
    ['-e', `${preload} const o = require('mocha/lib/cli/options').loadOptions([]); process.stdout.write(JSON.stringify({timeout: o.timeout, require: o.require}));`],
    {cwd: ROOT, encoding: 'utf8', timeout: 20000});
  assert.strictEqual(r.status, 0, `${platform}: ${r.error != null ? r.error.message : ''} ${r.signal || ''} ${r.stderr}`);
  return JSON.parse(r.stdout);
}

describe('validation 08: the test folders are listed once', () => {
  it('npm test runs exactly the runs the old script line ran, in order', () => {
    assert.deepStrictEqual(plan({ci: false}).map(asLine), NPM_TEST.split(' && '));
  });

  it('CI runs exactly the runs its functional step listed, in order (stdio has its own job; test7 is a benchmark)', () => {
    assert.deepStrictEqual(plan({ci: true}).map(asLine), CI_STEP);
  });

  it('package.json and ci.yml both read the list, and neither keeps a folder list of its own', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.scripts.test, 'node scripts/run-tests.js');
    const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const step = ci.slice(ci.indexOf('- name: Run functional tests'), ci.indexOf('- name: npm audit'));
    // the plain one-line step, or the same command inside the temporary memory
    // watchdog's script (#320; this goes back to the one-line form with it)
    assert.match(step, /(?:run: |\n {10})node scripts\/run-tests\.js --ci(?:\n|; rc=\$\?\n)/);
    assert.doesNotMatch(step, /npx mocha/);
  });
});

// .mocharc.js, every mocha run's options
describe('validation 08: every mocha run\'s options (.mocharc.js)', () => {
  // Windows runners under load passed mocha's 2 s default on tests unrelated
  // to the change (stdio 43, local-kv 01): every run on Windows -- the stdio
  // and local-store jobs, and npm test -- takes a higher default from the
  // one config file, never a bump test by test nor a workflow change. A
  // test's own this.timeout() still wins. Elsewhere the default is mocha's.
  it('on Windows every run\'s default timeout is 10 s; elsewhere mocha\'s own; the helpers every run requires are kept', function() {
    // (three children, each bounded at 20 s: above them, whatever the default)
    this.timeout(70000);
    // (private-home.js last: its afterAll removes the run's home after stop-servers.js's has stopped what leaked;
    // root-auth-guard.js between them, so it looks once those servers are stopped)
    const HELPERS = ['test/helpers/require-thread-flag.js', 'test/helpers/port-guard.js', 'test/helpers/stop-servers.js',
      'test/helpers/root-auth-guard.js', 'test/helpers/private-home.js'];
    assert.deepStrictEqual(mochaOptions('win32'), {timeout: 10000, require: HELPERS});
    for (const platform of ['linux', 'darwin']) assert.deepStrictEqual(mochaOptions(platform), {timeout: 2000, require: HELPERS}, platform);
  });
});
