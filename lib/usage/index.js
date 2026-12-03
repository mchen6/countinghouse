'use strict';
// Boundary counters and usage records (local-mode spec §5). Two counting
// points, both on the main thread:
//
//   In:  the remote client (RC1, A's) calls recordIn(call, {server, module,
//        tool, bytes, ms, outcome, credential}) for every call to a
//        declared server it makes on behalf of tools/call `call`; `module` is
//        the friendlyName of the module that made it (the access module).
//        It is optional, and the report groups by it.
//   Out: the gateway calls recordOut(call, {tool, bytes, ms, outcome})
//        with the counts of a listed module's tools/call result: its text
//        content after output validation, not the receipt sentence.
//
// beginCall({scenario, tool, caller}) opens a call (scenario: the top-level
// module whose tool it is, the record's `scenario`; a record written before
// M6 says `pack`, and is read the same): `call` is a per-process
// counter, and `caller` the opaque caller id (R2-1's u_..., or the one local
// id in the single-identity profile), never a key or a user name. Every
// record is kept in memory at once, so a report a second later sees it, and,
// with a usage directory, appended as it happens to
// <usageDir>/<YYYY-MM-DD>/<pid>-<startMs>.jsonl, one JSON object per line. A
// crash loses at most the line being written. No credential value and no
// content is ever recorded: a credential is the name of the variable it came
// from.
//
// The receipt of a call sums its In records with its Out record: {calls,
// bytesIn, bytesOut, servers}. The gateway puts it in the
// result's _meta['countinghouse/receipt'] and its sentence in a second text
// block (reviewer, 2026-11-11).
const fs = require('fs');
const {serverLabel} = require('./labels');
// An error code's form: never text.
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const {CODES} = require('../error-catalogue');
// An error result's code as recorded: the runtime's catalogue code; a code a
// module chose (it could carry data) as MODULE_ERROR; none as NO_CODE;
// anything else as OTHER. A module's refusal (an error it raised through
// ctx.error with kind 'caller') as MODULE_REFUSED, counted apart from the
// errors (lib/usage/report.js), never in the runtime's catalogue (a module may
// use the code). Never the code a module gave, never text.
function recordedCode(outcome, code) {
  // (a module's refusal -- ctx.error, kind 'caller': MODULE_REFUSED, never the code it chose)
  if (outcome === 'refused') return 'MODULE_REFUSED';
  if (outcome !== 'error') return undefined;
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(CODES, code)) return code;
  if (code == null) return 'NO_CODE';
  if (typeof code !== 'string' || !ERROR_CODE.test(code)) return 'OTHER';
  return 'MODULE_ERROR';
}
const path = require('path');

// A text's size: UTF-8 bytes. (Never its lines: a JSON answer is one line
// however large, so a count of them says nothing of what was read.)
const textBytes = (text) => (text == null ? 0 : Buffer.byteLength(String(text), 'utf8'));

const n = (x) => x.toLocaleString('en-US');
// (one that rounds up to the next unit is said in it)
function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = (bytes / 1024).toFixed(1);
  return Number(kb) < 1024 ? `${kb} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// "read 3.1 MB in 14 calls to github and 2 to linear; 2.4 KB reached the
// model." `perServer`: {server: calls}. Never "saved".
// `mapped`: the servers whose calls went to an acceptance stand-in, each
// marked "(acceptance stand-in)".
function receiptSentence(receipt, perServer, mapped = new Set()) {
  const media = receipt.inlineBytesOut > 0 ? `, and ${size(receipt.inlineBytesOut)} inline (images, audio, files)` : '';
  const linked = receipt.linkedBytesOut > 0 ? `; ${size(receipt.linkedBytesOut)} stored behind links` : '';
  return `${readSentence(receipt, perServer, mapped)}; ${size(receipt.bytesOut)} reached the model${media}${linked}.`;
}

// The receipt's words beside the read half: a failed or refused call's
// (finishToolCall, lib/usage/receipt.js), and the floor's, said while a server
// call the call made was still running when it answered (its figures are
// then the least it read: a server call that ends later is never recorded).
// One place, so the words are changed together.
const WORDS = {
  refused: 'the module refused the request',
  failed: 'the call failed',
  coded: (code) => `the call failed (${code})`,
  // (the sentence's end, its full stop the frame's: lib/usage/receipt.js)
  tail: 'only this answer reached the model',
  // on the verb: "read at least 7 B in 1 call to probe"
  floor: 'at least ',
  running: '(some calls were still running)',
  noneYet: 'no server call had answered yet',
  // a call that took a direct peer hop (directHopMatched): a part's server
  // calls over it are not counted, so the read half says so, alone or after
  // what was counted, and never "no server was called"; never a number
  direct: 'server calls made through direct channels are not counted',
  directBeside: ', and server calls made through direct channels are not counted'
};

// Its first half, what was read: "read 3.1 MB in 14 calls to github and 2 to
// linear", or "no server was called" (ctx.usage(), so far). A receipt taken
// while a server call still ran (complete: false) says its figures are a
// floor.
function readSentence(receipt, perServer, mapped = new Set()) {
  if (receipt.complete === false) {
    return withDirect(receipt, receipt.calls === 0 ? `${WORDS.noneYet} ${WORDS.running}` : `${counted(receipt, perServer, mapped, WORDS.floor)} ${WORDS.running}`);
  }
  return settledRead(receipt, perServer, mapped);
}
function settledRead(receipt, perServer, mapped) {
  return withDirect(receipt, receipt.calls === 0 ? null : counted(receipt, perServer, mapped));
}
// What was counted (null: nothing), and the direct channels' words when a
// direct hop was matched under the call.
function withDirect(receipt, said) {
  if (receipt.directHops !== true) return said != null ? said : 'no server was called';
  return said != null ? `${said}${WORDS.directBeside}` : WORDS.direct;
}
function counted(receipt, perServer, mapped, floor = '') {
  const calls = receipt.servers.map((s, i) => {
    const k = perServer[s] || 0;
    const name = serverLabel(s, mapped.has(s));
    return i === 0 ? `${n(k)} call${k === 1 ? '' : 's'} to ${name}` : `${n(k)} to ${name}`;
  });
  return `read ${floor}${size(receipt.bytesIn)} in ${calls.join(' and ')}`;
}

// An open call's server calls by server: {server: calls}.
function perServerOf(c) {
  const perServer = {};
  for (const r of c.in) perServer[r.server] = (perServer[r.server] || 0) + 1;
  return perServer;
}

// The usage file writer: one open descriptor per day directory, appended to as
// each record happens.
function fileWriter(usageDir, pid, startMs) {
  let openDay = null;
  let fd = null;
  return (record) => {
    const dayOf = record.t.slice(0, 10);
    if (dayOf !== openDay) {
      if (fd != null) { try { fs.closeSync(fd); } catch (_) { /* already closed */ } }
      const dir = path.join(usageDir, dayOf);
      fs.mkdirSync(dir, {recursive: true});
      fd = fs.openSync(path.join(dir, `${pid}-${startMs}.jsonl`), 'a');
      openDay = dayOf;
    }
    fs.appendFileSync(fd, `${JSON.stringify(record)}\n`);
  };
}

// A usage recorder. The runtime has one (lib/usage/runtime.js); tests make
// their own with a usage directory, pid, start time and clock of their choice.
//
// Bounded (review of #59): a call is open from beginCall to recordOut and
// then released, its receipt and sentence kept among the last FINISHED_MAX
// finished calls for the caller that asks right after; memory keeps the
// newest memoryMax records. With a usage directory the files are the record,
// and the report reads them, this process's own file included.
const MEMORY_MAX = 10000;
// the most rounds a question's record may say (lib/request-state.js MAX_ROUND)
const ASKED_ROUND_MAX = 16;
// who asked, as an asked record names it: three strings, each cut and with
// no control character, or nothing
const ASKER_TEXT_MAX = 128;
const {moduleText} = require('../module-text');
// (lib/module-text.js moduleText: the one rule, cut without splitting a pair)
const askerText = (s) => moduleText(s, ASKER_TEXT_MAX);
function askerOf(a) {
  if (a == null || typeof(a) !== 'object' || ![a.module, a.action, a.question].every((s) => typeof(s) === 'string')) return null;
  return {module: askerText(a.module), action: askerText(a.action), question: askerText(a.question)};
}
const FINISHED_MAX = 256;
function createUsage({usageDir = null, pid = process.pid, startMs = Date.now(), now = Date.now, memoryMax = MEMORY_MAX} = {}) {
  const memory = [];
  const calls = new Map(); // call -> {scenario, module, tool, caller, in: [], out: null}
  const finished = new Map(); // call -> {receipt, sentence}, the newest FINISHED_MAX
  const write = usageDir != null ? fileWriter(usageDir, pid, startMs) : null;
  let next = 0;

  const keep = (record) => {
    memory.push(record);
    if (memory.length > memoryMax) memory.splice(0, memory.length - memoryMax);
    if (write != null) {
      try { write(record); } catch (_) { /* a full disk loses the file line, never the call */ }
    }
  };
  // call -> its server calls begun and not yet ended (serverCallBegun); an
  // entry goes at zero
  const running = new Map();
  const open = (call) => {
    const c = calls.get(call);
    if (c == null) throw new Error(`usage: no call ${call} was begun`);
    return c;
  };

  return {
    process: `${pid}-${startMs}`,
    writesTo: usageDir,
    inFlight: () => calls.size,
    // Step 3c: the workers an open call is sent to (the gateway's and a task's
    // send, and each hop forwarded under it). Only they may state its id on a
    // hop (lib/usage/hop.js) or a remote message (A's step 5). A grant is
    // counted and returns its release (a hop's lasts while the hop runs); all
    // end with the call's Out record.
    grantCall(call, workerId) {
      const c = calls.get(call);
      if (c == null || workerId == null) return () => {};
      c.workers.set(workerId, (c.workers.get(workerId) || 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (c.workers.get(workerId) || 1) - 1;
        if (left > 0) c.workers.set(workerId, left); else c.workers.delete(workerId);
      };
    },
    ownsCall(call, workerId) {
      const c = calls.get(call);
      return c != null && workerId != null && (c.workers.get(workerId) || 0) > 0;
    },
    // A server call begun under an open call (lib/remote, once the call's id
    // is the main thread's own and every refusal is past): counted until its
    // release, so the call's receipt knows whether every server call it made
    // had ended when it answered. The release ends it once, however often it
    // is called (the answer's record and the call's finally both release).
    // A call not open: nothing counted, and its release does nothing.
    serverCallBegun(call) {
      if (!calls.has(call)) return () => {};
      running.set(call, (running.get(call) || 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (running.get(call) || 1) - 1;
        if (left > 0) running.set(call, left); else running.delete(call);
      };
    },
    serverCallsRunning: (call) => running.get(call) || 0,
    // A direct peer hop the broker matched under an open call (its root
    // token's id, the main thread's own: lib/call-tokens.js usageCallOf):
    // the part's server calls over it are not counted, and the receipt says
    // so (directHops, a fact, never a count). For a call not open: nothing,
    // and nothing said.
    directHopMatched(call) {
      const c = calls.get(call);
      if (c != null) c.directHops = true;
    },
    // An id this recorder minted whose call has ended (ids only go up).
    isFinished: (call) => Number.isInteger(call) && call >= 1 && call <= next && !calls.has(call),
    // session: the client session's opaque id (the shared runtime, B1 Task
    // 3), on each of the call's records beside caller; none, no field
    beginCall({scenario = null, module = null, tool, caller = null, session = null}) {
      if (session != null && typeof(session) !== 'string') throw new Error('usage: a session is its id');
      next += 1;
      calls.set(next, {scenario, module: typeof module === 'string' ? module : null, tool, caller, session, in: [], out: null, workers: new Map(), startedMs: now()});
      return next;
    },
    recordIn(call, {server, module, tool, bytes, ms, outcome, credential, mapped}) {
      const c = open(call);
      // mapped: the call went to an acceptance stand-in (--remoteOriginMap), so
      // the record can never be taken for a real measurement.
      const record = {t: new Date(now()).toISOString(), call, server, ...(typeof module === 'string' ? {module} : {}), tool, bytesIn: bytes, ms, outcome, credential: credential == null ? null : String(credential), ...(mapped === true ? {mapped: true} : {}), caller: c.caller, ...(c.session != null ? {session: c.session} : {})};
      c.in.push(record);
      keep(record);
    },
    // code: an error result's code (_meta['countinghouse/code']), as
    // recordedCode names it (usage report Part A).
    // outcome 'asked', with the call's round (every question's rounds
    // together: how late in the call it asked): the pass ended on a question
    // for the user (ctx.ask, lib/module-ask.js) and the call runs again on
    // the client's retry. No result and no error.
    // askedBy (M14): who really asked, {module, action, question}, on an
    // asked pass only: the dialog carries the listed module's name, and an
    // operator sees the part. Each a string, cut and cleaned.
    recordOut(call, {tool, bytes, inlineBytes = 0, linkedBytes = 0, ms, outcome, code, round, askedBy}) {
      const c = open(call);
      const named = recordedCode(outcome, code);
      const asked = outcome === 'asked' && Number.isInteger(round) && round >= 1 && round <= ASKED_ROUND_MAX;
      const who = outcome === 'asked' ? askerOf(askedBy) : null;
      const record = {t: new Date(now()).toISOString(), call, scenario: c.scenario, ...(c.module != null ? {module: c.module} : {}), tool, bytesOut: bytes,
        ...(Number.isInteger(inlineBytes) && inlineBytes > 0 ? {inlineBytesOut: inlineBytes} : {}),
        ...(Number.isInteger(linkedBytes) && linkedBytes > 0 ? {linkedBytesOut: linkedBytes} : {}), ms, outcome,
        ...(named !== undefined ? {code: named} : {}), ...(asked ? {round: round} : {}), ...(who != null ? {askedBy: who} : {}), caller: c.caller, ...(c.session != null ? {session: c.session} : {})};
      c.out = record;
      keep(record);
      const receipt = this.totals(call);
      const sentence = this.receiptSentenceOf(call);
      const read = this.readSentenceOf(call);
      calls.delete(call);
      finished.set(call, {receipt, sentence, read});
      if (finished.size > FINISHED_MAX) finished.delete(finished.keys().next().value);
      return receipt;
    },
    totals(call) {
      if (!calls.has(call) && finished.has(call)) return {...finished.get(call).receipt};
      const c = open(call);
      const servers = [...new Set(c.in.map((r) => r.server))];
      // The servers whose calls went to an acceptance stand-in, when any did.
      const standIn = [...new Set(c.in.filter((r) => r.mapped === true).map((r) => r.server))];
      return {
        ...(standIn.length > 0 ? {standIn} : {}),
        calls: c.in.length,
        bytesIn: c.in.reduce((s, r) => s + r.bytesIn, 0),
        bytesOut: c.out == null ? 0 : c.out.bytesOut,
        // an image or audio block's decoded bytes (M4), when there were any
        ...(c.out != null && c.out.inlineBytesOut > 0 ? {inlineBytesOut: c.out.inlineBytesOut} : {}),
        // a resource link's bytes, stored rather than sent (M6)
        ...(c.out != null && c.out.linkedBytesOut > 0 ? {linkedBytesOut: c.out.linkedBytesOut} : {}),
        servers,
        // a server call it made was still running: the figures are a floor
        ...(running.has(call) ? {complete: false} : {}),
        // a direct peer hop under it: its part's server calls are not counted
        ...(c.directHops === true ? {directHops: true} : {})
      };
    },
    // ctx.usage() (the reviewer, 2026-11-13): an open call's In side so far,
    // inner hops' server calls included (they record under the same id), as
    // a copy: totals() without its Out side, the calls per server, the
    // report's token estimate (bytes/4), and the receipt sentence's first
    // half, word for word. Never a key, an id, a caller or a credential's
    // name. Its Out side is measured when it returns, so it is not here.
    // Null for a call not open.
    soFar(call) {
      if (!calls.has(call)) return null;
      const totals = this.totals(call);
      const {standIn, calls: k, bytesIn} = totals;
      const servers = perServerOf(calls.get(call));
      return {
        ...(standIn != null ? {standIn} : {}),
        calls: k,
        bytesIn,
        tokensInEst: Math.round(bytesIn / 4),
        servers,
        // (so far, while the call runs: never the floor's words, which are the answer's)
        sentence: settledRead(totals, servers, new Set(standIn || []))
      };
    },
    receiptSentenceOf(call) {
      if (!calls.has(call) && finished.has(call)) return finished.get(call).sentence;
      const c = open(call);
      return receiptSentence(this.totals(call), perServerOf(c), new Set(c.in.filter((r) => r.mapped === true).map((r) => r.server)));
    },
    // The sentence's read half alone (a failed or refused call's receipt,
    // lib/usage/receipt.js), kept with the finished call's receipt.
    readSentenceOf(call) {
      if (!calls.has(call) && finished.has(call)) return finished.get(call).read;
      const c = open(call);
      return readSentence(this.totals(call), perServerOf(c), new Set(c.in.filter((r) => r.mapped === true).map((r) => r.server)));
    },
    // Every call still open ended as a cancelled one (B-shutdown-usage): at
    // exit, a task's pass a runner dropped or a tools/call still running
    // would otherwise leave its call begun and never ended. Nothing was sent
    // (0 bytes); its time is the time since it began. Synchronous
    // (the file is appended to as it happens). outcomeOf(call): the record
    // fields known for a call whose answer was still being written (a task's
    // pass that settled just before: {bytes, inlineBytes, linkedBytes,
    // outcome, code, kind}, lib/usage/receipt.js outFieldsOf), else none.
    // Each call on its own: one that cannot be recorded leaves the rest to
    // be. -> how many it ended.
    closeOpen(outcomeOf = null) {
      let ended = 0;
      for (const [call, c] of Array.from(calls)) {
        try {
          const known = typeof(outcomeOf) === 'function' ? outcomeOf(call) : null;
          this.recordOut(call, Object.assign({tool: c.tool, bytes: 0, ms: Math.max(0, now() - c.startedMs), outcome: 'cancelled'},
            known != null ? known : {}));
          ended++;
        } catch (_) {
          calls.delete(call);   // (never ended in the record; the rest still are)
        }
      }
      return ended;
    },
    // This process's records, oldest first (the report's memory source).
    records: () => memory.slice()
  };
}

module.exports = {createUsage, textBytes, receiptSentence, size, ERROR_CODE, WORDS};
