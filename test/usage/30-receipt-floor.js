// A failed call's receipt while a server call it made is still running: its
// figures are a floor. A scenario hops to a part that calls its remote twice:
// the first answers, the second never does (the stand-in's 'hang'), and the
// runtime's own request timer ends the call. The error result carries the
// module-independent receipt after the runtime's answer: what was read so
// far, said as the least ("at least ... (some calls were still running)"),
// and _meta's receipt says complete: false.
//
// Single-thread mode: nothing aborts the hanging call (only a worker's call
// has a token to drop), so the receipt is always the floor. Worker mode,
// through the main thread: the timeout also drops the call's token, which
// aborts the hanging call and records it ended (0 B), on its own timer
// (lib/device-manager.js dropAfter) beside the session's, so the answer may
// be built before or after that record: the floor, or the exact receipt that
// counts the aborted call. Each is asserted whole. (The direct peer channel
// carries no usage id to a part, lib/usage/hop.js, so a part's server calls
// over it are not counted at all, a success's included: not run here.)
// --store local (no Redis), on 127.0.0.1 with --debug, which allows the
// loopback stand-in. No real host is ever declared.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {startRemoteServer} = require('../helpers/remote-mcp-server');
const {testPort} = require('../helpers/test-env');
const {FAILURE_WORDS} = require('../../lib/usage/receipt');
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-usage-30-']);

const PORT = testPort(9845);
const STAND_IN = testPort(9846);
const KEY = 'usage-30-key';
const TOKEN = `ghp_${'E'.repeat(36)}`;

// the scenario: one answered remote call through its part, then one that hangs
function writeScenario(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'floorService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'floor-scenario', version: '1.0.0', countinghouse: {role: 'scenario', calls: ['remote-probe/probeService.callTool']}}));
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: 'floor-scenario', manufacturer: 'countinghouse-test', modelDescription: 'usage 30: a call timed out while its server call still runs',
    serviceList: {'urn:countinghouse-test:serviceID:floorService': {actionList: [{name: 'read_then_hang', description: 'Reads once through its part, then waits on a call that never answers.',
      input: {schema: '/floorService/read_then_hang/input'}, output: {schema: '/floorService/read_then_hang/output'}}]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    floorService: {read_then_hang: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'floorService', 'read_then_hang.js'),
    "module.exports = async (input, ctx) => {\n" +
    "  await ctx.call('remote-probe/probeService.callTool', {tool: 'echo_text', args: {a: 1}});\n" +
    "  return {output: (await ctx.call('remote-probe/probeService.callTool', {tool: 'hang', args: {}})).output};\n" +
    "};\n");
}

[['single-thread mode', false],
  ['worker mode, through the main thread', true]].forEach(([mode, aborts]) => {
  describe(`usage 30: a call that times out while its server call runs has a floor receipt, ${mode}`, function() {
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
      pkg.countinghouse.remotes[0].tools = pkg.countinghouse.remotes[0].tools.concat(['hang']);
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
        // the request timer: room for the part's start, the first call's
        // answer and the second going out (the stand-in records each as it
        // arrives, asserted below), and only then the timer's end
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

    it('the timed-out call\'s receipt is a floor, after the runtime\'s answer', async () => {
      const raw = await mcpCall(PORT, KEY, 'read_then_hang', {});
      const shown = JSON.stringify(raw).slice(0, 1500);
      assert.strictEqual(raw.isError, true, shown);
      assert.strictEqual(raw._meta['countinghouse/code'], 'DEVICE_NOT_RESPONDING', shown);
      // the stand-in saw both calls: the second was out when the timer ended the call
      assert.deepStrictEqual(standIn.calls.filter((c) => c === 'echo_text' || c === 'hang'), ['echo_text', 'hang'], shown);
      const receipt = raw._meta['countinghouse/receipt'];
      assert.ok(receipt != null, shown);
      const said = raw.content[raw.content.length - 1].text;
      const ended = `${FAILURE_WORDS.coded('DEVICE_NOT_RESPONDING')}; ${FAILURE_WORDS.tail}`;
      // Two outcomes, both true and each asserted whole (no branch passes on
      // a shape it does not name): in worker mode the hanging call's abort is
      // recorded on the token's own timer, before or after the answer is
      // built. Before: the call ended (0 B read) and every server call had,
      // so the receipt is exact. After: it was still out, so the receipt is
      // the floor. Single-thread mode has no token to drop: always the floor.
      if (!aborts || receipt.complete === false) {
        // the hanging call still ran when the answer was built: the floor
        assert.deepStrictEqual([receipt.calls, receipt.complete, receipt.servers], [1, false, ['probe']], shown);
        assert.strictEqual(said, `${FAILURE_WORDS.lead}${FAILURE_WORDS.floor}read 7 B in 1 call to probe ${FAILURE_WORDS.running}; ${ended}`, shown);
      } else {
        // its abort was recorded first: every call ended, the aborted one read nothing
        assert.deepStrictEqual([receipt.calls, receipt.complete, receipt.servers], [2, undefined, ['probe']], shown);
        assert.strictEqual(said, `${FAILURE_WORDS.lead}read 7 B in 2 calls to probe; ${ended}`, shown);
      }
      // the runtime's answer is first, the receipt its own block after it
      assert.ok(raw.content.length >= 2 && raw.content[0].text !== said, shown);
    });
    tmpDirs.hooks();
  });
});
