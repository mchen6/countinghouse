// Loaded by every mocha run (.mocharc.js): for the run, HOME and USERPROFILE
// name a home of its own, so a server a test starts without --moduleDataPath
// (and anything else that falls back to the home directory: the default
// --modulePath, os.homedir()) writes there, never into the real home's
// .countinghouse, which is ch-local's. Both variables on every OS, so a child
// that reads the other one lands in it too. Set in a root beforeAll, never at
// load, and put back in afterAll, as they were (unset stays unset). So a test
// reads a home, or starts a process that does, only in a hook or a test: a
// describe's body runs when the file is loaded, before this hook, with the
// real home (test3.js to test7.js start their server in before() for that).
//
// The home is a directory in the real home (~/.ch-test-home-XXXXXX): outside
// the repository (a module a runtime loads must sit outside the runtime's
// tree) and not under os.tmpdir() (host paths there are a module's virtual
// /tmp). Not test-tmp.js's: its trees are in the repository or under
// os.tmpdir(), neither of which a home may be. A real home that can't take it
// (unset, read-only) gives the folder that holds the checkout instead, and a
// run where neither can fails at once, naming both. Removed after the run,
// once stop-servers.js (the root hook before this one) has seen every server
// it knows of exit; a run that is killed, or a removal that fails (said, never
// the run's failure), leaves it for the next look.
//
// What it does not cover: a process not started by mocha, such as
// test/mcp-contract/capture-tools-list.js run by hand, or the perf gate
// (which passes its own --moduleDataPath). Nor the real home's dotfiles: a
// program a test starts sees an empty home, with no ~/.gitconfig (the
// `git ls-files` calls in composition 01 and validation 36 need none, but a
// checkout another user owns, which git's safe.directory admits, fails
// there) and no ~/.npm (no test spawns npm inside mocha).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const VARIABLES = ['HOME', 'USERPROFILE'];
// (as the run found them, for the guard test to read the real home through)
const original = Object.freeze(Object.fromEntries(VARIABLES.map((v) => [v, process.env[v]])));
// (the real home: the variable the platform reads, or the OS's own answer)
const realHome = () => original[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] || os.homedir();
// (where a home may be made: the real home, then the folder that holds the checkout)
const places = () => [realHome(), path.dirname(path.resolve(__dirname, '../..'))];
// (the place the run's home was made in, for the guard test)
let madeIn = null;
const makeHome = () => {
  const refused = [];
  for (const place of places()) {
    try {
      const made = fs.realpathSync.native(fs.mkdtempSync(path.join(place, '.ch-test-home-')));
      madeIn = place;
      return made;
    } catch (e) {
      refused.push(`${place} (${e.code || e.message})`);
    }
  }
  throw new Error(`private-home: no home could be made for the run, in ${refused.join(' or ')}: set HOME to a writable directory`);
};

let home = null;

exports.original = original;
exports.realHome = realHome;
exports.home = () => home;
exports.places = places;
exports.madeIn = () => madeIn;
exports.mochaHooks = {
  beforeAll() {
    if (home != null) return;
    home = makeHome();
    for (const v of VARIABLES) process.env[v] = home;
  },
  afterAll() {
    if (home == null) return;
    for (const v of VARIABLES) {
      if (original[v] === undefined) delete process.env[v];
      else process.env[v] = original[v];
    }
    // (a removal that fails is said, never the run's failure: stop-servers.js
    // kills what it tracks without waiting, and on Windows a server just
    // killed can hold a file in the home a moment longer)
    try {
      fs.rmSync(home, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
    } catch (e) {
      console.warn(`private-home: ${home} was not removed (${e.code || e.message}); it is left for the next look`);
    }
    home = null;
  }
};
