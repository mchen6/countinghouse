---
paths:
  - "lib/**"
---
# Worker code

- Worker files listed in `test/sandbox/64-token-path-guard.js` follow the
  lexical rules in that file's header (no live array methods, `for...of`,
  spread or in-function `require` where module code could have replaced an
  intrinsic); read it before editing one.
- A lib loaded lazily inside a module worker can't `require('worker_threads')`
  (the lockdown refuses it); test worker paths under
  `--moduleSandbox enforce`.
- Never add fields to a cross-worker reply's `data`; pass an extra
  callback argument.
