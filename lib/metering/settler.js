'use strict';
// The billing journal's settler (lib/metering/journal.js): its owed charges
// applied to the ledger once it takes writes, each exactly once (the
// provider's settleOwed compares and sets the record's `settled:<source>`
// in the same atomic step as the charge). Unsure entries are never settled
// here: they may have landed, so an operator decides (countinghouse-meter
// journal).
//
// One round at a time, in the background: billed calls never wait for it.
// A round first asks the provider whether a charge can be written now
// (chargeable, with no key: the ledger's own mark and its probe), so a store
// that is down is probed at the mark's pace, not hammered; then it settles
// the owed entries one at a time, per source in seq order
// (journal.owedToSettle), and stops at the first store failure, so no entry
// is settled ahead of an earlier one of its source (the record keeps only
// the highest seq settled). An entry its record can't take
// (LEDGER_RECORD_INVALID) is closed `refused`, said at error, and kept for
// the operator: never tried again in a loop. Each round ends by compacting
// the journal (what is done taken out). While anything owed is left, a
// round runs again every RETRY_MS.
const journal = require('./journal');

const RETRY_MS = 5000;

const say = (level, line) => {
  try { require('../logger')[level](line); } catch (e) { /* no logger */ }
};

const fresh = () => ({provider: null, running: false, timer: null, retryMs: RETRY_MS});
let state = fresh();

function schedule(ms) {
  if (state.provider == null || state.timer != null) return;
  state.timer = setTimeout(() => { state.timer = null; round(); }, ms);
  if (typeof(state.timer.unref) === 'function') state.timer.unref();
}

// One round -> callback() when it ends (a test's; the runtime's rounds
// answer no one)
function round(callback = () => {}) {
  const s = state;
  if (s.provider == null || s.running) return callback();
  const owed = journal.owedToSettle();
  if (owed.length === 0) {
    journal.compact();
    return callback();
  }
  s.running = true;
  const end = (again) => {
    s.running = false;
    journal.compact();
    if (again || journal.owedToSettle().length > 0) schedule(s.retryMs);
    return callback();
  };
  const next = (i) => {
    if (i >= owed.length) return end(false);
    const e = owed[i];
    let answered = false;
    const settled = (err, r) => {
      if (answered) return;
      answered = true;
      if (err != null && err.code === 'LEDGER_RECORD_INVALID') {
        if (journal.close(e.id, 'refused', err.code)) say('E', `billing journal: ${e.id} (${e.fp}, tool ${e.tool}, amount ${e.cost}) can't be settled: the key's usage record can't take it (${err.code}); it is kept for the operator (countinghouse-meter journal)`);
        return setImmediate(() => next(i + 1));
      }
      // (the store's own failure: it is marked by the provider, said there;
      // the round stops, so nothing of this source settles ahead of it)
      if (err != null) return end(true);
      if (journal.close(e.id, 'settled')) {
        say('I', r != null && r.applied === false
          ? `billing journal: ${e.id} (${e.fp}) was settled already; closed`
          : `billing journal: ${e.id} settled (${e.fp}, tool ${e.tool}, charged ${r != null && r.charged !== undefined ? r.charged : e.cost})`);
      }
      return setImmediate(() => next(i + 1));
    };
    try { s.provider.settleOwed(e, settled); } catch (err) { settled(err); }
  };
  try {
    return s.provider.chargeable(null, (refusal) => (refusal != null ? end(true) : next(0)));
  } catch (e) {
    return end(true);
  }
}

// Settling begins for this provider (one with settleOwed): a first round
// at once, in the background.
function start(provider) {
  state.provider = (provider != null && typeof(provider.settleOwed) === 'function') ? provider : null;
  schedule(0);
}

// A charge was just kept owed: a round within RETRY_MS (its store has just
// failed, so not at once).
function nudge() {
  schedule(state.retryMs);
}

module.exports = {start, nudge, round, RETRY_MS,
  // (a test's: any round's timer cleared, the provider forgotten or set
  // with no round begun)
  resetForTests: (o = {}) => {
    if (state.timer != null) clearTimeout(state.timer);
    state = fresh();
    if (o.retryMs != null) state.retryMs = o.retryMs;
    if (o.provider != null) state.provider = o.provider;
  }};
