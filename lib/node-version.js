'use strict';
// countinghouse 8 needs Node 22.16, the first 22 with module.registerHooks
// (the sandbox's resolve and load hooks); process.getBuiltinModule,
// --permission and Worker getHeapStatistics are older. framework.js checks
// this before anything else starts.
//
// Below 24.15 the resolve hooks are not consulted by require.resolve or
// createRequire().resolve, so module code's require.resolve would reach
// Node's resolver without the sandbox's require boundary or its path
// mapping. There a compatibility shim routes those calls through the same
// hooks (NEEDS_RESOLVE_SHIM; lib/module-lockdown.js); from 24.15 Node's own
// hook covers it and the shim is not installed. Multi-tenant hosting of
// third-party modules should run 24.15 or later
// (docs/superpowers/specs/2026-11-11-node-floor-shim-design.md).
//
// Node 22 reaches end of life on 2027-04-30: raise the floor to 24.15 then,
// and remove the shim.
const MIN = '22.16.0';
const NATIVE_RESOLVE_HOOKS = '24.15.0';

function parts(version) {
  return String(version).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
}

function atLeast(version, floor) {
  const have = parts(version);
  const need = parts(floor);
  for (let i = 0; i < 3; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

function supported(version) {
  return atLeast(version, MIN);
}

function needsResolveShim(version) {
  return !atLeast(version, NATIVE_RESOLVE_HOOKS);
}

function message(version) {
  return `countinghouse 8 needs Node 22.16 or later (this is ${version})`;
}

// --hardened's minimum on each major line; a major missing here below the
// last one named is refused whole (23), one above it accepted (26 and
// later); a prerelease is refused on every line.
// framework.js checks it on every --hardened start.
const HARDENED_MIN = {22: '22.22.2', 24: '24.14.1', 25: '25.8.2'};
const HARDENED_FROM_MAJOR = 26;

// a version it can read: digits.digits.digits, a leading v allowed; a
// prerelease or anything else is not one (null), and --hardened refuses it
function exactParts(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(typeof(version) === 'string' ? version : '');
  return m == null ? null : m.slice(1).map(Number);
}

function hardenedSupported(version) {
  const have = exactParts(version);
  if (have == null) return false;
  if (have[0] >= HARDENED_FROM_MAJOR) return true;
  const min = HARDENED_MIN[have[0]];
  return min != null && atLeast(have.join('.'), min);
}

function hardenedMessage(version) {
  const lines = Object.keys(HARDENED_MIN).map((major) => `${HARDENED_MIN[major]} or later on ${major}`);
  return `--hardened needs a release build of Node ${lines.join(', ')}, or ${HARDENED_FROM_MAJOR} and later (this is ${version}); update Node, or run without --hardened`;
}

const NEEDS_RESOLVE_SHIM = needsResolveShim(process.version);

module.exports = {MIN, supported, message, needsResolveShim, NEEDS_RESOLVE_SHIM, hardenedSupported, hardenedMessage};
