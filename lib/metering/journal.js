'use strict';
// The billing journal: a charge lost after its call ran is kept on disk,
// not only said, and settled once its store takes writes again.
//
// What it holds: one line per event, appended synced (lib/store/json-file.js
// appendSynced), in <own dir>/.billing-journal/journal.jsonl -- a dot-leading
// name, so no module's data directory can be it (lib/module-data.js
// safeName refuses one):
//   {"v":1,"op":"owed"|"unsure","id":"<source>:<seq>","meter":"<meterId>","fp":"<fingerprint>","tool":"..","cost":n,"at":ms}
//   {"v":1,"op":"settled"|"refused"|"dismissed","id":"..","code"?:"..","at":ms}
// - `owed`: a charge its store failed definitively (it did not land): the
//   settler charges it, exactly once (the ledger keeps, per source, the
//   highest seq it settled: lib/metering/local-provider.js settleOwed).
// - `unsure`: a charge whose store may have taken it (a reply lost): never
//   settled automatically -- that could charge twice -- but listed for the
//   operator (countinghouse-meter journal), who settles or dismisses it.
// - `meter` is the ledger record's own hashed id (lib/key-fingerprint.js
//   meterId), as metering.json holds it: never the key, never said. What is
//   said of an entry is its key's fingerprint (`fp`, keyFingerprint) and id.
// - source: this process's own (the server id and a random part made at
//   start), so two processes on one data directory never share an id.
//
// Fail closed, both ways:
// - unwritable (an append failed): marked (lib/metering/charge-mark.js, as
//   the ledger is); billed calls are refused (check() answers
//   LEDGER_UNWRITABLE) until a probe succeeds -- an empty synced append to
//   the journal file and a probe file written in its directory, at most one
//   a second -- since a further loss could not be kept. Not known to be
//   writable until it is: the first billed call's check probes it before
//   the call runs, as the local ledger's does.
// - not readable, at start: billed calls and balance checks refused (a
//   balance would leave out what it owes), as the ledger's own split has it
//   (lib/metering/local-provider.js unusable):
//   - corrupt (a line that is not one, other than a torn last line):
//     LEDGER_CORRUPT until the runtime restarts -- a person repairs it; the
//     file is copied aside into <dir>/aside/ (a directory the runtime made,
//     with its marker; one copy of each content), never removed or
//     rewritten;
//   - a read that fails now (EIO, EACCES, a Windows sharing violation):
//     LEDGER_UNREADABLE (retryable), read again at most once a second by the
//     next check, and served once a read succeeds.
//   A torn LAST line (a crash mid-append) is no corruption: it is left out,
//   said once.
//
// Compaction: settled and dismissed entries taken out, open and refused
// ones kept, by a temp file and rename under the journal's own lock
// (<dir>/.lock), never truncated in place; every append takes that lock
// too, so a compaction never drops another process's line.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jsonFile = require('../store/json-file');
const {CountinghouseError, setRetryAfter} = require('../countinghouse-error');
const {chargeMark} = require('./charge-mark');
const {meterId, keyFingerprint} = require('../key-fingerprint');

// (the journal's directory under the runtime's own dir: dot-leading, as
// .server-id is, so it is never a module's name -- module-data safeName)
const DIR = '.billing-journal';
// (the largest time a Date holds, in ms either way)
const MAX_TIME = 8.64e15;
const FILE = 'journal.jsonl';
const ASIDE = 'aside';
const ASIDE_MARKER = '.made-by-countinghouse';
const RETRY_MS = 5000;
const OPEN_KINDS = ['owed', 'unsure'];
const CLOSE_KINDS = ['settled', 'refused', 'dismissed'];

const say = (level, line) => {
  try { require('../logger')[level](line); } catch (e) { /* no logger */ }
};

const fresh = () => ({
  dir: null,
  source: null,
  seq: 0,
  entries: new Map(),   // id -> {id, kind, meter, tool, cost, at, closed: null | {how, code}}
  mark: null,           // whether it can be written (chargeMark), once open
  unreadable: null,     // while it can't be read: {code, corrupt}
  readAt: -Infinity,    // (the last read again, on the mark's clock)
  clock: () => performance.now(),
  provider: null,       // the metering provider whose charges it keeps (pendingKind)
  now: () => Date.now()
});
let state = fresh();

const fileOf = () => path.join(state.dir, FILE);
const lockPathOf = () => state.dir;

// (an entry's id: '<source>:<seq>', seq a whole number from 1)
function idOk(id) {
  if (typeof(id) !== 'string') return false;
  const at = id.lastIndexOf(':');
  const seq = Number(id.slice(at + 1));
  return at > 0 && /^[1-9][0-9]*$/.test(id.slice(at + 1)) && Number.isSafeInteger(seq);
}
// (one line's fields, checked: anything else is no line of this journal)
function parsed(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return null; }
  // (a time that is no number, or one no Date can hold, is no line: a start
  // must never crash on one)
  if (o == null || typeof(o) !== 'object' || o.v !== 1 || !idOk(o.id) || !Number.isFinite(o.at) || Math.abs(o.at) > MAX_TIME) return null;
  if (OPEN_KINDS.includes(o.op)) {
    if (typeof(o.meter) !== 'string' || typeof(o.fp) !== 'string' || typeof(o.tool) !== 'string' || !Number.isFinite(o.cost)) return null;
    return o;
  }
  return CLOSE_KINDS.includes(o.op) ? o : null;
}

// The file as it is now -> {entries} | throws {code} (unreadable, or a bad
// line that is not the last). file: this process's journal unless given.
function readAll(file = fileOf()) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {entries: new Map(), torn: false};
    throw Object.assign(new Error(`could not be read (${e.code || 'ERROR'})`), {code: e.code || 'EIO'});
  }
  const lines = text.split('\n');
  // (text ending in a newline leaves one empty last part; anything else is a torn last line)
  const last = lines.pop();
  const torn = last !== '';
  const entries = new Map();
  for (const line of lines) {
    if (line === '') continue;
    const o = parsed(line);
    if (o == null) throw Object.assign(new Error('holds a line that is not one'), {code: 'ECORRUPT'});
    if (OPEN_KINDS.includes(o.op)) {
      if (!entries.has(o.id)) entries.set(o.id, {id: o.id, kind: o.op, meter: o.meter, fp: o.fp, tool: o.tool, cost: o.cost, at: o.at, closed: null});
    } else {
      // (the first close counts, but an operator's dismiss of a refused one)
      const e = entries.get(o.id);
      if (e != null && (e.closed == null || (e.closed.how === 'refused' && o.op === 'dismissed'))) e.closed = {how: o.op, code: o.code, at: o.at};
    }
  }
  return {entries, torn};
}

// A corrupt journal's copy, kept for the operator in a
// directory the runtime made (its marker written first): never removed.
function copyAside() {
  const aside = path.join(state.dir, ASIDE);
  try {
    fs.mkdirSync(aside, {mode: 0o700});
    fs.writeFileSync(path.join(aside, ASIDE_MARKER), JSON.stringify({v: 1, made: 'billing journal aside'}), {mode: 0o600, flag: 'wx'});
  } catch (e) { if (e.code !== 'EEXIST') return null; }
  // (one copy of each content: a journal still corrupt at every start is
  // not copied again and again -- the copy already kept is named)
  let bytes;
  try { bytes = fs.readFileSync(fileOf()); } catch (e) { return null; }
  try {
    for (const name of fs.readdirSync(aside)) {
      if (!/^journal\..*\.jsonl$/.test(name)) continue;
      const kept = path.join(aside, name);
      try { if (fs.readFileSync(kept).equals(bytes)) return kept; } catch (e) { /* another one */ }
    }
  } catch (e) { return null; }
  const to = path.join(aside, `journal.${state.now()}-${process.pid}.jsonl`);
  try { jsonFile.writeSynced(to, bytes, {exclusive: true}); return to; } catch (e) { return null; }
}

// Open the journal in `dir` (made 0700 if absent) for this process.
// opts: {dir, serverId, provider, now (the entries' wall clock), clock (the
// mark's monotonic one)}. Never throws: an unreadable
// journal is a state, said, that refuses billed calls.
function configure(opts) {
  state = fresh();
  state.dir = opts.dir;
  state.provider = opts.provider != null ? opts.provider : null;
  if (typeof(opts.now) === 'function') state.now = opts.now;
  if (typeof(opts.clock) === 'function') state.clock = opts.clock;
  state.source = `${opts.serverId}.${crypto.randomBytes(8).toString('hex')}`;
  const dir = state.dir;
  state.mark = chargeMark({
    now: opts.clock,
    unproven: true,
    // (the journal file itself, as an append opens it -- an empty append,
    // synced: a directory that takes a write is not enough when the file
    // can't be opened -- and the directory's own probe, a file written
    // whole, for room: under one try of the journal's lock, never waiting
    // on a billed call's path. A lock busy now -- another process's
    // ordinary append -- is no failure: the directory's probe alone
    // answers, so billed calls are never refused for it)
    probe: (cb) => {
      let release;
      try { release = jsonFile.tryLock(dir); } catch (e) { return cb(e); }
      if (jsonFile.isBusy(release)) return jsonFile.probeWrite(dir, cb);
      let err = null;
      try { jsonFile.appendSynced(path.join(dir, FILE), ''); } catch (e) { err = e; } finally { release(); }
      if (err != null) return cb(err);
      return jsonFile.probeWrite(dir, cb);
    },
    refusal: () => setRetryAfter(new CountinghouseError('LEDGER_UNWRITABLE'), RETRY_MS, RETRY_MS),
    marked: (code) => `billing journal: ${path.join(dir, FILE)} could not be written (${code}); charged calls are refused until it can be: check the disk (space, permissions)`,
    cleared: () => `billing journal: ${path.join(dir, FILE)} can be written again; charged calls are served`
  });
  try { fs.mkdirSync(state.dir, {recursive: true, mode: 0o700}); } catch (e) { /* the read below says it */ }
  readIn();
}

// The file read in: its entries, and what is open said; or the state it
// can't be read in, said once (corrupt: copied aside, for good; a read
// that failed: read again later, by check()). -> whether it was read
function readIn() {
  let read;
  state.readAt = state.clock();
  try {
    read = readAll();
  } catch (e) {
    if (e.code === 'ECORRUPT') {
      state.unreadable = {code: e.code, corrupt: true};
      const aside = copyAside();
      say('E', `billing journal: ${e.message}; charged calls and balance checks are refused until it is repaired or moved away${aside != null ? `; a copy is kept at ${aside}` : ''}`);
    } else if (state.unreadable == null || state.unreadable.code !== e.code) {
      state.unreadable = {code: e.code, corrupt: false};
      say('E', `billing journal: ${e.message}; charged calls and balance checks are refused until it can be read`);
    }
    return false;
  }
  // (lines this process appended while it could not be read are in the file too)
  state.entries = read.entries;
  if (read.torn) say('W', 'billing journal: its last line was cut short (a stop mid-write); it is left out');
  const was = state.unreadable;
  if (was != null) say('I', 'billing journal: can be read again; charged calls and balance checks are served');
  state.unreadable = null;
  // (read again after a failed read: its owed entries settled now, as at a
  // start -- the settler's first round found none)
  if (was != null && owedToSettle().length > 0) {
    try { require('./settler').nudge(); } catch (e) { /* settled at the next lost charge's nudge */ }
  }
  const open = openEntries();
  if (open.length > 0) say('W', `billing journal: ${open.length} charge${open.length === 1 ? '' : 's'} owed or unsure since ${new Date(Math.min(...open.map((e) => e.at))).toISOString()}`);
  return true;
}

// The refusal its reading leaves, read again first when a read failed and a
// second has passed -> null | LEDGER_CORRUPT | LEDGER_UNREADABLE
const REREAD_MS = 1000;
function readRefusal() {
  if (state.dir == null || state.unreadable == null) return null;
  if (!state.unreadable.corrupt && state.clock() - state.readAt >= REREAD_MS) readIn();
  if (state.unreadable == null) return null;
  return new CountinghouseError(state.unreadable.corrupt ? 'LEDGER_CORRUPT' : 'LEDGER_UNREADABLE');
}

// A billed call's check -> callback(null) when it may run as far as the
// journal goes, else callback(the refusal): LEDGER_CORRUPT or
// LEDGER_UNREADABLE while it can't be read (readRefusal), LEDGER_UNWRITABLE
// (retryable) while a further loss could not be kept. Not open: nothing to
// keep, null.
function check(callback) {
  if (state.dir == null) return callback(null);
  const refusal = readRefusal();
  if (refusal != null) return callback(refusal);
  return state.mark.check(callback);
}
// A balance check's -> null, or readRefusal's while the journal can't be
// read (what the key owes is unknown); one that can't be written loses
// nothing a balance shows.
function balanceRefusal() {
  return readRefusal();
}

// Lines appended to the journal in `dir`, under its lock, synced. A torn
// last line left by a stop mid-append is taken off first (the file
// rewritten without it, by a temp file and rename), so a new line never
// joins it into one that can't be read.
// (its lock taken over before the repair's rename or before the append:
// nothing renamed or appended, and the whole of it done once more under a
// fresh hold, as the store's own writes are, so the taker's lines are read
// in -- the line not yet written, a retry can't double it. Residual: the
// gap between the append's check and its write, which a stall past the
// stale bound would have to land in.)
function appendLinesAt(dir, objs) {
  const file = path.join(dir, FILE);
  const once = () => jsonFile.withStoreLock(dir, () => {
    let text = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (text != null && text !== '' && !text.endsWith('\n')) {
      rewrite(file, text.slice(0, text.lastIndexOf('\n') + 1), dir);
      say('W', 'billing journal: its last line was cut short (a stop mid-write); it is taken off before the next line');
    }
    if (beforeAppend != null) beforeAppend(file);
    jsonFile.assertHeld(dir);
    jsonFile.appendSynced(file, objs.map((o) => `${JSON.stringify(o)}\n`).join(''));
  });
  try { once(); } catch (e) {
    if (e.code !== 'ELOCKLOST') throw e;
    say('W', 'billing journal: its lock was taken over before its lines went in (ELOCKLOST); done again under a new hold');
    once();
  }
}
const appendLine = (o) => appendLinesAt(lockPathOf(), [o]);
let beforeRename = null;   // (this file's tests: run just before the hold is checked, forTests.beforeRename)
let beforeAppend = null;   // (and before an append's check, forTests.beforeAppend)
// `file` replaced by `text`: a temp file written synced, renamed over it --
// only while this process still holds the lock at lockPath (the same path
// string withStoreLock was given): its hold taken over since the read
// (ELOCKLOST), nothing is renamed and the journal stays as it was, the
// taker's lines on it. No hold at all (ENOHOLD) is this file's bug: said.
function rewrite(file, text, lockPath) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    jsonFile.writeSynced(tmp, Buffer.from(text));
    if (beforeRename != null) beforeRename(file);
    try { jsonFile.assertHeld(lockPath); } catch (e) {
      if (e.code === 'ENOHOLD') say('E', 'billing journal: a rewrite without its lock held (a bug); nothing renamed');
      throw e;
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* never made */ }
    throw e;
  }
  // (the rename is durable once the directory is: best effort, as the
  // store's own writes -- not possible on Windows, nor under a model that
  // refuses it)
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (dirErr) { /* a platform that cannot fsync a directory */ }
}

// A lost charge kept -> its id. kind: 'owed' (the store failed it
// definitively) or 'unsure' (it may have landed). Throws when it can't be
// kept: the journal is then marked (check() refuses) and the caller says
// the charge was not journaled.
function owe({meter, fp, tool, cost, kind}) {
  if (state.dir == null) throw Object.assign(new Error('the billing journal is not open'), {code: 'ENOJOURNAL'});
  if (!OPEN_KINDS.includes(kind)) throw new Error(`billing journal: no kind ${kind}`);
  state.seq += 1;
  const id = `${state.source}:${state.seq}`;
  const o = {v: 1, op: kind, id, meter: String(meter), fp: String(fp), tool: String(tool), cost: Number(cost), at: state.now()};
  try { appendLine(o); } catch (e) {
    state.mark.mark(e);
    throw e;
  }
  state.entries.set(id, {id, kind, meter: o.meter, fp: o.fp, tool: o.tool, cost: o.cost, at: o.at, closed: null});
  return id;
}

// A charge its store failed after the call ran, kept: called by the one
// funnel every charge goes through (lib/countinghouse-interface.js
// recordCall), with the store's own answer, before the charge is released
// or said. The provider places the error (lostKind: 'owed' when it surely
// did not land; anything it can't place is 'unsure', never 'owed', so a
// double charge is impossible by construction). A charge of nothing (0, or
// not a number) is not kept. What happened is marked on the error, not
// enumerable (journalOf reads it), so each site's lost-charge line says it.
const MARK = 'billingJournal';
function keepLost(provider, apiKey, tool, cost, err) {
  if (state.dir == null || err == null || typeof(err) !== 'object') return;
  if (typeof(cost) !== 'number' || !Number.isFinite(cost) || cost === 0) return;
  let kind = 'unsure';
  try { if (provider != null && typeof(provider.lostKind) === 'function' && provider.lostKind(err) === 'owed') kind = 'owed'; } catch (e) { /* unplaced: unsure */ }
  let mark;
  try {
    mark = {id: owe({meter: meterId(apiKey), fp: keyFingerprint(apiKey), tool, cost, kind}), kind};
  } catch (e) {
    mark = {not: (e != null && e.code) || 'ERROR'};
  }
  try { Object.defineProperty(err, MARK, {value: mark, enumerable: false, configurable: true}); } catch (e) { /* a frozen error: said without it */ }
}
// -> what the journal did with a lost charge's error: null (no journal),
// {id, kind} (kept), or {not: code} (it could not be kept)
const journalOf = (err) => ((err != null && typeof(err) === 'object' && err[MARK] != null) ? err[MARK] : null);

// What the journal did, as a lost charge's line says it ('' for nothing)
function noteOf(mark) {
  if (mark == null) return '';
  if (mark.not != null) return `not journaled (${mark.not})`;
  return mark.kind === 'owed'
    ? `journaled as ${mark.id}, owed: settled once the ledger takes it`
    : `journaled as ${mark.id}, unsure: it may have landed, so it is left for the operator (countinghouse-meter journal)`;
}

// The charges still pending when the runtime exits (lib/shutdown.js: at the
// drain's charges bound, or at a second signal), kept before the exit says
// them: [{id: the key's fingerprint, meter, tool, cost}] -> a note for each, in order ('' with no
// journal). Kept as the provider places a charge it never heard back from
// (pendingKind: 'owed' only when it can't have landed), else unsure.
function keepPending(charges) {
  // (each charge kept once: an exit path that runs again -- a drain whose
  // exit threw, said again from its catch -- finds the same record, and a
  // second owed entry would settle twice)
  const todo = charges.filter((c) => typeof(c.journalNote) !== 'string');
  const notes = keepAllPending(todo);
  todo.forEach((c, i) => {
    try { Object.defineProperty(c, 'journalNote', {value: notes[i], enumerable: false}); } catch (e) { /* kept, noted without it */ }
  });
  return charges.map((c) => (typeof(c.journalNote) === 'string' ? c.journalNote : notes[todo.indexOf(c)]));
}
// (all in one append, under one wait for the lock: a second signal's stop
// waits once, never once per charge)
function keepAllPending(list) {
  if (state.dir == null) return list.map(() => '');
  let kind = 'unsure';
  try { if (state.provider != null && typeof(state.provider.pendingKind) === 'function' && state.provider.pendingKind() === 'owed') kind = 'owed'; } catch (e) { /* unplaced: unsure */ }
  const kept = [];
  const objs = [];
  for (const c of list) {
    // (a charge of nothing, or one never to be kept: a read refused when its charge fails)
    if (c.keep === false || typeof(c.cost) !== 'number' || !Number.isFinite(c.cost) || c.cost === 0) { kept.push(null); continue; }
    state.seq += 1;
    const o = {v: 1, op: kind, id: `${state.source}:${state.seq}`, meter: String(c.meter), fp: String(c.id), tool: String(c.tool), cost: c.cost, at: state.now()};
    kept.push(o);
    objs.push(o);
  }
  if (objs.length === 0) return list.map(() => '');
  try {
    appendLinesAt(lockPathOf(), objs);
  } catch (e) {
    state.mark.mark(e);
    return kept.map((o) => (o == null ? '' : noteOf({not: (e != null && e.code) || 'ERROR'})));
  }
  for (const o of objs) state.entries.set(o.id, {id: o.id, kind, meter: o.meter, fp: o.fp, tool: o.tool, cost: o.cost, at: o.at, closed: null});
  return kept.map((o) => (o == null ? '' : noteOf({id: o.id, kind})));
}

// An entry closed: how one of 'settled', 'refused' (its record can't take
// it: kept for the operator, never tried again) or 'dismissed' (the
// operator's). -> true when written
function close(id, how, code) {
  const e = state.entries.get(id);
  if (e == null || e.closed != null || !CLOSE_KINDS.includes(how)) return false;
  const o = Object.assign({v: 1, op: how, id, at: state.now()}, code != null ? {code: String(code)} : {});
  try { appendLine(o); } catch (err) {
    say('E', `billing journal: ${id} could not be marked ${how} (${err.code || 'ERROR'}); it is ${how === 'settled' ? 'settled in the ledger, and the ledger refuses it again' : 'still open'}`);
    // (it can't be written: a further loss couldn't be kept either)
    state.mark.mark(err);
    return false;
  }
  e.closed = {how, code, at: o.at};
  return true;
}

// The entries still open, owed and unsure, in their order of writing
function openEntries() {
  return Array.from(state.entries.values()).filter((e) => e.closed == null);
}
// The owed ones the settler takes: per source, in seq order
function owedToSettle() {
  const seqOf = (id) => Number(id.slice(id.lastIndexOf(':') + 1));
  const srcOf = (id) => id.slice(0, id.lastIndexOf(':'));
  return openEntries().filter((e) => e.kind === 'owed')
    .sort((a, b) => (srcOf(a.id) === srcOf(b.id) ? seqOf(a.id) - seqOf(b.id) : (srcOf(a.id) < srcOf(b.id) ? -1 : 1)));
}

// The file rewritten without what is done -- settled and dismissed
// entries -- by a temp file and rename under the journal's lock: what is
// open stays, and refused entries stay for the operator until dismissed.
// So a meterId stays in the file only while its entry is open or refused,
// however long another entry stays open. The file is read again first,
// under that lock: another process's line (appended under the same lock)
// is taken in, and so is a close another process wrote (the meter command
// settling or dismissing an entry). -> whether it was rewritten
const lineOf = (e) => {
  const open = `${JSON.stringify({v: 1, op: e.kind, id: e.id, meter: e.meter, fp: e.fp, tool: e.tool, cost: e.cost, at: e.at})}\n`;
  if (e.closed == null || e.closed.how !== 'refused') return open;
  return `${open}${JSON.stringify(Object.assign({v: 1, op: 'refused', id: e.id, at: e.closed.at}, e.closed.code != null ? {code: String(e.closed.code)} : {}))}\n`;
};
function compact() {
  if (state.dir == null || state.unreadable != null) return false;
  let done = false;
  try {
    jsonFile.withStoreLock(lockPathOf(), () => {
      const read = readAll();
      for (const [id, e] of read.entries) {
        const known = state.entries.get(id);
        if (known == null) state.entries.set(id, e);
        else if (e.closed != null) known.closed = e.closed;
      }
      const all = Array.from(read.entries.values());
      const keep = all.filter((e) => e.closed == null || e.closed.how === 'refused');
      if (keep.length === all.length && !read.torn) return;
      rewrite(fileOf(), keep.map(lineOf).join(''), lockPathOf());
      for (const [id, e] of state.entries) if (e.closed != null && e.closed.how !== 'refused') state.entries.delete(id);
      done = true;
    });
  } catch (e) {
    if (e.code === 'ELOCKLOST') say('W', 'billing journal: could not be compacted: its lock was taken over (ELOCKLOST); the journal is left as it was, and compacted next round');
    else say('W', `billing journal: could not be compacted (${e.code || 'ERROR'}); tried again later`);
  }
  return done;
}

// For the meter command (bin/countinghouse-meter.js journal), another process
// than the runtime's, on the journal in `dir` (<own dir>/.billing-journal):
// every entry and how it closed -> {entries: [...], torn} | throws {code}
// (ECORRUPT, or the read's own code); and one entry closed, appended under
// the journal's lock as the runtime's own lines are. Neither makes the file
// or its directory.
function listAt(dir) {
  const read = readAll(path.join(dir, FILE));
  return {entries: Array.from(read.entries.values()), torn: read.torn};
}
function closeAt(dir, id, how, code, now = Date.now()) {
  if (!CLOSE_KINDS.includes(how)) throw new Error(`billing journal: no close ${how}`);
  const o = Object.assign({v: 1, op: how, id: String(id), at: now}, code != null ? {code: String(code)} : {});
  appendLinesAt(dir, [o]);
}

module.exports = {
  configure, check, balanceRefusal, listAt, closeAt, owe, keepLost, journalOf, noteOf, keepPending, close, openEntries, owedToSettle, compact,
  isOpen: () => state.dir != null,
  // (a test's)
  resetForTests: () => { state = fresh(); beforeRename = null; beforeAppend = null; },
  forTests: {beforeRename: (fn) => { beforeRename = fn || null; }, beforeAppend: (fn) => { beforeAppend = fn || null; }},
  DIR, FILE, ASIDE, ASIDE_MARKER
};
