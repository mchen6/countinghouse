'use strict';

// LM1 B2, Task 2 (plan 2026-11-11-lm1-store-and-identity.md): --store,
// --storePath, --meter, and the start-up checks (spec section 1:
// "--redisUrl with --store local is a startup error (exit 2, "choose
// one")").

const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const {testPort} = require('../helpers/test-env');

const ROOT = path.resolve(__dirname, '../..');

function optionsFor(argv) {
  const script = `
    const options = require(${JSON.stringify(path.join(ROOT, 'lib', 'cli-options'))});
    options.setOptions(${JSON.stringify(argv)});
    const w = options.getOptionsForWorker();
    process.stdout.write(JSON.stringify({store: options.store, storePath: options.storePath, meter: options.meter,
      redisUrlExplicit: options.redisUrlExplicit, moduleDataPath: options.moduleDataPath,
      workerHasStorePath: Object.prototype.hasOwnProperty.call(w, 'storePath')}));
  `;
  const run = spawnSync(process.execPath, ['-e', script], {cwd: ROOT, encoding: 'utf8', timeout: 20000});
  assert.strictEqual(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function start(args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--workerThread', '--bindAddr', '127.0.0.1', '--port', String(testPort(9730))].concat(args),
    {cwd: ROOT, encoding: 'utf8', timeout: 20000});
}

describe('store 03: --store, --storePath, --meter (LM1 B2)', function() {
  this.timeout(60000);

  it('defaults: the redis store, <moduleDataPath>/../store, no --meter', () => {
    const o = optionsFor({moduleDataPath: '/tmp/ch-store-03/module_data'});
    assert.strictEqual(o.store, 'redis');
    assert.strictEqual(o.storePath, path.resolve('/tmp/ch-store-03/module_data', '..', 'store'));
    assert.strictEqual(o.meter, false);
    assert.strictEqual(o.redisUrlExplicit, false);
  });

  it('takes --store local, --storePath, --meter and an explicit --redisUrl', () => {
    const o = optionsFor({store: 'local', storePath: 'rel/store', meter: true, redisUrl: 'redis://127.0.0.1:6380'});
    assert.strictEqual(o.store, 'local');
    assert.strictEqual(o.storePath, path.resolve('rel/store'));
    assert.strictEqual(o.meter, true);
    assert.strictEqual(o.redisUrlExplicit, true);
  });

  it('a worker is not given the store path', () => {
    assert.strictEqual(optionsFor({}).workerHasStorePath, false);
  });

  it('--store local with --redisUrl refuses to start: choose one', () => {
    const run = start(['--store', 'local', '--redisUrl', 'redis://127.0.0.1:6379']);
    assert.strictEqual(run.status, 2, run.stderr);
    assert.ok(/choose one/.test(run.stderr), run.stderr);
  });

  // A --redisUrl that isn't a Redis URL -- here a port that is no number -- refuses to start, naming the option and
  // never its value: the legacy url.parse printed it whole, password included (DEP0170), and the job queue retried a
  // connection with no port without end. (SIGKILL at the bound: a runtime that doesn't refuse ignores SIGTERM.)
  it('a --redisUrl that is not a Redis URL refuses to start, its value never printed', () => {
    const secret = ['pw', 'xyz', String(process.pid)].join('');
    for (const bad of [`redis://user:${secret}@127.0.0.1:abc/0`, `http://user:${secret}@127.0.0.1/0`, `not a url ${secret}`,
      `redis://user:${secret}@h%41:1`, `redis://:${secret}%zz@127.0.0.1:1`]) {
      const run = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--workerThread', '--moduleSandbox', 'enforce', '--bindAddr', '127.0.0.1', '--port', String(testPort(9730)), '--redisUrl', bad],
        {cwd: ROOT, encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL'});
      assert.strictEqual(run.status, 2, `${run.signal} ${run.stderr.replace(secret, '<secret>').slice(0, 400)}`);
      assert.ok(/--redisUrl is not a valid Redis URL/.test(run.stderr), run.stderr.replace(secret, '<secret>'));
      assert.ok(!run.stderr.includes(secret) && !run.stdout.includes(secret), 'its value never printed');
      assert.ok(!/DEP0170/.test(run.stderr), run.stderr.replace(secret, '<secret>'));
    }
  });

  // (a URL the store's clients are given a connection from, which the legacy url.parse would read alike too, and a
  // socket's path; nothing else. A unix: form, a database or a query is a Redis URL the store can't use: refused
  // with its own line, store 12)
  it('a Redis URL is one WHATWG and the legacy url.parse read alike, or a socket\'s path', () => {
    const {redisUrlOf, redisUrlProblem, NOT_A_REDIS_URL} = require('../../lib/redis-url');
    const pw = ['p', 'w'].join('');
    for (const ok of ['redis://127.0.0.1:6379', `rediss://u:${pw}@redis.example.invalid:6380`, 'redis://[::1]:6379', `redis://:${pw}%40x@h`,
      '/run/redis.sock']) assert.ok(redisUrlOf(ok) != null, ok);
    for (const bad of ['redis://127.0.0.1:abc', 'http://127.0.0.1', 'redis://h%41:1', `redis://:${pw}%zz@h`, '', 'unix://', 'redis://', 'redis://_h:1']) {
      assert.strictEqual(redisUrlOf(bad), null, bad);
      assert.strictEqual(redisUrlProblem(bad), NOT_A_REDIS_URL, bad);
    }
    for (const unusable of ['redis+unix:///run/redis.sock', 'unix:///run/redis.sock', 'redis://h:6379/5', 'redis://h:6379?db=5']) {
      assert.strictEqual(redisUrlOf(unusable), null, unusable);
      assert.ok(redisUrlProblem(unusable) != null && redisUrlProblem(unusable) !== NOT_A_REDIS_URL, unusable);
    }
  });

  it('an unknown --store refuses to start', () => {
    const run = start(['--store', 'nonsense']);
    assert.strictEqual(run.status, 2, run.stderr);
    assert.ok(/--store must be redis or local/.test(run.stderr), run.stderr);
  });
});
