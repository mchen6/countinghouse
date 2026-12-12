'use strict';
// A local store whose kv can't be opened at the start -- its kv.json a folder, a kv.json the runtime can't read,
// a --storePath that is a file -- ends the start: exit 1 and one "could not start:" line naming the error, within
// a bound on the exit, plainly and under --hardened (whose first process exits with its server's code).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {startServer} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {whenHardened} = require('../helpers/hardened-node');
const tmp = require('../helpers/test-tmp').forFile(['ch-kv-init-']);

const PORT = testPort(9912);
const hex = () => crypto.randomBytes(6).toString('hex');
// (a mode the runtime's own user still reads past: the owner's, unless it is root)
const unreadable = process.platform !== 'win32' && !(typeof(process.getuid) === 'function' && process.getuid() === 0);

const CASES = [
  ['its kv.json a folder', 'EISDIR', true, (s) => fs.mkdirSync(path.join(s, 'kv.json'), {recursive: true})],
  ['a kv.json it cannot read', 'EACCES', unreadable, (s) => {
    fs.mkdirSync(s, {recursive: true});
    fs.writeFileSync(path.join(s, 'kv.json'), '{}');
    fs.chmodSync(path.join(s, 'kv.json'), 0);
  }],
  ['a --storePath that is a file', 'EEXIST', true, (s) => fs.writeFileSync(s, 'not a folder')]
];

describe('local-kv 07: a local store whose kv cannot be opened ends the start, exit 1 and one line', function() {
  this.timeout(120000);
  for (const hardened of [false, true]) {
    for (const [what, code, runs, prep] of CASES) {
      (hardened ? whenHardened(it) : it)(`${what}${hardened ? ', under --hardened' : ''}`, async function() {
        if (!runs) return this.skip();
        const base = tmp.mkdtemp('ch-kv-init-');
        const store = path.join(base, 'store');
        prep(store);
        const authPath = path.join(base, 'auth.json');
        fs.writeFileSync(authPath, JSON.stringify({[`user-key-${hex()}`]: {userName: `user-${hex()}`, devices: ['*']}}), {mode: 0o600});
        try {
          const server = await startServer(PORT, ['--workerThread', '--authProvider', 'file', '--authConfigPath', authPath,
            '--moduleSandbox', 'off', '--moduleDataPath', path.join(base, 'data'), '--store', 'local', '--storePath', store]
            .concat(hardened ? ['--hardened'] : []), {expectExit: true, exitWithinMs: 60000});
          const lines = server.output.split(/\r?\n/).filter((l) => l.startsWith('countinghouse could not start: '));
          assert.strictEqual(server.exitCode, 1, server.output.slice(-2000));
          assert.strictEqual(lines.length, 1, server.output.slice(-2000));
          assert.ok(lines[0].includes(code), lines[0]);
          assert.ok(!/countinghouse ready/.test(server.output), 'never served');
        } finally {
          try { fs.chmodSync(path.join(store, 'kv.json'), 0o600); } catch (e) { /* none, or a folder */ }
        }
      });
    }
  }
  tmp.hooks();
});
