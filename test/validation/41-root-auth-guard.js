'use strict';
// Every mocha run's root guard on the repository root's auth.json
// (test/helpers/root-auth-guard.js, a root hook in .mocharc.js): a run in
// which the file appears, or is rewritten or removed, fails, naming the
// first test after which it was seen changed; a run that leaves it as it
// was passes. Run in a child process, with root-auth.js's look replaced in
// its require cache by a sequence the test sets: no auth.json is made,
// read or removed anywhere.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');

const HELPERS = path.join(__dirname, '..', 'helpers');

// The guard's three hooks, with what rootAuth() answers at each look
// (`looks`, in order; {throws: code} for a look that fails) -> {threw, message}.
function guard(looks) {
  const script = `
    const real = require(${JSON.stringify(path.join(HELPERS, 'root-auth'))});
    const looks = ${JSON.stringify(looks)};
    let n = 0;
    const at = require.resolve(${JSON.stringify(path.join(HELPERS, 'root-auth'))});
    require.cache[at].exports = Object.assign({}, real, {rootAuth: () => {
      const v = looks[Math.min(n++, looks.length - 1)];
      if (v != null && v.throws != null) throw Object.assign(new Error('the look failed'), {code: v.throws});
      return v;
    }});
    const {mochaHooks} = require(${JSON.stringify(path.join(HELPERS, 'root-auth-guard'))});
    const test = (title) => ({currentTest: {file: ${JSON.stringify(path.join(__dirname, 'x-01-writer.js'))}, fullTitle: () => title}});
    mochaHooks.beforeAll();
    mochaHooks.afterEach.call(test('x 01: a test that leaves it'));
    mochaHooks.afterEach.call(test('x 01: a test after it'));
    let out = {threw: false, message: null};
    try { mochaHooks.afterAll(); } catch (e) { out = {threw: true, message: e.message}; }
    process.stdout.write('OUT ' + JSON.stringify(out) + '\\n');`;
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000});
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT '));
  assert.ok(line != null, `no output: ${r.stdout} ${r.stderr}`);
  return JSON.parse(line.slice(4));
}

const FILE = {ino: 7, size: 120, mtimeMs: 1000};

describe('validation 41: every mocha run\'s root auth.json guard', function() {
  this.timeout(30000);

  it('a run in which the root\'s auth.json appears fails, naming the first test after which it was seen', () => {
    // (before the run: absent; after the first test: there, and from then on)
    const r = guard([null, FILE]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /auth\.json appeared during this run, first seen after "test\/validation\/x-01-writer\.js: x 01: a test that leaves it"/);
  });

  it('a run in which it appears after a later test names that test, the first to see it', () => {
    const r = guard([null, null, FILE]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /first seen after "test\/validation\/x-01-writer\.js: x 01: a test after it"/);
  });

  it('a look that fails ends no test: the run fails once, at its end, naming the error\'s code alone', () => {
    const r = guard([null, {throws: 'EACCES'}]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /auth\.json could not be looked at during this run \(EACCES\)$/);
  });

  it('a look that fails at the run\'s start: no later look is compared with it, and the run fails naming the code alone', () => {
    const r = guard([{throws: 'EACCES'}, FILE]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /^[^;]*auth\.json could not be looked at during this run \(EACCES\)$/);
  });

  it('a look that fails at the run\'s end alone fails the run, naming the code', () => {
    const r = guard([null, null, null, {throws: 'EPERM'}]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /^[^;]*auth\.json could not be looked at during this run \(EPERM\)$/);
  });

  it('after a look that fails, the looks go on: a later change is named, and so is the code', () => {
    const r = guard([null, {throws: 'EBUSY'}, FILE]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /auth\.json appeared during this run, first seen after "test\/validation\/x-01-writer\.js: x 01: a test after it"/);
    assert.match(r.message, /could not be looked at during this run \(EBUSY\)$/);
  });

  it('a change seen, then a look at the end that fails: both are named', () => {
    // (after the change is seen no test's look is made: the third is the end's)
    const r = guard([null, FILE, {throws: 'EPERM'}]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /auth\.json appeared during this run, first seen after "test\/validation\/x-01-writer\.js: x 01: a test that leaves it"/);
    assert.match(r.message, /could not be looked at during this run \(EPERM\)$/);
  });

  it('a change no test was followed by: said to be after the run\'s last test', () => {
    const r = guard([null, null, null, FILE]);
    assert.strictEqual(r.threw, true, JSON.stringify(r));
    assert.match(r.message, /auth\.json appeared during this run, after the run's last test \(by a hook after it, or at the run's end\)/);
  });

  it('a run in which it is rewritten or removed fails, saying which', () => {
    assert.match(guard([FILE, Object.assign({}, FILE, {size: 140})]).message, /auth\.json was rewritten \(size 120 -> 140/);
    assert.match(guard([FILE, null]).message, /auth\.json was removed during this run/);
  });

  it('a run that leaves it as it was, absent or the same file, passes', () => {
    assert.deepStrictEqual(guard([null]), {threw: false, message: null});
    assert.deepStrictEqual(guard([FILE]), {threw: false, message: null});
  });

  it('a file there for a moment and gone by the run\'s end passes', () => {
    assert.deepStrictEqual(guard([null, FILE, null]), {threw: false, message: null});
  });

  it('is one of the helpers every run requires, after stop-servers.js', () => {
    const mocharc = require(path.join(__dirname, '..', '..', '.mocharc.js'));
    const at = mocharc.require.indexOf('test/helpers/root-auth-guard.js');
    assert.ok(at > mocharc.require.indexOf('test/helpers/stop-servers.js'), JSON.stringify(mocharc.require));
  });
});
