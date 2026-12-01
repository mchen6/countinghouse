'use strict';
// A test that starts a runtime in worker mode names its sandbox mode
// (--moduleSandbox), so what a test asserts never rests on the default by
// accident. The tests from before the default became enforce (1.1) are
// listed in test/fixtures/tests-on-the-default-mode.json: after the flip
// their implicit mode IS enforce, the safe direction, so one that needed
// audit broke visibly and was fixed. Any other file that starts a runtime
// with no mode fails here, and so does a listed file with more such starts
// than its listed count; a listed file with fewer has its count lowered (or is
// taken off), so the list only shrinks, start by start.
//
// A start: a child-process call naming framework.js or the countinghouse
// launcher, or a call to the shared helpers' startServer / startStdio, with
// --workerThread (or no thread flag at all: worker mode is the default)
// within the next lines and no --moduleSandbox; and an in-process
// setOptions({workerThread: true ...}) with no moduleSandbox. Heuristic, as
// test/helpers/thread-flag-check.js is: a start this misses is caught by the
// next review, never by the runtime.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LIST = path.join(ROOT, 'fixtures', 'tests-on-the-default-mode.json');

const {filesOnTheDefault, SPAWN, MODE, NO_WORKERS} = require('../helpers/sandbox-mode-check');

describe('sandbox 74: a new test that starts a runtime names its sandbox mode', function() {
  this.timeout(30000);
  const listed = new Map(Object.entries(JSON.parse(fs.readFileSync(LIST, 'utf8')).files));
  const found = filesOnTheDefault();

  it('no start in worker mode with no --moduleSandbox beyond the list: no new file, no new start in a listed one', () => {
    const over = [...found].filter(([f, n]) => n > (listed.get(f) || 0)).map(([f, n]) => `${f} (${n}, listed ${listed.get(f) || 0})`).sort();
    assert.deepStrictEqual(over, [], `name the mode (--moduleSandbox enforce or audit) in: ${over.join(', ')}`);
  });

  it('the list only shrinks: a listed count above what the file has now is lowered, a file at none taken off', () => {
    const stale = [...listed].filter(([f, n]) => (found.get(f) || 0) < n).map(([f, n]) => `${f} (listed ${n}, now ${found.get(f) || 0})`).sort();
    assert.deepStrictEqual(stale, [], `lower or take off in ${path.relative(ROOT, LIST)}: ${stale.join(', ')}`);
  });

  it('the scanner sees a start with no mode, and not one that names it or runs without workers', () => {
    assert.ok(SPAWN.test("spawn(process.execPath, [FRAMEWORK, '--workerThread'])"));
    assert.ok(MODE.test("['--workerThread', '--moduleSandbox', 'audit']"));
    assert.ok(NO_WORKERS.test("['--no-workerThread']"));
  });
});
