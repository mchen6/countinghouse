// identityForModule on the file auth backend. No server, no ports.
const assert    = require('assert');
const fs        = require('fs');
const os        = require('os');
const path      = require('path');

// (the options are set in each describe's before(), the process's put back
// in its after(): never at load, which every file of a folder run would
// see -- B-loadopts-2)
const {snapshot: optionsNow, restore: restoreOptions} = require('../helpers/options-scope');
// The file provider warns at load about a key that doubles as its user name
// (LOG.W), and every LOG call needs the logger framework.js creates at
// startup. Run alone, nothing else in this process has created it; created
// here the way composition/01 and lib/lean-worker.js do.
require('../../lib/logger').createLogger();
const FileAuthProvider = require('../../lib/auth/file-provider');

function tmpAuthFile(config) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ident-')), 'auth.json');
  fs.writeFileSync(p, JSON.stringify(config), {mode: 0o600});
  return p;
}

describe('file provider: identityForModule', () => {
  let keptOptions = null;
  before(() => { keptOptions = optionsNow(); require('../../lib/cli-options').setOptions({workerThread: false}); });
  after(() => { restoreOptions(keptOptions); });
  it('returns the identity that lists the module', (done) => {
    const p = tmpAuthFile({
      'demo-key': {userName: 'demo', devices: ['*']},
      'repo-review-internal': {userName: 'ri', devices: ['d1'], runsModules: ['repo-review']}
    });
    new FileAuthProvider({configPath: p}).identityForModule('repo-review', (err, result) => {
      assert.ifError(err);
      assert.strictEqual(result.apiKey, 'repo-review-internal');
      assert.strictEqual(result.conflicts, null);
      done();
    });
  });

  it('returns null for a module nothing binds', (done) => {
    const p = tmpAuthFile({'demo-key': {userName: 'demo', devices: ['*']}});
    new FileAuthProvider({configPath: p}).identityForModule('repo-review', (err, result) => {
      assert.ifError(err);
      assert.strictEqual(result.apiKey, null);
      assert.strictEqual(result.conflicts, null);
      done();
    });
  });

  it('reports every claimant when two identities bind the same module', (done) => {
    const p = tmpAuthFile({
      'one': {userName: 'one', devices: [], runsModules: ['repo-review']},
      'two': {userName: 'two', devices: [], runsModules: ['repo-review']}
    });
    new FileAuthProvider({configPath: p}).identityForModule('repo-review', (err, result) => {
      assert.ifError(err);
      assert.strictEqual(result.apiKey, null, 'must not pick one silently');
      assert.deepStrictEqual(result.conflicts.sort(), ['one', 'two']);
      done();
    });
  });

  it('ignores a runsModules that is not an array', (done) => {
    const p = tmpAuthFile({'one': {userName: 'one', devices: [], runsModules: 'repo-review'}});
    new FileAuthProvider({configPath: p}).identityForModule('repo-review', (err, result) => {
      assert.ifError(err);
      assert.strictEqual(result.apiKey, null);
      done();
    });
  });
});
