'use strict';
// countinghouse-meter journal (bin/countinghouse-meter.js): the billing
// journal for an operator (lib/metering/journal.js).
//
//   countinghouse-meter journal --dataDir <dir>
//       lists what is open -- owed (the runtime settles it once its ledger
//       takes it), unsure (a charge that may have landed: the operator's to
//       settle or dismiss) -- and what was refused (the key's record couldn't
//       take it), each by its id, its key's fingerprint, tool, amount and
//       time; never a meter id, never a key
//   countinghouse-meter journal settle <id> --dataDir <dir> (--storePath <dir> | [--store redis] [--redisUrl <url>])
//       charges one unsure entry, once (a field of the entry's own in the
//       key's record, compared and set with the charge), then closes it
//   countinghouse-meter journal dismiss <id> --dataDir <dir>
//       closes one unsure entry without charging it, or takes a refused one
//       off the list once the operator has dealt with it
//
// --dataDir is the directory the runtime keeps its own files in: its
// --moduleDataPath, or ch-local's runtime's --storePath. The journal is
// <dataDir>/billing-journal/journal.jsonl. Only an unsure entry is settled
// here, and only an unsure or a refused one dismissed: an owed one is the
// runtime's (settling it here too could race its own settle); a refused one
// needs its record repaired first, then the balance set by hand
// (countinghouse-meter set), then its dismiss.
const path = require('path');
const journal = require('./journal');

const USAGE = [
  'usage: countinghouse-meter journal --dataDir <dir>',
  '       countinghouse-meter journal settle <id> --dataDir <dir> (--storePath <dir> | [--store redis] [--redisUrl <url>])',
  '       countinghouse-meter journal dismiss <id> --dataDir <dir>'
].join('\n');

// One entry, as a line: never its meter id
function line(e) {
  const what = e.closed != null && e.closed.how === 'refused' ? 'refused' : e.kind;
  const since = Number.isFinite(e.at) ? new Date(e.at).toISOString() : 'unknown';
  const tail = what === 'owed' ? 'the runtime settles it once its ledger takes it'
    : what === 'unsure' ? `it may have landed: check the key's balance, then settle or dismiss it`
      : `the key's record couldn't take it (${e.closed.code || 'refused'}): repair the record, set the balance by hand, then dismiss it`;
  return `${what.padEnd(7)} ${e.id}  ${e.fp}  tool ${e.tool}  amount ${e.cost}  since ${since}  -- ${tail}`;
}

// -> Promise of the exit code; out/fail: the command's own (fail exits 2)
async function run(argv, {out, fail, ledger}) {
  const op = argv._[1];
  if (op != null && op !== 'settle' && op !== 'dismiss') fail(USAGE);
  if ((op == null && argv._.length !== 1) || (op != null && argv._.length !== 3)) fail(USAGE);
  if (argv.dataDir == null || argv.dataDir === '' || Array.isArray(argv.dataDir)) fail('--dataDir <dir> is required: the directory the runtime keeps its own files in (its --moduleDataPath, or ch-local\'s runtime\'s --storePath)');
  if (op !== 'settle' && (argv.storePath != null || argv.store != null || argv.redisUrl != null)) fail('--storePath, --store and --redisUrl are for journal settle');
  const dir = path.join(path.resolve(argv.dataDir), 'billing-journal');
  let read;
  // (the error's code only: never the file's content)
  try { read = journal.listAt(dir); } catch (e) {
    fail(e.code === 'ECORRUPT'
      ? `the billing journal (${path.join(dir, journal.FILE)}) holds a line that is not one: the runtime refuses charged calls until it is repaired or moved away (a copy is in ${path.join(dir, journal.ASIDE)})`
      : `the billing journal (${path.join(dir, journal.FILE)}) could not be read (${e.code || 'error'})`);
  }
  const entries = read.entries;
  if (op == null) {
    const open = entries.filter((e) => e.closed == null);
    const refused = entries.filter((e) => e.closed != null && e.closed.how === 'refused');
    const owed = open.filter((e) => e.kind === 'owed').length;
    out(open.length + refused.length === 0
      ? `billing journal at ${path.join(dir, journal.FILE)}: nothing open`
      : `billing journal at ${path.join(dir, journal.FILE)}: ${open.length} open (${owed} owed, ${open.length - owed} unsure), ${refused.length} refused`);
    for (const e of open.concat(refused)) out(line(e));
    if (read.torn) out('(its last line was cut short, a stop mid-write: it is left out)');
    return 0;
  }
  const id = String(argv._[2]);
  const e = entries.find((x) => x.id === id);
  if (e == null) fail(`no entry ${id} in the billing journal`);
  const refused = e.closed != null && e.closed.how === 'refused';
  if (e.closed != null && !(refused && op === 'dismiss')) fail(`entry ${id} is closed already (${e.closed.how})`);
  if (!refused && e.kind !== 'unsure') fail(`entry ${id} is owed: the runtime settles it once its ledger takes it; only an unsure entry is settled or dismissed here`);
  if (op === 'dismiss') {
    try { journal.closeAt(dir, id, 'dismissed'); } catch (err) { fail(`entry ${id} could not be closed (${err.code || 'error'})`); }
    out(refused ? `dismissed ${id} (${e.fp}): taken off the list` : `dismissed ${id} (${e.fp}, tool ${e.tool}, amount ${e.cost}): not charged`);
    return 0;
  }
  // (settle: the key's record, through the provider's own settle)
  const provider = ledger();
  const r = await new Promise((resolve) => provider.settleOwed(e, (err, answer) => resolve({err, answer}), {perEntry: true}));
  if (r.err != null) {
    if (r.err.code === 'LEDGER_RECORD_INVALID') fail(`entry ${id}: the key's usage record can't take it (LEDGER_RECORD_INVALID): repair the record first`);
    fail(`entry ${id} could not be settled (${r.err.code || 'error'}); nothing was closed: run this again`);
  }
  try { journal.closeAt(dir, id, 'settled'); } catch (err) {
    fail(`entry ${id} was charged, but its close could not be written (${err.code || 'error'}): run this again, which charges nothing more and closes it`);
  }
  out(r.answer.applied === false
    ? `settled ${id} (${e.fp}): it was charged already, so nothing more was charged; closed`
    : `settled ${id} (${e.fp}, tool ${e.tool}, charged ${r.answer.charged})`);
  return 0;
}

module.exports = {run, USAGE};
