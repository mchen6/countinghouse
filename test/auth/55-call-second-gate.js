'use strict';
// tools/call's second gate (#458's high review, 3). The grant set that
// chooses tools/call's answer for a tool the caller can't see is kept up to
// 5 s (tool-registry grantsForCall); authorisation is still userAuth's read
// on every call. A store with no change signal (CouchDB, written by another
// process) leaves a kept set stale for up to 5 s after a grant is revoked:
// in that window a call of the revoked device's tool must be refused by
// userAuth (-32603, USER_HAS_NO_DEVICE's text), plain and task-augmented, and
// never run; after it, the uniform answer for a tool the caller can't see.
// The store is the file provider read through test/fixtures/
// auth-provider-preload.js's percall kind: a revocation every read sees at
// once, with no reload (a reload clears the kept sets).
const assert = require('assert');
const path = require('path');
const request = require('supertest');
const fs = require('fs');
const {testPort} = require('../helpers/test-env');
const {startServer, stopServer} = require('../helpers/sandbox-server');
const {deviceIDForName} = require('../../lib/call-address');
const {CountinghouseError} = require('../../lib/countinghouse-error');
const tmp = require('../helpers/test-tmp').forFile(['ch-auth-55-']);

const ROOT = path.join(__dirname, '..', '..');
const PORT = testPort(9795);
const url = `http://127.0.0.1:${PORT}`;
const KEY = `k55-${require('crypto').randomBytes(12).toString('hex')}`;
const ECHO = deviceIDForName('echo-device');
const TOOL = 'echo_device_echoservice_echo';
const ARGS = {foo: [{item1: 'x'}], bar: 'y'};
const NO_DEVICE = new CountinghouseError('USER_HAS_NO_DEVICE').message;

describe('auth 55: behind a stale grant set, userAuth still refuses a revoked device (a store with no change signal)', function() {
  this.timeout(120000);
  let revokedPath = null;
  let server = null;
  const call = (extra = {}) => new Promise((resolve, reject) => request(url).post('/mcp').set('Content-Type', 'application/json')
    .set('X-CH-Key', KEY)
    .send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: Object.assign({name: TOOL, arguments: ARGS}, extra)})
    .end((err, res) => (err ? reject(err) : resolve(res.body))));

  before(async () => {
    const dir = tmp.mkdtemp('ch-auth-55-');
    const authPath = path.join(dir, 'auth.json');
    fs.writeFileSync(authPath, JSON.stringify({[KEY]: {userName: 'k55', devices: [ECHO]}}), {mode: 0o600});
    revokedPath = path.join(dir, 'revoked.json');
    fs.writeFileSync(revokedPath, '[]');
    server = await startServer(PORT, ['--workerThread', '--authProvider', 'file', '--authConfigPath', authPath,
      '--loadModule', path.join(ROOT, 'pre-installed-packages', 'echo-device-module')],
    {env: {NODE_OPTIONS: `--require ${JSON.stringify(path.join(ROOT, 'test', 'fixtures', 'auth-provider-preload.js'))}`,
      CH_TEST_PROVIDER: 'percall', CH_TEST_REVOKED: revokedPath}});
  });
  after(() => { stopServer(server); });

  // the revocation as the store makes it, seen by the next read: a few
  // milliseconds, so the call after it is well inside the 5 s window
  const revoke = () => fs.writeFileSync(revokedPath, JSON.stringify([ECHO]));
  const grant = () => fs.writeFileSync(revokedPath, '[]');
  for (const [label, extra] of [['plain', {}], ['task-augmented', {task: {ttl: 60000}}]]) {
    it(`${label}: within the 5 s a revoked device is refused by userAuth and does not run; after them it is an unknown tool`, async function() {
      grant();
      await new Promise((r) => setTimeout(r, 5100));   // any set kept from before has lapsed
      const began = Date.now();
      const granted = await call(extra);
      assert.strictEqual(granted.error, undefined, JSON.stringify(granted));
      // the grant set is now kept; the revocation reaches no cache
      revoke();
      const stale = await call(extra);
      // (a runner so slow the window lapsed first tests nothing here: said, not failed)
      if (Date.now() - began >= 4500) this.skip();
      assert.strictEqual(stale.result, undefined, JSON.stringify(stale));
      assert.deepStrictEqual({code: stale.error.code, message: stale.error.message}, {code: -32603, message: NO_DEVICE});
      await new Promise((r) => setTimeout(r, 5100));
      const lapsed = await call(extra);
      assert.deepStrictEqual(lapsed.error, {code: -32602, message: `unknown tool: ${TOOL}; countinghouse_overview shows what is installed here and which tools you can use`});
    });
  }

  tmp.hooks();
});
