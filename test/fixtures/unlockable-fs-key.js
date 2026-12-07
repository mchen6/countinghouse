'use strict';
// Preloaded (node -r) by test/sandbox/82-hardened-audit.js, in the server and
// so in every worker: an fs entry point no broker operation serves that can't
// be changed, as a later Node's new method could be. The file broker's sweep
// can't lock it (lib/fs-broker/patch.js), so a worker refuses to start under
// enforce, and under audit with --hardened too.
Object.defineProperty(require('fs'), 'fakeFixedSync', {value: function fakeFixedSync() { return 'ran'; }, writable: false, configurable: false, enumerable: true});
