'use strict';
// HELLOs refused for an older protocol, counted in <the runtime's run directory>/protocol-refusals.json for ch-local's
// status: a client session started before an upgrade keeps its old shim until it is restarted, and that shim retries its
// attach, so this counts REFUSALS (attempts), never sessions -- status says that some session is still trying, and when it
// last did, never a number of sessions. Management for every pack: no key, no session, no client content -- only how many
// refusals, and when the first and the last were.
// Never in a refusal's way: counts are kept in memory and written at most once a second, asynchronously, on an unref'd
// timer; a write that fails is skipped. One small file, rewritten whole (atomic rename).
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'protocol-refusals.json';
const MAX_COUNT = 1000000;
const FLUSH_MS = 1000;
// an ISO time as Date's toISOString writes it
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// dir -> {count, first, last} not yet written
const pending = new Map();
let timer = null;

// dir: the runtime's run directory
function note(dir, now = Date.now()) {
  if (typeof(dir) !== 'string' || dir === '') return;
  const at = new Date(now).toISOString();
  const p = pending.get(dir);
  if (p == null) pending.set(dir, {count: 1, first: at, last: at});
  else { p.count = Math.min(MAX_COUNT, p.count + 1); p.last = at; }
  if (timer == null) {
    timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, FLUSH_MS);
    if (typeof(timer.unref) === 'function') timer.unref();
  }
}

// write every pending count, added to what the file holds; -> a promise, never rejected by a write that fails. One flush at
// a time: each reads, adds and writes the file, so two at once would lose a count (the Reviewer's L6 on #634)
let flushing = Promise.resolve();
function flush() {
  flushing = flushing.then(flushNow, flushNow);
  return flushing;
}
async function flushNow() {
  const work = [...pending.entries()];
  pending.clear();
  for (const [dir, p] of work) {
    const file = path.join(dir, FILE);
    const prev = await readAsync(dir);
    const next = {v: 1, count: Math.min(MAX_COUNT, (prev != null ? prev.count : 0) + p.count), first: prev != null ? prev.first : p.first, last: p.last};
    // (each flush's own temp name, as writeSecret's (run-dir.js): with O_EXCL, a leftover at a fixed name -- a crash
    // between open and rename, a pid reused, a link -- would refuse every later flush for the life of the process)
    const tmp = `${file}.${process.pid}.${require('node:crypto').randomBytes(6).toString('hex')}.tmp`;
    // (made new, never through a link or a file already at that name: O_EXCL with O_NOFOLLOW, as run-dir's secret; and
    // only one this flush made is removed on a failure)
    let made = false;
    try {
      const fh = await fs.promises.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      made = true;
      try { await fh.writeFile(`${JSON.stringify(next)}\n`); } finally { await fh.close(); }
      await fs.promises.rename(tmp, file);
    } catch (e) {
      if (made) await fs.promises.unlink(tmp).catch(() => {});
    }
  }
}

// a file of this shape only: a whole count and two bounded ISO times; anything else reads as none
function shaped(text) {
  let j;
  try { j = JSON.parse(text); } catch (e) { return null; }
  const time = (t) => typeof(t) === 'string' && t.length <= 32 && ISO.test(t) && Number.isFinite(Date.parse(t));
  if (j == null || j.v !== 1 || !Number.isSafeInteger(j.count) || j.count < 1 || j.count > MAX_COUNT || !time(j.first) || !time(j.last)) return null;
  return {v: 1, count: j.count, first: j.first, last: j.last};
}

async function readAsync(dir) {
  let text;
  try { text = await fs.promises.readFile(path.join(dir, FILE), 'utf8'); } catch (e) { return null; }
  return text.length > 4096 ? null : shaped(text);
}

// -> {v, count, first, last} | null (none, or a file not of this shape)
function read(dir) {
  let text;
  try { text = fs.readFileSync(path.join(dir, FILE), 'utf8'); } catch (e) { return null; }
  return text.length > 4096 ? null : shaped(text);
}

module.exports = {note, read, flush, FILE, MAX_COUNT};
