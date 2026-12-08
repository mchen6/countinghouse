// (run by test/sandbox/93 in a mocha of its own, never by a folder's run:
// a describe whose own before() leaves a folder under the file's prefix and
// then fails, so mocha runs no before() after it, the helper's included)
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = require('../../helpers/test-tmp').forFile(['ch-hooks-fixture-']);

describe('a describe that runs first', () => {
  it('runs', () => {});
  tmp.hooks();
});

describe('a describe whose own before() leaves a folder and fails', () => {
  before(() => {
    fs.mkdirSync(path.join(os.tmpdir(), 'ch-hooks-fixture-failed'));
    throw new Error('the fixture\'s own before() failed');
  });
  it('never runs', () => {});
  tmp.hooks();
});
