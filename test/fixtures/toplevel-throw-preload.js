// Preloaded (node -r) into a test's own spawned runtime only (test/stdio/56):
// - CH_TEST_THROW_AT names libs framework.js requires, comma-separated
//   ('./lib/route-manager'); framework.js's own require of each throws, as a
//   lib that fails at load would, so a synchronous throw at the top level,
//   before anything is served, can be made at will (and the one-line answer's
//   own require of ./lib/module-text can fail too);
//   With CH_TEST_THROW_BARE=1 the value thrown has no text at all (no
//   message, no toString); with CH_TEST_THROW_LONG=1 its message's first line
//   runs past 500 characters, a surrogate pair across the cut;
// - CH_TEST_THROW_IN_SEND=1, in a --hardened first process: once the
//   hand-over to the server it relaunched is written, a throw, before it can
//   wait for that server;
// - CH_TEST_THROW_LATER=1 throws once, uncaught, just after the top level has
//   run (setImmediate: the main script runs to its end first), on the main
//   thread only (a -r reaches each worker too, through execArgv), in a
//   --hardened parent and in the child it relaunches alike.
// Each message has a second line, which the one-line answer must not carry,
// and its first line a terminal escape and a bidi override, which it must not
// either.
// Nothing in lib/ reads a test switch, and test/ is not in the package
// (package.json "files"): only a -r of this path turns it on.
const Module = require('module');
const path = require('path');

const at = process.env.CH_TEST_THROW_AT;
const framework = path.join(__dirname, '..', '..', 'framework.js');
if (typeof(at) === 'string' && at !== '') {
  const failing = new Set(at.split(','));
  const load = Module._load;
  Module._load = function(request, parent) {
    if (failing.has(request) && parent != null && parent.filename === framework) {
      if (process.env.CH_TEST_THROW_BARE === '1') throw Object.create(null);
      if (process.env.CH_TEST_THROW_LONG === '1') {
        const said = `a test's failure loading ${request} `;
        throw new Error(`${said}${'x'.repeat(499 - said.length)}\u{1F600} past the cut\nits second line`);
      }
      throw new Error(`a test's failure loading ${request}\u001b[2J\u202e here\nits second line`);
    }
    return load.apply(this, arguments);
  };
}
if (process.env.CH_TEST_THROW_IN_SEND === '1' && process.permission == null && require('worker_threads').isMainThread) {
  const realpaths = require(path.join(__dirname, '..', '..', 'lib', 'hardened-realpaths'));
  const send = realpaths.send;
  realpaths.send = function() {
    send.apply(this, arguments);
    throw new Error('a test\'s failure once the hand-over was written');
  };
}
if (process.env.CH_TEST_THROW_LATER === '1' && require('worker_threads').isMainThread) {
  const who = process.permission != null ? 'the relaunched server' : 'the first process';
  setImmediate(() => { throw new Error(`a test's failure after the top level, in ${who}\nits second line`); });
}
