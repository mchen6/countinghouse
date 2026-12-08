'use strict';
// The operator's ceiling (part 3, section 4 of
// docs/superpowers/specs/2026-11-14-guarding-settings-by-conversation-design.md):
// an optional, machine-wide file that lowers the hard bounds of the guarding
// settings, forbids a loosening outright, or forbids conversational
// loosening entirely. What it binds: conversation (the settings tool); a
// start that serves the settings tool (--settingsFile in the single-identity
// profile, whether ch-local or a person starts it: framework.js,
// settings-tool startLimits), whose defaults start under its bounds and whose
// given values above them, or forbidden loosenings of the sandbox, stop the
// start; and ch-local's own start and settings, which require this file from
// the runtime it installed (one source). Other starts (a hosted server, a
// bare --stdio without --settingsFile) don't read it, but for --hardened's
// first process, which reads it at every start to hand it to the server
// (below; on Windows, the PowerShell runs its checks need).
//
// It is trusted only when an ordinary user cannot have written it, and a
// file that exists but fails any check fails closed: every loosening by
// conversation is then refused (SETTING_CEILING_UNTRUSTED), and a start that
// serves the settings tool starts each default at the runtime's own. A value
// given at that start is the operator's own and runs, with one line saying
// the ceiling was not applied to it where it is above the --settingsFile
// defaults (60 s, 16 MiB) or loosens the sandbox (settings-tool startLimits);
// ch-local's own start refuses it instead. Under --hardened the server can't
// read this file, so its first process reads it, with or without
// --settingsFile, and hands its read to the server on fd 3
// (lib/hardened-realpaths.js; handOver, fromHandOver): the server goes by
// that read alone. No file: the hard bounds apply.
// - Linux and macOS: /etc/countinghouse/ceiling.json. The file itself is not
//   a symbolic link; its directory's real path (macOS's /etc is a link) and
//   every directory above it are owned by root and not writable by group or
//   others; the file is opened with O_NOFOLLOW and checked by fstat the same
//   way, and read from that descriptor.
// - Windows: %ProgramData%\countinghouse\ceiling.json. The directory and the
//   file are not links, and their owner and every rule that grants a write
//   are Administrators, SYSTEM or TrustedInstaller, read by well-known SID
//   (PowerShell's Get-Acl as JSON, so no localized names); anything
//   unrecognized, a timeout or a missing PowerShell fails closed.
//
// The file: {"version": 1, "maxOutputBytes": <bytes>, "requestTimeout": <ms>,
// "forbid": ["moduleSandbox" | "autoUpgrade" | "confirmAtTerminal" | "extraCaCerts", ...],
// "modules": ["<package>", ...], "moduleSettings": {"<package>.<setting>":
// <rule>, ...}, "conversation": false}, every key but version optional;
// anything else in it fails closed.
const fs = require('fs');
const path = require('path');
const handedOver = require('./hardened-realpaths');

const POSIX_FILE = '/etc/countinghouse/ceiling.json';
// (confirmAtTerminal: forbidding it keeps ch-local's confirmations at a
// terminal, where "conversation": false forbids every conversational loosening;
// extraCaCerts: ch-local's extra certificate authorities, a TLS-trust loosening,
// which a forbidding ceiling keeps at none -- only ch-local enforces it, as only
// ch-local has the setting: the runtime's settings tool has no row for it, and
// a runtime started by hand takes its certificate authorities from the
// environment its operator gives it)
const FORBIDDABLE = ['moduleSandbox', 'autoUpgrade', 'confirmAtTerminal', 'extraCaCerts'];
// packs (the allowlist of packs before modules) is no longer a key: a
// ceiling that still holds it is not trusted, saying so (M6, #413 rev 3
// section 8), so no module loads until the operator lists them under modules
const NO_LONGER_READ = {packs: 'it holds "packs", which is no longer read: list each module under "modules"'};
// modules (M4a, #413 section 8): the operator's list of modules, by package
// name, parts included; when present only those load in place (ch-local
// applies it at start and install)
// moduleSettings (M2a, #413 section 8): per "<package>.<setting>" (the last
// dot splitting them), one of {"fixed": <value>} (applied whatever the
// settings file says: lib/module-settings.js stateFor; every change refused),
// {"confirm": true} (a conversational change needs confirmation) or
// {"conversation": false} (terminal only); "conversation": false directly
// under it makes every module setting terminal-only. Any other shape fails
// closed, as any key a reader does not know does: so an older reader never
// takes this key for no restriction.
const KEYS = ['version', 'maxOutputBytes', 'requestTimeout', 'forbid', 'modules', 'moduleSettings', 'conversation'];
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
// a setting's name, as a module declares it (lib/module-settings.js NAME)
const SETTING_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const isPlainObject = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);
// a fixed value is one a setting's type can hold: text, a number or true/false
const fixedValue = (v) => typeof(v) === 'string' || typeof(v) === 'boolean' || (typeof(v) === 'number' && Number.isFinite(v));
function ruleOf(r) {
  if (!isPlainObject(r)) return null;
  const keys = Object.keys(r);
  if (keys.length !== 1) return null;
  if (keys[0] === 'fixed' && fixedValue(r.fixed)) return Object.freeze({fixed: r.fixed});
  if (keys[0] === 'confirm' && r.confirm === true) return Object.freeze({confirm: true});
  if (keys[0] === 'conversation' && r.conversation === false) return Object.freeze({conversation: false});
  return null;
}
// -> {moduleSettings} | {problem}
function parseModuleSettings(v) {
  const bad = (why) => ({problem: `moduleSettings ${why}`});
  if (!isPlainObject(v)) return bad('is not an object of "<package>.<setting>" -> its rule');
  const byModule = Object.create(null);
  let conversation = true;
  for (const key of Object.keys(v)) {
    if (key === 'conversation') {
      if (v[key] !== false) return bad('holds "conversation", which may only be false');
      conversation = false;
      continue;
    }
    const dot = key.lastIndexOf('.');
    const pkg = dot > 0 ? key.slice(0, dot) : '';
    const setting = dot > 0 ? key.slice(dot + 1) : '';
    if (pkg.length > 214 || !PACKAGE_NAME.test(pkg) || !SETTING_NAME.test(setting)) {
      return bad(`holds ${JSON.stringify(key).slice(0, 60)}, which is not "<package>.<setting>"`);
    }
    const rule = ruleOf(v[key]);
    if (rule == null) return bad(`holds ${JSON.stringify(key).slice(0, 60)}, whose rule is not {"fixed": <value>}, {"confirm": true} or {"conversation": false}`);
    if (byModule[pkg] == null) byModule[pkg] = Object.create(null);
    byModule[pkg][setting] = rule;
  }
  for (const pkg of Object.keys(byModule)) Object.freeze(byModule[pkg]);
  return {moduleSettings: Object.freeze({conversation, byModule: Object.freeze(byModule)})};
}
// A trusted ceiling's rule for one module setting: {fixed} | {confirm: true}
// | {conversation: false} | null. A fixed value binds whatever else it says;
// a bare "conversation": false makes every other one terminal-only. `c`: the
// read (readCeiling's result).
function moduleSettingRule(c, pkg, setting) {
  const m = (c != null && c.state === 'trusted' && c.ceiling != null) ? c.ceiling.moduleSettings : null;
  if (m == null) return null;
  const own = (m.byModule[pkg] != null) ? m.byModule[pkg][setting] : undefined;
  if (own != null && Object.prototype.hasOwnProperty.call(own, 'fixed')) return own;
  if (m.conversation === false) return Object.freeze({conversation: false});
  return own != null ? own : null;
}

// Administrators, SYSTEM, TrustedInstaller.
const TRUSTED_SIDS = new Set(['S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464']);
// FileSystemRights that let a holder change the file or what is in the
// directory: WriteData/CreateFiles, AppendData/CreateDirectories,
// WriteExtendedAttributes, DeleteSubdirectoriesAndFiles, WriteAttributes,
// Delete, ChangePermissions, TakeOwnership; GENERIC_ALL, GENERIC_WRITE.
const WRITE_MASK = (0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000) >>> 0;

// On Windows, ProgramData as the system knows it (the CommonApplicationData
// known folder), not the caller's %ProgramData%, which an ordinary user
// sets: pointed elsewhere, it would make the ceiling disappear. Asked once
// per process. (A user who controls their own processes, their code or
// their PowerShell, is beyond any ceiling: the user's own terminal is the
// user's, spec section 3.) opts.programData: a test's.
// PowerShell and the ACL script: lib/win-acl.js (by its full path, a minimal
// environment, no cmdlet).
const {windowsDir, runPowershell, DRIVE_PATH, PRELUDE, ACL_FN, ruleUnread, readerMismatch} = require('./win-acl');
// The known folder is ProfileList's %SystemDrive%\ProgramData, expanded in
// PowerShell's own environment. A runtime may have no SystemDrive (ch-local's
// shim clears the daemon's environment), and then PowerShell has none either
// (libuv completes a child's only from its parent's): the folder came back
// empty. So the script sets it first, from the system's own Windows directory
// (GetWindowsDirectory), never from the runtime's environment; a ProfileList
// value an administrator set to a full path is not expanded at all.
// A step that fails stops the script (as PRELUDE's do), so the error says
// which, in PowerShell's words, never just an empty line.
const PROGRAMDATA_SCRIPT = "$ErrorActionPreference = 'Stop'; " +
  "$env:SystemDrive = [IO.Path]::GetPathRoot([Environment]::GetFolderPath('Windows')).TrimEnd('\\'); " +
  "[Environment]::GetFolderPath('CommonApplicationData'); [Environment]::GetFolderPath('Windows')";
// Asked once per process; only a value that passes is kept, so a lookup
// that failed is asked again next time.
let knownProgramData = null;
function programDataFolder() {
  if (knownProgramData != null) return knownProgramData;
  const [pd, win] = runPowershell(PROGRAMDATA_SCRIPT).split(/\r?\n/).map((s) => s.trim());
  if (String(win).toLowerCase() !== windowsDir().toLowerCase()) throw new Error(`the Windows directory is ${String(win).slice(0, 80)}, not SystemRoot`);
  if (!DRIVE_PATH.test(String(pd))) throw new Error(`ProgramData is not a drive path (${String(pd).slice(0, 80)})`);
  knownProgramData = pd;
  return knownProgramData;
}
// The ceiling's path as far as it is known without asking PowerShell: on
// Windows only once ProgramData was asked (programDataFolder), else null
function knownCeilingFile(platform = process.platform) {
  if (platform !== 'win32') return POSIX_FILE;
  return knownProgramData == null ? null : path.win32.join(knownProgramData, 'countinghouse', 'ceiling.json');
}
function ceilingFile(platform = process.platform, programData) {
  if (platform !== 'win32') return POSIX_FILE;
  return path.win32.join(programData != null ? programData : programDataFolder(), 'countinghouse', 'ceiling.json');
}

// {dir, file} -> {dir: {owner, rules}, file: {owner, rules}}, each rule
// {sid, rights, type, inheritOnly}, by PowerShell; throws on any failure.
const ACL_SCRIPT = PRELUDE.concat(ACL_FN, [
  "'{\"dir\":' + (A $env:CH_CEILING_DIR) + ',\"file\":' + (A $env:CH_CEILING_FILE) + '}'"
]).join('\n');
function powershellAcl(dir, file) {
  return JSON.parse(runPowershell(ACL_SCRIPT, {CH_CEILING_DIR: dir, CH_CEILING_FILE: file}));
}

// One object's ACL, as powershellAcl gives it -> a problem, or null.
// directory: the reading is the folder's (else the file's), so the other reader is refused, as privateProblem refuses it.
function aclProblem(what, acl, {directory = false} = {}) {
  if (acl == null || typeof(acl) !== 'object' || typeof(acl.owner) !== 'string') return `${what}'s access list could not be read`;
  // (a reader not said is an access list not read; the other reader than the kind expected is refused: the path changed
  // kind between the look and the read, what a swap looks like)
  if (acl.reader !== 'directory' && acl.reader !== 'file') return `${what}'s access list could not be read`;
  if (readerMismatch(acl, directory)) return directory ? `${what} was read as a file, not as the folder it should be` : `${what} was read as a folder, not as the file it should be`;
  // no access list at all (a NULL DACL, as FAT32 and exFAT report): said plainly, whoever it names as owner (such a volume
  // may name none)
  if (acl.noDacl === true) return `${what} has no access list (as on a FAT32 or exFAT drive)`;
  if (!TRUSTED_SIDS.has(acl.owner)) return `${what} is owned by ${acl.owner}, not Administrators, SYSTEM or TrustedInstaller`;
  // only plain allow and deny rules are understood (lib/win-acl.js ACL_FN)
  if (acl.otherAces !== false) return `${what} has an access rule other than a plain allow or deny, or its rules could not all be read`;
  // (fail closed on a malformed reading, as lib/win-acl.js privateProblem does: rules not given is an access list not read;
  // a rule must be read (its SID one, its rights a 32-bit whole number: null, '' or 0.5 would read as 0 and pass the write
  // check); a type other than Allow or Deny is refused whether or not it is inherit-only)
  if (acl.rules == null) return `${what}'s access list could not be read`;
  const rules = Array.isArray(acl.rules) ? acl.rules : [acl.rules];
  for (const r of rules) {
    if (ruleUnread(r)) return `${what} has an access rule that could not be read`;
    if (r.type === 'Deny') continue;
    if (r.type !== 'Allow') return `${what} has an access rule of type ${r.type}`;
    if (r.inheritOnly === true) continue;
    if ((r.rights >>> 0) & WRITE_MASK && !TRUSTED_SIDS.has(r.sid)) return `${what} is writable by ${r.sid}`;
  }
  return null;
}

// The file's text -> {ceiling} or {problem}.
function parse(text) {
  let v;
  try { v = JSON.parse(text); } catch (e) { return {problem: 'it is not JSON'}; }
  if (v == null || typeof(v) !== 'object' || Array.isArray(v) || v.version !== 1) return {problem: 'it is not a version 1 ceiling'};
  const gone = Object.keys(v).find((k) => Object.hasOwn(NO_LONGER_READ, k));
  if (gone != null) return {problem: NO_LONGER_READ[gone]};
  const unknown = Object.keys(v).find((k) => !KEYS.includes(k));
  if (unknown != null) return {problem: `it holds ${JSON.stringify(unknown).slice(0, 40)}, which a ceiling does not`};
  for (const k of ['maxOutputBytes', 'requestTimeout']) {
    if (v[k] !== undefined && !(Number.isInteger(v[k]) && v[k] > 0)) return {problem: `${k} is not a positive integer`};
  }
  // the runtime takes whole seconds: a ceiling it could only exceed fails closed
  if (v.requestTimeout !== undefined && (v.requestTimeout < 1000 || v.requestTimeout % 1000 !== 0)) {
    return {problem: 'requestTimeout is not a whole number of seconds (in milliseconds, at least 1000)'};
  }
  if (v.modules !== undefined && !(Array.isArray(v.modules) && v.modules.every((m) => typeof(m) === 'string' && m.length <= 214 && PACKAGE_NAME.test(m)))) {
    return {problem: 'modules is not a list of package names'};
  }
  if (v.forbid !== undefined && !(Array.isArray(v.forbid) && v.forbid.every((f) => FORBIDDABLE.includes(f)))) {
    return {problem: `forbid may hold only ${FORBIDDABLE.join(', ')}`};
  }
  if (v.conversation !== undefined && typeof(v.conversation) !== 'boolean') return {problem: 'conversation is not true or false'};
  let moduleSettings = null;
  if (v.moduleSettings !== undefined) {
    const m = parseModuleSettings(v.moduleSettings);
    if (m.problem != null) return {problem: m.problem};
    moduleSettings = m.moduleSettings;
  }
  return {ceiling: {maxOutputBytes: v.maxOutputBytes, requestTimeout: v.requestTimeout, forbid: v.forbid || [],
    modules: v.modules !== undefined ? v.modules.slice() : null, moduleSettings,
    conversation: v.conversation !== false}};
}

const posixProblem = (what, st) => {
  if (st.uid !== 0) return `${what} is not owned by root`;
  if ((st.mode & 0o022) !== 0) return `${what} is writable by group or others`;
  return null;
};

// -> {state: 'none'} | {state: 'trusted', file, ceiling} | {state: 'untrusted', file, problem}
// (hardened: true too, when Node's permission model -- --hardened -- kept it
// from looking at the path: untrustedRefusal below says so)
// In --hardened's relaunched server (the process that took its parent's
// hand-over, lib/hardened-realpaths.js) the answer is the parent's read,
// handed over (fromHandOver): the server can't look at the ceiling under
// --permission, and never tries.
// opts: platform, env, file, fs (the calls below), acl (Windows: (dir, file) -> ACLs),
// permission (whether this process runs under Node's permission model).
function readCeiling(opts = {}) {
  if (handedOver.received()) return fromHandOver(handedOver.ceiling(), opts.platform || process.platform);
  const platform = opts.platform || process.platform;
  // (under Node's permission model a refusal to look -- ERR_ACCESS_DENIED --
  // is --hardened's, wherever it comes: finding ProgramData on Windows starts
  // PowerShell, which --hardened refuses too)
  const permission = opts.permission !== undefined ? opts.permission === true : process.permission != null;
  const hardened = (e) => permission && e != null && e.code === 'ERR_ACCESS_DENIED';
  let file;
  try { file = opts.file || ceilingFile(platform, opts.programData); } catch (e) {
    const where = '%ProgramData%\\countinghouse\\ceiling.json';
    if (hardened(e)) return {state: 'untrusted', file: where, problem: 'ProgramData could not be found under --hardened (ERR_ACCESS_DENIED)', hardened: true};
    return {state: 'untrusted', file: where, problem: `ProgramData could not be found (${e.code || e.message})`};
  }
  const f = opts.fs || fs;
  const untrusted = (problem) => ({state: 'untrusted', file, problem});
  const P = platform === 'win32' ? path.win32 : path.posix;
  let lst;
  try { lst = f.lstatSync(file); } catch (e) {
    if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) {
      // No file: the hard bounds, unless its directory exists and an
      // ordinary user could have made it (who could then remove the
      // operator's file): that fails closed too.
      // (its look at the directory can be refused by --hardened too, where a
      // grant covers the file but not the directory: said as --hardened's)
      const dirProblem = directoryProblem(platform, f, P.dirname(file), opts.acl, hardened);
      if (dirProblem == null) return {state: 'none'};
      return dirProblem.hardened === true ? {state: 'untrusted', file, problem: dirProblem.problem, hardened: true} : untrusted(dirProblem.problem);
    }
    if (hardened(e)) {
      return {state: 'untrusted', file, problem: 'it cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true};
    }
    return untrusted(`it cannot be examined (${e && e.code ? e.code : 'error'}); it and its directory must be readable by every user`);
  }
  if (lst.isSymbolicLink()) return untrusted('it is a symbolic link');
  if (!lst.isFile()) return untrusted('it is not a regular file');
  try {
    if (platform === 'win32') {
      const dir = P.dirname(file);
      if (f.lstatSync(dir).isSymbolicLink()) return untrusted('its directory is a link');
      let acl;
      try { acl = (opts.acl || powershellAcl)(dir, file); } catch (e) {
        // (--hardened refuses to start PowerShell)
        if (hardened(e)) return {state: 'untrusted', file, problem: 'its access list could not be read under --hardened (ERR_ACCESS_DENIED)', hardened: true};
        return untrusted(`its access list could not be read (${e && e.code ? e.code : 'PowerShell failed'})`);
      }
      const problem = aclProblem('its directory', acl && acl.dir, {directory: true}) || aclProblem('the file', acl && acl.file);
      if (problem != null) return untrusted(problem);
      const read = parse(f.readFileSync(file, 'utf8'));
      return read.problem != null ? untrusted(read.problem) : {state: 'trusted', file, ceiling: read.ceiling};
    }
    // POSIX: the directory's real path, and every directory above it
    const dirReal = f.realpathSync.native(P.dirname(file));
    for (let d = dirReal; ; d = P.dirname(d)) {
      const problem = posixProblem(d, f.lstatSync(d));
      if (problem != null) return untrusted(problem);
      if (d === P.dirname(d)) break;
    }
    const fd = f.openSync(P.join(dirReal, P.basename(file)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = f.fstatSync(fd);
      if (!st.isFile()) return untrusted('it is not a regular file');
      const problem = posixProblem('the file', st);
      if (problem != null) return untrusted(problem);
      const read = parse(f.readFileSync(fd, 'utf8'));
      return read.problem != null ? untrusted(read.problem) : {state: 'trusted', file, ceiling: read.ceiling};
    } finally {
      f.closeSync(fd);
    }
  } catch (e) {
    // (a grant may cover the file but not each directory above it)
    if (hardened(e)) return {state: 'untrusted', file, problem: 'it cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true};
    return untrusted(`it cannot be examined (${e && e.code ? e.code : 'error'})`);
  }
}

// A trusted ceiling (parse's answer) as a ceiling file's text again: parse of
// it gives the same ceiling back. --hardened hands a trusted read on this
// way, so the relaunched server's comes through the one validator a file's
// does.
function format(c) {
  const v = {version: 1};
  if (c.maxOutputBytes !== undefined) v.maxOutputBytes = c.maxOutputBytes;
  if (c.requestTimeout !== undefined) v.requestTimeout = c.requestTimeout;
  if (Array.isArray(c.forbid) && c.forbid.length > 0) v.forbid = c.forbid.slice();
  if (Array.isArray(c.modules)) v.modules = c.modules.slice();
  if (c.moduleSettings != null) {
    const m = {};
    if (c.moduleSettings.conversation === false) m.conversation = false;
    const byModule = c.moduleSettings.byModule;
    for (const pkg of Object.keys(byModule)) {
      for (const setting of Object.keys(byModule[pkg])) m[`${pkg}.${setting}`] = Object.assign({}, byModule[pkg][setting]);
    }
    v.moduleSettings = m;
  }
  if (c.conversation === false) v.conversation = false;
  return JSON.stringify(v);
}

// --hardened: the parent's read (readCeiling's answer, or framework.js's
// {state: 'unreadable', file, problem} when reading it threw), as the plain
// object the hand-over carries on fd 3 (lib/hardened-realpaths.js send): a
// trusted ceiling as its file's text (format), the rest as read.
function handOver(c) {
  if (c != null && c.state === 'none') return {state: 'none'};
  if (c != null && c.state === 'trusted' && c.ceiling != null) return {state: 'trusted', file: String(c.file), text: format(c.ceiling)};
  const state = (c != null && c.state === 'unreadable') ? 'unreadable' : 'untrusted';
  return {state, file: (c != null && typeof(c.file) === 'string') ? c.file : null,
    problem: String(c != null && c.problem != null ? c.problem : 'it was not read').slice(0, 200)};
}

// In the relaunched server: the hand-over's ceiling -> readCeiling's answer,
// the parent's read. A trusted one is parsed as a file's text is; a hand-over
// without a ceiling, or with anything else there, is a ceiling the server
// can't read under --hardened (fail closed: SETTING_CEILING_HARDENED).
function fromHandOver(h, platform) {
  const plain = h != null && typeof(h) === 'object' && !Array.isArray(h);
  if (plain && h.state === 'none' && Object.keys(h).length === 1) return {state: 'none'};
  if (plain && h.state === 'trusted' && typeof(h.file) === 'string' && typeof(h.text) === 'string') {
    const read = parse(h.text);
    return read.problem != null ? {state: 'untrusted', file: h.file, problem: read.problem} : {state: 'trusted', file: h.file, ceiling: read.ceiling};
  }
  if (plain && (h.state === 'untrusted' || h.state === 'unreadable') && (typeof(h.file) === 'string' || h.file === null) && typeof(h.problem) === 'string') {
    return {state: h.state, file: h.file, problem: h.problem.slice(0, 200)};
  }
  const file = platform === 'win32' ? '%ProgramData%\\countinghouse\\ceiling.json' : POSIX_FILE;
  return {state: 'untrusted', file, problem: 'the relaunching process handed the server no ceiling', hardened: true};
}

// The refusal of a loosening under a ceiling that cannot be trusted:
// {code, fields}, said as --hardened's when that is why it can't be read.
function untrustedRefusal(c) {
  if (c != null && c.hardened === true) return {code: 'SETTING_CEILING_HARDENED', fields: {file: String(c.file)}};
  return {code: 'SETTING_CEILING_UNTRUSTED', fields: {file: String(c && c.file), problem: String(c && c.problem).slice(0, 200)}};
}

// A directory that holds no ceiling file: null when it does not exist or is
// one an ordinary user cannot have made, else why not.
// -> null | {problem, hardened?}: hardened(e) says whether a refusal is
// --hardened's (Node's permission model), as readCeiling's own looks do
function directoryProblem(platform, f, dir, acl, hardened) {
  const problem = (text) => (text == null ? null : {problem: text});
  let st;
  try { st = f.lstatSync(dir); } catch (e) {
    if (e != null && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return null;
    if (hardened(e)) return {problem: 'its directory cannot be examined under --hardened (ERR_ACCESS_DENIED)', hardened: true};
    return problem(`its directory cannot be examined (${e && e.code ? e.code : 'error'})`);
  }
  if (st.isSymbolicLink()) return problem('its directory is a link');
  if (platform !== 'win32') return problem(posixProblem(dir, st));
  let a;
  try { a = (acl || powershellAcl)(dir, dir); } catch (e) {
    if (hardened(e)) return {problem: 'its directory\'s access list could not be read under --hardened (ERR_ACCESS_DENIED)', hardened: true};
    return problem(`its directory's access list could not be read (${e && e.code ? e.code : 'PowerShell failed'})`);
  }
  return problem(aclProblem('its directory', a && a.dir, {directory: true}));
}

module.exports = {readCeiling, handOver, fromHandOver, format, untrustedRefusal, ceilingFile, knownCeilingFile, windowsDir, ACL_SCRIPT, PROGRAMDATA_SCRIPT, aclProblem, parse, moduleSettingRule, TRUSTED_SIDS, WRITE_MASK, POSIX_FILE};
