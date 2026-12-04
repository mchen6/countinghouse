// A write's position, as the worker's fs patch sends it: Node writes at a
// non-negative safe integer, and at the descriptor's own position for
// anything else (-1, another negative, a bigint, a string, a fraction, an
// unsafe number), for a buffer and a string alike, through every write
// shape. A write longer than one of the broker's chunks is sent as chunks,
// each after the one before: at the position plus what was written, or at
// the descriptor's own. Run patched (audit and enforce) and plain (Node
// itself over the same tree), and compared. A chunk the broker answers
// with 0 bytes ends the write, as Node answers a write once. And through a
// module's own worker, under --moduleSandbox audit and enforce (the worker's
// lockdown installed), compared with the same handler run by Node itself.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const {runBrokered} = require('../helpers/brokered-worker');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {mkdtemp} = require('../helpers/test-tmp');
const {toolOutput} = require('../helpers/tool-result');

const SCRIPT = path.join(__dirname, 'scripts', 'write-positions.js');
const ZERO = path.join(__dirname, 'scripts', 'write-zero.js');
const CHUNK = 16 * 1024 * 1024;
const PROBE = path.join(ROOT, 'test', 'fixtures', 'write-position-probe');
const KEY = 'aabbcc';
const TOOL = 'write_position_probe_probeservice_write';
const PORT = testPort(9731);

describe('fs-broker 45: a write lands where Node writes it, through the patch', function() {
  this.timeout(120000);

  let plain = null;
  before(async () => {
    const m = await runBrokered(SCRIPT, {patch: false});
    assert.strictEqual(m.ok, true, JSON.stringify(m));
    plain = m.r;
  });

  for (const mode of ['audit', 'enforce']) {
    it(`every write shape and position lands as Node's own (${mode})`, async () => {
      const m = await runBrokered(SCRIPT, {patch: true, mode});
      assert.strictEqual(m.ok, true, JSON.stringify(m));
      // (the control: Node writes the short one at 4 at 4, and at -1 after the read)
      assert.deepStrictEqual(plain['writeSync at 4, short'], {wrote: 3, size: 8, head: 'abQdXXZh', aroundChunk: null, tail: 'XXZh', nextAt: 2});
      assert.deepStrictEqual(plain['writeSync at -1, short'], {wrote: 3, size: 8, head: 'abXXZQgh', aroundChunk: null, tail: 'ZQgh', nextAt: 5});
      const keys = Object.keys(plain);
      assert.strictEqual(keys.length, Object.keys(m.r).length);
      const wrong = keys.filter((k) => JSON.stringify(m.r[k]) !== JSON.stringify(plain[k]));
      assert.deepStrictEqual(wrong.map((k) => [k, m.r[k], plain[k]]), []);
    });

    it(`a write whose chunk the broker answers with 0 bytes ends there, answering what was written (${mode})`, async () => {
      let zeros = 0;
      const wrapHandle = (handle) => async (op, args) => {
        if (op === 'write' && args[1] && args[1].length === 3) { zeros++; return 0; }
        return handle(op, args);
      };
      const m = await runBrokered(ZERO, {patch: true, mode, wrapHandle, within: 30000});
      assert.strictEqual(m.ok, true, JSON.stringify(m));
      const want = {};
      for (const shape of ['writeSync', 'writeSync at 0', 'write', 'writevSync', 'FileHandle.write']) {
        want[`${shape}, short`] = 0;
        want[`${shape}, past a chunk`] = CHUNK;
      }
      assert.deepStrictEqual(m.r, want);
      // (each 3-byte chunk asked once)
      assert.strictEqual(zeros, 10);
    });
  }

  describe('through a module\'s worker, its lockdown installed', () => {
    let server = null;
    let base = null;
    let plain = null;
    before(async () => {
      const dir = mkdtemp('wpp-');
      try { plain = (await require(path.join(PROBE, 'handlers', 'probeService', 'write.js'))({root: dir})).output; } finally { fs.rmSync(dir, {recursive: true, force: true}); }
      // (the control: Node writes the long one at -1 after the read, in order)
      assert.deepStrictEqual(plain['writeSync at -1'], {wrote: CHUNK + 3, size: CHUNK + 6, head: 'abXX', aroundChunk: 'XXXXXXZQ', tail: 'XXZQ'});
    });
    beforeEach(() => { base = mkdtemp('wpp-'); });
    afterEach(() => {
      stopServer(server);
      server = null;
      fs.rmSync(base, {recursive: true, force: true});
    });

    for (const mode of ['audit', 'enforce']) {
      it(`a module's long write at -1, at a bigint and at none lands as Node's own (${mode})`, async () => {
        server = await startServer(PORT, ['--workerThread', '--debug', '--debugKey', KEY, '--moduleSandbox', mode,
          '--moduleDataPath', path.join(base, 'store'), '--loadModule', PROBE]);
        const r = await mcpCall(PORT, KEY, TOOL, {});
        assert.deepStrictEqual(toolOutput(r), plain, JSON.stringify(r).slice(0, 2000));
      });
    }
  });
});
