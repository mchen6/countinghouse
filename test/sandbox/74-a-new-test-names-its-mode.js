'use strict';
// A test that starts a runtime in worker mode names its sandbox mode
// (--moduleSandbox), so what a test asserts never rests on the default by
// accident. The tests from before the default became enforce (1.1) are
// listed in test/fixtures/tests-on-the-default-mode.json: after the flip
// their implicit mode IS enforce, the safe direction, so one that needed
// audit broke visibly and was fixed. Any other file that starts a runtime
// with no mode fails here; a listed file that no longer does is taken off the
// list, so it only shrinks.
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
  const listed = new Set(JSON.parse(fs.readFileSync(LIST, 'utf8')).files);
  const found = filesOnTheDefault();

  it('no file outside the list starts a runtime in worker mode with no --moduleSandbox', () => {
    const unlisted = [...found].filter((f) => !listed.has(f)).sort();
    assert.deepStrictEqual(unlisted, [], `name the mode (--moduleSandbox enforce or audit) in: ${unlisted.join(', ')}`);
  });

  it('the list only shrinks: a listed file that names its mode everywhere now is taken off', () => {
    const stale = [...listed].filter((f) => !found.has(f)).sort();
    assert.deepStrictEqual(stale, [], `take these off ${path.relative(ROOT, LIST)}: ${stale.join(', ')}`);
  });

  it('the scanner sees a start with no mode, and not one that names it or runs without workers', () => {
    assert.ok(SPAWN.test("spawn(process.execPath, [FRAMEWORK, '--workerThread'])"));
    assert.ok(MODE.test("['--workerThread', '--moduleSandbox', 'audit']"));
    assert.ok(NO_WORKERS.test("['--no-workerThread']"));
  });
});
