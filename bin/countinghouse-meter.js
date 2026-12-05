#!/usr/bin/env node
// The runtime's metering ledger, for an operator: `set` (below) sets a key's
// balance; `journal` lists the billing journal's open entries and settles or
// dismisses an unsure one (lib/metering/journal-command.js).
//
// Sets a key's balance in the runtime's metering ledger:
//
//   COUNTINGHOUSE_SEED_KEY=<key> countinghouse-meter set --storePath <dir> --balance <n>
//       the local store's (--store local --meter; LM1,
//       docs/superpowers/specs/2026-11-11-local-mode-design.md section 1)
//   COUNTINGHOUSE_SEED_KEY=<key> countinghouse-meter set [--store redis] [--redisUrl <url>] --balance <n>
//       the Redis store's, the runtime's default store, on the ledger's db
//       (lib/store.js metering), where lib/metering/redis-provider.js reads it
//
// Which store: --store, or else as the runtime's own default is chosen --
// local with --storePath, Redis without; --redisUrl defaults to the
// runtime's (redis://127.0.0.1:6379, as lib/cli-options.js has it, which
// exports nothing of it: auth 30), and an empty one is
// refused (an unset variable must never fund a local Redis instead).
//
// The key is read from COUNTINGHOUSE_SEED_KEY only, never from an argument
// (it would sit in the shell history and the process list) or a prompt.
// The record is written under the key's fingerprint (lib/key-fingerprint.js
// meterId), the way the runtime looks it up, in either store, and the key's
// free-call counts (toolPriceRecord) and the record's other fields are
// kept; the command prints that fingerprint, never the key. A record whose
// free-call counts can't be used (the runtime refuses that key's every
// billed call: LEDGER_RECORD_INVALID), or that isn't one, is refused, exit
// 2, nothing written, its fault named; --resetFreeCalls, an operator's
// explicit act and never implied, writes the balance with the counts
// cleared -- the key's remaining free calls gone for good, nothing grants
// them again -- and says so. A Redis key that isn't a hash is refused with
// its type, never deleted, flag or not. Run it with the
// runtime stopped or running: the local write takes the store lock and
// merges by key, as the runtime's do; the Redis one sets one field of the
// key's hash.
'use strict';

const path = require('path');
const minimist = require('minimist');

// the runtime's default Redis, as lib/cli-options.js has it (kept here: that
// file exports nothing of it, being loaded in workers)
const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';
const CLI_CONNECT_MS = 10000;
const USAGE = 'usage: COUNTINGHOUSE_SEED_KEY=<key> countinghouse-meter set (--storePath <dir> | [--store redis] [--redisUrl <url>]) --balance <n> [--resetFreeCalls]\n' +
  "  --resetFreeCalls  clear this key's remaining free calls for good (every call it makes is then charged to its balance); needed when its free-call record can't be used";
const recordRefused = (id, reason) => `the usage record of ${id} can't be used: ${reason}. Nothing was written. ` +
  'To set its balance and clear its remaining free calls for good (nothing grants them again), run this again with --resetFreeCalls: ' +
  'every call this key makes is then charged to its balance.';
const setLine = (balance, id, reset) => (reset
  ? `set balance ${balance} for ${id}; its remaining free calls are cleared for good: every call it makes is now charged to its balance\n`
  : `set balance ${balance} for ${id}\n`);

function fail(message) {
  process.stderr.write(`countinghouse-meter: ${message}\n`);
  process.exit(2);
}

const argv = minimist(process.argv.slice(2), {string: ['storePath', 'balance', 'store', 'redisUrl', 'dataDir']});
const command = argv._[0];
if (command === 'journal') runJournal();
else if (command === 'set' && argv._.length === 1) runSet();
else fail(`${USAGE}\n${require('../lib/metering/journal-command').USAGE}`);

// Which store, from --store, --storePath and --redisUrl, as the runtime
// chooses its own -> 'local' | 'redis' (a refusal exits)
function storeChoice() {
  if (argv.store === '') fail('--store is local or redis');
  const store = argv.store != null ? argv.store : (argv.storePath != null ? 'local' : 'redis');
  if (store !== 'local' && store !== 'redis') fail('--store is local or redis');
  if (argv.redisUrl === '' || (Array.isArray(argv.redisUrl))) fail('--redisUrl, when given, names one Redis');
  // A test's own Redis (CH_TEST_REDIS_URL: run-local's private one) and no
  // --redisUrl: refused, never the default, which is another Redis -- a test
  // that left the option out once seeded this machine's own Redis (the
  // reviewer, on B-meter-keys (1)). The variable only adds this refusal.
  const testRedis = process.env.CH_TEST_REDIS_URL;
  if (store === 'redis' && argv.redisUrl == null && testRedis != null && testRedis !== '' && testRedis !== DEFAULT_REDIS_URL) {
    fail('--redisUrl is required while CH_TEST_REDIS_URL names a test Redis: the default is another Redis');
  }
  if (store === 'local' && (argv.storePath == null || argv.storePath === '')) fail('--storePath <dir> is required');
  if (store === 'local' && argv.redisUrl != null) fail('--redisUrl is for --store redis');
  if (store === 'redis' && argv.storePath != null) fail('--storePath is for the local store; --store redis takes --redisUrl');
  return store;
}

// A provider on the ledger the options name, for journal settle
// The Redis the CLI connects to: --redisUrl, else the default; one the store can't use refused before anything
// connects, with the runtime's own line, never its user, password or query (lib/redis-url.js)
function redisUrlForCli() {
  const url = argv.redisUrl != null ? argv.redisUrl : DEFAULT_REDIS_URL;
  const problem = require('../lib/redis-url').redisUrlProblem(url);
  if (problem != null) fail(problem);
  return url;
}

function ledgerProvider() {
  const store = storeChoice();
  if (store === 'local') {
    const LocalMeteringProvider = require('../lib/metering/local-provider');
    try { return new LocalMeteringProvider({storePath: path.resolve(argv.storePath), meter: true}); } catch (err) { return fail(`the ledger could not be opened (${err.code || 'error'})`); }
  }
  const client = require('../lib/redis-resilient').createClient(redisUrlForCli(), {db: 0},
    CLI_CONNECT_MS, {commandDeadlineMs: CLI_CONNECT_MS});
  client.on('error', (err) => fail(`Redis could not be reached (${err.code || 'error'})`));
  const RedisMeteringProvider = require('../lib/metering/redis-provider');
  return new RedisMeteringProvider({redisClient: client});
}

// countinghouse-meter journal (lib/metering/journal-command.js)
function runJournal() {
  const allowed = new Set(['_', 'dataDir', 'storePath', 'store', 'redisUrl']);
  const unknown = Object.keys(argv).filter((k) => !allowed.has(k));
  if (unknown.length > 0) fail(`unknown option ${unknown.map((k) => `--${k}`).join(', ')}`);
  let provider = null;
  require('../lib/metering/journal-command').run(argv, {
    out: (text) => process.stdout.write(`${text}\n`),
    fail,
    ledger: () => { provider = ledgerProvider(); return provider; }
  }).then((code) => {
    if (provider != null && provider.redisClient != null) return provider.redisClient.quit(() => process.exit(code));
    if (provider != null) provider.close();
    return process.exit(code);
  }, (err) => fail(`the journal command failed (${err.code || 'error'})`));
}

function runSet() {
  const allowed = new Set(['_', 'storePath', 'balance', 'store', 'redisUrl', 'resetFreeCalls']);
  const unknown = Object.keys(argv).filter((k) => !allowed.has(k));
  // the names only: a value given to an unknown option may be the key
  if (unknown.length > 0) fail(`unknown option ${unknown.map((k) => `--${k}`).join(', ')}; the key is read from COUNTINGHOUSE_SEED_KEY only`);
  // (a flag alone: --resetFreeCalls=no, or --no-resetFreeCalls, would read as it is not)
  if (argv.resetFreeCalls != null && argv.resetFreeCalls !== true) fail('--resetFreeCalls takes no value');
  const reset = argv.resetFreeCalls === true;
  const key = process.env.COUNTINGHOUSE_SEED_KEY;
  if (key == null || key === '') fail('set COUNTINGHOUSE_SEED_KEY to the key whose balance to set');
  const store = storeChoice();
  const balance = Number(argv.balance);
  if (argv.balance == null || argv.balance === '' || !Number.isFinite(balance)) fail('--balance must be a finite number');

  const {meterId} = require('../lib/key-fingerprint');
  const id = meterId(key);

  if (store === 'local') {
    const {openJsonFile} = require('../lib/store/json-file');
    // (a directory it can't make or a file it can't read: said, exit 2, never
    // a stack trace naming the operator's path -- the medium on PR 2)
    let file;
    try { file = openJsonFile(path.join(path.resolve(argv.storePath), 'metering.json')); } catch (err) { fail(`the balance could not be written (${err.code || 'error'})`); }
    // Read and written under the store's lock, its answer waited for: a write
    // that fails (a lock that stayed busy, a directory it can't write) is said
    // and exits 2, never a success line over nothing written. set() and close()
    // logged a failed flush and rescheduled it, and close cleared the retry
    // (the final pass's gateway part, A8). Its free-call counts kept, and
    // every other field of the record (the billing journal's settled:<source>
    // marks, lib/metering/local-provider.js settleOwed), as Redis's HSET of
    // one field keeps them.
    // (judged as the runtime judges it, its balance aside -- the balance is
    // what this sets: a record that isn't one, or free-call counts that
    // can't be used, refused unless --resetFreeCalls, thrown before any write)
    const {recordProblem} = require('../lib/metering/local-provider');
    file.update(id, (current) => {
      const isRecord = current != null && typeof(current) === 'object' && !Array.isArray(current);
      const why = recordProblem(isRecord ? Object.assign({}, current, {balance: undefined}) : current);
      if (why != null && !reset) throw Object.assign(new Error(why), {code: 'ERECORD', reason: why});
      const kept = isRecord ? current : {};
      return Object.assign({}, kept, {balance: balance, toolPriceRecord: (reset || kept.toolPriceRecord == null) ? {} : kept.toolPriceRecord});
    }, (err) => {
      file.close();
      // (the error's code only: a path can name the operator's directories)
      // (a corrupt ledger this command never saw whole: never replaced by it,
      // R-store-aside-locked; what to do, said)
      if (err != null && err.code === 'ECORRUPT') fail('the ledger (metering.json in the --storePath you gave) is corrupt, and this command holds no copy of it: let a runtime that had it open before it became corrupt replace it, or move metering.json away to start an empty ledger (every balance and free count starts from nothing; the file you moved is kept as it was)');
      if (err != null && err.code === 'ERECORD') fail(recordRefused(id, err.reason));
      if (err) fail(`the balance could not be written (${err.code || 'error'})`);
      process.stdout.write(setLine(balance, id, reset));
    });
  } else {
    // (db 0, the ledger's, as lib/store.js's metering opens it; one field of
    // the hash set, its free-call counts kept; a lib/redis-resilient client,
    // as every node_redis client)
    // An operator's command waits longer for a first connect than the runtime
    // does (a Redis still loading its data), and no longer than that for the
    // write's answer. A resilient client emits no 'error' for a refused
    // connection: its queued write is answered NR_CLOSED at the bound.
    const client = require('../lib/redis-resilient').createClient(redisUrlForCli(), {db: 0},
      CLI_CONNECT_MS, {commandDeadlineMs: CLI_CONNECT_MS});
    // (the error's code only: a connection string can hold a password; a
    // refused connect is named by its own code, which 'reconnecting' carries)
    let connectError = null;
    client.on('reconnecting', (info) => { if (info != null && info.error != null && info.error.code != null) connectError = info.error.code; });
    let done = false;
    client.on('error', (err) => { if (!done) fail(`Redis could not be reached (${err.code || 'error'})`); });
    // (the check and the write one script: lib/metering/redis-provider.js SET_BALANCE_SCRIPT)
    const {SET_BALANCE_SCRIPT, redisCode} = require('../lib/metering/redis-provider');
    client.eval(SET_BALANCE_SCRIPT, 1, id, String(balance), reset ? '1' : '0', (err) => {
      if (err != null && err.code === 'NR_CLOSED') fail(`Redis could not be reached (${connectError || err.code})`);
      // (the record's own fault, as the script names it; Redis 6.2 and older wrap it in ERR)
      if (err != null && redisCode(err) === 'WRONGTYPE') {
        // (a module's type too: ReJSON-RL, MBbloom--)
        const type = /WRONGTYPE (\S+)/.exec(String(err.message));
        fail(`the usage record of ${id} is a Redis ${type != null ? type[1] : 'key of another type'}, not a hash: nothing was written, and this command never deletes it. If that key isn't needed, remove it on the Redis your --redisUrl names, then run this again.`);
      }
      if (err != null && redisCode(err) === 'BADRECORD') {
        const why = /BADRECORD ([^\r\n]+)/.exec(String(err.message));
        fail(recordRefused(id, why != null ? why[1].trim() : 'its free-call record is not valid JSON'));
      }
      // (sent, but never answered: it may have been applied. The key the HSET
      // wrote, in full; never the URL, which can hold a password, nor a
      // redis-cli line, which would check another Redis. Words passed by
      // business.)
      if (err != null && err.code === 'REDIS_COMMAND_TIMEOUT') fail(`the balance was sent, but Redis did not answer within ${CLI_CONNECT_MS / 1000} s, so it may or may not be set: check field \`balance\` of key ${id} on the Redis your --redisUrl names, or run this command again (it sets the balance to the value you gave; it does not add to it)${reset ? ' With --resetFreeCalls, its remaining free calls may also be cleared for good: field `toolPriceRecord` is then {}.' : ''}`);
      if (err) fail(`the balance could not be set (${err.code || 'error'})`);
      process.stdout.write(setLine(balance, id, reset));
      // (the balance is set: a QUIT that is never answered changes nothing)
      done = true;
      client.quit(() => process.exit(0));
    });
  }
}
