'use strict';
// Whether the Node running the tests is one --hardened accepts
// (lib/node-version.js hardenedSupported, the same answer framework.js
// gives): a test that starts a --hardened server skips on another, its title
// saying why. sandbox 10 covers the refusal there.
const {hardenedSupported} = require('../../lib/node-version');

const HARDENED_OK = hardenedSupported(process.versions.node);
const SKIP_WHY = 'needs a Node that --hardened accepts';

module.exports = {HARDENED_OK, SKIP_WHY};

// it or describe as given on a Node --hardened accepts; on another, skipped,
// its title saying why. (Given it.skip, it stays skipped.)
function whenHardened(base) {
  if (HARDENED_OK) return base;
  const skip = base.skip || base;
  return (title, fn) => skip(`${title} (${SKIP_WHY})`, fn);
}

module.exports.whenHardened = whenHardened;
