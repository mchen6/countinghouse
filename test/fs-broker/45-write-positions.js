// A write's position, as the worker's fs patch sends it: Node writes at a
// non-negative safe integer, and at the descriptor's own position for
// anything else (-1, another negative, a bigint, a string, a fraction, an
// unsafe number), for a buffer and a string alike, through every write
// shape. A write longer than one of the broker's chunks is sent as chunks,
// each after the one before: at the position plus what was written, or at
// the descriptor's own. Run patched (audit and enforce) and plain (Node
// itself over the same tree), and compared.
const assert = require('assert');
const path = require('path');
const {runBrokered} = require('../helpers/brokered-worker');

const SCRIPT = path.join(__dirname, 'scripts', 'write-positions.js');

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
      assert.deepStrictEqual(plain['writeSync at 4, short'], {wrote: 3, size: 8, head: 'abcdXXZh', aroundChunk: null, tail: 'XXZh'});
      assert.deepStrictEqual(plain['writeSync at -1, short'], {wrote: 3, size: 8, head: 'abXXZfgh', aroundChunk: null, tail: 'Zfgh'});
      const keys = Object.keys(plain);
      assert.strictEqual(keys.length, Object.keys(m.r).length);
      const wrong = keys.filter((k) => JSON.stringify(m.r[k]) !== JSON.stringify(plain[k]));
      assert.deepStrictEqual(wrong.map((k) => [k, m.r[k], plain[k]]), []);
    });
  }
});
