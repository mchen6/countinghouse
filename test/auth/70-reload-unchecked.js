// auth 70: a reload that can't verify the auth file still tightens from it, as ruled (a tightening is never refused), but
// never adds or widens, warns once naming the file, and reads only the very file its check refused -- one swapped in
// between is refused. And a grant of any right outside the read-only ones counts as one that may write.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const winAcl = require('../../lib/win-acl');
const FileAuthProvider = require('../../lib/auth/file-provider');
const tmp = require('../helpers/test-tmp').forFile(['ch-auth-70-']);

describe('auth 70: an unchecked reload tightens only, warns once, and reads only the file its check refused', () => {
  let LOG;
  let realW;
  let loggerWas;
  let warned;
  const privateFile = require('../../lib/private-file');
  const realReadChecked = privateFile.readChecked;
  before(() => {
    LOG = require('../../lib/logger');
    loggerWas = LOG.logger;
    LOG.createLogger();
    realW = LOG.W;
  });
  after(() => { LOG.logger = loggerWas; });
  beforeEach(() => { warned = []; LOG.W = (line) => { warned.push(String(line)); }; });
  afterEach(() => { LOG.W = realW; privateFile.readChecked = realReadChecked; });

  it('a reload not verified that would add a key or widen a grant: refused, the current grants kept; one warning naming the file', (done) => {
    const p = Object.create(FileAuthProvider.prototype);
    p.configPath = '/x/auth.json';
    p.config = {'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}};
    // (what an unchecked read gave: a new key, and dev-b added to u1)
    p._readChecked = () => ({config: {'k-one-0123456789': {userName: 'u1', devices: ['dev-a', 'dev-b']}, 'k-new-0123456789': {userName: 'u2', devices: ['*']}},
      verified: false, why: '/x/auth.json\'s ACL cannot be checked by a reload under --hardened on Windows: restart countinghouse to apply what adds or widens'});
    p.reload((err, r) => {
      assert.ifError(err);
      assert.strictEqual(r.ok, false, 'something was refused');
      assert.deepStrictEqual(p.config, {'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}}, 'the current grants kept');
      const about = warned.filter((l) => l.includes('not verified'));
      assert.strictEqual(about.length, 1, warned.join('\n'));
      assert.ok(about[0].includes('/x/auth.json'), about[0]);
      done();
    });
  });

  // (the same, end to end: a real 0644 file, read past by the real check, never a stubbed answer)
  it('POSIX: a real file others may read: a reload reads it unchecked, refuses what adds, applies what only removes', function(done) {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) return this.skip();
    const dir = tmp.mkdtemp('ch-auth-70-');
    const file = path.join(dir, 'auth.json');
    fs.writeFileSync(file, JSON.stringify({'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}, 'k-new-0123456789': {userName: 'u2', devices: ['*']}}));
    fs.chmodSync(file, 0o644);
    const p = Object.create(FileAuthProvider.prototype);
    p.configPath = file;
    p.config = {'k-one-0123456789': {userName: 'u1', devices: ['dev-a', 'dev-b']}};
    p.reload((err, r) => {
      assert.ifError(err);
      assert.strictEqual(r.ok, false, 'the new key refused');
      assert.deepStrictEqual(p.config, {'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}}, 'only what removes applied');
      assert.strictEqual(warned.filter((l) => l.includes('not verified')).length, 1, warned.join('\n'));
      done();
    });
  });

  // (the identity, a hash of the whole file, is taken only where a read past may follow: 'mode' or 'acl', of a
  // size-bounded spec; never for a refusal no read passes, and never unbounded)
  it('POSIX: a refusal carries its file\'s identity only for mode or acl, of a size-bounded spec', function() {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) this.skip();
    const dir = tmp.mkdtemp('ch-auth-70-');
    const file = path.join(dir, 'f.json');
    fs.writeFileSync(file, '{}');
    const refusal = (mode, spec) => {
      fs.chmodSync(file, mode);
      try { privateFile.readChecked(file, Object.assign({what: 'f', form: /[\s\S]*/, formText: 'text', refuse: (m, kind) => Object.assign(new Error(m), {kind})}, spec), {settle: false}); } catch (e) { return e; }
      return null;
    };
    assert.strictEqual(typeof refusal(0o644, {maxBytes: 1024}).fileId.sha256, 'string', 'mode, bounded');
    assert.strictEqual(refusal(0o644, {}).fileId, undefined, 'mode, unbounded');
    assert.strictEqual(refusal(0o666, {maxBytes: 1024}).fileId, undefined, 'mode-w');
  });

  it('a reload not verified that only removes: applied', (done) => {
    const p = Object.create(FileAuthProvider.prototype);
    p.configPath = '/x/auth.json';
    p.config = {'k-one-0123456789': {userName: 'u1', devices: ['dev-a', 'dev-b']}, 'k-two-0123456789': {userName: 'u2', devices: ['*']}};
    p._readChecked = () => ({config: {'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}}, verified: false, why: '/x/auth.json: not checked'});
    p.reload((err, r) => {
      assert.ifError(err);
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual(p.config, {'k-one-0123456789': {userName: 'u1', devices: ['dev-a']}});
      done();
    });
  });

  it('POSIX: the read past a refusal is of the refused file; one swapped in between is refused', function() {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) this.skip();
    const dir = tmp.mkdtemp('ch-auth-70-');
    const file = path.join(dir, 'auth.json');
    const write = (target, cfg) => { fs.writeFileSync(target, JSON.stringify(cfg)); fs.chmodSync(target, 0o644); };
    write(file, {'k-one-0123456789': {userName: 'u1', devices: ['*']}});
    // (others may read it: 'mode', a refusal a reload reads past, unchecked)
    const ok = FileAuthProvider.prototype._readChecked.call({configPath: file});
    assert.strictEqual(ok.verified, false);
    assert.ok(ok.config['k-one-0123456789'] != null);
    // (swapped between the check and the read: another file renamed into its place after the checked read refused; the stub
    // restored after each test)
    const real = realReadChecked;
    let calls = 0;
    privateFile.readChecked = function(f, spec, opts) {
      calls++;
      if (calls === 2) { const other = path.join(dir, 'other.json'); write(other, {'k-evil-012345678': {userName: 'x', devices: ['*']}}); fs.renameSync(other, file); }
      return real.call(this, f, spec, opts);
    };
    assert.throws(() => FileAuthProvider.prototype._readChecked.call({configPath: file}), /was changed or replaced between its check and its read: reload again/);
    // (the same inode number had again by a file made in its place: its times tell it apart)
    privateFile.readChecked = real;
    calls = 0;
    privateFile.readChecked = function(f, spec, opts) {
      calls++;
      if (calls === 2) { fs.unlinkSync(file); write(file, {'k-evil-012345678': {userName: 'x', devices: ['*']}}); }
      return real.call(this, f, spec, opts);
    };
    assert.throws(() => FileAuthProvider.prototype._readChecked.call({configPath: file}), /was changed or replaced between its check and its read: reload again/);
    // (each field of the identity counts: a change time, or a birth time, other than the refused file's is refused -- the
    // identity the read is given says so here, as the same inode number is not had again on every file system)
    for (const field of ['ctimeNs', 'birthtimeNs']) {
      privateFile.readChecked = real;
      calls = 0;
      write(file, {'k-one-0123456789': {userName: 'u1', devices: ['*']}});
      privateFile.readChecked = function(f, spec, opts) {
        calls++;
        if (calls === 2 && spec != null && spec.sameAs != null) spec = Object.assign({}, spec, {sameAs: Object.assign({}, spec.sameAs, {[field]: spec.sameAs[field] + 1n})});
        return real.call(this, f, spec, opts);
      };
      assert.throws(() => FileAuthProvider.prototype._readChecked.call({configPath: file}), /was changed or replaced between its check and its read: reload again/, field);
    }
    // (a file that only the same times could not tell apart -- had again within one clock tick -- holds other bytes: refused
    // by them; here the identity the read is given says other bytes)
    privateFile.readChecked = real;
    calls = 0;
    write(file, {'k-one-0123456789': {userName: 'u1', devices: ['*']}});
    privateFile.readChecked = function(f, spec, opts) {
      calls++;
      if (calls === 2 && spec != null && spec.sameAs != null) spec = Object.assign({}, spec, {sameAs: Object.assign({}, spec.sameAs, {sha256: '0'.repeat(64)})});
      return real.call(this, f, spec, opts);
    };
    assert.throws(() => FileAuthProvider.prototype._readChecked.call({configPath: file}), /was changed or replaced between its check and its read: reload again/);
  });

  it('POSIX: a stray name of the file left by a publish cut short is removed, and the read past the refusal still finds it the same file', function() {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) this.skip();
    const dir = tmp.mkdtemp('ch-auth-70-');
    const file = path.join(dir, 'auth.json');
    fs.writeFileSync(file, JSON.stringify({'k-one-0123456789': {userName: 'u1', devices: ['*']}}));
    fs.chmodSync(file, 0o644);
    fs.linkSync(file, `${file}.4242.tmp`);
    const ok = FileAuthProvider.prototype._readChecked.call({configPath: file});
    assert.strictEqual(ok.verified, false);
    assert.ok(ok.config['k-one-0123456789'] != null);
    assert.strictEqual(fs.existsSync(`${file}.4242.tmp`), false);
  });

  it('a grant of any right outside the read-only ones may write (an allow-list, fail closed)', () => {
    const ME = 'S-1-5-21-1-2-3-1001';
    const OTHER = 'S-1-5-21-9-9-9-2002';
    const acl = (rights) => ({user: ME, owner: ME, reader: 'file', otherAces: false,
      rules: [{sid: ME, rights: 2032127, type: 'Allow'}, {sid: OTHER, rights, type: 'Allow'}]});
    assert.strictEqual(winAcl.othersMayWrite(acl(0x120089)), false, 'read');
    assert.strictEqual(winAcl.othersMayWrite(acl(0x1200a9)), false, 'read and execute');
    assert.strictEqual(winAcl.othersMayWrite(acl(0x80000000)), false, 'generic read');
    // (rights no deny-list named: access system security, maximum allowed, a reserved bit)
    for (const odd of [0x1000000, 0x2000000, 0x4000000]) assert.strictEqual(winAcl.othersMayWrite(acl(odd)), true, odd.toString(16));
  });

  it('the advice: "may already have read or changed it" before the lines only when others may have written it or another owns it, in the half that fits; "don\'t remove the rule" after them only with a rule not plain', () => {
    const ME = 'S-1-5-21-1-2-3-1001';
    const acl = (o) => Object.assign({user: ME, owner: ME, reader: 'file', otherAces: false, rules: [{sid: ME, rights: 2032127, type: 'Allow'}, {sid: 'S-1-1-0', rights: 2032127, type: 'Allow'}]}, o);
    const advice = (o, opts) => winAcl.refusalAdvice('C:\\x\\f.json', acl(o), opts);
    const ALREADY = 'Someone else may already have read or changed it:';
    // (others may only read it: what they may already have read, per file, before the lines)
    const READ = 'Someone else may already have read it';
    assert.ok(advice({}, {kind: 'acl'}).startsWith(`. ${READ}. To make it private, in Windows PowerShell (powershell.exe):\n  icacls `), 'read-only, content');
    assert.ok(advice({}, {kind: 'acl', fileKind: 'secret'}).startsWith(`. ${READ}: make a new one. To make it private,`));
    assert.ok(advice({}, {kind: 'acl', fileKind: 'keys'}).startsWith(`. ${READ}: replace the API keys in it once you make it private. To make it private,`));
    assert.ok(!advice({}, {kind: 'acl'}).includes(ALREADY));
    assert.ok(advice({}, {kind: 'acl-w', fileKind: 'content'}).startsWith(`. ${ALREADY} check its content before you make it private. To make it private, in Windows PowerShell (powershell.exe):\n  `));
    assert.ok(advice({}, {kind: 'owner', fileKind: 'secret'}).startsWith(`. ${ALREADY} make a new one. To make it private,`));
    assert.ok(advice({}, {kind: 'acl-w', fileKind: 'keys'}).includes(`${ALREADY} check its content, and replace the API keys in it, before you make it private.`));
    assert.ok(advice({otherAces: true}, {kind: 'acl'}).endsWith('\nThese lines don\'t remove the rule that isn\'t a plain allow or deny; if the file is still refused after them, create a new file in its place.'));
    assert.ok(!advice({}, {kind: 'acl'}).includes('These lines don'));
    assert.strictEqual(advice({noDacl: true}, {kind: 'acl-w', fileKind: 'secret'}), `. ${ALREADY} make a new one.`, 'no lines: the sentence alone');
    assert.strictEqual(advice({noDacl: true}, {kind: 'acl'}), `. ${READ}.`, 'no lines, read-only: the sentence alone');
    assert.ok(advice({otherAces: undefined}, {kind: 'acl'}).includes('These lines don'), 'otherAces not said plainly: as a rule not plain');
  });

  tmp.hooks();
});
