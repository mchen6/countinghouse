'use strict';
// R2-1 Task 4 (spec section 4, "Where the declarations come from"): the main
// thread's copy of each module's package.json. Its countinghouse.calls are
// the declarations the main thread enforces, so it is read before any of the
// module's code runs: when a worker is spawned for the module, or, when the
// operator validates the module first, before that validation (which runs
// the module's code), and that copy is then the one the next operator load
// of the same path takes.
//
// What holds the file afterwards depends on the mode. Under enforce the file
// broker refuses every write to it and the module reaches nothing outside its
// namespace, so the declaration holds. Under audit the broker refuses writes
// to it by any name it sees, and to every directory above it (so none is
// renamed away and back), but routes it does not see remain (a child process
// or a worker thread, report-only there); under off
// nothing stops a write. So the pin raises the bar and every change is
// recorded: each re-pin -- an operator's load, reload or restart, a supervised
// restart, a server restart -- is compared with the module's previous pin,
// and each call added since is logged as an error, in full, saying whether it
// was adopted. An operator's action adopts what the file says (or the copy
// read before its validation); a supervised restart keeps the previous pin.
//
// The pin covers countinghouse.calls and, since M3 (#413 section 6.1),
// countinghouse.remotes: a supervised restart registers the pinned remotes
// (lib/module-manager.js spawnModuleWorker), and a difference between the
// pin and the file is logged as an error at each re-pin, as an added call
// is (remotes are compared in memory only; the record holds the calls).
// countinghouse.settings is pinned too (module settings, section 4.1): a
// changed declaration is said, never shown. Permissions are read from disk
// again at every spawn, a supervised restart's included.
//
// The previous pin outlives the server as a record of its calls alone, under
// <moduleDataPath>/.pins (a name no module's data directory can have), which
// the file broker refuses to every module's write under audit and enforce.
// A copy read before a validation is recorded too when the module has no
// record yet, so a server restart between the validation and the load still
// compares with it. Under audit a module that uses child_process or
// worker_threads (report-only there, and that use is logged) can still change
// its package.json and the records; only enforce holds the declarations.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Validations whose copy is still waiting for its load; the oldest goes.
const MAX_VALIDATION_PINS = 64;
// Added calls logged per re-pin, the rest counted; each call capped.
const MAX_LOGGED = 16;
const MAX_CALL_CHARS = 256;

// (an entry that is not a string: named by its position, never its value)
const notAString = (i) => `countinghouse.calls[${i}] (not a string)`;
const NOT_A_STRING = /^countinghouse\.calls\[[0-9]+\] \(not a string\)$/;
// The lists plan() made from callsOf's own answers: named already.
const named = new WeakSet();
function callsOf(pkg) {
  const c = (pkg != null && pkg.countinghouse != null && Array.isArray(pkg.countinghouse.calls)) ? pkg.countinghouse.calls : [];
  if (named.has(c)) return c.slice();
  // (a string that spells that form is kept quoted, never read as one)
  return c.map((x, i) => (typeof(x) !== 'string' ? notAString(i) : NOT_A_STRING.test(x) ? JSON.stringify(x) : x));
}

// a package's settings declaration, compared as its JSON
const settingsOf = (pkg) => JSON.stringify((pkg != null && pkg.countinghouse != null && pkg.countinghouse.settings !== undefined) ? pkg.countinghouse.settings : null);
const addedTo = (before, after) => {
  const had = new Set(before);
  return after.filter((c) => !had.has(c));
};

const shown = (c) => (NOT_A_STRING.test(c) ? c : JSON.stringify(c.length > MAX_CALL_CHARS ? `${c.slice(0, MAX_CALL_CHARS)}…` : c));

const RECORD_DIR = '.pins';
const recordFile = (dir, name) => path.join(dir, `${encodeURIComponent(name)}.json`);

// countinghouse.remotes as compared (never logged): its JSON (null when absent).
const remotesOf = (pkg) => JSON.stringify((pkg != null && pkg.countinghouse != null && pkg.countinghouse.remotes !== undefined)
  ? pkg.countinghouse.remotes : null);
// What a log line says of them: each remote's name, its URL's origin and its
// credential's variable name, read from the raw declaration with the
// grammar's own checks, and nothing else -- never a URL's user info, path or
// query, nor a header's name or value, any of which can carry a secret
// (#422's high review, 1). At most four remotes.
const MAX_REMOTES_SHOWN = 4;
function remotesShown(pkg) {
  const {NAME, VARIABLE} = require('./remote/declaration');
  const r = (pkg != null && pkg.countinghouse != null) ? pkg.countinghouse.remotes : undefined;
  if (r === undefined) return 'none';
  if (!Array.isArray(r)) return '(not a list)';
  const shown = JSON.stringify(r.slice(0, MAX_REMOTES_SHOWN).map((d) => {
    const out = {name: (d != null && typeof(d.name) === 'string' && NAME.test(d.name)) ? d.name : '?', origin: '?'};
    try { if (d != null && typeof(d.url) === 'string') out.origin = new URL(d.url).origin; } catch (e) { /* '?' */ }
    const c = (d != null) ? d.credential : null;
    const v = (typeof(c) === 'string') ? c : ((c != null && typeof(c) === 'object') ? c.env : null);
    if (typeof(v) === 'string' && VARIABLE.test(v)) out.credential = v;
    return out;
  }));
  return (r.length > MAX_REMOTES_SHOWN) ? `${shown} and ${r.length - MAX_REMOTES_SHOWN} more` : shown;
}
// the tools a remote declares now and didn't at the pin, by remote name (a list now where there was none at the pin
// adds nothing: a remote with none does not load; a list dropped since is named, as a remote that will not load)
// -> [line tail]; names are visible ASCII, a declaration's (#647's Fable high, L4)
function toolsAdded(was, now) {
  const list = (pkg) => ((pkg != null && pkg.countinghouse != null && Array.isArray(pkg.countinghouse.remotes)) ? pkg.countinghouse.remotes : []);
  const before = new Map(list(was).filter((r) => r != null && typeof(r.name) === 'string').map((r) => [r.name, r.tools]));
  const out = [];
  for (const r of list(now)) {
    if (r == null || typeof(r.name) !== 'string' || !before.has(r.name)) continue;
    const old = before.get(r.name);
    if (!Array.isArray(old)) continue;
    const added = Array.isArray(r.tools) ? r.tools.filter((t) => typeof(t) === 'string' && !old.includes(t)) : null;
    if (added === null) out.push(`remote ${String(r.name).slice(0, 32)}: no tool list now (it will not load)`);
    else if (added.length > 0) out.push(`remote ${String(r.name).slice(0, 32)}: tools added: ${added.slice(0, 16).map((t) => JSON.stringify(t.slice(0, 128))).join(', ')}${added.length > 16 ? ` and ${added.length - 16} more` : ''}`);
  }
  return out;
}
// the line's tail: what changed, as far as it may be shown
const changeShown = (was, now) => {
  const s = remotesShown(now);
  return (s === remotesShown(was)) ? `${s} (the change is in a field not shown: a path, a query, a header or the tools)` : s;
};

const sameCalls = (a, b) => a != null && b != null && a.length === b.length && a.every((c, i) => c === b[i]);

// The keys a validation's copy is found by: the module path as named (not
// its real path: the root can be swapped for a link to a staged directory
// while the module validates), and the package name.
const pathKey = (modulePath) => `path:${path.resolve(String(modulePath))}`;
const nameKey = (name) => `name:${name}`;

class ManifestPins {
  // recordDir: () => the directory of the records; log: (line) => void, an error line
  constructor({recordDir, log}) {
    this.recordDir = recordDir;
    this.log = log;
    this.pinned = new Map();       // module name -> the package.json pinned for it (null: unreadable)
    this.baseline = new Map();     // module name -> the calls of its last readable pin
    this.validated = new Map();    // pathKey / nameKey -> {pkg, keys}: the copy read before a validation
    this.held = new Map();         // module name -> the copy a refused operator action kept (started())
  }

  // The file as the main thread reads it; null when it cannot be, logged
  // unless quiet. A parse error's message can quote the file, so only its
  // kind is logged.
  read(modulePath, name, quiet) {
    try {
      return JSON.parse(fs.readFileSync(path.join(modulePath, 'package.json'), 'utf8'));
    } catch (e) {
      if (quiet !== true) {
        this.log(`module sandbox: ${name}: its package.json could not be read on the main thread ` +
          `(${e.code != null ? e.code : 'not valid JSON'}); no declarations are taken from it`);
      }
      return null;
    }
  }

  // What the next pin of `name` compares with: its last readable pin, or the
  // record an earlier server (or a validation) left.
  previousOf(name) {
    return this.baseline.has(name) ? this.baseline.get(name) : this.recorded(name);
  }

  // Before a validation runs the module's code. A file that cannot be read
  // carries nothing: the load reads it then (the validation reports it).
  // Validating again replaces the copy, so an operator who edits the file
  // after validating validates again (or reloads after the load); each call
  // the new copy adds to the earlier copy, or to the record, is logged.
  forValidation(modulePath) {
    const pkg = this.read(modulePath, null, true);
    if (pkg == null) return;
    const name = (typeof(pkg.name) === 'string' && pkg.name !== '') ? pkg.name : null;
    const label = (name != null) ? name : path.basename(path.resolve(String(modulePath)));
    const calls = callsOf(pkg);
    const earlier = this.validated.get(pathKey(modulePath)) || ((name != null) ? this.validated.get(nameKey(name)) : undefined);
    const before = (earlier != null) ? callsOf(earlier.pkg) : ((name != null) ? this.previousOf(name) : null);
    if (before != null) this.report(label, addedTo(before, calls), 'found at its validation');
    // A module not pinned on this server: its record becomes this copy, so a
    // restart before the load compares with what was validated last, not
    // with a wider version validated earlier and never loaded. A module
    // pinned here keeps its record: the pin's.
    if (name != null && !this.pinned.has(name)) this.record(name, calls);
    const entry = {pkg: pkg, keys: [pathKey(modulePath)].concat((name != null) ? [nameKey(name)] : [])};
    // an earlier copy under either key is replaced; the oldest copy goes
    // when there are MAX_VALIDATION_PINS
    entry.keys.forEach((k) => { if (this.validated.has(k)) this.drop(this.validated.get(k)); });
    const copies = new Set(this.validated.values());
    if (copies.size >= MAX_VALIDATION_PINS) this.drop(copies.values().next().value);
    entry.keys.forEach((k) => this.validated.set(k, entry));
  }

  drop(entry) {
    entry.keys.forEach((k) => { if (this.validated.get(k) === entry) this.validated.delete(k); });
  }

  // The package.json pinned for `name` now (undefined: never pinned; null:
  // unreadable at its pin).
  pinnedOf(name) {
    return this.pinned.get(name);
  }

  // What an operator's pin of `name` from `modulePath` would take, with no
  // side effect: plan()'s pin, the file read quietly -- the copy read before
  // its validation by path; one found by package name only with its calls
  // narrowed to the file's and the file's remotes; else the file. For a
  // check made before anything is unloaded (R1: a reload that changes
  // countinghouse.state, lib/module-state.js).
  wouldPin(modulePath, name) {
    return this.plan(name, modulePath, true, true).pinned;
  }


  // What pin(name, modulePath, operator) takes, with no side effect: one
  // read of the file, and the copy read before a validation, decided as the
  // pin decides. M3: the spawn registers the remotes of this plan and then
  // commits the same plan, so the remotes registered are the ones pinned
  // (the file is read once, never again in between). -> {onDisk, had,
  // carried, byPath, pinned, kept}.
  plan(name, modulePath, operator, quiet) {
    const onDisk = this.read(modulePath, name, quiet);
    const had = this.pinned.has(name);
    const byPath = this.validated.get(pathKey(modulePath));
    const carried = (byPath != null) ? byPath : this.validated.get(nameKey(name));
    let pinned = onDisk;
    let kept = null;
    if (had && operator !== true) {
      pinned = this.pinned.get(name);
      kept = 'not adopted: the pin from the last operator action stays';
    } else if (operator === true && carried != null) {
      pinned = carried.pkg;
      kept = 'not adopted: the copy read before its validation stays';
      // Found by package name only, the copy is of another directory: only
      // the calls the file loaded also declares are pinned (the rest are
      // said at the pin), and the remotes are the loaded file's own.
      if (byPath == null) {
        const loaded = new Set(callsOf(onDisk));
        const calls = callsOf(pinned).filter((c) => loaded.has(c));
        named.add(calls);
        const countinghouse = Object.assign({}, pinned.countinghouse, {calls: calls});
        delete countinghouse.remotes;
        if (onDisk != null && onDisk.countinghouse != null && onDisk.countinghouse.remotes !== undefined) countinghouse.remotes = onDisk.countinghouse.remotes;
        // and its settings declaration the loaded file's own (module settings)
        delete countinghouse.settings;
        if (onDisk != null && onDisk.countinghouse != null && onDisk.countinghouse.settings !== undefined) countinghouse.settings = onDisk.countinghouse.settings;
        pinned = Object.assign({}, pinned, {countinghouse: countinghouse});
      }
    }
    return {onDisk, had, carried, byPath, pinned, kept};
  }

  // Before a worker for module `name` starts; operator: an operator's load,
  // reload or restart (otherwise a supervised restart). planned: this
  // spawn's plan (above), or none to plan now. keepCopy: the spawn is
  // refused for the --modulePolicy, so the copy read before a validation
  // stays for the next operator action (started(), below). Returns the pin.
  pin(name, modulePath, operator, planned, keepCopy) {
    const {onDisk, had, carried, byPath, pinned, kept} = (planned != null) ? planned : this.plan(name, modulePath, operator);
    if (operator === true && carried != null) {
      // (refused: the copy stays, held for `name` until a start goes ahead)
      if (keepCopy === true) this.held.set(name, carried);
      else this.drop(carried);
      if (byPath == null) {
        const loaded = new Set(callsOf(onDisk));
        this.report(name, callsOf(carried.pkg).filter((c) => !loaded.has(c)), 'not adopted: declared by the validation of another path, not by the file loaded');
      }
    }
    const calls = callsOf(pinned);
    if (kept != null) this.report(name, addedTo(calls, callsOf(onDisk)), kept);
    // the remotes: the file's, when the pin keeps others; the pin's, when an
    // operator's action adopts others than the last pin's (both can be said)
    const before = had ? this.pinned.get(name) : undefined;
    if (kept != null && onDisk != null && pinned != null && remotesOf(onDisk) !== remotesOf(pinned)) {
      this.log(`module sandbox: ${name}: its remotes changed since its last pin (${kept}): ${changeShown(pinned, onDisk)}`);
      for (const t of toolsAdded(pinned, onDisk)) this.log(`module sandbox: ${name}: ${t} since its last pin (${kept})`);
    }
    if (operator === true && before != null && pinned != null && remotesOf(before) !== remotesOf(pinned)) {
      this.log(`module sandbox: ${name}: its remotes changed since its last pin (adopted): ${changeShown(before, pinned)}`);
      for (const t of toolsAdded(before, pinned)) this.log(`module sandbox: ${name}: ${t} since its last pin (adopted)`);
    }
    // the settings declaration is pinned with the rest (module settings,
    // section 4.1), compared with the previous pin, never shown: a supervised
    // restart keeps the previous one, and says so when the file on disk now
    // differs from it; an operator's action adopts what it pins, and says so
    // when that differs from the previous pin
    const settingsBefore = had ? settingsOf(before) : null;
    if (had && operator !== true && onDisk != null && settingsOf(onDisk) !== settingsBefore) {
      this.log(`module sandbox: ${name} settings declaration changed since its last pin (not adopted: the pin from the last operator action stays)`);
    } else if (had && operator === true && pinned != null && settingsBefore !== settingsOf(pinned)) {
      this.log(`module sandbox: ${name} settings declaration changed since its last pin (adopted)`);
    }
    this.pinned.set(name, pinned);
    // An unreadable file pins no declarations and leaves the baseline: the
    // next readable pin compares with the last readable one.
    if (pinned == null) return null;
    const previous = this.previousOf(name);
    if (previous != null) this.report(name, addedTo(previous, calls), 'adopted');
    if (!sameCalls(previous, calls)) this.record(name, calls);
    this.baseline.set(name, calls);
    return pinned;
  }

  // A start of `name` went ahead: a copy its refused operator action kept goes now.
  started(name) {
    const held = this.held.get(name);
    if (held === undefined) return;
    this.held.delete(name);
    this.drop(held);
  }

  report(name, calls, how) {
    calls.slice(0, MAX_LOGGED).forEach((c) =>
      this.log(`module sandbox: ${name} declared call added since its last pin: ${shown(c)} (${how})`));
    if (calls.length > MAX_LOGGED) this.log(`module sandbox: ${name}: ${calls.length - MAX_LOGGED} more added calls not shown (${how})`);
  }

  file(name) {
    return recordFile(this.recordDir(), name);
  }

  // A record nothing vouches for counts as empty: every declared call is
  // then reported as added.
  untrusted(name, why) {
    this.log(`module sandbox: ${name}: its pin record is not trusted (${why}); every declared call is reported as added`);
    return [];
  }

  // The calls of the pin an earlier server recorded; null when there is
  // none. Read without following a link, and only from a regular file with
  // no other name, in a directory that is not a link.
  recorded(name) {
    const dir = this.recordDir();
    let st = null;
    try { st = fs.lstatSync(dir); } catch (e) { return (e.code === 'ENOENT') ? null : this.untrusted(name, e.code); }
    if (!st.isDirectory()) return this.untrusted(name, 'its directory is not a directory');
    let fd = null;
    try {
      fd = fs.openSync(this.file(name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch (e) {
      return (e.code === 'ENOENT') ? null : this.untrusted(name, e.code === 'ELOOP' ? 'a link' : e.code);
    }
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || fst.nlink !== 1) return this.untrusted(name, 'not a regular file of its own');
      const r = JSON.parse(fs.readFileSync(fd, 'utf8'));
      return Array.isArray(r.calls) ? r.calls.map(String) : this.untrusted(name, 'no calls in it');
    } catch (e) {
      return this.untrusted(name, e.code != null ? e.code : 'not valid JSON');
    } finally {
      fs.closeSync(fd);
    }
  }

  // Written through a random temporary name created exclusively (never a
  // planted file or link), then renamed over the record, which replaces a
  // link rather than following it.
  record(name, calls) {
    const dir = this.recordDir();
    let tmp = null;
    try {
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      if (!fs.lstatSync(dir).isDirectory()) throw Object.assign(new Error('the record directory is not a directory'), {code: 'ENOTDIR'});
      tmp = path.join(dir, `.${crypto.randomBytes(12).toString('hex')}.tmp`);
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeSync(fd, JSON.stringify({calls: calls})); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.file(name));
      tmp = null;
    } catch (e) {
      if (tmp != null) { try { fs.unlinkSync(tmp); } catch (e2) { /* nothing written */ } }
      this.log(`module sandbox: ${name}: its declarations' record could not be written (${e.code != null ? e.code : e.message}); ` +
        'a server restart will not compare with this pin');
    }
  }
}

module.exports = {ManifestPins, callsOf, RECORD_DIR};
