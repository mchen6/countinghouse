'use strict';
// module-loading 51: --moduleRegistry is removed. A start given it in any
// form -- the bare flag, a value, --no-moduleRegistry -- is refused at start
// (exit 2) with one line that names --loadModule; it never starts serving no
// modules.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const {testPort, redisArgs} = require('../helpers/test-env');
// (the start is refused before it listens; a port all the same, as the port guard asks of every spawned server)
const PORT = testPort(9880);
const LINE = '--moduleRegistry is removed: give each module\'s folder with --loadModule <path> (MIGRATION.md, 9.0.0)';
// (each start runs in a folder of its own, with its own module folders: one the check fails to refuse writes nothing
// into the checkout or the home folder)
const tmp = require('../helpers/test-tmp').forFile(['ch-ml51-']);

const optionsFor = (argv) => {
  const o = Object.create(require('../../lib/cli-options'));
  o.setOptions(Object.assign({_: []}, argv));
  return o;
};

describe('module-loading 51: --moduleRegistry is refused', () => {
  it('a start with no --moduleRegistry is not marked; any form of it is', () => {
    assert.strictEqual(optionsFor({}).moduleRegistryRemoved, false);
    for (const v of [true, false, 'true', 'false', '']) assert.strictEqual(optionsFor({moduleRegistry: v}).moduleRegistryRemoved, true, String(v));
  });

  it('a start given --moduleRegistry exits 2 with one line, under --debug too', function() {
    this.timeout(120000);
    const framework = path.join(__dirname, '..', '..', 'framework.js');
    for (const given of [['--moduleRegistry'], ['--moduleRegistry', 'true'], ['--no-moduleRegistry']]) {
      for (const extra of [[], ['--debug']]) {
        const cwd = tmp.mkdtemp('ch-ml51-');
        const r = spawnSync(process.execPath, [framework, ...given, '--port', String(PORT), '--no-workerThread',
          '--modulePath', path.join(cwd, 'modules'), '--moduleDataPath', path.join(cwd, 'module_data'), ...redisArgs(), ...extra],
        {cwd, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL'});
        assert.strictEqual(r.status, 2, `${given.join(' ')} ${extra.join(' ')}: ${r.stderr}`);
        assert.strictEqual(r.stderr.trim(), LINE, `${given.join(' ')} ${extra.join(' ')}`);
      }
    }
  });

  tmp.hooks();
});
