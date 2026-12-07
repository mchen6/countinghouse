'use strict';
// stdio 57: under --hardened the server, relaunched under --permission, can't
// look at the operator's ceiling, so its parent hands over its own read on fd 3
// (lib/settings-ceiling.js handOver, lib/hardened-realpaths.js), and every
// ceiling read in the server is that read (readCeiling). The three places a
// running server asks the ceiling answer as the parent read it, whatever it was:
// - a raise in conversation (countinghouse_settings set);
// - a --loadModule of a module that declares settings;
// - a reread of a module's settings (the settings tool's write);
// and the listing (get) says how each module setting changes by that read.
// The server's call cap, not given, starts as at any start, by that read: 60 s
// without a ceiling, never above a trusted one's bound, whatever that bound
// (no flag from the parent carries one), and 30 s when the read can't be
// trusted (fail closed). Before, 30 s whatever the read.
// Before, the server's own read was refused (ERR_ACCESS_DENIED), so all three
// failed closed under any ceiling, none included (SETTING_CEILING_HARDENED). The
// parent is given the test's ceiling (test/fixtures/ceiling-preload.js, which
// stands aside in the relaunched server: there only the hand-over answers).
// --hardened is tested on Linux (the sandbox jobs), as stdio 02 and 15 do.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {startStdio, withoutRedisNoise, INITIALIZE} = require('../helpers/stdio-client');
const {whenHardened} = require('../helpers/hardened-node');
const {toolOutput} = require('../helpers/tool-result');
const tmp = require('../helpers/test-tmp');

const PRELOAD = path.join(__dirname, '..', 'fixtures', 'ceiling-preload.js');
const SVC = 'urn:countinghouse-test:serviceID:weatherService';
const FILE = '/etc/countinghouse/ceiling.json';

function ceilingEnv(c) {
  const own = process.env.NODE_OPTIONS;
  const require_ = `--require "${PRELOAD.replace(/[\\"]/g, (ch) => `\\${ch}`)}"`;
  return {NODE_OPTIONS: own != null && own !== '' ? `${own} ${require_}` : require_, CH_TEST_CEILING: typeof(c) === 'string' ? c : JSON.stringify(c)};
}

function writeModule(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'weatherService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'weather-tool', version: '1.0.0', license: 'Apache-2.0',
    countinghouse: {role: 'scenario', settings: {units: {type: 'enum', values: ['metric', 'imperial'], default: 'metric'},
      maxResults: {type: 'integer', min: 1, max: 100, default: 20}}}}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: 'weather-tool', manufacturer: 'countinghouse-test',
    modelDescription: 'weather-tool', serviceList: {[SVC]: {actionList: [{name: 'show', description: 'show of weather-tool',
      input: {schema: '/weatherService/show/input'}, output: {schema: '/weatherService/show/output'}}]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    weatherService: {show: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'weatherService', 'show.js'),
    'module.exports = async (input, ctx) => ({output: {settings: Object.assign({}, ctx.settings)}});\n');
  return dir;
}

whenHardened(describe)('stdio 57: under --hardened, the server asks the ceiling its parent read', function() {
  this.timeout(180000);
  let home = null;
  let io = null;
  let nextId = 10;
  before(function() { if (process.platform !== 'linux') this.skip(); });
  beforeEach(() => { home = tmp.mkdtemp('ch-stdio-57-'); });
  afterEach(async () => { if (io != null) await io.stop(); io = null; if (home != null) tmp.remove(home); home = null; });

  const request = (method, params) => io.request({jsonrpc: '2.0', id: nextId++, method, params}, 60000);
  const settings = (args) => request('tools/call', {name: 'countinghouse_settings', arguments: args});
  const codeOf = (res) => (res != null && res.result != null && res.result._meta != null) ? res.result._meta['countinghouse/code'] : null;
  const showTool = async () => (await request('tools/list', {})).result.tools.map((t) => t.name).find((n) => n.endsWith('show'));
  // how each module setting's row says it changes (the listing reads the
  // same ceiling: before, every one said "fixed by the operator")
  const changes = async () => {
    const got = await settings({action: 'get'});
    assert.ok(got.result.isError !== true, JSON.stringify(got.result));
    const rows = got.result.structuredContent.settings.filter((r) => r.module === 'weather-tool');
    return Object.fromEntries(rows.map((r) => [r.name, r.changes]));
  };
  // the call cap the server runs at (get's requestTimeout row)
  const timeout = async () => {
    const got = await settings({action: 'get'});
    return got.result.structuredContent.settings.find((r) => r.name === 'requestTimeout').value;
  };
  const maxOutput = async () => {
    const got = await settings({action: 'get'});
    return got.result.structuredContent.settings.find((r) => r.name === 'maxOutputBytes').value;
  };
  const shown = async () => {
    const name = await showTool();
    assert.ok(name != null, `the module is loaded: ${withoutRedisNoise(io.err).slice(-2000)}`);
    return toolOutput((await request('tools/call', {name, arguments: {}})).result).settings;
  };

  // a --hardened start with the module loaded by --loadModule (it lives under
  // --modulePath, as --hardened requires), the settings file holding its units.
  // (The settings file is in the store's folder, which --hardened grants
  // write on already, unless a case gives it a folder of its own.)
  async function start(ceiling, folder = path.join(home, 'store')) {
    fs.mkdirSync(path.join(home, 'store'), {recursive: true});
    fs.mkdirSync(folder, {recursive: true});
    const file = path.join(folder, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {'module.weather-tool.units': 'imperial'}}));
    const dir = writeModule(path.join(home, 'modules', 'weather-tool'));
    io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'),
      '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', file,
      '--moduleSandbox', 'enforce', '--loadModule', dir], {env: ceilingEnv(ceiling)});
    const init = await io.request({...INITIALIZE, id: 1}, 60000);
    assert.ok(init.result != null, `${JSON.stringify(init)}; ${withoutRedisNoise(io.err)}`);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
  }

  it('no ceiling: the module loads with its settings; a reread applies; a raise is judged as any start judges it', async () => {
    await start('none');
    assert.deepStrictEqual(await shown(), {units: 'imperial', maxResults: 20}, withoutRedisNoise(io.err).slice(-2000));
    assert.deepStrictEqual(await changes(), {'module.weather-tool.units': 'on request', 'module.weather-tool.maxResults': 'on request'});
    assert.strictEqual(await timeout(), 60000, 'any start\'s default');
    const changed = await settings({action: 'set', name: 'module.weather-tool.units', value: 'metric'});
    assert.strictEqual(changed.result.isError, false, JSON.stringify(changed.result));
    assert.deepStrictEqual(await shown(), {units: 'metric', maxResults: 20});
    // (the ceiling, none, refuses nothing: the raise asks to be confirmed, as
    // at a start without --hardened; before, SETTING_CEILING_HARDENED)
    const raise = await settings({action: 'set', name: 'maxOutputBytes', value: '64MiB'});
    assert.strictEqual(codeOf(raise), 'SETTING_NEEDS_CONFIRMATION', JSON.stringify(raise.result));
  });

  it('a trusted ceiling: its fixed value applies at load and holds at a reread; a raise above its bound names the bound', async () => {
    await start({version: 1, maxOutputBytes: 33554432, requestTimeout: 45000, moduleSettings: {'weather-tool.maxResults': {fixed: 30}}});
    assert.deepStrictEqual(await shown(), {units: 'imperial', maxResults: 30}, withoutRedisNoise(io.err).slice(-2000));
    assert.strictEqual(await timeout(), 45000, 'the trusted bound, handed over');
    assert.deepStrictEqual(await changes(), {'module.weather-tool.units': 'on request', 'module.weather-tool.maxResults': 'fixed by the operator'});
    const changed = await settings({action: 'set', name: 'module.weather-tool.units', value: 'metric'});
    assert.strictEqual(changed.result.isError, false, JSON.stringify(changed.result));
    assert.deepStrictEqual(await shown(), {units: 'metric', maxResults: 30});
    assert.strictEqual(codeOf(await settings({action: 'set', name: 'module.weather-tool.maxResults', value: 40})), 'SETTING_FIXED_BY_CEILING');
    const above = await settings({action: 'set', name: 'maxOutputBytes', value: '64MiB'});
    assert.strictEqual(codeOf(above), 'SETTING_ABOVE_CEILING', JSON.stringify(above.result));
    assert.match(JSON.stringify(above.result), /at most 32 ?MiB|at most 33554432/);
  });

  // (the module never loads, so there is no reread to make: fail closed at
  // the load, as a start without --hardened does)
  it('a ceiling that can\'t be trusted: the load is refused and a raise too, each saying the parent\'s reason, not --hardened\'s', async () => {
    await start('untrusted');
    assert.strictEqual(await showTool(), undefined, withoutRedisNoise(io.err).slice(-2000));
    assert.strictEqual(await timeout(), 30000, 'fail closed');
    assert.strictEqual(await maxOutput(), 16 * 1024 * 1024, 'fail closed: the runtime\'s own, never a loosened one');
    assert.ok(io.err.includes('the operator\'s ceiling cannot be trusted (the file is not owned by root)'), withoutRedisNoise(io.err).slice(-2000));
    const raise = await settings({action: 'set', name: 'maxOutputBytes', value: '64MiB'});
    assert.strictEqual(codeOf(raise), 'SETTING_CEILING_UNTRUSTED', JSON.stringify(raise.result));
    assert.ok(JSON.stringify(raise.result).includes(`ceiling file ${FILE} cannot be trusted (the file is not owned by root)`), JSON.stringify(raise.result));
    assert.ok(!io.err.includes('can\'t read the operator\'s ceiling'), withoutRedisNoise(io.err).slice(-2000));
  });

  // The settings tool writes beside the file (a rename, its lock, its
  // history): --hardened grants a folder of the file's own read and write,
  // and refuses a start whose folder holds anything else of countinghouse's
  // (lib/hardened-launch.js settingsFolder; each case is sandbox 18's).
  // Before, a file outside the store couldn't be written at all.
  it('a settings file in a folder of its own: the settings tool writes it, and its history beside it', async () => {
    const conf = path.join(home, 'conf');
    await start('none', conf);
    assert.deepStrictEqual(await shown(), {units: 'imperial', maxResults: 20}, withoutRedisNoise(io.err).slice(-2000));
    const changed = await settings({action: 'set', name: 'module.weather-tool.units', value: 'metric'});
    assert.strictEqual(changed.result.isError, false, JSON.stringify(changed.result));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(conf, 'settings.json'), 'utf8')).values['module.weather-tool.units'], 'metric');
    assert.ok(fs.existsSync(path.join(conf, 'history.jsonl')), fs.readdirSync(conf).join(' '));
    assert.deepStrictEqual(await shown(), {units: 'metric', maxResults: 20});
  });

  // The folder is checked and granted by its real path; Node's permission
  // model checks a path as it is spelled, so the server writes the file
  // through the folder it was granted, not through a link to it.
  it('a settings file given through a link to a folder of its own: the settings tool writes it all the same', async function() {
    if (process.platform === 'win32') this.skip();
    const conf = path.join(home, 'conf');
    fs.mkdirSync(conf, {recursive: true});
    fs.symlinkSync(conf, path.join(home, 'to-conf'));
    await start('none', path.join(home, 'to-conf'));
    assert.deepStrictEqual(await shown(), {units: 'imperial', maxResults: 20}, withoutRedisNoise(io.err).slice(-2000));
    const changed = await settings({action: 'set', name: 'module.weather-tool.units', value: 'metric'});
    assert.strictEqual(changed.result.isError, false, JSON.stringify(changed.result));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(conf, 'settings.json'), 'utf8')).values['module.weather-tool.units'], 'metric');
    assert.ok(fs.existsSync(path.join(conf, 'history.jsonl')), fs.readdirSync(conf).join(' '));
  });

  it('a settings file whose folder holds the module folder: the start is refused, exit 2, saying why and what to do', async () => {
    const file = path.join(home, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {}}));
    const bad = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'),
      '--hardened', '--settingsFile', file, '--moduleSandbox', 'enforce'], {env: ceilingEnv('none')});
    let timer;
    const ended = await Promise.race([bad.exited, new Promise((resolve) => { timer = setTimeout(() => resolve('running'), 20000); })]);
    clearTimeout(timer);
    if (ended === 'running') await bad.stop();
    assert.strictEqual(ended.code, 2, withoutRedisNoise(bad.err));
    const real = fs.realpathSync.native(home);
    assert.ok(bad.err.includes(`--hardened: the settings file's folder, ${real}, holds `), withoutRedisNoise(bad.err));
    assert.ok(bad.err.includes('move the file (--settingsFile) into a folder of its own, one that doesn\'t hold countinghouse\'s installation, module folders or store'), withoutRedisNoise(bad.err));
  });
});
