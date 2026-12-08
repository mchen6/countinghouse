// auth 72: --authProvider takes only a backend the runtime has (file, couchdb). Any other value -- a removed one, a
// typo, the bare flag, an empty one -- is refused at start (exit 2) with one line that names the accepted values and
// never the value given; it never starts on another backend's keys.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const {testPort} = require('../helpers/test-env');
// (the start is refused before it listens; a port all the same, as the port guard asks of every spawned server)
const PORT = testPort(9868);
const LINE = '--authProvider must be file or couchdb';
// (each start runs in a folder of its own: one the check fails to refuse writes nothing into the checkout)
const tmp = require('../helpers/test-tmp').forFile(['ch-auth72-']);

const optionsFor = (argv) => {
  const o = Object.create(require('../../lib/cli-options'));
  o.setOptions(Object.assign({_: []}, argv));
  return o;
};

describe('auth 72: --authProvider takes only file or couchdb', () => {
  it('file, couchdb and no flag are understood; any other value is marked refused', () => {
    for (const v of [undefined, 'file', 'couchdb']) assert.strictEqual(optionsFor(v === undefined ? {} : {authProvider: v}).authProviderInvalid, false, String(v));
    for (const v of ['sqlite', 'nosuch', '', true, 7, 'FILE']) assert.strictEqual(optionsFor({authProvider: v}).authProviderInvalid, true, String(v));
  });

  it('no catalogued error tells the operator to use a removed backend\'s command', () => {
    const {CODES} = require('../../lib/error-catalogue');
    const stale = Object.keys(CODES).filter((c) => /sqlite|bind-module/i.test(JSON.stringify(CODES[c])));
    assert.ok(stale.length === 0, `stale: ${stale.join(', ')}`);
  });

  it('a start with an unknown --authProvider exits 2 with one line, never echoing the value, under --debug too', () => {
    const framework = path.join(__dirname, '..', '..', 'framework.js');
    const cwd = tmp.mkdtemp('ch-auth72-');
    // (a value no line could carry by chance)
    const odd = `zz${'q'.repeat(9)}`;
    for (const value of [['sqlite'], [odd], ['']]) {
      for (const extra of [[], ['--debug']]) {
        const r = spawnSync(process.execPath, [framework, '--authProvider', ...value, '--port', String(PORT), '--no-workerThread', ...extra],
          {cwd, encoding: 'utf8', timeout: 30000});
        assert.strictEqual(r.status, 2, `${value} ${extra.join(' ')}: ${r.stderr}`);
        assert.strictEqual(r.stderr.trim(), LINE, `${value} ${extra.join(' ')}`);
        assert.ok(!(r.stdout + r.stderr).includes(odd), r.stderr);
      }
    }
  });

  tmp.hooks();
});
