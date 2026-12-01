// auth 66: an auth.json that is not an object of entries is refused at start, as a reload refuses it (never read as keys).
// A JSON array was accepted at start: its indexes became API keys, so the key "0" authenticated as the first entry, its
// admin included. An entry that is not an object was skipped at start. Both are refused now with the reload's own words
// (AUTH_CONFIG_INVALID, which a start answers with exit 2). Unit level: the provider is constructed on the file.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const FileAuthProvider = require('../../lib/auth/file-provider');
const tmp = require('../helpers/test-tmp').forFile(['ch-auth-66-']);

describe('auth 66: an auth.json that is not an object of entries is refused at start', () => {
  let dir;
  before(() => {
    require('../../lib/logger').createLogger();
    dir = tmp.mkdtemp('ch-auth-66-');
  });
  const write = (name, content) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), {mode: 0o600});
    fs.chmodSync(file, 0o600);
    return file;
  };
  const refused = (file, pattern) => assert.throws(() => new FileAuthProvider({configPath: file}),
    (e) => e.code === 'AUTH_CONFIG_INVALID' && pattern.test(e.message));

  it('a JSON array: refused, never its indexes as keys (the key "0" was the first entry, admin included)', () => {
    const file = write('array.json', [{userName: 'operator', devices: ['*'], admin: true}]);
    refused(file, /must hold an object of entries/);
  });

  it('a JSON value that is no object (a string, a number, true): refused', () => {
    for (const v of ['"k"', '7', 'true']) refused(write(`scalar-${v.length}.json`, v), /must hold an object of entries/);
  });

  it('an entry that is not an object (a string, an array, null): refused, by its position, never its key', () => {
    for (const [i, bad] of ['oops', ['x'], null].entries()) {
      const file = write(`entry-${i}.json`, {'k1-unused-key': {userName: 'u1', devices: ['*']}, 'k2-secret-key': bad});
      assert.throws(() => new FileAuthProvider({configPath: file}),
        (e) => e.code === 'AUTH_CONFIG_INVALID' && /entry #2 in .* is not an object/.test(e.message) && !e.message.includes('k2-secret-key'));
    }
  });

  it('an entry whose devices is not an array: refused at start, as a reload refuses it (one checker for both)', () => {
    const file = write('devices.json', {'k1-unused-key': {userName: 'u1', devices: '*'}});
    refused(file, /^.* entry #1 in .*: devices must be an array$|^entry #1 in .*: devices must be an array$/);
  });

  it('an object of entries still starts, and its keys still authenticate', (done) => {
    const file = write('ok.json', {'k-ok-0123456789': {userName: 'u', devices: ['*']}});
    const p = new FileAuthProvider({configPath: file});
    p.authenticate('k-ok-0123456789', 'some-device', null, null, (err, r) => {
      assert.ifError(err);
      assert.strictEqual(r.ok, true);
      done();
    });
  });

  tmp.hooks();
});
