'use strict';
// Shims refused at hello for their protocol (a client session started before an upgrade keeps its old shim until it is
// restarted, and that shim retries its attach): counted in <the socket's directory>/protocol-refusals.json, for ch-local's
// status to say how many sessions need a restart. Management for every pack: no key, no session, no client content --
// only how many refusals, and when the first and the last were. Bounded: one small file, rewritten whole (atomic rename);
// a write that fails is skipped, never in a refusal's way.
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'protocol-refusals.json';
const MAX_COUNT = 1000000;

// dir: the runtime's run directory (the listener socket's)
function note(dir, now = Date.now()) {
  if (typeof(dir) !== 'string' || dir === '') return;
  const file = path.join(dir, FILE);
  let prev = null;
  try { prev = read(dir); } catch (e) { prev = null; }
  const at = new Date(now).toISOString();
  const next = {v: 1, count: Math.min(MAX_COUNT, (prev != null ? prev.count : 0) + 1), first: prev != null ? prev.first : at, last: at};
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, {mode: 0o600});
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* never written */ }
  }
}

// -> {v, count, first, last} | null (none, or a file not of this shape)
function read(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, FILE), 'utf8'); } catch (e) { return null; }
  let j;
  try { j = JSON.parse(text); } catch (e) { return null; }
  if (j == null || j.v !== 1 || !Number.isSafeInteger(j.count) || j.count < 1 || typeof(j.first) !== 'string' || typeof(j.last) !== 'string') return null;
  return {v: 1, count: j.count, first: j.first, last: j.last};
}

module.exports = {note, read, FILE};
