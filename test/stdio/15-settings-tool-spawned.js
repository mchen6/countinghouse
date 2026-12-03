// countinghouse_settings end to end (packs in place, part 2, plan Task A5):
// a spawned single-identity runtime lists it only with --settingsFile; get
// and a tightening set answer; a loosening is a tool error and changes
// nothing. The rules themselves are stdio 14's (server-free).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {startStdio, withoutRedisNoise, INITIALIZE} = require('../helpers/stdio-client');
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

  // Under --hardened the child, which serves, decides the timeout, and under
  // --permission it can't examine the ceiling (no read is granted on it), so
  // it starts at the runtime's own 30 s, whatever the host holds: started
  // without the test's preload, so this is what the real read gives
  // (framework.js; lib/settings-tool.js startTimeoutDefault).
  it('with --settingsFile under --hardened, no --requestTimeout: the child can\'t examine the ceiling and runs at 30 s', async function() {
    // --hardened is tested on Linux (the sandbox jobs), as stdio 02 does
    if (process.platform !== 'linux') this.skip();
    const file = path.join(home, 'settings.json');
    io = startStdio(['--workerThread', '--store', 'local', '--storePath', path.join(home, 'store'),
      '--modulePath', path.join(home, 'modules'), '--moduleDataPath', path.join(home, 'module_data'), '--hardened', '--settingsFile', file,
      '--moduleSandbox', 'enforce']);
    await io.request({...INITIALIZE, id: 1}, 30000);
    io.notify({jsonrpc: '2.0', method: 'notifications/initialized'});
    const got = await call(2, {action: 'get'});
    assert.ok(got.result != null && !got.result.isError, `${JSON.stringify(got)}; ${withoutRedisNoise(io.err)}`);
    const r = got.result.structuredContent.settings.find((x) => x.name === 'requestTimeout');
    assert.deepStrictEqual([r.value, r.default], [30000, 60000], JSON.stringify(r));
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
