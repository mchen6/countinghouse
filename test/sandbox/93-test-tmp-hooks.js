// test/helpers/test-tmp.js's hooks(): its after() judges the count of the
// file's folders in the temporary folder only where its own before() ran.
// A describe an earlier before() skipped (mocha then runs no before() after
// it) has nothing to judge; one whose before() ran but couldn't take the
// count still fails. Each fixture runs in a mocha of its own, with a
// temporary folder of its own that holds one folder under the fixture's
// prefix, so a judgment from no count would fail.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const tmp = require('../helpers/test-tmp').forFile(['ch-hooks-']);

const MOCHA = require.resolve('mocha/bin/mocha.js');
const FIXTURES = path.join(__dirname, '..', 'fixtures', 'test-tmp-hooks');
// (the repo's own .mocharc.js, wherever this file's mocha was started)
const ROOT = path.join(__dirname, '..', '..');

function run(fixture) {
  const dir = tmp.mkdtemp('ch-hooks-');
  fs.mkdirSync(path.join(dir, 'ch-hooks-fixture-left'));
  const r = spawnSync(process.execPath, [MOCHA, '--exit', path.join(FIXTURES, fixture)],
    {cwd: ROOT, env: Object.assign({}, process.env, {TMPDIR: dir, TEMP: dir, TMP: dir}), encoding: 'utf8', timeout: 60000});
  return {status: r.status, out: `${r.stdout}${r.stderr}`};
}

describe('sandbox 93: the test-tmp helper judges a describe only where its own before() ran', function() {
  this.timeout(120000);

  it('a describe skipped by an earlier before() passes: its count was never taken, so nothing is judged', () => {
    const r = run('skipped.js');
    assert.strictEqual(r.status, 0, r.out);
    assert.match(r.out, /1 pending/, r.out);
  });

  it('a describe whose before() ran but couldn\'t read the count fails in its after() too', () => {
    const r = run('unread.js');
    assert.notStrictEqual(r.status, 0, r.out);
    assert.match(r.out, /"after all" hook[\s\S]*the count of ch-hooks-fixture- folders in .* before it was never taken/, r.out);
  });

  it('a describe whose own before() failed is still judged from the count the one before it left: a folder it made is reported', () => {
    const r = run('failed.js');
    assert.notStrictEqual(r.status, 0, r.out);
    assert.match(r.out, /the fixture's own before\(\) failed/, r.out);
    assert.match(r.out, /"after all" hook[\s\S]*this file left a ch-hooks-fixture- directory/, r.out);
  });

  tmp.hooks();
});
