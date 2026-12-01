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
    assert.ok(advice({}, {kind: 'acl'}).startsWith('; to make it so, in Windows PowerShell (powershell.exe):\n  icacls '), 'read-only: as before');
    assert.ok(!advice({}, {kind: 'acl'}).includes(ALREADY));
    assert.ok(advice({}, {kind: 'acl-w', fileKind: 'content'}).startsWith(`. ${ALREADY} check its content before you make it private. To make it private, in Windows PowerShell (powershell.exe):\n  `));
    assert.ok(advice({}, {kind: 'owner', fileKind: 'secret'}).startsWith(`. ${ALREADY} make a new one. To make it private,`));
    assert.ok(advice({}, {kind: 'acl-w', fileKind: 'keys'}).includes(`${ALREADY} check its content, and replace the API keys in it, before you make it private.`));
    assert.ok(advice({otherAces: true}, {kind: 'acl'}).endsWith('\nThese lines don\'t remove the rule that isn\'t a plain allow or deny; if the file is still refused after them, create a new file in its place.'));
    assert.ok(!advice({}, {kind: 'acl'}).includes('These lines don'));
    assert.strictEqual(advice({noDacl: true}, {kind: 'acl-w', fileKind: 'secret'}), `. ${ALREADY} make a new one.`, 'no lines: the sentence alone');
    assert.strictEqual(advice({noDacl: true}, {kind: 'acl'}), '', 'no lines, read-only: nothing');
    assert.ok(advice({otherAces: undefined}, {kind: 'acl'}).includes('These lines don'), 'otherAces not said plainly: as a rule not plain');
  });

  tmp.hooks();
});
