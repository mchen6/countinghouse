// M4a Task 3 (#413 section 7.3; the reload's review, items 3, 4 and 5),
// server-free: the module form's reload on #423's unit machinery, driven
// through a stand-in module manager that uses the real hold
// (ModuleManager.prototype.holdDiscovery and its notes) and records the
// order of registrations and of the unit's pass.
// 3. a rollback's put-back modules have registered before the unit's pass;
// 4. only the new instance's registration counts: one the old version makes
//    during the drain (a supervised restart, say) never lets the unit end;
// 5. the hold covers only what the reload itself starts: a kept module
//    (same version) is never held.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
require('../../lib/logger').createLogger();

const SVC = (s) => `urn:countinghouse-test:serviceID:${s}`;
function writeModule(dir, {name, version, role, calls}) {
  fs.mkdirSync(path.join(dir, 'handlers', 'svc'), {recursive: true});
  const ch = {};
  if (role != null) ch.role = role;
  if (calls != null) ch.calls = calls;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name, version, countinghouse: ch}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: name.replace(/^@[^/]+\//, ''), manufacturer: 't', modelDescription: name,
    serviceList: {[SVC('svc')]: {actionList: [{name: 'run', description: `run of ${name}`, input: {schema: '/svc/run/input'}, output: {schema: '/svc/run/output'}}]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({svc: {run: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'svc', 'run.js'), 'module.exports = async () => ({output: {}});\n');
  return dir;
}

describe('stdio 43: the module form\'s reload on the unit machinery (M4a items 3, 4, 5)', () => {
  const cli = require('../../lib/cli-options');
  const ModuleManager = require('../../lib/module-manager');
  const WorkerMessage = require('../../lib/worker-message');
  let mip = null;
  let root = null;
  let store = null;
  const at = (name, v) => path.join(store, ...name.split('/'), v);
  // many fixture modules written at once: past mocha's 2 s on a slow
  // Windows runner (#425's run), so a bound of its own
  before(function() {
    this.timeout(60000);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-stdio-43-'));
    store = path.join(root, 'module-store');
    for (const v of ['1.0.0', '2.0.0']) {
      writeModule(at('@t/ch-step-p', v), {name: '@t/ch-step-p', version: v, role: 'part'});
      writeModule(at('@t/ch-pack-s', v), {name: '@t/ch-pack-s', version: v, role: 'scenario', calls: ['ch-step-p/svc.run', 'ch-step-k/svc.run']});
    }
    writeModule(at('@t/ch-step-k', '1.0.0'), {name: '@t/ch-step-k', version: '1.0.0', role: 'part'});
    // 3.0.0: the scenario adds two parts, a and b (the medium review's
    // finding 1), and b calls the part being switched (finding 5)
    writeModule(at('@t/ch-step-p', '3.0.0'), {name: '@t/ch-step-p', version: '3.0.0', role: 'part'});
    writeModule(at('@t/ch-step-a', '1.0.0'), {name: '@t/ch-step-a', version: '1.0.0', role: 'part'});
    writeModule(at('@t/ch-step-b', '1.0.0'), {name: '@t/ch-step-b', version: '1.0.0', role: 'part', calls: ['ch-step-p/svc.run']});
    writeModule(at('@t/ch-pack-s', '3.0.0'), {name: '@t/ch-pack-s', version: '3.0.0', role: 'scenario',
      calls: ['ch-step-a/svc.run', 'ch-step-b/svc.run', 'ch-step-p/svc.run', 'ch-step-k/svc.run']});
    cli.setOptions({workerThread: true, modulesRoot: [store], requestTimeout: 5000});
    mip = require('../../lib/modules-in-place');
  });
  after(() => {
    cli.setOptions({workerThread: false});
    fs.rmSync(root, {recursive: true, force: true});
  });

  // log: the order things happen in; failVersion: a version whose spawn fails
  // unloadDuring: {name, when: 'drain' | 'spawn' | 'registration' | 'after'
  // (once its switch is done) | 'unload' (a restarting one's unload)}: an
  // operator unload (POST /unload-module: a generation of its own, the module
  // off the map) in that window of the module's switch
  // supervised: a stand-in supervisor (records by name: state, modulePath,
  // version), as the real one's recorded/status read them (#397)
  // waits: 'name@version' starts that wait for a folder (MODULE_START_WAITING),
  // filled by a row once its modules are loaded; onWait(name, record, mm): called
  // as the supervisor takes such a start's record, before its caller hears;
  // waitCode: the code such a start answers (MODULE_POLICY_UNUSABLE: one that
  // waits for the --modulePolicy file to be usable)
  function runtime({failVersion = null, staleDuringDrain = null, failName = '@t/ch-pack-s', unloadDuring = null, supervised = false, onWait = null,
    waitCode = 'MODULE_START_WAITING'} = {}) {
    const log = [];
    const waits = new Set();
    const supervisor = !supervised ? null : {records: {},
      recorded(n) { const r = this.records[n]; return r == null ? null : {modulePath: r.modulePath, version: r.version}; },
      status(n) { const r = this.records[n]; return r == null ? null : {state: r.state, lastReason: null, exits: [], nextRestartAt: null}; },
      isCurrent(n, r) { return this.records[n] === r; }, clear(n) { delete this.records[n]; }};
    const mm = Object.assign(Object.create(ModuleManager.prototype), {modules: {}, unlisted: new Set(), startScenarios: [], startPlan: null,
      supervisor, generations: {}, packsInPlace: null});
    // (what the real one keeps listed of a restarting module: not modelled)
    if (supervised) mm.keepRetainedForReload = () => {};
    // (the supervisor's giving up, as it queues a self-unload: recorded)
    // (the supervisor's giving up, as it queues a self-unload: what the real
    // givenUp captures for its stillGivenUp, the record and the generation)
    const givenUps = [];
    if (supervised) mm.givenUp = (name, code) => { givenUps.push({name, code, record: supervisor.records[name], gen: mm.generations[name]}); log.push(`givenUp ${name} ${code}`); };
    const instance = (name, version, p) => {
      // a worker proxy: the drain reads its queue
      const wm = Object.create(WorkerMessage.prototype);
      return Object.assign(wm, {hostModuleName: name, packageInfo: {name, version}, deviceList: {[`d-${name}`]: {}}, msgQueue: {}, modulePath: p});
    };
    const operatorUnload = (name) => { log.push(`operator unload ${name}`); mm.nextGeneration(name); delete mm.modules[name]; };
    const unloadsIn = (name, when) => unloadDuring != null && unloadDuring.name === name && unloadDuring.when === when && !log.includes(`operator unload ${name}`);
    // switching: a reload's switch spawning it (loadModuleByWorker), the only
    // spawn an unloadDuring 'spawn' or 'registration' acts in
    // (loadModuleFromPath's fifth argument is its options: only the stub's
    // own loadModuleByWorker passes true)
    const spawn = (p, name, version, cb, how) => {
      const switching = how === true;
      // the unload-then-load branch's load (loadOne: options, not true)
      const branchLoad = how != null && how !== true && how.generation != null;
      if (version === failVersion && name === failName) {
        // (as loadModuleByWorker: the record cleared before the spawn that failed)
        if (supervisor != null) supervisor.clear(name);
        return setImmediate(() => cb(Object.assign(new Error('no spawn'), {code: 'LOAD_MODULE_FAIL'})));
      }
      if (supervisor != null && waits.has(`${name}@${version}`)) {
        // (as the real settle: the supervisor's record of the start that
        // waits, its own from then on, handed to the caller as a third
        // argument -- lib/module-manager.js startWaiting)
        const record = {state: 'restarting', modulePath: p, version};
        supervisor.records[name] = record;
        log.push(`waiting ${name}@${version}`);
        if (onWait != null) onWait(name, record, mm);
        return setImmediate(() => cb(Object.assign(new Error(`${name} could not start yet`), {code: waitCode}), undefined, record));
      }
      log.push(`held ${name}: ${mm.isHeld(name)}`);
      // (the branch's load: the operator's unload lands before this load puts
      // the module in the map, so it finds nothing to unload)
      if (branchLoad && unloadsIn(name, 'load')) operatorUnload(name);
      const wm = instance(name, version, p);
      mm.modules[name] = wm;
      // (as the real loadModuleByWorker: a fresh supervisor record and, for a
      // load that takes no generation, a moved one)
      if (supervisor != null) {
        supervisor.records[name] = {state: 'running', modulePath: p, version};
        if (!switching && !branchLoad) mm.nextGeneration(name);
      }
      log.push(`loaded ${name}@${version}`);
      mm.unitLoaded(name);
      if (switching && unloadsIn(name, 'spawn')) operatorUnload(name);
      setImmediate(() => cb(null, wm));
      // its registration, a little later (its devices from then on)
      const late = switching && unloadDuring != null && unloadDuring.name === name && unloadDuring.when === 'registration';
      if (late) wm.deviceList = {};
      setTimeout(() => {
        if (late && unloadsIn(name, 'registration')) return operatorUnload(name);
        if (late) wm.deviceList = {[`d-${name}`]: {}};
        log.push(`registered ${name}@${version}`);
        mm.unitRegistration(name);
        if (switching && unloadsIn(name, 'after')) operatorUnload(name);
      }, 30);
    };
    mm.loadModuleFromPath = spawn;
    // the real one's contract (lib/module-manager.js): a reload's generation,
    // held through the spawn; one moved meanwhile answers MODULE_LOAD_SUPERSEDED
    const SUPERSEDED = (name) => Object.assign(new Error(`${name}: superseded`), {code: 'MODULE_LOAD_SUPERSEDED'});
    mm.loadModuleByWorker = (p, name, version, cb, {generation = null} = {}) => {
      if (generation != null && mm.generations[name] !== generation) return cb(SUPERSEDED(name));
      delete mm.modules[name];
      spawn(p, name, version, (err, d, waiting) => cb(err == null && generation != null && mm.generations[name] !== generation ? SUPERSEDED(name) : err, undefined, waiting), true);
    };
    mm.unloadModuleExternal = (name, cb, why) => {
      log.push(`unloaded ${name}`);
      delete mm.modules[name];
      // (the real one clears the supervisor's record and, outside a reload's
      // switch, moves the generation: lib/module-manager.js)
      if (supervisor != null) { supervisor.clear(name); if (why !== 'reload') mm.nextGeneration(name); }
      if (unloadsIn(name, 'unload')) operatorUnload(name);
      cb(null);
    };
    const dm = {
      verificationPass: (only) => log.push(`own pass ${[...only].join(',')}`),
      verifyModules: (names) => log.push(`unit pass ${[...names].sort().join(',')}`),
      // the drain asks the broker what the old version owes; the stale note
      // comes in then, as a restart of the old version would
      peerChannelBroker: {openInvokesTo: (old) => {
        if (staleDuringDrain != null && old.hostModuleName === staleDuringDrain) { log.push(`stale ${staleDuringDrain}`); mm.unitRegistration(staleDuringDrain); }
        if (unloadsIn(old.hostModuleName, 'drain') && mm.modules[old.hostModuleName] === old) operatorUnload(old.hostModuleName);
        return 0;
      }}
    };
    return {mm, dm, log, givenUps, waits};
  }
  const loadBoth = async (mm, dm, v) => {
    const r = await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-s', dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', v), '@t/ch-step-p': at('@t/ch-step-p', v), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    assert.ok(r.modules.includes('@t/ch-step-k'));
  };
  const reloadTo = (mm, dm, v) => mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
    dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', v), '@t/ch-step-p': at('@t/ch-step-p', v), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);

  const reloadTo3 = (mm, dm) => mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
    dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '3.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '3.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0'),
      '@t/ch-step-a': at('@t/ch-step-a', '1.0.0'), '@t/ch-step-b': at('@t/ch-step-b', '1.0.0')}}, dm);

  // the medium review of M4a
  it('finding 1: a reload whose first addition fails leaves no addition hidden', async () => {
    const visibility = require('../../lib/module-visibility');
    const {mm, dm} = runtime({failVersion: '1.0.0', failName: '@t/ch-step-b'});
    visibility.configure({moduleOf: () => null, isGone: (n) => mm.modules[n] == null});
    await loadBoth(mm, dm, '1.0.0');
    await assert.rejects(reloadTo3(mm, dm));
    assert.deepStrictEqual(visibility.hiddenOf(['@t/ch-step-a', '@t/ch-step-b']), []);
    visibility.resetForTests();
  });

  it('finding 5: an addition that calls a module the reload switches is verified after that switch', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    log.length = 0;
    await reloadTo3(mm, dm);
    const switched = log.indexOf('registered @t/ch-step-p@3.0.0');
    const ownB = log.findIndex((l) => l.startsWith('own pass') && l.includes('@t/ch-step-b'));
    const ownA = log.findIndex((l) => l.startsWith('own pass') && l.includes('@t/ch-step-a'));
    assert.ok(switched >= 0 && ownB > switched, log.join('\n'));
    assert.ok(ownA >= 0 && ownA < switched, 'an addition calling nothing switched is verified at once');
  });

  describe('finding 3: a load sets the allowance of the modules it brings in only', () => {
    const credentials = require('../../lib/remote/credentials');
    let saved = null;
    const ORIGIN = 'https://api.example.com';
    // a binding: its slot, and the endpoint and tools the key was given for
    const bind = (slot, origin = ORIGIN) => ({slot: slot, url: `${origin}/mcp/`, headers: {}, tools: ['run']});
    before(() => {
      saved = credentials.snapshot();
      const file = path.join(root, 'allow.json');
      fs.writeFileSync(file, JSON.stringify({version: 2, modules: {'@t/ch-step-k': {[ORIGIN]: {K: bind('COUNTINGHOUSE_CREDENTIAL_1')}, 'https://api.other.com': {K2: bind('COUNTINGHOUSE_CREDENTIAL_2', 'https://api.other.com')}}}}));
      credentials.configure(file);
    });
    after(() => credentials.restore(saved));

    it('an already-loaded module keeps its allowance whatever a later load\'s credentials name', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      const before = credentials.moduleEntry('@t/ch-step-k');
      // a part as a top-level unit: it lists no tool of its own
      writeModule(at('@t/ch-pack-z', '1.0.0'), {name: '@t/ch-pack-z', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-z', dirs: {'@t/ch-pack-z': at('@t/ch-pack-z', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-k': {[ORIGIN]: {K: bind('COUNTINGHOUSE_CREDENTIAL_1')}}}}, dm);
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-k'), before, 'not narrowed to the later message\'s subset');
    });

    it('an unload puts back the binding the start\'s file gave (finding 2)', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      await mip.unloadPack(mm, {type: 'unload', name: '@t/ch-pack-s'});
      const e = credentials.moduleEntry('@t/ch-step-k');
      assert.ok(e != null && e.get(ORIGIN).get('K').slot === 'COUNTINGHOUSE_CREDENTIAL_1', 'the start\'s binding stays for the next load');
    });
  });

  // #427's high review
  it('high 5: a load whose module entered the map and then failed takes it out again; nothing stays hidden', async () => {
    const visibility = require('../../lib/module-visibility');
    const {mm, dm} = runtime();
    visibility.configure({moduleOf: () => null, isGone: (n) => mm.modules[n] == null});
    const spawn = mm.loadModuleFromPath;
    mm.loadModuleFromPath = (p, name, version, cb, opts) => {
      if (name === '@t/ch-step-p') { mm.modules[name] = {packageInfo: {name, version}, deviceList: {}}; return setImmediate(() => cb(new Error('registered, then failed'))); }
      return spawn(p, name, version, cb, opts);
    };
    await assert.rejects(loadBoth(mm, dm, '1.0.0'));
    assert.strictEqual(mm.modules['@t/ch-step-p'], undefined, 'rolled back');
    assert.deepStrictEqual(visibility.hiddenOf(['@t/ch-step-p', '@t/ch-pack-s', '@t/ch-step-k']), []);
    visibility.resetForTests();
  });

  it('high 3: a switched module with nothing to switch back to makes the failure uncertain, not all-or-none', async () => {
    const {mm, dm} = runtime({failVersion: '2.0.0'});
    await loadBoth(mm, dm, '1.0.0');
    // the record no longer names p, and the loaded module says no path
    mm.packsInPlace.get('@t/ch-pack-s').modules.delete('@t/ch-step-p');
    delete mm.modules['@t/ch-step-p'].modulePath;
    await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_MODULE_UNCERTAIN');
  });

  it('a switched module with no record entry is switched back to the loaded module\'s own path and version (medium 6)', async () => {
    const {mm, dm, log} = runtime({failVersion: '2.0.0'});
    await loadBoth(mm, dm, '1.0.0');
    mm.packsInPlace.get('@t/ch-pack-s').modules.delete('@t/ch-step-p');
    await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code !== 'CONTROL_MODULE_UNCERTAIN');
    assert.ok(log.includes('registered @t/ch-step-p@1.0.0'), log.join('\n'));
    assert.strictEqual(mm.modules['@t/ch-step-p'].packageInfo.version, '1.0.0');
  });

  describe('high 7: a reload\'s credentials are authoritative for every module it names', () => {
    const credentials = require('../../lib/remote/credentials');
    let saved = null;
    const ORIGIN = 'https://api.example.com';
    // a binding: its slot, and the endpoint and tools the key was given for
    const bind = (slot, origin = ORIGIN) => ({slot: slot, url: `${origin}/mcp/`, headers: {}, tools: ['run']});
    const entryFor = (slot) => ({[ORIGIN]: {K: bind(slot)}});
    before(() => {
      saved = credentials.snapshot();
      const file = path.join(root, 'allow7.json');
      fs.writeFileSync(file, JSON.stringify({version: 2, modules: {'@t/ch-step-p': entryFor('COUNTINGHOUSE_CREDENTIAL_1'),
        '@t/ch-step-k': Object.assign(entryFor('COUNTINGHOUSE_CREDENTIAL_2'), {'https://api.other.com': {K2: bind('COUNTINGHOUSE_CREDENTIAL_3', 'https://api.other.com')}})}}));
      credentials.configure(file);
    });
    after(() => credentials.restore(saved));

    it('a switched module named with no credentials loses its allowance (a revoke); a kept one too, and its remote is registered again', async () => {
      const {mm, dm} = runtime();
      const reregistered = [];
      mm.reRegisterRemotes = (name) => reregistered.push(name);
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-s', dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-p': entryFor('COUNTINGHOUSE_CREDENTIAL_1'), '@t/ch-step-k': entryFor('COUNTINGHOUSE_CREDENTIAL_2')}}, dm);
      await reloadTo(mm, dm, '2.0.0');
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-p'), undefined, 'revoked with the switch');
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-k'), undefined, 'revoked, though kept');
      assert.deepStrictEqual(reregistered, ['@t/ch-step-k'], 'the kept module\'s remote takes it now');
    });

    it('medium 2: a module-form load is authoritative for what it brings in: absent credentials, none', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-p'), undefined, 'the start bound p, but the load named none for it');
    });

    it('medium 3: a module another unnamed unit holds changes its credentials only with every holder named', async () => {
      const {mm, dm} = runtime();
      mm.reRegisterRemotes = () => {};
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
      await assert.rejects(mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'], dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '2.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-k': entryFor('COUNTINGHOUSE_CREDENTIAL_2')}}, dm), (e) => e.code === 'CONTROL_FAILED' && /every loaded module that holds it/.test(e.message));
      assert.strictEqual(mm.modules['@t/ch-pack-s'].packageInfo.version, '1.0.0', 'nothing changed');
    });

    it('medium 5: a reload that fails before its unit is held changes no allowance', async () => {
      const {mm, dm} = runtime();
      mm.reRegisterRemotes = () => {};
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-s', dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-p': entryFor('COUNTINGHOUSE_CREDENTIAL_1'), '@t/ch-step-k': entryFor('COUNTINGHOUSE_CREDENTIAL_2')}}, dm);
      mm.holdDiscovery = () => { throw new Error('bookkeeping'); };
      await assert.rejects(reloadTo(mm, dm, '2.0.0'));
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-k').get(ORIGIN).get('K').slot, 'COUNTINGHOUSE_CREDENTIAL_2');
    });

    it('medium 8: the same credentials in another order are no change: the kept module\'s remote is not rebuilt', async () => {
      const {mm, dm} = runtime();
      const reregistered = [];
      mm.reRegisterRemotes = (n) => reregistered.push(n);
      const ab = {[ORIGIN]: {K: bind('COUNTINGHOUSE_CREDENTIAL_2')}, 'https://api.other.com': {K2: bind('COUNTINGHOUSE_CREDENTIAL_3', 'https://api.other.com')}};
      const ba = {'https://api.other.com': {K2: bind('COUNTINGHOUSE_CREDENTIAL_3', 'https://api.other.com')}, [ORIGIN]: {K: bind('COUNTINGHOUSE_CREDENTIAL_2')}};
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-s', dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-k': ab}}, dm);
      await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'], dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '2.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-k': ba}}, dm);
      assert.deepStrictEqual(reregistered, []);
    });

    it('a kept module given credentials takes them', async () => {
      const {mm, dm} = runtime();
      mm.reRegisterRemotes = () => {};
      await loadBoth(mm, dm, '1.0.0');
      credentials.dropModule('@t/ch-step-k');
      credentials.setModule('@t/ch-step-k', new Map());
      await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'], dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '2.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')},
        credentials: {'@t/ch-step-k': entryFor('COUNTINGHOUSE_CREDENTIAL_2')}}, dm);
      assert.strictEqual(credentials.moduleEntry('@t/ch-step-k').get(ORIGIN).get('K').slot, 'COUNTINGHOUSE_CREDENTIAL_2');
    });
  });

  it('high 1: a reload\'s notice outside a shared runtime goes under its first name', async () => {
    const notices = require('../../lib/notices');
    notices.resetForTests();
    const control = require('../../lib/module-control').createModuleControl({mm: {}, dm: {}, toolsOf: async () => [], shared: () => false,
      packs: {reloadPack: async () => ({modules: []}), loadPack: async () => ({modules: []}), unloadPack: async () => ({modules: []})}});
    await control.reload({type: 'reload', names: ['@t/a', '@t/b'], dirs: {'@t/a': '/x/a', '@t/b': '/x/b'}, notice: 'a and b upgraded'});
    assert.deepStrictEqual(notices.take('@t/a'), ['a and b upgraded']);
    assert.deepStrictEqual(notices.take('@t/b'), ['a and b upgraded'], 'under each name (medium 10)');
  });

  // (a module is named by the directory it runs from: one at the same version from another directory -- an own module
  // rebuilt into a new tree -- is switched as one at another version is; the same directory is kept)
  it('a module at the same version from another directory is switched; the record names the new one', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    const rebuilt = writeModule(path.join(store, 'rebuilt', 'ch-pack-s'), {name: '@t/ch-pack-s', version: '1.0.0', role: 'scenario', calls: ['ch-step-p/svc.run', 'ch-step-k/svc.run']});
    const real = fs.realpathSync.native(rebuilt);
    log.length = 0;
    await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': rebuilt, '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    assert.ok(log.includes('held @t/ch-pack-s: true'), log.join('\n'));
    assert.strictEqual(mm.modules['@t/ch-pack-s'].modulePath, real);
    assert.strictEqual(mm.packsInPlace.get('@t/ch-pack-s').modules.get('@t/ch-pack-s').path, real);
    assert.ok(!log.some((l) => l.startsWith('held @t/ch-step-p') || l.startsWith('held @t/ch-step-k')), 'the same directory, kept');
  });

  it('a module another unnamed unit holds is kept where it runs, though the reload names it from another directory', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
    await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    const moved = writeModule(path.join(store, 'moved', 'ch-step-k'), {name: '@t/ch-step-k', version: '1.0.0', role: 'part'});
    const before = mm.modules['@t/ch-step-k'].modulePath;
    log.length = 0;
    await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': moved}}, dm);
    assert.strictEqual(mm.modules['@t/ch-step-k'].modulePath, before, 'kept where it runs');
    assert.ok(!log.some((l) => l.startsWith('held ')), log.join('\n'));
    assert.strictEqual(mm.packsInPlace.get('@t/ch-pack-s').modules.get('@t/ch-step-k').path, before, 'recorded where it runs, not where it was asked');
  });

  // (the directory it was spawned from, as kept, never resolved again: a link repointed since at a rebuilt tree is
  // another directory; a spelling other than its real path switches it once, which is harmless)
  // (directory links: not on Windows, as stdio 38's)
  (process.platform === 'win32' ? it.skip : it)('a module spawned through a link later repointed at a rebuilt tree is switched', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    const b1 = writeModule(path.join(store, 'builds', 'b1', 'ch-pack-s'), {name: '@t/ch-pack-s', version: '1.0.0', role: 'scenario', calls: ['ch-step-p/svc.run', 'ch-step-k/svc.run']});
    const b2 = writeModule(path.join(store, 'builds', 'b2', 'ch-pack-s'), {name: '@t/ch-pack-s', version: '1.0.0', role: 'scenario', calls: ['ch-step-p/svc.run', 'ch-step-k/svc.run']});
    const current = path.join(store, 'builds', 'current');
    fs.symlinkSync(b1, current, 'dir');
    // (it runs from the link's spelling, as a module loaded outside modules-in-place could)
    mm.modules['@t/ch-pack-s'].modulePath = current;
    fs.unlinkSync(current);
    fs.symlinkSync(b2, current, 'dir');
    log.length = 0;
    await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': current, '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    assert.ok(log.includes('held @t/ch-pack-s: true'), log.join('\n'));
    assert.strictEqual(mm.modules['@t/ch-pack-s'].modulePath, fs.realpathSync.native(b2));
  });

  (process.platform === 'win32' ? it.skip : it)('a module spawned through a link repointed since, switched, then the reload fails: nothing to go back to, uncertain, never what the link reaches now', async () => {
    const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-pack-s'});
    await loadBoth(mm, dm, '1.0.0');
    const P = '@t/ch-step-p';
    const c1 = writeModule(path.join(store, 'pbuilds', 'c1', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
    const c2 = writeModule(path.join(store, 'pbuilds', 'c2', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
    const link = path.join(store, 'pbuilds', 'current');
    fs.symlinkSync(c1, link, 'dir');
    mm.modules[P].modulePath = link;
    fs.unlinkSync(link);
    fs.symlinkSync(c2, link, 'dir');
    log.length = 0;
    await assert.rejects(mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), [P]: link, '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm), (e) => e.code === 'CONTROL_MODULE_UNCERTAIN' && e.message.includes(P));
    assert.strictEqual(log.filter((l) => l === `loaded ${P}@1.0.0`).length, 1, `switched once, never loaded again through the link: ${log.join('; ')}`);
  });

  it('a kept module running from a real directory outside the roots is recorded with nothing to go back to, never there nor at the directory asked', async () => {
    const {mm, dm} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
    await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    const outside = writeModule(path.join(root, 'outside-k', 'ch-step-k'), {name: '@t/ch-step-k', version: '1.0.0', role: 'part'});
    mm.modules['@t/ch-step-k'].modulePath = fs.realpathSync.native(outside);
    await reloadTo(mm, dm, '1.0.0');
    assert.strictEqual(mm.packsInPlace.get('@t/ch-pack-s').modules.get('@t/ch-step-k').path, null);
  });

  it('a module recorded with nothing to go back to: a later failed switch of it leaves it uncertain, never loads it from the directory asked', async () => {
    const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-step-k'});
    await loadBoth(mm, dm, '1.0.0');
    writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
    await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
    const outside = writeModule(path.join(root, 'outside-k2', 'ch-step-k'), {name: '@t/ch-step-k', version: '1.0.0', role: 'part'});
    mm.modules['@t/ch-step-k'].modulePath = fs.realpathSync.native(outside);
    await reloadTo(mm, dm, '1.0.0');
    await mip.unloadPack(mm, {type: 'unload', name: '@t/ch-pack-y'});
    writeModule(at('@t/ch-step-k', '2.0.0'), {name: '@t/ch-step-k', version: '2.0.0', role: 'part'});
    log.length = 0;
    await assert.rejects(mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': at('@t/ch-step-k', '2.0.0')}}, dm),
    (e) => e.code === 'CONTROL_MODULE_UNCERTAIN');
    assert.ok(!log.includes('loaded @t/ch-step-k@1.0.0'), `never loaded back from the directory asked: ${log.join('; ')}`);
  });

  it('a module these units don\'t hold, running outside any, is kept where it runs, though the reload names another directory', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    mm.packsInPlace.get('@t/ch-pack-s').modules.delete('@t/ch-step-k');
    const before = mm.modules['@t/ch-step-k'].modulePath;
    const moved = writeModule(path.join(store, 'moved-o', 'ch-step-k'), {name: '@t/ch-step-k', version: '1.0.0', role: 'part'});
    log.length = 0;
    await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), '@t/ch-step-p': at('@t/ch-step-p', '1.0.0'), '@t/ch-step-k': moved}}, dm);
    assert.ok(!log.some((l) => l.startsWith('held @t/ch-step-k')), log.join('\n'));
    assert.strictEqual(mm.modules['@t/ch-step-k'].modulePath, before);
    assert.strictEqual(mm.packsInPlace.get('@t/ch-pack-s').modules.get('@t/ch-step-k').path, before, 'recorded where it runs');
  });

  it('5: the hold covers what the reload switches, never a kept module', async () => {
    const {mm, dm, log} = runtime();
    await loadBoth(mm, dm, '1.0.0');
    log.length = 0;
    await reloadTo(mm, dm, '2.0.0');
    assert.ok(log.includes('held @t/ch-step-p: true') && log.includes('held @t/ch-pack-s: true'), log.join('\n'));
    assert.ok(!log.some((l) => l.startsWith('held @t/ch-step-k')), 'the kept module is not spawned again');
    assert.strictEqual(mm.isHeld('@t/ch-step-k'), false);
    assert.ok(log.includes('unit pass @t/ch-pack-s,@t/ch-step-p'), log.join('\n'));
  });

  it('3: a rollback\'s put-back modules have registered before the unit\'s pass', async () => {
    const {mm, dm, log} = runtime({failVersion: '2.0.0'});
    await loadBoth(mm, dm, '1.0.0');
    log.length = 0;
    await assert.rejects(reloadTo(mm, dm, '2.0.0'));
    const putBack = log.lastIndexOf('registered @t/ch-step-p@1.0.0');
    const pass = log.findIndex((l) => l.startsWith('unit pass'));
    assert.ok(putBack >= 0 && pass > putBack, log.join('\n'));
  });

  it('4: a registration the old version makes during the drain does not count; the unit waits for the new instance\'s', async () => {
    const {mm, dm, log} = runtime({staleDuringDrain: '@t/ch-step-p'});
    await loadBoth(mm, dm, '1.0.0');
    log.length = 0;
    await reloadTo(mm, dm, '2.0.0');
    const stale = log.indexOf('stale @t/ch-step-p');
    const fresh = log.indexOf('registered @t/ch-step-p@2.0.0');
    const pass = log.findIndex((l) => l.startsWith('unit pass'));
    assert.ok(stale >= 0 && fresh > stale && pass > fresh, log.join('\n'));
  });

  // the back-sweep's group 3 and the Reviewer's high review of #441 (3, 4,
  // 6): the reload's generation is taken before the drain and held through
  // the spawn and the registration, so an operator action on the module in
  // any of the three windows stands the switch down, and the rollback never
  // brings that module back over it
  // the high review of #442, 1: a module left to a later operator action
  // makes the reload uncertain (never a plain all-or-none failure), naming it
  const leftToOperator = (e) => e.code === 'CONTROL_MODULE_UNCERTAIN' && /@t\/ch-step-p was left to a later operator action/.test(e.message);

  for (const when of ['drain', 'spawn', 'registration']) {
    it(`an operator unload during the switch's ${when} fails the reload, and nothing brings that module back`, async () => {
      const {mm, dm, log} = runtime({unloadDuring: {name: '@t/ch-step-p', when}});
      await loadBoth(mm, dm, '1.0.0');
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), leftToOperator);
      const at = log.indexOf('operator unload @t/ch-step-p');
      assert.ok(at >= 0, log.join('\n'));
      assert.ok(!log.slice(at + 1).some((l) => /^held @t\/ch-step-p/.test(l)), `no spawn of ch-step-p after the unload:\n${log.join('\n')}`);
      assert.strictEqual(mm.modules['@t/ch-step-p'], undefined, 'it stays unloaded');
      // the unit's record no longer says what runs: a reload of it is refused
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_MODULE_UNCERTAIN' && /left to a later operator action; nothing of it is reloaded until countinghouse restarts$/.test(e.message));
    });
  }

  it('the real loadModuleByWorker holds a reload\'s generation: a moved one is MODULE_LOAD_SUPERSEDED before and after the spawn', async () => {
    const mm = Object.assign(Object.create(ModuleManager.prototype), {modules: {}, generations: {}, spawnsPending: {}, supervisor: null, endedDevices: {}});
    const spawned = [];
    mm.spawnModuleWorker = (p, name, version, settle, current) => spawned.push({settle, current});
    const load = (gen) => new Promise((resolve) => mm.loadModuleByWorker('/x', 'ch-step-x', '2.0.0', (err) => resolve(err), {generation: gen}));
    const gen = mm.nextGeneration('ch-step-x');
    mm.nextGeneration('ch-step-x');   // an unload before the spawn
    assert.strictEqual((await load(gen)).code, 'MODULE_LOAD_SUPERSEDED');
    assert.strictEqual(spawned.length, 0, 'no worker spawned');
    const gen2 = mm.nextGeneration('ch-step-x');
    const pending = load(gen2);
    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].current(), true, 'the spawn holds the reload\'s own generation');
    mm.nextGeneration('ch-step-x');   // an unload during the spawn
    assert.strictEqual(spawned[0].current(), false);
    spawned[0].settle(null);
    assert.strictEqual((await pending).code, 'MODULE_LOAD_SUPERSEDED');
  });

  // the medium on the rebuilt #441, 1: an operator action on a module whose
  // switch had finished is not undone when a later step fails
  it('an operator unload after a module\'s switch finished, then a later switch fails: the rollback puts the rest back and leaves that module', async () => {
    const {mm, dm, log} = runtime({failVersion: '2.0.0', unloadDuring: {name: '@t/ch-step-p', when: 'after'}});
    await loadBoth(mm, dm, '1.0.0');
    log.length = 0;
    await assert.rejects(reloadTo(mm, dm, '2.0.0'), leftToOperator);
    const at = log.indexOf('operator unload @t/ch-step-p');
    assert.ok(at >= 0, log.join('\n'));
    assert.ok(!log.slice(at + 1).some((l) => /^held @t\/ch-step-p/.test(l)), `no spawn of ch-step-p after the unload:\n${log.join('\n')}`);
    assert.strictEqual(mm.modules['@t/ch-step-p'], undefined, 'it stays unloaded');
    assert.strictEqual(mm.modules['@t/ch-pack-s'].packageInfo.version, '1.0.0', 'the failed one is put back');
  });

  // and 2: a switch of a module not held by a live worker (replaceDrainThenSwitch's
  // other branch: its unload, then its load) holds the reload's generation
  // too, checked after its unload and after its load (single-thread
  // loadModuleFromPath takes none: the high review of #442, 3)
  for (const when of ['unload', 'load']) it(`a switch through the unload-then-load branch that an operator unload during its ${when} outranks stands down`, async () => {
    const {mm, dm, log} = runtime({unloadDuring: {name: '@t/ch-step-p', when}});
    await loadBoth(mm, dm, '1.0.0');
    // in the map, but no worker of its own (that branch's case)
    mm.modules['@t/ch-step-p'] = {hostModuleName: '@t/ch-step-p', packageInfo: {name: '@t/ch-step-p', version: '1.0.0'}, deviceList: {}};
    log.length = 0;
    await assert.rejects(reloadTo(mm, dm, '2.0.0'), leftToOperator);
    const at = log.indexOf('operator unload @t/ch-step-p');
    assert.ok(at >= 0, log.join('\n'));
    assert.ok(!log.slice(at + 1).some((l) => /^held @t\/ch-step-p/.test(l)), `no spawn of ch-step-p after the unload:\n${log.join('\n')}`);
    // nothing of the reload's left serving over the operator's unload (the
    // medium on #442's high round, 1 and 3)
    assert.strictEqual(mm.modules['@t/ch-step-p'], undefined, 'it stays unloaded');
  });

  // #397's residual (1): a suspended member a unit holds is loaded again (it
  // is not present), journalled as re-added: a rollback unloads the fresh
  // instance, puts its suspended record back and queues a new self-unload
  // (givenUp, at the current generation, with the code it was given up
  // with), so ch-local is told; a load of another unit leaves a suspended
  // shared part's credentials and listing as its holder has them
  describe('#397: a suspended member a unit holds, re-added', () => {
    const P = '@t/ch-step-p';
    const K = '@t/ch-step-k';
    const suspend = (mm, name) => {
      const wm = mm.modules[name];
      delete mm.modules[name];
      mm.nextGeneration(name);
      // (given up with a code other than the default, as the real givenUp
      // keeps it on the record: the code a re-add's rollback must carry)
      mm.supervisor.records[name] = {state: 'suspended', modulePath: wm.modulePath, version: wm.packageInfo.version, givenUpCode: 'MODULE_SANDBOX_REFUSED'};
      return {record: mm.supervisor.records[name], gen: mm.generations[name]};
    };
    const stillGivenUp = (mm, name, was) => mm.supervisor.isCurrent(name, was.record) && mm.supervisor.status(name) != null &&
      mm.supervisor.status(name).state === 'suspended' && mm.generations[name] === was.gen;
    const reload = (mm, dm, sVersion) => mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', sVersion), [P]: at(P, '1.0.0'), [K]: at(K, '1.0.0')}}, dm);

    it('(g) the reload succeeds: it is brought back, so its queued self-unload stands down', async () => {
      const {mm, dm} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      const was = suspend(mm, P);
      await reload(mm, dm, '2.0.0');
      assert.ok(mm.modules[P] != null);
      assert.strictEqual(stillGivenUp(mm, P, was), false);
    });

    it('(h) the reload fails: the rollback puts its suspension back, so its self-unload still runs and says so', async () => {
      const g = runtime({supervised: true, failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      const {mm, dm, log} = g;
      await loadBoth(mm, dm, '1.0.0');
      const was = suspend(mm, P);
      log.length = 0;
      await assert.rejects(reload(mm, dm, '2.0.0'), /no spawn/);
      assert.ok(log.includes(`loaded ${P}@1.0.0`) && log.includes(`unloaded ${P}`), log.join('; '));
      assert.strictEqual(mm.modules[P], undefined, 'the fresh instance is gone');
      assert.ok(mm.supervisor.isCurrent(P, was.record) && mm.supervisor.status(P).state === 'suspended', 'its suspended record is back');
      assert.ok(mm.generations[P] > was.gen, 'generations only move forward');
      const queued = g.givenUps.find((x) => x.name === P);
      assert.ok(queued != null && queued.code === 'MODULE_SANDBOX_REFUSED', `a self-unload queued anew, with the code it was given up with: ${log.join('; ')}`);
      assert.ok(queued.record === was.record && queued.gen === mm.generations[P], 'for the restored record, at the current generation');
      assert.strictEqual(mm.packsInPlace.get('@t/ch-pack-s').modules.get(P).version, '1.0.0');
    });

    it('(i) another unit\'s load that fails after the shared part: its holder\'s credentials and listing kept, its suspension back, its self-unload queued', async () => {
      const credentials = require('../../lib/remote/credentials');
      const visibility = require('../../lib/module-visibility');
      const saved = credentials.snapshot();
      try {
        const g = runtime({supervised: true, failVersion: '1.0.0', failName: '@t/ch-step-x'});
        const {mm, dm, log} = g;
        // (the real predicate: lib/route-manager.js)
        visibility.configure({moduleOf: () => null, isGone: (n) => mm.modules[n] == null && (mm.supervisor == null || mm.supervisor.status(n) == null)});
        await loadBoth(mm, dm, '1.0.0');
        writeModule(at('@t/ch-step-x', '1.0.0'), {name: '@t/ch-step-x', version: '1.0.0', role: 'part'});
        writeModule(at('@t/ch-pack-z', '1.0.0'), {name: '@t/ch-pack-z', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run', 'ch-step-x/svc.run']});
        const allowance = new Map([['https://api.example.invalid', new Map([['K', {slot: 'COUNTINGHOUSE_CREDENTIAL_1', url: 'https://api.example.invalid/mcp/', headers: {}, tools: ['run']}]])]]);
        credentials.setModule(K, allowance);
        const unlisted = mm.unlisted.has(K);
        const was = suspend(mm, K);
        log.length = 0;
        await assert.rejects(mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-z',
          dirs: {'@t/ch-pack-z': at('@t/ch-pack-z', '1.0.0'), [K]: at(K, '1.0.0'), '@t/ch-step-x': at('@t/ch-step-x', '1.0.0')}}, dm), /no spawn/);
        assert.ok(log.includes(`loaded ${K}@1.0.0`) && log.includes(`unloaded ${K}`), `reached and rolled back: ${log.join('; ')}`);
        assert.strictEqual(credentials.moduleEntry(K), allowance, 'the holder\'s allowance, not the load\'s none');
        assert.ok(mm.supervisor.isCurrent(K, was.record) && mm.supervisor.status(K).state === 'suspended', 'its suspended record is back');
        assert.ok(g.givenUps.some((x) => x.name === K && x.code === 'MODULE_SANDBOX_REFUSED' && x.record === was.record && x.gen === mm.generations[K]), log.join('; '));
        assert.strictEqual(mm.unlisted.has(K), unlisted, 'its listing is its holder\'s');
        assert.deepStrictEqual(visibility.hiddenOf([K]), [], 'not left hidden');
        assert.strictEqual(mm.modules[K], undefined);
      } finally {
        credentials.restore(saved);
        visibility.resetForTests();
      }
    });
  });

  describe('#397: around a suspended member, the rest', () => {
    const K = '@t/ch-step-k';
    it('the real givenUp keeps the code it was given up with on the record, whatever the channel', () => {
      const mm = Object.assign(Object.create(ModuleManager.prototype), {supervisor: {records: {x: {state: 'suspended'}}}, generations: {}});
      mm.givenUp('x', 'MODULE_SANDBOX_REFUSED');
      assert.strictEqual(mm.supervisor.records.x.givenUpCode, 'MODULE_SANDBOX_REFUSED');
    });

    it('(k) a load that fails before it reaches a suspended part another unit holds: the part is not left hidden, its suspension untouched', async () => {
      const visibility = require('../../lib/module-visibility');
      const g = runtime({supervised: true, failVersion: '1.0.0', failName: '@t/ch-pack-z'});
      const {mm, dm, log} = g;
      visibility.configure({moduleOf: () => null, isGone: (n) => mm.modules[n] == null && (mm.supervisor == null || mm.supervisor.status(n) == null)});
      try {
        await loadBoth(mm, dm, '1.0.0');
        writeModule(at('@t/ch-pack-z', '1.0.0'), {name: '@t/ch-pack-z', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
        const wm = mm.modules[K];
        delete mm.modules[K];
        const record = {state: 'suspended', modulePath: wm.modulePath, version: '1.0.0'};
        mm.supervisor.records[K] = record;
        log.length = 0;
        await assert.rejects(mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-z', dirs: {'@t/ch-pack-z': at('@t/ch-pack-z', '1.0.0'), [K]: at(K, '1.0.0')}}, dm), /no spawn/);
        assert.ok(!log.includes(`loaded ${K}@1.0.0`), `never reached: ${log.join('; ')}`);
        assert.deepStrictEqual(visibility.hiddenOf([K]), [], 'not left hidden');
        assert.ok(mm.supervisor.isCurrent(K, record));
      } finally {
        visibility.resetForTests();
      }
    });
  });

  // #397: a member out of the module map that is restarting after a crash,
  // and that a unit's record holds, is present: never loaded again as an
  // addition, so a rollback never unloads it; one a reload changes is
  // switched, and switched back. A suspended one is not (the block above).
  describe('#397: a member restarting that a unit holds is present, not an addition', () => {
    const P = '@t/ch-step-p';
    const K = '@t/ch-step-k';
    const crash = (mm, name, state = 'restarting') => {
      const wm = mm.modules[name];
      delete mm.modules[name];
      mm.supervisor.records[name] = {state, modulePath: wm.modulePath, version: wm.packageInfo.version};
    };
    const recordOf = (mm) => mm.packsInPlace.get('@t/ch-pack-s');
    // a reload at the same part versions whose scenario switch fails
    const reloadFailing = (mm, dm, partVersion = '1.0.0') => mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
      dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), [P]: at(P, partVersion), [K]: at(K, '1.0.0')}}, dm);

    it('a restarting part at its version, from the directory it runs from: kept; from another: switched', async () => {
      const {mm, dm, log} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      crash(mm, P);
      log.length = 0;
      await reloadTo(mm, dm, '1.0.0');
      assert.ok(!log.some((l) => l.startsWith(`held ${P}`)), `kept: ${log.join('; ')}`);
      assert.strictEqual(mm.supervisor.status(P).state, 'restarting');
      const moved = writeModule(path.join(store, 'moved-r', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      log.length = 0;
      await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
        dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), [P]: moved, '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm);
      assert.ok(log.includes(`held ${P}: true`), log.join('; '));
      assert.strictEqual(mm.modules[P].modulePath, fs.realpathSync.native(moved));
    });

    it('a part switched for its directory alone whose reload then fails goes back to the directory it ran from, not its record\'s', async () => {
      const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      // (it runs from a copy its record doesn't name, as a module loaded outside modules-in-place could)
      const ran = writeModule(path.join(store, 'ran-from', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      mm.modules[P].modulePath = fs.realpathSync.native(ran);
      const moved = writeModule(path.join(store, 'moved-f', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      log.length = 0;
      await assert.rejects(mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
        dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), [P]: moved, '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm), /no spawn/);
      assert.ok(log.includes(`held ${P}: true`), `switched: ${log.join('; ')}`);
      assert.strictEqual(log.filter((l) => l === `loaded ${P}@1.0.0`).length, 2, `switched, then back: ${log.join('; ')}`);
      assert.strictEqual(mm.modules[P].modulePath, fs.realpathSync.native(ran));
    });

    // (a directory to go back to is one inside the roots, as the record's must be: a real directory outside them is no
    // place to spawn from)
    it('a part switched for its directory alone, having run from a real directory outside the roots, then the reload fails: uncertain, never spawned from there', async () => {
      const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      const outside = writeModule(path.join(root, 'outside-roots', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      mm.modules[P].modulePath = fs.realpathSync.native(outside);
      const moved = writeModule(path.join(store, 'moved-x', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      log.length = 0;
      await assert.rejects(mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
        dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), [P]: moved, '@t/ch-step-k': at('@t/ch-step-k', '1.0.0')}}, dm), (e) => e.code === 'CONTROL_MODULE_UNCERTAIN' && e.message.includes(P));
      assert.strictEqual(log.filter((l) => l === `loaded ${P}@1.0.0`).length, 1, `switched once, never spawned outside the roots: ${log.join('; ')}`);
    });

    it('a part switched to another version whose record names a directory outside the roots, then the reload fails: uncertain, never spawned from there', async () => {
      const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      const outside = writeModule(path.join(root, 'outside-rec', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      mm.packsInPlace.get('@t/ch-pack-s').modules.get(P).path = fs.realpathSync.native(outside);
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_MODULE_UNCERTAIN' && e.message.includes(P));
      assert.ok(!log.includes(`loaded ${P}@1.0.0`), `never spawned from outside the roots: ${log.join('; ')}`);
    });

    // (a switch of version and directory goes back to its record, the module's own version's directory)
    it('a part switched to another version whose reload then fails goes back to its record\'s directory, not the one it ran from', async () => {
      const {mm, dm, log} = runtime({failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      const ran = writeModule(path.join(store, 'ran-v', 'ch-step-p'), {name: P, version: '1.0.0', role: 'part'});
      mm.modules[P].modulePath = fs.realpathSync.native(ran);
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), /no spawn/);
      assert.ok(log.includes(`loaded ${P}@2.0.0`), log.join('; '));
      assert.strictEqual(mm.modules[P].modulePath, fs.realpathSync.native(at(P, '1.0.0')));
    });

    it('(a) a restarting part, a reload at its version that fails: the rollback leaves it, its supervisor record and the pack\'s record as they were', async () => {
      const {mm, dm, log} = runtime({supervised: true, failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      crash(mm, P);
      log.length = 0;
      await assert.rejects(reloadFailing(mm, dm), /no spawn/);
      assert.ok(!log.includes(`loaded ${P}@1.0.0`), `not loaded again: ${log.join('; ')}`);
      assert.ok(!log.includes(`unloaded ${P}`), `not unloaded: ${log.join('; ')}`);
      assert.deepStrictEqual(mm.supervisor.status(P).state, 'restarting');
      assert.strictEqual(recordOf(mm).modules.get(P).version, '1.0.0');
    });

    it('(b) a restarting part the reload changes: switched, then switched back by the rollback', async () => {
      const {mm, dm, log} = runtime({supervised: true, failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      crash(mm, P);
      log.length = 0;
      await assert.rejects(reloadFailing(mm, dm, '3.0.0'));
      assert.ok(log.includes(`loaded ${P}@3.0.0`), log.join('; '));
      assert.ok(mm.modules[P] != null && mm.modules[P].packageInfo.version === '1.0.0', `back at 1.0.0: ${log.join('; ')}`);
      assert.strictEqual(recordOf(mm).modules.get(P).version, '1.0.0');
    });

    it('(c) a load that fails after a part another pack holds while it restarts: never loaded or unloaded by it, nor its listing changed', async () => {
      const {mm, dm, log} = runtime({supervised: true, failVersion: '1.0.0', failName: '@t/ch-step-x'});
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-step-x', '1.0.0'), {name: '@t/ch-step-x', version: '1.0.0', role: 'part'});
      writeModule(at('@t/ch-pack-z', '1.0.0'), {name: '@t/ch-pack-z', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run', 'ch-step-x/svc.run']});
      crash(mm, K);
      const unlisted = mm.unlisted.has(K);
      log.length = 0;
      await assert.rejects(mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-z',
        dirs: {'@t/ch-pack-z': at('@t/ch-pack-z', '1.0.0'), [K]: at(K, '1.0.0'), '@t/ch-step-x': at('@t/ch-step-x', '1.0.0')}}, dm), /no spawn/);
      assert.ok(log.some((l) => l.startsWith('unloaded @t/ch-pack-z')), `the load ran and rolled back: ${log.join('; ')}`);
      assert.ok(!log.includes(`loaded ${K}@1.0.0`) && !log.includes(`unloaded ${K}`), log.join('; '));
      assert.strictEqual(mm.supervisor.status(K).state, 'restarting');
      assert.strictEqual(mm.unlisted.has(K), unlisted, 'its listing is the holding pack\'s');
    });

    it('(j) a restarting part whose credentials the reload revokes: switched at its version, so its restart never runs with the old allowance', async () => {
      const credentials = require('../../lib/remote/credentials');
      const saved = credentials.snapshot();
      try {
        const {mm, dm, log} = runtime({supervised: true});
        await loadBoth(mm, dm, '1.0.0');
        credentials.setModule(P, new Map([['https://api.example.invalid', new Map([['P', {slot: 'COUNTINGHOUSE_CREDENTIAL_1', url: 'https://api.example.invalid/mcp/', headers: {}, tools: ['run']}]])]]));
        crash(mm, P);
        log.length = 0;
        await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
          dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '1.0.0'), [P]: at(P, '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
        assert.ok(log.includes(`unloaded ${P}`) && log.includes(`loaded ${P}@1.0.0`), `ended and loaded again: ${log.join('; ')}`);
        assert.strictEqual(credentials.moduleEntry(P), undefined, 'the revoke stands');
      } finally {
        credentials.restore(saved);
      }
    });

    it('(d) a member neither in the map nor recorded is still an addition, loaded and rolled back', async () => {
      const {mm, dm, log} = runtime({supervised: true, failVersion: '2.0.0', failName: '@t/ch-pack-s'});
      await loadBoth(mm, dm, '1.0.0');
      delete mm.modules[P];
      mm.supervisor.clear(P);
      log.length = 0;
      await assert.rejects(reloadFailing(mm, dm));
      assert.ok(log.includes(`loaded ${P}@1.0.0`) && log.includes(`unloaded ${P}`), log.join('; '));
    });

    it('(e) a suspended part is not present: the reload loads it again, as master does', async () => {
      const {mm, dm, log} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      crash(mm, P, 'suspended');
      const gen = mm.generations[P];
      log.length = 0;
      await mip.reloadPack(mm, {type: 'reload', names: ['@t/ch-pack-s'],
        dirs: {'@t/ch-pack-s': at('@t/ch-pack-s', '2.0.0'), [P]: at(P, '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
      assert.ok(log.includes(`loaded ${P}@1.0.0`), log.join('; '));
      assert.strictEqual(mm.supervisor.status(P).state, 'running');
      assert.ok(mm.modules[P] != null);
      assert.notStrictEqual(mm.generations[P], gen, 'its load moved the generation, so the self-unload queued before stands down');
    });

    it('(f) a restarting module no unit holds (loaded outside any) is not present: an addition, as before', async () => {
      const {mm, dm, log} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-step-q', '1.0.0'), {name: '@t/ch-step-q', version: '1.0.0', role: 'part'});
      mm.supervisor.records['@t/ch-step-q'] = {state: 'restarting', modulePath: at('@t/ch-step-q', '1.0.0'), version: '1.0.0'};
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-q/svc.run']});
      log.length = 0;
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), '@t/ch-step-q': at('@t/ch-step-q', '1.0.0')}}, dm);
      assert.ok(log.includes('loaded @t/ch-step-q@1.0.0'), log.join('; '));
    });
  });

  // A reload's answer says what it kept, as a load's does: each module of the reloaded units' closures it found
  // running outside them (another unit holds it, or none does) and did not switch, the directory it runs from, and
  // that unit (any one) or null. The units' own modules it leaves as they are are not listed. Made and checked before
  // anything changes.
  describe('a reload\'s kept: what it found running outside its units and did not switch', () => {
    const S = '@t/ch-pack-s';
    const P = '@t/ch-step-p';
    const K = '@t/ch-step-k';

    it('a module another unnamed unit holds, named from another directory: kept where it runs, held by that unit; the units\' own unchanged ones not listed', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
      const moved = writeModule(path.join(store, 'moved-kept', 'ch-step-k'), {name: K, version: '1.0.0', role: 'part'});
      const runs = mm.modules[K].modulePath;
      const r = await mip.reloadPack(mm, {type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [P]: at(P, '1.0.0'), [K]: moved}}, dm);
      assert.deepStrictEqual(r.kept, [{name: K, dir: runs, heldBy: '@t/ch-pack-y'}]);
    });

    it('a reload of its own unit alone, switched or not, keeps nothing outside it', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      assert.deepStrictEqual((await reloadTo(mm, dm, '2.0.0')).kept, []);
      assert.deepStrictEqual((await reloadTo(mm, dm, '2.0.0')).kept, []);
    });

    it('a module running outside any unit: kept where it runs, held by none', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      mm.packsInPlace.get(S).modules.delete(K);
      const runs = mm.modules[K].modulePath;
      const moved = writeModule(path.join(store, 'moved-kept-o', 'ch-step-k'), {name: K, version: '1.0.0', role: 'part'});
      const r = await mip.reloadPack(mm, {type: 'reload', names: [S], dirs: {[S]: at(S, '1.0.0'), [P]: at(P, '1.0.0'), [K]: moved}}, dm);
      assert.deepStrictEqual(r.kept, [{name: K, dir: runs, heldBy: null}]);
    });

    it('a kept directory the channel can\'t say (a hidden character): refused before anything switches, the reload\'s and the load\'s (CONTROL_FAILED)', async () => {
      const {mm, dm, log} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
      mm.modules[K].modulePath = `${mm.modules[K].modulePath}​`;
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_FAILED' && /within the channel's bounds/.test(e.message));
      assert.ok(!log.some((l) => l.startsWith('held ') || l.startsWith('loaded ')), `nothing switched: ${log.join('; ')}`);
      writeModule(at('@t/ch-pack-z', '1.0.0'), {name: '@t/ch-pack-z', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await assert.rejects(mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-z', dirs: {'@t/ch-pack-z': at('@t/ch-pack-z', '1.0.0'), [K]: at(K, '1.0.0')}}, dm),
        (e) => e.code === 'CONTROL_FAILED' && /within the channel's bounds/.test(e.message));
      assert.ok(!log.includes('loaded @t/ch-pack-z@1.0.0'), 'nothing loaded');
    });

    it('a kept module that ends while the reload runs: the record and the answer say the directory it last ran from, read once', async () => {
      const {mm, dm} = runtime();
      await loadBoth(mm, dm, '1.0.0');
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
      const ran = mm.modules[K].modulePath;
      const moved = writeModule(path.join(store, 'moved-ends', 'ch-step-k'), {name: K, version: '1.0.0', role: 'part'});
      // (K ends -- off the map -- while P is switched)
      const byWorker = mm.loadModuleByWorker;
      let ended = false;
      mm.loadModuleByWorker = (p, name, version, cb, opts) => { if (name === P) { delete mm.modules[K]; ended = true; } return byWorker(p, name, version, cb, opts); };
      const r = await mip.reloadPack(mm, {type: 'reload', names: [S], dirs: {[S]: at(S, '2.0.0'), [P]: at(P, '2.0.0'), [K]: moved}}, dm);
      assert.deepStrictEqual(r.kept, [{name: K, dir: ran, heldBy: '@t/ch-pack-y'}]);
      assert.ok(ended, 'K ended while P was switched');
      assert.strictEqual(mm.packsInPlace.get(S).modules.get(K).path, ran, 'recorded where it last ran, as answered');
    });

    it('a unit\'s own module it leaves as it is, whose directory nothing here can say: refused too, though not listed', async () => {
      const {mm, dm, log} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      delete mm.modules[K];
      mm.supervisor.records[K] = {state: 'restarting', version: '1.0.0'};
      mm.packsInPlace.get(S).modules.get(K).path = null;
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_KEPT_UNKNOWN');
      assert.ok(!log.some((l) => l.startsWith('held ')), `nothing switched: ${log.join('; ')}`);
    });

    it('a module it would keep whose directory nothing here can say: refused before anything switches (CONTROL_KEPT_UNKNOWN)', async () => {
      const {mm, dm, log} = runtime({supervised: true});
      await loadBoth(mm, dm, '1.0.0');
      // (held by another unit too, restarting, and no record -- the supervisor's, either unit's -- saying where it runs)
      writeModule(at('@t/ch-pack-y', '1.0.0'), {name: '@t/ch-pack-y', version: '1.0.0', role: 'part', calls: ['ch-step-k/svc.run']});
      await mip.loadPack(mm, {type: 'load', name: '@t/ch-pack-y', dirs: {'@t/ch-pack-y': at('@t/ch-pack-y', '1.0.0'), [K]: at(K, '1.0.0')}}, dm);
      delete mm.modules[K];
      mm.supervisor.records[K] = {state: 'restarting', version: '1.0.0'};
      for (const u of [S, '@t/ch-pack-y']) mm.packsInPlace.get(u).modules.get(K).path = null;
      log.length = 0;
      await assert.rejects(reloadTo(mm, dm, '2.0.0'), (e) => e.code === 'CONTROL_KEPT_UNKNOWN');
      assert.ok(!log.some((l) => l.startsWith('held ')), `nothing switched: ${log.join('; ')}`);
      // (the operation gate free, nothing marked loading: once the directory is known again, the same reload goes through)
      assert.ok(mm.packsLoading == null || mm.packsLoading.size === 0, 'no loading mark left');
      mm.packsInPlace.get('@t/ch-pack-y').modules.get(K).path = at(K, '1.0.0');
      const r = await reloadTo(mm, dm, '2.0.0');
      assert.deepStrictEqual(r.kept, [{name: K, dir: at(K, '1.0.0'), heldBy: '@t/ch-pack-y'}]);
    });
  });

  // A failed reload's switch-back whose start waits for a folder another
  // start holds (MODULE_START_WAITING): the supervisor starts the module
  // again from the record that start made, so it is on its way back, never
  // uncertain -- while that record and the switch-back's generation are
  // still the ones. A forward switch's own waiting record is never left to
  // start the version the reload is rolling back.
  describe('a switch-back whose start waits for a folder', () => {
    const P = '@t/ch-step-p';
    const S = '@t/ch-pack-s';
    const K = '@t/ch-step-k';
    const real = (p) => fs.realpathSync.native(p);
    const recordOf = (mm) => mm.packsInPlace.get(S);
    // the scenario's switch to 2.0.0 fails, after the part's to partVersion
    const reloadFailing = (mm, dm, partVersion) => mip.reloadPack(mm, {type: 'reload', names: [S],
      dirs: {[S]: at(S, '2.0.0'), [P]: at(P, partVersion), [K]: at(K, '1.0.0')}}, dm);
    // a part out of the map, as the supervisor keeps it while it restarts
    const crash = (mm, name) => {
      const wm = mm.modules[name];
      delete mm.modules[name];
      mm.supervisor.records[name] = {state: 'restarting', modulePath: wm.modulePath, version: wm.packageInfo.version};
    };
    // the part at 3.0.0, the scenario's switch fails, the part's switch-back waits
    const putBackWaits = async ({restarting = false, onWait = null, waitCode = undefined} = {}) => {
      const rt = runtime({supervised: true, failVersion: '2.0.0', failName: S, onWait, waitCode});
      await loadBoth(rt.mm, rt.dm, '1.0.0');
      if (restarting) crash(rt.mm, P);
      rt.waits.add(`${P}@1.0.0`);
      rt.log.length = 0;
      rt.err = await reloadFailing(rt.mm, rt.dm, '3.0.0').then(() => null, (e) => e);
      return rt;
    };

    for (const restarting of [false, true]) {
      it(`a part ${restarting ? 'restarting' : 'running'}, switched, whose switch-back waits: the reload's own refusal, the part the supervisor's at its old version, nothing uncertain`, async () => {
        const {mm, log, err} = await putBackWaits({restarting});
        assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', `the reload's own refusal: ${err && err.code}`);
        assert.ok(log.includes(`loaded ${P}@3.0.0`) && log.includes(`waiting ${P}@1.0.0`), log.join('; '));
        const r = mm.supervisor.records[P];
        assert.ok(r != null && r.state === 'restarting' && r.version === '1.0.0', JSON.stringify(r));
        assert.strictEqual(real(r.modulePath), real(at(P, '1.0.0')));
        assert.ok(mm.modules[P] == null, 'no 3.0.0 left serving');
        assert.ok(recordOf(mm).uncertain !== true, recordOf(mm).uncertainWhy);
        assert.strictEqual(recordOf(mm).modules.get(P).version, '1.0.0');
        assert.strictEqual(mm.modules[S].packageInfo.version, '1.0.0');
      });
    }

    it('a switch-back whose start is refused for a --modulePolicy that can\'t be used: on its way back the same way, the supervisor\'s at its old version, nothing uncertain, and said so', async () => {
      const LOG = require('../../lib/logger');
      const kept = LOG.I;
      const lines = [];
      LOG.I = (line) => { lines.push(String(line)); };
      let rt = null;
      try { rt = await putBackWaits({waitCode: 'MODULE_POLICY_UNUSABLE'}); } finally { LOG.I = kept; }
      const {mm, log, err} = rt;
      assert.ok(err != null && err.code === 'LOAD_MODULE_FAIL', `the reload's own refusal: ${err && err.code}`);
      assert.ok(log.includes(`waiting ${P}@1.0.0`), log.join('; '));
      const r = mm.supervisor.records[P];
      assert.ok(r != null && r.state === 'restarting' && r.version === '1.0.0', JSON.stringify(r));
      assert.ok(recordOf(mm).uncertain !== true, recordOf(mm).uncertainWhy);
      assert.ok(lines.includes(`module: ${P} was switched back; its start waits until the --modulePolicy file can be used, and the supervisor starts it then`), JSON.stringify(lines));
      assert.ok(!lines.some((l) => l.includes('waits for a folder')), JSON.stringify(lines));
    });

    it('a later reload while the put-back waits: at its old version from the same directory, kept on that record; to another version, switched, that record gone', async () => {
      const {mm, dm, log} = await putBackWaits();
      const r = mm.supervisor.records[P];
      log.length = 0;
      await reloadTo(mm, dm, '1.0.0');
      assert.ok(!log.some((l) => l.startsWith(`held ${P}`) || l === `unloaded ${P}`), `kept: ${log.join('; ')}`);
      assert.ok(mm.supervisor.records[P] === r, 'the put-back\'s record is still the one');
      log.length = 0;
      await reloadTo3(mm, dm);
      assert.ok(log.includes(`loaded ${P}@3.0.0`), log.join('; '));
      assert.ok(mm.supervisor.records[P] !== r, 'the put-back\'s record is gone');
      assert.strictEqual(mm.modules[P].packageInfo.version, '3.0.0');
    });

    it('the supervisor gives up on the put-back: the part is suspended, nothing uncertain, and a later reload is not refused for it', async () => {
      const {mm, dm, log} = await putBackWaits();
      // (as the real suspend: the record's state, in place)
      mm.supervisor.records[P].state = 'suspended';
      assert.strictEqual(mm.supervisor.status(P).state, 'suspended');
      assert.ok(recordOf(mm).uncertain !== true, recordOf(mm).uncertainWhy);
      log.length = 0;
      await reloadTo3(mm, dm);
      assert.strictEqual(mm.modules[P].packageInfo.version, '3.0.0');
    });

    it('the put-back\'s record replaced before the rollback reads it (an operator\'s own): uncertain, that record left alone', async () => {
      let operators = null;
      const {mm, err} = await putBackWaits({onWait: (name, record, m) => {
        operators = {state: 'restarting', modulePath: record.modulePath, version: '1.0.0'};
        m.supervisor.records[name] = operators;
      }});
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
      assert.ok(mm.supervisor.records[P] === operators);
    });

    it('the put-back\'s generation moved before the rollback reads it (a later action): uncertain', async () => {
      const {err} = await putBackWaits({onWait: (name, record, m) => m.nextGeneration(name)});
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
    });

    // the part with nothing to go back to (as high 3), its forward switch waiting
    const forwardWaits = async (onWait = null) => {
      const rt = runtime({supervised: true, failVersion: '2.0.0', failName: S, onWait});
      await loadBoth(rt.mm, rt.dm, '1.0.0');
      recordOf(rt.mm).modules.delete(P);
      delete rt.mm.modules[P].modulePath;
      rt.waits.add(`${P}@3.0.0`);
      rt.log.length = 0;
      rt.err = await reloadFailing(rt.mm, rt.dm, '3.0.0').then(() => null, (e) => e);
      return rt;
    };

    it('a forward switch that waits, with nothing to go back to: uncertain, and its own waiting record cleared, so the supervisor never starts the version rolled back', async () => {
      const {mm, log, err} = await forwardWaits();
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
      assert.ok(log.includes(`waiting ${P}@3.0.0`), log.join('; '));
      assert.ok(mm.supervisor.records[P] == null, JSON.stringify(mm.supervisor.records[P]));
    });

    it('a forward switch that waits, its record replaced before the rollback (an operator\'s own): that record is never cleared', async () => {
      let operators = null;
      const {mm, err} = await forwardWaits((name, record, m) => {
        operators = {state: 'restarting', modulePath: record.modulePath, version: '3.0.0'};
        m.supervisor.records[name] = operators;
      });
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
      assert.ok(mm.supervisor.records[P] === operators);
    });

    it('a forward switch that waits, its record\'s retry started before the rollback (updated in place, running): that record is never cleared', async () => {
      let own = null;
      const {mm, err} = await forwardWaits((name, record) => {
        own = record;
        // (as the supervisor's track() once its retry starts the module: the same record)
        record.state = 'running';
      });
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
      assert.ok(own != null && mm.supervisor.records[P] === own, 'the running module\'s record was cleared');
    });

    it('a forward switch that waits, its own record cleared: it ends as an unload ends it (its pinned device IDs, its last settings, a scenario waiting on it as a part)', async () => {
      const ID = 'device-of-p';
      const ended = [];
      const {mm, err} = await forwardWaits((name, record, m) => {
        // (what its spawn pinned and its settings, as the real runtime holds them while it waits)
        m.pinnedDevicePackages = new Map([[ID, name], ['device-of-another', 'another']]);
        m.pinnedDeviceIDs = {[name]: new Set([ID]), another: new Set(['device-of-another'])};
        m.lastSettings = new Map([[name, {}], ['another', {}]]);
        m.on('partended', (n) => ended.push(n));
      });
      assert.ok(err != null && err.code === 'CONTROL_MODULE_UNCERTAIN', String(err && err.code));
      assert.ok(mm.supervisor.records[P] == null);
      assert.ok(!mm.pinnedDevicePackages.has(ID), 'its device ID is still pinned to it');
      assert.strictEqual(mm.pinnedDevicePackages.get('device-of-another'), 'another');
      assert.ok(!mm.lastSettings.has(P) && mm.lastSettings.has('another'));
      assert.ok(ended.includes(P), `partended: ${ended.join(', ')}`);
    });
  });
});
