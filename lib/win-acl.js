'use strict';
// Windows access control by well-known SID, read and set with the PowerShell
// in the Windows directory (no localized names, no icacls text). Shared by
// the operator's ceiling (lib/settings-ceiling.js) and the identity secret
// (lib/identity.js), where POSIX has mode bits and Windows has none (every
// file reports 0666 there).
//
// PowerShell is started by its absolute path under the Windows directory,
// never by name (Windows looks in the current directory first, where an
// agent could have put a powershell.exe), with its working directory there
// and a minimal environment: no PSModulePath, no profile; the security
// module is imported from beside that powershell.exe. Every caller fails
// closed on a throw.
const path = require('path');
const {execFileSync, execFile} = require('child_process');

const DRIVE_PATH = /^[A-Za-z]:\\[^"<>|?*\r\n]*$/;
const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';

// The process's SystemRoot (the user's own environment: spec #169 section 3),
// which a caller may check against the Windows known folder.
function windowsDir() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  if (!DRIVE_PATH.test(root)) throw new Error(`SystemRoot is not a drive path (${String(root).slice(0, 80)})`);
  return root.replace(/\\+$/, '');
}

// input: what the script reads from stdin ([Console]::In), never a variable
// or an argument (a secret is never in another process's environment or
// command line). Throws; e.code ETIMEDOUT when it took over 10 s.
// The one PowerShell launch, sync or not: [exe, args, options]
function powershellRun(script, extraEnv) {
  const root = windowsDir();
  const system32 = path.win32.join(root, 'System32');
  return [path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {cwd: system32, env: Object.assign({SystemRoot: root, windir: root}, extraEnv), timeout: 10000, encoding: 'utf8', windowsHide: true}];
}
function runPowershell(script, extraEnv = {}, input = '') {
  const [exe, args, opts] = powershellRun(script, extraEnv);
  return execFileSync(exe, args, Object.assign(opts, {input: input}));
}

// runPowershell off the main thread: the same run, as a child the event loop
// waits on (a held-back list's read, lib/held-back.js), its stdin closed at
// once as runPowershell's input closes it -> Promise of its stdout; rejects
// as runPowershell throws (e.code ETIMEDOUT past 10 s).
function runPowershellAsync(script, extraEnv = {}) {
  const [exe, args, opts] = powershellRun(script, extraEnv);
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, opts, (err, stdout) => {
      if (err != null) return reject(err.killed === true ? Object.assign(new Error('PowerShell took over 10 s'), {code: 'ETIMEDOUT'}) : err);
      return resolve(stdout);
    });
    if (child.stdin != null) child.stdin.end();
  });
}

// Pure .NET, and no cmdlet from a module (Get-Acl, ConvertTo-Json,
// Join-Path, New-Object ...): calling one makes PowerShell look commands up,
// which without the caller's PSModuleAnalysisCachePath rebuilds its module
// analysis cache, some 20 s a call on the CI runner, and would load code
// from whatever module path it has. test/stdio/17 and test/auth/51 check
// none is named. The JSON is built by hand: a SID, a rights number and
// Allow or Deny hold no quote.
const PRELUDE = [
  "$ErrorActionPreference = 'Stop'",
  '$sid = [System.Security.Principal.SecurityIdentifier]',
  '$inheritOnly = [System.Security.AccessControl.PropagationFlags]::InheritOnly',
  '$inheritNone = [System.Security.AccessControl.InheritanceFlags]::None'
];
// A $p's ACL as JSON: {"owner", "otherAces", "noDacl", "reader", "rules": [{sid, rights, type, inheritOnly, inherits}]}, as
// ch-local's lib/win-acl.js reads it (the same rule, pinned by the shared vectors, test/fixtures/win-acl-vectors.json):
// noDacl, no DACL at all (a NULL DACL, as FAT32 and exFAT report); inherits, OI or CI set (the rule flows into what is made
// in a folder), as the shim reads an ACE; reader, "directory" or "file": which reader ran, picked by Directory.Exists apart
// from what the caller takes the path for (privateProblem refuses the other one: readerMismatch). Inherited rules are
// included: they are evaluated like any other.
const ACL_FN = [
  'function A($p) {',
  "  if ([System.IO.Directory]::Exists($p)) { $k = 'directory'; $a = [System.IO.Directory]::GetAccessControl($p) } else { $k = 'file'; $a = [System.IO.File]::GetAccessControl($p) }",
  '  $r = @()',
  '  foreach ($x in $a.GetAccessRules($true, $true, $sid)) {',
  '    $io = (($x.PropagationFlags -band $inheritOnly) -ne 0)',
  '    $inh = ($x.InheritanceFlags -ne $inheritNone)',
  "    $r += ('{\"sid\":\"' + $x.IdentityReference.Value + '\",\"rights\":' + [int64]$x.FileSystemRights + ',\"type\":\"' + [string]$x.AccessControlType + '\",\"inheritOnly\":' + ([string]$io).ToLower() + ',\"inherits\":' + ([string]$inh).ToLower() + '}')",
  '  }',
  '  $o = $a.GetOwner($sid)',
  "  $ov = ''",
  '  if ($o -ne $null) { $ov = $o.Value }',
  // Only plain allow (A) and deny (D) ACEs are understood: any other type
  // (OA, XA, ZA, XU, the object and callback types) is not, or not wholly,
  // among GetAccessRules' rules. Seen in the SDDL, given as a flag (the SDDL
  // itself, which may quote, is not).
  "  $sddl = $a.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access)",
  '  $other = $false',
  "  foreach ($t in [regex]::Matches($sddl, '\\(([A-Z]+);')) { if ($t.Groups[1].Value -ne 'A' -and $t.Groups[1].Value -ne 'D') { $other = $true } }",
  // (a NULL DACL -- no DACL at all, everyone every right -- is no plain allow or deny either: said so, as the shim says
  // it, never left to the rule .NET synthesizes for one. Windows PowerShell's .NET gives a NULL DACL's Access SDDL as empty,
  // with no D: section: an Access SDDL without one is not understood; NO_ACCESS_CONTROL for a .NET that writes it out.
  // noDacl says it apart, so a caller can say it plainly)
  // (anchored: the DACL itself, never text inside a conditional ACE's expression)
  "  $nodacl = ($sddl -notmatch '^D:' -or $sddl -match '^D:[A-Z]*NO_ACCESS_CONTROL')",
  '  if ($nodacl) { $other = $true }',
  "  '{\"owner\":\"' + $ov + '\",\"otherAces\":' + ([string]$other).ToLower() + ',\"noDacl\":' + ([string]$nodacl).ToLower() + ',\"reader\":\"' + $k + '\",\"rules\":[' + ($r -join ',') + ']}'",
  '}'
];

// file -> {user: the current user's SID, owner, rules}; throws on any failure.
const FILE_ACL_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  "(A $env:CH_ACL_FILE).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"')"
]).join('\n');
function fileAcl(file) {
  // absolute: PowerShell's working directory is System32
  return JSON.parse(runPowershell(FILE_ACL_SCRIPT, {CH_ACL_FILE: path.resolve(file)}));
}
// fileAcl off the main thread -> Promise of the same
async function fileAclAsync(file) {
  return JSON.parse(await runPowershellAsync(FILE_ACL_SCRIPT, {CH_ACL_FILE: path.resolve(file)}));
}

// Several paths' ACLs in one PowerShell run (each run costs 1 to 10 s on a
// CI runner): files -> [{user, owner, otherAces, rules}], in order. The paths
// go in one variable, a newline between each (DRIVE_PATH has none, nor does
// path.resolve give one). Throws on any failure.
const FILE_ACLS_SCRIPT = PRELUDE.concat(ACL_FN, [
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$out = @()',
  "foreach ($f in ($env:CH_ACL_FILES -split \"`n\")) { $out += (A $f).Replace('{\"owner\"', '{\"user\":\"' + $u + '\",\"owner\"') }",
  "'[' + ($out -join ',') + ']'"
]).join('\n');
function fileAcls(files) {
  const list = files.map((f) => path.resolve(f));
  if (list.length === 0 || list.some((f) => /[\r\n]/.test(f))) throw new Error('fileAcls takes one or more paths, none with a line break');
  const acls = JSON.parse(runPowershell(FILE_ACLS_SCRIPT, {CH_ACL_FILES: list.join('\n')}));
  if (!Array.isArray(acls) || acls.length !== list.length) throw new Error('fileAcls: not one ACL per path');
  return acls;
}

// Gives file a protected DACL (nothing inherited): full control for the
// current user and SYSTEM, no one else. Only the DACL is written (a fresh
// FileSecurity), so no privilege to set an owner is needed. Throws on any
// failure.
// Creates file (which must not exist) with data from stdin, its DACL set in
// the same call that creates it: protected (nothing inherited), full control
// for the current user and SYSTEM, no one else. There is no instant at which
// it exists with the directory's inherited DACL, and FileShare.None lets no
// other handle open while it is written; CreateNew fails on a name that
// exists (one planted ahead, a link). Throws.
const CREATE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$a = [System.Security.AccessControl.FileSecurity]::new()',
  '$a.SetAccessRuleProtection($true, $false)',
  '$full = [System.Security.AccessControl.FileSystemRights]::FullControl',
  '$allow = [System.Security.AccessControl.AccessControlType]::Allow',
  '$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($u, $full, $allow))',
  `$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('${SYSTEM}'), $full, $allow))`,
  '$bytes = [System.Text.Encoding]::ASCII.GetBytes([Console]::In.ReadToEnd())',
  '$fs = [System.IO.FileStream]::new($env:CH_ACL_FILE, [System.IO.FileMode]::CreateNew, [System.Security.AccessControl.FileSystemRights]::Write, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::None, $a)',
  'try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush() } finally { $fs.Dispose() }'
].join('\n');
function createPrivate(file, data) {
  runPowershell(CREATE_SCRIPT, {CH_ACL_FILE: path.resolve(file)}, data);
}

// Rights a rule may grant someone other than the file's people without
// letting them read or change it: Synchronize, ReadPermissions,
// ReadAttributes.
const HARMLESS = (0x100000 | 0x20000 | 0x80) >>> 0;
// CREATOR OWNER only (never CREATOR GROUP, S-1-3-1)
const CREATORS = new Set(['S-1-3-0']);
// A SID as Windows writes one (S-1-<authority>-<sub>...): the user, an owner and each rule's must be one
const SID_TEXT = /^S-1-[0-9]+(-[0-9]+)+$/;

// A secret's ACL (fileAcl) -> a problem, or null. Owned by the current user,
// Administrators or SYSTEM; no allow rule grants anyone else more than
// HARMLESS; anything unrecognised fails closed. directory: the ACL is a
// directory's, whose inherit-only allow rules are not skipped: they flow into
// the files made there, so one granting anyone else more than HARMLESS fails.
// CREATOR OWNER's inherit-only rule is admitted: it grants nothing by
// itself, only to whoever makes a child there, which no one else can under a
// private DACL, and Windows profiles carry it. CREATOR GROUP's is not: it
// becomes a grant to the creator's primary group (None, every local user;
// or Domain Users).
// A rule's rights as the reader gives them: a 32-bit mask, as a whole number, negative included (-1, every right, is how
// .NET gives a NULL DACL's stand-in rule); anything else (a fraction, past 32 bits, null, a string) is a rule not read,
// never read as no rights by >>> 0
const rightsRead = (v) => Number.isInteger(v) && v >= -(2 ** 31) && v <= 2 ** 32 - 1;
// A rule that can't be read: none, its SID not one, its type not a string, or its rights not read
const ruleUnread = (r) => r == null || typeof(r.sid) !== 'string' || !SID_TEXT.test(r.sid) || typeof(r.type) !== 'string' || !rightsRead(r.rights);

// what's, or "its" for a caller that names the path "it" (the home's checks: never "it's", it is)
const possessive = (what) => (what === 'it' ? 'its' : `${what}'s`);
function privateProblem(what, acl, {directory = false} = {}) {
  if (acl == null || typeof(acl) !== 'object' || typeof(acl.owner) !== 'string' || typeof(acl.user) !== 'string' || !SID_TEXT.test(acl.user)) return `${possessive(what)} access list could not be read`;
  if (acl.reader !== 'directory' && acl.reader !== 'file') return `${possessive(what)} access list could not be read`;
  if (readerMismatch(acl, directory)) return directory ? `${what} was read as a file, not as the folder it should be` : `${what} was read as a folder, not as the file it should be`;
  if (acl.otherAces !== false) return `${what} has an access rule other than a plain allow or deny, or its rules could not all be read`;
  // (no DACL at all refused by itself, never left to otherAces: the reader sets both together today, but a reading with
  // noDacl and clean rules is still no access list)
  if (acl.noDacl === true) return `${what} has no access list (as on a FAT32 or exFAT drive)`;
  const own = new Set([acl.user, SYSTEM, ADMINISTRATORS]);
  if (!own.has(acl.owner)) return `${what} is owned by ${acl.owner}, not this user, Administrators or SYSTEM`;
  // (fail closed on a malformed reading, as the shim's typed reader can't give one: rules not given is an ACL not read, a
  // rule must be read (its SID one, its rights a 32-bit whole number: null, '' or 0.5 would read as 0), and a rule of a
  // type other than Allow or Deny is refused whether or not it is inherit-only; the user must be a SID)
  if (acl.rules == null) return `${possessive(what)} access list could not be read`;
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
  for (const r of rules) {
    if (ruleUnread(r)) return `${what} has an access rule that could not be read`;
    if (r.type === 'Deny') continue;
    if (r.type !== 'Allow') return `${what} has an access rule of type ${r.type}`;
    if (r.inheritOnly === true) {
      // (inheriting into nothing -- IO without OI or CI -- is inert, as the
      // shim reads it; only a reader's plain false says so: inherits missing
      // or anything else is taken as inheriting, fail closed)
      if (r.inherits === false) continue;
      if (!directory || CREATORS.has(r.sid)) continue;
      if (!own.has(r.sid) && ((Number(r.rights) >>> 0) & ~HARMLESS) !== 0) return `${what} has an inherit-only rule for ${r.sid}, which the files made in it would take`;
      continue;
    }
    if (!own.has(r.sid) && ((Number(r.rights) >>> 0) & ~HARMLESS) !== 0) return `${what} is accessible by ${r.sid}`;
  }
  return null;
}

// Whether acl was read by the other reader than the one `directory` names: the directory reader for a file, or the file
// reader for a folder. The one test of it: privateProblem refuses it, fixHint gives no lines for it, and a caller with advice
// to give says to move it aside, as for a folder another account could change. (A reader not said is no mismatch here:
// privateProblem refuses it as unreadable.)
// A file (or a folder: directory) privateProblem refuses that has no DACL at all (a NULL DACL, as FAT32 and exFAT report; the reader says noDacl), said
// plainly, or null: the same reader as the caller takes the path for (a mismatch is said as one). Its callers end it as
// they end privateProblem's line.
function noAccessList(what, acl, {directory = false} = {}) {
  if (acl == null || typeof(acl) !== 'object' || acl.noDacl !== true || readerMismatch(acl, directory)) return null;
  // (a folder's form says what is in it)
  return `${what} has no access list (as on a FAT32 or exFAT drive), so anyone could read or change ${directory ? 'what\'s in it' : 'it'}`;
}

function readerMismatch(acl, directory = false) {
  if (acl == null || typeof(acl) !== 'object' || (acl.reader !== 'directory' && acl.reader !== 'file')) return false;
  return (acl.reader === 'directory') !== Boolean(directory);
}

// The commands that make file private as privateProblem wants it, by SID (no names: they are localized, and a user name
// is never printed), as ch-local's fixHint gives them: nothing inherited, this user and SYSTEM, each other SID a rule
// names purged, one PowerShell line each (one icacls call with several /remove switches processes nothing, with no
// error), and the user made the owner. One per line, for PowerShell; each path and grant single-quoted (an unquoted
// (OI) is a command to run there).
const psQuote = (s) => `'${String(s).replace(/['\u2018-\u201b]/g, '$&$&')}'`;
function fixHint(file, acl, {directory = false} = {}) {
  // (none for an ACL read by the other reader, one whose reader isn't said or whose rules weren't given, which privateProblem
  // refuses as unreadable, or one with no DACL at all: lines can't put a DACL on a volume that has none, and would secure what
  // may not be this user's; the bare refusal is the honest answer there)
  if (acl == null || typeof(acl) !== 'object' || readerMismatch(acl, directory) || (acl.reader !== 'directory' && acl.reader !== 'file') || acl.rules == null || acl.noDacl === true) return null;
  // (nor for a user or a rule privateProblem can't read: lines from them would name no one, or the wrong one)
  if (typeof(acl.user) !== 'string' || !SID_TEXT.test(acl.user) || (Array.isArray(acl.rules) ? acl.rules : [acl.rules]).some(ruleUnread)) return null;
  const user = acl.user;
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
  const others = [...new Set(rules.map((r) => r && r.sid).filter((s) => typeof(s) === 'string' && s !== user && s !== SYSTEM))];
  const f = directory ? '(OI)(CI)F' : 'F';
  const p = psQuote(file);
  return [`icacls ${p} /inheritance:r /grant:r '*${user}:${f}' '*${SYSTEM}:${f}'`,
    ...others.map((s) => `  $i = Get-Item -LiteralPath ${p} -Force; $a = $i.GetAccessControl('Access'); $a.PurgeAccessRules([System.Security.Principal.SecurityIdentifier]'${s}'); $i.SetAccessControl($a)`),
    `  icacls ${p} /setowner *${user}`].join('\n');
}

// What a private-file refusal on Windows ends with, after "<problem>; <what> must be readable by this user only": the fix
// lines, or nothing when there are none (fixHint). kind, the refusal's (private-file aclKind): when others may have
// written the file, or another account owns it, a sentence before the lines says someone may already have read or
// changed it, in the words that fit fileKind ('content': a file whose content can be checked; 'secret': one that can't,
// to be made anew; 'keys': the auth file, checked and its API keys replaced). When the reading has a rule other than a plain allow or deny, a sentence after the lines says
// they leave it in place.
const ALREADY = {
  content: 'Someone else may already have read or changed it: check its content before you make it private.',
  secret: 'Someone else may already have read or changed it: make a new one.',
  keys: 'Someone else may already have read or changed it: check its content, and replace the API keys in it, before you make it private.'
};
// (others may only read it: what they may already have read, and what to do, before the lines)
const READ_ALREADY = {
  content: 'Someone else may already have read it.',
  secret: 'Someone else may already have read it: make a new one.',
  keys: 'Someone else may already have read it: replace the API keys in it once you make it private.'
};
const NOT_REMOVED = 'These lines don\'t remove the rule that isn\'t a plain allow or deny; if the file is still refused after them, create a new file in its place.';
function refusalAdvice(file, acl, {kind = null, fileKind = 'content'} = {}) {
  const hint = fixHint(file, acl);
  const already = (kind === 'acl-w' || kind === 'owner') ? `. ${ALREADY[fileKind] || ALREADY.content}`
    : kind === 'acl' ? `. ${READ_ALREADY[fileKind] || READ_ALREADY.content}` : '';
  // (no lines -- no access list, a rule or a user not read: the "already" sentence all the same, the lines left out)
  if (hint == null) return already;
  const after = (acl.otherAces !== false) ? `\n${NOT_REMOVED}` : '';
  if (already !== '') return `${already} To make it private, in Windows PowerShell (powershell.exe):\n  ${hint}${after}`;
  return `; to make it so, in Windows PowerShell (powershell.exe):\n  ${hint}${after}`;
}

// Whether a reading privateProblem refuses may let someone other than this user, Administrators or SYSTEM write: no reading,
// no DACL, a rule not plainly understood or not read, a reader not said or the other one, or an allow rule (a folder's
// inherit-only one included, but CREATOR OWNER's) granting another any right that writes. Fail closed: anything not read as read-only grants is true. A file only others
// may read is a refusal a reload can still tighten from; one others may have written never is (lib/private-file.js).
// (an allow-list, fail closed: any right not one of these -- read data, read EA, execute, read attributes, read control,
// synchronize, generic read, generic execute -- may write)
const READ_ONLY_RIGHTS = (0x1 | 0x8 | 0x20 | 0x80 | 0x20000 | 0x100000 | 0x80000000 | 0x20000000) >>> 0;
function othersMayWrite(acl, {directory = false} = {}) {
  if (acl == null || typeof(acl) !== 'object' || acl.noDacl === true || acl.otherAces !== false) return true;
  // (a reader not said is a reading not made, as privateProblem takes it; the other reader is a path that changed kind)
  if ((acl.reader !== 'directory' && acl.reader !== 'file') || readerMismatch(acl, directory)) return true;
  if (typeof(acl.user) !== 'string' || !SID_TEXT.test(acl.user) || acl.rules == null) return true;
  const own = new Set([acl.user, SYSTEM, ADMINISTRATORS]);
  for (const r of (Array.isArray(acl.rules) ? acl.rules : [acl.rules])) {
    if (ruleUnread(r)) return true;
    if (r.type === 'Deny') continue;
    if (r.type !== 'Allow') return true;
    // (inherit-only: inert on a file, or inheriting into nothing; on a folder CREATOR OWNER's is admitted, as privateProblem
    // admits it)
    if (r.inheritOnly === true && (r.inherits === false || !directory || CREATORS.has(r.sid))) continue;
    if (!own.has(r.sid) && ((Number(r.rights) >>> 0) & ~READ_ONLY_RIGHTS) !== 0) return true;
  }
  return false;
}

module.exports = {windowsDir, runPowershell, fileAcl, fileAclAsync, fileAcls, createPrivate, privateProblem, noAccessList, readerMismatch, ruleUnread, fixHint, othersMayWrite, refusalAdvice, PRELUDE, ACL_FN, FILE_ACL_SCRIPT, FILE_ACLS_SCRIPT, CREATE_SCRIPT, SYSTEM, ADMINISTRATORS, DRIVE_PATH};
