// Preloaded (NODE_OPTIONS --require) into a test's own spawned runtime only
// (test/auth/31-identity.js, 32-reload-auth.js, 55-call-second-gate.js): framework.js's auth
// provider answers as CH_TEST_PROVIDER says, so a provider that behaves in a
// way no built-in one does here can be made at will:
// - never: it never answers; identity's clock makes the build's deadline
//   (lib/identity.js BUILD_DEADLINE_MS) fire at once, so nothing waits 90 s;
// - reloadnever: it answers every read until a reload() applies, and none
//   after it (a reload's), the deadline firing at once as for never.
//   The start's read passes under that clock only because the file
//   provider answers it synchronously, before the 0 ms deadline's timer;
// - errs: it answers later with an error (a store it can't read);
// - notalist: it answers later with something that is not a list;
// - throws: it answers later with an entry whose id has no text (String()
//   of it throws while the answer is read);
// - percall: a store that changes with no change signal (CouchDB, written by
//   another process): every read of an entry -- authenticate's, a grant
//   read's -- leaves out the device IDs the JSON list in the file
//   CH_TEST_REVOKED names holds then, with no reload.
// framework.js's main thread only. Nothing in lib/ reads a test switch, and test/ is not in
// the package (package.json "files"): only a --require of this path turns it on.
const Module = require('module');
const path = require('path');

const kind = process.env.CH_TEST_PROVIDER;
const framework = path.join(__dirname, '..', '..', 'framework.js');
// (only in framework.js's own process: NODE_OPTIONS and the switch reach
// every Node process it spawns too, which this leaves alone)
const inFramework = process.argv[1] != null && path.resolve(process.argv[1]) === framework;
if (typeof(kind) === 'string' && kind !== '' && inFramework && require('worker_threads').isMainThread) {
  if (kind === 'never' || kind === 'reloadnever') {
    const identity = require(path.join(__dirname, '..', '..', 'lib', 'identity'));
    identity.stateForTests().setClock({now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms === identity.BUILD_DEADLINE_MS ? 0 : ms)});
  }
  const load = Module._load;
  Module._load = function(request, parent) {
    const got = load.apply(this, arguments);
    if (request === './lib/auth' && parent != null && parent.filename === framework && got.getAuthProvider.patched !== true) {
      const real = got.getAuthProvider;
      const patched = function() {
        const p = real.apply(this, arguments);
        if (kind === 'never') p.entries = function() { /* never answers */ };
        if (kind === 'reloadnever') {
          const entries = p.entries;
          const reload = p.reload;
          let reloaded = false;
          // (a reload that applied: one refused leaves the reads answered)
          p.reload = function(cb) { return reload.call(this, (err, result) => { if (err == null) reloaded = true; cb(err, result); }); };
          p.entries = function(cb) { if (!reloaded) return entries.call(this, cb); return undefined; /* never answers */ };
        }
        if (kind === 'percall' && p._lookup.percall !== true) {
          const fs = require('fs');
          const lookup = p._lookup;
          p._lookup = function(apiKey) {
            const entry = lookup.call(this, apiKey);
            let revoked = [];
            try { revoked = JSON.parse(fs.readFileSync(process.env.CH_TEST_REVOKED, 'utf8')); } catch (e) { revoked = []; }
            if (entry == null || !Array.isArray(revoked) || revoked.length === 0) return entry;
            return Object.assign({}, entry, {devices: entry.devices.filter((d) => !revoked.includes(d))});
          };
          p._lookup.percall = true;
        }
        if (kind === 'errs') p.entries = function(cb) { setImmediate(() => cb(Object.assign(new Error('the test store could not be read'), {code: 'SYSTEM_ERROR_USERDB_NA'}))); };
        if (kind === 'notalist') p.entries = function(cb) { setImmediate(() => cb(null, {not: 'a list'})); };
        if (kind === 'throws') p.entries = function(cb) { setImmediate(() => cb(null, [{apiKey: 'k-throws', userName: 't', id: Object.create(null)}])); };
        return p;
      };
      patched.patched = true;
      got.getAuthProvider = patched;
    }
    return got;
  };
}
