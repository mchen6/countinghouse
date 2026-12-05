// The operator's ceiling (part 3, section 4): trusted only when an ordinary
// user cannot have written it; a file that exists and fails any check fails
// closed. The POSIX and Windows rules are checked on every OS with a stand-in
// file system and ACL reader; on each OS the real reader runs once against a
// file this test may write (so not trusted). Server-free.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {readCeiling, untrustedRefusal, aclProblem, parse, ceilingFile, handOver, fromHandOver, format} = require('../../lib/settings-ceiling');

const ADMINS = 'S-1-5-32-544';
const SYSTEM = 'S-1-5-18';
const USERS = 'S-1-5-32-545';

// A stand-in file system: entries {path: {uid, mode, dir, link, text}}.
function fakeFs(entries, {real = {}} = {}) {
  const stat = (p) => {
    const e = entries[p];
    if (e == null) { const err = new Error(`ENOENT ${p}`); err.code = 'ENOENT'; throw err; }
    return {uid: e.uid, mode: e.mode, isFile: () => !e.dir && !e.link, isSymbolicLink: () => e.link === true};
  };
  const fds = new Map();
  return {
    lstatSync: stat,
    realpathSync: {native: (p) => real[p] || p},
    openSync: (p) => { const e = entries[p]; if (e == null || e.link) { const err = new Error('ELOOP'); err.code = e == null ? 'ENOENT' : 'ELOOP'; throw err; } fds.set(7, p); return 7; },
    fstatSync: (fd) => stat(fds.get(fd)),
    readFileSync: (p) => entries[typeof(p) === 'number' ? fds.get(p) : p].text,
    closeSync: () => {}
  };
}
const ROOTDIRS = {'/': {uid: 0, mode: 0o755, dir: true}, '/etc': {uid: 0, mode: 0o755, dir: true}, '/etc/countinghouse': {uid: 0, mode: 0o755, dir: true}};
const posix = (fileEntry, dirs = {}) => readCeiling({platform: 'linux', fs: fakeFs(Object.assign({}, ROOTDIRS, dirs, fileEntry == null ? {} : {'/etc/countinghouse/ceiling.json': fileEntry}))});
const GOOD = JSON.stringify({version: 1, maxOutputBytes: 16 * 1024 * 1024, forbid: ['autoUpgrade'], conversation: false});

describe('stdio 17: the operator\'s ceiling (part 3, section 4)', () => {
  it('the file: /etc/countinghouse/ceiling.json; %ProgramData%\\countinghouse\\ceiling.json on Windows', () => {
    assert.strictEqual(ceilingFile('linux'), '/etc/countinghouse/ceiling.json');
    assert.strictEqual(ceilingFile('darwin'), '/etc/countinghouse/ceiling.json');
    assert.strictEqual(ceilingFile('win32', 'D:\\PD'), 'D:\\PD\\countinghouse\\ceiling.json');
  });

  it('POSIX: no file is none; a root-owned file under root-owned directories is trusted and read', () => {
    assert.deepStrictEqual(posix(null), {state: 'none'});
    // no file, and its directory one an ordinary user made (who could remove the operator's file): fails closed
    assert.match(posix(null, {'/etc/countinghouse': {uid: 1000, mode: 0o755, dir: true}}).problem, /\/etc\/countinghouse is not owned by root/);
    assert.deepStrictEqual(readCeiling({platform: 'linux', fs: fakeFs({'/': ROOTDIRS['/'], '/etc': ROOTDIRS['/etc']})}), {state: 'none'}, 'no directory either');
    const r = posix({uid: 0, mode: 0o644, text: GOOD});
    assert.strictEqual(r.state, 'trusted');
    assert.deepStrictEqual(r.ceiling, {maxOutputBytes: 16 * 1024 * 1024, requestTimeout: undefined, forbid: ['autoUpgrade'], modules: null, moduleSettings: null, conversation: false});
  });

  it('POSIX: untrusted, failing closed: a symlinked file, a user-owned or group-writable file, a user-writable parent', () => {
    assert.match(posix({uid: 0, mode: 0o644, link: true, text: GOOD}).problem, /symbolic link/);
    assert.match(posix({uid: 1000, mode: 0o644, text: GOOD}).problem, /not owned by root/);
    assert.match(posix({uid: 0, mode: 0o664, text: GOOD}).problem, /writable by group or others/);
    assert.match(posix({uid: 0, mode: 0o644, text: GOOD}, {'/etc/countinghouse': {uid: 1000, mode: 0o755, dir: true}}).problem, /\/etc\/countinghouse is not owned by root/);
    assert.match(posix({uid: 0, mode: 0o644, text: GOOD}, {'/etc': {uid: 0, mode: 0o777, dir: true}}).problem, /\/etc is writable/);
  });

  it('POSIX: the directory by its real path (macOS: /etc is /private/etc), checked all the way up', () => {
    const entries = {'/': ROOTDIRS['/'], '/private': {uid: 0, mode: 0o755, dir: true}, '/private/etc': {uid: 0, mode: 0o755, dir: true},
      '/private/etc/countinghouse': {uid: 0, mode: 0o755, dir: true}, '/private/etc/countinghouse/ceiling.json': {uid: 0, mode: 0o644, text: GOOD},
      '/etc/countinghouse/ceiling.json': {uid: 0, mode: 0o644, text: GOOD}};
    const ok = readCeiling({platform: 'darwin', fs: fakeFs(entries, {real: {'/etc/countinghouse': '/private/etc/countinghouse'}})});
    assert.strictEqual(ok.state, 'trusted');
    entries['/private'].mode = 0o777;
    assert.match(readCeiling({platform: 'darwin', fs: fakeFs(entries, {real: {'/etc/countinghouse': '/private/etc/countinghouse'}})}).problem, /\/private is writable/);
  });

  it('the content: only the keys a ceiling has, each of its type; anything else fails closed', () => {
    for (const [text, why] of [['{', /not JSON/], ['{"version": 2}', /version 1/], ['{"version": 1, "maxOutputBytes": -1}', /positive integer/],
      ['{"version": 1, "forbid": ["off"]}', /forbid may hold only/], ['{"version": 1, "forbid": ["packs"]}', /forbid may hold only moduleSandbox, autoUpgrade, confirmAtTerminal, extraCaCerts$/],
      // M6 (#413 rev 3 section 8): packs is no longer a key, whatever it holds
      ['{"version": 1, "packs": "ci"}', /it holds "packs", which is no longer read: list each module under "modules"/], ['{"version": 1, "packs": ["ci-failure-triage"]}', /it holds "packs", which is no longer read: list each module under "modules"/],
      ['{"version": 1, "packs": [], "modules": ["ch-step-x"]}', /it holds "packs", which is no longer read: list each module under "modules"/],
      ['{"version": 1, "requestTimeout": 500}', /requestTimeout is not a whole number of seconds/], ['{"version": 1, "requestTimeout": 1500}', /whole number of seconds/],
      ['{"version": 1, "conversation": "no"}', /true or false/], ['{"version": 1, "extra": 1}', /holds "extra"/],
      ['{"version": 1, "modules": "x"}', /modules is not a list of package names/], ['{"version": 1, "modules": ["Bad Name"]}', /modules is not a list of package names/]]) {
      assert.match(parse(text).problem, why, text);
      assert.match(posix({uid: 0, mode: 0o644, text}).problem, why);
    }
    assert.deepStrictEqual(parse('{"version": 1}').ceiling, {maxOutputBytes: undefined, requestTimeout: undefined, forbid: [], modules: null, moduleSettings: null, conversation: true});
    // (ch-local's extraCaCerts -- extra certificate authorities, a TLS-trust loosening -- is one an operator may forbid:
    // the 1.1 trust must-fix (c))
    assert.deepStrictEqual(parse('{"version": 1, "forbid": ["extraCaCerts"]}').ceiling.forbid, ['extraCaCerts']);
    // (and through the file itself, as ch-local's start reads it: trusted, the name kept)
    const read = posix({uid: 0, mode: 0o644, text: '{"version": 1, "forbid": ["extraCaCerts"]}'});
    assert.deepStrictEqual([read.state, read.ceiling && read.ceiling.forbid], ['trusted', ['extraCaCerts']]);
    // M4a (#413 section 8; #427's high review, 2): the operator's list of modules, by package name
    assert.deepStrictEqual(parse('{"version": 1, "modules": ["@countinghouse/ch-access-github", "ch-step-x"]}').ceiling.modules, ['@countinghouse/ch-access-github', 'ch-step-x']);
  });

  // A malformed reading (never what ACL_FN gives) fails closed, as lib/win-acl.js privateProblem refuses it: never trusted
  it('Windows: a malformed reading of the ceiling\'s folder or file fails closed, never trusted', () => {
    const own = [{sid: ADMINS, rights: 2032127, type: 'Allow', inheritOnly: false}];
    const base = (more) => ({owner: ADMINS, otherAces: false, reader: 'file', rules: own.concat(more)});
    assert.strictEqual(aclProblem('x', {owner: ADMINS, otherAces: false, reader: 'file'}), 'x\'s access list could not be read', 'rules not given');
    assert.strictEqual(aclProblem('x', {owner: ADMINS, otherAces: false, reader: 'file', rules: null}), 'x\'s access list could not be read', 'rules null');
    for (const rights of [null, '', 0.5, 2 ** 32 + 2, -(2 ** 32), '2', undefined]) {
      assert.strictEqual(aclProblem('x', base([{sid: USERS, rights, type: 'Allow', inheritOnly: false}])), 'x has an access rule that could not be read', `allow, rights ${JSON.stringify(rights)}`);
      assert.strictEqual(aclProblem('x', base([{sid: USERS, rights, type: 'Deny', inheritOnly: false}])), 'x has an access rule that could not be read', `deny, rights ${JSON.stringify(rights)}`);
    }
    for (const sid of ['', 'Users', 7]) {
      assert.strictEqual(aclProblem('x', base([{sid, rights: 1179817, type: 'Allow', inheritOnly: false}])), 'x has an access rule that could not be read', `sid ${JSON.stringify(sid)}`);
    }
    // (a type other than Allow or Deny is refused, inherit-only or not)
    assert.strictEqual(aclProblem('x', base([{sid: USERS, rights: 2, type: 'AllowCallback', inheritOnly: true}])), 'x has an access rule of type AllowCallback');
    // (an inherit-only Allow is still skipped: it is no grant on the object itself)
    assert.strictEqual(aclProblem('x', base([{sid: USERS, rights: 2, type: 'Allow', inheritOnly: true}])), null);
    // (the reader: not said, or the other one than the kind expected, is refused)
    for (const reader of [undefined, null, '', 'Directory']) {
      const a = base([]);
      if (reader === undefined) delete a.reader; else a.reader = reader;
      assert.strictEqual(aclProblem('x', a), 'x\'s access list could not be read', `reader ${JSON.stringify(reader)}`);
    }
    assert.strictEqual(aclProblem('the file', Object.assign(base([]), {reader: 'directory'})), 'the file was read as a folder, not as the file it should be');
    assert.strictEqual(aclProblem('its directory', base([]), {directory: true}), 'its directory was read as a file, not as the folder it should be');
    assert.strictEqual(aclProblem('its directory', Object.assign(base([]), {reader: 'directory'}), {directory: true}), null);
    // (-1, every right, as .NET gives a NULL DACL's stand-in rule, stays a grant; one rule given as an object is that rule)
    assert.strictEqual(aclProblem('x', base([{sid: USERS, rights: -1, type: 'Allow', inheritOnly: false}])), 'x is writable by S-1-5-32-545');
    assert.strictEqual(aclProblem('x', {owner: ADMINS, otherAces: false, reader: 'file', rules: {sid: USERS, rights: 2, type: 'Allow', inheritOnly: false}}), 'x is writable by S-1-5-32-545');
  });

  // (a stubbed reading as ACL_FN gives it: each with the reader its kind takes, unless the case says one)
  const stamp = (a, reader) => (a != null && typeof a === 'object' && !('reader' in a) ? Object.assign({reader}, a) : a);
  const stamped = (acl) => (acl == null ? acl : {dir: stamp(acl.dir, 'directory'), file: stamp(acl.file, 'file')});

  it('Windows: owner and every write grant by well-known SID; anything else fails closed', () => {
    const win = (acl, entries = {}) => readCeiling({platform: 'win32', programData: 'C:\\ProgramData',
      fs: fakeFs(Object.assign({'C:\\ProgramData\\countinghouse': {dir: true}, 'C:\\ProgramData\\countinghouse\\ceiling.json': {text: GOOD}}, entries)), acl: () => stamped(acl)});
    const ok = {owner: ADMINS, otherAces: false, rules: [{sid: ADMINS, rights: 2032127, type: 'Allow', inheritOnly: false}, {sid: SYSTEM, rights: 2032127, type: 'Allow', inheritOnly: false},
      {sid: USERS, rights: 1179817, type: 'Allow', inheritOnly: false}]};   // Users: ReadAndExecute
    assert.strictEqual(win({dir: ok, file: ok}).state, 'trusted');
    const usersWrite = {owner: ADMINS, otherAces: false, rules: ok.rules.concat([{sid: USERS, rights: 2, type: 'Allow', inheritOnly: false}])};
    assert.match(win({dir: usersWrite, file: ok}).problem, /its directory is writable by S-1-5-32-545/);
    assert.match(win({dir: ok, file: {owner: 'S-1-5-21-1-2-3-1001', otherAces: false, rules: ok.rules}}).problem, /the file is owned by S-1-5-21/);
    // an access rule other than a plain allow or deny (not wholly among the listed rules), or no word on one, fails closed
    assert.match(win({dir: ok, file: Object.assign({}, ok, {otherAces: true})}).problem, /the file has an access rule other than a plain allow or deny/);
    assert.match(win({dir: {owner: ADMINS, rules: ok.rules}, file: ok}).problem, /its directory has an access rule other than a plain allow or deny, or its rules could not all be read/);
    // an inherit-only grant does not apply to the object; a deny only restricts
    assert.strictEqual(win({dir: {owner: ADMINS, otherAces: false, rules: ok.rules.concat([{sid: USERS, rights: 2, type: 'Allow', inheritOnly: true}, {sid: USERS, rights: 2, type: 'Deny', inheritOnly: false}])}, file: ok}).state, 'trusted');
    assert.match(win(null).problem, /access list could not be read/);
    // (no access list at all, as on a FAT32 or exFAT drive: said plainly)
    assert.strictEqual(aclProblem('the file', {owner: ADMINS, otherAces: true, noDacl: true, reader: 'file', rules: []}), 'the file has no access list (as on a FAT32 or exFAT drive)');
    assert.strictEqual(aclProblem('its directory', {owner: '', otherAces: true, noDacl: true, reader: 'directory', rules: []}, {directory: true}), 'its directory has no access list (as on a FAT32 or exFAT drive)', 'whoever it names as owner');
    assert.match(readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: fakeFs({'C:\\ProgramData\\countinghouse': {dir: true}, 'C:\\ProgramData\\countinghouse\\ceiling.json': {text: GOOD}}),
      acl: () => { const e = new Error('spawn powershell.exe ENOENT'); e.code = 'ENOENT'; throw e; }}).problem, /access list could not be read \(ENOENT\)/);
    assert.match(win({dir: ok, file: ok}, {'C:\\ProgramData\\countinghouse\\ceiling.json': {link: true}}).problem, /symbolic link/);
    assert.match(aclProblem('x', {owner: ADMINS, otherAces: false, reader: 'file', rules: [{sid: USERS, rights: 'many', type: 'Allow'}]}), /could not be read/);
    // no file, in a directory a user owns: fails closed
    const userDir = {owner: 'S-1-5-21-1-2-3-1001', otherAces: false, rules: ok.rules};
    assert.match(readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: fakeFs({'C:\\ProgramData\\countinghouse': {dir: true}}), acl: () => stamped({dir: userDir, file: userDir})}).problem,
      /its directory is owned by S-1-5-21-1-2-3-1001, not Administrators, SYSTEM or TrustedInstaller/);
  });

  it('Windows: the PowerShell it runs names no cmdlet (a lookup rebuilds the module cache, and would load module code)', () => {
    const {ACL_SCRIPT, PROGRAMDATA_SCRIPT} = require('../../lib/settings-ceiling');
    for (const script of [ACL_SCRIPT, PROGRAMDATA_SCRIPT]) {
      // a Verb-Noun outside quotes (the JSON's own text is quoted)
      const code = script.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
      assert.doesNotMatch(code, /\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b/, code);
      assert.doesNotMatch(code, /\bImport-Module\b|\bGet-Acl\b|ConvertTo-Json/i);
    }
  });

  it('Windows: PowerShell is started from the Windows directory, which must be a drive path', () => {
    const {windowsDir} = require('../../lib/settings-ceiling');
    const saved = {SystemRoot: process.env.SystemRoot, windir: process.env.windir};
    try {
      process.env.SystemRoot = 'C:\\Windows\\';
      assert.strictEqual(windowsDir(), 'C:\\Windows');
      process.env.SystemRoot = '.\\here';
      assert.throws(() => windowsDir(), /SystemRoot is not a drive path/);
      delete process.env.SystemRoot; delete process.env.windir;
      assert.strictEqual(windowsDir(), 'C:\\Windows');
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  // Under --hardened (Node's permission model) the server may not even look
  // at the ceiling's path: it can't be trusted, and says it is --hardened
  // that keeps it from reading it, not the file. EACCES from the OS, or
  // ERR_ACCESS_DENIED outside the permission model, keeps the file's words.
  it('under --hardened the ceiling can\'t be read: untrusted, marked hardened; any other refusal keeps the file\'s words', () => {
    const denied = (code) => Object.assign(fakeFs(ROOTDIRS), {lstatSync: () => { const e = new Error(code); e.code = code; throw e; }});
    const hard = readCeiling({platform: 'linux', fs: denied('ERR_ACCESS_DENIED'), permission: true});
    assert.deepStrictEqual(hard, {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true});
    // (a refusal after the first look -- a directory above it, its real path, the open -- is --hardened's too, where a
    // grant covers the file but not all above it)
    const later = (code) => Object.assign(fakeFs(Object.assign({}, ROOTDIRS, {'/etc/countinghouse/ceiling.json': {uid: 0, mode: 0o644, text: GOOD}})),
      {realpathSync: {native: () => { const e = new Error(code); e.code = code; throw e; }}});
    assert.deepStrictEqual(readCeiling({platform: 'linux', fs: later('ERR_ACCESS_DENIED'), permission: true}),
      {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true});
    assert.deepStrictEqual(readCeiling({platform: 'linux', fs: later('EACCES'), permission: true}),
      {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'it cannot be examined (EACCES)'});
    // (Windows: the access list is read by PowerShell, which --hardened refuses to start)
    const winFs = fakeFs({'C:\\ProgramData\\countinghouse': {dir: true}, 'C:\\ProgramData\\countinghouse\\ceiling.json': {text: GOOD}});
    const refusedAcl = (code) => () => { const e = new Error(code); e.code = code; throw e; };
    assert.deepStrictEqual(readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: winFs, acl: refusedAcl('ERR_ACCESS_DENIED'), permission: true}),
      {state: 'untrusted', file: 'C:\\ProgramData\\countinghouse\\ceiling.json', problem: 'its access list could not be read under --hardened (ERR_ACCESS_DENIED)', hardened: true});
    assert.match(readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: winFs, acl: refusedAcl('ERR_ACCESS_DENIED'), permission: false}).problem,
      /^its access list could not be read \(ERR_ACCESS_DENIED\)$/);
    // (no file: its directory is looked at -- an ordinary user could have made
    // it -- and that look, or on Windows the directory's access list, can be
    // refused by --hardened too, where a grant covers the file but not the
    // directory; outside the permission model the directory's words stay)
    const noFileDirDenied = (code) => Object.assign(fakeFs(ROOTDIRS), {lstatSync: (p) => {
      const e = new Error(code); e.code = p === '/etc/countinghouse/ceiling.json' ? 'ENOENT' : code; throw e;
    }});
    const dirHard = readCeiling({platform: 'linux', fs: noFileDirDenied('ERR_ACCESS_DENIED'), permission: true});
    assert.deepStrictEqual(dirHard,
      {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'its directory cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true});
    assert.strictEqual(untrustedRefusal(dirHard).code, 'SETTING_CEILING_HARDENED');
    const dirPlain = readCeiling({platform: 'linux', fs: noFileDirDenied('ERR_ACCESS_DENIED'), permission: false});
    assert.deepStrictEqual(dirPlain,
      {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'its directory cannot be examined (ERR_ACCESS_DENIED)'});
    assert.strictEqual(untrustedRefusal(dirPlain).code, 'SETTING_CEILING_UNTRUSTED');
    const winNoFile = fakeFs({'C:\\ProgramData\\countinghouse': {dir: true}});
    const winDirHard = readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: winNoFile, acl: refusedAcl('ERR_ACCESS_DENIED'), permission: true});
    assert.deepStrictEqual(winDirHard,
      {state: 'untrusted', file: 'C:\\ProgramData\\countinghouse\\ceiling.json', problem: 'its directory\'s access list could not be read under --hardened (ERR_ACCESS_DENIED)', hardened: true});
    assert.strictEqual(untrustedRefusal(winDirHard).code, 'SETTING_CEILING_HARDENED');
    const winDirPlain = readCeiling({platform: 'win32', programData: 'C:\\ProgramData', fs: winNoFile, acl: refusedAcl('ERR_ACCESS_DENIED'), permission: false});
    assert.deepStrictEqual(winDirPlain,
      {state: 'untrusted', file: 'C:\\ProgramData\\countinghouse\\ceiling.json', problem: 'its directory\'s access list could not be read (ERR_ACCESS_DENIED)'});
    assert.strictEqual(untrustedRefusal(winDirPlain).code, 'SETTING_CEILING_UNTRUSTED');
    for (const [code, permission] of [['EACCES', true], ['EACCES', false], ['ERR_ACCESS_DENIED', false]]) {
      const r = readCeiling({platform: 'linux', fs: denied(code), permission});
      assert.deepStrictEqual(r, {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: `it cannot be examined (${code}); it and its directory must be readable by every user`}, `${code} ${permission}`);
    }
  });

  // node under --permission, reading only the checkout, running code -> its stdout
  const execNode = (root, code) => require('child_process').execFileSync(process.execPath, ['--permission', `--allow-fs-read=${root}`, '-e', code],
    {cwd: root, encoding: 'utf8', timeout: 20000});
  it('the real reader under --permission with no grant for the ceiling\'s path: hardened', function() {
    this.timeout(30000);
    const root = path.join(__dirname, '..', '..');
    const out = execNode(root, "process.stdout.write(JSON.stringify(require('./lib/settings-ceiling').readCeiling()))");
    const r = JSON.parse(out);
    assert.strictEqual(r.state, 'untrusted', out);
    assert.strictEqual(r.hardened, true, out);
    // (Windows' path: finding ProgramData starts PowerShell, refused under --permission too, so said as --hardened's;
    // run here as win32 on every OS: the refusal comes before any PowerShell would)
    const win = execNode(root, "process.stdout.write(JSON.stringify(require('./lib/settings-ceiling').readCeiling({platform: 'win32'})))");
    assert.deepStrictEqual(JSON.parse(win), {state: 'untrusted', file: '%ProgramData%\\countinghouse\\ceiling.json',
      problem: 'ProgramData could not be found under --hardened (ERR_ACCESS_DENIED)', hardened: true}, win);
  });

  it('the real reader, on this OS: a file this test wrote is not trusted, and says why', function() {
    this.timeout(30000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ceiling-'));
    const file = path.join(dir, 'ceiling.json');
    fs.writeFileSync(file, GOOD);
    try {
      const r = readCeiling({file});
      if (process.getuid != null && process.getuid() === 0) return;   // root writes a root-owned file
      assert.strictEqual(r.state, 'untrusted', JSON.stringify(r));
      // (Windows: an owner or writer refused, or PowerShell failing -- "could not be read (<code>)"; never a reading refused by
      // its shape, which a real reading of a file this test wrote must not be)
      assert.match(r.problem, process.platform === 'win32' ? /owned by|writable by|its access list could not be read \(/ : /not owned by root|writable/);
      // no file in a directory this user made: untrusted (the user could remove an operator's file); no directory: none
      assert.strictEqual(readCeiling({file: path.join(dir, 'missing.json')}).state, 'untrusted');
      assert.deepStrictEqual(readCeiling({file: path.join(dir, 'nope', 'missing.json')}), {state: 'none'});
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  // (Windows: a folder an operator made, owned by Administrators and written only by them and SYSTEM, holding no ceiling
  // file yet: none, by the real reader. Taking ownership needs an elevated runner, as CI's is; elsewhere it is skipped)
  (process.platform === 'win32' ? it : it.skip)('Windows: an operator-made folder with no ceiling file yet is none', function() {
    this.timeout(30000);
    const icacls = (p, args) => require('child_process').execFileSync(path.win32.join(require('../../lib/settings-ceiling').windowsDir(), 'System32', 'icacls.exe'), [p, ...args], {windowsHide: true});
    const winAcl = require('../../lib/win-acl');
    const SYSTEM_SID = 'S-1-5-18';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ceiling-op-'));
    // (the runner's own account: on CI the built-in Administrator, S-1-5-21-...-500, an account and not the group)
    const me = winAcl.fileAcl(dir).user;
    try {
      try {
        icacls(dir, ['/setowner', `*${ADMINS}`]);
      } catch (e) {
        // (not elevated: an ordinary user can't give a folder to Administrators. Said, so a skip is never read as a pass)
        console.log(`    SKIPPED (stdio 17, operator-made folder): ownership could not be given to Administrators, not elevated? (${e && e.message ? String(e.message).split('\n')[0] : e})`);
        this.skip();
      }
      // (exactly as an operator's: nothing inherited, Administrators and SYSTEM only -- the account that made it removed,
      // one /remove a call)
      icacls(dir, ['/inheritance:r', '/grant:r', `*${ADMINS}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`]);
      if (me !== ADMINS && me !== SYSTEM_SID) icacls(dir, ['/remove:g', `*${me}`]);
      // (read back first: the folder is what the test says it is)
      const back = winAcl.fileAcl(dir);
      assert.strictEqual(back.owner, ADMINS, JSON.stringify(back));
      assert.deepStrictEqual([...new Set(back.rules.map((r) => r.sid))].sort(), [ADMINS, SYSTEM_SID].sort(), JSON.stringify(back));
      assert.deepStrictEqual(readCeiling({file: path.join(dir, 'ceiling.json')}), {state: 'none'});
    } finally {
      // (this account given the folder back, so it can be removed: best effort)
      try { icacls(dir, ['/grant', `*${me}:(OI)(CI)F`]); } catch (e) { /* removed below as Administrators may */ }
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  // --hardened: the parent's read, handed to the relaunched server on fd 3
  // (handOver, carried as JSON), is the server's read (fromHandOver): a
  // trusted ceiling as its file's text again (format), parsed by parse as a
  // file is. Anything else there fails closed.
  describe('the hand-over to --hardened\'s relaunched server', () => {
    const F = '/etc/countinghouse/ceiling.json';
    const carried = (c) => fromHandOver(JSON.parse(JSON.stringify(handOver(c))), 'linux');
    const ceilingOf = (obj) => {
      const r = parse(JSON.stringify(Object.assign({version: 1}, obj)));
      assert.strictEqual(r.problem, undefined, r.problem);
      return r.ceiling;
    };
    const CEILINGS = [{}, {requestTimeout: 7000, maxOutputBytes: 4194304}, {forbid: ['moduleSandbox', 'autoUpgrade']}, {modules: []},
      {modules: ['@acme/weather-tool', 'plain']}, {conversation: false}, {moduleSettings: {}}, {moduleSettings: {conversation: false}},
      {moduleSettings: {'@acme/weather-tool.units': {fixed: 'metric'}, '@acme/weather-tool.maxResults': {fixed: 30},
        'plain.tool.share': {fixed: false}, 'plain.tool.label': {fixed: ''}, 'repo.token': {confirm: true}, 'repo.path': {conversation: false}}}];

    it('format: parse of it gives the same ceiling back', () => {
      for (const obj of CEILINGS) assert.deepStrictEqual(ceilingOf(JSON.parse(format(ceilingOf(obj)))), ceilingOf(obj), JSON.stringify(obj));
    });

    it('the server\'s read equals the parent\'s: none, trusted, untrusted, unreadable', () => {
      assert.deepStrictEqual(carried({state: 'none'}), {state: 'none'});
      for (const obj of CEILINGS) {
        const c = {state: 'trusted', file: F, ceiling: ceilingOf(obj)};
        assert.deepStrictEqual(carried(c), c, JSON.stringify(obj));
      }
      const untrusted = {state: 'untrusted', file: F, problem: 'the file is not owned by root'};
      assert.deepStrictEqual(carried(untrusted), untrusted);
      assert.deepStrictEqual(carried({state: 'unreadable', file: null, problem: 'EACCES'}), {state: 'unreadable', file: null, problem: 'EACCES'});
      // (said as the parent's, never as --hardened's: the parent could look)
      assert.strictEqual(untrustedRefusal(carried(untrusted)).code, 'SETTING_CEILING_UNTRUSTED');
    });

    it('no ceiling handed, or anything else there: one the server can\'t read under --hardened; text that is not a ceiling: untrusted, never none', () => {
      for (const h of [undefined, null, [], 'none', 7, {}, {state: 'none', extra: 1}, {state: 'trusted', file: F}, {state: 'trusted', text: '{"version":1}'},
        {state: 'untrusted', file: F}, {state: 'untrusted', file: 7, problem: 'x'}, {state: 'shared'}]) {
        const c = fromHandOver(h, 'linux');
        assert.deepStrictEqual(c, {state: 'untrusted', file: F, problem: 'the relaunching process handed the server no ceiling', hardened: true}, JSON.stringify(h));
        assert.strictEqual(untrustedRefusal(c).code, 'SETTING_CEILING_HARDENED');
      }
      assert.strictEqual(fromHandOver(undefined, 'win32').file, '%ProgramData%\\countinghouse\\ceiling.json');
      for (const [text, problem] of [['not json', 'it is not JSON'], ['{"version":2}', 'it is not a version 1 ceiling'],
        ['{"version":1,"packs":[]}', 'it holds "packs", which is no longer read: list each module under "modules"']]) {
        assert.deepStrictEqual(fromHandOver({state: 'trusted', file: F, text}, 'linux'), {state: 'untrusted', file: F, problem}, text);
      }
      assert.strictEqual(fromHandOver({state: 'untrusted', file: F, problem: 'x'.repeat(300)}, 'linux').problem.length, 200);
    });

    it('a process that took no hand-over reads the ceiling itself', () => {
      assert.strictEqual(require('../../lib/hardened-realpaths').received(), false);
      // (a file that isn't there, read here: no ceiling, never the hand-over's
      // "handed the server no ceiling")
      assert.deepStrictEqual(readCeiling({file: path.join(os.tmpdir(), 'ch-no-such-dir', 'ceiling.json')}), {state: 'none'});
    });
  });
});
