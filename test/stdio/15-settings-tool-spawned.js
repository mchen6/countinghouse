// countinghouse_settings end to end (packs in place, part 2, plan Task A5):
// a spawned single-identity runtime lists it only with --settingsFile; get
// and a tightening set answer; a loosening is a tool error and changes
// nothing. The rules themselves are stdio 14's (server-free).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {startStdio, withoutRedisNoise, INITIALIZE} = require('../helpers/stdio-client');
const {whenHardened} = require('../helpers/hardened-node');
const tmp = require('../helpers/test-tmp');

// No module: the single-identity profile lists only a pack's scenario tools,
// and the built-ins are what is tested here.
// A start with --settingsFile and no --requestTimeout runs at the operator's
// ceiling where it is lower (framework.js), so each start here is handed the
// test's own ceiling, none unless named (test/fixtures/ceiling-preload.js),
// never the host's. Appended to the runner's NODE_OPTIONS, the path quoted;
// inside quotes Node reads a backslash as an escape, so a Windows path's
// backslashes (and any quote) are escaped.
const PRELOAD = path.join(__dirname, '..', 'fixtures', 'ceiling-preload.js');
function ceilingEnv(c = 'none') {
  const own = process.env.NODE_OPTIONS;
  const require_ = `--require "${PRELOAD.replace(/[\\"]/g, (ch) => `\\${ch}`)}"`;
  return {NODE_OPTIONS: own != null && own !== '' ? `${own} ${require_}` : require_, CH_TEST_CEILING: typeof(c) === 'string' ? c : JSON.stringify(c)};
}
function start(home, extra = [], ceiling = 'none') {
  return startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'),
    '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'), ...extra], {env: ceilingEnv(ceiling)});
}

describe('stdio 15: countinghouse_settings, spawned', function() {
  this.timeout(60000);
  let home;
  let io = null;
  beforeEach(() => { home = tmp.mkdtemp('ch-settings-'); });
  afterEach(async () => { if (io != null) await io.stop(); io = null; tmp.remove(home); });

  const listed = async () => {
    const list = await io.request({jsonrpc: '2.0', id: 10, method: 'tools/list', params: {}}, 30000);
    assert.ok(list.result != null, `${JSON.stringify(list)}; ${withoutRedisNoise(io.err)}`);
    return list.result.tools.map((t) => t.name);
  };
  const call = (id, args) => io.request({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'countinghouse_settings', arguments: args}});

  // (a runtime tool the caller can't use: answered as a name never
  // registered, #458's second high round, 3)
  it('without --settingsFile: not listed, and answered as a name never registered', async () => {
    io = start(home);
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    assert.ok(!(await listed()).includes('countinghouse_settings'), withoutRedisNoise(io.err));
    const r = await call(2, {action: 'get'});
    assert.deepStrictEqual(r.error, {code: -32602, message: 'unknown tool: countinghouse_settings; countinghouse_overview shows what is installed here and which tools you can use'});
  });

  it('with --settingsFile: listed; get answers; a tightening set is written; a loosening is refused and changes nothing', async () => {
    const file = path.join(home, 'settings.json');
    io = start(home, ['--settingsFile', file]);
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    assert.ok((await listed()).includes('countinghouse_settings'), withoutRedisNoise(io.err));
    const got = await call(2, {action: 'get'});
    assert.ok(!got.result.isError, JSON.stringify(got.result));
    // no --requestTimeout and no ceiling: a --settingsFile start runs at
    // 60 s, the default get says
    const row = got.result.structuredContent.settings.find((s) => s.name === 'requestTimeout');
    assert.deepStrictEqual([row.value, row.default], [60000, 60000], JSON.stringify(row));
    const set = await call(3, {action: 'set', name: 'requestTimeout', value: '20s'});
    assert.deepStrictEqual(set.result.structuredContent, {name: 'requestTimeout', old: 60000, new: 20000, applies: 'now'});
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values, {requestTimeout: 20000});
    // a loosening conversation may never make (part 3): automatic upgrades on,
    // on every OS (a loosening is refused here whatever the sandbox's mode)
    const loosen = await call(4, {action: 'set', name: 'autoUpgrade', value: 'on'});
    assert.strictEqual(loosen.result.isError, true);
    assert.strictEqual(loosen.result._meta['countinghouse/code'], 'SETTING_LOOSENS_A_GUARD');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values, {requestTimeout: 20000});
    const bad = await call(5, {action: 'unset'});
    assert.strictEqual(bad.result._meta['countinghouse/code'], 'ARGUMENTS_INVALID');
    const history = fs.readFileSync(path.join(home, 'history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    // the change made, then the refused loosening as asked (part 3, section 5), never as a change
    assert.deepStrictEqual(history.map((h) => [h.by, h.setting, h.new, h.asked, h.change]), [
      ['settings tool', 'requestTimeout', 20000, undefined, undefined], ['settings tool', 'autoUpgrade', undefined, true, 'refused, terminal only']]);
    // (#538: what a refused module load points at) a client's first read of
    // a settings file that cannot be used answers how to fix it
    fs.writeFileSync(file, '{');
    const unusable = await call(6, {action: 'get'});
    assert.strictEqual(unusable.result.isError, true, JSON.stringify(unusable));
    assert.strictEqual(unusable.result._meta['countinghouse/code'], 'SETTINGS_FILE_INVALID');
    assert.match(unusable.result.content[0].text, /it is not JSON.*reset it with `ch-local settings reset` in a terminal/);
  });

  // A start by hand, no --requestTimeout, under a trusted ceiling of 45 s:
  // the tool's 60 s default never starts above it; get says what runs, the
  // ceiling as its bound, and the default beside them. A given value is the
  // operator's own, untouched (lib/settings-tool.js startTimeoutDefault).
  it('with --settingsFile under a trusted 45 s ceiling: it starts at 45 s, not the 60 s default; a given --requestTimeout is kept', async () => {
    const file = path.join(home, 'settings.json');
    const row = async (extra) => {
      io = start(home, ['--settingsFile', file, ...extra], {version: 1, requestTimeout: 45000});
      await io.request({...INITIALIZE, id: 1}, 30000);
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const got = await call(2, {action: 'get'});
      assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
      const r = got.result.structuredContent.settings.find((s) => s.name === 'requestTimeout');
      await io.stop(); io = null;
      return r;
    };
    const bounded = await row([]);
    assert.deepStrictEqual([bounded.value, bounded.bounds.max, bounded.default], [45000, 45000, 60000], JSON.stringify(bounded));
    const given = await row(['--requestTimeout', '30']);
    assert.strictEqual(given.value, 30000, JSON.stringify(given));
  });

  // The same start under a trusted ceiling, the other cap and the given
  // values (lib/settings-tool.js startLimits): maxOutputBytes not given
  // starts at the ceiling's bound where it is under 16 MiB; a given value
  // above a trusted bound, or a loosening the ceiling forbids, refuses the
  // start (exit 2, one line); under a ceiling that can't be trusted a given
  // value runs, and one line says the ceiling was not applied to it.
  const settingRow = async (extra, ceiling, name) => {
    io = start(home, ['--settingsFile', path.join(home, 'settings.json'), ...extra], ceiling);
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    const got = await call(2, {action: 'get'});
    assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
    const r = got.result.structuredContent.settings.find((s) => s.name === name);
    const err = io.err;
    await io.stop(); io = null;
    return {row: r, err};
  };
  // a start that should refuse: its exit, waited for at most 20 s; one still
  // running then is stopped (the test fails, never leaves it up)
  const exitOf = async (bad) => {
    let timer;
    const r = await Promise.race([bad.exited, new Promise((resolve) => { timer = setTimeout(() => resolve('running'), 20000); })]);
    clearTimeout(timer);
    if (r !== 'running') return r;
    await bad.stop();
    return {code: 'still running after 20 s'};
  };
  const refusedStart = async (args, ceiling, line) => {
    // (the mode named, enforce, unless the case gives its own or runs without
    // workers: sandbox 74 asks every new start to name its mode. Enforce is
    // the default with workers, so these start as one naming none would; that
    // the default is never refused under a forbid is stdio 14's startLimits.)
    const named = args.includes('--moduleSandbox') || args.includes('--no-workerThread');
    const bad = startStdio([...(named ? [] : ['--moduleSandbox', 'enforce']), '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
      '--moduleDataPath', path.join(home, 'module_data'), '--settingsFile', path.join(home, 'settings.json'), ...args], {env: ceilingEnv(ceiling)});
    const ended = await exitOf(bad);
    assert.strictEqual(ended.code, 2, `${args.join(' ')}: ${withoutRedisNoise(bad.err)}`);
    assert.ok(bad.err.includes(line), `${args.join(' ')}: ${withoutRedisNoise(bad.err)}`);
  };
  const FILE = '/etc/countinghouse/ceiling.json';

  it('with --settingsFile under a trusted 4 MiB ceiling, no --maxOutputBytes: it starts at 4 MiB, not 16 MiB', async () => {
    const {row} = await settingRow([], {version: 1, maxOutputBytes: 4194304}, 'maxOutputBytes');
    assert.deepStrictEqual([row.value, row.default], [4194304, 16777216], JSON.stringify(row));
  });

  // the four refusals under a trusted ceiling: [the start's own flags, the ceiling, the line]
  const REFUSED = [
    [['--workerThread', '--requestTimeout', '90'], {version: 1, requestTimeout: 45000},
      `--requestTimeout 90 is above the operator's ceiling (${FILE}): at most 45 seconds here`],
    [['--workerThread', '--maxOutputBytes', '33554432'], {version: 1, maxOutputBytes: 4194304},
      `--maxOutputBytes 33554432 is above the operator's ceiling (${FILE}): at most 4194304 bytes (4 MiB) here`],
    [['--workerThread', '--moduleSandbox', 'audit'], {version: 1, forbid: ['moduleSandbox']},
      `--moduleSandbox audit is forbidden by the operator's ceiling (${FILE}): start with --moduleSandbox enforce`],
    [['--no-workerThread'], {version: 1, forbid: ['moduleSandbox']},
      `--no-workerThread runs modules outside the sandbox, which the operator's ceiling (${FILE}) forbids: start with --workerThread`]];

  it('with --settingsFile under a trusted ceiling: a given value above its bound, or a loosening it forbids, refuses the start', async function() {
    if (process.platform === 'win32') this.skip();
    this.timeout(120000);
    for (const [args, ceiling, line] of REFUSED) await refusedStart(args, ceiling, line);
  });

  // Adding --hardened, a tightening, is never a way past a trusted ceiling:
  // its parent, which can read the ceiling, refuses before it relaunches,
  // with the same line (framework.js)
  whenHardened(it)('with --settingsFile and --hardened under a trusted ceiling: the same four starts are refused, with the same lines', async function() {
    if (process.platform !== 'linux') this.skip();
    this.timeout(120000);
    for (const [args, ceiling, line] of REFUSED) await refusedStart(['--hardened', ...args], ceiling, line);
  });

  // Under --hardened the server holds the ceiling its parent read, handed
  // over (lib/settings-ceiling.js handOver), and starts a cap not given under
  // a trusted bound at the bound exactly, as a start without --hardened does,
  // and nothing is said. Its parent passes no flag on: the bound below 30 s
  // and 16 MiB is the server's own read of the hand-over. (Before, the parent
  // passed the bound on as a flag, since the server couldn't read the ceiling.)
  whenHardened(it)('with --settingsFile and --hardened, no cap given, under a trusted bound below the default: the server runs at the bound exactly', async function() {
    if (process.platform !== 'linux') this.skip();
    this.timeout(180000);
    // (the settings file in a folder of its own: --hardened refuses a start
    // whose settings folder holds the module folders, lib/hardened-launch.js)
    const served = async (ceiling) => {
      fs.mkdirSync(path.join(home, 'conf'), {recursive: true});
      io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
        '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', path.join(home, 'conf', 'settings.json'),
        '--moduleSandbox', 'enforce'], {env: ceilingEnv(ceiling)});
      await io.request({...INITIALIZE, id: 1}, 30000);
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const got = await call(2, {action: 'get'});
      assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
      const value = (name) => got.result.structuredContent.settings.find((x) => x.name === name).value;
      const r = {values: [value('requestTimeout'), value('maxOutputBytes')], said: io.err.includes('the operator\'s ceiling'), err: io.err};
      await io.stop(); io = null;
      return r;
    };
    const both = await served({version: 1, requestTimeout: 7000, maxOutputBytes: 4194304});
    assert.deepStrictEqual([both.values, both.said], [[7000, 4194304], false], withoutRedisNoise(both.err));
    const whole = await served({version: 1, requestTimeout: 20000});
    assert.deepStrictEqual([whole.values, whole.said], [[20000, 16777216], false], withoutRedisNoise(whole.err));
  });

  // The line about a ceiling not applied ("starting anyway") comes after the
  // start's own refusals, never before one (the focused review of #681's
  // fold, N1): here --heldBackFile given with no path, refused after the
  // ceiling is read
  it('with --settingsFile under a ceiling that can\'t be trusted: a start refused for another reason says nothing of the ceiling', async function() {
    if (process.platform === 'win32') this.skip();
    const bad = start(home, ['--settingsFile', path.join(home, 'settings.json'), '--requestTimeout', '90', '--moduleSandbox', 'enforce', '--heldBackFile'], 'untrusted');
    const ended = await exitOf(bad);
    assert.strictEqual(ended.code, 2, withoutRedisNoise(bad.err));
    assert.ok(bad.err.includes('--heldBackFile needs a path'), withoutRedisNoise(bad.err));
    assert.ok(!bad.err.includes('the operator\'s ceiling'), withoutRedisNoise(bad.err));
  });

  it('with --settingsFile under a ceiling that can\'t be trusted: a given --requestTimeout runs as given, and one line says the ceiling was not applied', async function() {
    if (process.platform === 'win32') this.skip();
    const {row, err} = await settingRow(['--requestTimeout', '90'], 'untrusted', 'requestTimeout');
    assert.strictEqual(row.value, 90000, JSON.stringify(row));
    assert.ok(err.includes(`the operator's ceiling (${FILE}) can't be trusted (the file is not owned by root), so it was not applied to --requestTimeout 90`), withoutRedisNoise(err));
    const none = await settingRow([], 'untrusted', 'requestTimeout');
    assert.strictEqual(none.row.value, 30000, 'a default fails closed: the runtime\'s own 30 s');
    assert.ok(!none.err.includes('was not applied'), 'nothing given: nothing to say');
  });

  it('an unparsable --requestTimeout stops the start, with or without --settingsFile', async function() {
    this.timeout(120000);
    for (const extra of [[], ['--settingsFile', path.join(home, 'settings.json')]]) {
      const bad = start(home, ['--requestTimeout', 'soon', ...extra]);
      const ended = await exitOf(bad);
      assert.strictEqual(ended.code, 2, withoutRedisNoise(bad.err));
      assert.ok(bad.err.includes('--requestTimeout must be a number of seconds (got "soon")'), withoutRedisNoise(bad.err));
    }
  });

  // The parent's line about a ceiling not applied comes only when it
  // relaunches: never "starting anyway" before a refusal of its own
  whenHardened(it)('with --settingsFile and --hardened under a ceiling that can\'t be trusted: a start the parent refuses says nothing of the ceiling', async function() {
    if (process.platform !== 'linux') this.skip();
    const bad = startStdio(['--no-workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
      '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', path.join(home, 'settings.json')], {env: ceilingEnv('untrusted')});
    const ended = await exitOf(bad);
    assert.strictEqual(ended.code, 2, withoutRedisNoise(bad.err));
    assert.ok(bad.err.includes('--hardened needs --workerThread'), withoutRedisNoise(bad.err));
    assert.ok(!bad.err.includes('the operator\'s ceiling'), withoutRedisNoise(bad.err));
  });

  // --hardened's child can't examine the ceiling: a given value is the
  // operator's own and runs. The line, if any, is the parent's, which read the
  // ceiling: its true state and cause, never the child's (the Fable review of
  // #681, M2). The parent's read is the test's ceiling; the relaunched
  // child's is real (the preload stands aside there). A start under
  // --permission by hand, handed nothing, reads the ceiling itself (to serve
  // at all it needs reads above its install, lib/hardened-launch.js
  // startProblem) and says its own line. Both run the given value, 90 s.
  whenHardened(it)('with --settingsFile, --hardened and --requestTimeout 90: the relaunched child says nothing, its parent says the ceiling\'s state; a start under --permission by hand says its own; both run 90', async function() {
    if (process.platform !== 'linux') this.skip();
    this.timeout(180000);
    const UNTRUSTED = `the operator's ceiling (${FILE}) can't be trusted (the file is not owned by root), so it was not applied to --requestTimeout 90; starting anyway`;
    const served = async (ceiling, nodeArgs) => {
      fs.mkdirSync(path.join(home, 'conf'), {recursive: true});
      io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'), '--modulePath', path.join(home, 'modules'),
        '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', path.join(home, 'conf', 'settings.json'), '--requestTimeout', '90',
        '--moduleSandbox', 'enforce'], {env: ceilingEnv(ceiling), nodeArgs});
      await io.request({...INITIALIZE, id: 1}, 30000);
      io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
      const got = await call(2, {action: 'get'});
      assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
      const value = (name) => got.result.structuredContent.settings.find((x) => x.name === name).value;
      const lines = io.err.split(/\r?\n/).filter((l) => l.includes('the operator\'s ceiling'));
      const r = {values: [value('requestTimeout'), value('maxOutputBytes')], lines, err: io.err};
      await io.stop(); io = null;
      return r;
    };
    const relaunched = await served('untrusted', []);
    assert.deepStrictEqual(relaunched.lines, [UNTRUSTED], withoutRedisNoise(relaunched.err));
    const none = await served('none', []);
    assert.deepStrictEqual(none.lines, [], withoutRedisNoise(none.err));
    // by hand: --permission given, no parent; it may read everything (as any
    // start under it that serves must), and write only its home
    const byHand = await served('untrusted', ['--permission', '--allow-fs-read=*', `--allow-fs-write=${home}`, '--allow-worker', '--allow-child-process']);
    assert.deepStrictEqual(byHand.lines, [UNTRUSTED], withoutRedisNoise(byHand.err));
    assert.deepStrictEqual([relaunched.values, none.values, byHand.values], [[90000, 16777216], [90000, 16777216], [90000, 16777216]]);
  });

  // Under --hardened the child, which serves, decides the timeout by the
  // ceiling its parent read and handed over (lib/settings-ceiling.js
  // handOver), as any start decides it: the parent is given the test's
  // ceiling, none, so the child starts at any start's 60 s (framework.js;
  // lib/settings-tool.js startTimeoutDefault). Before, it couldn't examine the
  // ceiling and started at the runtime's own 30 s.
  whenHardened(it)('with --settingsFile under --hardened, no --requestTimeout: the child runs at any start\'s 60 s, by the ceiling handed over', async function() {
    // --hardened is tested on Linux (the sandbox jobs), as stdio 02 does
    if (process.platform !== 'linux') this.skip();
    // (in a folder of its own: --hardened refuses one that holds the module folders)
    fs.mkdirSync(path.join(home, 'conf'), {recursive: true});
    const file = path.join(home, 'conf', 'settings.json');
    io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'),
      '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', file,
      '--moduleSandbox', 'enforce'], {env: ceilingEnv('none')});
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    const got = await call(2, {action: 'get'});
    assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
    const r = got.result.structuredContent.settings.find((x) => x.name === 'requestTimeout');
    assert.deepStrictEqual([r.value, r.default], [60000, 60000], JSON.stringify(r));
  });

  // autoUpgrade as ch-local gives it at the start (--autoUpgrade): the tool shows the value given, the file's stored
  // beside it where they differ; a set judged from the file's value (here off, a terminal change for the next start)
  // answers as such; a value the flag doesn't take stops the start. (The operator's ceiling is read only from its
  // root-owned system path, so a forbidding one is stdio 14's and 17's, server-free.)
  it('--autoUpgrade on: get shows on; the file\'s off beside it; set off answers as done for the next start; a bad value stops the start', async () => {
    const file = path.join(home, 'settings.json');
    io = start(home, ['--settingsFile', file, '--autoUpgrade', 'on']);
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    const row = async (id) => {
      const got = await call(id, {action: 'get'});
      assert.strictEqual(got.result.isError, false, JSON.stringify(got.result));
      const r = got.result.structuredContent.settings.find((s) => s.name === 'autoUpgrade');
      return {value: r.value, stored: r.stored, has: Object.prototype.hasOwnProperty.call(r, 'stored')};
    };
    assert.deepStrictEqual(await row(2), {value: 'on', stored: undefined, has: false}, withoutRedisNoise(io.err));
    // (on as given: no change, nothing written)
    const same = await call(3, {action: 'set', name: 'autoUpgrade', value: 'on'});
    assert.strictEqual(same.result.isError, false, JSON.stringify(same.result));
    assert.deepStrictEqual(same.result.structuredContent, {name: 'autoUpgrade', old: 'on', new: 'on', applies: 'next start'});
    assert.strictEqual(fs.existsSync(file), false, 'nothing written');
    // (off: a tightening, written, though off is the bare default; what runs this start stays as given)
    const off = await call(4, {action: 'set', name: 'autoUpgrade', value: 'off'});
    assert.strictEqual(off.result.isError, false, JSON.stringify(off.result));
    assert.deepStrictEqual(off.result.structuredContent, {name: 'autoUpgrade', old: 'on', new: 'off', applies: 'next start'});
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values, {autoUpgrade: false});
    assert.deepStrictEqual(await row(5), {value: 'on', stored: 'off', has: true});
    // (on again, over the stored off: a loosening, from a terminal only)
    const back = await call(6, {action: 'set', name: 'autoUpgrade', value: 'on'});
    assert.strictEqual(back.result.isError, true);
    assert.strictEqual(back.result._meta['countinghouse/code'], 'SETTING_LOOSENS_A_GUARD');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).values, {autoUpgrade: false});
    await io.stop();
    // (a value it doesn't take: the start stops, saying why)
    const bad = start(home, ['--settingsFile', file, '--autoUpgrade', 'yes']);
    const ended = await bad.exited;
    assert.strictEqual(ended.code, 2, withoutRedisNoise(bad.err));
    assert.match(bad.err, /--autoUpgrade must be on or off \(got "yes"\)/);
  });
});
