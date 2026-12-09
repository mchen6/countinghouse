'use strict';
// A server given no auth file makes its demo auth.json, holding a demo key,
// in its working directory. A test's server works in a folder of the test's
// own (test-tmp), never the repository root, where the file is git-ignored
// and would stay. pinRootAuth() holds a test file to that: the root's
// auth.json is as it was before the file ran -- still absent, or the same
// file, not rewritten -- judged whether or not a checkout already has one.
// Neither the file provider nor --hardened rewrites an auth.json that is
// there, so it bites where there is none at the start, as on CI's clean
// checkout: in a checkout with one, a server back at the root goes unseen.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT_AUTH = path.join(__dirname, '..', '..', 'auth.json');

// (the root's auth.json by its name, a link not followed: null when absent)
function rootAuth() {
  try {
    const st = fs.lstatSync(ROOT_AUTH);
    return {ino: st.ino, size: st.size, mtimeMs: st.mtimeMs};
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// What changed between two looks, never the file's content.
function change(was, now) {
  if (was == null) return 'appeared';
  if (now == null) return 'was removed';
  if (now.ino !== was.ino) return 'was replaced by another file';
  const said = [];
  if (now.size !== was.size) said.push(`size ${was.size} -> ${now.size}`);
  if (now.mtimeMs !== was.mtimeMs) said.push(`mtime ${new Date(was.mtimeMs).toISOString()} -> ${new Date(now.mtimeMs).toISOString()}`);
  return `was rewritten (${said.join(', ')})`;
}

// In a top-level describe, in two halves, as mocha runs hooks in the order
// they are registered: pinRootAuth() is its FIRST line, so its before()
// looks before any server of the describe starts; the hooks() it returns is
// its LAST line (beside test-tmp's), so its after() compares once the
// describe's own after() hooks have stopped them.
function pinRootAuth() {
  let was = null;
  global.before(() => { was = rootAuth(); });
  return {
    hooks() {
      global.after(() => {
        const now = rootAuth();
        if (JSON.stringify(now) !== JSON.stringify(was)) {
          assert.fail(`${ROOT_AUTH} ${change(was, now)} while this test file ran (by a server it started, a server an earlier file left running, or another run using this checkout)`);
        }
      });
    }
  };
}

// The file for the auth provider a test builds in its own process: a test
// sets options.authConfigPath to it, in a before() hook, before the provider
// is first built. lib/auth builds that provider once per process, with no
// reset, so whichever file builds it first decides its file for every later
// one: this is one per process, in a folder of the run's own under
// test/.tmp (test-tmp), kept while the process runs (a later file's reload
// still finds it) and removed when it exits. A run killed by a signal never
// gets there: its folder stays under test/.tmp, git-ignored, as a killed
// run's other trees do.
let ownAuth = null;
function ownAuthConfigPath() {
  if (ownAuth == null) {
    const tmp = require('./test-tmp');
    const dir = tmp.mkdtemp('ch-own-auth-');
    process.once('exit', () => {
      try { tmp.remove(dir); } catch (e) { process.stderr.write(`root-auth: ${dir} not removed (${e.code || e.message})\n`); }
    });
    ownAuth = path.join(dir, 'auth.json');
  }
  return ownAuth;
}

module.exports = {ROOT_AUTH, rootAuth, change, pinRootAuth, ownAuthConfigPath};
