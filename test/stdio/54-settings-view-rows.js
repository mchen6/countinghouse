// countinghouse_settings get, server-free: every row says how a loosening of it goes (`changes`, the module rows'
// four values: on request, needs your confirmation, at a terminal only, fixed by the operator), from what set does with
// one; every page says how many paged rows there are in all (`total`); and a shared runtime's session whose own cap
// differs from the runtime-wide value says so (`runtime`, `override`).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const options = require('../../lib/cli-options');
const settingsTool = require('../../lib/settings-tool');
const sessionSettings = require('../../lib/session-settings');
const NO_MODULES = {modules: {}};
const MiB = 1024 * 1024;
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-setview-']);

// a list with a tested client (production's has none yet)
const TESTED = require('../../lib/elicitation-clients').listFrom({clients: [{name: 'claude-code', conditions: 'claude-code', tested: [{from: '2.1.323', before: '2.1.324'}]}]});
const SC = '@countinghouse/ch-pack-ci-failure-triage';
const CEILING_FILE = '/etc/countinghouse/ceiling.json';
const trusted = (c) => ({state: 'trusted', file: CEILING_FILE, ceiling: Object.assign({forbid: [], conversation: true}, c)});
const SIX = ['maxOutputBytes', 'requestTimeout', 'moduleSandbox', 'autoUpgrade', 'upgradeCheck', 'confirmAtTerminal'];

describe('stdio 54: countinghouse_settings get, its rows\' changes, the page total and a session\'s override', () => {
  let home;
  let file;
  let saved;
  const tops = (names) => fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: Object.fromEntries(names.map((m) => [m, {version: '1.0.0', role: 'scenario'}])),
    packs: Object.fromEntries(names.map((m, i) => [`p${i}`, {modules: {[m]: '1.0.0'}}]))}));
  const make = (o = {}) => settingsTool.create(Object.assign({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'none'})}, o));
  const changesOf = (answer) => Object.fromEntries(answer.settings.map((r) => [r.name, r.changes]));

  before(() => { saved = {requestTimeout: options.requestTimeout, maxOutputBytes: options.maxOutputBytes, moduleSandbox: options.moduleSandbox, autoUpgrade: options.autoUpgrade}; });
  after(() => Object.assign(options, saved));
  beforeEach(() => {
    home = tmpDirs.mkdtemp('ch-setview-');
    file = path.join(home, 'settings.json');
    tops([SC, 'a']);
    Object.assign(options, {maxOutputBytes: 16 * MiB, requestTimeout: 30000, moduleSandbox: 'enforce', autoUpgrade: null});
  });

  it('with no client tested: a cap\'s raise and a module turned on are a terminal\'s, as the sandbox, automatic upgrades and confirmations; the upgrade check is on request', async () => {
    const c = changesOf(await make().get());
    assert.deepStrictEqual(SIX.map((n) => c[n]), ['at a terminal only', 'at a terminal only', 'at a terminal only', 'at a terminal only', 'on request', 'at a terminal only']);
    assert.strictEqual(c[`enabled.${SC}`], 'at a terminal only');
    assert.strictEqual(c['enabled.a'], 'at a terminal only');
  });

  it('with a client tested: a cap\'s raise and a module turned on need the user\'s confirmation; the rest as before', async () => {
    const c = changesOf(await make({allowlist: TESTED}).get());
    assert.deepStrictEqual(SIX.map((n) => c[n]), ['needs your confirmation', 'needs your confirmation', 'at a terminal only', 'at a terminal only', 'on request', 'at a terminal only']);
    assert.strictEqual(c[`enabled.${SC}`], 'needs your confirmation');
  });

  it('the operator\'s ceiling: what it forbids, or a module outside its list, is fixed by the operator; conversation off leaves the terminal', async () => {
    let c = changesOf(await make({allowlist: TESTED, ceiling: () => trusted({forbid: ['moduleSandbox', 'confirmAtTerminal'], modules: [SC]})}).get());
    assert.strictEqual(c.moduleSandbox, 'fixed by the operator');
    assert.strictEqual(c.confirmAtTerminal, 'fixed by the operator');
    assert.strictEqual(c.autoUpgrade, 'at a terminal only');
    assert.strictEqual(c['enabled.a'], 'fixed by the operator');
    assert.strictEqual(c[`enabled.${SC}`], 'needs your confirmation');
    assert.strictEqual(c.maxOutputBytes, 'needs your confirmation');
    c = changesOf(await make({allowlist: TESTED, ceiling: () => trusted({conversation: false})}).get());
    assert.deepStrictEqual(SIX.map((n) => c[n]), ['at a terminal only', 'at a terminal only', 'at a terminal only', 'at a terminal only', 'on request', 'fixed by the operator']);
    assert.strictEqual(c[`enabled.${SC}`], 'at a terminal only');
  });

  // (ch-local refuses every loosening under such a ceiling too, so no row names the terminal)
  it('a ceiling that can\'t be trusted: every guarding row fixed by the operator; the upgrade check still on request', async () => {
    const c = changesOf(await make({allowlist: TESTED, ceiling: () => ({state: 'untrusted', file: CEILING_FILE, problem: 'others may write it'})}).get());
    assert.deepStrictEqual(SIX.map((n) => c[n]), ['fixed by the operator', 'fixed by the operator', 'fixed by the operator', 'fixed by the operator', 'on request', 'fixed by the operator']);
    assert.strictEqual(c[`enabled.${SC}`], 'fixed by the operator');
  });

  it('a cap already at the ceiling\'s own number is fixed by the operator; one under it is not', async () => {
    const c = changesOf(await make({allowlist: TESTED, ceiling: () => trusted({maxOutputBytes: 16 * MiB, requestTimeout: 60000})}).get());
    assert.strictEqual(c.maxOutputBytes, 'fixed by the operator');
    assert.strictEqual(c.requestTimeout, 'needs your confirmation');
  });

  describe('a shared runtime\'s session', () => {
    const S = 'c'.repeat(32);
    const ctx = {shared: true, session: S, clientInfo: {name: 'claude-code', version: '2.1.323'}, capabilities: {elicitation: {form: {}}}};
    beforeEach(() => {
      sessionSettings.resetForTests();
      sessionSettings.configure({ceiling: () => ({state: 'none'}), isLive: () => true});
    });
    afterEach(() => sessionSettings.resetForTests());

    it('the sandbox, automatic upgrades and the upgrade check are a terminal\'s; its caps and the modules\' on/off as in one of its own; confirmations as ever', async () => {
      const c = changesOf(await make({allowlist: TESTED}).get(ctx));
      assert.deepStrictEqual(SIX.map((n) => c[n]), ['needs your confirmation', 'needs your confirmation', 'at a terminal only', 'at a terminal only', 'at a terminal only', 'at a terminal only']);
      assert.strictEqual(c[`enabled.${SC}`], 'needs your confirmation');
    });

    // (the operator's ceiling first, wherever it is asked: never a terminal command ch-local then refuses)
    it('the operator\'s ceiling first: what it forbids, or one that can\'t be trusted, is fixed by the operator, not the terminal\'s', async () => {
      let c = changesOf(await make({allowlist: TESTED, ceiling: () => trusted({forbid: ['moduleSandbox', 'autoUpgrade']})}).get(ctx));
      assert.deepStrictEqual([c.moduleSandbox, c.autoUpgrade, c.upgradeCheck], ['fixed by the operator', 'fixed by the operator', 'at a terminal only']);
      c = changesOf(await make({allowlist: TESTED, ceiling: () => ({state: 'untrusted', file: CEILING_FILE, problem: 'others may write it'})}).get(ctx));
      assert.deepStrictEqual(SIX.map((n) => c[n]), ['fixed by the operator', 'fixed by the operator', 'fixed by the operator', 'fixed by the operator', 'at a terminal only', 'fixed by the operator']);
    });

    it('its own lowering where the ceiling turns conversation off: nothing moves it but the session\'s end, so fixed by the operator', async () => {
      sessionSettings.set(S, 'requestTimeout', 10000);
      const r = (await make({ceiling: () => trusted({conversation: false})}).get(ctx)).settings.find((x) => x.name === 'requestTimeout');
      assert.deepStrictEqual([r.value, r.override, r.changes], [10000, 'this session', 'fixed by the operator']);
    });

    it('a cap of its own, apart from the runtime-wide one: value is what it runs with, the runtime\'s beside it, marked as this session\'s', async () => {
      const row = async (n) => (await make().get(ctx)).settings.find((r) => r.name === n);
      let r = await row('maxOutputBytes');
      assert.deepStrictEqual([r.value, r.runtime, r.override], [16 * MiB, undefined, undefined]);
      sessionSettings.set(S, 'maxOutputBytes', 4 * MiB);
      r = await row('maxOutputBytes');
      assert.deepStrictEqual([r.value, r.runtime, r.override], [4 * MiB, 16 * MiB, 'this session']);
      // (the other cap, not its own: no marker)
      r = await row('requestTimeout');
      assert.deepStrictEqual([r.value, Object.prototype.hasOwnProperty.call(r, 'runtime'), Object.prototype.hasOwnProperty.call(r, 'override')], [30000, false, false]);
      // (its own lowering: undone on request, up to the runtime's value -- the terminal's command never moves it)
      assert.strictEqual((await row('maxOutputBytes')).changes, 'on request');
      // (one of its own equal to the runtime's: nothing to mark)
      sessionSettings.set(S, 'requestTimeout', 30000);
      r = await row('requestTimeout');
      assert.deepStrictEqual([Object.prototype.hasOwnProperty.call(r, 'runtime'), Object.prototype.hasOwnProperty.call(r, 'override')], [false, false]);
    });
  });

  it('every page says how many paged rows there are in all: the first and a later one alike', async () => {
    const names = Array.from({length: 70}, (_, i) => `m${String(i).padStart(2, '0')}`);
    tops(names);
    const tool = make();
    const first = await tool.get();
    assert.strictEqual(first.total, 70);
    assert.strictEqual(first.settings.length, SIX.length + 64);
    const next = await tool.get({}, {cursor: first.nextCursor});
    assert.strictEqual(next.total, 70);
    assert.strictEqual(next.settings.length, 6);
    // (none installed: no paged rows, said as 0)
    tops([]);
    assert.strictEqual((await tool.get()).total, 0);
  });

  tmpDirs.hooks();
});

// The tool's description, word for word (a change is a business review): it names the three values a
// row's changes can hold while no client is tested, and keeps a loosening the user's own, in their own terminal
describe('stdio 54: the settings tool\'s description', () => {
  let was;
  before(() => { was = {singleIdentity: options.singleIdentity, settingsFile: options.settingsFile}; Object.assign(options, {singleIdentity: true, settingsFile: '/x/settings.json'}); });
  after(() => Object.assign(options, was));
  it('says what get lists, how a loosening is made, the session\'s marker and the paging, word for word', () => {
    const tool = require('../../lib/mcp/tool-registry').platformTools().find((t) => t.name === 'countinghouse_settings');
    assert.strictEqual(tool.description, 'Read or change this countinghouse\'s settings within their bounds: get lists each setting, its bounds, how a loosening of it is made (changes: on request, at a terminal only, or fixed by the operator), and the last 50 entries of the settings history; set changes one. '
      + 'It can tighten a guarding setting (a smaller output cap, a shorter timeout, a module turned off) but loosen one only as its row\'s changes says; otherwise only the user does that, with the ch-local command, in their own terminal. '
      + 'On a runtime that serves several sessions, a value this session holds apart from the others is marked (override: this session, the runtime\'s value beside it), and the session can undo its own lowering, up to the value for all sessions. '
      + 'A loaded module\'s own settings are listed too, as module.<package>.<setting> (64 rows a call, the modules\' on/off rows first; total counts these rows in all; pass nextCursor back as cursor for more): '
      + 'an enum, number or true/false one changes on request; text, and any the module marks, are changed only by the user, with the ch-local command, in their own terminal. Ask the user before changing one.');
  });
});
