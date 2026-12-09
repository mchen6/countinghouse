// countinghouse_settings: the user's own modules' on/off (ch-local's own.json beside the settings file), exactly a
// pack's top-level module's rule: a row each in get, marked own; turned off on request, never refused; turned on from
// conversation answered as a pack's is (a form where a client is tested, else the terminal command named, never
// applied); the operator ceiling's modules list judges it. A pack module of the same name keeps the switch.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const options = require('../../lib/cli-options');
const settingsTool = require('../../lib/settings-tool');
const NO_MODULES = {modules: {}};
const MiB = 1024 * 1024;
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-setown-']);

const SC = '@countinghouse/ch-pack-ci-failure-triage';
const OWN = 'my-tool';
const TREE = 'a'.repeat(64);
const CEILING_FILE = '/etc/countinghouse/ceiling.json';
const trusted = (c) => ({state: 'trusted', file: CEILING_FILE, ceiling: Object.assign({forbid: [], conversation: true}, c)});

describe('stdio 55: countinghouse_settings, the user\'s own modules\' on/off', () => {
  let home;
  let file;
  let saved;
  const writeOwn = (modules) => fs.writeFileSync(path.join(home, 'own.json'), JSON.stringify({v: 1, modules}));
  const ownEntry = (o = {}) => Object.assign({tree: TREE, version: '0.1.0', friendlyName: OWN, addedAt: '2026-01-01T00:00:00.000Z', from: '/home/u/src/my-tool'}, o);
  const make = (o = {}) => settingsTool.create(Object.assign({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'none'})}, o));
  const stored = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).values : {});
  const refused = async (p, code) => {
    let err = null;
    try { await p; } catch (e) { err = e; }
    assert.ok(err != null, `refused ${code}`);
    assert.strictEqual(err.code, code, err.message);
    return err;
  };

  before(() => { saved = {requestTimeout: options.requestTimeout, maxOutputBytes: options.maxOutputBytes, moduleSandbox: options.moduleSandbox, autoUpgrade: options.autoUpgrade}; });
  after(() => Object.assign(options, saved));
  beforeEach(() => {
    home = tmpDirs.mkdtemp('ch-setown-');
    file = path.join(home, 'settings.json');
    fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: {[SC]: {version: '1.0.0', role: 'scenario'}}, packs: {p0: {modules: {[SC]: '1.0.0'}}}}));
    Object.assign(options, {maxOutputBytes: 16 * MiB, requestTimeout: 30000, moduleSandbox: 'enforce', autoUpgrade: null});
  });

  it('get: a row for each own module, marked own, its version its code\'s short hash, after the packs\' in name order', async () => {
    writeOwn({[OWN]: ownEntry()});
    const rows = (await make().get()).settings.filter((r) => r.name.startsWith('enabled.'));
    assert.deepStrictEqual(rows.map((r) => r.name), [`enabled.${SC}`, `enabled.${OWN}`].sort());
    const r = rows.find((x) => x.module === OWN);
    assert.deepStrictEqual(r, {name: `enabled.${OWN}`, module: OWN, own: true, value: 'on', default: 'on', bounds: {enum: ['on', 'off']}, guarding: true, applies: 'now',
      loaded: false, version: TREE.slice(0, 12), tools: [], changes: 'at a terminal only'});
    assert.strictEqual(rows.find((x) => x.module === SC).own, undefined);
  });

  it('set: off is made on request and written, never refused; on again from conversation names the terminal command and changes nothing', async () => {
    writeOwn({[OWN]: ownEntry()});
    const tool = make();
    const off = await tool.set(`enabled.${OWN}`, 'off');
    assert.deepStrictEqual([off.name, off.old, off.new], [`enabled.${OWN}`, 'on', 'off']);
    assert.strictEqual(stored()[`enabled.${OWN}`], false);
    const err = await refused(tool.set(`enabled.${OWN}`, 'on'), 'SETTING_NEEDS_CONFIRMATION');
    assert.match(err.message, /settings set enabled\.my-tool on/);
    assert.strictEqual(stored()[`enabled.${OWN}`], false, 'nothing applied');
  });

  it('the ceiling\'s modules list judges it: outside the list, its on is refused and its row fixed by the operator; its off still made', async () => {
    writeOwn({[OWN]: ownEntry()});
    const tool = make({ceiling: () => trusted({modules: [SC]})});
    const row = (await tool.get()).settings.find((r) => r.name === `enabled.${OWN}`);
    assert.strictEqual(row.changes, 'fixed by the operator');
    await tool.set(`enabled.${OWN}`, 'off');
    await refused(tool.set(`enabled.${OWN}`, 'on'), 'SETTING_FORBIDDEN_BY_CEILING');
  });

  it('a pack module of the same name keeps the switch: one row, the pack\'s', async () => {
    writeOwn({[SC]: ownEntry({friendlyName: 'ch-pack-ci-failure-triage'})});
    const rows = (await make().get()).settings.filter((r) => r.name === `enabled.${SC}`);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].own, undefined);
    assert.strictEqual(rows[0].version, '1.0.0');
  });

  it('own modules with no pack installed: their rows all the same', async () => {
    fs.unlinkSync(path.join(home, 'modules.json'));
    writeOwn({[OWN]: ownEntry()});
    const rows = (await make().get()).settings.filter((r) => r.name.startsWith('enabled.'));
    assert.deepStrictEqual(rows.map((r) => r.name), [`enabled.${OWN}`]);
  });

  it('an own.json that can\'t be read: no own row, said in a notice; the packs\' rows still come', async () => {
    fs.writeFileSync(path.join(home, 'own.json'), '{"v": 1, "modules": ');
    const got = await make().get();
    assert.deepStrictEqual(got.settings.filter((r) => r.name.startsWith('enabled.')).map((r) => r.name), [`enabled.${SC}`]);
    assert.strictEqual(got.notice, 'The list of your own modules could not be read, so their on/off settings are not listed: run `ch-local status` in your own terminal.');
    // (a name neither record holds, not serving: the record's to say, as with the packs' record unreadable)
    await refused(make().set('enabled.not-there', 'off'), 'SETTING_RECORD_UNREADABLE');
  });

  it('an own.json that can\'t be read: an own module serving is still turned off on request, as a pack\'s is with its record unreadable', async () => {
    fs.writeFileSync(path.join(home, 'own.json'), '{"v": 1, "modules": ');
    const tool = make({loadedTops: () => [{name: OWN, modules: [OWN], tools: ['my_tool_run']}]});
    const off = await tool.set(`enabled.${OWN}`, 'off');
    assert.deepStrictEqual([off.name, off.new], [`enabled.${OWN}`, 'off']);
    assert.strictEqual(stored()[`enabled.${OWN}`], false);
  });

  it('the packs\' record unreadable: the own modules\' rows still come, and the packs\' notice is said', async () => {
    fs.writeFileSync(path.join(home, 'modules.json'), '{"modules": ');
    writeOwn({[OWN]: ownEntry()});
    const got = await make().get();
    assert.deepStrictEqual(got.settings.filter((r) => r.name.startsWith('enabled.')).map((r) => r.name), [`enabled.${OWN}`]);
    assert.strictEqual(got.notice, 'The list of installed packs could not be read, so their on/off settings are not listed: run `ch-local status` in your own terminal.');
  });

  it('a loaded own module\'s version is the copy it was loaded from, not own.json\'s (re-added, not yet reloaded)', async () => {
    writeOwn({[OWN]: ownEntry({tree: 'b'.repeat(64)})});
    const loaded = path.join(home, 'own', OWN, 'c'.repeat(64));
    const tool = make({mm: {modules: {[OWN]: {modulePath: loaded}}}, loadedTops: () => [{name: OWN, modules: [OWN], tools: ['my_tool_run']}]});
    const r = (await tool.get()).settings.find((x) => x.name === `enabled.${OWN}`);
    assert.deepStrictEqual([r.loaded, r.version, r.tools], [true, 'c'.repeat(12), ['my_tool_run']]);
  });

  // (a name the switch's grammar can't hold: its record read as unreadable, said, never a get lost whole)
  it('an own.json name the on/off grammar can\'t hold: own.json read as unreadable, said; the packs\' rows still come', async () => {
    writeOwn({'-x': ownEntry(), [OWN]: ownEntry()});
    const got = await make().get();
    assert.deepStrictEqual(got.settings.filter((r) => r.name.startsWith('enabled.')).map((r) => r.name), [`enabled.${SC}`]);
    assert.strictEqual(got.notice, 'The list of your own modules could not be read, so their on/off settings are not listed: run `ch-local status` in your own terminal.');
  });

  it('a modules.json top-level name the grammar can\'t hold: its record read as unreadable, said; the own rows still come', async () => {
    fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: {Upper: {version: '1.0.0', role: 'scenario'}}, packs: {p0: {modules: {Upper: '1.0.0'}}}}));
    writeOwn({[OWN]: ownEntry()});
    const got = await make().get();
    assert.deepStrictEqual(got.settings.filter((r) => r.name.startsWith('enabled.')).map((r) => r.name), [`enabled.${OWN}`]);
    assert.strictEqual(got.notice, 'The list of installed packs could not be read, so their on/off settings are not listed: run `ch-local status` in your own terminal.');
  });

  it('modules.json unreadable: an own module own.json vouches for is turned off on request, loaded or not; its on stays refused; its row not said own', async () => {
    fs.writeFileSync(path.join(home, 'modules.json'), '{"modules": ');
    writeOwn({[OWN]: ownEntry()});
    const tool = make();
    const row = (await tool.get()).settings.find((r) => r.name === `enabled.${OWN}`);
    assert.deepStrictEqual([row.own, row.version, row.tools], [undefined, null, []]);
    await tool.set(`enabled.${OWN}`, 'off');
    assert.strictEqual(stored()[`enabled.${OWN}`], false);
    await refused(tool.set(`enabled.${OWN}`, 'on'), 'SETTING_RECORD_UNREADABLE');
  });

  it('own.json unreadable: a stored-off own module\'s on is refused, the record being unreadable', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {[`enabled.${OWN}`]: false}}));
    fs.writeFileSync(path.join(home, 'own.json'), '{"v": 1, "modules": ');
    await refused(make().set(`enabled.${OWN}`, 'on'), 'SETTING_RECORD_UNREADABLE');
  });

  it('an own module named like a pack\'s part: no row of its own; set answers as for the part, with own.json read or not', async () => {
    const PART = '@countinghouse/ch-access-github';
    fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: {[SC]: {version: '1.0.0', role: 'scenario'}, [PART]: {version: '1.0.0', role: 'part'}},
      packs: {p0: {modules: {[SC]: '1.0.0', [PART]: '1.0.0'}}}}));
    writeOwn({[PART]: ownEntry({friendlyName: 'ch-access-github'})});
    const rows = (await make().get()).settings.filter((r) => r.name.startsWith('enabled.'));
    assert.deepStrictEqual(rows.map((r) => r.name), [`enabled.${SC}`]);
    await refused(make().set(`enabled.${PART}`, 'off'), 'SETTING_UNKNOWN');
    fs.writeFileSync(path.join(home, 'own.json'), '{"v": 1, "modules": ');
    await refused(make().set(`enabled.${PART}`, 'off'), 'SETTING_UNKNOWN');
  });

  it('a shared runtime\'s session sees the own rows as a pack\'s, and makes an off the same way', async () => {
    writeOwn({[OWN]: ownEntry()});
    const ctx = {shared: true, session: 'd'.repeat(32), clientInfo: {name: 'claude-code', version: '2.1.323'}, capabilities: {elicitation: {form: {}}}};
    const rows = (await make().get(ctx)).settings.filter((r) => r.name.startsWith('enabled.'));
    const own = rows.find((r) => r.module === OWN);
    const pack = rows.find((r) => r.module === SC);
    assert.deepStrictEqual([own.own, own.changes], [true, pack.changes]);
  });

  tmpDirs.hooks();
});
