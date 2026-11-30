'use strict';

// LM1 B2, Task 4: the local provider's own behaviour. Without --meter one
// user has no balance to run out of and no neighbour to be limited for
// (spec section 1 and 4): every call is recorded, none refused, and nothing
// keyed by an API key is written. With --meter, its records persist.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {LocalMeteringProvider} = require('../../lib/metering');

function call(provider, method, ...args) {
  return new Promise((resolve) => provider[method](...args, (err, result) => resolve({err, result})));
}
function tmpStore() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ch-metering-02-'));
}
function filesUnder(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap((d) => d.isDirectory()
    ? filesUnder(path.join(dir, d.name)) : [path.join(dir, d.name)]);
}

describe('metering 02: the local provider (LM1 B2)', function() {
  this.timeout(20000);

  it('without --meter: records every call, refuses none, and writes no key', async () => {
    const storePath = tmpStore();
    const key = 'local-0123456789abcdef0123456789abcdef';
    const p = new LocalMeteringProvider({storePath, meter: false, rateLimitMaxPerInterval: 1, rateLimitIntervalMs: 1000});
    for (let i = 0; i < 1000; i++) {
      const r = await call(p, 'recordCall', key, 'tool', 5);
      assert.deepStrictEqual({charged: r.result.charged, balance: r.result.balance}, {charged: 0, balance: null});
      assert.strictEqual((await call(p, 'rateLimit', key)).result.limited, false);
    }
    assert.deepStrictEqual((await call(p, 'checkBalance', key)).result, {balance: null});
    assert.strictEqual(p.callCount(key, 'tool'), 1000);
    // (and no Map holds the key: the limiter PR's medium, 5)
    assert.ok(![...p.calls.keys()].includes(key), 'calls is keyed by the fingerprint');
    p.close();
    for (const f of filesUnder(storePath)) assert.ok(!fs.readFileSync(f, 'utf8').includes(key), f);
  });

  it('with --meter: the records survive a new provider on the same store, keyed by the key\'s fingerprint, never the key', async () => {
    const storePath = tmpStore();
    const key = 'operator-key-with-a-balance-0001';
    const a = new LocalMeteringProvider({storePath, meter: true});
    await call(a, 'recordCall', key, 'tool', 2);
    a.close();
    const b = new LocalMeteringProvider({storePath, meter: true});
    assert.deepStrictEqual((await call(b, 'checkBalance', key)).result, {balance: -2});
    b.close();
    const {meterId} = require('../../lib/key-fingerprint');
    assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(storePath, 'metering.json'), 'utf8'))), [meterId(key)]);
    for (const f of filesUnder(storePath)) assert.ok(!fs.readFileSync(f, 'utf8').includes(key), f);
  });

  it('meterId is the same in every process and state, and full-length', () => {
    const {meterId} = require('../../lib/key-fingerprint');
    assert.strictEqual(meterId('k'), meterId('k'));
    assert.notStrictEqual(meterId('k'), meterId('k2'));
    assert.ok(/^sha256:[0-9a-f]{64}$/.test(meterId('k')), meterId('k'));
  });

  it('with --meter: two processes charging one key lose no charge', async () => {
    const storePath = tmpStore();
    const MOD = require('path').resolve(__dirname, '../../lib/metering/local-provider');
    const charger = () => new Promise((resolve, reject) => {
      const p = require('child_process').spawn(process.execPath, ['-e', `
        const LocalMeteringProvider = require(${JSON.stringify(MOD)});
        const p = new LocalMeteringProvider({storePath: ${JSON.stringify(storePath)}, meter: true});
        let n = 0;
        const next = () => p.recordCall('shared-key', 't', 1, (err) => {
          if (err) { process.stderr.write(err.message); process.exit(1); }
          if (++n < 50) return next();
          p.close();
        });
        next();
      `], {stdio: ['ignore', 'ignore', 'pipe']});
      let err = '';
      p.stderr.on('data', (c) => { err += c; });
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err))));
    });
    await Promise.all([charger(), charger()]);
    const check = new LocalMeteringProvider({storePath, meter: true});
    assert.strictEqual((await call(check, 'checkBalance', 'shared-key')).result.balance, -100);
    check.close();
  });

  it('with --meter: a balance seeded while the provider runs is the one it charges', async () => {
    const storePath = tmpStore();
    const p = new LocalMeteringProvider({storePath, meter: true});
    const run = require('child_process').spawnSync(process.execPath,
      [require('path').resolve(__dirname, '../../bin/countinghouse-meter.js'), 'set', '--storePath', storePath, '--balance', '100'],
      {encoding: 'utf8', env: Object.assign({}, process.env, {COUNTINGHOUSE_SEED_KEY: 'seeded-while-running'})});
    assert.strictEqual(run.status, 0, run.stderr);
    assert.strictEqual((await call(p, 'checkBalance', 'seeded-while-running')).result.balance, 100);
    assert.strictEqual((await call(p, 'recordCall', 'seeded-while-running', 't', 1)).result.balance, 99);
    p.close();
  });

  it('with --meter: a record keeps its other fields, and a toolPriceRecord stored as a string (as Redis stores it) counts', async () => {
    const storePath = tmpStore();
    const {meterId} = require('../../lib/key-fingerprint');
    fs.writeFileSync(path.join(storePath, 'metering.json'), JSON.stringify({[meterId('k')]:
      {balance: 10, toolPriceRecord: JSON.stringify({t: {count: 1}}), note: 'kept'}}));
    const p = new LocalMeteringProvider({storePath, meter: true});
    assert.strictEqual((await call(p, 'recordCall', 'k', 't', 3)).result.charged, 0);
    assert.strictEqual((await call(p, 'recordCall', 'k', 't', 3)).result.charged, 3);
    p.close();
    const r = JSON.parse(fs.readFileSync(path.join(storePath, 'metering.json'), 'utf8'))[meterId('k')];
    assert.strictEqual(r.note, 'kept');
    assert.strictEqual(r.balance, 7);
  });
});

// A key's own record that the ledger can't use answers LEDGER_RECORD_INVALID, as the Redis provider's does (its record checks: a
// record that is not one, a free-call record that is not JSON or not an object, a balance that is not a number), never balance 0 and
// no free calls. Its billed calls are refused before they run, its charge writes nothing, and nothing else is marked: every other key
// is served.
describe('metering 02: a key record the ledger can\'t use (LEDGER_RECORD_INVALID, as Redis)', function() {
  this.timeout(20000);
  const tmp = require('../helpers/test-tmp').forFile(['ch-metering-02r-']);
  const {meterId} = require('../../lib/key-fingerprint');
  const BAD = [
    ['a free-call record that is not JSON', {balance: 10, toolPriceRecord: '{not json'}, {balanceRead: 10}],
    ['a free-call record that is not an object', {balance: 10, toolPriceRecord: 5}, {balanceRead: 10}],
    ['a free-call record that is JSON but no object', {balance: 10, toolPriceRecord: '5'}, {balanceRead: 10}],
    ['a free-call record that is JSON null', {balance: 10, toolPriceRecord: 'null'}, {balanceRead: 10}],
    ['a balance that is not a number', {balance: 'x'}, {}],
    ['a padded balance', {balance: ' 10'}, {}],
    ['a binary balance (Number reads it, Lua does not)', {balance: '0b101'}, {}],
    ['an octal balance', {balance: '0o17'}, {}],
    ['a free-call record no JSON encoder writes back (1e999)', {balance: 10, toolPriceRecord: '{"t":{"count":1e999}}'}, {balanceRead: 10}],
    ['a balance of another type', {balance: true}, {}],
    ['a record that is a list', [1, 2], {}],
    ['a record that is a string', 'ten', {}]
  ];
  for (const [what, record, {balanceRead}] of BAD) {
    it(`${what}: its billed calls are refused, its charge writes nothing, other keys are served`, async () => {
      const storePath = tmp.mkdtemp('ch-metering-02r-');
      const file = path.join(storePath, 'metering.json');
      fs.writeFileSync(file, JSON.stringify({[meterId('bad')]: record, [meterId('good')]: {balance: '10'}}));
      const p = new LocalMeteringProvider({storePath, meter: true});
      try {
        const refused = (r) => r.err != null && r.err.code === 'LEDGER_RECORD_INVALID';
        assert.ok(refused(await call(p, 'chargeable', 'bad')), 'chargeable');
        // (rateLimit takes its options after its callback)
        assert.ok(refused(await new Promise((resolve) => p.rateLimit('bad', (err, result) => resolve({err, result}), {billed: true}))), 'a billed call\'s gate');
        assert.ok(refused(await call(p, 'recordCall', 'bad', 't', 3)), 'its charge');
        // (the balance read as Redis's checkBalance reads it: the record and its balance, never its free-call record)
        const balance = await call(p, 'checkBalance', 'bad');
        if (balanceRead != null) assert.strictEqual(balance.result.balance, balanceRead);
        else assert.ok(refused(balance), 'its balance');
        // (this provider is not marked by the refused charge: another key is served by it)
        assert.strictEqual((await call(p, 'chargeable', 'good')).err, null);
        assert.strictEqual((await call(p, 'recordCall', 'good', 't', 1)).result.balance, 9);
        p.close();
        assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[meterId('bad')] !== undefined, true);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[meterId('bad')], record, 'the bad record was not written');
        // (and nothing else is marked: another key is charged as before)
        const q = new LocalMeteringProvider({storePath, meter: true});
        try {
          assert.strictEqual((await call(q, 'recordCall', 'bad', 't', 3)).err.code, 'LEDGER_RECORD_INVALID');
          assert.strictEqual((await call(q, 'chargeable', 'good')).err, null);
          assert.strictEqual((await call(q, 'recordCall', 'good', 't', 3)).result.balance, 6);
        } finally { q.close(); }
      } finally { p.close(); }
    });
  }
  it('a record repaired meanwhile is served again, read again at most once a second; the log names it by fingerprint, then says it can be used', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02r-');
    const file = path.join(storePath, 'metering.json');
    fs.writeFileSync(file, JSON.stringify({[meterId('k')]: {balance: 'x'}}));
    let clock = 1000;
    const LOG = require('../../lib/logger');
    const said = [];
    const was = {W: LOG.W, I: LOG.I};
    LOG.W = (line) => said.push(['W', line]); LOG.I = (line) => said.push(['I', line]);
    const p = new LocalMeteringProvider({storePath, meter: true, now: () => clock});
    try {
      assert.strictEqual((await call(p, 'chargeable', 'k')).err.code, 'LEDGER_RECORD_INVALID');
      assert.strictEqual((await call(p, 'chargeable', 'k')).err.code, 'LEDGER_RECORD_INVALID');
      // (repaired by another process; within the second it is not read again)
      fs.writeFileSync(file, JSON.stringify({[meterId('k')]: {balance: 10}}));
      clock += 500;
      assert.strictEqual((await call(p, 'chargeable', 'k')).err.code, 'LEDGER_RECORD_INVALID');
      clock += 600;
      assert.strictEqual((await call(p, 'chargeable', 'k')).err, null);
      assert.strictEqual((await call(p, 'recordCall', 'k', 't', 1)).result.balance, 9);
      const fp = require('../../lib/key-fingerprint').keyFingerprint('k');
      const lines = said.filter(([, l]) => l.includes('usage record'));
      assert.deepStrictEqual(lines, [['W', `the usage record of ${fp} can't be used (the balance is not a number); its charged calls are refused until it is repaired`],
        ['I', `the usage record of ${fp} can be used again; its charged calls are served`]]);
      // (the exact lines: by the key's fingerprint, never the key)
    } finally { LOG.W = was.W; LOG.I = was.I; p.close(); }
  });
  // (a record that turns bad after the map was read: the charge finds it
  // under the store lock and is refused, and the gate refuses the key's next
  // billed call before it runs -- never runs it uncharged)
  it('a record broken after the map was read: one charge refused, then the gate refuses before the call runs', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02r-');
    const file = path.join(storePath, 'metering.json');
    fs.writeFileSync(file, JSON.stringify({[meterId('k')]: {balance: 10}}));
    const clock = 1000;
    const p = new LocalMeteringProvider({storePath, meter: true, now: () => clock});
    try {
      assert.strictEqual((await call(p, 'chargeable', 'k')).err, null, 'good when read');
      // (a hand edit: the map in memory still holds the good record)
      fs.writeFileSync(file, JSON.stringify({[meterId('k')]: {balance: 'ten'}}));
      assert.strictEqual((await call(p, 'recordCall', 'k', 't', 1)).err.code, 'LEDGER_RECORD_INVALID', 'the charge, under the lock');
      const gate = await call(p, 'chargeable', 'k');
      assert.ok(gate.err != null && gate.err.code === 'LEDGER_RECORD_INVALID', `the next billed call refused before it runs: ${JSON.stringify(gate.err && gate.err.code)}`);
    } finally { p.close(); }
  });

  // (the object form, as the local ledger holds it: a count no JSON encoder
  // writes back is refused as the string form's is)
  it('an object-form free-call record with a count no JSON encoder writes back (1e999): refused', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02r-');
    const file = path.join(storePath, 'metering.json');
    // (raw text: JSON.stringify would write null)
    fs.writeFileSync(file, `{${JSON.stringify(meterId('k'))}: {"balance": 10, "toolPriceRecord": {"t": {"count": 1e999}}}}`);
    const p = new LocalMeteringProvider({storePath, meter: true});
    try {
      assert.strictEqual((await call(p, 'chargeable', 'k')).err.code, 'LEDGER_RECORD_INVALID');
      assert.strictEqual((await call(p, 'recordCall', 'k', 't', 1)).err.code, 'LEDGER_RECORD_INVALID');
    } finally { p.close(); }
  });

  it('a key with no record yet is a new one, at 0', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02r-');
    const p = new LocalMeteringProvider({storePath, meter: true});
    try {
      assert.strictEqual((await call(p, 'chargeable', 'new')).err, null);
      assert.strictEqual((await call(p, 'recordCall', 'new', 't', 2)).result.balance, -2);
    } finally { p.close(); }
  });
  tmp.hooks();
});

// A billed call the ledger refuses is still counted by the per-key limiter (CLAUDE.md: a call that isn't billed still counts),
// and over the key's budget a billed call gets the limit's answer before its charge is asked about (the owner's ruling on the
// final review, 11-29: the limit first, then the charge). A stream of refused calls so stops reading a corrupt ledger at the limit.
describe('metering 02: a billed call the ledger refuses is counted; over the limit, the limit answers first', function() {
  this.timeout(20000);
  const tmp = require('../helpers/test-tmp').forFile(['ch-metering-02c-']);
  const billed = (p, key) => new Promise((resolve) => p.rateLimit(key, (err, result) => resolve({err, result}), {billed: true}));
  const unbilled = (p, key) => new Promise((resolve) => p.rateLimit(key, (err, result) => resolve({err, result})));
  it('a corrupt ledger: two billed calls refused LEDGER_CORRUPT and counted; the third is limited without the ledger read; an unbilled one is limited too', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02c-');
    fs.writeFileSync(path.join(storePath, 'metering.json'), '{"not": json');
    // (a wide window: the four calls fall in it whatever the machine's pace)
    const p = new LocalMeteringProvider({storePath, meter: true, rateLimitMaxPerInterval: 2, rateLimitIntervalMs: 60000});
    try {
      for (let i = 0; i < 2; i++) assert.strictEqual((await billed(p, 'k')).err.code, 'LEDGER_CORRUPT', `billed call ${i + 1}`);
      let reads = 0;
      const reload = p.file.reload.bind(p.file);
      p.file.reload = () => { reads += 1; return reload(); };
      const third = await billed(p, 'k');
      assert.strictEqual(third.err, null);
      assert.strictEqual(third.result.limited, true, 'the third billed call is over the budget');
      assert.strictEqual(reads, 0, 'the ledger is not read for a call over the budget');
      assert.strictEqual((await unbilled(p, 'k')).result.limited, true, 'the refused billed calls counted against the budget');
      // (another key's budget is its own)
      assert.strictEqual((await unbilled(p, 'other')).result.limited, false);
    } finally { p.close(); }
  });
  it('a limiter that errors: a billed call on a corrupt ledger gets the ledger\'s own refusal; a chargeable() that throws is answered, never left uncaught', async () => {
    const storePath = tmp.mkdtemp('ch-metering-02c-');
    fs.writeFileSync(path.join(storePath, 'metering.json'), '{"not": json');
    const p = new LocalMeteringProvider({storePath, meter: true, rateLimitMaxPerInterval: 2, rateLimitIntervalMs: 60000});
    try {
      p._rateLimiter = (id, cb) => setImmediate(cb, new Error('limiter down'));
      // (the ledger's code, which says an operator must repair it, never the limiter's retry-shortly)
      assert.strictEqual((await billed(p, 'k')).err.code, 'LEDGER_CORRUPT');
      p._rateLimiter = (id, cb) => setImmediate(cb, null, 0, 1);
      p.chargeable = () => { throw new Error('chargeable threw'); };
      const r = await billed(p, 'k');
      assert.strictEqual(r.err && r.err.message, 'chargeable threw', 'answered with the throw, as the call\'s error');
    } finally { p.close(); }
  });
  tmp.hooks();
});
