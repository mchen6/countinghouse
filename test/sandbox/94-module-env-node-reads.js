'use strict';
// Under audit and enforce, a variable whose name starts with NODE_, other
// than NODE_ENV (lib/module-permissions.js nodeReads), is never handed to a
// module's worker, declared or not: not a value the --modulePolicy sets for it, not
// the server's own, and not one that reaches the worker's spawn any other
// way. A module that declares one is told so by the validator, and its load
// notes it.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const perms = require('../../lib/module-permissions');

const MODES = ['audit', 'enforce'];
const NAME = 'node-reads';
const TOOL = 'node_reads_packservice_look';
const SVC = 'urn:countinghouse-test:serviceID:packService';
const KEY = 'k';
const PORT = testPort(9906);
const GIVEN = '--no-deprecation';

const tmp = require('../helpers/test-tmp').forFile(['ch-sb94-'], {base: os.tmpdir()});

// (what its worker was given, written as its handlers load, and answered)
const LOOK = `const seen = {nodeOptions: process.env.NODE_OPTIONS == null ? null : String(process.env.NODE_OPTIONS), kept: process.env.SB94_KEPT == null ? null : String(process.env.SB94_KEPT)};
require('fs').writeFileSync('/data/env-seen.json', JSON.stringify(seen));
module.exports = async () => ({output: seen});
`;

function writeModule(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: NAME, version: '1.0.0', license: 'Apache-2.0',
    countinghouse: {permissions: {env: ['NODE_OPTIONS', 'SB94_KEPT']}}}));
  const action = {name: 'look', description: 'answers what its worker was given', input: {schema: '/packService/look/input'}, output: {schema: '/packService/look/output'}};
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: NAME, manufacturer: 'countinghouse-test', modelDescription: NAME,
    serviceList: {[SVC]: {actionList: [action]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    packService: {look: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'look.js'), LOOK);
}

function world(policyEntry) {
  const home = tmp.mkdtemp('ch-sb94-');
  const mods = path.join(home, 'mods');
  const dir = path.join(mods, NAME);
  writeModule(dir);
  const data = path.join(home, 'data');
  const args = ['--workerThread', '--debug', '--debugKey', KEY, '--store', 'local', '--storePath', path.join(home, 'store'),
    '--modulePath', mods, '--moduleDataPath', data, '--loadModule', dir];
  if (policyEntry != null) {
    fs.mkdirSync(path.join(home, 'conf'));
    const policy = path.join(home, 'conf', 'policy.json');
    fs.writeFileSync(policy, JSON.stringify({modules: {[NAME]: policyEntry}}));
    args.push('--modulePolicy', policy);
  }
  const seen = () => JSON.parse(fs.readFileSync(path.join(data, NAME, 'data', 'env-seen.json'), 'utf8'));
  return {home, dir, data, args, seen};
}

const looked = (answer) => (answer != null ? answer.structuredContent : null);

describe('sandbox 94: the variables Node reads at a thread start are never handed to a sandboxed module', () => {
  it('resolveEnv leaves each of them out, a value the policy sets or the server\'s own; NODE_ENV, TZ and the rest stay', () => {
    const reads = ['NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_CHANNEL_SERIALIZATION_MODE', 'NODE_UNIQUE_ID', 'NODE_SB94_LATER'];
    assert.ok(reads.every(perms.nodeReads) && !perms.nodeReads('NODE_ENV') && !perms.nodeReads('XNODE_PATH'), 'the rule');
    const names = reads.concat(['NODE_ENV', 'TZ', 'APP_X']);
    const server = {};
    names.forEach((n) => { server[n] = 's'; });
    assert.deepStrictEqual(perms.resolveEnv(names, {NODE_OPTIONS: 'p', NODE_PATH: 'p', APP_X: 'p'}, server), {NODE_ENV: 's', TZ: 's', APP_X: 'p'});
  });

  it('the spawn\'s filter takes them out of an env, keeps the rest, and leaves the env it was given alone', () => {
    const given = {NODE_OPTIONS: 'x', NODE_EXTRA_CA_CERTS: 'x', NODE_ENV: 'production', APP_X: '1'};
    const kept = perms.withoutNodeReadEnv(given);
    assert.deepStrictEqual(kept, {NODE_ENV: 'production', APP_X: '1'});
    assert.ok(kept !== given && given.NODE_OPTIONS === 'x');
  });

  describe('the validator', () => {
    const {snapshot, restore} = require('../helpers/options-scope');
    let kept = null;
    before(() => {
      kept = snapshot();
      require('../../lib/cli-options').setOptions({workerThread: false});
    });
    after(() => restore(kept));

    it('the validator warns about a declared one, naming it, and the module stays valid', (done) => {
      const dir = path.join(tmp.mkdtemp('ch-sb94-'), NAME);
      writeModule(dir);
      // (its handler a plain one: a validation gives it no /data)
      fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'look.js'), 'module.exports = async () => ({output: {}});\n');
      require('../../lib/module-validator').validateModule(dir, (err, result) => {
        try {
          assert.ifError(err);
          assert.strictEqual(result.ok, true, JSON.stringify(result.problems));
          const said = result.warnings.map((w) => w.message).filter((m) => /NODE_OPTIONS/.test(m));
          assert.strictEqual(said.length, 1, JSON.stringify(result.warnings));
          assert.ok(!result.warnings.some((w) => /SB94_KEPT/.test(w.message)), 'only the name Node reads');
          done();
        } catch (e) { done(e); }
      });
    });
  });

  describe('on a running server', function() {
    this.timeout(120000);
    let server = null;
    afterEach(() => { stopServer(server); server = null; });

    for (const mode of MODES) {
      it(`${mode}: a NODE_OPTIONS the policy sets for the module is not given to its worker, and the load says so`, async () => {
        const w = world({approve: 'as-declared', env: {NODE_OPTIONS: GIVEN, SB94_KEPT: 'yes'}});
        server = await startServer(PORT, ['--moduleSandbox', mode].concat(w.args), {cwd: w.home});
        const got = looked(await mcpCall(PORT, KEY, TOOL, {}));
        assert.ok(got != null && got.kept === 'yes', `the module answered with the policy's other value: ${JSON.stringify(got)}`);
        assert.strictEqual(got.nodeOptions, null);
        assert.ok(/module sandbox: node-reads: env NODE_OPTIONS denied/.test(server.output), 'the load notes it');
      });
    }

    for (const mode of MODES) {
      it(`${mode}: a declared NODE_OPTIONS the policy does not approve is noted at the load too`, async () => {
        // (an entry that lists only the other name)
        const w = world({env: {SB94_KEPT: 'yes'}});
        server = await startServer(PORT, ['--moduleSandbox', mode].concat(w.args), {cwd: w.home});
        const got = looked(await mcpCall(PORT, KEY, TOOL, {}));
        assert.ok(got != null && got.kept === 'yes' && got.nodeOptions === null, `the module answered: ${JSON.stringify(got)}`);
        assert.ok(/module sandbox: node-reads: env NODE_OPTIONS denied/.test(server.output), 'the load notes it');
      });
    }

    for (const mode of MODES) {
      it(`${mode}: the server's own NODE_OPTIONS is not given to a module that declares the name`, async () => {
        // (enforce: the policy approves the names and sets no value)
        const w = world(mode === 'enforce' ? {approve: 'as-declared'} : null);
        server = await startServer(PORT, ['--moduleSandbox', mode].concat(w.args), {cwd: w.home, env: {NODE_OPTIONS: GIVEN, SB94_KEPT: 'yes'}});
        const got = looked(await mcpCall(PORT, KEY, TOOL, {}));
        assert.ok(got != null && got.kept === 'yes', `the module answered with the server's other value: ${JSON.stringify(got)}`);
        assert.strictEqual(got.nodeOptions, null);
      });
    }
  });

  // The second layer: a name that reaches the spawn past resolveEnv is
  // dropped there too.
  describe('at the spawn', function() {
    this.timeout(60000);
    const options = require('../../lib/cli-options');
    const LOG = require('../../lib/logger');
    const validators = require('../../lib/validator-pool');
    const ModuleManager = require('../../lib/module-manager');
    const {snapshot, restore} = require('../helpers/options-scope');
    let kept = null;
    let resolveEnv = null;
    before(() => {
      LOG.createLogger();
      kept = snapshot();
      resolveEnv = perms.resolveEnv;
    });
    afterEach(() => {
      perms.resolveEnv = resolveEnv;
      restore(kept);
    });
    after(() => {
      perms.resolveEnv = resolveEnv;
      restore(kept);
      validators.closeShared();
    });

    for (const mode of MODES) {
      it(`${mode}: a NODE_OPTIONS in the worker's env is dropped as it spawns`, async () => {
        const w = world(null);
        let asked = 0;
        perms.resolveEnv = () => { asked += 1; return {NODE_OPTIONS: GIVEN, SB94_KEPT: 'yes'}; };
        options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: w.data, modulePolicy: null});
        const mm = new ModuleManager();
        mm.on('purgedevice', (m, reason, done) => done());
        try {
          const err = await new Promise((resolve) => mm.loadModuleByWorker(w.dir, NAME, '1.0.0', (e) => resolve(e)));
          assert.ifError(err);
          assert.ok(asked > 0 && mm.modules[NAME] != null, 'loaded, with the env given past resolveEnv');
          assert.deepStrictEqual(w.seen(), {nodeOptions: null, kept: 'yes'});
        } finally {
          if (mm.modules[NAME] != null) await new Promise((resolve) => mm.unloadModuleExternal(NAME, () => resolve(), 'unload'));
          mm.supervisor.clear(NAME);
        }
      });
    }

    for (const mode of MODES) {
      it(`${mode}: a NODE_OPTIONS in a validation's worker env is dropped as it spawns`, async () => {
        const w = world(null);
        // (its handler fails its load if its worker was given NODE_OPTIONS, or not SB94_KEPT)
        fs.writeFileSync(path.join(w.dir, 'handlers', 'packService', 'look.js'), `if (process.env.NODE_OPTIONS != null) throw new Error('sb94: NODE_OPTIONS given');
if (process.env.SB94_KEPT !== 'yes') throw new Error('sb94: SB94_KEPT not given');
module.exports = async () => ({output: {}});
`);
        let asked = 0;
        perms.resolveEnv = () => { asked += 1; return {NODE_OPTIONS: GIVEN, SB94_KEPT: 'yes'}; };
        options.setOptions({workerThread: true, moduleSandbox: mode, moduleDataPath: w.data, modulePolicy: null});
        const result = await new Promise((resolve, reject) => new ModuleManager().validateModuleSandboxed(w.dir, 20000, (err, r) => (err != null ? reject(err) : resolve(r))));
        assert.ok(asked > 0, 'the env was given past resolveEnv');
        assert.ok(result != null && result.ok === true, JSON.stringify(result != null ? result.problems : result));
      });
    }
  });

  tmp.hooks();
});
