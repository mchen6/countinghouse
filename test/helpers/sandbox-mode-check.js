'use strict';
// The scanner behind sandbox 74 (test/sandbox/74-a-new-test-names-its-mode.js):
// the test files that start a runtime in worker mode without naming its
// sandbox mode. Run it to list them:
//   node test/helpers/sandbox-mode-check.js
// A start: a child process of framework.js (by path or a FRAMEWORK constant)
// or the countinghouse launcher, a call of the shared helpers' startServer,
// startStdio or startShell, or an in-process setOptions({workerThread:
// true}). It names its mode when --moduleSandbox (or a moduleSandbox key) is
// on that line or the next two. Heuristic, and it says so: a start built
// some other way (its args from a variable far off, a setOptions with no
// literal workerThread) is not seen. Those, like every start that names no
// mode, run the default, enforce -- the safe direction, intended: a test
// about audit says so.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SPAWN = /\b(spawn|exec|execFile|execFileSync|spawnSync|fork)\(/;
const TARGET = /framework\.js|\bFRAMEWORK\b|bin['"/, ]+countinghouse(?![-\w])/;
const HELPER_CALL = /\b(startServer|startStdio|startShell)\(/;
const NO_WORKERS = /--no-workerThread|workerThread['"]?\s*[:,]\s*(false|['"]false['"])/;
const MODE = /--moduleSandbox\b|moduleSandbox['"]?\s*:/;
const SET_OPTIONS = /setOptions\(\s*\{[^)]*workerThread\s*:\s*true/;

function walk(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (name === 'node_modules' || name === 'fixtures' || name === '.tmp') continue;
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

// -> Map: each test file (relative to test/, '/'-separated) that starts a
// runtime in worker mode without naming its sandbox mode -> how many such
// starts it has (so a listed file can't gain one unseen)
function filesOnTheDefault(root = ROOT) {
  const out = new Map();
  const add = (rel) => out.set(rel, (out.get(rel) || 0) + 1);
  for (const file of walk(root, [])) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.startsWith('helpers/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const usesHelper = /helpers\/(sandbox-server|stdio-client|test-env)/.test(text);
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      const window = lines.slice(i, i + 10).join(' ');
      // (the mode named with the start: its line or the next two)
      const near = lines.slice(i, i + 3).join(' ');
      const isSpawn = SPAWN.test(line) && TARGET.test(window) && !/pkill/.test(line);
      const isHelper = usesHelper && HELPER_CALL.test(line) && !/function (startServer|startStdio|startShell)/.test(line);
      if ((isSpawn || isHelper) && !NO_WORKERS.test(window) && !MODE.test(near)) add(rel);
      if (/setOptions\(/.test(line) && SET_OPTIONS.test(near) && !MODE.test(near)) add(rel);
    });
  }
  return out;
}


module.exports = {filesOnTheDefault, SPAWN, MODE, NO_WORKERS};

if (require.main === module) {
  const found = [...filesOnTheDefault()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  found.forEach(([f, n]) => console.log(`${f} ${n}`));
}
