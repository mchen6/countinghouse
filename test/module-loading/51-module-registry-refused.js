'use strict';
// module-loading 51: --moduleRegistry is removed. A start given it in any
// form -- the bare flag, a value, --no-moduleRegistry -- is refused at start
// (exit 2) with one line that names --loadModule; it never starts serving no
// modules.
const assert = require('assert');
const path = require('path');
const {spawn} = require('child_process');
const {testPort, redisArgs} = require('../helpers/test-env');
const {track, stopServer} = require('../helpers/sandbox-server');
// (the start is refused before it listens; a port all the same, as the port guard asks of every spawned server)
const PORT = testPort(9880);
const LINE = '--moduleRegistry is removed: give each module\'s folder with --loadModule <path> (MIGRATION.md, 9.0.0)';
// (each start runs in a folder of its own, with its own module folders: one the check fails to refuse writes nothing
// into the checkout or the home folder)
const tmp = require('../helpers/test-tmp').forFile(['ch-ml51-']);

// -> {status, stderr}: a start run to its end, at most 20 s; spawned detached
// and recorded as the sandbox-server helper records its own, so it and
// anything it started are stopped on every path, a start whose refusal
// regressed included
function runStart(args, cwd) {
  return new Promise((resolve) => {
    const child = track(spawn(process.execPath, args, {cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe']}), PORT);
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => stopServer(child), 20000);
    child.on('close', (status) => {
      clearTimeout(timer);
      stopServer(child);
      resolve({status, stderr});
    });
  });
}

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

  it('a start given --moduleRegistry exits 2 with one line, under --debug too', async function() {
    this.timeout(120000);
    const framework = path.join(__dirname, '..', '..', 'framework.js');
    for (const given of [['--moduleRegistry'], ['--moduleRegistry', 'true'], ['--no-moduleRegistry']]) {
      for (const extra of [[], ['--debug']]) {
        const cwd = tmp.mkdtemp('ch-ml51-');
        const r = await runStart([framework, ...given, '--port', String(PORT), '--no-workerThread',
          '--modulePath', path.join(cwd, 'modules'), '--moduleDataPath', path.join(cwd, 'module_data'), ...redisArgs(), ...extra], cwd);
        assert.strictEqual(r.status, 2, `${given.join(' ')} ${extra.join(' ')}: ${r.stderr}`);
        assert.strictEqual(r.stderr.trim(), LINE, `${given.join(' ')} ${extra.join(' ')}`);
      }
    }
  });

  tmp.hooks();
});
