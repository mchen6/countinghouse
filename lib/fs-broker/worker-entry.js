'use strict';
// The spelling a lean worker is started by (#272's sequel; ch-local's Windows
// acceptance). Once the file broker is installed in a worker, the loader's
// realpath is the native one (lib/fs-broker/patch.js, FB3), which on Windows
// expands an 8.3 short name (C:\Users\RUNNER~1 -> C:\Users\runneradmin). A
// worker started by the short spelling loaded its first files by it and the
// rest by the long one, so a file required both before the broker and after
// it had two instances: the second fs-broker/identity.js was never
// installed, and every module file was then required by its bare /app path
// (Cannot find module '/app/handlers/...'). Started by its native real path,
// the worker gives every file the one spelling from the first. Under
// --preserve-symlinks the loader realpaths nothing, so the spelling as given
// is already the one it keeps everywhere, and stays.
//
//   entryFor(dir, file, {preserve, onFallback}) -> the path to start the
//     worker by; onFallback(err) when the real path can't be had (the given
//     spelling is used, and the runtime says so)
//   preservesSymlinks(execArgv, env) -> whether this process's loader keeps
//     spellings, read as Node reads it: NODE_PRESERVE_SYMLINKS (its first
//     character 1), then NODE_OPTIONS, then the process's own flags, the
//     last of --preserve-symlinks and --no-preserve-symlinks deciding;
//     --preserve-symlinks-main keeps only the main file's, so it does not
//     count. Read once, as the process starts (lib/module-manager.js): the
//     loader's options are fixed then, whatever process.env says later.
const fs = require('fs');
const path = require('path');

// NODE_OPTIONS' words as Node splits them (src/node_options.cc,
// ParseNodeOptionsEnvVar): a space outside quotes ends a word; a " anywhere
// in a word toggles quoting and is dropped (--allow"-worker" is
// --allow-worker); inside quotes a backslash takes the next character as
// it is. (A string Node refuses -- a quote left open, a backslash last --
// stops node before any of this runs.) Read through the module's exports
// (lib/hardened-launch.js nodeOptionsRefusal), so a test can stand in for it.
function nodeOptionWords(text) {
  const out = [];
  let quoted = false;
  let fresh = true;
  for (let i = 0; i < text.length; i++) {
    let c = text[i];
    if (c === '\\' && quoted && i + 1 < text.length) c = text[++i];
    else if (c === ' ' && !quoted) { fresh = true; continue; } else if (c === '"') { quoted = !quoted; continue; }
    if (fresh) { out.push(c); fresh = false; } else out[out.length - 1] += c;
  }
  return out;
}

// A flag's name as Node reads it: the word up to its "=", "_" read as "-"
// (--preserve_symlinks is --preserve-symlinks); null for a word that is no
// long flag
function flagName(word) {
  if (typeof(word) !== 'string' || !word.startsWith('--')) return null;
  const eq = word.indexOf('=');
  return (eq === -1 ? word : word.slice(0, eq)).replace(/_/g, '-');
}

function preservesSymlinks(execArgv, env) {
  let preserve = env != null && typeof(env.NODE_PRESERVE_SYMLINKS) === 'string' && env.NODE_PRESERVE_SYMLINKS[0] === '1';
  const nodeOptions = (env != null && typeof(env.NODE_OPTIONS) === 'string') ? nodeOptionWords(env.NODE_OPTIONS) : [];
  for (const word of nodeOptions.concat(execArgv || [])) {
    const flag = flagName(word);
    if (flag === '--preserve-symlinks') preserve = true;
    else if (flag === '--no-preserve-symlinks') preserve = false;
  }
  return preserve;
}

function entryFor(dir, file, {preserve, onFallback} = {}) {
  const given = path.join(dir, file);
  if (preserve) return given;
  try {
    return fs.realpathSync.native(given);
  } catch (e) {
    if (typeof(onFallback) === 'function') onFallback(e);
    return given;
  }
}

module.exports = {entryFor, flagName, nodeOptionWords, preservesSymlinks};
