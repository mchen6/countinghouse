// The private check (lib/win-acl.js privateProblem), from one table of vectors shared with ch-local
// (test/fixtures/win-acl-vectors.json, a byte-for-byte copy of ch-local's, which its lib/win-acl.js, its plugin's copy
// and the shim's trust.rs read): the "rule" and "shape" cases on every OS, and on Windows the "windows" cases, made with
// icacls (or a NULL DACL) on a folder or a file of this test's own and read by fileAcl. Here, not in test/auth, so that
// CI's stdio job runs it on all three OSes (its Windows leg included). Server-free.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const lib = require('../../lib/win-acl');
const tmp = require('../helpers/test-tmp').forFile(['ch-acl-vectors-'], {base: os.tmpdir()});

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'win-acl-vectors.json');
const VECTORS = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const WIN = process.platform === 'win32';

// The same constant ch-local's test/win-acl-vectors.test.js pins (line endings as LF, so a CRLF checkout reads the same):
// a change to either copy fails its own repo's test until both copies and both pins move together
const VECTORS_SHA256 = 'dac0fb90f378b1fb1eb5f0ce0e3e7d06dfcb295e1d3ac78e826c998a385affa6';

// A case's expectation: "expect" is required, a problem's words or null (private); a case without it, or with anything
// else there, is a mistake in the table, never "no problem"
function expectOf(c) {
  if (c == null || !Object.prototype.hasOwnProperty.call(c, 'expect') || (c.expect !== null && typeof c.expect !== 'string')) {
    throw new Error(`a vector without "expect" (a string or null): ${JSON.stringify(c)}`);
  }
  return c.expect;
}

// A rule case as the .NET reader gives it: the plain allow and deny ACEs as rules (type, rights, inheritOnly from IO,
// inherits from OI or CI, left out where the case says the reader did not give it: "?"), any other ACE type as
// otherAces; the reader the case's kind takes
function asRead(c) {
  const flags = (f) => new Set(String(f).split(/\s+/).filter(Boolean));
  const plain = c.aces.filter((a) => a.type === 'A' || a.type === 'D');
  return {
    user: VECTORS.user,
    owner: c.owner,
    otherAces: c.otherAces || plain.length !== c.aces.length,
    reader: c.dir ? 'directory' : 'file',
    rules: plain.map((a) => {
      const f = flags(a.flags);
      return Object.assign({sid: a.sid, rights: a.mask, type: a.type === 'A' ? 'Allow' : 'Deny', inheritOnly: f.has('IO')},
        f.has('?') ? {} : {inherits: f.has('OI') || f.has('CI')});
    })
  };
}

describe('stdio 53: the private check, from the vectors shared with ch-local', function() {
  this.timeout(120000);

  it('the vectors are the content both repos pin', () => {
    const bytes = fs.readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n');
    assert.strictEqual(crypto.createHash('sha256').update(bytes, 'utf8').digest('hex'), VECTORS_SHA256);
  });

  it('a vector without "expect", or with one that is neither words nor null, is refused, never read as no problem', () => {
    assert.throws(() => expectOf({name: 'x', dir: true}), /without "expect"/);
    assert.throws(() => expectOf({name: 'x', expected: null}), /without "expect"/);
    assert.throws(() => expectOf({name: 'x', expect: false}), /without "expect"/);
    assert.strictEqual(expectOf({expect: null}), null);
  });

  it('every rule case', () => {
    assert.strictEqual(VECTORS.rule.length, 27);
    for (const c of VECTORS.rule) assert.strictEqual(lib.privateProblem('X', asRead(c), {directory: c.dir}), expectOf(c), c.name);
  });

  it('every shape case is refused, never read as private', () => {
    assert.strictEqual(VECTORS.shape.length, 15);
    for (const c of VECTORS.shape) {
      const expect = expectOf(c);
      assert.notStrictEqual(expect, null, `${c.name}: a shape case is a refusal`);
      assert.strictEqual(lib.privateProblem('X', JSON.parse(JSON.stringify(c.acl)), {directory: c.dir}), expect, c.name);
    }
  });

  it('an inherits that is anything but a boolean is taken as inheriting (fail closed)', () => {
    const c = VECTORS.rule.find((x) => /fail closed/.test(x.name));
    for (const odd of [undefined, null, 'false', 0]) {
      const acl = asRead(c);
      for (const r of acl.rules) if (r.inheritOnly) r.inherits = odd;
      assert.strictEqual(lib.privateProblem('X', acl, {directory: true}), expectOf(c), JSON.stringify(odd));
    }
  });

  it('the reader that ran must be the one the caller judges by; none given fails closed; no lines for either, nor for no DACL', () => {
    const priv = (reader) => ({user: VECTORS.user, owner: VECTORS.user, otherAces: false, reader,
      rules: [{sid: VECTORS.user, rights: 2032127, type: 'Allow', inheritOnly: false, inherits: true}]});
    assert.strictEqual(lib.privateProblem('X', priv('directory'), {directory: true}), null);
    assert.strictEqual(lib.privateProblem('X', priv('file')), null);
    assert.strictEqual(lib.privateProblem('X', priv('file'), {directory: true}), 'X was read as a file, not as the folder it should be');
    assert.strictEqual(lib.privateProblem('X', priv('directory')), 'X was read as a folder, not as the file it should be');
    for (const odd of [undefined, null, '', 'Directory', true]) {
      const acl = priv(odd);
      if (odd === undefined) delete acl.reader;
      assert.strictEqual(lib.privateProblem('X', acl), 'X\'s access list could not be read', JSON.stringify(odd));
      assert.strictEqual(lib.fixHint('C:\\X', acl), null, `lines for reader ${JSON.stringify(odd)}`);
    }
    const open = (reader) => { const a = priv(reader); a.rules.push({sid: 'S-1-5-32-545', rights: 1179817, type: 'Allow', inheritOnly: false}); return a; };
    assert.strictEqual(lib.fixHint('C:\\X', open('directory')), null, 'a file read as a folder');
    assert.strictEqual(lib.fixHint('C:\\X', open('file'), {directory: true}), null, 'a folder read as a file');
    assert.notStrictEqual(lib.fixHint('C:\\X', open('file')), null, 'a file read as one');
    assert.strictEqual(lib.fixHint('C:\\X', Object.assign(open('file'), {noDacl: true, otherAces: true})), null, 'no DACL: no lines can put one there');
    assert.strictEqual(lib.fixHint('C:\\X', Object.assign(open('file'), {rules: undefined})), null, 'rules not given');
    assert.strictEqual(lib.fixHint('C:\\X', Object.assign(open('file'), {user: ''})), null, 'a user not a SID');
    assert.strictEqual(lib.fixHint('C:\\X', Object.assign(open('file'), {rules: [{sid: 'Everyone', rights: 1, type: 'Allow'}]})), null, 'a rule not read');
  });

  it('a file with no access list at all is said plainly (noAccessList), and only then', () => {
    const none = {user: VECTORS.user, owner: VECTORS.user, otherAces: true, noDacl: true, reader: 'file',
      rules: [{sid: 'S-1-1-0', rights: -1, type: 'Allow', inheritOnly: false, inherits: false}]};
    assert.notStrictEqual(lib.privateProblem('X', none), null, 'refused by the check itself');
    assert.strictEqual(lib.noAccessList('X', none), 'X has no access list (as on a FAT32 or exFAT drive), so anyone could read or change it');
    assert.strictEqual(lib.noAccessList('X', Object.assign({}, none, {noDacl: false})), null);
    assert.strictEqual(lib.noAccessList('X', none, {directory: true}), null, 'read by the other reader: said as that');
    assert.strictEqual(lib.noAccessList('X', Object.assign({}, none, {reader: 'directory'}), {directory: true}),
      'X has no access list (as on a FAT32 or exFAT drive), so anyone could read or change what\'s in it', 'a folder\'s form');
    assert.strictEqual(lib.fixHint('C:\\X', none), null, 'no lines');
  });

  const SYS32 = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const icacls = (p, args) => execFileSync(path.win32.join(SYS32, 'icacls.exe'), [p, ...args], {windowsHide: true});
  // (the path in an environment variable, never inside a quoted string: PowerShell takes U+2018-U+201B as quotes too)
  const powershell = (line, p) => execFileSync(path.win32.join(SYS32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')],
    {encoding: 'utf8', env: Object.assign({}, process.env, {CH_ACL_PATH: p})});

  (WIN ? it : it.skip)('every windows case, made with icacls and read by fileAcl (the Windows leg)', () => {
    assert.strictEqual(VECTORS.windows.length, 7);
    const root = tmp.mkdtemp('ch-acl-vectors-');
    // (every case runs, and every mismatch is said at the end: one CI round shows them all)
    const wrong = [];
    try {
      VECTORS.windows.forEach((c, i) => {
        const expect = expectOf(c);
        const p = path.join(root, `case-${i}`);
        if (c.dir) fs.mkdirSync(p); else fs.writeFileSync(p, 'x');
        const me = lib.fileAcl(p).user;
        // (private first: this user and SYSTEM, full, nothing inherited)
        icacls(p, ['/inheritance:r', '/grant:r', c.dir ? `*${me}:(OI)(CI)F` : `*${me}:F`, c.dir ? '*S-1-5-18:(OI)(CI)F' : '*S-1-5-18:F']);
        if (c.nullDacl) {
          const T = c.dir ? '[System.IO.Directory]' : '[System.IO.File]';
          // (the Access section only: writing the SACL needs a privilege a developer's shell lacks)
          powershell(`$a = ${T}::GetAccessControl($env:CH_ACL_PATH); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); ${T}::SetAccessControl($env:CH_ACL_PATH, $a)`, p);
        }
        for (const g of c.grant || []) icacls(p, ['/grant', g]);
        const acl = lib.fileAcl(p);
        const got = lib.privateProblem('X', acl, {directory: c.dir});
        if (got !== (expect == null ? null : `X ${expect}`)) wrong.push(`${c.name}: ${JSON.stringify(got)} for ${JSON.stringify(acl)}`);
        if (acl.noDacl !== (c.nullDacl === true)) wrong.push(`${c.name}: noDacl is ${JSON.stringify(acl.noDacl)}`);
        if (acl.reader !== (c.dir ? 'directory' : 'file')) wrong.push(`${c.name}: reader is ${JSON.stringify(acl.reader)}`);
      });
    } finally {
      tmp.remove(root);
    }
    assert.deepStrictEqual(wrong, []);
  });

  // The two file callers' lines on a real NULL DACL: said plainly, no icacls lines (lib/private-file.js readChecked,
  // lib/auth/private-store.js storeProblem); the Windows leg
  (WIN ? it : it.skip)('a file with no access list is refused plainly by both file callers, with no icacls lines (the Windows leg)', () => {
    const root = tmp.mkdtemp('ch-acl-vectors-');
    try {
      const me = lib.fileAcl(root).user;
      // (the folder private, so the store's own folder check passes and the file's line is the one said)
      icacls(root, ['/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F']);
      const file = path.join(root, 'secret.json');
      fs.writeFileSync(file, '{}');
      // (owned by this user, so the missing access list is the only problem; an admin runner's files are owned by
      // Administrators, which the refusal's kind takes as one's own, as the start's check does)
      icacls(file, ['/setowner', `*${me}`]);
      assert.strictEqual(lib.fileAcl(file).owner, me);
      powershell("$a = [System.IO.File]::GetAccessControl($env:CH_ACL_PATH); $a.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access'); [System.IO.File]::SetAccessControl($env:CH_ACL_PATH, $a)", file);
      const plainLine = new RegExp(`has no access list \\(as on a FAT32 or exFAT drive\\), so anyone could read or change it; the test file must be readable by this user only`);
      // (its kind: 'acl-w', others may have written it -- a reload never reads it unchecked)
      assert.throws(() => require('../../lib/private-file').readChecked(file, {what: 'the test file', form: /[\s\S]*/, formText: 'text', maxBytes: 1024,
        refuse: (message, kind) => Object.assign(new Error(message), {kind})}, {settle: false}), (e) => plainLine.test(e.message) && !/icacls/i.test(e.message) && e.kind === 'acl-w');
      const said = require('../../lib/auth/private-store').storeProblem(file, 'the test file');
      assert.ok(said != null && plainLine.test(said) && !/icacls/i.test(said), String(said));
    } finally {
      tmp.remove(root);
    }
  });

  // A reload reads past a real 'acl' refusal (others may only read the auth file) as the file it refused, on Windows,
  // whose change time and file index must hold between the two opens; and refuses one that holds other bytes. The
  // file's owner left as the runner made it (Administrators on an admin runner: one's own, as the start's check
  // takes it). The Windows leg
  (WIN ? it : it.skip)('a reload reads past a real read-only grant as the file refused, and refuses other bytes (the Windows leg)', () => {
    const root = tmp.mkdtemp('ch-acl-vectors-');
    const FileAuthProvider = require('../../lib/auth/file-provider');
    const privateFile = require('../../lib/private-file');
    const real = privateFile.readChecked;
    try {
      const me = lib.fileAcl(root).user;
      icacls(root, ['/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F']);
      const file = path.join(root, 'auth.json');
      fs.writeFileSync(file, JSON.stringify({'k-one-0123456789': {userName: 'u1', devices: ['*']}}));
      icacls(file, ['/grant', '*S-1-1-0:(R)']);
      const ok = FileAuthProvider.prototype._readChecked.call({configPath: file});
      assert.strictEqual(ok.verified, false, JSON.stringify(ok.why));
      assert.ok(ok.config['k-one-0123456789'] != null);
      // (the identity the read past is given says other bytes: refused)
      let calls = 0;
      privateFile.readChecked = function(f, spec, opts) {
        calls++;
        if (calls === 2 && spec != null && spec.sameAs != null) spec = Object.assign({}, spec, {sameAs: Object.assign({}, spec.sameAs, {sha256: '0'.repeat(64)})});
        return real.call(this, f, spec, opts);
      };
      assert.throws(() => FileAuthProvider.prototype._readChecked.call({configPath: file}), /was changed or replaced between its check and its read: reload again/);
    } finally {
      privateFile.readChecked = real;
      tmp.remove(root);
    }
  });

  // The refusal's kind from a real ACL, by the file caller (lib/private-file.js aclKind): a grant to Everyone that writes is
  // 'acl-w', one that only reads is 'acl'. And the lines printed for the read grant, run as they are in Windows
  // PowerShell, make the file private: it is read after them. The Windows leg
  (WIN ? it : it.skip)('a real grant that writes is acl-w, one that only reads is acl; the printed lines, run, make the file readable (the Windows leg)', () => {
    const root = tmp.mkdtemp('ch-acl-vectors-');
    const read = (file) => require('../../lib/private-file').readChecked(file, {what: 'the test file', form: /[\s\S]*/, formText: 'text', maxBytes: 1024,
      refuse: (message, kind) => Object.assign(new Error(message), {kind})}, {settle: false});
    try {
      const me = lib.fileAcl(root).user;
      icacls(root, ['/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F']);
      for (const [grant, kind] of [['(W)', 'acl-w'], ['(R)', 'acl']]) {
        const file = path.join(root, `secret-${kind}.json`);
        fs.writeFileSync(file, '{"ok":1}');
        // (owned by this user, so the grant under test is the only problem; an admin runner's files are owned by
        // Administrators, which the refusal's kind takes as one's own, as the start's check does)
        icacls(file, ['/setowner', `*${me}`]);
        assert.strictEqual(lib.fileAcl(file).owner, me);
        icacls(file, ['/grant', `*S-1-1-0:${grant}`]);
        let refused = null;
        try { read(file); } catch (e) { refused = e; }
        assert.ok(refused != null, `${grant}: refused`);
        assert.strictEqual(refused.kind, kind, `${grant}: ${refused.message}`);
        if (kind !== 'acl') continue;
        // (the lines after the lead-in, run in Windows PowerShell as printed; what others may already have read said first)
        assert.ok(refused.message.includes('. Someone else may already have read it. To make it private, in Windows PowerShell'), refused.message);
        const lead = 'in Windows PowerShell (powershell.exe):\n  ';
        assert.ok(refused.message.includes(lead), refused.message);
        const lines = refused.message.slice(refused.message.indexOf(lead) + lead.length).split('\n').map((l) => l.trim()).join('\n');
        powershell(lines, file);
        assert.strictEqual(read(file), '{"ok":1}', 'private after the printed lines');
      }
    } finally {
      tmp.remove(root);
    }
  });

  tmp.hooks();
});
