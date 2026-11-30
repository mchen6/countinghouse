'use strict';
// Whether a provider's charges can be recorded now (the owner's decision,
// 11-27: a billed call runs only while its charge can be recorded). A charge
// that fails -- the local ledger's write, Redis's answer -- marks the
// provider: the next billed call is refused retryably. While marked, at most
// one probe every PROBE_MS (the provider's own write: the local ledger
// written whole, a Redis probe key set, a key's own record written by zero);
// one that succeeds clears the mark and the call goes on; between
// probes the mark refuses without touching the store (a full disk's ledger is
// not rewritten on every billed call). The mark and its clearing are each
// said once, at error and at info: the provider's own words.
//
// A check that comes while a probe is out is refused at once (the store
// is never asked twice at the same time), and the next probe waits a second
// from the last one's end, so a stalled store isn't probed again until its
// probe has answered.
//
// opts: {probe(cb) -> cb(err), refusal({probing, err}) -> the
// CountinghouseError to answer (probing: a probe is out, so its outcome isn't
// known yet; err: the asker's own probe's failure, when it failed),
// marked(code) -> the line said when the mark is set, cleared() -> the line
// said when it clears, now() -> ms: monotonic unless given (a test's),
// unproven: true -> the store is not known to take a write until one does:
// the first check probes before it answers (firstProbe(cb), else probe),
// and a probe that fails marks (said as any mark), one that succeeds proves
// it (nothing said). A check that comes while that probe is out is refused
// as any check during a probe is, so a firstProbe that answers later than
// at once refuses the calls that meet it: the local ledger's answers at
// once (lib/store/json-file.js probeWrite)}.
// (the local ledger's: a store that can't be written from the start -- a
// directory the process may not write, a Node whose permission model
// refuses its sync -- refuses the first billed call before it runs, never
// after running it uncharged)
const PROBE_MS = 1000;

// (an error's code, as a log line may name it: code-shaped only, never a
// store's message)
function codeOf(err) {
  return (err != null && typeof(err.code) === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code)) ? err.code : 'ERROR';
}

// (said through the logger; a bare process has none, and a log line is
// never a charge's error)
const LOG = require('../logger');
function say(level, line) {
  try { LOG[level](line); } catch (e) { /* no logger */ }
}

function chargeMark(opts) {
  // (a monotonic clock: a wall clock stepped back would refuse every billed
  // call, unprobed, until it caught up)
  const now = typeof(opts.now) === 'function' ? opts.now : () => performance.now();
  let marked = false;
  let lastProbe = 0;
  let probing = false;   // (a probe in flight: every check meanwhile is refused)
  // (bumped by every failure: a probe clears the mark only if none came
  // while it was out)
  let failures = 0;
  let code = null;   // (the last failure's code)
  let unproven = opts.unproven === true;
  const mark = (err) => {
    failures++;
    code = codeOf(err);
    unproven = false;
    if (marked) return;
    marked = true;
    lastProbe = now();
    say('E', opts.marked(codeOf(err)));
  };
  const clear = () => {
    if (!marked) return;
    marked = false;
    say('I', opts.cleared());
  };
  // -> cb(null) when a charge can be recorded, else cb(the refusal)
  const check = (cb) => {
    if (!marked && !unproven) return cb(null);
    if (probing) return cb(opts.refusal({probing: true}));
    if (marked && now() - lastProbe < PROBE_MS) return cb(opts.refusal({probing: false}));
    probing = true;
    const at = failures;
    // (an unproven store's first probe: a failure marks it, a success
    // proves it; a mark meanwhile, a charge's, already decided it)
    const first = !marked;
    const done = (err) => {
      if (!probing) return;
      probing = false;
      lastProbe = now();
      const ok = (err == null && failures === at);
      if (first) {
        if (ok) unproven = false;
        else if (!marked) mark(err);
      } else if (ok) clear();
      // (the asker's own answer: its throw is its own, never the mark's)
      try { cb(ok ? null : opts.refusal({probing: false, err})); } catch (e) { say('E', e); }
    };
    // (a probe that throws is a probe that failed: never one left out for good)
    const probe = (first && typeof(opts.firstProbe) === 'function') ? opts.firstProbe : opts.probe;
    try { return probe(done); } catch (e) { return done(e); }
  };
  return {mark, check, clear, marked: () => marked, code: () => code};
}

module.exports = {chargeMark, codeOf, PROBE_MS};
