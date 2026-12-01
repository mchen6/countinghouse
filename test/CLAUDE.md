# Writing tests

- CI runs each entry of `test/folders.json` in ONE mocha process, and one
  entry spans many folders, so state leaks across files and folders. Set
  process-wide state (a lib's `configure()`, options, stubs, identity) in
  `before()` and restore it in `after()`, never at load time. To reproduce
  a CI-only failure, run the earlier file plus the failing file together.
  A new test folder needs its line in `test/folders.json`, or nothing runs
  it. A new file takes the next number free across master and open PRs.
- Ports come from `testPort()` and Redis from `redisUrlFor()`
  (`test/helpers/test-env.js`): never a literal 6379, db 11 or a bare
  `createClient()`. A new port gets its row in `test/ports.md`.
- A server a test starts is stopped on every path, a failed ready-wait
  included (spawn it detached and kill the process group, as
  `test/helpers/sandbox-server.js` does). Temp trees come from
  `test/helpers/test-tmp.js` (`forFile`) and are removed even on failure.
- Never `assert.strictEqual`/`deepStrictEqual` on large objects (validator
  pools, workers, sessions): a failing diff of the whole graph can take
  gigabytes and stall the runner. Compare identities with `assert.ok(a === b)`.
- Assert the field that proves the path ran (control answers are
  `{ok, code}`); never a fallback that passes when the path didn't run.
  Don't depend on wall-clock timing: inject a clock, or wait with a bound
  on something observable.
- Sandbox behaviour is asserted under both modes: enforce refuses, audit
  loads and reports.
- Test a lib loaded lazily inside a module worker under
  `--moduleSandbox enforce`: the lockdown refuses `require('worker_threads')`
  there.
