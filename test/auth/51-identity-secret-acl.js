'use strict';
// The identity secret on Windows, where every file reports mode 0666: its
// owner and ACL decide (lib/win-acl.js privateProblem), and a new secret is
// written with a DACL for the user and SYSTEM only. Before this, a second
// start on Windows refused its own secret ("accessible by group or others
// (mode 666)"). The rules are tested on every OS with ACLs as PowerShell
// gives them; the real reader and writer on Windows only.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync, execFileSync} = require('child_process');
const {privateProblem, fixHint} = require('../../lib/win-acl');

const ME = 'S-1-5-21-1-2-3-1001';
const OTHER = 'S-1-5-21-1-2-3-1002';
const USERS = 'S-1-5-32-545';
const EVERYONE = 'S-1-1-0';
const FULL = 2032127;
const READ = 1179785;   // FileSystemRights.Read | Synchronize

describe('auth 51: the identity secret on Windows: owner and ACL, not mode bits', function() {
  this.timeout(120000);

  it('the rules: this user, SYSTEM and Administrators only; anything unrecognised fails closed', () => {
    // (read by the file reader, as the secret is a file)
    const acl = (owner, rules) => ({user: ME, owner: owner, otherAces: false, reader: 'file', rules: rules});
    const own = [{sid: ME, rights: FULL, type: 'Allow'}, {sid: 'S-1-5-18', rights: FULL, type: 'Allow'}, {sid: 'S-1-5-32-544', rights: FULL, type: 'Allow'}];
    assert.strictEqual(privateProblem('s', acl(ME, own)), null, 'a profile directory\'s inherited rules');
    assert.strictEqual(privateProblem('s', acl('S-1-5-32-544', own)), null);
    assert.strictEqual(privateProblem('s', acl(ME, own[0])), null, 'one rule, as ConvertTo-Json gives it');
    assert.match(privateProblem('s', acl(OTHER, own)), /s is owned by S-1-5-21-1-2-3-1002, not this user, Administrators or SYSTEM/);
    assert.match(privateProblem('s', acl(ME, own.concat({sid: USERS, rights: READ, type: 'Allow'}))), /s is accessible by S-1-5-32-545/);
    assert.match(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: 0x1, type: 'Allow'}))), /accessible by S-1-1-0/, 'ReadData alone');
    assert.match(privateProblem('s', acl(ME, own.concat({sid: OTHER, rights: 0x2, type: 'Allow'}))), /accessible by/, 'WriteData alone');
    assert.strictEqual(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: 0x100000 | 0x20000 | 0x80, type: 'Allow'}))), null,
      'Synchronize, ReadPermissions, ReadAttributes read nothing of it');
    assert.strictEqual(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: FULL, type: 'Deny'}))), null, 'a deny takes away');
    assert.strictEqual(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: FULL, type: 'Allow', inheritOnly: true}))), null, 'for children only');
    assert.match(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: FULL, type: 'AllowCallback'}))), /access rule of type AllowCallback/);
    assert.match(privateProblem('s', acl(ME, own.concat({sid: EVERYONE, rights: 'many', type: 'Allow'}))), /could not be read/);
    assert.match(privateProblem('s', {owner: ME, rules: own}), /could not be read/, 'no current user');
    // a conditional rule (XA, ZA, XU), which GetAccessRules does not list, or no word on it
    assert.match(privateProblem('s', Object.assign(acl(ME, own), {otherAces: true})), /s has an access rule other than a plain allow or deny/);
    assert.match(privateProblem('s', {user: ME, owner: ME, reader: 'file', rules: own}), /s has an access rule other than a plain allow or deny, or its rules could not all be read/);
    // the fix, by SID: nothing inherited, this user and SYSTEM, each other purged on a line of its own (one icacls call with
    // several /remove switches processes nothing), the user the owner; PowerShell lines, the path single-quoted
    const purge = (sid) => `  $i = Get-Item -LiteralPath 'C:\\d\\.identity-secret' -Force; $a = $i.GetAccessControl('Access'); $a.PurgeAccessRules([System.Security.Principal.SecurityIdentifier]'${sid}'); $i.SetAccessControl($a)`;
    assert.strictEqual(fixHint('C:\\d\\.identity-secret', acl(OTHER, own.concat({sid: EVERYONE, rights: READ, type: 'Allow'}))),
      [`icacls 'C:\\d\\.identity-secret' /inheritance:r /grant:r '*${ME}:F' '*S-1-5-18:F'`, purge('S-1-5-32-544'), purge('S-1-1-0'),
        `  icacls 'C:\\d\\.identity-secret' /setowner *${ME}`].join('\n'));
    // (a quote in the path doubled, as PowerShell reads it)
    assert.ok(fixHint("C:\\d\\it's", acl(ME, own)).startsWith("icacls 'C:\\d\\it''s' "));
    assert.match(privateProblem('s', null), /could not be read/);
  });

  it('the PowerShell it runs names no cmdlet (a lookup rebuilds the module cache, and would load module code)', () => {
    const {FILE_ACL_SCRIPT, FILE_ACLS_SCRIPT, CREATE_SCRIPT} = require('../../lib/win-acl');
    for (const script of [FILE_ACL_SCRIPT, FILE_ACLS_SCRIPT, CREATE_SCRIPT]) {
      const code = script.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
      assert.doesNotMatch(code, /\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/, code);
    }
  });

  // A start's identity, in a process of its own: exit 0, or 2 with the refusal.
  const start = (dir, cwd) => spawnSync(process.execPath, ['-e', `
    try { require(${JSON.stringify(path.join(__dirname, '..', '..', 'lib', 'identity.js'))}).initSync({singleIdentity: true, storePath: process.argv[1]}); }
    catch (e) { process.stderr.write(e.message); process.exit(2); }`, dir], {encoding: 'utf8', cwd: cwd});

  (process.platform === 'win32' ? it : it.skip)('on Windows: a first start writes it for this user only, a second start reads it, a world-readable one is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-idsec-'));
    try {
      const first = start(dir);
      assert.strictEqual(first.status, 0, first.stderr);
      const file = path.join(dir, '.identity-secret');
      const second = start(dir);
      assert.strictEqual(second.status, 0, `the second start: ${second.stderr}`);
      // what it was written with: no inheritance, the user and SYSTEM
      const acl = execFileSync('icacls', [file], {encoding: 'utf8'});
      assert.doesNotMatch(acl, /\(I\)/, `nothing inherited: ${acl}`);
      execFileSync('icacls', [file, '/grant', '*S-1-1-0:(R)'], {stdio: 'ignore'});
      const third = start(dir);
      assert.strictEqual(third.status, 2);
      assert.match(third.stderr, /is accessible by S-1-1-0; the identity secret must be readable by this user only\. Someone else may already have read it: make a new one\. To make it private, in Windows PowerShell \(powershell\.exe\):\n  icacls '.*' \/inheritance:r \/grant:r '\*S-1-5-21-[0-9-]+:F' '\*S-1-5-18:F'\n[^]*PurgeAccessRules\(\[System\.Security\.Principal\.SecurityIdentifier\]'S-1-1-0'\)/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  (process.platform === 'win32' ? it : it.skip)('on Windows: created with its DACL in one call (only this user and SYSTEM, nothing inherited, no conditional rule); a name that exists is never written', () => {
    const {createPrivate, fileAcl} = require('../../lib/win-acl');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-idsec-'));
    try {
      const f = path.join(dir, 'x.tmp');
      createPrivate(f, 'a'.repeat(64));
      assert.strictEqual(fs.readFileSync(f, 'utf8'), 'a'.repeat(64));
      const acl = fileAcl(f);
      assert.strictEqual(acl.otherAces, false);
      const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
      assert.deepStrictEqual([...new Set(rules.map((r) => r.sid))].sort(), [acl.user, 'S-1-5-18'].sort(), JSON.stringify(acl));
      assert.doesNotMatch(execFileSync('icacls', [f], {encoding: 'utf8'}), /\(I\)/);
      // planted ahead: CreateNew refuses it, nothing is written into it
      const planted = path.join(dir, 'planted.tmp');
      fs.writeFileSync(planted, 'mine');
      assert.throws(() => createPrivate(planted, 'b'.repeat(64)));
      assert.strictEqual(fs.readFileSync(planted, 'utf8'), 'mine');
      // a relative store path (PowerShell runs in System32)
      fs.mkdirSync(path.join(dir, 'rel'));
      const rel = start('rel', dir);
      assert.strictEqual(rel.status, 0, rel.stderr);
      assert.strictEqual(start('rel', dir).status, 0);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  (process.platform === 'win32' ? it : it.skip)('on Windows under --hardened: the parent checks the secret, the child takes exactly that file, and drops the variable', () => {
    const lib = JSON.stringify(path.join(__dirname, '..', '..', 'lib', 'identity.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-idh-'));
    const opts = JSON.stringify({singleIdentity: true, storePath: dir});
    // the parent, not under the permission model
    const parent = () => spawnSync(process.execPath, ['-e', `require(${lib}).prepareForHardened(${opts}); process.stdout.write(process.env.COUNTINGHOUSE_IDENTITY_ACL_CHECKED || '')`], {encoding: 'utf8'});
    // the child, under it, as --hardened relaunches
    const child = (checked) => spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', '-e', `
      try { require(${lib}).initSync(${opts}); process.stdout.write('ok ' + ('COUNTINGHOUSE_IDENTITY_ACL_CHECKED' in process.env)); }
      catch (e) { process.stderr.write(e.message); process.exit(2); }`],
    {encoding: 'utf8', env: Object.assign({}, process.env, checked != null ? {COUNTINGHOUSE_IDENTITY_ACL_CHECKED: checked} : {})});
    try {
      // no secret yet, under --permission: refused (the parent creates it)
      assert.match(child(null).stderr, /does not exist, and under --hardened on Windows it is created before the relaunch/);
      const p = parent();
      assert.strictEqual(p.status, 0, p.stderr);
      const id = JSON.parse(p.stdout);
      assert.ok(id.path.endsWith('.identity-secret') && id.ino && id.dev, p.stdout);
      const ok = child(p.stdout);
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.strictEqual(ok.stdout, 'ok false', 'the variable is gone once read');
      // no word from the parent, or another file's: refused
      assert.match(child(null).stderr, /were not checked before the relaunch for this file/);
      assert.match(child(JSON.stringify(Object.assign({}, id, {path: `${id.path}x`}))).stderr, /were not checked before the relaunch/);
      // changed since the parent's check (another size): refused
      const changed = JSON.stringify(Object.assign({}, id, {size: String(Number(id.size) + 1)}));
      assert.match(child(changed).stderr, /is not the file checked before the relaunch/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  (process.platform === 'win32' ? it : it.skip)('on Windows under --hardened: a secret swapped while the parent checks it is never handed on as checked', () => {
    const lib = JSON.stringify(path.join(__dirname, '..', '..', 'lib', 'identity.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-idfd-'));
    const opts = JSON.stringify({singleIdentity: true, storePath: dir});
    try {
      // a first, private secret, so the check passes on whatever the path then names
      assert.strictEqual(spawnSync(process.execPath, ['-e', `require(${lib}).prepareForHardened(${opts})`], {encoding: 'utf8'}).status, 0);
      // between the parent's open and its check: the file renamed away, another (also private) put in its place
      const r = spawnSync(process.execPath, ['-e', `
        const fs = require('fs');
        const id = require(${lib});
        try {
          id.prepareForHardened(${opts}, {afterOpen: (file) => {
            fs.renameSync(file, file + '.old');
            fs.copyFileSync(file + '.old', file);
          }});
          process.stdout.write('handed on ' + (process.env.COUNTINGHOUSE_IDENTITY_ACL_CHECKED || ''));
        } catch (e) { process.stderr.write(e.message); process.exit(2); }`], {encoding: 'utf8'});
      assert.strictEqual(r.status, 2, r.stdout);
      assert.match(r.stderr, /was changed or replaced while its permissions were checked/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  (process.platform !== 'win32' ? it : it.skip)('elsewhere: the mode bits as before (a 0644 secret is refused)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-idsec-'));
    try {
      assert.strictEqual(start(dir).status, 0);
      assert.strictEqual(start(dir).status, 0);
      fs.chmodSync(path.join(dir, '.identity-secret'), 0o644);
      const r = start(dir);
      assert.strictEqual(r.status, 2);
      assert.match(r.stderr, /accessible by group or others \(mode 644\); it must be 0600/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
});
