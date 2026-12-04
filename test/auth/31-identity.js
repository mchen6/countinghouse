// R2-1 Task 1: every user has an opaque id, the same across all modules on
// this server -- "u_" + 22 characters of base64url(HMAC-SHA256(secret,
// source)) -- where the source is the auth entry's optional stable `id`
// field, else its API key, domain-separated. The secret lives in
// <moduleDataPath>/.identity-secret (0600, never followed through a link) or
// COUNTINGHOUSE_IDENTITY_SECRET (the same 64 hex characters). An operator
// maps an id back to a user with POST /identity-lookup or the
// countinghouse_lookup_identity tool, admin only, and never gets the key.
const assert  = require('assert');
const crypto  = require('crypto');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');
const {spawn, spawnSync} = require('child_process');
const request = require('supertest');
const {ROOT, startServer, stopServer} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const waitForReady = require('../helpers/wait-for-ready');

const LIB   = path.join(ROOT, 'lib');
const hex   = (n) => crypto.randomBytes(n).toString('hex');
const ADMIN = `k${hex(12)}`;
const ALICE = `k${hex(12)}`;
const BOB   = `k${hex(12)}`;
const CAROL = `k${hex(12)}`;
const DAVE  = `k${hex(12)}`;   // an entry with no userName
const ID_SHAPE = /^u_[A-Za-z0-9_-]{22}$/;

// identity.idFor, computed in a child process with the given secret, so a
// secret change is a fresh process and nothing is cached across cases.
function idIn(secret, entry, apiKey) {
  const script = `
    const identity = require(${JSON.stringify(path.join(LIB, 'identity'))});
    identity.init({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}}).then(() => {
      process.stdout.write('ID ' + identity.idFor(${JSON.stringify(entry)}, ${JSON.stringify(apiKey)}) + '\\n');
    }, (e) => { process.stderr.write(e.message); process.exit(1); });`;
  const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000,
    env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: secret})});
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('ID '));
  assert.ok(line != null, `no id: ${r.stdout} ${r.stderr}`);
  return line.slice(3);
}

// A server start that is expected to end on its own: its exit code and output.
function startAndWait(args, env) {
  return new Promise((resolve) => {
    // (its own process group, killed whole on a timeout: nothing it spawned outlives the test)
    const group = process.platform !== 'win32';
    const p = spawn(process.execPath, [path.join(ROOT, 'framework.js'), '--bindAddr', '127.0.0.1'].concat(args),
      {cwd: ROOT, env: Object.assign({}, process.env, env || {}), stdio: ['ignore', 'pipe', 'pipe'], detached: group});
    let output = '';
    p.stdout.on('data', (c) => { output += c.toString(); });
    p.stderr.on('data', (c) => { output += c.toString(); });
    const timer = setTimeout(() => {
      try { if (group) process.kill(-p.pid, 'SIGKILL'); else p.kill('SIGKILL'); } catch (e) { p.kill('SIGKILL'); }
      resolve({code: 'timeout', output});
    }, 20000);
    p.on('exit', (code) => { clearTimeout(timer); resolve({code, output}); });
  });
}

const noKeys = (text, where) => [ADMIN, ALICE, BOB, CAROL, DAVE].forEach((k) => assert.ok(!text.includes(k), `${where} holds a key: ${text.slice(0, 300)}`));

describe('auth 31: the opaque per-user id, its secret, and the operator\'s lookup', function() {
  this.timeout(120000);
  const S1 = hex(32);
  const S2 = hex(32);

  describe('idFor', () => {
    it('(a) is stable for a key, differs between keys, is u_ + 22 characters, and changes with the secret', () => {
      const a1 = idIn(S1, null, ALICE);
      assert.match(a1, ID_SHAPE);
      assert.strictEqual(idIn(S1, null, ALICE), a1);
      assert.notStrictEqual(idIn(S1, null, BOB), a1);
      assert.notStrictEqual(idIn(S2, null, ALICE), a1);
    });

    it('(b) an entry with a stable id keeps it when its key changes; one without does not', () => {
      assert.strictEqual(idIn(S1, {id: 'alice'}, ALICE), idIn(S1, {id: 'alice'}, BOB));
      assert.notStrictEqual(idIn(S1, null, ALICE), idIn(S1, null, BOB));
    });

    it('(c) an id equal to another entry\'s key does not yield that entry\'s id', () => {
      assert.notStrictEqual(idIn(S1, {id: ALICE}, BOB), idIn(S1, null, ALICE));
    });
  });

  describe('with the file provider', () => {
    const PORT = testPort(9646);
    const URL  = `http://127.0.0.1:${PORT}`;
    let base = null;
    let authPath = null;
    let store = null;
    let server = null;
    let secret = null;
    const config = (extra) => Object.assign({
      [ADMIN]: {userName: 'admin', devices: ['*'], admin: true},
      [ALICE]: {userName: 'alice', devices: [], id: 'alice'},
      [BOB]:   {userName: 'bob', devices: []},
      [DAVE]:  {devices: []}
    }, extra || {});
    const lookup = (key, id) => request(URL).post('/identity-lookup').set('X-CH-Key', key).send({id});
    const tool = (key, id) => request(URL).post('/mcp').set('X-CH-Key', key).set('Accept', 'application/json, text/event-stream')
      .send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'countinghouse_lookup_identity', arguments: {id}}});

    before(async () => {
      base = fs.mkdtempSync(path.join(os.homedir(), '.ch-identity-'));
      authPath = path.join(base, 'auth.json');
      store = path.join(base, 'store');
      fs.writeFileSync(authPath, JSON.stringify(config()), {mode: 0o600});
      server = await startServer(PORT, ['--workerThread', '--authoringTools', '--authProvider', 'file', '--authConfigPath', authPath,
        '--moduleDataPath', store]);
      secret = fs.readFileSync(path.join(store, '.identity-secret'), 'utf8').trim();
    });
    after(() => {
      stopServer(server);
      if (base != null) fs.rmSync(base, {recursive: true, force: true});
    });

    it('(e) the secret file is created on first start, 64 hex characters, mode 0600', () => {
      assert.match(secret, /^[0-9a-f]{64}$/);
      assert.strictEqual(fs.statSync(path.join(store, '.identity-secret')).mode & 0o777, 0o600);
    });

    it('(f) POST /identity-lookup: an admin gets {id, userName, isAdmin}, a non-admin 403, an unknown id IDENTITY_NOT_FOUND, never a key', async () => {
      const aliceId = idIn(secret, {id: 'alice'}, ALICE);
      const bobId = idIn(secret, null, BOB);
      const r = await lookup(ADMIN, aliceId);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.deepStrictEqual(r.body, {id: aliceId, userName: 'alice', isAdmin: false});
      const rb = await lookup(ADMIN, bobId);
      assert.deepStrictEqual(rb.body, {id: bobId, userName: 'bob', isAdmin: false});
      const ra = await lookup(ADMIN, idIn(secret, null, ADMIN));
      assert.strictEqual(ra.body.isAdmin, true);
      const denied = await lookup(ALICE, aliceId);
      assert.strictEqual(denied.status, 403, JSON.stringify(denied.body));
      const unknown = await lookup(ADMIN, `u_${crypto.randomBytes(17).toString('base64url').slice(0, 22)}`);
      assert.notStrictEqual(unknown.status, 200);
      assert.strictEqual(unknown.body.code, 'IDENTITY_NOT_FOUND', JSON.stringify(unknown.body));
      // An entry with no userName: null, never the key standing in for it.
      const rd = await lookup(ADMIN, idIn(secret, null, DAVE));
      assert.strictEqual(rd.status, 200, JSON.stringify(rd.body));
      assert.deepStrictEqual(rd.body, {id: idIn(secret, null, DAVE), userName: null, isAdmin: false});
      [r, rb, ra, denied, unknown, rd].forEach((x) => noKeys(JSON.stringify(x.body), 'a lookup answer'));
    });

    it('(g) countinghouse_lookup_identity does the same, admin only', async () => {
      const aliceId = idIn(secret, {id: 'alice'}, ALICE);
      const r = await tool(ADMIN, aliceId);
      assert.strictEqual(r.body.result && r.body.result.isError, false, JSON.stringify(r.body));
      assert.deepStrictEqual(r.body.result.structuredContent, {id: aliceId, userName: 'alice', isAdmin: false});
      const denied = await tool(ALICE, aliceId);
      assert.ok((denied.body.result != null && denied.body.result.isError === true) || denied.body.error != null, JSON.stringify(denied.body));
      const unknown = await tool(ADMIN, `u_${crypto.randomBytes(17).toString('base64url').slice(0, 22)}`);
      assert.strictEqual(unknown.body.result.isError, true);
      assert.match(JSON.stringify(unknown.body), /IDENTITY_NOT_FOUND/);
      const rd = await tool(ADMIN, idIn(secret, null, DAVE));
      assert.strictEqual(rd.body.result && rd.body.result.isError, false, JSON.stringify(rd.body));
      assert.strictEqual(rd.body.result.structuredContent.userName, null);
      [r, denied, unknown, rd].forEach((x) => noKeys(JSON.stringify(x.body), 'a tool answer'));
    });

    it('(i) after POST /reload-auth adds an entry, its id resolves', async () => {
      const carolId = idIn(secret, null, CAROL);
      assert.strictEqual((await lookup(ADMIN, carolId)).body.code, 'IDENTITY_NOT_FOUND');
      fs.writeFileSync(authPath, JSON.stringify(config({[CAROL]: {userName: 'carol', devices: []}})), {mode: 0o600});
      const reloaded = await request(URL).post('/reload-auth').set('X-CH-Key', ADMIN).send({});
      assert.strictEqual(reloaded.status, 200, JSON.stringify(reloaded.body));
      const r = await lookup(ADMIN, carolId);
      assert.deepStrictEqual(r.body, {id: carolId, userName: 'carol', isAdmin: false});
    });
  });

  describe('a start that is refused', () => {
    const PORT = testPort(9647);
    let base = null;
    beforeEach(() => { base = fs.mkdtempSync(path.join(os.homedir(), '.ch-identity-refused-')); });
    afterEach(() => { if (base != null) fs.rmSync(base, {recursive: true, force: true}); base = null; });
    const args = (authPath, store) => ['--workerThread', '--authProvider', 'file', '--authConfigPath', authPath, '--moduleDataPath', store, '--port', String(PORT)];

    it('(d) a file config with a duplicate id exits 2, naming the entry positions and no key', async () => {
      const keys = [ADMIN, ALICE, BOB, CAROL, `k${hex(12)}`];
      const cfg = {};
      keys.forEach((k, i) => { cfg[k] = {userName: `u${i + 1}`, devices: [], admin: i === 0}; });
      cfg[keys[1]].id = 'dup';
      cfg[keys[4]].id = 'dup';
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify(cfg), {mode: 0o600});
      const r = await startAndWait(args(authPath, path.join(base, 'store')));
      assert.strictEqual(r.code, 2, r.output.slice(-600));
      assert.match(r.output, /entries 2 and 5 share id/);
      keys.forEach((k) => assert.ok(!r.output.includes(k), 'a key in the output'));
    });

    it('(e) a group-readable secret file refuses startup', async () => {
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}), {mode: 0o600});
      const store = path.join(base, 'store');
      fs.mkdirSync(store, {recursive: true});
      fs.writeFileSync(path.join(store, '.identity-secret'), hex(32), {mode: 0o644});
      const r = await startAndWait(args(authPath, store));
      assert.strictEqual(r.code, 2, r.output.slice(-600));
      assert.match(r.output, /identity-secret/);
    });

    it('(e) a symlinked secret file refuses startup', async () => {
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}), {mode: 0o600});
      const store = path.join(base, 'store');
      fs.mkdirSync(store, {recursive: true});
      const real = path.join(base, 'real-secret');
      fs.writeFileSync(real, hex(32), {mode: 0o600});
      fs.symlinkSync(real, path.join(store, '.identity-secret'));
      const r = await startAndWait(args(authPath, store));
      assert.strictEqual(r.code, 2, r.output.slice(-600));
      assert.match(r.output, /identity-secret/);
    });

    it('(e) COUNTINGHOUSE_IDENTITY_SECRET that is not 64 hex characters refuses startup, without echoing it', async () => {
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}), {mode: 0o600});
      for (const bad of ['not-hex-at-all', hex(16), `${hex(32)}00`]) {
        const r = await startAndWait(args(authPath, path.join(base, 'store')), {COUNTINGHOUSE_IDENTITY_SECRET: bad});
        assert.strictEqual(r.code, 2, r.output.slice(-600));
        assert.match(r.output, /COUNTINGHOUSE_IDENTITY_SECRET/);
        assert.match(r.output, /64 hex/);
        assert.ok(!r.output.includes(bad), 'the value was echoed');
      }
    });

    it('(e) a secret file and a variable that differ refuse startup, naming the conflict and neither value', async () => {
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}}), {mode: 0o600});
      const store = path.join(base, 'store');
      fs.mkdirSync(store, {recursive: true});
      const fileSecret = hex(32);
      const envSecret = hex(32);
      fs.writeFileSync(path.join(store, '.identity-secret'), fileSecret, {mode: 0o600});
      const r = await startAndWait(args(authPath, store), {COUNTINGHOUSE_IDENTITY_SECRET: envSecret});
      assert.strictEqual(r.code, 2, r.output.slice(-600));
      assert.match(r.output, /identity-secret/);
      assert.match(r.output, /COUNTINGHOUSE_IDENTITY_SECRET/);
      assert.ok(!r.output.includes(fileSecret) && !r.output.includes(envSecret), 'a secret was echoed');
    });
  });

  describe('(e) COUNTINGHOUSE_IDENTITY_SECRET overrides the file', () => {
    const PORT = testPort(9648);
    const SECRET = hex(32);
    let base = null;
    let proc = null;
    before(async () => {
      base = fs.mkdtempSync(path.join(os.homedir(), '.ch-identity-env-'));
      const authPath = path.join(base, 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({[ADMIN]: {userName: 'admin', devices: ['*'], admin: true}, [ALICE]: {userName: 'alice', devices: []}}), {mode: 0o600});
      proc = spawn(process.execPath, [path.join(ROOT, 'framework.js'), '--bindAddr', '127.0.0.1', '--port', String(PORT), '--workerThread',
        '--authProvider', 'file', '--authConfigPath', authPath, '--moduleDataPath', path.join(base, 'store')],
      {cwd: ROOT, env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: SECRET}), stdio: ['ignore', 'pipe', 'pipe'], detached: true});
      proc.output = '';
      proc.stdout.on('data', (c) => { proc.output += c.toString(); });
      await new Promise((resolve, reject) => waitForReady(proc, (err) => (err ? reject(err) : resolve())));
    });
    after(() => {
      stopServer(proc);
      if (base != null) fs.rmSync(base, {recursive: true, force: true});
    });

    it('ids come from the variable, and no secret file is written', async () => {
      const aliceId = idIn(SECRET, null, ALICE);
      const r = await request(`http://127.0.0.1:${PORT}`).post('/identity-lookup').set('X-CH-Key', ADMIN).send({id: aliceId});
      assert.deepStrictEqual(r.body, {id: aliceId, userName: 'alice', isAdmin: false});
      assert.ok(!fs.existsSync(path.join(base, 'store', '.identity-secret')), 'a secret file was written although the variable is set');
    });
  });

  describe('the index is built before the server serves, and refuses duplicates', () => {
    it('a provider whose entries() fails at startup refuses the start with exit 2', async function() {
      let sqlite3 = null;
      try { sqlite3 = require('sqlite3'); } catch (e) { sqlite3 = null; }
      if (sqlite3 == null) this.skip();
      const base = fs.mkdtempSync(path.join(os.homedir(), '.ch-identity-badidx-'));
      try {
        const dbPath = path.join(base, 'auth.db');
        // not a database (owner-only, so the start reaches entries(): a loose
        // store is refused before it, for its mode)
        fs.writeFileSync(dbPath, crypto.randomBytes(4096), {mode: 0o600});
        const r = await startAndWait(['--workerThread', '--authProvider', 'sqlite', '--authConfigPath', dbPath,
          '--moduleDataPath', path.join(base, 'store'), '--port', String(testPort(9647))]);
        assert.strictEqual(r.code, 2, r.output.slice(-600));
        assert.match(r.output, /identity|id index/);
      } finally {
        fs.rmSync(base, {recursive: true, force: true});
      }
    });

    // (a provider failing in a way no built-in one does today, made by
    // test/fixtures/auth-provider-preload.js: the start's answer to a failed
    // build, exit 2 and its line, never a start that ends 0 serving nothing)
    for (const [kind, why] of [['never', 'the auth provider did not list its entries within 90 s'],
      ['notalist', 'the auth provider answered, but not with a list of entries'], ['throws', null]]) {
      it(`a provider at startup that ${kind === 'never' ? 'never answers' : kind === 'notalist' ? 'answers with no list' : 'answers with an entry that can\'t be read'} refuses the start with exit 2 and its line`, async () => {
        const base = require('../helpers/test-tmp').mkdtemp('ch-auth-31p-');
        try {
          const auth = path.join(base, 'auth.json');
          fs.writeFileSync(auth, '{}', {mode: 0o600});
          const r = await startAndWait(['--no-workerThread', '--store', 'local', '--storePath', path.join(base, 'store'), '--modulePath', path.join(base, 'modules'),
            '--moduleDataPath', path.join(base, 'md'), '--authConfigPath', auth, '--port', String(testPort(9647))],
          {NODE_OPTIONS: `--require ${JSON.stringify(path.join(ROOT, 'test', 'fixtures', 'auth-provider-preload.js'))}`, CH_TEST_PROVIDER: kind});
          assert.strictEqual(r.code, 2, r.output.slice(-1500));
          const line = r.output.split('\n').find((l) => l.startsWith('identity: the id index could not be built'));
          if (why != null) assert.strictEqual(line, `identity: the id index could not be built from --authProvider file: ${why}`, r.output.slice(-1500));
          // (the reason is the engine's own TypeError text: neither of the other two)
          else {
            assert.ok(line != null && line.startsWith('identity: the id index could not be built from --authProvider file: '), r.output.slice(-1500));
            assert.ok(!line.includes('not with a list') && !line.includes('did not list its entries'), line);
          }
          assert.ok(!/^Error: /m.test(r.output), r.output.slice(-1500));
        } finally {
          require('../helpers/test-tmp').remove(base);
        }
      });
    }

    it('two entries yielding the same id make the rebuild fail, naming positions and no key', () => {
      const k1 = `k${hex(12)}`;
      const k2 = `k${hex(12)}`;
      const script = `
        const identity = require(${JSON.stringify(path.join(LIB, 'identity'))});
        identity.init({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}}).then(() => {
          const provider = {entries: (cb) => cb(null, [{apiKey: ${JSON.stringify(k1)}, userName: 'one', id: 'same'},
                                                     {apiKey: ${JSON.stringify(k2)}, userName: 'two', id: 'same'}])};
          return identity.rebuild(provider).then(() => process.stdout.write('OUT resolved\\n'),
            (e) => process.stdout.write('OUT rejected ' + e.message + '\\n'));
        });`;
      const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000,
        env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: hex(32)})});
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT '));
      assert.ok(line != null, `no output: ${r.stdout} ${r.stderr}`);
      assert.match(line, /^OUT rejected /);
      assert.match(line, /entries 1 and 2/);
      assert.ok(!line.includes(k1) && !line.includes(k2), `a key in the error: ${line}`);
    });
  });

  // B-meter-keys (2): a job's owner is stored by id, so its key must be in
  // the index first: know() refills on a miss (a user added since, with its
  // stable id), remembers a key no provider lists for this process, and a
  // remembered key survives a rebuild
  describe('know(): a key made known before its id is stored', () => {
    it('a miss refills from the provider (the stable id); with a provider, a key it doesn\'t list is refused; with none (--debug), remembered across a rebuild', () => {
      const listed = `k${hex(12)}`;
      const unlisted = `k${hex(12)}`;
      const script = `
        const identity = require(${JSON.stringify(path.join(LIB, 'identity'))});
        identity.initSync({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}});
        let entries = [];
        let asked = 0;
        const provider = {entries: (cb) => { asked++; cb(null, entries); }};
        (async () => {
          entries = [{apiKey: ${JSON.stringify(listed)}, userName: 'late', id: 'late-stable'}];
          const a = await identity.know(${JSON.stringify(listed)}, () => provider);
          const again = await identity.know(${JSON.stringify(listed)}, () => provider);
          const refused = await identity.know(${JSON.stringify(unlisted)}, () => provider).then(() => 'resolved', (e) => e.code);
          const b = await identity.know(${JSON.stringify(unlisted)}, () => null);
          await identity.rebuild(provider);
          const out = {a, stable: identity.idFor({id: 'late-stable'}, 'x'), again, asked, refused,
            b, bKey: identity.idFor(null, ${JSON.stringify(unlisted)}), bKept: identity.lookup(b) != null && identity.lookup(b).apiKey === ${JSON.stringify(unlisted)}};
          const failing = {entries: (cb) => cb(new Error('down'))};
          out.down = await identity.know('k-new-' + Date.now(), () => failing).then(() => 'resolved', () => 'rejected');
          process.stdout.write('OUT ' + JSON.stringify(out) + '\\n');
        })();`;
      const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 20000,
        env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: hex(32)})});
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT '));
      assert.ok(line != null, `no output: ${r.stdout} ${r.stderr}`);
      const out = JSON.parse(line.slice(4));
      assert.strictEqual(out.a, out.stable, 'the stable id, from the refill');
      assert.strictEqual(out.again, out.a);
      assert.strictEqual(out.asked, 3, 'one refill per new key, then the rebuild');
      assert.strictEqual(out.refused, 'IDENTITY_NOT_LISTED', 'a provider that authenticated a key it does not list: refused, never a key-based id a later refill would orphan');
      assert.strictEqual(out.b, out.bKey, 'no provider (--debug): its key-based id');
      assert.strictEqual(out.bKept, true, 'remembered across the rebuild');
      assert.strictEqual(out.down, 'rejected', 'a provider that fails: refused, never a key-based id a later refill would orphan');
    });
  });

  // #518's high round: rebuilds by generation, the refill a miss waits for,
  // the --debug set's LRU, and the single-identity profile under --debug
  describe('the index under refills (#518\'s high, M1, L3, L4 b)', () => {
    const run = (body) => {
      const script = `
        const identity = require(${JSON.stringify(path.join(LIB, 'identity'))});
        identity.initSync({moduleDataPath: ${JSON.stringify(path.join(os.tmpdir(), 'ch-identity-unused'))}});
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        (async () => { const out = await (async () => { ${body} })(); process.stdout.write('OUT ' + JSON.stringify(out) + '\\n'); })();`;
      const r = spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 30000,
        env: Object.assign({}, process.env, {COUNTINGHOUSE_IDENTITY_SECRET: hex(32)})});
      const line = (r.stdout || '').split('\n').find((l) => l.startsWith('OUT '));
      assert.ok(line != null, `no output: ${r.stdout} ${r.stderr}`);
      return JSON.parse(line.slice(4));
    };

    it('a slow rebuild that started first never drops a key a later refill added', () => {
      const out = run(`
        const old = {entries: (cb) => setTimeout(() => cb(null, [{apiKey: 'k-a', userName: 'a'}]), 300)};
        const now = {entries: (cb) => cb(null, [{apiKey: 'k-a', userName: 'a'}, {apiKey: 'k-b', userName: 'b'}])};
        const slow = identity.rebuild(old);
        await sleep(20);
        const b = await identity.know('k-b', () => now);
        await slow;
        return {b, kept: identity.lookup(b) != null};`);
      assert.strictEqual(out.kept, true, 'the slow, older read did not drop the newer key');
    });

    it('a miss inside the throttle waits for a refill that asks the provider after it, never one from before', () => {
      const out = run(`
        // (the throttle's wait passes at once: an injected clock, no real 5 s)
        identity.stateForTests().setClock({now: () => Date.now(), setTimeout: (fn, ms) => (ms <= 5000 ? setImmediate(fn) : setTimeout(fn, ms))});
        let list = [{apiKey: 'k-a', userName: 'a'}];
        let reads = 0;
        const p = {entries: (cb) => { reads++; cb(null, list.slice()); }};
        await identity.freshRefill(p);
        // (the key is listed only now, inside the window)
        list = list.concat([{apiKey: 'k-late', userName: 'late'}]);
        const late = await identity.know('k-late', () => p);
        return {late: late != null && identity.lookup(late) != null, reads};`);
      assert.deepStrictEqual(out, {late: true, reads: 2});
    });

    it('a provider that never answers is refused at the deadline, and the refills after it still run', () => {
      const out = run(`
        // (the deadline passes at once: an injected clock)
        identity.stateForTests().setClock({now: () => Date.now(), setTimeout: (fn, ms) => setImmediate(fn)});
        const hung = {entries: () => {}};
        const good = {entries: (cb) => cb(null, [{apiKey: 'k-good', userName: 'g'}])};
        const first = await identity.know('k-x', () => hung).then(() => 'resolved', (e) => e.code);
        const next = await identity.know('k-good', () => good).then((id) => identity.lookup(id) != null, (e) => e.code);
        return {first, next};`);
      assert.deepStrictEqual(out, {first: 'IDENTITY_REFILL_TIMEOUT', next: true});
    });

    // (a provider that answers later -- sqlite, couchdb -- answers outside the
    // rebuild's promise: a throw there, or an answer that is no list, is the
    // rebuild's failure, never an uncaught exception that leaves it pending,
    // which a start waits on: before, the start ended 0, serving nothing)
    // (no answer at all -- cb(null), cb(null, null) -- is no list either: an
    // empty index taken for one would give every stable id's user a key-derived
    // id; no built-in provider answers so. An answer a newer read has already
    // replaced is dropped whatever it holds, as it always was)
    it('an answer given later that is not a list, or none, or that throws while it is read, fails the rebuild; one given twice counts once; a stale one is dropped', () => {
      const out = run(`
        const later = (list) => ({entries: (cb) => setImmediate(() => cb(null, list))});
        const failed = (p) => identity.rebuild(p).then(() => 'resolved', (e) => [e.code, e.message]);
        const notList = await failed(later({not: 'a list'}));
        const none = await failed({entries: (cb) => setImmediate(() => cb(null))});
        const nullList = await failed(later(null));
        // (an id with no text: String() of it throws, a TypeError)
        const throws = await identity.rebuild(later([{apiKey: 'k-t', userName: 't', id: Object.create(null)}])).then(() => 'resolved', (e) => e.name);
        const twice = {entries: (cb) => setImmediate(() => { cb(null, [{apiKey: 'k-1', userName: 'one'}]); cb(new Error('a second answer')); })};
        const once = await failed(twice);
        const kept = identity.lookup(identity.idForKey('k-1')) != null;
        let answerOld = null;
        const old = failed({entries: (cb) => { answerOld = cb; }});
        await identity.rebuild(later([{apiKey: 'k-new', userName: 'new'}]));
        answerOld(null, {not: 'a list'});
        const stale = await old;
        return {notList, none, nullList, throws, once, kept, stale};`);
      const NOT_A_LIST = ['IDENTITY_ENTRIES_INVALID', 'the auth provider answered, but not with a list of entries'];
      assert.deepStrictEqual(out, {notList: NOT_A_LIST, none: NOT_A_LIST, nullList: NOT_A_LIST, throws: 'TypeError', once: 'resolved', kept: true, stale: 'resolved'});
    });

    // (a start's build has a deadline of its own, above couchdb's own bound on
    // its list, so a provider answering within that is never cut short; its
    // timer goes with the build whichever way it ends, so a start that built
    // its index waits on nothing of it)
    it('a start\'s build: a provider that never answers is refused at the deadline; one that answers, or fails, leaves no timer behind', () => {
      const {BUILD_DEADLINE_MS} = require('../../lib/identity');
      const {LIST_MS} = require('../../lib/couchdb-adapter/couchdb-auth-provider');
      assert.ok(BUILD_DEADLINE_MS > LIST_MS, `${BUILD_DEADLINE_MS} > ${LIST_MS}`);
      const hung = run(`
        // (the deadline passes at once: an injected clock; its handle is a
        // real Timeout, which the global clearTimeout cancels)
        identity.stateForTests().setClock({now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, 0)});
        return identity.rebuildBounded({entries: () => {}}).then(() => 'resolved', (e) => [e.code, e.message]);`);
      assert.deepStrictEqual(hung, ['IDENTITY_BUILD_TIMEOUT', 'the auth provider did not list its entries within 90 s']);
      // (the real clock: a timer left would hold the child 90 s, past run()'s 30 s)
      const done = run(`
        const ok = await identity.rebuildBounded({entries: (cb) => setImmediate(() => cb(null, [{apiKey: 'k-a', userName: 'a'}]))}).then(() => 'resolved', (e) => e.message);
        const failed = await identity.rebuildBounded({entries: (cb) => setImmediate(() => cb(new Error('the store is down')))}).then(() => 'resolved', (e) => e.message);
        return {ok, failed};`);
      assert.deepStrictEqual(done, {ok: 'resolved', failed: 'the store is down'});
    });

    it('a key remembered under --debug keeps its id once a provider lists it under a stable one: its jobs are not orphaned', () => {
      const out = run(`
        let list = [];
        const p = {entries: (cb) => cb(null, list.slice())};
        const kept = await identity.know('k-later', () => p, {rememberUnlisted: true});
        list = [{apiKey: 'k-later', userName: 'l', id: 'later-stable'}];
        await identity.rebuild(p);
        return {old: identity.lookup(kept) != null, now: identity.idForKey('k-later') === identity.idFor({id: 'later-stable'}, 'x')};`);
      assert.deepStrictEqual(out, {old: true, now: true});
    });

    it('--debug\'s remembered keys: a key used again is kept, the one used longest ago goes', function() {
      this.timeout(60000);
      const out = run(`
        const max = identity.REMEMBERED_MAX;
        const first = await identity.know('k-0', () => null);
        const second = await identity.know('k-1', () => null);
        for (let i = 2; i < max; i++) await identity.know('k-' + i, () => null);
        await identity.know('k-0', () => null);
        await identity.know('k-over', () => null);
        return {first: identity.lookup(first) != null, second: identity.lookup(second) != null, text: identity.OWNER_LOST_WITHOUT_PROVIDER};`);
      assert.deepStrictEqual([out.first, out.second], [true, false], 'used again, kept; untouched, evicted');
      assert.match(out.text, /more than 1024 keys/);
    });

    it('rememberUnlisted (--debug\'s single-identity profile): a key the provider does not list is remembered, never refused', () => {
      const out = run(`
        const one = {entries: (cb) => cb(null, [{apiKey: 'the-one', userName: 'local'}])};
        const other = await identity.know('another-key', () => one, {rememberUnlisted: true}).then((id) => identity.lookup(id) != null, (e) => e.code);
        return {other};`);
      assert.strictEqual(out.other, true);
    });
  });

  describe('(h) sqlite: a stable id per user', () => {
    let sqlite3 = null;
    try { sqlite3 = require('sqlite3'); } catch (e) { sqlite3 = null; }
    const CLI = path.join(ROOT, 'bin', 'countinghouse-auth-sqlite.js');
    let base = null;
    before(function() {
      if (sqlite3 == null) this.skip();
      base = fs.mkdtempSync(path.join(os.homedir(), '.ch-identity-sqlite-'));
    });
    after(() => { if (base != null) fs.rmSync(base, {recursive: true, force: true}); });
    // (a key goes on stdin: test/helpers/auth-cli.js)
    const cli = (dbPath, cmdArgs) => { const k = require('../helpers/auth-cli').keyed(cmdArgs); return spawnSync(process.execPath, [CLI, '--dbPath', dbPath].concat(k.args), {encoding: 'utf8', timeout: 20000, input: k.input}); };
    const columns = (dbPath) => new Promise((resolve, reject) => {
      const db = new sqlite3.Database(dbPath);
      db.all('PRAGMA table_info(users)', (err, rows) => { db.close(); return err ? reject(err) : resolve(rows.map((r) => r.name)); });
    });

    it('set-id stores an id; a duplicate fails without naming a key', async () => {
      const dbPath = path.join(base, 'auth.db');
      assert.strictEqual(cli(dbPath, ['add-user', ALICE, 'alice']).status, 0);
      assert.strictEqual(cli(dbPath, ['add-user', BOB, 'bob']).status, 0);
      const ok = cli(dbPath, ['set-id', ALICE, 'alice']);
      assert.strictEqual(ok.status, 0, ok.stderr);
      const dup = cli(dbPath, ['set-id', BOB, 'alice']);
      assert.notStrictEqual(dup.status, 0, 'a duplicate id was accepted');
      assert.ok(!dup.stderr.includes(ALICE) && !dup.stderr.includes(BOB), `a key in the error: ${dup.stderr}`);
      assert.ok((await columns(dbPath)).includes('id'));
    });

    it('a stable id resolves on the first call after a start: the index is built before the server listens', async () => {
      const dbPath = path.join(base, 'first.db');
      assert.strictEqual(cli(dbPath, ['add-user', ADMIN, 'admin']).status, 0);
      assert.strictEqual(cli(dbPath, ['set-admin', ADMIN, 'true']).status, 0);
      assert.strictEqual(cli(dbPath, ['add-user', CAROL, 'carol']).status, 0);
      assert.strictEqual(cli(dbPath, ['set-id', CAROL, 'carol']).status, 0);
      const store = path.join(base, 'first-store');
      const server = await startServer(testPort(9649), ['--workerThread', '--authProvider', 'sqlite', '--authConfigPath', dbPath, '--moduleDataPath', store]);
      try {
        const secret = fs.readFileSync(path.join(store, '.identity-secret'), 'utf8').trim();
        const carolId = idIn(secret, {id: 'carol'}, CAROL);
        const r = await request(`http://127.0.0.1:${testPort(9649)}`).post('/identity-lookup').set('X-CH-Key', ADMIN).send({id: carolId});
        assert.deepStrictEqual(r.body, {id: carolId, userName: 'carol', isAdmin: false});
      } finally {
        stopServer(server);
      }
    });

    it('an existing database without the column is migrated on open', async () => {
      const dbPath = path.join(base, 'old.db');
      await new Promise((resolve, reject) => {
        const db = new sqlite3.Database(dbPath);
        db.serialize(() => {
          db.run('CREATE TABLE users (apiKey TEXT PRIMARY KEY, userName TEXT, admin INTEGER DEFAULT 0)');
          db.run('CREATE TABLE user_devices (apiKey TEXT NOT NULL, deviceID TEXT NOT NULL, PRIMARY KEY (apiKey, deviceID))');
          // (owner-only once made, as the CLI and the provider use a store: it holds keys)
          db.run('INSERT INTO users (apiKey, userName, admin) VALUES (?, ?, 0)', [CAROL, 'carol'], (err) => db.close(() => { if (err) return reject(err); fs.chmodSync(dbPath, 0o600); return resolve(); }));
        });
      });
      assert.ok(!(await columns(dbPath)).includes('id'));
      const r = cli(dbPath, ['set-id', CAROL, 'carol']);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok((await columns(dbPath)).includes('id'));
    });
  });
});
