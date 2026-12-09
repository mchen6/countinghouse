// (run by test/sandbox/93 in a mocha of its own, never by a folder's run:
// the helper's before() runs, but its count of the temporary folder can't
// be read, once)
const fs = require('fs');
const os = require('os');
const tmp = require('../../helpers/test-tmp').forFile(['ch-hooks-fixture-']);

describe('a describe whose count before it can\'t be read', () => {
  before(() => {
    const readdirSync = fs.readdirSync;
    fs.readdirSync = (p, ...rest) => {
      if (p !== os.tmpdir()) return readdirSync(p, ...rest);
      fs.readdirSync = readdirSync;
      throw Object.assign(new Error(`refused by the fixture: ${p}`), {code: 'EACCES'});
    };
  });
  it('never runs', () => {});
  tmp.hooks();
});
