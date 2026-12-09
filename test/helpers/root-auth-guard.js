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

exports.mochaHooks = {
  beforeAll() {
    was = rootAuth();
    first = null;
  },
  afterEach() {
    if (first != null || JSON.stringify(rootAuth()) === JSON.stringify(was)) return;
    const t = this.currentTest;
    const where = (t != null && t.file != null) ? `${path.relative(ROOT, t.file)}: ` : '';
    first = (t != null) ? `${where}${t.fullTitle()}` : 'a hook';
  },
  afterAll() {
    const now = rootAuth();
    if (JSON.stringify(now) === JSON.stringify(was)) return;
    throw new Error(`${ROOT_AUTH} ${change(was, now)} during this run, first seen after ${first != null ? JSON.stringify(first) : 'its last test'}: ` +
      'a server or a child process a test started works at the repository root; give it a working directory in the test\'s own tree (test-tmp)');
  }
};
