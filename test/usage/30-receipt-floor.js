// A successful call's receipt while a server call it made is still running:
// its figures are a floor. A scenario reads once through its part, starts a
// second call it does not wait for (the stand-in's 'hang', never answered),
// waits on a third that the stand-in answers only once that hang has reached
// it, and answers. Its receipt says what was read so far, as the least
// ("read at least ... (some calls were still running)"), and _meta's receipt
// says complete: false. A call the runtime's own timer ends while its server
// call is out is a failure, and carries no receipt at all (test/usage/04 and
// 31 too).
//
// Single-thread mode: nothing aborts the hanging call (only a worker's call
// has a token to drop), so the receipt is always the floor. Worker mode,
// through the main thread: the answer also drops the call's token, which
// aborts the hanging call and records it ended (0 B), so the answer may be
// built before or after that record: the floor, or the exact receipt that
// counts the aborted call. Each is asserted whole. (The direct peer channel
// carries no usage id to a part, lib/usage/hop.js, so a part's server calls
// over it are not counted at all: not run here.)
// --store local (no Redis), on 127.0.0.1 with --debug, which allows the
// loopback stand-in. No real host is ever declared.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {startRemoteServer} = require('../helpers/remote-mcp-server');
const {testPort} = require('../helpers/test-env');
const {WORDS} = require('../../lib/usage');
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-usage-30-']);

const PORT = testPort(9845);
const STAND_IN = testPort(9846);
const KEY = 'usage-30-key';
const TOKEN = `ghp_${'E'.repeat(36)}`;

// the scenario: one answered remote call through its part, one left running, one more, then its answer
function writeScenario(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'floorService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'floor-scenario', version: '1.0.0', countinghouse: {role: 'scenario', calls: ['remote-probe/probeService.callTool']}}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: 'floor-scenario', manufacturer: 'countinghouse-test', modelDescription: 'usage 30: a call answered while its server call still runs',
    serviceList: {'urn:countinghouse-test:serviceID:floorService': {actionList: [{name: 'read_then_hang', description: 'Reads through its part, and answers while a call it started still runs.',
      input: {schema: '/floorService/read_then_hang/input'}, output: {schema: '/floorService/read_then_hang/output'}},
    {name: 'read_then_wait', description: 'Reads once through its part, then waits on a call that never answers.',
      input: {schema: '/floorService/read_then_wait/input'}, output: {schema: '/floorService/read_then_wait/output'}}]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    floorService: {read_then_hang: {input: {type: 'object'}, output: {type: 'object'}}, read_then_wait: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'floorService', 'read_then_hang.js'),
    "module.exports = async (input, ctx) => {\n" +
    "  await ctx.call('remote-probe/probeService.callTool', {tool: 'echo_text', args: {a: 1}});\n" +
    "  ctx.call('remote-probe/probeService.callTool', {tool: 'hang', args: {}}).catch(() => {});\n" +
    "  await ctx.call('remote-probe/probeService.callTool', {tool: 'after_hang', args: {b: 2}});\n" +
    "  return {output: {done: true}};\n" +
    "};\n");
  fs.writeFileSync(path.join(dir, 'handlers', 'floorService', 'read_then_wait.js'),
    "module.exports = async (input, ctx) => {\n" +
    "  await ctx.call('remote-probe/probeService.callTool', {tool: 'echo_text', args: {a: 1}});\n" +
    "  return {output: (await ctx.call('remote-probe/probeService.callTool', {tool: 'hang', args: {}})).output};\n" +
    "};\n");
}

[['single-thread mode', false],
  ['worker mode, through the main thread', true]].forEach(([mode, aborts]) => {
  describe(`usage 30: a success answered while its server call runs has a floor receipt, ${mode}`, function() {
    this.timeout(120000);
    let standIn = null;
    let server = null;
    before(async () => {
      const root = tmpDirs.mkdtemp('ch-usage-30-');
      // As a pack is: the scenario, and its part under its node_modules.
      const scenario = path.join(root, 'floor-scenario');
      const probe = path.join(scenario, 'node_modules', 'remote-probe');
      fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'remote-probe'), probe, {recursive: true});
      const pkgPath = path.join(probe, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkg.countinghouse.remotes[0].url = `http://127.0.0.1:${STAND_IN}/mcp`;
      pkg.countinghouse.remotes[0].tools = pkg.countinghouse.remotes[0].tools.concat(['hang', 'after_hang']);
      pkg.countinghouse.role = 'part';
      fs.writeFileSync(pkgPath, JSON.stringify(pkg));
      writeScenario(scenario);
      const auth = path.join(root, 'auth.json');
      fs.writeFileSync(auth, JSON.stringify({[KEY]: {userName: 'usage-30', devices: ['*'], runsModules: ['floor-scenario']}}), {mode: 0o600});
      const allowance = path.join(root, 'remote-credentials.json');
      fs.writeFileSync(allowance, JSON.stringify({[`http://127.0.0.1:${STAND_IN}`]: ['CH_TEST_REMOTE_TOKEN']}));
      standIn = await startRemoteServer(STAND_IN);
      // --store local keeps no Redis; startServer would add the harness's --redisUrl.
      const redisUrl = process.env.CH_TEST_REDIS_URL;
      delete process.env.CH_TEST_REDIS_URL;
      try {
        // (the request timer ends read_then_wait while its hang is out; read_then_hang answers well within it)
        // (each start's mode on its own line: worker mode names its sandbox, sandbox 74)
        server = await startServer(PORT, [...(aborts ? ['--workerThread', '--no-directPeerChannels', '--moduleSandbox', 'enforce'] : ['--no-workerThread']),
          '--debug', '--debugKey', KEY, '--requestTimeout', '10',
          '--store', 'local', '--storePath', path.join(root, 'store'), '--moduleDataPath', path.join(root, 'module_data'), '--modulePath', path.join(root, 'modules'),
          '--authConfigPath', auth, '--remoteCredentials', allowance, '--loadModule', scenario], {env: {CH_TEST_REMOTE_TOKEN: TOKEN}});
      } finally {
        if (redisUrl !== undefined) process.env.CH_TEST_REDIS_URL = redisUrl;
      }
    });
    after(async () => {
      if (server != null) await stopServer(server);
      // (answers the hang still waiting, then closes: nothing outlives this file)
      if (standIn != null) await standIn.close();
    });

    it('the success\'s receipt is a floor while its call runs, after the module\'s answer', async () => {
      const raw = await mcpCall(PORT, KEY, 'read_then_hang', {});
      const shown = JSON.stringify(raw).slice(0, 1500);
      assert.strictEqual(raw.isError, false, shown);
      // the stand-in saw all three, the read first (the handler waits on it);
      // after_hang answered only once the hang was waiting there (else its
      // text, 'no hang arrived', makes bytesIn 22, not 14)
      const seen = standIn.calls.filter((c) => c === 'echo_text' || c === 'hang' || c === 'after_hang');
      assert.deepStrictEqual([seen[0], seen.slice(1).sort()], ['echo_text', ['after_hang', 'hang']], shown);
      const receipt = raw._meta['countinghouse/receipt'];
      assert.ok(receipt != null, shown);
      const said = raw.content[raw.content.length - 1].text;
      // Two outcomes, both true and each asserted whole (no branch passes on
      // a shape it does not name): in worker mode the hanging call's abort is
      // recorded when the call's token is dropped, before or after the answer
      // is built. Before: every server call had ended, the aborted one
      // reading nothing, so the receipt is exact. After: it was still out, so
      // the receipt is the floor. Single-thread mode has no token to drop:
      // always the floor.
      if (!aborts || receipt.complete === false) {
        // the hanging call still ran when the answer was built: the floor
        assert.deepStrictEqual([receipt.calls, receipt.bytesIn, receipt.complete, receipt.servers], [2, 14, false, ['probe']], shown);
        assert.strictEqual(said.indexOf(`read ${WORDS.floor}14 B in 2 calls to probe ${WORDS.running}; `), 0, shown);
      } else {
        // its abort was recorded first: every call ended, the aborted one read nothing
        assert.deepStrictEqual([receipt.calls, receipt.bytesIn, receipt.complete, receipt.servers], [3, 14, undefined, ['probe']], shown);
        assert.strictEqual(said.indexOf('read 14 B in 3 calls to probe; '), 0, shown);
      }
      // the module's answer is first, the receipt its own block after it
      assert.ok(raw.content.length >= 2 && raw.content[0].text !== said, shown);
    });

    it('a call the timer ends while its server call is out is a failure: no receipt', async () => {
      const before = standIn.calls.length;
      const raw = await mcpCall(PORT, KEY, 'read_then_wait', {});
      const shown = JSON.stringify(raw).slice(0, 1500);
      assert.strictEqual(raw.isError, true, shown);
      assert.strictEqual(raw._meta['countinghouse/code'], 'DEVICE_NOT_RESPONDING', shown);
      // the stand-in saw both calls: the second was out when the timer ended the call
      assert.deepStrictEqual(standIn.calls.slice(before).filter((c) => c === 'echo_text' || c === 'hang'), ['echo_text', 'hang'], shown);
      assert.ok(raw._meta['countinghouse/receipt'] === undefined, shown);
      assert.strictEqual(raw.content.length, 1, shown);
    });
    tmpDirs.hooks();
  });
});
