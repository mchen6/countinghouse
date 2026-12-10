'use strict';
// The kinds of report the module sandbox makes, and each one's budget.
// A module's reports are counted by kind, so one kind made in a loop can't
// hide a report of another. Past its budget a kind's reports aren't shown;
// how many weren't is said at the first, the tenth and the hundredth (a
// 'not-shown' report: its kind, the count so far and the latest target),
// and by the file broker again when it closes.
//
// The file broker uses one budget per module (lib/fs-broker/broker.js),
// a worker one for its lockdown's reports and identity's
// (lib/lean-worker.js, lib/module-lockdown.js), and the main thread
// one per worker for every report the worker sends (lib/worker-message.js):
// a worker's reports are read as untrusted. A name not listed here (one a
// module made up) shares the budget of 'other'.
//
// Loaded in a module worker by the lockdown and called after module code
// has run: what it uses is taken when this file loads.

// Listed by who makes them. test/sandbox/100-report-kinds.js reads lib/ for
// every kind a reporter names, and fails on one not listed here.
const KINDS = Object.freeze([
  // the file broker
  'check-failed', 'denied', 'escape', 'flags', 'internal-error', 'link-appeared', 'link-dangling', 'link-source',
  'link-unreadable', 'outside', 'readonly', 'special', 'unverified', 'win-stream',
  // the lockdown, and the worker's own boot (unguarded)
  'builtin', 'compile-cache', 'connect-check', 'connect-outside', 'descriptor', 'listen-path', 'loadFile', 'native',
  'net', 'redis', 'report', 'require', 'source-maps', 'unguarded', 'unguarded-late', 'uses', 'vm',
  // a peer's answer to an invoke it was never sent (lib/peer-worker.js)
  'peer-forged-reply'
]);
// The lockdown's reports named by what they guard (process.<key>,
// module.<key>): one kind each.
const FAMILIES = Object.freeze(['process.', 'module.']);
const OTHER = 'other';
const NOT_SHOWN = 'not-shown';
const BUDGET = 100;
const MILESTONES = Object.freeze([1, 10, 100]);
// (the main thread's for the 'not-shown' reports a worker sends, by the
// kind each names: as many as the worker makes for a kind)
const NOT_SHOWN_BUDGET = MILESTONES.length;
// a 'not-shown' report's target: the latest one not shown, cut to this
const LATEST_MAX = 512;

const StringCtor = String;
const StringSlice = Function.prototype.call.bind(String.prototype.slice);
const NumberIsSafeInteger = Number.isSafeInteger;

const LISTED = {__proto__: null};
for (let i = 0; i < KINDS.length; i++) LISTED[KINDS[i]] = true;

// rule -> its kind: a listed name, a family's, else 'other'
function kindOf(rule) {
  const r = StringCtor(rule);
  if (LISTED[r] === true) return r;
  for (let i = 0; i < FAMILIES.length; i++) {
    const f = FAMILIES[i];
    if (r.length > f.length && StringSlice(r, 0, f.length) === f) return `${f}*`;
  }
  return OTHER;
}

const isMilestone = (n) => {
  for (let i = 0; i < MILESTONES.length; i++) if (MILESTONES[i] === n) return true;
  return false;
};

// One module's (or worker's) budget. take(kind, target): true, to show the
// report; else null, or a 'not-shown' report to make in its place,
// {kind, count, latest}. pending(): the 'not-shown' reports not yet made
// for what was hidden since the last (for a close).
function budget(perKind = BUDGET) {
  const kinds = {__proto__: null};
  const at = (kind) => {
    let k = kinds[kind];
    if (k === undefined) {
      k = {__proto__: null, shown: 0, hidden: 0, said: 0, latest: ''};
      kinds[kind] = k;
    }
    return k;
  };
  return {
    take(kind, target) {
      const k = at(kind);
      if (k.shown < perKind) {
        k.shown++;
        return true;
      }
      k.hidden++;
      k.latest = StringSlice(StringCtor(target), 0, LATEST_MAX);
      if (!isMilestone(k.hidden)) return null;
      k.said = k.hidden;
      return {kind: kind, count: k.hidden, latest: k.latest};
    },
    pending() {
      const out = [];
      for (const kind in kinds) {
        const k = kinds[kind];
        if (k.hidden > k.said) {
          k.said = k.hidden;
          out[out.length] = {kind: kind, count: k.hidden, latest: k.latest};
        }
      }
      return out;
    }
  };
}

// A 'not-shown' report a worker sent, read as untrusted: its kind one of
// the list's (else 'other'), its count a safe non-negative integer (else
// null: the report is dropped), its latest a string, cut.
function readNotShown(kind, count, latest) {
  if (typeof(count) !== 'number' || !NumberIsSafeInteger(count) || count < 0) return null;
  return {kind: typeof(kind) === 'string' ? kindOf(kind) : OTHER, count: count,
    latest: StringSlice(typeof(latest) === 'string' ? latest : '', 0, LATEST_MAX)};
}

module.exports = Object.freeze({KINDS, FAMILIES, OTHER, NOT_SHOWN, BUDGET, NOT_SHOWN_BUDGET, MILESTONES, kindOf, budget, readNotShown});
