'use strict';
// Loaded by every mocha run (.mocharc.js), after stop-servers.js: the
// repository root's auth.json is as it was when the run began -- still
// absent, or the same file, not rewritten -- once the run's last file has
// run and stop-servers.js has stopped what was left running. A folder run
// (test/folders.json) is held to what pinRootAuth() holds the files that
// call it: a server or a child process working at the repository root makes
// its demo auth.json there, git-ignored, where it stays. Judged on the
// file's name and metadata alone (root-auth.js), never its content. Like
// the pin, it bites where the run starts with none, as on CI's clean
// checkout.
const path = require('path');
const {ROOT_AUTH, rootAuth, change} = require('./root-auth');

const ROOT = path.join(__dirname, '..', '..');
let was = null;
// (the first test after which the file was seen changed: the answer names it)
let first = null;
// (a look that failed, other than the file being absent: the answer names its code alone)
let failedLook = null;

// rootAuth(), or the code of a look that failed
function look() {
  try {
    return {at: rootAuth()};
  } catch (e) {
    return {code: (e != null && e.code != null) ? String(e.code) : 'an error with no code'};
  }
}

exports.mochaHooks = {
  beforeAll() {
    const l = look();
    was = l.at === undefined ? null : l.at;
    first = null;
    failedLook = l.code === undefined ? null : l.code;
  },
  afterEach() {
    if (first != null || failedLook != null) return;
    const l = look();
    if (l.code !== undefined) {
      failedLook = l.code;
      return;
    }
    if (JSON.stringify(l.at) === JSON.stringify(was)) return;
    const t = this.currentTest;
    const where = (t != null && t.file != null) ? `${path.relative(ROOT, t.file)}: ` : '';
    first = (t != null) ? `${where}${t.fullTitle()}` : 'a hook';
  },
  afterAll() {
    if (failedLook != null) throw new Error(`${ROOT_AUTH} could not be looked at during this run (${failedLook})`);
    const l = look();
    if (l.code !== undefined) throw new Error(`${ROOT_AUTH} could not be looked at during this run (${l.code})`);
    if (JSON.stringify(l.at) === JSON.stringify(was)) return;
    throw new Error(`${ROOT_AUTH} ${change(was, l.at)} during this run, first seen after ${first != null ? JSON.stringify(first) : 'its last test'} ` +
      '(by that test or a hook before it): a server or a child process a test started works at the repository root, or another run is using this checkout; ' +
      'give a test\'s server a working directory in the test\'s own tree (test-tmp)');
  }
};
