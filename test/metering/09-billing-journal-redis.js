'use strict';
// The billing journal on Redis (lib/metering/redis-provider.js lostKind,
// settleOwed), on a real Redis: a charge that failed is journaled `owed` only
// when it surely did not land -- a reply Redis gave (the script refused it),
// or a command node_redis never sent -- and `unsure` otherwise (a command
// sent whose reply was lost, a deadline, an error of a kind not known), so a
// settle can never charge twice. A settle applies an owed entry once: the
// record's `settled:<source>` mark is compared and set in the same script.
const assert = require('assert');
const redis = require('redis');
const {redisUrlFor} = require('../helpers/test-env');
const {meterId} = require('../../lib/key-fingerprint');

describe('metering 09: the billing journal on Redis', function() {
  this.timeout(30000);
  const RedisMeteringProvider = require('../../lib/metering/redis-provider');
  const resilient = require('../../lib/redis-resilient');
  const logger = require('../../lib/logger');
  const tag = `m09-${process.pid}`;
  const KEY = `${tag}-key`;
  let client = null;
  let provider = null;
  let realLog = null;
  const cmd = (c, name, ...args) => new Promise((resolve, reject) => c[name](...args, (e, r) => (e ? reject(e) : resolve(r))));
  const charge = (p, key = KEY) => new Promise((resolve) => p.recordCall(key, 'tool-a', 2, (err, r) => resolve({err, r})));
  const settle = (entry) => new Promise((resolve) => provider.settleOwed(entry, (err, r) => resolve({err, r})));
  const entry = (seq, cost = 3, source = 'srv.ab12cd34') => ({id: `${source}:${seq}`, meter: meterId(KEY), fp: 'fp', tool: 'tool-a', cost});
  const record = () => cmd(client, 'hgetall', meterId(KEY));
  const trees = require('../helpers/test-tmp').forFile(['ch-metering-09-']);

  before(async () => {
    realLog = {E: logger.E, I: logger.I, W: logger.W};
    logger.E = () => {};
    logger.I = () => {};
    logger.W = () => {};
    client = resilient.createClient(redisUrlFor(), {db: 0}, undefined, {commandDeadlineMs: 3000});
    client.on('error', () => {});
  });
  after(async () => {
    if (client != null) {
      await cmd(client, 'del', meterId(KEY)).catch(() => {});
      client.quit();
    }
    Object.assign(logger, realLog);
  });
  // (each case's provider listens for the shared client's 'ready': taken off
  // after it, so listeners never pile up past the warning)
  afterEach(() => { client.removeAllListeners('ready'); });
  beforeEach(async () => {
    provider = new RedisMeteringProvider({redisClient: client, now: () => 1000000});
    await cmd(client, 'del', meterId(KEY));
    await cmd(client, 'hset', meterId(KEY), 'balance', '10');
  });

  describe('placing a failed charge', () => {
    it('a reply Redis gave (the script refused the record): owed -- nothing was written', async () => {
      await cmd(client, 'hset', meterId(KEY), 'balance', 'abc');
      const {err} = await charge(provider);
      assert.ok(err != null && err instanceof redis.ReplyError, String(err));
      assert.strictEqual(provider.lostKind(err), 'owed');
      assert.strictEqual((await record()).balance, 'abc');
    });

    it('a command never sent (the client closed before it): owed', async () => {
      const own = resilient.createClient(redisUrlFor(), {db: 0}, undefined, {commandDeadlineMs: 3000});
      own.on('error', () => {});
      await cmd(own, 'ping');
      await new Promise((resolve) => own.quit(resolve));
      const {err} = await charge(new RedisMeteringProvider({redisClient: own, now: () => 1000000}));
      assert.ok(err != null && err.code === 'NR_CLOSED', String(err && err.code));
      assert.strictEqual(provider.lostKind(err), 'owed');
      assert.strictEqual((await record()).balance, '10', 'not charged');
    });

    it('a command sent whose reply was lost (the connection ended under it): unsure', async () => {
      const own = resilient.createClient(redisUrlFor(), {db: 0}, undefined, {commandDeadlineMs: 3000});
      own.on('error', () => {});
      await cmd(own, 'ping');
      const lost = charge(new RedisMeteringProvider({redisClient: own, now: () => 1000000}));
      own.end(true);
      const {err} = await lost;
      assert.ok(err != null && /It might have been processed\./.test(err.message), String(err && err.message));
      assert.strictEqual(provider.lostKind(err), 'unsure');
    });

    it('a deadline, a lost connection, a broken one mid-command, and an error of a kind not known: unsure, never owed', () => {
      const unsure = [
        Object.assign(new Error('Redis did not answer EVAL within 3000 ms'), {code: 'REDIS_COMMAND_TIMEOUT'}),
        new redis.AbortError({message: 'Redis connection lost and command aborted. It might have been processed.', code: 'UNCERTAIN_STATE'}),
        new redis.AbortError({message: 'Redis connection in broken state: retry aborted. It might have been processed.', code: 'CONNECTION_BROKEN'}),
        new redis.AbortError({message: 'Fatal error encountered. Command aborted. It might have been processed.', code: 'NR_FATAL'}),
        new redis.AbortError({message: 'something new', code: 'NR_SOMETHING'}),
        Object.assign(new Error('a socket error'), {code: 'ECONNRESET'}),
        new Error('no code'),
        null
      ];
      // (a reply Redis gave whose code doesn't say the command never ran -- a bare ERR, as a proxy may synthesize after one that did: the Fable high, L1)
      const proxied = new redis.ReplyError('ERR upstream timed out');
      proxied.code = 'ERR';
      unsure.push(proxied);
      for (const e of unsure) assert.strictEqual(provider.lostKind(e), 'unsure', String(e && e.code));
      for (const code of ['OOM', 'READONLY', 'MISCONF', 'LOADING', 'BUSY']) {
        const e = new redis.ReplyError(`${code} the command was refused`);
        e.code = code;
        assert.strictEqual(provider.lostKind(e), 'owed', code);
      }
      // (a queue never sent, its first connect given up: owed)
      const notSent = new redis.AbortError({message: 'Redis was not reachable when this client started.', code: 'NR_CLOSED'});
      assert.strictEqual(provider.lostKind(notSent), 'owed');
      const brokenUnsent = new redis.AbortError({message: 'Redis connection in broken state: retry aborted.', code: 'CONNECTION_BROKEN'});
      assert.strictEqual(provider.lostKind(brokenUnsent), 'owed');
    });

    it('a charge unanswered at exit: unsure (it may have been sent)', () => {
      assert.strictEqual(provider.pendingKind(), 'unsure');
    });
  });

  describe('settling', () => {
    it('an owed entry charges the balance once and sets its source\'s mark; sent again, it charges nothing', async () => {
      const first = await settle(entry(1));
      assert.deepStrictEqual([first.err, first.r.applied, first.r.charged, first.r.balance], [null, true, 3, 7]);
      const again = await settle(entry(1));
      assert.deepStrictEqual([again.err, again.r], [null, {applied: false}]);
      const r = await record();
      assert.deepStrictEqual([Number(r.balance), r['settled:srv.ab12cd34']], [7, '1']);
    });

    it('a later seq of the same source settles; an earlier one is refused by the mark; another source has a mark of its own', async () => {
      assert.strictEqual((await settle(entry(2))).r.applied, true);
      assert.strictEqual((await settle(entry(1))).r.applied, false);
      assert.strictEqual((await settle(entry(1, 3, 'srv.other'))).r.applied, true);
      const r = await record();
      assert.deepStrictEqual([Number(r.balance), r['settled:srv.ab12cd34'], r['settled:srv.other']], [4, '2', '1']);
    });

    it('a free call of the tool is spent first, as a charge\'s is', async () => {
      await cmd(client, 'hset', meterId(KEY), 'toolPriceRecord', JSON.stringify({'tool-a': {count: 1}}));
      const s = await settle(entry(1));
      assert.deepStrictEqual([s.r.applied, s.r.charged, s.r.remainingFreeCalls], [true, 0, 0]);
      const r = await record();
      assert.deepStrictEqual([Number(r.balance), JSON.parse(r.toolPriceRecord)['tool-a'].count, r['settled:srv.ab12cd34']], [10, 0, '1']);
    });

    it('an entry its mark covers, on a record gone bad since: settled already, never refused', async () => {
      await cmd(client, 'hset', meterId(KEY), 'balance', 'abc', 'settled:srv.ab12cd34', '3');
      const s = await settle(entry(2));
      assert.deepStrictEqual([s.err, s.r], [null, {applied: false}]);
      assert.strictEqual((await settle(entry(4))).err.code, 'LEDGER_RECORD_INVALID', 'a seq it does not cover is still refused');
    });

    it('a record that can\'t take it, or a mark that is no seq: LEDGER_RECORD_INVALID, nothing written', async () => {
      await cmd(client, 'hset', meterId(KEY), 'balance', 'abc');
      assert.strictEqual((await settle(entry(1))).err.code, 'LEDGER_RECORD_INVALID');
      await cmd(client, 'hset', meterId(KEY), 'balance', '10', 'settled:srv.ab12cd34', 'x');
      assert.strictEqual((await settle(entry(1))).err.code, 'LEDGER_RECORD_INVALID');
      const r = await record();
      assert.deepStrictEqual([r.balance, r['settled:srv.ab12cd34']], ['10', 'x']);
    });

    it('the meter command settles an unsure entry on Redis, once, by a mark of its own', async () => {
      const path = require('path');
      const {spawnSync} = require('child_process');
      const journal = require('../../lib/metering/journal');
      const base = trees.mkdtemp('ch-metering-09-');
      try {
        const dir = path.join(base, journal.DIR);
        journal.configure({dir, serverId: 'srv'});
        const id = journal.owe({meter: meterId(KEY), fp: 'fp', tool: 'tool-a', cost: 4, kind: 'unsure'});
        journal.resetForTests();
        const BIN = path.join(__dirname, '..', '..', 'bin', 'countinghouse-meter.js');
        const run = () => spawnSync(process.execPath, [BIN, 'journal', 'settle', id, '--dataDir', base, '--redisUrl', redisUrlFor()], {encoding: 'utf8', timeout: 30000});
        const r = run();
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stdout, /charged 4\)/);
        const rec = await record();
        assert.deepStrictEqual([Number(rec.balance), rec[`settled:${id}`]], [6, id.split(':')[1]]);
        assert.match(run().stderr, /closed already/);
        assert.strictEqual(Number((await record()).balance), 6);
      } finally {
        journal.resetForTests();
      }
    });

    it('an owed entry whose record is gone is refused, never made again at minus the cost (the ruling on L9)', async () => {
      await cmd(client, 'del', meterId(KEY));
      assert.strictEqual((await settle(entry(1))).err.code, 'LEDGER_RECORD_INVALID');
      assert.strictEqual(await record(), null, 'no record made');
    });

    it('an id that is not <source>:<seq> is refused before Redis is asked', async () => {
      for (const id of ['no-seq', ':1', 'srv:0', 'srv:1.5']) {
        const s = await settle(Object.assign(entry(1), {id}));
        assert.ok(s.err != null && /not <source>:<seq>/.test(s.err.message), id);
      }
      assert.strictEqual((await record()).balance, '10');
    });
  });
  trees.hooks();
});
