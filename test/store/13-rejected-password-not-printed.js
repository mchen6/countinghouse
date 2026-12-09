'use strict';
// A Redis password the Redis rejects is never printed. A start whose
// --redisUrl carries a password (redis://:<password>@host:port, the form
// the start's refusal of a query points to) against a Redis that answers
// AUTH with WRONGPASS printed it to stderr: the job queue's BullMQ Queue and
// Worker had no 'error' listener, so BullMQ printed ioredis's whole error,
// the AUTH command's arguments with it. Every source is read here: stdout,
// stderr and the log (the store's node_redis clients, metering, the claim,
// BullMQ). A near-miss of the real password, as a typo makes it, is
// checked too: no 12 characters of it in a row may show.
// A password the Redis took and later refuses (changed on the Redis while
// the runtime runs: every client's reconnect is refused) is checked too.
// So is an ACL user given with the password (AUTH's first argument then):
// an old redis://<password>@host is read as a user, so the user is never
// shown either. And a Redis with AUTH renamed away, which refuses it as an
// unknown command and repeats its arguments, the user and password, in
// that refusal: every client that says what its Redis said (the metering
// ledger's too) cuts them.
// The Redis is this test's own stand-in on a testPort, which answers AUTH
// with WRONGPASS and anything else with NOAUTH (or, while it accepts, AUTH
// and the handshake's commands as a Redis would, anything else an error); it counts the connections
// it refused, and the test reads the output once there have been three
// times as many as the start opens (about a dozen: the store's clients, the
// claim's, BullMQ's), each client refused and retrying by then, so each has
// said what it will say.
const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const {testPort} = require('../helpers/test-env');
const {startServer, stopServer} = require('../helpers/sandbox-server');
const {pinRootAuth} = require('../helpers/root-auth');

// A Redis stand-in: while counts.accepting, AUTH and the handshake answered
// as a Redis would (anything else an error); otherwise -WRONGPASS to AUTH
// (or, while counts.echo, the unknown-command error a Redis with AUTH
// renamed gives, its arguments repeated as Redis repeats them), -NOAUTH to
// anything else. dropAll() closes every connection, as a
// restarted Redis does. -> {server, counts, dropAll}
const INFO = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
function rejectingRedis(port) {
  const counts = {auths: 0, connections: 0, accepting: false, taken: 0, echo: false};
  const socks = new Set();
  const server = net.createServer((sock) => {
    counts.connections++;
    socks.add(sock);
    sock.on('close', () => socks.delete(sock));
    let buffered = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        const command = readCommand(buffered);
        if (command == null) return;
        buffered = buffered.subarray(command.length);
        const name = String(command.name).toLowerCase();
        if (counts.accepting) {
          if (name === 'auth') counts.taken++;
          if (name === 'auth' || name === 'select' || name === 'client') sock.write('+OK\r\n');
          else if (name === 'ping') sock.write('+PONG\r\n');
          else if (name === 'info') sock.write(`$${Buffer.byteLength(INFO)}\r\n${INFO}\r\n`);
          else sock.write('-ERR not served by this stand-in\r\n');
        } else if (name === 'auth') {
          counts.auths++;
          if (counts.echo) sock.write(`-ERR unknown command '${command.name}', with args beginning with: ${command.args.map((a) => `'${a}' `).join('')}\r\n`);
          else sock.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n');
        } else {
          sock.write('-NOAUTH Authentication required.\r\n');
        }
      }
    });
  });
  const dropAll = () => { for (const sock of Array.from(socks)) sock.destroy(); };
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({server, counts, dropAll})));
}
// One RESP command (an array of bulk strings) at the head of buf: {name,
// args, length} or null while it isn't all there
function readCommand(buf) {
  const text = buf.toString('latin1');
  if (!text.startsWith('*')) return text.indexOf('\r\n') >= 0 ? {name: text.slice(0, text.indexOf(' ')), args: [], length: text.indexOf('\r\n') + 2} : null;
  let at = text.indexOf('\r\n');
  if (at < 0) return null;
  const n = Number(text.slice(1, at));
  at += 2;
  let name = null;
  const args = [];
  for (let i = 0; i < n; i++) {
    const end = text.indexOf('\r\n', at);
    if (end < 0 || text[at] !== '$') return null;
    const len = Number(text.slice(at + 1, end));
    if (text.length < end + 2 + len + 2) return null;
    if (i === 0) name = text.slice(end + 2, end + 2 + len);
    else args.push(text.slice(end + 2, end + 2 + len));
    at = end + 2 + len + 2;
  }
  return {name, args, length: at};
}
const waitFor = async(check, ms) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) if (check()) return true;
  return check();
};

describe('store 13: a Redis password the Redis rejects is never printed', function() {
  const rootPin = pinRootAuth();
  this.timeout(120000);
  // (the server works in the test's own tree: no file it makes lands at the repository root)
  const trees = require('../helpers/test-tmp').forFile(['ch-store-13-']);
  let redis = null;
  before(async() => { redis = await rejectingRedis(testPort(9855)); });
  after(() => { if (redis != null) redis.server.close(); });

  // (the password as given, and a near miss of it, as a typo makes one; an ACL user with them, which an old
  // redis://<password>@host now names: neither is shown either)
  const real = crypto.randomBytes(12).toString('hex');
  const name = `u${crypto.randomBytes(12).toString('hex')}`;
  const cases = [['the password given', '', real, false, false], ['a user, and a near miss of the password', name, `${real.slice(0, -1)}x`, false, false],
    ['a user and password the Redis took, then refuses on every reconnect', name, real, true, false],
    ['a user and password a Redis with AUTH renamed repeats in its refusal', name, real, false, true]];
  for (const [label, userName, password, takenFirst, echo] of cases) {
    it(`${label}: the Redis's refusal is said, and no part of the user or password shows in stdout, stderr or the log`, async() => {
      // (long enough that a 12-character run of each is a real check)
      assert.ok(password.length >= 24, `the password is ${password.length} characters`);
      assert.ok(userName === '' || userName.length >= 24, `the user is ${userName.length} characters`);
      redis.counts.auths = 0;
      redis.counts.connections = 0;
      redis.counts.taken = 0;
      redis.counts.accepting = takenFirst;
      redis.counts.echo = echo;
      // (the command as the client sent it: node_redis's is lower case)
      const refused = echo ? /unknown command 'auth'/i : /WRONGPASS/;
      const url = `redis://${userName}:${password}@127.0.0.1:${testPort(9855)}`;
      let server = null;
      try {
        server = await startServer(testPort(9856), ['--workerThread', '--moduleSandbox', 'enforce', '--store', 'redis', '--redisUrl', url],
          {cwd: trees.mkdtemp('ch-store-13-'), env: {COUNTINGHOUSE_TEST_REQUIRE_THREAD_FLAG: '0'}});
        if (takenFirst) {
          // served with the password taken (the store's clients, the claim's and BullMQ's each logged in); then the
          // Redis refuses it, and drops every connection: each of those clients is refused on its reconnect
          await waitFor(() => redis.counts.taken >= 6, 30000);
          assert.ok(redis.counts.taken >= 6, `the stand-in took ${redis.counts.taken} AUTH`);
          redis.counts.connections = 0;
          redis.counts.accepting = false;
          redis.dropAll();
        }
        // every client refused, and retrying
        await waitFor(() => redis.counts.connections >= 36 && refused.test(server.output), 30000);
        const output = server.output;
        assert.ok(redis.counts.connections >= 24 && refused.test(output),
          `the stand-in refused ${redis.counts.auths} AUTH on ${redis.counts.connections} connections`);
        // (a piece of the user or password: any 12 characters of either in a row)
        const pieces = [];
        for (const secret of [password, userName]) {
          for (let i = 0; i + 12 <= secret.length; i++) pieces.push(secret.slice(i, i + 12));
        }
        const shown = pieces.filter((p) => output.includes(p));
        // (the failure shows where, every piece masked: never the user or password itself)
        const at = shown.length === 0 ? -1 : output.indexOf(shown[0]);
        const masked = pieces.reduce((text, p) => text.split(p).join('<masked>'), output.slice(Math.max(0, at - 600), at + 200));
        assert.ok(shown.length === 0, `${shown.length} pieces of the user or password shown, the first here: ${masked}`);
      } finally {
        stopServer(server);
      }
    });
  }
  trees.hooks();
  rootPin.hooks();
});
