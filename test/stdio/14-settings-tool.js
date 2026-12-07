// countinghouse_settings (packs in place, part 2, plan Task A5), server-free:
// the allowlist and its bounds, never loosening a guard, and ch-local's
// settings protocol (ch-local docs/development/settings.md): the file, the
// settings.lock, and the history appended first.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const options = require('../../lib/cli-options');
const settingsTool = require('../../lib/settings-tool');
// the module manager the tool reads what is loaded from (#449's high
// review, round 6, 8): none loaded here
const NO_MODULES = {modules: {}};

const MiB = 1024 * 1024;


// a top-level module's on/off (M5b)
const SC = '@countinghouse/ch-pack-ci-failure-triage';
const EN = `enabled.${SC}`;
const core = (a) => ({name: a.name, old: a.old, new: a.new, applies: a.applies});

// this file's temporary trees, under test/.tmp and removed
// (test/helpers/test-tmp.js forFile); nothing left in os.tmpdir()
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-settings-']);
const {whenHardened} = require('../helpers/hardened-node');

describe('stdio 14: countinghouse_settings', () => {
  let home;
  let file;
  let tool;
  let saved;
  const history = () => fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const stored = () => JSON.parse(fs.readFileSync(file, 'utf8')).values;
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
    home = tmpDirs.mkdtemp('ch-settings-');
    file = path.join(home, 'settings.json');
    // ch-local's record beside it: the installed top-level modules a
    // module's on/off names (M5b: enabled.<module>; no setting is a pack's)
    // (each the scenario of a pack of its own: ch-local's top-level rule)
    const tops = [SC, 'a', 'b', 'made-up', 'other'];
    fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: Object.fromEntries(tops.map((m) => [m, {version: '1.0.0', role: 'scenario'}])),
      packs: Object.fromEntries(tops.map((m, i) => [`p${i}`, {modules: {[m]: '1.0.0'}}]))}));
    tool = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200});
    // the runtime on its defaults at each case's start, whatever the case
    // before (or a file run before this one, #285) left: a cap's value is
    // what the runtime runs with (the timeout as ch-local starts it, 60 s)
    Object.assign(options, {maxOutputBytes: 16 * MiB, requestTimeout: 60000, moduleSandbox: 'enforce', autoUpgrade: null});
  });

  // (the row says the mode this runtime runs, as a cap's says its value; the file's beside it, as
  // stored, where the two differ: a change waiting for the next start, or a mode given at the start. Without workers it runs off)
  it('get: moduleSandbox is the mode the runtime runs, and the file\'s value is stored beside it where they differ', async () => {
    const row = async () => (await tool.get()).settings.find((x) => x.name === 'moduleSandbox');
    const of = (r) => ({value: r.value, stored: r.stored, has: Object.prototype.hasOwnProperty.call(r, 'stored')});
    assert.deepStrictEqual(of(await row()), {value: 'enforce', stored: undefined, has: false});
    options.moduleSandbox = 'audit'; assert.deepStrictEqual(of(await row()), {value: 'audit', stored: undefined, has: false});   // (given at the start, nothing stored)
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {moduleSandbox: 'enforce'}}));   // (stored for the next start: a terminal change)
    assert.deepStrictEqual(of(await row()), {value: 'audit', stored: 'enforce', has: true});
    options.moduleSandbox = 'off'; const r = await row();
    assert.deepStrictEqual(of(r), {value: 'off', stored: 'enforce', has: true}); assert.deepStrictEqual(r.bounds, {enum: ['enforce', 'audit']});   // (set's bounds stay)
    options.moduleSandbox = 'enforce'; assert.deepStrictEqual(of(await row()), {value: 'enforce', stored: undefined, has: false});
  });

  // (and set judges it as get shows it: a mode that differs from what runs is stored for the next start, said from what runs; never a
  // "done" from the file's default while the row goes on showing another)
  it('set: moduleSandbox asked for other than what runs, with nothing stored, is stored for the next start, from what runs', async () => {
    options.moduleSandbox = 'audit';
    const a = await tool.set('moduleSandbox', 'enforce');
    assert.deepStrictEqual(core(a), {name: 'moduleSandbox', old: 'audit', new: 'enforce', applies: 'next start'});
    assert.strictEqual(stored().moduleSandbox, 'enforce');
    const row = (await tool.get()).settings.find((x) => x.name === 'moduleSandbox');
    assert.deepStrictEqual([row.value, row.stored], ['audit', 'enforce']);
    assert.deepStrictEqual(history().map((h) => [h.setting, h.old, h.new]), [['moduleSandbox', 'audit', 'enforce']]);
    // (ch-local's next start replays the history: an unlabelled change ({setting, new}) sets the value, and the file must say the
    // same, or it reports a change made outside ch-local (ch-local lib/outside-edits.js); `old` is not compared)
    const line = history()[0]; assert.strictEqual(Object.prototype.hasOwnProperty.call(line, 'change'), false); assert.strictEqual(line.new, stored().moduleSandbox);
    // (again: the file has it already, nothing more is written or recorded)
    await tool.set('moduleSandbox', 'enforce'); assert.strictEqual(history().length, 1);
  });

  // autoUpgrade is ch-local's to run: the value the tool shows is the one ch-local gave this runtime at its start
  // (--autoUpgrade: on only once ch-local has told the user, the ceiling applied), the file's beside it where the two differ.
  // A runtime given none (a bare runtime) shows the default, off.
  it('get: autoUpgrade is the value ch-local gave the runtime, the file\'s stored beside it where they differ; given none, off', async () => {
    const row = async () => (await tool.get()).settings.find((x) => x.name === 'autoUpgrade');
    const of = (r) => ({value: r.value, stored: r.stored, has: Object.prototype.hasOwnProperty.call(r, 'stored')});
    assert.deepStrictEqual(of(await row()), {value: 'off', stored: undefined, has: false});
    assert.strictEqual((await row()).default, 'off', 'a bare runtime: its own default');
    options.autoUpgrade = true; assert.deepStrictEqual(of(await row()), {value: 'on', stored: undefined, has: false});
    // (its default where the launcher gave it: what the launcher decides at each start; a bare runtime's, off)
    assert.strictEqual((await row()).default, 'set at start');
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {autoUpgrade: false}}));   // (a terminal change, for the next start)
    assert.deepStrictEqual(of(await row()), {value: 'on', stored: 'off', has: true});
    options.autoUpgrade = false; assert.deepStrictEqual(of(await row()), {value: 'off', stored: undefined, has: false});
  });

  // (--autoUpgrade: on or off, the same value if given twice (--hardened's relaunch gives every flag twice); none given,
  // null (the tool's default, off); a bare flag, two values that differ, or any other value stops the start (framework.js)
  // and until then reads as none given: never on by a value it could not read)
  it('--autoUpgrade: on or off, the same value if repeated; none given, null; any other value refused, read as none given', () => {
    // (every option restored after, as it was: setOptions resets them all)
    const was = options.getOptions();
    try {
      options.setOptions({workerThread: false});
      assert.deepStrictEqual([options.autoUpgrade, options.autoUpgradeInvalid], [null, null]);
      // (one value, or the same one repeated, as --hardened's relaunch gives every flag twice)
      for (const [v, want] of [['on', true], ['off', false], [['on', 'on'], true], [['off', 'off'], false]]) {
        options.setOptions({workerThread: false, autoUpgrade: v});
        assert.deepStrictEqual([options.autoUpgrade, options.autoUpgradeInvalid], [want, null], JSON.stringify(v));
      }
      // (fail closed: a bare --autoUpgrade, which minimist gives as true, and two values that differ are refused,
      // never read as on -- the Fable high review, F5)
      // (true and false too: the words are on and off, as getOptions gives them back)
      for (const [v, said] of [['yes', 'yes'], ['OFF', 'OFF'], ['true', 'true'], ['false', 'false'], ['', ''], [0, 0], [1, 1], [true, true], [false, false],
        [['off', 'on'], 'off,on'], [['bogus', 'on'], 'bogus,on']]) {
        options.setOptions({workerThread: false, autoUpgrade: v});
        assert.deepStrictEqual([options.autoUpgrade, options.autoUpgradeInvalid], [null, {name: 'autoUpgrade', value: said, what: 'on or off'}], JSON.stringify(v));
      }
      // (a round trip through getOptions keeps what was given)
      options.setOptions({workerThread: false, autoUpgrade: 'on'});
      options.setOptions(options.getOptions());
      assert.deepStrictEqual([options.autoUpgrade, options.autoUpgradeInvalid], [true, null]);
    } finally {
      options.setOptions(was);
    }
  });

  // (the re-check of #629, N1: minimist overwrites a bare flag's true with a later value, so the tokens themselves are judged
  // -- real token lists parsed as framework.js parses them)
  it('--autoUpgrade\'s raw tokens: a bare one or --no-autoUpgrade is refused, even where a later value hides it', () => {
    const minimist = require('minimist');
    const judge = (tokens) => options.autoUpgradeTokensProblem(tokens, minimist(tokens, {string: ['authConfigPath']}).autoUpgrade);
    for (const ok of [[], ['--autoUpgrade', 'on'], ['--autoUpgrade=off'], ['--autoUpgrade', 'on', '--autoUpgrade', 'on'], ['--stdio', '--', '--autoUpgrade']]) {
      assert.strictEqual(judge(ok), null, JSON.stringify(ok));
    }
    for (const [bad, why] of [[['--autoUpgrade', '--autoUpgrade', 'on'], 'no value'], [['--autoUpgrade'], null], [['--no-autoUpgrade', '--autoUpgrade', 'on'], '--no-autoUpgrade'],
      [['--no-autoUpgrade'], '--no-autoUpgrade'], [['--autoUpgrade', 'on', '--autoUpgrade'], null]]) {
      const problem = judge(bad);
      // (a bare one alone parses as true, and a bare one after a value as [on, true]: its tokens agree, and setOptions
      // refuses the value; never taken as on)
      if (why == null) { assert.strictEqual(problem, null); options.setOptions({workerThread: false, autoUpgrade: minimist(bad).autoUpgrade}); assert.strictEqual(options.autoUpgrade, null); continue; }
      assert.ok(problem != null && problem.includes(why), `${JSON.stringify(bad)}: ${problem}`);
    }
    options.setOptions({workerThread: false});
  });

  // (and set judges it from what it was given, as get shows it: on is no change, off a tightening that is written even though off
  // is the bare default (ch-local reads nothing stored as on), and on from a stored off the loosening, from a terminal only)
  it('set: autoUpgrade given on, nothing stored: on changes nothing, off is written, on from the stored off loosens a guard', async () => {
    options.autoUpgrade = true;
    assert.deepStrictEqual(core(await tool.set('autoUpgrade', 'on')), {name: 'autoUpgrade', old: 'on', new: 'on', applies: 'next start'});
    assert.strictEqual(fs.existsSync(file), false, 'nothing written');
    assert.strictEqual(fs.existsSync(path.join(home, 'history.jsonl')), false, 'nothing recorded');
    assert.deepStrictEqual(core(await tool.set('autoUpgrade', 'off')), {name: 'autoUpgrade', old: 'on', new: 'off', applies: 'next start'});
    assert.strictEqual(stored().autoUpgrade, false);
    assert.deepStrictEqual(history().map((h) => [h.setting, h.old, h.new]), [['autoUpgrade', true, false]]);
    // (the next start: ch-local reads the stored off and gives off)
    options.autoUpgrade = false;
    await refused(tool.set('autoUpgrade', 'on'), 'SETTING_LOOSENS_A_GUARD');
    assert.strictEqual(stored().autoUpgrade, false);
  });

  // (the medium on autoUpgrade's start value: a change is judged from the file's value where one is stored -- a terminal
  // change this start is for the next -- and only with nothing stored from what was given; never as a change "this start",
  // which a runtime can't make)
  it('set: autoUpgrade given on, the file storing off: off changes nothing; on from the stored off loosens a guard', async () => {
    options.autoUpgrade = true;
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {autoUpgrade: false}}));
    assert.deepStrictEqual(core(await tool.set('autoUpgrade', 'off')), {name: 'autoUpgrade', old: 'off', new: 'off', applies: 'next start'});
    assert.strictEqual(fs.existsSync(path.join(home, 'history.jsonl')), false, 'nothing recorded');
    await refused(tool.set('autoUpgrade', 'on'), 'SETTING_LOOSENS_A_GUARD');
    assert.strictEqual(stored().autoUpgrade, false);
  });

  // (the Fable high review of the start value, F1: with nothing stored, an off is always written -- given off, none given,
  // or a forbidding ceiling -- since ch-local reads nothing stored as on once the user is told; only a stored off keeps an off)
  it('set: autoUpgrade off with nothing stored is written, whatever the baseline', async () => {
    for (const given of [false, null]) {
      fs.rmSync(file, {force: true});
      options.autoUpgrade = given;
      assert.deepStrictEqual(core(await tool.set('autoUpgrade', 'off')), {name: 'autoUpgrade', old: 'off', new: 'off', applies: 'next start'}, `given ${given}`);
      assert.strictEqual(stored().autoUpgrade, false, `given ${given}: written`);
      // (a stored off keeps an off: no second write)
      const lines = history().length;
      await tool.set('autoUpgrade', 'off');
      assert.strictEqual(history().length, lines, `given ${given}: the stored off kept`);
    }
  });

  // (ch-local's record is read once a get, so the rows and the notice say the same of it, even while ch-local rewrites it)
  it('get reads ch-local\'s record of the installed modules once', async () => {
    const was = fs.readFileSync; let reads = 0;
    fs.readFileSync = function (f, ...a) { if (String(f).endsWith('modules.json')) reads++; return was.call(this, f, ...a); };
    try { await tool.get(); } finally { fs.readFileSync = was; }
    assert.strictEqual(reads, 1);
  });

  // (ch-local's record there and unreadable lists no on/off rows, and says so, as the overview does)
  it('get: an unreadable record of the installed modules is said, and the runtime\'s rows still come', async () => {
    fs.writeFileSync(path.join(home, 'modules.json'), '{"modules": ');
    const got = await tool.get();
    assert.strictEqual(got.notice, 'The list of installed packs could not be read, so their on/off settings are not listed: run `ch-local status` in your own terminal.');
    assert.deepStrictEqual(got.settings.map((x) => x.name), ['maxOutputBytes', 'requestTimeout', 'moduleSandbox', 'autoUpgrade', 'upgradeCheck', 'confirmAtTerminal']);
    // (a record that reads: no notice, the rows back)
    fs.writeFileSync(path.join(home, 'modules.json'), JSON.stringify({modules: {[SC]: {version: '1.0.0', role: 'scenario'}}, packs: {p0: {modules: {[SC]: '1.0.0'}}}}));
    const again = await tool.get();
    assert.strictEqual(Object.prototype.hasOwnProperty.call(again, 'notice'), false); assert.ok(again.settings.some((x) => x.name === EN));
  });

  it('get, with no file: every setting at its default, with its bounds, whether it guards, and when it applies', async () => {
    const got = await tool.get();
    const byName = Object.fromEntries(got.settings.map((s) => [s.name, s]));
    // 16 MiB: the approved default (maintainer's decision, 2026-11-15)
    assert.deepStrictEqual(byName.maxOutputBytes, {name: 'maxOutputBytes', value: 16 * MiB, default: 16 * MiB, bounds: {min: MiB, max: 256 * MiB}, guarding: true, applies: 'now', changes: 'at a terminal only'});
    assert.deepStrictEqual(byName.requestTimeout, {name: 'requestTimeout', value: 60000, default: 60000, bounds: {min: 5000, max: 120000}, guarding: true, applies: 'now', changes: 'at a terminal only'});
    assert.deepStrictEqual(byName.moduleSandbox.bounds, {enum: ['enforce', 'audit']});
    assert.strictEqual(byName.moduleSandbox.default, 'enforce');
    assert.strictEqual(byName.moduleSandbox.applies, 'next start');
    assert.strictEqual(byName.upgradeCheck.guarding, false);
    assert.strictEqual(byName.locale, undefined, 'no language setting');
    assert.deepStrictEqual(got.history, []);
  });

  it('every allowlisted setting is set within its bounds, stored as ch-local stores it, the history line first', async () => {
    assert.deepStrictEqual(await tool.set('maxOutputBytes', '4MiB'), {name: 'maxOutputBytes', old: 16 * MiB, new: 4 * MiB, applies: 'now'});
    assert.deepStrictEqual(await tool.set('requestTimeout', '20s'), {name: 'requestTimeout', old: 60000, new: 20000, applies: 'now'});
    await tool.set('upgradeCheck', 'never');
    await tool.set('upgradeCheck', 'daily');
    // the current value again: a no-op, neither written nor recorded
    await tool.set('moduleSandbox', 'enforce');
    // (autoUpgrade off with nothing stored is written, whatever this runtime shows: ch-local reads nothing stored as on
    // once it has told the user -- the Fable high review of the start value, F1)
    await tool.set('autoUpgrade', 'off');
    await tool.set('upgradeCheck', 'weekly');
    assert.deepStrictEqual(core(await tool.set(EN, 'off')), {name: EN, old: 'on', new: 'off', applies: 'now'});
    assert.deepStrictEqual(stored(), {maxOutputBytes: 4 * MiB, requestTimeout: 20000, autoUpgrade: false, upgradeCheck: 'weekly', [EN]: false});
    const h = history();
    assert.strictEqual(h.length, 7);
    assert.deepStrictEqual((({by, setting, old, new: n}) => ({by, setting, old, new: n}))(h[0]), {by: 'settings tool', setting: 'maxOutputBytes', old: 16 * MiB, new: 4 * MiB});
    assert.ok(h.every((e) => e.loosened === undefined));
    assert.strictEqual((await tool.get()).history.length, 7);
  });

  // (the language setting is gone: a file an earlier ch-local wrote with it
  // is read as any file holding a key this runtime does not know)
  it('a settings file still holding `locale` works: the key ignored, and kept', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {locale: 'en'}}));
    assert.ok(!(await tool.get()).settings.some((e) => e.name === 'locale'));
    await tool.set('requestTimeout', '20s');
    assert.deepStrictEqual(stored(), {locale: 'en', requestTimeout: 20000});
  });

  it('a value out of bounds: SETTING_OUT_OF_BOUNDS, with the bounds; nothing changed', async () => {
    const en = await refused(tool.set('maxOutputBytes', '1KiB'), 'SETTING_OUT_OF_BOUNDS');
    assert.match(en.message, /The value 1KiB for maxOutputBytes is outside the allowed range \(1048576 to 268435456\); nothing was changed/);
    const word = await refused(tool.set('requestTimeout', 'soon'), 'SETTING_OUT_OF_BOUNDS');
    assert.match(word.message, /The value soon for requestTimeout is outside the allowed range \(5000 to 120000\); nothing was changed/);
    await refused(tool.set('upgradeCheck', 'hourly'), 'SETTING_OUT_OF_BOUNDS');
    await refused(tool.set('locale', 'en'), 'SETTING_UNKNOWN');
    assert.ok(!fs.existsSync(file));
  });

  it('an unknown name: SETTING_UNKNOWN', async () => {
    const err = await refused(tool.set('apiKey', 'x'), 'SETTING_UNKNOWN');
    assert.match(err.message, /There is no setting named apiKey/);
    await refused(tool.set('pack.../x', 'off'), 'SETTING_UNKNOWN');
  });

  // Part 3, section 1: what conversation may ask for, and what it may not
  it('a raised cap or timeout, or a module turned on: SETTING_NEEDS_CONFIRMATION, naming the command; the file is unchanged', async () => {
    await tool.set('maxOutputBytes', '2MiB');
    await tool.set('requestTimeout', '10s');
    await tool.set(EN, 'off');
    const before = fs.readFileSync(file, 'utf8');
    for (const [name, value, command] of [['maxOutputBytes', '4MiB', 'maxOutputBytes 4MiB'], ['requestTimeout', '15000', 'requestTimeout 15s'], [EN, 'on', `${EN} on`]]) {
      const err = await refused(tool.set(name, value), 'SETTING_NEEDS_CONFIRMATION');
      assert.match(err.message, new RegExp(`needs your own confirmation; nothing was changed\\. To allow this, run \`ch-local settings set ${command.replace(/[./@]/g, '\\$&')}\` in a terminal yourself`));
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    // each asked for and not confirmed: in the history (asked, never old/new), unchanged
    // (a client not on the tested-client list gets no form: part 3 P2, the reason recorded)
    const asked = history().filter((h) => h.change === 'not confirmed (not on the tested-client list)').map((h) => h.setting);
    assert.deepStrictEqual(asked, ['maxOutputBytes', 'requestTimeout', EN]);
  });

  // (the dry run, walk step 9) ch-local is on no PATH: with the home's
  // launcher in the held-back file, the command a refusal names is
  // `node "<launcher>" settings set ...`, as countinghouse_load_module's and
  // the overview's are; without one, the bare form as before
  it('with ch-local\'s launcher known, a refusal names the command through it', async () => {
    const heldBack = require('../../lib/held-back');
    const kept = {heldBackFile: options.heldBackFile, settingsFile: options.settingsFile};
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin', 'ch-local.js'), '// launcher');
    const launcher = fs.realpathSync.native(path.join(home, 'bin', 'ch-local.js'));
    const held = path.join(home, 'held-back.json');
    // (private as ch-local writes it: 0600, or on Windows this user's ACL
    // alone -- a file a test writes inherits its folder's, which the read
    // refuses; #536's Windows leg)
    require('../helpers/private-auth').writePrivate(held, JSON.stringify({v: 1, modules: [], launcher}));
    Object.assign(options, {heldBackFile: held, settingsFile: file});
    heldBack.resetForTests();
    try {
      // (no read awaited first: the tool waits for the list's first read
      // itself -- the medium on this fix, 1)
      // (and a settings file that cannot be used: its reset command, the same way)
      fs.writeFileSync(file, '{');
      const bad = await refused(tool.set('requestTimeout', '20s'), 'SETTINGS_FILE_INVALID');
      assert.ok(bad.message.includes(`reset it with \`node "${launcher}" settings reset\` in a terminal`), bad.message);
      // (the action a client calls first answers it too: what the load's
      // refusal below points at -- #538, business's read)
      const read = await refused(tool.get(), 'SETTINGS_FILE_INVALID');
      assert.ok(read.message.includes(`reset it with \`node "${launcher}" settings reset\` in a terminal`), read.message);
      // (a module's load keeps the file's problem alone: no command, no path
      // outside the module's root -- the medium on the follow-ups, 3)
      const ms = require('../../lib/module-settings');
      const M = {name: 'm', version: '1.0.0', countinghouse: {settings: {r: {type: 'string'}}}};
      const keptSingle = options.singleIdentity;
      try {
        options.singleIdentity = true;
        const state = ms.stateFor('m', M, {operator: false, net: []});
        assert.strictEqual(state.refusedWhy, 'it is not JSON');
        assert.strictEqual(state.refused.message, 'Module load failed: m: the settings file cannot be used (it is not JSON). The countinghouse_settings tool says how the user can fix it.');
        assert.ok(!state.refused.message.includes(home) && !/settings reset/.test(state.refused.message), state.refused.message);
        // (where the tool is not listed, the sentence about it is not said)
        options.singleIdentity = false;
        assert.strictEqual(ms.stateFor('m', M, {operator: false, net: []}).refused.message, 'Module load failed: m: the settings file cannot be used (it is not JSON).');
        // (another reason, under the same prefix)
        options.singleIdentity = true;
        assert.strictEqual(ms.stateFor('m', M, {operator: false, net: [], raw: {}, ceiling: {state: 'untrusted', problem: 'x'}}).refused.message,
          'Module load failed: m: its settings: the operator\'s ceiling cannot be trusted (x)');
      } finally {
        options.singleIdentity = keptSingle;
      }
      fs.rmSync(file);
      for (const [name, value, command] of [['maxOutputBytes', '64MiB', 'maxOutputBytes 64MiB'], ['requestTimeout', '90s', 'requestTimeout 90s'], [EN, 'on', `${EN} on`]]) {
        if (name === EN) await tool.set(EN, 'off');
        const err = await refused(tool.set(name, value), 'SETTING_NEEDS_CONFIRMATION');
        assert.ok(err.message.includes(`run \`node "${launcher}" settings set ${command}\` in a terminal yourself`), err.message);
      }
      assert.strictEqual(heldBack.list().launcher, launcher, 'the launcher taken');
    } finally {
      Object.assign(options, kept);
      heldBack.resetForTests();
    }
  });

  it('the sandbox and automatic upgrades are loosened from a terminal only: SETTING_LOOSENS_A_GUARD, naming the command', async () => {
    const loosenings = [['autoUpgrade', 'on'], ['moduleSandbox', 'audit']];
    for (const [name, value] of loosenings) {
      const err = await refused(tool.set(name, value), 'SETTING_LOOSENS_A_GUARD');
      assert.match(err.message, new RegExp(`Changing ${name} to ${value} would loosen a guarding setting, which can only be done from a terminal.*run \`ch-local settings set ${name} ${value}\``));
    }
    assert.ok(!fs.existsSync(file));
    // recorded (spec section 5: the strongest sign of an injected prompt), as asked, never as a change
    assert.deepStrictEqual(history().map((h) => [h.setting, h.change, h.old, h.new]), loosenings.map(([name]) => [name, 'refused, terminal only', undefined, undefined]));
    // asked again: one entry per kind, the count written before the next change
    for (let i = 0; i < 3; i++) await refused(tool.set('autoUpgrade', 'on'), 'SETTING_LOOSENS_A_GUARD');
    await tool.set('upgradeCheck', 'never');
    assert.deepStrictEqual(history().filter((h) => h.setting === 'autoUpgrade').map((h) => [h.change, h.count]), [['refused, terminal only', undefined], ['refused, terminal only, asked again', 3]]);
    // off is never a value
    await refused(tool.set('moduleSandbox', 'off'), 'SETTING_OUT_OF_BOUNDS');
  });

  // ch-local's confirmAtTerminal (lib/confirm-rule.js there): whether its weakening changes are confirmed at a
  // terminal. Off is a loosening, from a terminal only, never from conversation; on is a tightening, never refused
  it('confirmAtTerminal: listed on by default; off is a terminal\'s only; on is never refused', async () => {
    const row = (await tool.get()).settings.find((s) => s.name === 'confirmAtTerminal');
    assert.deepStrictEqual(row, {name: 'confirmAtTerminal', value: 'on', default: 'on', bounds: {enum: ['on', 'off']}, guarding: true, applies: 'now', changes: 'at a terminal only'});
    const err = await refused(tool.set('confirmAtTerminal', 'off'), 'SETTING_LOOSENS_A_GUARD');
    assert.match(err.message, /Changing confirmAtTerminal to off would loosen a guarding setting, which can only be done from a terminal.*run `ch-local settings set confirmAtTerminal off`/);
    assert.ok(!fs.existsSync(file));
    assert.deepStrictEqual(history().map((h) => [h.setting, h.change]), [['confirmAtTerminal', 'refused, terminal only']]);
    // (turned off at a terminal, as ch-local records it: the tool turns it back on, a tightening, recorded as its own change)
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    assert.deepStrictEqual(core(await tool.set('confirmAtTerminal', 'on')), {name: 'confirmAtTerminal', old: 'off', new: 'on', applies: 'now'});
    assert.strictEqual(stored().confirmAtTerminal, true);
    const line = history().pop();
    assert.deepStrictEqual([line.by, line.setting, line.old, line.new, line.loosened, line.change], ['settings tool', 'confirmAtTerminal', false, true, undefined, undefined]);
  });

  // What ch-local applies, shown (the medium on the settings tool's confirmAtTerminal): a stored off the history
  // doesn't count (a hand edit), or one the ceiling keeps on, is shown on, the stored off beside it
  it('confirmAtTerminal in get: a stored off shows off only as ch-local counts it, and only where the ceiling allows it', async () => {
    const row = async (t = tool) => (await t.get()).settings.find((s) => s.name === 'confirmAtTerminal');
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    // (a hand edit: no line counts it)
    assert.deepStrictEqual([(await row()).value, (await row()).stored], ['on', 'off']);
    // (ch-local's own loosening, confirmed at a terminal)
    fs.writeFileSync(path.join(home, 'history.jsonl'), `${JSON.stringify({by: 'cli', setting: 'confirmAtTerminal', old: true, new: false, loosened: true, confirmed: 'cli'})}\n`);
    assert.deepStrictEqual([(await row()).value, (await row()).stored, (await row()).bounds], ['off', undefined, {enum: ['on', 'off']}]);
    // (a ceiling that forbids it, by name or by "conversation": false, or can't be trusted: on, its bounds on only)
    for (const ceilingOf of [{state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['confirmAtTerminal'], conversation: true}},
      {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: false}},
      {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it is writable by others'}]) {
      const under = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ceilingOf});
      assert.deepStrictEqual([(await row(under)).value, (await row(under)).stored, (await row(under)).bounds], ['on', 'off', {enum: ['on']}], JSON.stringify(ceilingOf));
    }
  });

  it('confirmAtTerminal off under "conversation": false is the ceiling\'s refusal, never a terminal command ch-local would refuse', async () => {
    const under = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200,
      ceiling: () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: false}})});
    await refused(under.set('confirmAtTerminal', 'off'), 'SETTING_FORBIDDEN_BY_CEILING');
    const byName = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200,
      ceiling: () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['confirmAtTerminal'], conversation: true}})});
    await refused(byName.set('confirmAtTerminal', 'off'), 'SETTING_FORBIDDEN_BY_CEILING');
    assert.ok(!fs.existsSync(file));
  });

  it('confirmAtTerminal on from a shared runtime\'s session: a tightening, never refused; off, still a terminal\'s', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    const shared = {shared: true, session: 'a', clientInfo: null, capabilities: null};
    assert.deepStrictEqual(core(await tool.set('confirmAtTerminal', 'on', 'settings tool', shared)), {name: 'confirmAtTerminal', old: 'off', new: 'on', applies: 'now'});
    assert.strictEqual(stored().confirmAtTerminal, true);
    // (its line names the session, every session's to read)
    assert.deepStrictEqual((({session, scope}) => ({session, scope}))(history().pop()), {session: 'a', scope: 'every session'});
    await refused(tool.set('confirmAtTerminal', 'off', 'settings tool', shared), 'SETTING_LOOSENS_A_GUARD');
  });

  // The history scan, from the table shared with ch-local (the same file there, read for its lib/confirm-rule.js)
  it('confirmAtTerminal: the history counts an off exactly as ch-local does (the shared table)', () => {
    const table = require('../fixtures/confirm-at-terminal-history.json');
    assert.ok(table.cases.length >= 15);
    const h = path.join(home, 'history.jsonl');
    for (const c of table.cases) {
      fs.writeFileSync(h, c.lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (c.lines.length > 0 ? '\n' : ''));
      assert.strictEqual(settingsTool.historyCountsOff(h), c.countsOff, c.name);
    }
  });

  // set judges confirmAtTerminal against what ch-local applies (the Fable high on #633, 2): off over a stored off it
  // doesn't count is a loosening from on, refused and recorded; on under any ceiling is applied
  it('confirmAtTerminal set: off over an uncounted or ceiling-kept off is refused and recorded; on is applied under any ceiling', async () => {
    const ceilings = {
      forbidden: {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: ['confirmAtTerminal'], conversation: true}},
      noConversation: {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {forbid: [], conversation: false}},
      untrusted: {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it is writable by others'}
    };
    const counted = `${JSON.stringify({by: 'cli', setting: 'confirmAtTerminal', old: true, new: false, loosened: true, confirmed: 'cli'})}\n`;
    // (a hand edit: off asked for again is a loosening from on, a terminal's)
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    await refused(tool.set('confirmAtTerminal', 'off'), 'SETTING_LOOSENS_A_GUARD');
    assert.deepStrictEqual(history().map((h) => [h.setting, h.change]), [['confirmAtTerminal', 'refused, terminal only']]);
    // (a counted off under a ceiling that keeps it on: the ceiling's refusal, recorded as the ceiling's)
    // (each in a home of its own: a request refused for the same reason is recorded once a start, per history)
    for (const [kind, code] of [['forbidden', 'SETTING_FORBIDDEN_BY_CEILING'], ['noConversation', 'SETTING_FORBIDDEN_BY_CEILING'], ['untrusted', 'SETTING_CEILING_UNTRUSTED']]) {
      const own = tmpDirs.mkdtemp('ch-settings-');
      const ownFile = path.join(own, 'settings.json');
      const ownLines = () => fs.readFileSync(path.join(own, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      fs.writeFileSync(path.join(own, 'history.jsonl'), counted);
      fs.writeFileSync(ownFile, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
      const under = settingsTool.create({mm: NO_MODULES, file: ownFile, lockWaitMs: 200, ceiling: () => ceilings[kind]});
      await refused(under.set('confirmAtTerminal', 'off'), code);
      assert.deepStrictEqual([ownLines().pop().change], ['refused by the ceiling'], kind);
      // (and on, a tightening, applied and stored under it)
      assert.deepStrictEqual(core(await under.set('confirmAtTerminal', 'on')), {name: 'confirmAtTerminal', old: 'off', new: 'on', applies: 'now'}, kind);
      assert.strictEqual(JSON.parse(fs.readFileSync(ownFile, 'utf8')).values.confirmAtTerminal, true, kind);
    }
    // (a counted off with no ceiling: off again is a no-op, nothing recorded)
    fs.writeFileSync(path.join(home, 'history.jsonl'), counted);
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {confirmAtTerminal: false}}));
    assert.deepStrictEqual(core(await tool.set('confirmAtTerminal', 'off')), {name: 'confirmAtTerminal', old: 'off', new: 'off', applies: 'now'});
    assert.strictEqual(history().length, 1);
  });

  it('a value equal to the current one changes nothing and records nothing', async () => {
    await tool.set('requestTimeout', '20s');
    const before = history().length;
    for (let i = 0; i < 5; i++) assert.deepStrictEqual(await tool.set('requestTimeout', '20s'), {name: 'requestTimeout', old: 20000, new: 20000, applies: 'now'});
    await tool.set('upgradeCheck', 'daily');
    assert.strictEqual(history().length, before);
  });

  it('requests not confirmed: one entry per kind this start (any value, any module turned on), a fresh tool per call as the gateway makes, the count written before the next change', async () => {
    const fresh = () => require('../../lib/settings-tool').create({mm: NO_MODULES, file});
    for (const p of ['a', 'b', 'made-up']) await fresh().set(`enabled.${p}`, 'off');
    const before = history().length;
    const asked = () => history().slice(before);
    for (const v of ['64MiB', '65MiB', '66MiB', '64MiB']) await refused(fresh().set('maxOutputBytes', v), 'SETTING_NEEDS_CONFIRMATION');
    for (const p of ['a', 'b', 'made-up']) await refused(fresh().set(`enabled.${p}`, 'on'), 'SETTING_NEEDS_CONFIRMATION');
    assert.deepStrictEqual(asked().map((h) => [h.setting, h.change, h.asked]), [['maxOutputBytes', 'not confirmed (not on the tested-client list)', 64 * MiB], ['enabled.a', 'not confirmed (not on the tested-client list)', true]]);
    assert.ok(asked().every((h) => h.old === undefined && h.new === undefined), 'a request is never written as a change made');
    await fresh().set('upgradeCheck', 'never');
    assert.deepStrictEqual(asked().map((h) => [h.setting, h.change, h.count]), [
      ['maxOutputBytes', 'not confirmed (not on the tested-client list)', undefined], ['enabled.a', 'not confirmed (not on the tested-client list)', undefined],
      ['maxOutputBytes', 'not confirmed (not on the tested-client list), asked again', 3], ['enabled', 'not confirmed (not on the tested-client list), asked again', 2], ['upgradeCheck', undefined, undefined]]);
  });

  // the runtime as it started: its options, recorded when it starts serving
  // (lib/route-manager.js captureAtStart)
  const startedAt = (values) => {
    settingsTool.resetForTests();
    Object.assign(options, values);
    settingsTool.captureAtStart();
  };
  afterEach(() => settingsTool.resetForTests());

  describe('what a cap is judged against, and when a change applies', () => {

    it('a stored value above what runs (a terminal raise awaiting the next start), tightened: written for the next start, and said so', async () => {
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 128 * MiB}}));
      options.maxOutputBytes = 16 * MiB;
      assert.deepStrictEqual(await tool.set('maxOutputBytes', '64MiB'), {name: 'maxOutputBytes', old: 128 * MiB, new: 64 * MiB, applies: 'next start'});
      assert.strictEqual(stored().maxOutputBytes, 64 * MiB);
      assert.strictEqual(options.maxOutputBytes, 16 * MiB, 'nothing changes now');
      // down to what runs, or under it: now
      assert.strictEqual((await tool.set('maxOutputBytes', '16MiB')).applies, 'now');
      assert.strictEqual((await tool.set('maxOutputBytes', '4MiB')).applies, 'now');
      assert.strictEqual(options.maxOutputBytes, 4 * MiB);
    });

    it('get shows what runs, and the stored value beside it when the two differ', async () => {
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 128 * MiB}}));
      options.maxOutputBytes = 16 * MiB;
      const cap = (await tool.get()).settings.find((s) => s.name === 'maxOutputBytes');
      assert.deepStrictEqual(cap, {name: 'maxOutputBytes', value: 16 * MiB, stored: 128 * MiB, default: 16 * MiB, bounds: {min: MiB, max: 256 * MiB}, guarding: true, applies: 'now', changes: 'at a terminal only'});
      // nothing stored and the runtime on the default: no stored beside it
      fs.rmSync(file);
      assert.strictEqual((await tool.get()).settings.find((s) => s.name === 'maxOutputBytes').stored, undefined);
    });

    it('nothing stored and a runtime started under the default (a flag given by hand): a value between them is a loosening of what it started with, not a tightening of the default', async () => {
      startedAt({maxOutputBytes: 8 * MiB});
      assert.strictEqual((await tool.get()).settings.find((s) => s.name === 'maxOutputBytes').value, 8 * MiB);
      await refused(tool.set('maxOutputBytes', '12MiB'), 'SETTING_NEEDS_CONFIRMATION');
      assert.ok(!fs.existsSync(file), 'not written');
      assert.strictEqual(options.maxOutputBytes, 8 * MiB);
    });

    it('started under the default, then raised this start: a value between is a this-start tightening, written nowhere (the start value is the baseline, not what runs)', async () => {
      startedAt({maxOutputBytes: 8 * MiB});
      options.maxOutputBytes = 12 * MiB;   // a raise confirmed for this start
      const t = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'none'}), applyChange: async (staged) => { options[staged.name] = staged.next; }});
      assert.deepStrictEqual(await t.set('maxOutputBytes', '10MiB'), {name: 'maxOutputBytes', old: 12 * MiB, new: 10 * MiB, applies: 'this start'});
      assert.ok(!fs.existsSync(file), 'not written: 10 MiB is above what it started with');
      assert.strictEqual(options.maxOutputBytes, 10 * MiB);
    });

    // a start that serves the tool, given no --requestTimeout (framework.js):
    // the tool's default, never above a trusted ceiling; one that can't be
    // trusted or read starts at the runtime's own 30 s (fail closed)
    it('startTimeoutDefault: 60 s, under a trusted ceiling the lower; untrusted or unreadable, 30 s', () => {
      const trustedAt = (c) => ({state: 'trusted', file: 'c', ceiling: Object.assign({forbid: []}, c)});
      const cases = [[{state: 'none'}, 60000], [trustedAt({requestTimeout: 45000}), 45000], [trustedAt({requestTimeout: 20000}), 20000],
        [trustedAt({requestTimeout: 90000}), 60000], [trustedAt({maxOutputBytes: 8 * MiB}), 60000],
        [{state: 'untrusted', file: 'c', problem: 'the file is not owned by root'}, 30000], [null, 30000], [undefined, 30000],
        [{state: 'trusted', file: 'c', ceiling: null}, 30000], [trustedAt({requestTimeout: '45000'}), 30000], [trustedAt({requestTimeout: 0}), 30000]];
      for (const [c, want] of cases) assert.strictEqual(settingsTool.startTimeoutDefault(c), want, JSON.stringify(c));
    });

    // A start that serves the tool, by hand (framework.js, before any worker
    // or the validator pool): each cap not given starts at its default under
    // a trusted ceiling's bound; a GIVEN cap above a trusted bound, or a
    // given loosening a trusted ceiling forbids (--moduleSandbox audit or
    // off, --no-workerThread), refuses the start with one line; under a
    // ceiling that can't be trusted or read, a given value runs as given and
    // one line says the ceiling was not applied to it, while each default
    // starts at the runtime's own (30 s, 16 MiB). Enforce is never refused.
    it('startLimits: defaults under a trusted bound; a given value above it, or a forbidden loosening, refuses; untrusted runs a given value and says so', () => {
      const F = '/etc/countinghouse/ceiling.json';
      const trustedAt = (c) => ({state: 'trusted', file: F, ceiling: Object.assign({forbid: []}, c)});
      const untrusted = {state: 'untrusted', file: F, problem: 'the file is not owned by root'};
      const o = (x) => Object.assign({requestTimeout: 60000, requestTimeoutGiven: false, maxOutputBytes: 16 * MiB, maxOutputBytesGiven: false,
        moduleSandbox: 'enforce', moduleSandboxExplicit: false, workerThread: true}, x);
      const run = (c, x) => settingsTool.startLimits(c, o(x));
      const runs = (r, timeout, bytes) => assert.deepStrictEqual([r.requestTimeout, r.maxOutputBytes, r.refusal, r.notice], [timeout, bytes, null, null], JSON.stringify(r));
      // nothing given
      runs(run({state: 'none'}, {}), 60000, 16 * MiB);
      runs(run(trustedAt({maxOutputBytes: 4 * MiB, requestTimeout: 45000}), {}), 45000, 4 * MiB);
      runs(run(trustedAt({maxOutputBytes: 64 * MiB}), {}), 60000, 16 * MiB);
      runs(run(untrusted, {}), 30000, 16 * MiB);
      runs(run(null, {}), 30000, 16 * MiB);
      // given, within the bound (a tightening is never refused)
      runs(run(trustedAt({maxOutputBytes: 4 * MiB, requestTimeout: 45000}), {requestTimeout: 45000, requestTimeoutGiven: true, maxOutputBytes: MiB, maxOutputBytesGiven: true}), 45000, MiB);
      runs(run(trustedAt({forbid: ['moduleSandbox']}), {moduleSandbox: 'enforce', moduleSandboxExplicit: true}), 60000, 16 * MiB);
      // given, above a trusted bound: refused, the flag, its value and the bound in its own unit
      const refused = (r, line) => assert.strictEqual(r.refusal, line, JSON.stringify(r));
      refused(run(trustedAt({requestTimeout: 45000}), {requestTimeout: 90000, requestTimeoutGiven: true}),
        `--requestTimeout 90 is above the operator's ceiling (${F}): at most 45 seconds here`);
      refused(run(trustedAt({maxOutputBytes: 4 * MiB}), {maxOutputBytes: 32 * MiB, maxOutputBytesGiven: true}),
        `--maxOutputBytes 33554432 is above the operator's ceiling (${F}): at most 4194304 bytes (4 MiB) here`);
      refused(run(trustedAt({forbid: ['moduleSandbox']}), {moduleSandbox: 'audit', moduleSandboxExplicit: true}),
        `--moduleSandbox audit is forbidden by the operator's ceiling (${F}): start with --moduleSandbox enforce`);
      refused(run(trustedAt({forbid: ['moduleSandbox']}), {moduleSandbox: 'off', moduleSandboxExplicit: true}),
        `--moduleSandbox off is forbidden by the operator's ceiling (${F}): start with --moduleSandbox enforce`);
      refused(run(trustedAt({forbid: ['moduleSandbox']}), {workerThread: false, moduleSandbox: 'off'}),
        `--no-workerThread runs modules outside the sandbox, which the operator's ceiling (${F}) forbids: start with --workerThread`);
      // a value that is no mode is the start's own check's (framework.js), not a loosening
      runs(run(trustedAt({forbid: ['moduleSandbox']}), {moduleSandbox: 'bogus', moduleSandboxExplicit: true}), 60000, 16 * MiB);
      // no forbid: a given audit is the operator's, untouched
      runs(run(trustedAt({}), {moduleSandbox: 'audit', moduleSandboxExplicit: true}), 60000, 16 * MiB);
      // untrusted or unreadable: a given value runs as given, one line naming what it wasn't applied to
      const noticed = (r, timeout, bytes, line) => assert.deepStrictEqual([r.requestTimeout, r.maxOutputBytes, r.refusal, r.notice], [timeout, bytes, null, line], JSON.stringify(r));
      noticed(run(untrusted, {requestTimeout: 90000, requestTimeoutGiven: true, moduleSandbox: 'audit', moduleSandboxExplicit: true}), 90000, 16 * MiB,
        `the operator's ceiling (${F}) can't be trusted (the file is not owned by root), so it was not applied to --requestTimeout 90, --moduleSandbox audit; starting anyway`);
      noticed(run({state: 'unreadable', file: F, problem: 'EACCES'}, {maxOutputBytes: 32 * MiB, maxOutputBytesGiven: true}), 30000, 32 * MiB,
        `the operator's ceiling (${F}) could not be read (EACCES), so it was not applied to --maxOutputBytes 33554432; starting anyway`);
      noticed(run(null, {maxOutputBytes: 32 * MiB, maxOutputBytesGiven: true}), 30000, 32 * MiB,
        'the operator\'s ceiling could not be read, so it was not applied to --maxOutputBytes 33554432; starting anyway');
      // a bound that is not a whole number of MiB: in bytes alone
      refused(run(trustedAt({maxOutputBytes: 5000000}), {maxOutputBytes: 8 * MiB, maxOutputBytesGiven: true}),
        `--maxOutputBytes 8388608 is above the operator's ceiling (${F}): at most 5000000 bytes here`);
      // a given value at or under this profile's documented default (60 s, 16 MiB) is
      // nothing to say: ch-local passes 60 on every start when nothing is stored
      runs(run(untrusted, {requestTimeout: 20000, requestTimeoutGiven: true}), 20000, 16 * MiB);
      runs(run(untrusted, {requestTimeout: 60000, requestTimeoutGiven: true, maxOutputBytes: 16 * MiB, maxOutputBytesGiven: true}), 60000, 16 * MiB);
      // a value is named as typed, not as held (rounded, capped at setTimeout's largest delay)
      refused(run(trustedAt({requestTimeout: 45000}), {requestTimeout: 2147483647, requestTimeoutGiven: true, requestTimeoutAsGiven: '99999999'}),
        `--requestTimeout 99999999 is above the operator's ceiling (${F}): at most 45 seconds here`);
      // the default mode (none named) under a forbid: enforce, never refused
      runs(run(trustedAt({forbid: ['moduleSandbox']}), {}), 60000, 16 * MiB);
    });

    // a given value above a trusted bound refuses, named as typed; a ceiling
    // that can't be trusted is not applied, and its line says so
    it('startLimits: a given value above a trusted bound, and a loosening named as typed', () => {
      const F = '/etc/countinghouse/ceiling.json';
      const trustedAt = (c) => ({state: 'trusted', file: F, ceiling: Object.assign({forbid: []}, c)});
      const o = (x) => Object.assign({requestTimeout: 60000, requestTimeoutGiven: false, maxOutputBytes: 16 * MiB, maxOutputBytesGiven: false,
        moduleSandbox: 'enforce', moduleSandboxExplicit: false, workerThread: true}, x);
      // a given value above the bound keeps its own line
      assert.strictEqual(settingsTool.startLimits(trustedAt({requestTimeout: 20000, maxOutputBytes: 4 * MiB}), o({requestTimeout: 90000, requestTimeoutGiven: true})).refusal,
        `--requestTimeout 90 is above the operator's ceiling (${F}): at most 20 seconds here`);
      // the flag as typed: --workerThread false
      assert.strictEqual(settingsTool.startLimits(trustedAt({forbid: ['moduleSandbox']}), o({workerThread: false, workerThreadAsGiven: '--workerThread false'})).refusal,
        `--workerThread false runs modules outside the sandbox, which the operator's ceiling (${F}) forbids: start with --workerThread`);
      assert.strictEqual(settingsTool.startLimits({state: 'untrusted', file: F, problem: 'x'}, o({workerThread: false, workerThreadAsGiven: '--workerThread false'})).notice,
        `the operator's ceiling (${F}) can't be trusted (x), so it was not applied to --workerThread false; starting anyway`);
    });

    // --hardened's relaunched server holds its parent's read (handed over on
    // fd 3: lib/settings-ceiling.js readCeiling). A cap not given starts as at
    // any start that serves the tool (60 s, 16 MiB), never above a trusted
    // bound, with no flag from its parent; a ceiling that can't be trusted or read, or no ceiling handed
    // over, starts it at 30 s and 16 MiB (fail closed); a given value above a
    // trusted bound refuses, as at any start.
    it('startLimits, a --hardened server: its defaults are any start\'s, never above a trusted bound it was handed; 30 s without a trusted read', () => {
      const F = '/etc/countinghouse/ceiling.json';
      const trustedAt = (c) => ({state: 'trusted', file: F, ceiling: Object.assign({forbid: []}, c)});
      const o = (x) => Object.assign({requestTimeout: 60000, requestTimeoutGiven: false, maxOutputBytes: 16 * MiB, maxOutputBytesGiven: false,
        moduleSandbox: 'enforce', moduleSandboxExplicit: false, workerThread: true}, x);
      // (the server is judged as any start that serves: no option says it is --hardened's)
      const child = (c, x) => settingsTool.startLimits(c, o(x));
      const runs = (r) => [r.requestTimeout, r.maxOutputBytes, r.refusal];
      assert.deepStrictEqual(runs(child({state: 'none'}, {})), [60000, 16 * MiB, null]);
      assert.deepStrictEqual(runs(child(trustedAt({}), {})), [60000, 16 * MiB, null]);
      assert.deepStrictEqual(runs(child(trustedAt({requestTimeout: 45000}), {})), [45000, 16 * MiB, null]);
      assert.deepStrictEqual(runs(child(trustedAt({requestTimeout: 90000}), {})), [60000, 16 * MiB, null]);
      // bounds under 30 s and 16 MiB: the bound, by the server's own read
      assert.deepStrictEqual(runs(child(trustedAt({requestTimeout: 7000, maxOutputBytes: 4 * MiB}), {})), [7000, 4 * MiB, null]);
      assert.deepStrictEqual(runs(child(trustedAt({requestTimeout: 2007}), {})), [2007, 16 * MiB, null], 'the bound in ms, never parsed from seconds');
      for (const c of [{state: 'untrusted', file: F, problem: 'the file is not owned by root'}, {state: 'unreadable', file: F, problem: 'EACCES'},
        {state: 'untrusted', file: F, problem: 'the relaunching process handed the server no ceiling', hardened: true}]) {
        assert.deepStrictEqual(runs(child(c, {})), [30000, 16 * MiB, null], JSON.stringify(c));
      }
      // a given value at the bound runs; one above it refuses
      assert.deepStrictEqual(runs(child(trustedAt({requestTimeout: 7000}), {requestTimeout: 7000, requestTimeoutGiven: true})), [7000, 16 * MiB, null]);
      assert.strictEqual(child(trustedAt({requestTimeout: 7000}), {requestTimeout: 90000, requestTimeoutGiven: true}).refusal,
        `--requestTimeout 90 is above the operator's ceiling (${F}): at most 7 seconds here`);
      // the launcher is judged as any start too: nothing tells it apart, so no
      // bound is passed on, and none refuses for not being whole seconds
      assert.strictEqual(settingsTool.startLimits.length, 2);
      assert.deepStrictEqual(runs(settingsTool.startLimits(trustedAt({requestTimeout: 2007}), o({}), {hardenedParent: true})), [2007, 16 * MiB, null],
        'a launcher\'s start: the bound, never a refusal for a bound that isn\'t whole seconds');
    });

    // ch-local starts the runtime at its own timeout default, 60 s, with
    // nothing stored (ch-local lib/settings.js; always passed, start's
    // settingArgs). That is the default this tool says and goes by: a
    // tightening between 30 s and 60 s is a tightening of what the file
    // yields, kept for the next start, and get never says a default the
    // runtime doesn't run by.
    describe('started as ch-local starts it: the timeout at its 60 s default, nothing stored', () => {
      const applying = () => settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'none'}),
        applyChange: async (staged) => { options[staged.name] = staged.next; }});
      const row = async (t) => (await t.get()).settings.find((x) => x.name === 'requestTimeout');
      beforeEach(() => startedAt({requestTimeout: 60000}));

      it('get says the default it runs by: 60s, not 30s', async () => {
        const r = await row(applying());
        assert.strictEqual(r.default, 60000);
        assert.strictEqual(r.value, 60000);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(r, 'stored'), false, 'nothing stored');
      });

      it('a 45 s tightening in conversation is stored and applies now; the next start runs it, and a raise from there needs the user', async () => {
        assert.deepStrictEqual(await applying().set('requestTimeout', '45s'), {name: 'requestTimeout', old: 60000, new: 45000, applies: 'now'});
        assert.strictEqual(stored().requestTimeout, 45000, 'written: it lowers what the file yields');
        assert.strictEqual(options.requestTimeout, 45000, 'applied now');
        // the next start: ch-local passes the stored value (--requestTimeout 45)
        startedAt({requestTimeout: stored().requestTimeout});
        const t = applying();
        const r = await row(t);
        assert.deepStrictEqual([r.value, r.default, Object.prototype.hasOwnProperty.call(r, 'stored')], [45000, 60000, false]);
        await refused(t.set('requestTimeout', '50s'), 'SETTING_NEEDS_CONFIRMATION');
        assert.strictEqual(stored().requestTimeout, 45000);
      });
    });

    // The reviewer's ruling on #287. A runtime started ABOVE the default by
    // a flag, with nothing stored: the start value is the baseline, so a
    // value under it needs no form; written, it would RAISE what the file
    // yields (the default) with no form. What is written without a form
    // never exceeds what the file yields now; a value between that and what
    // runs applies to this start only.
    describe('started above the default by a flag, nothing stored', () => {
      const applying = (o = {}) => settingsTool.create(Object.assign({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'none'}),
        applyChange: async (staged) => { options[staged.name] = staged.next; }}, o));
      const lines = () => (fs.existsSync(path.join(home, 'history.jsonl')) ? history() : []);
      beforeEach(() => startedAt({maxOutputBytes: 32 * MiB}));

      it('a value between the default and what runs applies to this start only: not written, and no history line says it was stored', async () => {
        assert.deepStrictEqual(await applying().set('maxOutputBytes', '24MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 24 * MiB, applies: 'this start'});
        assert.ok(!fs.existsSync(file), 'settings.json not written: 24 MiB is above what it yields (16 MiB)');
        assert.strictEqual(options.maxOutputBytes, 24 * MiB, 'applied now');
        assert.deepStrictEqual(lines().map(({at, ...rest}) => rest), [{by: 'settings tool', setting: 'maxOutputBytes', old: 32 * MiB, new: 24 * MiB, change: 'this start'}]);
      });

      it('the value it started with, asked for: nothing is stored (it would raise the file), nothing changes, nothing is recorded', async () => {
        assert.deepStrictEqual(await applying().set('maxOutputBytes', '32MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 32 * MiB, applies: 'this start'});
        assert.ok(!fs.existsSync(file), 'settings.json not written');
        assert.deepStrictEqual(lines(), []);
        assert.strictEqual(options.maxOutputBytes, 32 * MiB);
      });

      it('the timeout, the same: between its default and what runs, this start only', async () => {
        startedAt({requestTimeout: 90000});
        assert.deepStrictEqual(await applying().set('requestTimeout', '75s'), {name: 'requestTimeout', old: 90000, new: 75000, applies: 'this start'});
        assert.ok(!fs.existsSync(file), 'settings.json not written: 75 s is above what it yields (60 s)');
        // then under its default: written, and said from what runs (75 s), not from the start value
        assert.deepStrictEqual(await applying().set('requestTimeout', '20s'), {name: 'requestTimeout', old: 75000, new: 20000, applies: 'now'});
        assert.strictEqual(stored().requestTimeout, 20000);
        assert.deepStrictEqual((({old, new: n, change}) => ({old, new: n, change}))(lines().pop()), {old: 75000, new: 20000, change: undefined});
      });

      it('a value at or under the default is a tightening of the file too: written, applied now', async () => {
        assert.deepStrictEqual(await applying().set('maxOutputBytes', '8MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 8 * MiB, applies: 'now'});
        assert.strictEqual(stored().maxOutputBytes, 8 * MiB);
        assert.strictEqual(options.maxOutputBytes, 8 * MiB);
      });

      it('exactly the default is no more than the file yields: written, applied now', async () => {
        assert.deepStrictEqual(await applying().set('maxOutputBytes', '16MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 16 * MiB, applies: 'now'});
        assert.strictEqual(stored().maxOutputBytes, 16 * MiB);
        assert.strictEqual(options.maxOutputBytes, 16 * MiB);
      });

      it('the timeout under a ceiling of 20 s: its default lowers nothing and is not stored; a value under the default is stored, though above the ceiling', async () => {
        startedAt({requestTimeout: 90000});
        const ceiling20 = () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {requestTimeout: 20000, forbid: [], conversation: true}});
        assert.deepStrictEqual(await applying({ceiling: ceiling20}).set('requestTimeout', '60s'), {name: 'requestTimeout', old: 90000, new: 60000, applies: 'this start'});
        assert.ok(!fs.existsSync(file), 'settings.json not written');
        assert.deepStrictEqual(await applying({ceiling: ceiling20}).set('requestTimeout', '25s'), {name: 'requestTimeout', old: 60000, new: 25000, applies: 'now'});
        assert.strictEqual(stored().requestTimeout, 25000);
      });

      it('lowered for this start, then asked back up under the start value: a raise of what runs, so it needs the user\'s confirmation; nothing is written', async () => {
        const t = applying();
        await t.set('maxOutputBytes', '24MiB');
        await refused(t.set('maxOutputBytes', '28MiB'), 'SETTING_NEEDS_CONFIRMATION');
        assert.ok(!fs.existsSync(file), 'settings.json not written');
        assert.strictEqual(options.maxOutputBytes, 24 * MiB);
        // down again: this start only, from what runs
        assert.deepStrictEqual(await t.set('maxOutputBytes', '20MiB'), {name: 'maxOutputBytes', old: 24 * MiB, new: 20 * MiB, applies: 'this start'});
      });

      describe('under a ceiling of 12 MiB', () => {
        const ceiling12 = () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {maxOutputBytes: 12 * MiB, forbid: [], conversation: true}});

        it('the start value asked for is not stored: it is above the ceiling and above what the file yields', async () => {
          assert.deepStrictEqual(await applying({ceiling: ceiling12}).set('maxOutputBytes', '32MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 32 * MiB, applies: 'this start'});
          assert.ok(!fs.existsSync(file), 'settings.json not written');
          assert.deepStrictEqual(lines(), []);
        });

        it('a tightening of what runs, still above the ceiling, is never refused, and is never stored: this start only', async () => {
          assert.deepStrictEqual(await applying({ceiling: ceiling12}).set('maxOutputBytes', '24MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 24 * MiB, applies: 'this start'});
          assert.ok(!fs.existsSync(file), 'settings.json not written');
          assert.strictEqual(options.maxOutputBytes, 24 * MiB);
        });

        // the reviewer's reading: what lowers what the file YIELDS tightens
        // every later start (which is clamped to the ceiling anyway)
        it('a value under the default lowers what the file yields: stored, though above the ceiling, and applied now', async () => {
          assert.deepStrictEqual(await applying({ceiling: ceiling12}).set('maxOutputBytes', '14MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 14 * MiB, applies: 'now'});
          assert.strictEqual(stored().maxOutputBytes, 14 * MiB);
          assert.strictEqual(options.maxOutputBytes, 14 * MiB);
          assert.deepStrictEqual((({at, ...rest}) => rest)(lines().pop()), {by: 'settings tool', setting: 'maxOutputBytes', old: 32 * MiB, new: 14 * MiB}, 'recorded as a store');
        });

        it('the default itself lowers nothing the file yields: above the ceiling it is not stored, and applies to this start only', async () => {
          assert.deepStrictEqual(await applying({ceiling: ceiling12}).set('maxOutputBytes', '16MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 16 * MiB, applies: 'this start'});
          assert.ok(!fs.existsSync(file), 'settings.json not written');
          assert.strictEqual(options.maxOutputBytes, 16 * MiB);
        });

        it('a value at or under the ceiling is stored, and applies now', async () => {
          assert.deepStrictEqual(await applying({ceiling: ceiling12}).set('maxOutputBytes', '12MiB'), {name: 'maxOutputBytes', old: 32 * MiB, new: 12 * MiB, applies: 'now'});
          assert.strictEqual(stored().maxOutputBytes, 12 * MiB);
        });

        it('lowered for this start, a raise of what runs is refused by the ceiling', async () => {
          const t = applying({ceiling: ceiling12});
          await t.set('maxOutputBytes', '24MiB');
          await refused(t.set('maxOutputBytes', '28MiB'), 'SETTING_ABOVE_CEILING');
          assert.ok(!fs.existsSync(file), 'settings.json not written');
          assert.strictEqual(options.maxOutputBytes, 24 * MiB);
        });
      });
    });

    // my /code-review of the fix: with nothing stored, a write ABOVE what
    // runs changes nothing running and lowers what the file yields, so it
    // is said from the file's yield, not from what runs (which would read
    // as a raise made with no confirmation)
    it('a write above what runs, nothing stored: said from what the file yields, for the next start', async () => {
      startedAt({maxOutputBytes: 16 * MiB});
      await tool.set('maxOutputBytes', '8MiB');
      fs.rmSync(file);   // by hand: nothing stored again, the runtime still at 8 MiB
      assert.deepStrictEqual(await tool.set('maxOutputBytes', '12MiB'), {name: 'maxOutputBytes', old: 16 * MiB, new: 12 * MiB, applies: 'next start'});
      assert.strictEqual(stored().maxOutputBytes, 12 * MiB);
      assert.strictEqual(options.maxOutputBytes, 8 * MiB, 'nothing changes now');
      assert.deepStrictEqual((({old, new: n}) => ({old, new: n}))(history().pop()), {old: 16 * MiB, new: 12 * MiB});
    });

    // and: the start value itself, asked for once the runtime runs under it,
    // is a raise of what runs like any value between (it was answered
    // "done, next start", past the ceiling)
    it('lowered under its start value (the default), then the default asked for: a raise of what runs, refused by a ceiling under it, else the user\'s to confirm', async () => {
      startedAt({maxOutputBytes: 16 * MiB});
      options.maxOutputBytes = 12 * MiB;   // as ch-local's control set brings it down to a ceiling lowered since
      const under = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {maxOutputBytes: 12 * MiB, forbid: [], conversation: true}})});
      await refused(under.set('maxOutputBytes', '16MiB'), 'SETTING_ABOVE_CEILING');
      await refused(tool.set('maxOutputBytes', '16MiB'), 'SETTING_NEEDS_CONFIRMATION');
      assert.ok(!fs.existsSync(file), 'settings.json not written');
      assert.strictEqual(options.maxOutputBytes, 12 * MiB);
      // the same with no start recorded: what runs is still what a raise is judged by
      settingsTool.resetForTests();
      options.maxOutputBytes = 12 * MiB;
      await refused(tool.set('maxOutputBytes', '16MiB'), 'SETTING_NEEDS_CONFIRMATION');
      assert.ok(!fs.existsSync(file), 'settings.json not written');
      // a stored value this runtime does not run yet (a terminal raise awaiting the next start) is still just that
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 64 * MiB}}));
      assert.deepStrictEqual(await tool.set('maxOutputBytes', '64MiB'), {name: 'maxOutputBytes', old: 64 * MiB, new: 64 * MiB, applies: 'next start'});
    });

    it('started under the default by a flag, above the ceiling: the value that runs, asked for, is stored (it lowers what the file yields)', async () => {
      startedAt({maxOutputBytes: 14 * MiB});
      const t = settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200, ceiling: () => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: {maxOutputBytes: 12 * MiB, forbid: [], conversation: true}})});
      assert.deepStrictEqual(await t.set('maxOutputBytes', '14MiB'), {name: 'maxOutputBytes', old: 14 * MiB, new: 14 * MiB, applies: 'now'});
      assert.strictEqual(stored().maxOutputBytes, 14 * MiB);
    });

    it('a module\'s on/off in get is the stored one: only the two caps are reported by what runs', async () => {
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {[EN]: false}}));
      const row = (await tool.get()).settings.find((s) => s.name === EN);
      assert.deepStrictEqual([row.value, row.stored], ['off', undefined]);
    });
  });

  // A --hardened child's arguments (lib/hardened-launch.js relaunch): node's
  // own, then the start's own, as typed: the parent passes nothing on (the
  // server holds the parent's read of the ceiling, handed over on fd 3).
  // Server-free, the spawn stubbed, so it runs on all three OSes; stdio 15
  // starts the real child on Linux.
  describe('a --hardened child\'s arguments', () => {
    const LAUNCH = require.resolve('../../lib/hardened-launch');
    const childProcess = require('child_process');
    const fsBroker = require('../../lib/fs-broker');
    const ENTRY = path.join(__dirname, '..', '..', 'bin', 'countinghouse-stdio.js');
    // node's own flags for the child: what they are doesn't matter here
    const FLAGS = ['--permission', '--allow-fs-read=*'];
    // (the launcher's own, ahead of node's flags from its start: the debug
    // signal turned off where Node can)
    const OWN = process.allowedNodeEnvironmentFlags.has('--disable-sigusr1') ? ['--disable-sigusr1'] : [];
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGUSR1'];
    let saved, spawned, launch;
    before(() => {
      saved = {spawn: childProcess.spawn, places: fsBroker.serverLinkPlaces, cached: require.cache[LAUNCH],
        listeners: SIGNALS.map((sig) => process.listeners(sig))};
      childProcess.spawn = (cmd, args) => {
        // (fd 3 records the events listened for: the hand-over's write has
        // its 'error' listener, lib/hardened-realpaths.js send)
        const entry = {cmd, args, fd3: [], handed: null};
        spawned.push(entry);
        return {stdio: [null, null, null, {on(event) { entry.fd3.push(event); }, end(text) { entry.handed = text; }}], on() {}, kill() {}};
      };
      fsBroker.serverLinkPlaces = () => ({});
      // hardened-launch keeps its own reference to spawn: a fresh load takes the stub
      delete require.cache[LAUNCH];
      launch = require(LAUNCH);
    });
    after(() => {
      childProcess.spawn = saved.spawn;
      fsBroker.serverLinkPlaces = saved.places;
      if (saved.cached) require.cache[LAUNCH] = saved.cached; else delete require.cache[LAUNCH];
      // the stop forwarders relaunch adds (forwardStops) and its SIGUSR1
      // listener, this file's alone
      SIGNALS.forEach((sig, i) => process.listeners(sig).filter((l) => !saved.listeners[i].includes(l))
        .forEach((l) => process.removeListener(sig, l)));
    });
    // relaunch as a start with these arguments of its own -> the child's arguments
    const relaunched = (own, ceiling, settingsFile) => {
      spawned = [];
      const argv = process.argv;
      process.argv = [process.execPath, ENTRY].concat(own);
      try { launch.relaunch(FLAGS, {}, ceiling, settingsFile); } finally { process.argv = argv; }
      assert.ok(spawned.length === 1 && spawned[0].cmd === process.execPath, `spawned ${spawned.length}`);
      assert.ok(spawned[0].fd3.includes('error'), `fd 3 listened for: ${JSON.stringify(spawned[0].fd3)}`);
      return spawned[0].args;
    };

    it('are node\'s own and the start\'s own after the entry script, with the debug signal off: nothing else added', () => {
      for (const own of [['--stdio=true', '--', '--requestTimeout', '90'], ['--stdio=true', '--hardened', '--', 'x'], ['--hardened', '--stdio=true'], []]) {
        assert.deepStrictEqual(relaunched(own), FLAGS.concat(OWN, process.execArgv, [ENTRY], own), JSON.stringify(own));
      }
    });

    it('a trusted bound under the defaults and the settings file go on fd 3, never as arguments', () => {
      const ceiling = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', text: '{"version":1,"requestTimeout":7}'};
      const own = ['--stdio=true', '--hardened'];
      assert.deepStrictEqual(relaunched(own, ceiling, path.join(path.parse(process.cwd()).root, 'conf', 's.json')), FLAGS.concat(OWN, process.execArgv, [ENTRY], own));
      const handed = Object.values(JSON.parse(spawned[0].handed));
      assert.ok(handed.some((v) => JSON.stringify(v) === JSON.stringify(ceiling)), spawned[0].handed);
      assert.ok(handed.includes(path.join(path.parse(process.cwd()).root, 'conf', 's.json')), spawned[0].handed);
    });
  });

  // The hand-over's marker (lib/hardened-realpaths.js receive): only the
  // value 3 is one, only a start under --permission reads it, and a fd 3 that
  // isn't a hand-over refuses the start -- one not open, junk, or a pipe left
  // open with nothing written, within the bound (injected here) -- never
  // holding it. An MCP client's env block can set the variable: what it
  // can't do is hand a ceiling.
  describe('the hand-over\'s marker', () => {
    const {spawn} = require('child_process');
    const LIB = path.join(__dirname, '..', '..', 'lib', 'hardened-realpaths');
    const realpaths = require(LIB);
    const handedOver = JSON.stringify({'\u0000linkPlaces': {}, '\u0000ceiling': {state: 'trusted', file: '/etc/countinghouse/ceiling.json', text: '{"version":1,"requestTimeout":3600000}'}});
    // a child given `marker` and fd 3 as `fd3` ('none', 'junk', 'silent': a
    // pipe never written, 'handed': the relaunch's write, 'handed-file': the
    // hand-over in a file, 'stdin': none, with a hand-over on stdin) -> what
    // receive did, and when; a child still running at `bound` ms is killed
    // and reported as hung. maxBytes: receive's bound on the size
    const childTakes = (marker, fd3, {nodeArgs = ['--permission', `--allow-fs-read=${path.dirname(LIB)}`, ...require('../../lib/hardened-launch').readerFlags()], bound = 10000, maxBytes} = {}) => new Promise((resolve) => {
      const dir = tmpDirs.mkdtemp('ch-settings-');
      const junk = path.join(dir, 'junk');
      fs.writeFileSync(junk, fd3 === 'handed-file' ? handedOver : 'not a hand-over');
      const stdio = [fd3 === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'];
      if (fd3 === 'junk' || fd3 === 'handed-file') stdio.push(fs.openSync(junk, 'r'));
      else if (fd3 === 'silent' || fd3 === 'handed') stdio.push('pipe');
      const code = `const r = require(${JSON.stringify(LIB)}); let out; try { r.receive({waitMs: 1000${maxBytes != null ? `, maxBytes: ${maxBytes}` : ''}}); out = {took: r.received(), ceiling: r.ceiling() !== undefined}; } catch (e) { out = {threw: String(e && e.message)}; } process.stdout.write(JSON.stringify(out)); process.exit(0);`;
      const env = Object.assign({}, process.env);
      delete env[realpaths.ENV];
      if (marker != null) env[realpaths.ENV] = marker;
      const child = spawn(process.execPath, nodeArgs.concat(['-e', code]), {env, stdio, detached: process.platform !== 'win32'});
      if (typeof(stdio[3]) === 'number') fs.closeSync(stdio[3]);
      // (a child that refuses before reading closes its end: the write's
      // EPIPE or ECONNRESET is that child's, not the test's)
      if (fd3 === 'handed') child.stdio[3].on('error', () => {}).end(handedOver);
      if (fd3 === 'stdin') child.stdin.end(handedOver);
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      const timer = setTimeout(() => {
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
        resolve({hung: true});
      }, bound);
      child.on('close', () => {
        clearTimeout(timer);
        let got;
        try { got = JSON.parse(out); } catch (e) { got = {printed: out}; }
        resolve(got);
      });
    });

    it('the relaunch\'s own hand-over is taken (the path the others refuse)', async function() {
      this.timeout(30000);
      const got = await childTakes('3', 'handed');
      assert.ok(got.took === true && got.ceiling === true, JSON.stringify(got));
    });

    it('only the value 3 is a marker: 0 and 2 read nothing, a hand-over on stdin included', async function() {
      this.timeout(30000);
      for (const marker of ['0', '2', ' 3']) {
        const got = await childTakes(marker, 'stdin');
        assert.ok(got.took === false && got.ceiling === false, `${JSON.stringify(marker)}: ${JSON.stringify(got)}`);
      }
    });

    it('a hand-over past the bound on its size refuses the start, from a pipe or a file; one within it is taken', async function() {
      this.timeout(30000);
      const under = Buffer.byteLength(handedOver) - 1;
      const big = `--hardened: the hand-over from the relaunching process is larger than ${under} bytes, more than any hand-over holds; the server does not start`;
      for (const fd3 of ['handed', 'handed-file']) {
        const got = await childTakes('3', fd3, {maxBytes: under});
        assert.ok(got.threw === big, `${fd3}: ${JSON.stringify(got)}`);
        const fits = await childTakes('3', fd3, {maxBytes: under + 1});
        assert.ok(fits.took === true && fits.ceiling === true, `${fd3}: ${JSON.stringify(fits)}`);
      }
    });

    it('a start under --permission without --allow-worker says its reader could not start, not that nothing came', async function() {
      this.timeout(30000);
      const got = await childTakes('3', 'silent', {nodeArgs: ['--permission', `--allow-fs-read=${path.dirname(LIB)}`]});
      assert.ok(got.threw === '--hardened: the hand-over from the relaunching process could not be read: its reader, a worker thread, could not start (ERR_ACCESS_DENIED); the server does not start', JSON.stringify(got));
    });

    // (fd 3 not open is refused by its fstat, before any read: the old
    // reader refused it too. The never-written pipe below is the new
    // reader's test)
    it('a fd 3 not open, or junk, refuses the start', async function() {
      this.timeout(30000);
      const none = await childTakes('3', 'none');
      assert.ok(typeof(none.threw) === 'string' && none.threw.startsWith('--hardened: the hand-over from the relaunching process could not be read ('), JSON.stringify(none));
      const junk = await childTakes('3', 'junk');
      assert.ok(junk.threw === '--hardened: the hand-over from the relaunching process is not one; the server does not start', JSON.stringify(junk));
    });

    it('a pipe on fd 3 that stays open with nothing written refuses the start at the bound, never holds it', async function() {
      this.timeout(30000);
      const got = await childTakes('3', 'silent');
      assert.ok(got.threw === '--hardened: the hand-over from the relaunching process did not come within 1 s; the server does not start', JSON.stringify(got));
    });

    whenHardened(it)('a start not under --permission never reads fd 3, whatever the variable', async function() {
      // (framework.js reads it only under the permission model: the first
      // process of a --hardened start, which relaunches with its own pipe)
      this.timeout(60000);
      const dir = tmpDirs.mkdtemp('ch-settings-');
      for (const fd3 of ['junk', 'silent']) {
        const got = await new Promise((resolve) => {
          const junk = path.join(dir, 'junk');
          fs.writeFileSync(junk, 'not a hand-over');
          const stdio = ['ignore', 'ignore', 'pipe', fd3 === 'junk' ? fs.openSync(junk, 'r') : 'pipe'];
          const env = Object.assign({}, process.env, {[realpaths.ENV]: '3'});
          const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'framework.js'), '--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--stdio', '--singleIdentity', '--store', 'local', '--storePath', path.join(dir, `store-${fd3}`)], {env, stdio, detached: process.platform !== 'win32'});
          if (typeof(stdio[3]) === 'number') fs.closeSync(stdio[3]);
          let err = '';
          child.stderr.on('data', (c) => { err += c; });
          const timer = setTimeout(() => {
            try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* gone */ }
            resolve({hung: true});
          }, 45000);
          child.on('close', (code) => { clearTimeout(timer); resolve({code, err}); });
        });
        assert.ok(got.hung !== true, `${fd3}: the start hung`);
        assert.ok(!/hand-over/.test(got.err), `${fd3}: ${got.err.slice(-1500)}`);
        assert.ok(/running under --permission/.test(got.err), `${fd3}: the relaunched server never ran: ${got.err.slice(-1500)}`);
        assert.strictEqual(got.code, 0, `${fd3}: ${got.err.slice(-1500)}`);
      }
    });
  });

  // Part 3, section 4: the operator's ceiling binds conversation too
  describe('the operator\'s ceiling', () => {
    const withCeiling = (c) => require('../../lib/settings-tool').create({mm: NO_MODULES, file, ceiling: () => c});
    const trusted = (ceiling) => ({state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: Object.assign({forbid: [], conversation: true}, ceiling)});

    // (forbidden: what runs is off, whatever was given or stored, and the row's bounds hold off only, as a ceiling lowers a cap's)
    it('autoUpgrade forbidden by the ceiling is off, whatever was given or stored; its bounds are off only', async () => {
      const t = withCeiling(trusted({forbid: ['autoUpgrade']}));
      const row = async () => (await t.get()).settings.find((x) => x.name === 'autoUpgrade');
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {autoUpgrade: true}}));
      for (const given of [null, true, false]) {
        options.autoUpgrade = given;
        const r = await row();
        assert.deepStrictEqual([r.value, r.bounds], ['off', {enum: ['off']}], `given ${given}`);
      }
      // (not forbidden: the bounds both)
      const free = (await withCeiling(trusted({})).get()).settings.find((x) => x.name === 'autoUpgrade');
      assert.deepStrictEqual(free.bounds, {enum: ['on', 'off']});
    });

    // (and set judges it as get shows it: forbidden, on is refused by the ceiling though the file stores on; an untrusted
    // ceiling shows it off too, fail-closed -- the medium on autoUpgrade's start value)
    it('autoUpgrade forbidden, the file storing on: set on is the ceiling\'s refusal; the stored on shown beside; untrusted shows off', async () => {
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {autoUpgrade: true}}));
      options.autoUpgrade = true;
      const t = withCeiling(trusted({forbid: ['autoUpgrade']}));
      await refused(t.set('autoUpgrade', 'on'), 'SETTING_FORBIDDEN_BY_CEILING');
      const r = (await t.get()).settings.find((x) => x.name === 'autoUpgrade');
      assert.deepStrictEqual([r.value, r.stored], ['off', 'on']);
      const u = withCeiling({state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the file is not owned by root'});
      assert.strictEqual((await u.get()).settings.find((x) => x.name === 'autoUpgrade').value, 'off');
    });

    // (F1 and F4: under a forbidding or untrusted ceiling, off is written whatever is stored -- nothing stored, or on --
    // and the change is said from the file's value)
    it('autoUpgrade off under a forbidding or untrusted ceiling is written, said from what the file held', async () => {
      const ceilings = [trusted({forbid: ['autoUpgrade']}), {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the file is not owned by root'}];
      for (const c of ceilings) {
        for (const before of [undefined, true]) {
          fs.rmSync(file, {force: true});
          fs.rmSync(path.join(home, 'history.jsonl'), {force: true});
          if (before !== undefined) fs.writeFileSync(file, JSON.stringify({version: 1, values: {autoUpgrade: before}}));
          options.autoUpgrade = true;
          const t = withCeiling(c);
          await t.set('autoUpgrade', 'off');
          assert.strictEqual(stored().autoUpgrade, false, `${c.state}, stored ${before}: written`);
          const line = history().filter((h) => h.setting === 'autoUpgrade').pop();
          assert.deepStrictEqual([line.old, line.new], [before === true, false], `${c.state}, stored ${before}: said from the file`);
        }
      }
    });

    it('a ceiling that cannot be trusted refuses every loosening, naming the file and why; tightening still works', async () => {
      const t = withCeiling({state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the file is not owned by root'});
      for (const [name, value] of [['maxOutputBytes', '64MiB'], ['autoUpgrade', 'on'], ['moduleSandbox', 'audit']]) {
        const err = await refused(t.set(name, value), 'SETTING_CEILING_UNTRUSTED');
        assert.match(err.message, /ceiling file \/etc\/countinghouse\/ceiling\.json cannot be trusted \(the file is not owned by root\)/);
      }
      assert.deepStrictEqual(await t.set('requestTimeout', '10s'), {name: 'requestTimeout', old: 60000, new: 10000, applies: 'now'});
    });

    it('a server under the permission model handed no ceiling: every loosening refused, saying so and what still works; tightening still works', async () => {
      const t = withCeiling({state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true});
      for (const [name, value] of [['maxOutputBytes', '64MiB'], ['autoUpgrade', 'on'], ['moduleSandbox', 'audit']]) {
        const err = await refused(t.set(name, value), 'SETTING_CEILING_HARDENED');
        assert.strictEqual(err.message, "This server runs under Node's permission model and doesn't have the operator's ceiling (/etc/countinghouse/ceiling.json, if there is one): nothing handed it over when the server started, and the model keeps it from reading the file itself. So it can't tell what the ceiling allows and refuses anything the ceiling could forbid: loosening a setting, or taking on settings a module declares. Nothing was changed, and a tighter value still works. Whoever starts the server can give the value as a start option, start it with countinghouse's --hardened option, which reads the ceiling first and hands it over, or start it without Node's permission model.");
      }
      assert.deepStrictEqual(await t.set('requestTimeout', '10s'), {name: 'requestTimeout', old: 60000, new: 10000, applies: 'now'});
    });

    // The reviewer's finding after #283: with a ceiling under the default
    // and nothing stored, ch-local starts the runtime at the ceiling. The
    // tool went by the file's default (16 MiB): get said 16 MiB, and a set
    // of 14 MiB passed as a tightening of it, was written above the
    // ceiling, and was said to apply now though nothing changed.
    describe('a ceiling under the default, nothing stored, the runtime started at the ceiling', () => {
      let t;
      beforeEach(() => {
        startedAt({maxOutputBytes: 12 * MiB, requestTimeout: 20000});
        t = withCeiling(trusted({maxOutputBytes: 12 * MiB, requestTimeout: 20000}));
      });

      it('get reports what the runtime runs with, not the file\'s default', async () => {
        const byName = Object.fromEntries((await t.get()).settings.map((s) => [s.name, s]));
        assert.deepStrictEqual(byName.maxOutputBytes, {name: 'maxOutputBytes', value: 12 * MiB, default: 16 * MiB, bounds: {min: MiB, max: 12 * MiB}, guarding: true, applies: 'now', changes: 'fixed by the operator'});
        assert.strictEqual(byName.requestTimeout.value, 20000);
      });

      it('a value above what runs is a loosening, refused by the ceiling; nothing is written', async () => {
        const e = await refused(t.set('maxOutputBytes', '14MiB'), 'SETTING_ABOVE_CEILING');
        assert.match(e.message, /maxOutputBytes 14MiB is above the ceiling this machine's operator set \(at most 12MiB\)/);
        await refused(t.set('requestTimeout', '25s'), 'SETTING_ABOVE_CEILING');
        assert.ok(!fs.existsSync(file), 'settings.json not written');
        assert.strictEqual(options.maxOutputBytes, 12 * MiB);
      });

      it('a value under what runs is a tightening of it: written, applied now, and said from the running value', async () => {
        assert.deepStrictEqual(await t.set('maxOutputBytes', '10MiB'), {name: 'maxOutputBytes', old: 12 * MiB, new: 10 * MiB, applies: 'now'});
        assert.strictEqual(stored().maxOutputBytes, 10 * MiB);
        assert.strictEqual(options.maxOutputBytes, 10 * MiB);
        assert.deepStrictEqual((({by, setting, old, new: n}) => ({by, setting, old, new: n}))(history().pop()), {by: 'settings tool', setting: 'maxOutputBytes', old: 12 * MiB, new: 10 * MiB});
      });

      it('the value that runs, asked for: it is stored (it holds when the ceiling is raised), and nothing changes now; again, a no-op', async () => {
        assert.deepStrictEqual(await t.set('maxOutputBytes', '12MiB'), {name: 'maxOutputBytes', old: 12 * MiB, new: 12 * MiB, applies: 'now'});
        assert.strictEqual(stored().maxOutputBytes, 12 * MiB, 'the user\'s choice, kept');
        const lines = history().length;
        assert.deepStrictEqual(await t.set('maxOutputBytes', '12MiB'), {name: 'maxOutputBytes', old: 12 * MiB, new: 12 * MiB, applies: 'now'});
        assert.strictEqual(history().length, lines, 'stored already: nothing recorded');
      });
    });

    it('a write above the ceiling AND above what runs is refused, also as a tightening of a stored value', async () => {
      // stored before the ceiling was lowered; ch-local started the runtime at the ceiling
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 64 * MiB}}));
      startedAt({maxOutputBytes: 12 * MiB});
      const t = withCeiling(trusted({maxOutputBytes: 12 * MiB}));
      await refused(t.set('maxOutputBytes', '32MiB'), 'SETTING_ABOVE_CEILING');
      assert.strictEqual(stored().maxOutputBytes, 64 * MiB, 'unchanged');
      // down to the ceiling: written, and nothing changes live
      assert.deepStrictEqual(await t.set('maxOutputBytes', '12MiB'), {name: 'maxOutputBytes', old: 64 * MiB, new: 12 * MiB, applies: 'now'});
      assert.strictEqual(stored().maxOutputBytes, 12 * MiB);
      // a ceiling that cannot be trusted refuses no tightening
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 64 * MiB}}));
      const untrusted = withCeiling({state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'x'});
      assert.strictEqual((await untrusted.set('maxOutputBytes', '32MiB')).new, 32 * MiB);
    });

    it('a tightening of what the runtime runs with is never refused by the ceiling, though it is still above it', async () => {
      // the ceiling was lowered under a runtime that runs above it (not yet clamped, or not ch-local's)
      fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 64 * MiB}}));
      startedAt({maxOutputBytes: 64 * MiB});
      const t = withCeiling(trusted({maxOutputBytes: 12 * MiB}));
      assert.deepStrictEqual(await t.set('maxOutputBytes', '32MiB'), {name: 'maxOutputBytes', old: 64 * MiB, new: 32 * MiB, applies: 'now'});
      assert.strictEqual(options.maxOutputBytes, 32 * MiB, 'lowered now');
      // a ceiling under a setting's least value: the least value can still be set
      const low = withCeiling(trusted({maxOutputBytes: 1000}));
      assert.strictEqual((await low.set('maxOutputBytes', '1MiB')).new, MiB);
      assert.strictEqual(options.maxOutputBytes, MiB);
    });

    it('a loosening it forbids, or a value above it: SETTING_ABOVE_CEILING; get shows the lowered bound', async () => {
      // modules: the operator's allowlist; ci-failure-triage is not on it
      const t = withCeiling(trusted({maxOutputBytes: 16 * MiB, forbid: ['autoUpgrade'], modules: ['other']}));
      await t.set('maxOutputBytes', '4MiB');
      assert.match((await refused(t.set('maxOutputBytes', '32MiB'), 'SETTING_ABOVE_CEILING')).message, /maxOutputBytes 32MiB is above the ceiling this machine's operator set \(at most 16MiB\)/);
      await refused(t.set('maxOutputBytes', '8MiB'), 'SETTING_NEEDS_CONFIRMATION');
      await t.set(EN, 'off');
      assert.match((await refused(t.set(EN, 'on'), 'SETTING_FORBIDDEN_BY_CEILING')).message, /enabled\.@countinghouse\/ch-pack-ci-failure-triage cannot be changed to on on this machine: its operator's ceiling forbids it/);
      await refused(t.set('autoUpgrade', 'on'), 'SETTING_FORBIDDEN_BY_CEILING');
      // a module on the allowlist may be turned on (asked for: not confirmed in conversation)
      await t.set('enabled.other', 'off');
      await refused(t.set('enabled.other', 'on'), 'SETTING_NEEDS_CONFIRMATION');
      const got = await t.get();
      assert.strictEqual(got.settings.find((x) => x.name === 'maxOutputBytes').bounds.max, 16 * MiB);
      // grouped per kind and outcome: the 8MiB request is not filed under the ceiling's refusal
      assert.deepStrictEqual(history().filter((h) => h.setting === 'maxOutputBytes' && h.asked != null).map((h) => [h.asked, h.change]),
        [[32 * MiB, 'refused by the ceiling'], [8 * MiB, 'not confirmed (not on the tested-client list)']]);
      // a ceiling below a setting's least value: get's bounds stay sane
      const low = withCeiling(trusted({maxOutputBytes: 1000}));
      assert.deepStrictEqual((await low.get()).settings.find((x) => x.name === 'maxOutputBytes').bounds, {min: MiB, max: MiB});
    });

    it('the control set from ch-local: a value above the ceiling is refused there too', () => {
      settingsTool.resetForTests();
      settingsTool.ceilingForControl(() => trusted({maxOutputBytes: 4 * MiB}));
      try {
        assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 6 * MiB}), {ok: false, code: 'SETTING_ABOVE_CEILING'});
        settingsTool.ceilingForControl(() => ({state: 'untrusted', file: 'x', problem: 'y'}));
        assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 100}), {ok: false, code: 'SETTING_ABOVE_CEILING'});
      } finally {
        settingsTool.ceilingForControl(() => ({state: 'none'}));
        settingsTool.resetForTests();
      }
    });
  });

  it('a change the history cannot record is not made: SETTING_NOT_RECORDED', async () => {
    fs.mkdirSync(path.join(home, 'history.jsonl'));
    await refused(tool.set('upgradeCheck', 'never'), 'SETTING_NOT_RECORDED');
    assert.ok(!fs.existsSync(file));
  });

  it('the settings lock: a fresh one, even empty, makes it wait then refuse SETTINGS_BUSY; a stale one is cleared', async () => {
    const lock = path.join(home, 'settings.lock');
    fs.writeFileSync(lock, '');
    await refused(tool.set('upgradeCheck', 'never'), 'SETTINGS_BUSY');
    assert.ok(fs.existsSync(lock));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    await tool.set('upgradeCheck', 'never');
    assert.ok(!fs.existsSync(lock), 'released');
  });

  it('a settings file not valid is never changed: SETTINGS_FILE_INVALID; a name it does not know is ignored', async () => {
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {maxOutputBytes: 1}}));
    const err = await refused(tool.set('upgradeCheck', 'never'), 'SETTINGS_FILE_INVALID');
    assert.match(err.message, /maxOutputBytes = 1, which is not allowed.*ch-local settings reset/);
    await refused(tool.get(), 'SETTINGS_FILE_INVALID');
    fs.writeFileSync(file, JSON.stringify({version: 1, values: {fromTheFuture: 1, upgradeCheck: 'never'}}));
    await tool.set('maxOutputBytes', '1MiB');
    assert.deepStrictEqual(stored(), {fromTheFuture: 1, upgradeCheck: 'never', maxOutputBytes: MiB}, 'kept for the reader that knows it');
  });

  it('control set applies in the runtime\'s unit: requestTimeout in seconds; a call already running keeps its timer', () => {
    const Timer = require('../../lib/timer');
    options.requestTimeout = 30000;
    options.maxOutputBytes = 8 * MiB;
    settingsTool.resetForTests();
    const running = new Timer();
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 20}), {ok: true});
    assert.strictEqual(options.requestTimeout, 20000);
    assert.strictEqual(running.timeout._idleTimeout, 30000, 'the running call\'s timer is unchanged');
    clearTimeout(running.timeout);
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 4 * MiB}), {ok: true});
    assert.strictEqual(options.maxOutputBytes, 4 * MiB);
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'locale', value: 'en-US'}), {ok: false, code: 'CONTROL_UNKNOWN_SETTING'}, 'no language setting');
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'moduleSandbox', value: 'audit'}), {ok: false, code: 'CONTROL_NOT_LIVE'});
    assert.deepStrictEqual(settingsTool.applyControlSet({name: EN, value: false}), {ok: false, code: 'CONTROL_NOT_LIVE'}, 'a module is turned off by its enabled.<module> in the file');
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'pack.ci-failure-triage', value: false}), {ok: false, code: 'CONTROL_UNKNOWN_SETTING'}, 'no setting is a pack\'s (M5b)');
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'nope', value: 1}), {ok: false, code: 'CONTROL_UNKNOWN_SETTING'});
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 121}), {ok: false, code: 'SETTING_OUT_OF_BOUNDS'}, 'one second above the most, 120 s');
  });

  it('control set: a value above the one the workers started with applies at the next start; back to it applies now', () => {
    options.requestTimeout = 30000;
    options.maxOutputBytes = 8 * MiB;
    settingsTool.resetForTests();
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 2 * MiB}), {ok: true});
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 16 * MiB}), {ok: false, code: 'CONTROL_APPLIES_AT_START'}, 'the validators\' heap is sized at start');
    assert.strictEqual(options.maxOutputBytes, 2 * MiB, 'unchanged');
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'maxOutputBytes', value: 8 * MiB}), {ok: true});
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 60}), {ok: false, code: 'CONTROL_APPLIES_AT_START'});
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 30}), {ok: true});
  });

  it('an earlier {autoUpgrade} that is not a boolean makes the file unusable: never dropped by the next write', async () => {
    fs.writeFileSync(file, JSON.stringify({autoUpgrade: 'yes'}));
    await refused(tool.set('upgradeCheck', 'never'), 'SETTINGS_FILE_INVALID');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {autoUpgrade: 'yes'});
    fs.writeFileSync(file, JSON.stringify({autoUpgrade: true}));
    await tool.set('upgradeCheck', 'never');
    assert.deepStrictEqual(stored(), {autoUpgrade: true, upgradeCheck: 'never'});
  });

  it('a home it cannot write to: SETTINGS_FILE_INVALID naming what failed; the history shows no change', async function() {
    if (process.platform === 'win32' || process.getuid() === 0) this.skip();
    fs.writeFileSync(path.join(home, 'history.jsonl'), '');
    fs.chmodSync(home, 0o555);
    try {
      const err = await refused(tool.set('upgradeCheck', 'never'), 'SETTINGS_FILE_INVALID');
      assert.match(err.message, /its lock cannot be created \(EACCES\)/);
    } finally {
      fs.chmodSync(home, 0o755);
    }
    assert.strictEqual(fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8'), '');
    assert.ok(!fs.readdirSync(home).some((n) => n.endsWith('.tmp')));
  });

  it('get reads only the history\'s tail, the last 50, and never shows ch-local\'s host or pid', async () => {
    const lines = [];
    for (let n = 0; n < 2000; n++) lines.push(JSON.stringify({at: `t${n}`, host: 'box', pid: 7, by: 'cli', setting: 'upgradeCheck', old: 'daily', new: 'never', pad: 'x'.repeat(40)}));
    fs.writeFileSync(path.join(home, 'history.jsonl'), `${lines.join('\n')}\n`);
    assert.ok(fs.statSync(path.join(home, 'history.jsonl')).size > 64 * 1024, 'premise: larger than the tail read');
    const {history: h} = await tool.get();
    assert.strictEqual(h.length, 50);
    assert.strictEqual(h[49].at, 't1999');
    assert.strictEqual(h[0].at, 't1950');
    assert.deepStrictEqual(Object.keys(h[0]).sort(), ['at', 'by', 'new', 'old', 'setting']);
  });

  it('every set is said on stderr too', async () => {
    const LOG = require('../../lib/logger');
    const said = [];
    const was = LOG.I;
    LOG.I = (line) => said.push(line);
    try { await tool.set('upgradeCheck', 'never'); } finally { LOG.I = was; }
    assert.deepStrictEqual(said, ['countinghouse_settings: upgradeCheck changed from "daily" to "never" by settings tool']);
  });

  it('a live set reaches every running module worker, only its fields; a worker takes only those, each of its own type', () => {
    options.requestTimeout = 30000;
    options.maxOutputBytes = 8 * MiB;
    settingsTool.resetForTests();
    settingsTool.applyControlSet({name: 'requestTimeout', value: 20});
    const sent = [];
    settingsTool.broadcastLiveOptions({a: {sendMessageToWorker: (m) => sent.push(m)}, b: {sendMessageToWorker: (m) => sent.push(m)}, gone: null});
    assert.deepStrictEqual(sent, [0, 1].map(() => ({command: 'live-options', options: {maxOutputBytes: 8 * MiB, requestTimeout: 20000}})));
    // a worker started after the tighten holds 20 s; a loosening back to 30 s reaches it
    const worker = {requestTimeout: 20000, maxOutputBytes: 8 * MiB, moduleSandbox: 'enforce'};
    settingsTool.applyControlSet({name: 'requestTimeout', value: 30});
    settingsTool.applyLiveOptions(worker, settingsTool.liveOptions());
    assert.strictEqual(worker.requestTimeout, 30000);
    settingsTool.applyLiveOptions(worker, {moduleSandbox: 'audit', requestTimeout: 'soon', maxOutputBytes: -1});
    assert.deepStrictEqual(worker, {requestTimeout: 30000, maxOutputBytes: 8 * MiB, moduleSandbox: 'enforce'});
  });

  it('a live set reaches a worker in the same unit as the main thread\'s, from a worker started with setResolvedOptions (#112 with #183)', () => {
    // the main thread from the CLI (seconds), a worker's options from it
    options.setOptions({requestTimeout: 30, maxOutputBytes: 8 * MiB});
    const worker = options.getOptionsForWorker();
    assert.strictEqual(worker.requestTimeout, options.requestTimeout, 'started in the same unit');
    settingsTool.resetForTests();
    // ch-local sends seconds (its runtimeValue); the main thread holds ms
    assert.deepStrictEqual(settingsTool.applyControlSet({name: 'requestTimeout', value: 20}), {ok: true});
    settingsTool.applyLiveOptions(worker, settingsTool.liveOptions());
    assert.deepStrictEqual([options.requestTimeout, worker.requestTimeout], [20000, 20000]);
  });

  it('listed only in the single-identity profile with --settingsFile; never addressable by ctx.call', () => {
    const toolRegistry = require('../../lib/mcp/tool-registry');
    const callAddress = require('../../lib/call-address');
    const was = {singleIdentity: options.singleIdentity, settingsFile: options.settingsFile};
    try {
      options.singleIdentity = true;
      options.settingsFile = file;
      assert.ok(toolRegistry.platformTools().some((t) => t.name === 'countinghouse_settings'));
      options.settingsFile = null;
      assert.ok(!toolRegistry.platformTools().some((t) => t.name === 'countinghouse_settings'));
      options.singleIdentity = false;
      options.settingsFile = file;
      assert.ok(!toolRegistry.platformTools().some((t) => t.name === 'countinghouse_settings'), 'never over HTTP or multi-tenant');
    } finally {
      Object.assign(options, was);
    }
    assert.ok(require('../../lib/mcp/tool-name').RESERVED_TOOL_NAMES.includes('countinghouse_settings'));
    assert.strictEqual(callAddress.parseAddress('countinghouse_settings'), null, 'a built-in is no device/service/action address');
  });
  tmpDirs.hooks();
});
