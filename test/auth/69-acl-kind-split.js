// auth 69: a Windows refusal of this user's own file is 'acl' (others may only read it: a reload may still tighten from
// it) only when the reading shows read-only grants; no access list, a rule not understood or not read, or a grant that
// writes is 'acl-w', which a reload never reads unchecked -- as POSIX keeps 'mode' and 'mode-w' apart. And a reading with
// no DACL is refused by privateProblem itself, whatever otherAces says.
const assert = require('assert');
const winAcl = require('../../lib/win-acl');
const privateFile = require('../../lib/private-file');
const FileAuthProvider = require('../../lib/auth/file-provider');

const ME = 'S-1-5-21-1-2-3-1001';
const OTHER = 'S-1-5-21-9-9-9-2002';
const FULL = 2032127;
const READ = 0x120089;
const own = [{sid: ME, rights: FULL, type: 'Allow', inheritOnly: false, inherits: false}];
const acl = (extra, more = {}) => Object.assign({user: ME, owner: ME, reader: 'file', otherAces: false, rules: own.concat(extra)}, more);

describe('auth 69: an ACL refusal others may have written is never read unchecked', () => {
  it('othersMayWrite: read-only grants are not; no DACL, other ACEs, a rule not read, the other reader or a grant that writes are', () => {
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: READ, type: 'Allow'})), false);
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: FULL, type: 'Deny'})), false, 'a deny writes nothing');
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: 0x2, type: 'Allow'})), true, 'write data');
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: 0x40000, type: 'Allow'})), true, 'write DAC');
    assert.strictEqual(winAcl.othersMayWrite(acl([], {noDacl: true})), true);
    assert.strictEqual(winAcl.othersMayWrite(acl([], {otherAces: true})), true);
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: null, type: 'Allow'})), true);
    assert.strictEqual(winAcl.othersMayWrite(acl({sid: OTHER, rights: READ, type: 'AllowCallback'})), true);
    assert.strictEqual(winAcl.othersMayWrite(acl([], {reader: 'directory'})), true, 'the other reader');
    assert.strictEqual(winAcl.othersMayWrite(null), true);
    // (a folder's inherit-only grant flows into what is made there: counted; a file's is inert)
    const io = {sid: OTHER, rights: FULL, type: 'Allow', inheritOnly: true, inherits: true};
    assert.strictEqual(winAcl.othersMayWrite(acl(io)), false);
    assert.strictEqual(winAcl.othersMayWrite(acl(io, {reader: 'directory'}), {directory: true}), true);
    // (CREATOR OWNER's inherit-only rule on a folder: admitted, as privateProblem admits it)
    assert.strictEqual(winAcl.othersMayWrite(acl(Object.assign({}, io, {sid: 'S-1-3-0'}), {reader: 'directory'}), {directory: true}), false);
    // (a reader not said: a reading not made)
    const noReader = acl({sid: OTHER, rights: READ, type: 'Allow'});
    delete noReader.reader;
    assert.strictEqual(winAcl.othersMayWrite(noReader), true);
  });

  it('the refusal\'s kind (private-file aclKind): owner, acl-w, or acl only for read-only grants', () => {
    assert.strictEqual(privateFile.aclKind(acl({sid: OTHER, rights: READ, type: 'Allow'})), 'acl');
    assert.strictEqual(privateFile.aclKind(acl({sid: OTHER, rights: FULL, type: 'Allow'})), 'acl-w');
    assert.strictEqual(privateFile.aclKind(acl([], {noDacl: true, otherAces: true})), 'acl-w');
    assert.strictEqual(privateFile.aclKind(acl({sid: OTHER, rights: READ, type: 'Allow'}, {owner: OTHER})), 'owner');
    assert.strictEqual(privateFile.aclKind(null), 'acl-w');
    // (owned by Administrators or SYSTEM, as an admin token's files are: one's own, as privateProblem takes them)
    for (const owner of ['S-1-5-32-544', 'S-1-5-18']) {
      assert.strictEqual(privateFile.aclKind(acl({sid: OTHER, rights: READ, type: 'Allow'}, {owner})), 'acl', owner);
      assert.strictEqual(privateFile.aclKind(acl({sid: OTHER, rights: FULL, type: 'Allow'}, {owner})), 'acl-w', owner);
    }
  });

  it('privateProblem refuses a reading with no DACL even when it claims no other ACEs and clean rules', () => {
    assert.strictEqual(winAcl.privateProblem('X', acl([], {noDacl: true})), 'X has no access list (as on a FAT32 or exFAT drive)');
    // (a real reading sets otherAces with noDacl: its line is unchanged)
    assert.match(winAcl.privateProblem('X', acl([], {noDacl: true, otherAces: true})), /access rule other than a plain allow or deny/);
  });

  describe('a reload: an \'acl\' refusal is read unchecked to tighten from; \'acl-w\' and \'owner\' never are', () => {
    let real;
    let calls;
    before(() => { real = privateFile.readChecked; });
    after(() => { privateFile.readChecked = real; });
    const reload = (kind, {withId = true} = {}) => {
      calls = [];
      privateFile.readChecked = (file, spec) => {
        calls.push(spec.ownerUnchecked === true ? 'unchecked' : 'checked');
        if (spec.ownerUnchecked === true) return '{}';
        const e = spec.refuse('a refusal', kind);
        throw withId ? Object.assign(e, {fileId: {dev: 1n, ino: 1n, ctimeNs: 1n, birthtimeNs: 1n, sha256: '0'.repeat(64)}}) : e;
      };
      return FileAuthProvider.prototype._readChecked.call({configPath: 'auth.json'});
    };
    it('acl: read unchecked, said as not verified', () => {
      const r = reload('acl');
      assert.deepStrictEqual(calls, ['checked', 'unchecked']);
      assert.strictEqual(r.verified, false);
    });
    it('acl or mode with no identity of its file: refused, never read unchecked', () => {
      for (const kind of ['acl', 'mode']) {
        assert.throws(() => reload(kind, {withId: false}), /a refusal/);
        assert.deepStrictEqual(calls, ['checked'], kind);
      }
    });
    for (const kind of ['acl-w', 'owner', 'mode-w']) {
      it(`${kind}: refused, never read unchecked`, () => {
        assert.throws(() => reload(kind), /a refusal/);
        assert.deepStrictEqual(calls, ['checked']);
      });
    }
  });
});
