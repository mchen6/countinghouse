# countinghouse

countinghouse is a self-hosted, multi-tenant MCP tool runtime. It hosts
third-party modules distributed over npm, under operator review, and adds
validation against the runtime's contract and metered, per-key access
control.

**It is not a marketplace, and must not describe itself as one.** It builds
no publish, storage or browse machinery: npm is the marketplace, and the
runtime never fetches code over the network. Module authors are not paid
through countinghouse (the reasoning:
`docs/superpowers/specs/2026-09-04-marketplace-backend-design.md`).

More rules load with the files they cover: `test/CLAUDE.md` (writing
tests) and `.claude/rules/worker-code.md` (worker code under lib/).
Lasting design rationale is in `docs/design-decisions.md`; for current
status, read the code and git history (there is no plan doc).

## Decisions
- License: Apache-2.0. The README credits the 2015 CDIF lineage; the
  rebrand removed branding noise, not history.
- A device ID is derived from the module's name by one function,
  `deviceIDForName` in `lib/call-address.js`. Changing that derivation
  reassigns every device ID (grants and stored logs keyed by ID stop
  matching); never compute an ID anywhere else. Module code that must
  name a device by ID holds a literal, which `test/composition/01-call-address.js`
  pins against the derivation; a module that declares its callees in
  `package.json` `calls` uses `ctx.call` by name instead.
- Target: Node >= 22.16 (24.15+ for multi-tenant hosting; below 24.15 the
  resolve shim covers require.resolve), JSON Schema 2020-12 (ajv 8), MCP spec 2026-07-28
  (stateless Streamable HTTP; do NOT implement legacy HTTP+SSE).
- No one uses a released version yet: design the target shape. No
  compatibility shims or migrations for old shapes, and remove a flag that
  does nothing rather than documenting it as "no effect".

## Working style
- Small commits, one task per commit. Before each, run the test files the
  change touches, one file at a time (docs/testing.md); the full suite is
  CI's job, and PR CI is the gate. Don't skip the pre-commit hook.
- A failing test first, then the fix ("red first"): show the new test
  failing without the change.
- Before changing a file, list or message shape a test pins, grep `test/`
  for its name and run that test. Pins include `test/folders.json`,
  `BOOLEAN_FLAGS`, the goldens in `test/mcp-contract/*.golden.json`,
  `test/validation/04-error-catalogue.js` (every raised code has an entry),
  `test/sandbox/43-lean-worker-files.js`, sandbox 66/67's reviewed
  in-function `require` counts and sandbox 64's files. Some fixtures run
  only inside a bundle: grep `test/` for "part of test/test" before
  changing one. Move a golden only on purpose, in its own commit.
- No realistic secret literals (tokens, PEM keys, `user:pass@` URLs, a
  `password: <value>` pair): build them at run time. Test hosts and emails
  use `.invalid`. Scanners flag the rest, and history is public.
- Async metering is fire-and-forget (the outer invoke-action charge, the API
  log): read a settled value, never poll until the expected one appears.
- Run `/code-review medium` on a change before its PR, and say so in the PR
  body. A follow-up you defer goes in the PR body's follow-up list or an
  issue, never only in a conversation.
- A review of a change under test/ or lib/ also reads test/CLAUDE.md or
  .claude/rules/worker-code.md.
- Never force-push. Update a pushed branch by merging master into it. Open
  each PR against master, not stacked on another PR: build ahead locally,
  then merge master in once the base lands.
- A PR whose base is behind master and that touches the sandbox, the
  lockdown or the gateway: merge master in and let CI run (or run its key
  tests on the merged tree). Green on an older base has broken master
  before. Master's own CI runs a per-commit golden walk that PR CI doesn't;
  check master's run after a merge.
- Never tag a release or publish to npm; the maintainer gates releases.
  A change to `.github/workflows/` needs the maintainer's explicit yes
  when it removes, skips or weakens a test or check (a matrix leg, a
  verdict, `continue-on-error`, a narrower file list); changes a
  trigger, `permissions:`, a token scope or an action's pin, or adds an
  action; adds or changes anything that publishes, tags or releases, in
  any workflow file; or uses secrets or changes repository settings.
  Other workflow changes (a timeout, a step's order or text) go through
  the usual review, which compares the PR run's job list with master's.
- Never delete adaptive-test/, perf/, spec/ — benchmarks are assets.
- English only: everything this repo delivers or shows to users is in English, including code text, agent-facing prompts and skills, docs, READMEs, tests and fixtures, and packages. Input that must be in another script is written as `\u` escapes. `test/validation/36-english-only.js` enforces this.
- Before stating a fact about the repo in a spec, plan or PR, check the
  source that decides it: `git ls-files` for "tracked", `package.json` for
  a dependency, the route's own handler for what a route does. Read the
  code before reasoning about what a module can see or reach.

## Running tests locally
- Wrap every run in `timeout` (e.g. `timeout 900`). A test waiting on a
  missing dependency can hang for hours.
- One server-starting file: `node test/helpers/run-local.js <file>` gives it
  a private Redis on a random port and a moved port base; or use
  `scripts/run-in-docker.js` (docs/testing.md).
- In a git worktree, install `node_modules` (`npm ci`, or a real copy with
  `cp -a`) before running anything; a symlinked `node_modules` breaks some
  sandbox and fs-broker tests. Build file lists inside the worktree (a
  glob otherwise expands in another checkout), and don't run tests from a
  checkout under /tmp (sandboxed modules see a virtual /tmp). Don't use
  `git stash` in a worktree: the stash list and the rerere cache are shared
  by every worktree.
- Stop processes by PID, never `pkill -f` (it matches your own shell). Start
  a one-off server in the same command that stops it (`timeout` or a
  `trap`). Never pipe a server-starting script into `head`: SIGPIPE skips
  its cleanup, and the leaked server takes other runs' BullMQ jobs.
- A change to the sandbox or module resolution: also run the touched files
  on the floor Node (`run-in-docker.js --node 22`); below 24.15 the resolve
  shim takes a different path.
- Timing benchmarks run unattended on a quiet machine (an idle gate, e.g.
  vmstat idle >= 90%); memory measurements gate on free memory instead.
  Report the median and range, never a mean.

## Invariants (security model)
- Fail closed: what the runtime doesn't understand, or a check it can't
  make (a timeout, a store down), is refused with one uniform answer,
  never "not seen" or "unlimited". One exception: an unmeasurable SHARED
  quota is marked unknown and measured again, not pinned at its limit
  (that would deny every session).
- Who is calling, and from which module, comes from the main thread's own
  records (the call token's entry, `hostModuleName` set at spawn), never
  from what a worker announces. Permission decisions stay on main.
- A caller gets the same answer for every tool it can't use, whatever the
  reason (no probing which modules exist).
- A module's fault ends at most its worker, never the runtime, except as
  docs/security-model.md#workers-share-one-process lists: a fault below
  JavaScript (native code a module drives, memory outside its heap), or the
  module's `process.kill` under `--moduleSandbox off` or `audit` without
  `--hardened`, can end the shared process; how it comes back is there too.
- A session reaches only its own per-session workers; hops into them go
  through main, routed by each call's token.
- A forged or stale call token never runs a handler, even with Redis down
  (the check's ~1 ms per call is an accepted cost).
- An environment variable may only add refusals; anything that loosens or
  grants is an explicit operator flag. A loosening never outlives the
  session that made it. A tightening (turning a module off, lowering a cap)
  is never refused.
- One stated exception: `COUNTINGHOUSE_HARDENED_REALPATHS`, the --hardened
  relaunch's marker. A start under Node's permission model with it set reads
  its start configuration from fd 3 -- its grants' real paths and links, the
  settings file's and config files' places, and the ceiling -- and a missing,
  closed, junk or never-written fd 3 refuses the start; a start outside the
  permission model ignores it. It loosens only for whoever already chooses the
  process's environment and descriptors, who chooses how it starts anyway (the
  threat baseline).
- A call that isn't billed still counts against the per-key rate limit,
  and a cancel never loses billing.
- Text a module supplies is cut and cleaned at egress (module-text); values
  a client sends back are never changed. HTTP routes answer only from what
  tools/list advertises.
- Under `--moduleSandbox enforce` a module must not learn whether a file
  outside its root exists; at open time the kernel never follows a link the
  file broker's check didn't approve.
- The runtime deletes only directories it made (an ownership marker
  before every recursive delete).
- The runtime never fetches code over the network.
- A raw API key never goes into a file, log, Map key or long-lived
  structure: key by its fingerprint (`lib/key-fingerprint.js`). Errors and
  logs name which value is at fault, never its content.
- Decide path confinement on the kernel's real path
  (`fs.realpathSync.native`), never JS `realpathSync`. Windows: convert
  paths at one Windows-only boundary, pinned by a test that runs on all
  three OSes. Never loosen a check or widen a grant to make Windows pass.
