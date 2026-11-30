'use strict';
// The count of HELLOs refused for an older protocol (lib/session-transport/protocol-refusals.js), for ch-local's status:
// refusals, never sessions; coalesced in memory and written at most once a second, never in a refusal's way; one small
// file of one shape, anything else read as none.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const tmp = require('../helpers/test-tmp').forFile(['ch-st12-']);

describe('session-transport 12: protocol refusals counted for status', () => {
  const refusals = require('../../lib/session-transport/protocol-refusals');

  it('counts each refusal exactly, coalesced, first and last kept', async() => {
    const dir = tmp.mkdtemp('ch-st12-');
    refusals.note(dir, Date.UTC(2026, 10, 30, 10, 0, 0));
    refusals.note(dir, Date.UTC(2026, 10, 30, 10, 0, 5));
    refusals.note(dir, Date.UTC(2026, 10, 30, 10, 0, 9));
    assert.strictEqual(refusals.read(dir), null, 'nothing written yet: never in the refusal\'s way');
    await refusals.flush();
    assert.deepStrictEqual(refusals.read(dir), {v: 1, count: 3, first: '2026-11-30T10:00:00.000Z', last: '2026-11-30T10:00:09.000Z'});
    refusals.note(dir, Date.UTC(2026, 10, 30, 11, 0, 0));
    await refusals.flush();
    assert.deepStrictEqual(refusals.read(dir), {v: 1, count: 4, first: '2026-11-30T10:00:00.000Z', last: '2026-11-30T11:00:00.000Z'}, 'added to what the file held');
  });

  it('a file of another shape, a bad time or an oversized one reads as none; the count stops at its cap', async() => {
    const dir = tmp.mkdtemp('ch-st12-');
    const file = path.join(dir, refusals.FILE);
    for (const text of ['not json', '{"v":2,"count":1,"first":"x","last":"x"}', JSON.stringify({v: 1, count: 1, first: 'x'.repeat(5000), last: '2026-11-30T10:00:00.000Z'}),
      JSON.stringify({v: 1, count: 0, first: '2026-11-30T10:00:00.000Z', last: '2026-11-30T10:00:00.000Z'})]) {
      fs.writeFileSync(file, text);
      assert.strictEqual(refusals.read(dir), null, text.slice(0, 40));
    }
    fs.writeFileSync(file, JSON.stringify({v: 1, count: refusals.MAX_COUNT, first: '2026-11-30T10:00:00.000Z', last: '2026-11-30T10:00:00.000Z'}));
    refusals.note(dir);
    await refusals.flush();
    assert.strictEqual(refusals.read(dir).count, refusals.MAX_COUNT);
  });

  // the Reviewer's L6 on #634: flushes one after another (each reads, adds and writes the file), and the temp file made
  // new, never through a link already there
  it('two flushes at once lose no count: the second waits for the first', async() => {
    const dir = tmp.mkdtemp('ch-st12-');
    for (let i = 0; i < 3; i++) refusals.note(dir, Date.UTC(2026, 10, 30, 10, 0, i));
    const first = refusals.flush();
    for (let i = 0; i < 2; i++) refusals.note(dir, Date.UTC(2026, 10, 30, 10, 1, i));
    const second = refusals.flush();
    await Promise.all([first, second]);
    assert.strictEqual(refusals.read(dir).count, 5);
  });

  (process.platform === 'win32' ? it.skip : it)('a link at the temp file\'s name is never written through', async() => {
    const dir = tmp.mkdtemp('ch-st12-');
    const outside = tmp.mkdtemp('ch-st12-');
    const target = path.join(outside, 'target');
    fs.writeFileSync(target, 'untouched');
    fs.symlinkSync(target, path.join(dir, `${refusals.FILE}.${process.pid}.tmp`));
    refusals.note(dir);
    await refusals.flush();
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'untouched');
  });

  // the re-check of #634's L6: a leftover at the old fixed temp name (a crash between open and rename, a pid reused, or a
  // link) never blocks a flush: each flush's temp name is its own
  it('a leftover at the temp file\'s old fixed name blocks no flush', async() => {
    const dir = tmp.mkdtemp('ch-st12-');
    fs.writeFileSync(path.join(dir, `${refusals.FILE}.${process.pid}.tmp`), 'left by a crash');
    refusals.note(dir, Date.UTC(2026, 10, 30, 12, 0, 0));
    await refusals.flush();
    assert.deepStrictEqual(refusals.read(dir), {v: 1, count: 1, first: '2026-11-30T12:00:00.000Z', last: '2026-11-30T12:00:00.000Z'});
  });

  it('a directory it cannot write to is skipped, never thrown', async() => {
    const missing = path.join(tmp.mkdtemp('ch-st12-'), 'gone', 'deeper');
    refusals.note(missing);
    await refusals.flush();
    assert.strictEqual(refusals.read(missing), null);
  });

  tmp.hooks();
});
