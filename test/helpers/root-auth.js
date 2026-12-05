'use strict';
// A server given no auth file makes its demo auth.json, holding a demo key,
// in its working directory. A test's server works in a folder of the test's
// own (test-tmp), never the repository root, where the file is git-ignored
// and would stay. pinRootAuth() holds a test file to that: the root's
// auth.json is as it was before the file ran -- still absent, or the same
// file, not rewritten -- judged whether or not a checkout already has one.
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
        if (JSON.stringify(now) !== JSON.stringify(was)) assert.fail(`${ROOT_AUTH} ${change(was, now)} while this test file ran`);
      });
    }
  };
}

module.exports = {ROOT_AUTH, rootAuth, pinRootAuth};
