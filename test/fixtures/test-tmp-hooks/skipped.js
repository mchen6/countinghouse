// (run by test/sandbox/93 in a mocha of its own, never by a folder's run:
// a describe an earlier before() skips, so mocha never runs the helper's)
const tmp = require('../../helpers/test-tmp').forFile(['ch-hooks-fixture-']);

describe('a describe skipped by an earlier before()', () => {
  before(function() { this.skip(); });
  it('never runs', () => {});
  tmp.hooks();
});
