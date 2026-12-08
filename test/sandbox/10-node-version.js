// countinghouse 8 needs Node 22.16, the first 22 with module.registerHooks.
// Below 24.15 those hooks do not see require.resolve or
// createRequire().resolve, so a compatibility shim routes them through the
// sandbox's hooks (lib/module-lockdown.js; docs/superpowers/specs/
// 2026-11-11-node-floor-shim-design.md). Older Node fails fast at startup.
const assert = require('assert');
const nodeVersion = require('../../lib/node-version');

describe('sandbox 10: Node version floor', () => {
  it('accepts 22.16.0 and later', () => {
    ['v22.16.0', 'v22.23.4', 'v24.0.0', 'v24.14.1', 'v24.15.0', 'v24.22.2', 'v25.0.0', 'v26.12.0'].forEach((v) => assert.strictEqual(nodeVersion.supported(v), true, v));
  });

  it('refuses anything older', () => {
    ['v18.0.0', 'v20.20.2', 'v22.0.0', 'v22.15.1', 'v21.7.3'].forEach((v) => assert.strictEqual(nodeVersion.supported(v), false, v));
  });

  it('says what it needs and what it got', () => {
    assert.strictEqual(nodeVersion.message('v20.20.2'), 'countinghouse 8 needs Node 22.16 or later (this is v20.20.2)');
  });

  it('accepts the Node running this test', () => {
    assert.strictEqual(nodeVersion.supported(process.version), true);
  });

  it('needs the resolve shim below 24.15 only', () => {
    ['v22.16.0', 'v22.23.4', 'v24.0.0', 'v24.14.1', 'v24.14.9'].forEach((v) => assert.strictEqual(nodeVersion.needsResolveShim(v), true, v));
    ['v24.15.0', 'v24.22.2', 'v26.12.0'].forEach((v) => assert.strictEqual(nodeVersion.needsResolveShim(v), false, v));
    assert.strictEqual(nodeVersion.NEEDS_RESOLVE_SHIM, nodeVersion.needsResolveShim(process.version));
  });
});

describe('sandbox 10: Node versions --hardened accepts', () => {
  it('accepts 22.22.2, 24.14.1, 25.8.2 and 26 or later, each line from its own release', () => {
    ['22.22.2', '22.23.0', '24.14.1', '24.15.0', '25.8.2', '25.9.0', '26.0.0', '27.0.0'].forEach((v) => assert.strictEqual(nodeVersion.hardenedSupported(v), true, v));
  });

  it('refuses the release before each line, all of 23, and anything below 22', () => {
    ['22.22.1', '22.16.0', '23.11.1', '23.0.0', '24.14.0', '24.0.0', '25.8.1', '25.0.0', '21.7.3', '20.20.2'].forEach((v) => assert.strictEqual(nodeVersion.hardenedSupported(v), false, v));
  });

  it('reads a leading v; refuses a prerelease and what it cannot read', () => {
    assert.strictEqual(nodeVersion.hardenedSupported('v24.14.1'), true);
    ['24.14.1-pre', '26.0.0-rc.1', '', '24.14', 'v', 'x.y.z', ' 24.14.1', null, undefined].forEach((v) => assert.strictEqual(nodeVersion.hardenedSupported(v), false, String(v)));
  });

  it('says what it needs and what it got', () => {
    assert.strictEqual(nodeVersion.hardenedMessage('v24.14.0'),
      '--hardened needs a release build of Node 22.22.2 or later on 22, 24.14.1 or later on 24, 25.8.2 or later on 25, or 26 and later (this is v24.14.0); update Node, or run without --hardened');
  });

  it('the test helper runs a test on a Node --hardened accepts, and skips it on another, its title saying why', () => {
    const {HARDENED_OK, whenHardened} = require('../helpers/hardened-node');
    const called = [];
    const base = (title) => called.push(['ran', title]);
    base.skip = (title) => called.push(['skipped', title]);
    whenHardened(base)('a start', () => {});
    if (HARDENED_OK) assert.strictEqual(whenHardened(base), base);
    assert.deepStrictEqual(called, HARDENED_OK ? [['ran', 'a start']] : [['skipped', 'a start (needs a Node that --hardened accepts)']]);
  });
});

const {execFileSync} = require('child_process');
const pathMod = require('path');
const {testPort} = require('../helpers/test-env');

describe('sandbox 10: thread-flag guard (test suite only)', function() {
  this.timeout(30000);
  it('refuses a test server with no thread flag', () => {
    let code = 0, out = '';
    try {
      // thread-flag-check: default on purpose (this test is about the missing flag)
      execFileSync(process.execPath, [pathMod.join(__dirname, '..', '..', 'framework.js'), '--debug', '--bindAddr', '127.0.0.1', '--port', String(testPort(9624))],
        {env: Object.assign({}, process.env, {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '1'}), stdio: 'pipe', timeout: 15000});
    } catch (e) { code = e.status; out = String(e.stderr); }
    assert.strictEqual(code, 3);
    assert.ok(out.includes('no thread flag given'), out);
  });
});

describe('sandbox 10: a --hardened start on a Node it refuses', function() {
  this.timeout(30000);
  const {HARDENED_OK} = require('../helpers/hardened-node');
  (HARDENED_OK ? it.skip : it)('stops before anything starts, naming the Node it needs (runs on a Node --hardened refuses)', async () => {
    const {spawn} = require('child_process');
    // (detached, its whole group stopped if it runs on: a start that got
    // past the check would relaunch a server)
    const child = spawn(process.execPath, [pathMod.join(__dirname, '..', '..', 'framework.js'), '--hardened', '--no-workerThread', '--debug', '--bindAddr', '127.0.0.1', '--port', String(testPort(9624))],
      {stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32'});
    const stopGroup = () => {
      try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
    };
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    const code = await new Promise((resolve, reject) => {
      const bound = setTimeout(() => { stopGroup(); reject(new Error(`still running after 15 s: ${stderr}`)); }, 15000);
      child.on('error', (e) => { clearTimeout(bound); stopGroup(); reject(e); });
      child.on('close', (status) => { clearTimeout(bound); resolve(status); });
    });
    assert.strictEqual(code, 2, stderr);
    // (the one line, whole: a warning Node prints may stand beside it)
    assert.deepStrictEqual(stderr.split('\n').filter((l) => l.includes('--hardened')), [nodeVersion.hardenedMessage(process.version)], stderr);
  });
});
