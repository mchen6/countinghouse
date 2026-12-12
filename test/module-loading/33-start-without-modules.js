'use strict';
// A start with no --loadModule loads nothing from --modulePath: its
// discovery finishes at once with nothing, and it serves the platform tools.
// A start with no pack crashed before it listened once (a ch-local
// acceptance run). Over real stdio (no port), and over HTTP.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startStdio, MODERN_META} = require('../helpers/stdio-client');
const {permissionFlags} = require('../../lib/hardened-launch');
const {spawn} = require('child_process');
const http = require('http');
const waitForReady = require('../helpers/wait-for-ready');
const {testPort, redisArgs} = require('../helpers/test-env');
const {track} = require('../helpers/sandbox-server');

describe('module-loading 33: a start with no --loadModule', function() {
  this.timeout(120000);
  let io = null;
  afterEach(async () => {
    if (io != null && io.child.exitCode == null) { io.child.kill(); await io.exited; }
    io = null;
  });
  const tmp = require('../helpers/test-tmp').forFile(['ch-ml-33-'], {base: os.tmpdir()});
  const home = () => { const h = tmp.mkdtemp('ch-ml-33-'); fs.mkdirSync(path.join(h, 'modules')); return h; };
  const base = (h) => ['--workerThread', '--store', 'local', '--storePath', path.join(h, 'store'), '--modulePath', path.join(h, 'modules'),
    '--moduleDataPath', path.join(h, 'module_data')];

  it('listens, and lists the platform tools', async () => {
    const h = home();
    io = startStdio(['--moduleSandbox', 'enforce'].concat(base(h)));
    const r = await io.request({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {_meta: MODERN_META}}, 60000);
    assert.ok(r != null && r.result != null, `${JSON.stringify(r)}\n${io.err.slice(-2000)}`);
    assert.ok(r.result.tools.some((t) => t.name === 'countinghouse_usage_report'), JSON.stringify(r.result.tools.map((t) => t.name)));
  });

  // A start with nothing to load finishes discovery at once, and
  // listen(port, host) binds only after resolving its host: discovery waits
  // for the bind, so "countinghouse ready" never comes before the port takes
  // connections (module-authoring 03's first request was refused).
  it('over HTTP: the first request right after the ready line is answered', (done) => {
    const ROOT = path.join(__dirname, '..', '..');
    const PORT = testPort(9594);
    const h = home();
    const server = spawn(process.execPath, [path.join(ROOT, 'framework.js'), '--no-workerThread', '--debug', '--debugKey', 'aabbcc', '--bindAddr', '127.0.0.1',
      '--port', String(PORT), '--modulePath', path.join(h, 'modules'), '--moduleDataPath', path.join(h, 'module_data')].concat(redisArgs()),
    {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    track(server, PORT);
    const stop = (err) => { try { process.kill(-server.pid, 'SIGKILL'); } catch (e) { /* gone */ } done(err); };
    waitForReady(server, (err) => {
      if (err) return stop(err);
      const body = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list', params: {}});
      const req = http.request({host: '127.0.0.1', port: PORT, path: '/mcp', method: 'POST',
        headers: {'Content-Type': 'application/json', 'X-CH-Key': 'aabbcc', 'Content-Length': Buffer.byteLength(body)}}, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try { assert.ok(JSON.parse(data).result.tools.length > 0, data.slice(0, 300)); stop(); } catch (e) { stop(e); }
        });
      });
      req.on('error', stop);
      req.end(body);
    });
  });

  it('--hardened grants no native addons', () => {
    const flags = (o) => permissionFlags(Object.assign({modulePath: '/m', moduleDataPath: '/d'}, o), '/install', '/');
    assert.ok(!flags({}).includes('--allow-addons'), 'a start with no --loadModule');
    assert.ok(!flags({localModulePath: '/m/x'}).includes('--allow-addons'), 'a start with --loadModule');
  });

  tmp.hooks();
});
