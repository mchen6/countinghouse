'use strict';
// A --redisUrl is read one way by every reader (lib/redis-url.js): the
// start's check, the store's clients (lib/redis-resilient.js), the job
// queue and the meter CLI. node_redis read three forms the start took as
// naming somewhere other than where it then connected:
// - unix: and redis+unix: URLs: their path became a database name, and the
//   client connected to 127.0.0.1:6379, database 0 (its SELECT refused);
// - a database in the path (redis://host:6379/5): it replaced each client's
//   own database, so every part of the store shared one;
// - a query: each key became a client option (?path= a socket elsewhere,
//   ?password=, ?db=).
// Each is now refused at start with a line that says what to give instead,
// never showing a user, a password or a query (#669). The store's client
// refuses them too, so nothing reaches node_redis unchecked. Nothing here
// connects anywhere: node_redis's dial is captured (dials()), and the
// starts refused exit before any client is made.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const {spawn, spawnSync} = require('child_process');
const {testPort} = require('../helpers/test-env');
const {track} = require('../helpers/sandbox-server');

const ROOT = path.resolve(__dirname, '../..');

// fn() with node_redis's dial captured: -> {dialed: [connection options], value | thrown}
function dials(fn) {
  const dialed = [];
  const saved = {net: net.createConnection, tls: tls.connect};
  const capture = (o) => { dialed.push(Object.assign({}, o)); return new net.Socket(); };
  net.createConnection = capture;
  tls.connect = capture;
  try {
    return {dialed, value: fn()};
  } catch (e) {
    return {dialed, thrown: e};
  } finally {
    net.createConnection = saved.net;
    tls.connect = saved.tls;
  }
}
const ended = (client) => { if (client != null && typeof(client.end) === 'function') client.end(false); };

describe('store 12: a --redisUrl is read one way, and what node_redis would send elsewhere is refused', function() {
  this.timeout(60000);
  const {createClient} = require('../../lib/redis-resilient');
  const trees = require('../helpers/test-tmp').forFile(['ch-store-12-']);
  const secret = ['pw', 's12', String(process.pid)].join('');
  const user = ['us', 'r12'].join('');
  // (a failure's text, its password and user hidden)
  const shownOf = (text) => String(text).split(secret).join('<secret>').split(user).join('<user>');
  // (whether text holds the refusal line for url: false when there is none to hold)
  const saysLine = (text, url) => {
    const {redisUrlProblem} = require('../../lib/redis-url');
    return typeof(redisUrlProblem) === 'function' && redisUrlProblem(url) != null && String(text).includes(redisUrlProblem(url));
  };

  // what the store's clients may not be given, and where node_redis sent each
  const refused = () => ({
    unix: 'unix:///run/redis/redis.sock',
    'redis+unix': 'redis+unix:///run/redis/redis.sock',
    'unix, percent-encoded': 'unix:///run/my%20redis/redis.sock',
    'a database in the path': 'redis://127.0.0.1:1/5',
    'a database, with a user and password': `redis://${user}:${secret}@127.0.0.1:1/5`,
    'a query naming a socket': 'redis://127.0.0.1:1/?path=/run/elsewhere.sock',
    'a query with a password': `redis://127.0.0.1:1?password=${secret}`,
    // (not a URL at all: WHATWG takes no user before an empty host; refused as
    // not a Redis URL, its user and password never shown)
    'unix, with a user and password': `unix://${user}:${secret}@/run/redis/redis.sock`,
    // (url.parse reads a path's leading // or /\ as a host, and /// as 127.0.0.1:6379; its dot segments, which WHATWG
    // removes, as the database)
    'a host given as a path, //': '//127.0.0.1:1/5',
    'a host given as a path, /\\': '/\\127.0.0.1:1/5',
    'a path with an empty host, ///': '///run/redis/redis.sock',
    'a database behind a dot segment': 'redis://127.0.0.1:1/5/..',
    'a database of percent-encoded dots': 'redis://127.0.0.1:1/%2e%2e',
    // (url.parse sent a user alone as the password; given as the user, node_redis would send no AUTH and ioredis an
    // empty password)
    'a user with no password': `redis://${user}@127.0.0.1:1`,
    'a user and an empty password': `redis://${user}:@127.0.0.1:1`,
    // (an unencoded '/' in the userinfo ends WHATWG's authority there: the rest, the password with it, is the path)
    'a password holding an unencoded /': `redis://${user}:12/${secret}@127.0.0.1:1`,
    'a user holding an unencoded /': `redis://us/${user}:${secret}@127.0.0.1:1`,
    'unix, a password holding an unencoded /': `unix://${user}:12/${secret}@/run/redis/redis.sock`,
    // (and a '?' or '#': the rest is read as a query or a fragment, the user as the host)
    'a password holding an unencoded ?': `redis://${user}:12?${secret}@127.0.0.1:1`,
    'a password holding an unencoded #': `redis://${user}:12#${secret}@127.0.0.1:1`,
    // (port 0: node_redis dials 6379 for it, ioredis 0, and the denied set holds 0. A .invalid host: a start that
    // took it would reach no Redis)
    'port 0': 'redis://redis-s12.invalid:0',
    'port 0, written 00000': 'redis://redis-s12.invalid:00000',
    'port 0, with a user and password': `redis://${user}:${secret}@redis-s12.invalid:0`
  });

  // (two clients each, of two databases, as the store's parts ask: where each
  // would have gone is the failure's message)
  it('the store\'s client refuses each, with the start\'s own line, and dials nothing', () => {
    const {redisUrlProblem} = require('../../lib/redis-url');
    const wrong = [];
    for (const [form, url] of Object.entries(refused())) {
      for (const db of [14, 9]) {
        const r = dials(() => createClient(url, {db}, 50));
        ended(r.value);
        const went = `dialed ${shownOf(JSON.stringify(r.dialed))}${r.value != null ? `, database ${JSON.stringify(r.value.options.db)} for ${db}` : ''}`;
        if (r.thrown == null) wrong.push(`${form}: not refused, ${went}`);
        else if (r.thrown.message !== redisUrlProblem(url) || r.dialed.length > 0) wrong.push(`${form}: ${shownOf(r.thrown.message)}, ${went}`);
        else if (r.thrown.message.includes(secret) || r.thrown.message.includes(user)) wrong.push(`${form}: a user or password shown`);
      }
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('what it takes dials what was checked: a bare path its socket; a host its host and port, each client its own database, its password from the URL', () => {
    const sock = '/run/my redis/redis.sock';
    const bare = dials(() => createClient(sock, {db: 14}, 50));
    ended(bare.value);
    assert.strictEqual(bare.thrown, undefined, String(bare.thrown));
    assert.deepStrictEqual(bare.dialed.map((o) => o.path), [sock]);
    for (const db of [14, 9]) {
      const host = dials(() => createClient(`redis://:${secret}@127.0.0.1:1`, {db}, 50));   // run-local: not the shared Redis (dials() captures the dial: nothing connects)
      ended(host.value);
      assert.strictEqual(host.thrown, undefined, String(host.thrown));
      assert.deepStrictEqual(host.dialed.map((o) => [o.host, Number(o.port), o.path]), [['127.0.0.1', 1, undefined]]);
      assert.strictEqual(host.value.options.db, db);
      assert.ok(host.value.options.password === secret, 'the password from the URL');
    }
  });

  // node_redis is handed options built from this one parse, never the URL
  // string, so its own url.parse never reads it: url.parse decodes the user
  // and password before it splits them at the first ':' (a user holding an
  // encoded ':' lent part of itself to the password), and takes a user
  // alone as the password.
  it('node_redis is given options from this parse, never the URL: the endpoint, user and password are this parse\'s', () => {
    const redisLib = require('redis');
    const real = redisLib.createClient;
    const given = [];
    redisLib.createClient = function(...args) { given.push(typeof(args[0])); return real.apply(this, args); };
    const wrong = [];
    try {
      const cases = [
        ['a user holding an encoded colon', `redis://a%3Ab:${secret}@127.0.0.1:1`, {user: 'a:b', password: secret, tls: false}],
        // (every part of a userinfo built at run time: no literal a scanner reads as a password)
        ['a password holding an encoded @', `redis://:${user}%40${secret}@127.0.0.1:1`, {user: undefined, password: `${user}@${secret}`, tls: false}],
        ['a password holding an unencoded @ (the last @ ends the userinfo)', `redis://${user}:${user}@${secret}@127.0.0.1:1`,
          {user, password: `${user}@${secret}`, tls: false}],
        ['rediss:, TLS', `rediss://:${secret}@127.0.0.1:1`, {user: undefined, password: secret, tls: true}]
      ];
      for (const [label, url, want] of cases) {
        const r = dials(() => createClient(url, {db: 14}, 50));
        ended(r.value);
        if (r.thrown != null) { wrong.push(`${label}: threw ${shownOf(r.thrown.message)}`); continue; }
        const got = {user: r.value.auth_user == null ? undefined : r.value.auth_user, password: r.value.auth_pass,
          tls: r.value.options.tls != null};
        const at = r.dialed.map((o) => `${o.host}:${o.port}`);
        if (JSON.stringify(got) !== JSON.stringify(want) || at.join() !== '127.0.0.1:1' || r.value.selected_db !== 14) {
          wrong.push(`${label}: ${shownOf(JSON.stringify({got, at, db: r.value.selected_db}))}, not ${shownOf(JSON.stringify(want))}`);
        }
      }
    } finally {
      redisLib.createClient = real;
    }
    if (given.some((t) => t !== 'object')) wrong.push(`node_redis was given ${given.join(', ')}`);
    assert.deepStrictEqual(wrong, []);
  });

  // (the operator's own values where they are safe to show: never the
  // user, the password or the query)
  it('each refusal says what to give instead, and shows no user, password or query', () => {
    const {redisUrlProblem} = require('../../lib/redis-url');
    assert.strictEqual(redisUrlProblem('unix:///run/redis/redis.sock'),
      '--redisUrl unix:///run/redis/redis.sock isn\'t a form the store can use. Give the socket\'s path itself ' +
      '(--redisUrl /run/redis/redis.sock). Earlier versions sent the store\'s data with this form to database 0 of the ' +
      'Redis at 127.0.0.1:6379, if one was there.');
    assert.strictEqual(redisUrlProblem(`redis+unix:///run/my%20redis/r.sock?password=${secret}`),
      '--redisUrl redis+unix:///run/my%20redis/r.sock?… isn\'t a form the store can use. Give the socket\'s path itself ' +
      '(--redisUrl \'/run/my redis/r.sock\'). Earlier versions sent the store\'s data with this form to database 0 of the ' +
      'Redis at 127.0.0.1:6379, if one was there.');
    // (a path a shell would split is single-quoted; one holding a single quote is named, never given to paste)
    assert.strictEqual(redisUrlProblem('unix:///run/it\'s/r.sock'),
      '--redisUrl unix:///run/it\'s/r.sock isn\'t a form the store can use. Give the socket\'s path itself. Earlier ' +
      'versions sent the store\'s data with this form to database 0 of the Redis at 127.0.0.1:6379, if one was there.');
    // (a path holding a control character, which would reach the terminal raw, is named, never given to paste)
    // (and one holding anything but printable ASCII, which may show other than it runs)
    for (const url of ['unix:///run/a%0Ab.sock', 'unix:///run/a%1B%5B2Jb.sock', 'unix:///run/%E2%80%AEkcos.r',
      'unix:///run/a%E2%80%8Bb.sock', 'unix:///run/a%E2%80%A8b.sock', 'unix:///run/caf%C3%A9.sock', 'unix:///run/%D0%B0.sock']) {
      assert.strictEqual(redisUrlProblem(url),
        `--redisUrl ${url} isn't a form the store can use. Give the socket's path itself. Earlier versions sent the ` +
        'store\'s data with this form to database 0 of the Redis at 127.0.0.1:6379, if one was there.');
    }
    // (a path with no leading slash is shown as given, and no relative path is given to paste: the start refuses one)
    assert.strictEqual(redisUrlProblem('unix:run/r.sock'),
      '--redisUrl unix:run/r.sock isn\'t a form the store can use. Give the socket\'s path itself. Earlier versions ' +
      'sent the store\'s data with this form to database 0 of the Redis at 127.0.0.1:6379, if one was there.');
    // (what isn't a Redis URL at all names nothing the sandbox denies: the start refuses it)
    for (const no of ['http://127.0.0.1:1', 'redis://127.0.0.1:abc', `redis://${user}:12/${secret}@127.0.0.1:1`]) {
      assert.strictEqual(require('../../lib/redis-url').deniedTargetOf(no), null, shownOf(no));
    }
    assert.strictEqual(redisUrlProblem('redis://host:6379/5'),
      '--redisUrl redis://host:6379/5 can\'t choose a database: the store uses its own. Give redis://host:6379.');
    assert.strictEqual(redisUrlProblem(`redis://${user}:${secret}@host:6379/5`),
      '--redisUrl redis://…@host:6379/5 can\'t choose a database: the store uses its own. Give redis://…@host:6379 (with ' +
      'your own user and password where it shows …).');
    assert.strictEqual(redisUrlProblem(`redis://host:6379/?path=/run/elsewhere.sock&password=${secret}`),
      '--redisUrl redis://host:6379/?… can\'t carry options: the store sets its own. Give redis://host:6379, with a user ' +
      'and password, if they are needed, before the host (redis://<user>:<password>@host:6379).');
    assert.strictEqual(redisUrlProblem(`rediss://:${secret}@host:6380?db=2`),
      '--redisUrl rediss://…@host:6380?… can\'t carry options: the store sets its own. Give rediss://…@host:6380 (with ' +
      'your own user and password where it shows …).');
    // (a user with no password: node_redis would send no AUTH, and ioredis AUTH with an empty password)
    for (const url of [`redis://${user}@host:6379`, `redis://${user}:@host:6379`]) {
      assert.strictEqual(redisUrlProblem(url),
        '--redisUrl redis://…@host:6379 names a user with no password. Give the password with it ' +
        '(redis://<user>:<password>@host:6379), or a password alone as redis://:<password>@host:6379. For a Redis user ' +
        'that needs no password, give any password.', shownOf(url));
    }
    // (port 0, however written: node_redis would dial 6379, the job queue 0)
    assert.strictEqual(redisUrlProblem('redis://host:0'),
      '--redisUrl redis://host:0 names port 0, which no connection can reach. The store would have dialed port 6379 instead. ' +
      'Give the port the Redis listens on (redis://host:<port>).');
    for (const url of [`redis://${user}:${secret}@host:00000`, `rediss://:${secret}@host:0`]) {
      const scheme = url.slice(0, url.indexOf(':'));
      assert.strictEqual(redisUrlProblem(url),
        `--redisUrl ${scheme}://…@host:0 names port 0, which no connection can reach. The store would have dialed port ` +
        `6379 instead. Give the port the Redis listens on (${scheme}://…@host:<port>, with your own user and password where ` +
        'it shows …).', shownOf(url));
    }
    // what it takes, and what isn't a Redis URL at all
    for (const ok of ['redis://host:6379', 'redis://host:6379/', `redis://:${secret}@host:6379`, '/run/redis.sock']) {
      assert.strictEqual(redisUrlProblem(ok), null, ok);
    }
    assert.strictEqual(redisUrlProblem('unix://'), require('../../lib/redis-url').NOT_A_REDIS_URL);
    // (the path as written, which node_redis reads, not WHATWG's with its dot segments removed)
    assert.strictEqual(redisUrlProblem('redis://host:6379/5/..'),
      '--redisUrl redis://host:6379/5/.. can\'t choose a database: the store uses its own. Give redis://host:6379.');
    // (a path node_redis reads as a host, or where the two parsers part)
    for (const no of ['//host:6380/5', '/\\host:6380/5', '///run/redis.sock', 'redis://host:6379#x', 'redis://host:6379\\5',
      'redis://host:6379/\t5', `redis://${user}:12/${secret}@host:6379`, `redis+unix://${user}:12/${secret}@/run/r.sock`,
      `redis://${user}:12?${secret}@host:6379`, `redis://${user}:12#${secret}@host:6379`]) {
      assert.strictEqual(redisUrlProblem(no), require('../../lib/redis-url').NOT_A_REDIS_URL, shownOf(JSON.stringify(no)));
    }
  });

  // Each form names a listener of this test's, a Redis stand-in on a port
  // and one on a socket, which count what connects: nothing may, the job
  // queue's BullMQ and the server-id claim included, and nothing may listen.
  // The refusal is the start's first act on --redisUrl, before the store,
  // the queue, the claim or the port. (SIGKILL at the bound: a runtime that
  // doesn't refuse runs on.)
  it('the start refuses each with that line, exit 2, before anything connects or listens, showing no user, password or query', async function() {
    this.timeout(180000);
    const dir = path.join(trees.mkdtemp('ch-store-12-'), 'my redis');
    require('fs').mkdirSync(dir);
    const sock = path.join(dir, 'r.sock');
    const encoded = sock.split('/').map(encodeURIComponent).join('/');
    const connected = {port: 0, sock: 0};
    const listen = (at, key) => new Promise((resolve) => {
      const s = net.createServer((c) => { connected[key]++; c.destroy(); });
      s.listen(...at, () => resolve(s));
    });
    const standIns = [await listen([testPort(9854), '127.0.0.1'], 'port'), await listen([sock], 'sock')];
    const at = `127.0.0.1:${testPort(9854)}`;
    const forms = {
      unix: `unix://${encoded}`,
      'redis+unix': `redis+unix://${encoded}`,
      'a database in the path': `redis://${at}/5`,
      'a database, with a user and password': `redis://${user}:${secret}@${at}/5`,
      'a query naming a socket': `redis://${at}/?path=${encodeURIComponent(sock)}`,
      'a query with a password': `redis://${at}?password=${secret}`,
      'unix, with a user and password': `unix://${user}:${secret}@${encoded}`,
      'a host given as a path, //': `//${at}/5`,
      'a host given as a path, /\\': `/\\${at}/5`,
      'a database behind a dot segment': `redis://${at}/5/..`,
      'a user with no password': `redis://${user}@${at}`,
      'a password holding an unencoded /': `redis://${user}:12/${secret}@${at}`,
      'a password holding an unencoded ?': `redis://${user}:12?${secret}@${at}`,
      'a password holding an unencoded #': `redis://${user}:12#${secret}@${at}`,
      'port 0': 'redis://redis-s12.invalid:0',
      'port 0, with a user and password': `redis://${user}:${secret}@redis-s12.invalid:00000`
    };
    const wrong = [];
    // (each start is its own process group, recorded with the helper's servers: its group is killed at the bound,
    // after it ends, in the finally, and by the helper's own stop when this process exits)
    let child = null;
    const killGroup = () => { if (child != null && child.pid != null) { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ } } };
    try {
      for (const [form, url] of Object.entries(forms)) {
        const run = await new Promise((resolve) => {
          child = track(spawn(process.execPath, [path.join(ROOT, 'framework.js'), '--workerThread', '--moduleSandbox', 'enforce',
            '--bindAddr', '127.0.0.1', '--port', String(testPort(9853)), '--store', 'redis', '--redisUrl', url],
          {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true}), testPort(9853));
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (c) => { stdout += c; });
          child.stderr.on('data', (c) => { stderr += c; });
          const bound = setTimeout(killGroup, 15000);
          child.on('error', (e) => { clearTimeout(bound); resolve({status: null, signal: null, stdout, stderr: `${stderr}spawn: ${e.message}`}); });
          child.on('close', (status, signal) => { clearTimeout(bound); resolve({status, signal, stdout, stderr}); });
        });
        killGroup();
        child = null;
        // (what reached a stand-in has been counted once the loop has run)
        await new Promise((r) => setImmediate(r));
        const said = `${run.status} ${run.signal}: ${shownOf(run.stderr).slice(0, 300)}`;
        if (run.status !== 2 || !/^--redisUrl /m.test(run.stderr) || !saysLine(run.stderr, url)) wrong.push(`${form}: ${said}`);
        if ([secret, user].some((v) => run.stderr.includes(v) || run.stdout.includes(v))) wrong.push(`${form}: a user or password shown`);
        if (/countinghouse listen on|countinghouse ready/.test(run.stdout + run.stderr)) wrong.push(`${form}: it listened`);
        if (connected.port + connected.sock > 0) wrong.push(`${form}: connected ${JSON.stringify(connected)}`);
        connected.port = 0;
        connected.sock = 0;
      }
    } finally {
      killGroup();
      for (const s of standIns) s.close();
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('the meter CLI refuses each with that line, before it connects', function() {
    this.timeout(180000);
    const env = Object.assign({}, process.env, {COUNTINGHOUSE_SEED_KEY: ['seed', 'key', 's12', String(process.pid)].join('-')});
    const wrong = [];
    for (const [form, url] of Object.entries(refused())) {
      const run = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'countinghouse-meter.js'), 'set', '--redisUrl', url, '--balance', '1'],
        {encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', env});
      const said = `${run.status} ${run.signal}: ${shownOf(run.stderr).slice(0, 300)}`;
      if (run.status !== 2 || !/^countinghouse-meter: --redisUrl /m.test(run.stderr) || !saysLine(run.stderr, url)) wrong.push(`${form}: ${said}`);
      if ([secret, user].some((v) => run.stderr.includes(v) || run.stdout.includes(v))) wrong.push(`${form}: a user or password shown`);
    }
    assert.deepStrictEqual(wrong, []);
  });

  describe('the job queue', () => {
    const options = require('../../lib/cli-options');
    const LOG = require('../../lib/logger');
    const jobControl = require('../../lib/job-control');
    let redisUrl;
    let logE;
    let logged;
    // (initJobProcess sets the process-wide interface before it reads the URL; a queue an earlier file built is put
    // aside, so "no queue is built" is this case's own)
    let saved;
    before(() => {
      redisUrl = options.redisUrl;
      logE = LOG.E;
      LOG.E = (e) => { logged.push(e); return e; };
      saved = {cdifInterface: jobControl.cdifInterface, jobQueue: jobControl.jobQueue};
      jobControl.jobQueue = null;
    });
    after(() => {
      options.redisUrl = redisUrl;
      LOG.E = logE;
      jobControl.cdifInterface = saved.cdifInterface;
      jobControl.jobQueue = saved.jobQueue;
    });

    it('refuses each with that line, logged and returned; no queue is built', () => {
      const {redisUrlProblem} = require('../../lib/redis-url');
      const wrong = [];
      for (const [form, url] of Object.entries(refused())) {
        options.redisUrl = url;
        logged = [];
        let out;
        try { out = jobControl.initJobProcess({}); } catch (e) { out = e; }
        if (jobControl.jobQueue != null) wrong.push(`${form}: a queue was built`);
        else if (logged.length !== 1 || logged[0].message !== redisUrlProblem(url) || out !== logged[0]) {
          wrong.push(`${form}: ${shownOf(out instanceof Error ? `threw or returned ${out.message}` : JSON.stringify(out))}`);
        }
      }
      assert.deepStrictEqual(wrong, []);
    });
  });

  // A server that echoes a command's arguments (Redis's reply to an unknown command, with AUTH renamed away; a proxy)
  // puts AUTH's in an error's text: what the store's clients and the job queue log of it holds no part of the user or
  // password --redisUrl carries, decoded or as written.
  describe('an error a Redis says', () => {
    const options = require('../../lib/cli-options');
    const LOG = require('../../lib/logger');
    const redisResilient = require('../../lib/redis-resilient');
    const {EventEmitter} = require('events');
    // (a password holding characters a URL encodes: the echo has it decoded)
    const password = `${secret}/${user}`;
    const url = `redis://${user}:${encodeURIComponent(password)}@127.0.0.1:1`;
    const echoed = () => new Error(`ERR unknown command 'AUTH', with args beginning with: '${user}' '${password}' ` +
      `(${encodeURIComponent(password)})`);
    let saved;
    let logged;
    const clients = [];
    before(() => {
      saved = {redisUrl: options.redisUrl, debug: options.debug, logE: LOG.E, createClient: redisResilient.createClient};
      LOG.E = (e) => { logged.push(e); return e; };
      options.debug = false;
      options.redisUrl = url;
      redisResilient.createClient = () => { const c = new EventEmitter(); clients.push(c); return c; };
    });
    after(() => {
      options.redisUrl = saved.redisUrl;
      options.debug = saved.debug;
      LOG.E = saved.logE;
      redisResilient.createClient = saved.createClient;
    });
    const said = () => logged.map((e) => (e instanceof Error ? `${e.code || ''} ${e.message}` : String(e))).join('\n');
    const shows = (text) => [user, secret, encodeURIComponent(password)].filter((v) => text.includes(v));

    it('the store\'s client logs it with no part of the user or password', () => {
      void require('../../lib/store').createStore(Object.assign({}, options, {store: 'redis', redisUrl: url})).usedNonces;
      assert.strictEqual(clients.length, 1, 'the store part made its client');
      logged = [];
      clients[0].emit('error', echoed());
      const text = said();
      assert.ok(logged.length === 1 && /unknown command 'AUTH'/.test(text), `logged: ${shownOf(text)}`);
      assert.deepStrictEqual(shows(text).map(shownOf), [], shownOf(text));
    });

    it('the job queue logs it with no part of the user or password', () => {
      const jobControl = require('../../lib/job-control');
      const queueEvents = new EventEmitter();
      // (the handlers installed on a stand-in for the queue's events: only its 'error' is emitted)
      jobControl.installJobEventHandlers.call({queueEvents, jobQueue: null});
      logged = [];
      queueEvents.emit('error', echoed());
      const text = said();
      assert.ok(logged.length === 1 && /unknown command 'AUTH'/.test(text), `logged: ${shownOf(text)}`);
      assert.deepStrictEqual(shows(text).map(shownOf), [], shownOf(text));
    });

    // Redis echoes the arguments up to about 128 bytes, so a long password is cut short in the echo; a proxy may cut
    // it anywhere. No 12 characters of it may show.
    it('an echo that cuts a long password short shows no part of it', () => {
      const {withoutCredentials} = require('../../lib/redis-url');
      // (150 characters made at run time, sharing nothing with the user: what shows is the password's own)
      const long = require('crypto').randomBytes(75).toString('hex');
      const longUrl = `redis://${user}:${long}@127.0.0.1:1`;
      const runs = (text) => {
        const found = [];
        for (let i = 0; i + 12 <= long.length; i++) if (text.includes(long.slice(i, i + 12))) found.push(i);
        return found;
      };
      for (const echo of [
        `ERR unknown command 'AUTH', with args beginning with: '${user}' '${long.slice(0, 118)}' `,
        `proxy refused: AUTH ${user} ${long.slice(0, 40)}`,
        `proxy refused: AUTH ${user} ${long.slice(0, 7)}`]) {
        const text = withoutCredentials(echo, longUrl);
        assert.deepStrictEqual(runs(text), [], shownOf(text.split(long.slice(0, 7)).join('<password>')));
        assert.ok(!text.includes(long.slice(0, 7)), 'no 7 leading characters of it either');
      }
    });

    it('a short user or password is cut where it stands alone, never inside another word', () => {
      const {withoutCredentials} = require('../../lib/redis-url');
      const shortUrl = ['redis://', 'default', ':', 'e', '@host:6379'].join('');
      const said = 'Redis connection to host:6379 failed - connect ECONNREFUSED';
      assert.strictEqual(withoutCredentials(said, shortUrl), said);
      assert.strictEqual(withoutCredentials("ERR unknown command 'AUTH', with args beginning with: 'default' 'e' ", shortUrl),
        "ERR unknown command 'AUTH', with args beginning with: …");
      // (alone: between any two characters that are not a letter or a digit; a password made at run time)
      const pw = `q${require('crypto').randomBytes(2).toString('hex')}`;
      const pwUrl = ['redis://', ':', pw, '@host:6379'].join('');
      for (const text of [`proxy refused (${pw})`, `pass=${pw};`, `redis://x:${pw}@h`, `[${pw}]`]) {
        assert.ok(!withoutCredentials(text, pwUrl).includes(pw), `${text.split(pw).join('<pw>')}: ${withoutCredentials(text, pwUrl).split(pw).join('<pw>')}`);
      }
      assert.strictEqual(withoutCredentials(`${pw}x and x${pw}`, pwUrl), `${pw}x and x${pw}`);
    });

    it('a user is cut only where it stands alone, a password wherever six of its first characters stand', () => {
      const {withoutCredentials} = require('../../lib/redis-url');
      const long = require('crypto').randomBytes(12).toString('hex');
      const defaultUrl = ['redis://', 'default', ':', long, '@host:6379'].join('');
      assert.strictEqual(withoutCredentials('the defaults apply', defaultUrl), 'the defaults apply');
      assert.strictEqual(withoutCredentials('proxy refused: AUTH default', defaultUrl), 'proxy refused: AUTH …');
      // (a user of 25 characters made at run time)
      const longUser = `u${require('crypto').randomBytes(12).toString('hex')}`;
      const userUrl = `redis://${longUser}:${long}@host:6379`;
      const cutShort = withoutCredentials(`proxy refused: AUTH ${longUser.slice(0, 10)}`, userUrl);
      assert.ok(cutShort.includes(longUser.slice(0, 10)), 'a user cut short is not taken for the user (it is no secret of its own)');
      assert.ok(!withoutCredentials(`proxy refused: AUTH ${longUser} x`, userUrl).includes(longUser), 'the user alone is cut');
      assert.ok(!withoutCredentials(`proxy refused: AUTH x ${long.slice(0, 8)}`, userUrl).includes(long.slice(0, 8)));
    });

    // Every form the credentials can take in a text is cut.
    describe('every form of the credentials in a text', () => {
      const crypto = require('crypto');
      const hex = (n) => crypto.randomBytes(n).toString('hex').slice(0, n);
      const runsOf = (text, secret) => {
        const found = [];
        for (let i = 0; i + 6 <= secret.length; i++) if (text.includes(secret.slice(i, i + 6))) found.push(i);
        return found;
      };
      // (the forms a text may give it in)
      const wrappings = (s) => [`refused: ${s}.`, JSON.stringify({password: s}), `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '\\"')}'`,
        `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/ /g, '\\x20')}"`];
      const cutIn = (url, secret, label) => {
        const {withoutCredentials} = require('../../lib/redis-url');
        for (const text of wrappings(secret)) {
          const out = withoutCredentials(text, url);
          assert.deepStrictEqual(runsOf(out, secret), [], `${label}: ${out.split(secret).join('<secret>')}`);
        }
      };

      it('every form of a password in a text is cut', () => {
        const {withoutCredentials} = require('../../lib/redis-url');
        // (a)
        const u = `u${hex(11)}`;
        const pw = hex(24);
        const url = `redis://${u}:${pw}@127.0.0.1:1`;
        cutIn(url, `${u} ${pw}`, 'a: the pair');
        cutIn(url, pw, 'a: the password');
        assert.ok(!withoutCredentials(`AUTH ${u} x`, url).includes(u), 'a: the user');
        // (b)
        for (const odd of ['@', ':', '/', ' ', '%', '#', '?', '@:/ %#?']) {
          const b = `${hex(6)}${odd}${hex(12)}`;
          cutIn(`redis://:${encodeURIComponent(b)}@127.0.0.1:1`, b, `b: with ${JSON.stringify(odd)}`);
        }
        // (c)
        const long = hex(200);
        const longUrl = `redis://:${long}@127.0.0.1:1`;
        for (const n of [120, 40, 7]) cutIn(longUrl, long.slice(0, n), `c: its first ${n}`);
        cutIn(longUrl, long.slice(50, 90), 'c: its middle');
        // (d)
        const ds = [`a"${hex(30)}`, `ab c${hex(30)}`, `a\\b${hex(30)}`, `${hex(12)}'${hex(20)}`, `${hex(8)}"${hex(8)}\\${hex(8)} ${hex(8)}`];
        ds.forEach((d, i) => cutIn(`redis://:${encodeURIComponent(d)}@127.0.0.1:1`, d, `d: ${i}`));
      });
    });

    it('what is left of the old shared prefix, when it could not be counted, is said with no part of the user or password', async() => {
      const jobControl = require('../../lib/job-control');
      const refusing = () => ({cmd: () => Promise.reject(echoed()), end: () => {}});
      const warned = [];
      const logW = LOG.W;
      LOG.W = (m) => { warned.push(String(m)); };
      try {
        assert.strictEqual(await jobControl.countLegacy(refusing), false);
      } finally {
        LOG.W = logW;
      }
      const text = warned.join('\n');
      assert.ok(/could not be counted/.test(text), `warned: ${shownOf(text)}`);
      assert.deepStrictEqual(shows(text).map(shownOf), [], shownOf(text));
    });

    it('a client for that count that could not be made is logged with no part of the user or password', async() => {
      const jobControl = require('../../lib/job-control');
      logged = [];
      assert.strictEqual(await jobControl.countLegacy(() => { throw echoed(); }), false);
      const text = said();
      assert.ok(logged.length === 1 && /unknown command 'AUTH'/.test(text), `logged: ${shownOf(text)}`);
      assert.deepStrictEqual(shows(text).map(shownOf), [], shownOf(text));
    });

    // (every error the job queue logs goes through the cut: its calls on Redis -- the worker's run, pause, resume and
    // close, moving a job back, a scheduler's lookup and removal, a job's data written -- run inside BullMQ, so this
    // is a lexical pin: no error is handed to the log as it came)
    it('the job queue logs no error as it came: each goes through the one cut', () => {
      const source = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'job-control.js'), 'utf8').split('\n');
      const raw = source.map((line, i) => [i + 1, line]).filter(([, line]) => /LOG\.E\([A-Za-z_]+\)/.test(line)).map(([n, line]) => `${n}: ${line.trim()}`);
      assert.deepStrictEqual(raw, []);
      const calls = source.map((line, i) => [i + 1, line]).filter(([, line]) => /worker\.(run|pause|resume|close)\(/.test(line) && /catch|LOG\.|queueErrorSaid/.test(line) &&
        !/\.catch\(\(\) => undefined\)/.test(line));
      assert.ok(calls.length >= 5, `found ${calls.length}`);
      const uncut = calls.filter(([, line]) => !/queueErrorSaid/.test(line)).map(([n, line]) => `${n}: ${line.trim()}`);
      assert.deepStrictEqual(uncut, []);
    });
  });
  trees.hooks();
});
