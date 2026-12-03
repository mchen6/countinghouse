// Preloaded (NODE_OPTIONS=--require) into a test's own spawned runtime only
// (test/stdio/15): the operator's ceiling this test names in
// CH_TEST_CEILING, as the answer a root-owned file would give, which a test
// can't write (/etc/countinghouse is root's); "none" is no file, "untrusted"
// one that fails its checks. So a spawned
// start's ceiling is the test's, never the host's. A ceiling's contents go
// through the real parse (lib/settings-ceiling.js parse); this changes no
// trust decision of the runtime's: the file's checks are stdio 17's, and only
// this test's process is handed their answer. Nothing in lib/ reads a test
// switch, and test/ is not in the package (package.json "files"): only a
// --require of this path turns it on.
const path = require('path');
const ceiling = require(path.join(__dirname, '..', '..', 'lib', 'settings-ceiling'));
const given = process.env.CH_TEST_CEILING;
let answer;
if (given === 'none') answer = {state: 'none'};
// a ceiling that exists but fails a check (the real answer, word for word,
// for a file an ordinary user owns: lib/settings-ceiling.js posixProblem)
else if (given === 'untrusted') answer = {state: 'untrusted', file: ceiling.ceilingFile(), problem: 'the file is not owned by root'};
else {
  const parsed = ceiling.parse(given == null ? '' : given);
  if (parsed.problem != null) throw new Error(`CH_TEST_CEILING: ${parsed.problem}`);
  answer = {state: 'trusted', file: ceiling.ceilingFile(), ceiling: parsed.ceiling};
}
// Never in --hardened's relaunched child (it runs under --permission, and
// NODE_OPTIONS reaches it too): there the real read runs, as it would for
// any operator, so a hardened start's refusal is shown to be its parent's.
if (process.permission == null) ceiling.readCeiling = () => answer;
