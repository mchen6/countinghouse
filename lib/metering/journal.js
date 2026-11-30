'use strict';
// The billing journal (R-billing-durable-journal; design and its amendment:
// a charge lost after its call ran is kept on disk, not only said, and
// settled once its store takes writes again.
//
// What it holds: one line per event, appended synced (lib/store/json-file.js
// appendSynced), in <own dir>/billing-journal/journal.jsonl:
//   {"v":1,"op":"owed"|"unsure","id":"<source>:<seq>","meter":"<meterId>","tool":"..","cost":n,"at":ms}
//   {"v":1,"op":"settled"|"refused"|"dismissed","id":"..","code"?:"..","at":ms}
// - `owed`: a charge its store failed definitively (it did not land): the
//   settler charges it, exactly once (the ledger keeps, per source, the
//   highest seq it settled: lib/metering/local-provider.js settleOwed).
// - `unsure`: a charge whose store may have taken it (a reply lost): never
//   settled automatically -- that could charge twice -- but listed for the
//   operator (countinghouse-meter journal), who settles or dismisses it.
// - `meter` is the ledger record's own hashed id (lib/key-fingerprint.js
//   meterId), as metering.json holds it: never the key, never said. What is
//   said of an entry is its key's fingerprint (given by the caller) and id.
// - source: this process's own (the server id and a random part made at
//   start), so two processes on one data directory never share an id.
//
// Fail closed, both ways:
// - unwritable (an append failed): marked; billed calls are refused
//   (usable() answers LEDGER_UNWRITABLE) until a probe of its directory
//   succeeds, since a further loss could not be kept.
// - unreadable at start (a line in the middle that is not one, or the file
//   unreadable): billed calls refused (LEDGER_UNREADABLE) for this process's
//   life; the file is copied aside into <dir>/aside/ (a directory the
//   runtime made, with its marker), never removed or rewritten. A torn LAST
//   line (a crash mid-append) is no corruption: it is left out, said once.
//
// Compaction: once every entry is closed, the file is rewritten empty by a
// temp file and rename under the journal's own lock (<dir>/.lock), never
// truncated in place; every append takes that lock too, so a compaction
// never drops another process's line.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jsonFile = require('../store/json-file');
const {CountinghouseError, setRetryAfter} = require('../countinghouse-error');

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
  unwritable: null,     // the code of the append that failed, while marked
  unreadable: null,     // the code that made it unreadable at start
  now: () => Date.now()
});
let state = fresh();

const fileOf = () => path.join(state.dir, FILE);
const lockPathOf = () => state.dir;

// (one line's fields, checked: anything else is no line of this journal)
function parsed(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return null; }
  if (o == null || typeof(o) !== 'object' || o.v !== 1 || typeof(o.id) !== 'string') return null;
  if (OPEN_KINDS.includes(o.op)) {
    if (typeof(o.meter) !== 'string' || typeof(o.tool) !== 'string' || !Number.isFinite(o.cost)) return null;
    return o;
  }
  return CLOSE_KINDS.includes(o.op) ? o : null;
}

// The file as it is now -> {entries} | throws {code} (unreadable, or a bad
// line that is not the last)
function readAll() {
  let text;
  try { text = fs.readFileSync(fileOf(), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {entries: new Map(), torn: false};
    throw Object.assign(new Error(`the billing journal could not be read (${e.code || 'ERROR'})`), {code: e.code || 'EIO'});
  }
  const lines = text.split('\n');
  // (text ending in a newline leaves one empty last part; anything else is a torn last line)
  const last = lines.pop();
  const torn = last !== '';
  const entries = new Map();
  for (const line of lines) {
    if (line === '') continue;
    const o = parsed(line);
    if (o == null) throw Object.assign(new Error('the billing journal holds a line that is not one'), {code: 'ECORRUPT'});
    if (OPEN_KINDS.includes(o.op)) {
      if (!entries.has(o.id)) entries.set(o.id, {id: o.id, kind: o.op, meter: o.meter, tool: o.tool, cost: o.cost, at: o.at, closed: null});
    } else {
      const e = entries.get(o.id);
      if (e != null && e.closed == null) e.closed = {how: o.op, code: o.code};
    }
  }
  return {entries, torn};
}

// A corrupt or unreadable journal's copy, kept for the operator in a
// directory the runtime made (its marker written first): never removed.
function copyAside() {
  const aside = path.join(state.dir, ASIDE);
  try {
    fs.mkdirSync(aside, {mode: 0o700});
    fs.writeFileSync(path.join(aside, ASIDE_MARKER), JSON.stringify({v: 1, made: 'billing journal aside'}), {mode: 0o600, flag: 'wx'});
  } catch (e) { if (e.code !== 'EEXIST') return null; }
  const to = path.join(aside, `journal.${state.now()}-${process.pid}.jsonl`);
  try { fs.copyFileSync(fileOf(), to, fs.constants.COPYFILE_EXCL); return to; } catch (e) { return null; }
}

// Open the journal in `dir` (made 0700 if absent) for this process.
// opts: {dir, serverId, now}. Never throws: an unreadable journal is a
// state, said, that refuses billed calls.
function configure(opts) {
  state = fresh();
  state.dir = opts.dir;
  if (typeof(opts.now) === 'function') state.now = opts.now;
  state.source = `${opts.serverId}.${crypto.randomBytes(4).toString('hex')}`;
  try { fs.mkdirSync(state.dir, {recursive: true, mode: 0o700}); } catch (e) { /* the read below says it */ }
  try {
    const read = readAll();
    state.entries = read.entries;
    if (read.torn) say('W', 'billing journal: its last line was cut short (a stop mid-write); it is left out');
  } catch (e) {
    state.unreadable = e.code;
    const aside = copyAside();
    say('E', `billing journal: ${e.message}; charged calls are refused until it is repaired or moved away${aside != null ? `; a copy is kept at ${aside}` : ''}`);
    return;
  }
  const open = openEntries();
  if (open.length > 0) say('W', `billing journal: ${open.length} charge${open.length === 1 ? '' : 's'} owed or unsure since ${new Date(Math.min(...open.map((e) => e.at))).toISOString()}`);
}

// -> null when a billed call may run as far as the journal goes, else the
// refusal (a further loss could not be kept, or the journal can't be read)
function usable() {
  if (state.dir == null) return null;
  if (state.unreadable != null) return new CountinghouseError('LEDGER_UNREADABLE');
  if (state.unwritable != null) return setRetryAfter(new CountinghouseError('LEDGER_UNWRITABLE'), RETRY_MS, RETRY_MS);
  return null;
}

function appendLine(o) {
  jsonFile.withStoreLock(lockPathOf(), () => jsonFile.appendSynced(fileOf(), `${JSON.stringify(o)}\n`));
}

// A lost charge kept -> its id. kind: 'owed' (the store failed it
// definitively) or 'unsure' (it may have landed). Throws when it can't be
// kept: the journal is then marked (usable() refuses) and the caller says
// the charge was not journaled.
function owe({meter, tool, cost, kind}) {
  if (state.dir == null) throw Object.assign(new Error('the billing journal is not open'), {code: 'ENOJOURNAL'});
  if (!OPEN_KINDS.includes(kind)) throw new Error(`billing journal: no kind ${kind}`);
  state.seq += 1;
  const id = `${state.source}:${state.seq}`;
  const o = {v: 1, op: kind, id, meter: String(meter), tool: String(tool), cost: Number(cost), at: state.now()};
  try { appendLine(o); } catch (e) {
    if (state.unwritable == null) say('E', `billing journal: could not be written (${e.code || 'ERROR'}); charged calls are refused until it can be`);
    state.unwritable = e.code || 'ERROR';
    throw e;
  }
  state.entries.set(id, {id, kind, meter: o.meter, tool: o.tool, cost: o.cost, at: o.at, closed: null});
  return id;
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
    return false;
  }
  e.closed = {how, code};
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

// Once every entry is closed: the file rewritten empty, by a temp file and
// rename under the journal's lock (another process's line, appended under
// the same lock, read again first: kept open, nothing rewritten)
function compact() {
  if (state.dir == null || state.unreadable != null) return false;
  if (openEntries().length > 0) return false;
  let done = false;
  try {
    jsonFile.withStoreLock(lockPathOf(), () => {
      const read = readAll();
      for (const [id, e] of read.entries) if (!state.entries.has(id)) state.entries.set(id, e);
      if (Array.from(read.entries.values()).some((e) => e.closed == null)) return;
      if (read.entries.size === 0 && !read.torn) return;
      const tmp = `${fileOf()}.tmp-${process.pid}`;
      try {
        jsonFile.writeSynced(tmp, Buffer.alloc(0));
        fs.renameSync(tmp, fileOf());
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch (_) { /* never made */ }
        throw e;
      }
      for (const [id, e] of state.entries) if (e.closed != null) state.entries.delete(id);
      done = true;
    });
  } catch (e) {
    say('W', `billing journal: could not be compacted (${e.code || 'ERROR'}); tried again later`);
  }
  return done;
}

// While marked unwritable: whether its directory takes a synced write now;
// one that does clears the mark. -> callback(null | err)
function probe(callback) {
  if (state.unwritable == null) return callback(null);
  return jsonFile.probeWrite(state.dir, (err) => {
    if (err == null) {
      state.unwritable = null;
      say('I', 'billing journal: can be written again; charged calls are served');
    }
    return callback(err);
  });
}

module.exports = {
  configure, usable, owe, close, openEntries, owedToSettle, compact, probe,
  isOpen: () => state.dir != null,
  // (a test's)
  resetForTests: () => { state = fresh(); },
  FILE, ASIDE, ASIDE_MARKER
};
