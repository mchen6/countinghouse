// FB3, end to end: a module whose tree holds x -> "." and y -> "x/..", and
// whose handler requires a file through y. Node's JS realpath before Node
// 26.14 says y is the module's own directory; the kernel opens the directory
// above it. Under
// enforce the module is refused at load, naming y; its code never runs.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {ROOT, startServer, stopServer, mcpCall, waitFor} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolErrorCode} = require('../helpers/tool-result');
const {mkdtemp} = require('../helpers/test-tmp');

const KEY = 'aabbcc';
const PORT = testPort(9650);
const NAME = 'handler-map-convention';

// <base>/m is a copy of the handler-map-convention fixture with the two links;
// <base>/outside.js is the file above the module.
// The refusals it names: FB3's on POSIX; on Windows the tree check refuses
// every directory link first (x and y, each its own), so FB3's never comes
// to it
const WIN = process.platform === 'win32';
const refusals = (base) => (WIN ? ['x', 'y'].map((l) => `${NAME} holds a directory link at ${l}; links aren't allowed under --moduleSandbox enforce`)
  : [`y is a symlink to ${base}, outside the module`]);
function layout() {
  const base = mkdtemp('fb3-load-');
  const m = path.join(base, 'm');
  fs.cpSync(path.join(ROOT, 'test', 'fixtures', NAME), m, {recursive: true});
  fs.writeFileSync(path.join(base, 'outside.js'), 'module.exports = "outside";');
  fs.symlinkSync('.', path.join(m, 'x'));
  fs.symlinkSync('x/..', path.join(m, 'y'));
  fs.writeFileSync(path.join(m, 'handlers', 'greetService', 'hello.js'), [
    'module.exports = async () => {',
    '  let text;',
    '  try { text = require("../../y/outside.js"); } catch (e) { text = `not loaded: ${e.code}`; }',
    '  return {output: {text: text, caller: null}};',
    '};', ''].join('\n'));
  return {base, m};
}

describe('sandbox 29: a link to the module\'s parent (FB3)', function() {
  this.timeout(90000);
  let server = null;
  // (a line the server logs as it answers: its stdout and the answer have
  // no order, so a check of the log waits for it, with a bound)
  const logged = (text) => waitFor(() => server.output.includes(text), 10000, `the log line ${text}`, () => server.output.slice(-2000));
  let made = null;
  afterEach(() => {
    stopServer(server); server = null;
    if (made != null) fs.rmSync(made, {recursive: true, force: true});
    made = null;
  });

  it('enforce refuses the module at load, naming the link; its code never runs', async () => {
    const {base, m} = layout();
    made = base;
    server = await startServer(PORT, ['--debug', '--debugKey', KEY, '--authoringTools', '--workerThread', '--moduleSandbox', 'enforce']);
    const r = await mcpCall(PORT, KEY, 'countinghouse_load_module', {path: m, name: NAME, version: '1.0.0'});
    assert.strictEqual(r.isError, true, JSON.stringify(r));
    assert.strictEqual(toolErrorCode(r), 'MODULE_SANDBOX_REFUSED', JSON.stringify(r));
    for (const said of refusals(base)) await logged(said);
  });

  // Before FB3 the tree check passed y and the loader's JS realpath placed
  // the file inside the module, where it does not exist: the require failed
  // with no log line, under either mode. Audit now sees what enforce refuses.
  it('audit loads it, logs the refusal enforce would make, and reports the require through y as allowed', async () => {
    const {base, m} = layout();
    made = base;
    server = await startServer(PORT, ['--debug', '--debugKey', KEY, '--authoringTools', '--workerThread', '--moduleSandbox', 'audit']);
    const r = await mcpCall(PORT, KEY, 'countinghouse_load_module', {path: m, name: NAME, version: '1.0.0'});
    assert.strictEqual(r.structuredContent.loaded, true, JSON.stringify(r));
    await logged(`module sandbox: ${NAME} would be refused under enforce: `);
    for (const said of refusals(base)) await logged(said);
    const call = await mcpCall(PORT, KEY, r.structuredContent.toolNames[0], {name: 'z'});
    assert.strictEqual(call.isError, false, JSON.stringify(call));
    const violation = `module sandbox: ${NAME} violation require ../../y/outside.js (allowed, audit)`;
    if (!WIN) await logged(violation);
    // (on Windows FB3 itself -- the loader's JS realpath against the
    // kernel's -- is not what decides: every directory link is refused under
    // enforce first, as checked above. Under audit, whatever the require
    // through y gives: the file outside never comes back unreported)
    else if (call.structuredContent.text === 'outside') await logged(violation);
  });
});
