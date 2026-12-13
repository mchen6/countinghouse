# Module authoring

**Describe what you want to a coding agent; get a validated, loaded, callable
countinghouse module back — with the design approved before any file exists.**

Authoring a module means making `api.json`, `schema.json` and a `handlers/`
tree agree with each other. Getting that wrong used to be quiet: the module
loaded, nothing appeared in `tools/list`, and the log said nothing useful.
Finding out took a running framework, which took Redis.

This toolchain removes both problems. Validation runs standalone in
milliseconds, and the four MCP tools below let an agent drive the whole loop
without a human editing JSON.

## The division of labour

The tempting design is a tool that reads a natural-language requirement and
returns a module. It is the wrong one: such a tool needs a model behind it,
while the thing calling it *is already a model* — one holding the user's
codebase and the conversation. You would be putting a smaller, blinder model
inside a tool call, where nobody can see its reasoning.

**The agent thinks; countinghouse supplies ground truth the agent cannot
derive.** Decomposing a requirement into services and actions happens in the
agent's conversation with the user, where the user can correct it. What this
toolchain contributes is knowledge (a skill) and checks (tools that answer
precisely and cheaply).

## From a shell

```sh
npx countinghouse-validate ./my-module
```

Checks `api.json`, `schema.json` and the handler map against each other, and
prints **every** problem it finds — each naming the stage, what was found, and
the way out — rather than stopping at the first. No Redis, no server.

Exit codes are the contract: `0` clean, `1` problems found, `2` path unusable.
`--json` emits the result as one JSON document for machine consumers.

To see a module load in a running framework, start it with `--loadModule`:
a module that fails any check is refused and the log names the stage. No
flag loads a module that fails its checks (8.0.0 removed `--verifyModule`,
which did).

## From an agent

Start the runtime with `--authoringTools` and call it with an admin key. The
authoring tools appear:

| Tool | Purpose |
|---|---|
| `countinghouse_validate_plan` | Check a proposed device/services/actions split **before any file exists** — names, duplicates, missing descriptions, collisions with tools already on this runtime, and an optional `calls` array (see [Composing](#composing-countinghousecalls) below). Returns the tool names the plan would produce. |
| `countinghouse_validate_module` | The CLI's check over MCP. Returns `{ok, module, problems}`. |
| `countinghouse_load_module` | Load a module from a local path into the running runtime. Returns the tool names it made callable, plus `discoveryComplete`. |
| `countinghouse_call_tool` | Invoke a tool by name — so a just-loaded module can be called without waiting for the client to refresh its tool list. |
| `countinghouse_reload_auth` | Re-read the auth configuration without a restart, the same as `POST /reload-auth`. |
| `countinghouse_lookup_identity` | The user behind an opaque caller id this server issued, the same as `POST /identity-lookup`. |

### The loop

1. Propose the split, **show the user, wait** — this is where a wrong
   assumption is cheap.
2. `countinghouse_validate_plan`.
3. Write `package.json`, `api.json`, `schema.json`, `handlers/`.
4. `countinghouse_validate_module`, until `ok: true`. It returns every problem
   at once; do not fix them one per run.
5. `countinghouse_load_module`. If `discoveryComplete` is `false`, `toolNames`
   may be incomplete and the call is worth retrying.
6. `countinghouse_call_tool` with one of those names, and real arguments.
7. Show the user the call and its output.

The skill that drives this ships in the repo at
[`.claude/skills/countinghouse-module/SKILL.md`](../.claude/skills/countinghouse-module/SKILL.md),
so pointing a coding agent at a clone is enough — nothing to install.

Its first rule is the one worth repeating here: **decide what a tool is
allowed to return before deciding what it does.** The output schema decides
what the answer can hold: a tool whose schema has no field that can hold a file
has nowhere in its answer to put one, whatever a model asks of it. The schema
doesn't stop a handler from sending data over the network.

## Composing: `countinghouse.calls`

A module that needs to call another module by name declares what it may call
in **its own `package.json`**, not `api.json` — the device spec format did
not change for this at all:

```json
{
  "countinghouse": {
    "calls": ["repo-scan/scanService.scan", "secret-detect/detectService.detect"]
  }
}
```

Each entry is an address, `<module>/<service>.<action>` — the target's
`friendlyName`, the raw last segment of its service URN, and its action
name. Not the target's MCP tool name (`repo_scan_scanservice_scan`): that's
deduped and load-order-dependent, so it cannot be hardcoded reliably. The
handler then calls it with `ctx.call('repo-scan/scanService.scan', input)` —
see [`module-development.md`](module-development.md#calling-other-modules) for
the full mechanism.

**The identity is not yours to declare.** A module says what it calls; it
never says who it calls as. Which auth identity a module's inner hops are
authorized as is bound separately, after the module is written, by the
operator listing the module's name (its package.json `name`, which the
server loads it under) in that identity's `runsModules` entry in the auth
config. That split is deliberate: the same
module can be deployed twice, under two different identities with two
different grants, without editing it.

**Both validators know about `calls`, at different depths.** They cannot
substitute for each other:

- `countinghouse_validate_plan` accepts an optional `calls` array in the same
  shape, checked against whatever targets are already loaded on this
  runtime — useful for approving a chain's shape before any file exists.
- `countinghouse_validate_module` (and the CLI it wraps) checks `package.json`'s
  real `countinghouse.calls` for shape and duplicates, with no server needed
  — but it cannot know whether a named module, service or action actually
  exists, only that the address is well-formed.
- **Neither one binds the identity or confirms the grant.** That check —
  along with confirming the target actually exists — happens only when the
  module is loaded into a running runtime (`DeviceManager`'s composition
  verification, which runs once discovery finishes). A module can validate
  clean and still fail at load time if no identity's `runsModules` claims it,
  or if the bound identity lacks a grant to a declared target. Load it (step
  5 of the loop) and check the server log before declaring the chain done.

## Asking the user: ask first, act after

A handler may put one of its action's declared questions to the user
(`ctx.ask`, [module development](module-development.md#asking-the-user-ctxask)).
The handler does not wait: with no answer yet it ends, the client shows the
form, and the retry runs it again from the top. So the rule is one line,
**ask first, act after**, and it is stated plainly because it costs money
and can do damage:

- **Every hop made before the ask is made again on the retry, and billed
  again.** A handler that calls three parts and then asks pays for six part
  calls when the user answers.
- **A non-idempotent action before an ask happens twice.** A message sent,
  a record written or a card charged before the ask is done on the first
  run and again on the retry; if the user declines, the first one has still
  happened.
- **Neither validator can see it.** Whether a handler acts before it asks
  is in its code, which `countinghouse_validate_module` does not analyse.
  Review it.

Over composition a part may ask too: its question goes to the user of the
call that reached it, under the listed scenario's name (the part is never
named to the client). The scenario's `ctx.call` then rejects with
`ASK_PENDING`; let it pass, and on the retry both run again. The rule holds
for the whole chain: a scenario that calls a part that asks should call it
before anything it cannot do twice.

The user reads a part's question under the scenario's name. So a scenario
vouches for its parts' declared questions: review a part's `questions` when
you review the scenario.

## Roles: scenarios and parts

`package.json` `countinghouse.role` is `"scenario"` or `"part"`. Without a role,
a module is listed as it always was.

- **A scenario** is what an agent calls. `--loadModule <scenario>` also loads
  every module named before the slash in its `countinghouse.calls`. Each one
  is found from the scenario's own directory, under its bare name
  (`ch-step-redact`) or under any npm scope (`@countinghouse/ch-step-redact`),
  and must be the module whose `api.json` has that `friendlyName`. Parts
  that call parts load the same way, and each module loads once. A module
  given directly with `--loadModule` is listed whatever the order. Parts are
  expanded at startup only: a scenario loaded later at runtime brings no parts.
- **A part** loaded by a scenario is not listed. A `tools/call` or
  `invoke-action` from outside answers `MODULE_NOT_LISTED`, while its
  scenario's `ctx.call` reaches it as before. A part loaded directly with
  `--loadModule` is listed, so it can be exercised alone.
- **Tool names:** a scenario's actions are listed under their bare names
  (`ci_failure_triage`). Every other module keeps `<device>_<service>_<action>`.
- **A scenario is not loaded** when one of its parts is missing
  (`PART_MISSING`) or when a bare name is already a listed tool's, a runtime
  built-in's or an earlier scenario's (`TOOL_NAME_TAKEN`). The log says which. Other modules load
  normally.
- **A part two scenarios share is loaded once.** A runtime holds one version
  of a module, so if they need it at different versions, the later scenario
  is not loaded (`PART_VERSION_CONFLICT`).
- **The single-identity profile** (`--store local` without
  `--authConfigPath`) lists only the scenarios' tools. The balance check and
  the authoring tools are not listed, and a call to them by name answers
  `MODULE_NOT_LISTED`. Direct peer channels are off there. An explicit
  `--directPeerChannels` is refused at start (exit 2, "choose one"), because
  a peer hop carries no usage call id: its server calls would go unrecorded,
  and the receipt would say less was read than was.

## The receipt and the usage report

Every `tools/call` on a listed module is counted at the runtime's boundary.
- **In:** each call to a declared server, as bytes of text read.
- **Out:** the bytes of the tool's own text result, the decoded bytes of its
  image, audio and inline resource blocks (`inlineBytesOut`), and the bytes
  behind its resource links (`linkedBytesOut`).

A scenario's successful result also carries a receipt. `_meta['countinghouse/receipt']`
holds `{calls, bytesIn, bytesOut, servers}`, and a second text block holds its
sentence, for example `read 3.1 MB in 14 calls to github; 2.4 KB reached the
model.`. `structuredContent` is your output exactly as validated, except that
an image or audio value is replaced by its reference (see module-development),
so a closed output schema stays the guarantee. A scenario's top-level output
field named `receipt` is refused `RECEIPT_RESERVED`, because there the name is the runtime's. Any other module's
`receipt` field (a payments receipt, say) passes through untouched: the
runtime adds no receipt to it.

A scenario's error or refusal carries no receipt, whatever it read. Its
usage is still recorded, and the usage report counts it.

If a server call was still running when the call answered, the receipt holds
`complete: false` and its sentence says the figures are the least that was
read: `read at least 7 B in 1 call to github (some calls were still
running)`. A server call that ends after the
answer is never recorded. Counting starts when a server call goes out, so a
hop to a part that hasn't made its server call yet doesn't count. A cancelled
call gets no receipt, because a cancelled request is sent no answer.

When hosting with direct peer channels on (the default outside the
single-identity profile), a receipt doesn't count the server calls a part
makes over a direct peer channel, because such a hop carries no usage call
id. A call that took one while it was still open says so: its receipt holds
`directHops: true` (a fact, not a count), and its sentence says that server
calls made through direct channels are not counted, beside whatever was
counted, instead of "no server was called". A hop matched after the call
answered (one the call didn't wait for) is not seen.
`ctx.usage()` says the same while the call runs.
In the single-identity profile, which ch-local starts, peer channels are off
and every server call is counted.

A task-augmented call (`tools/call` with `task`) is counted the same way: the
run's server calls under its own call id, and its result when the task
finishes. `tasks/result` carries the same receipt for a task that succeeded;
a failed task's result carries none.

The call id that ties a call's server calls to it belongs to the runtime. A
hop that states one its worker was not given is refused with
`USAGE_CALL_FOREIGN`, and nothing is forwarded or recorded. A hop made under a
call that has already ended (its run timed out) goes on without the id, so
nothing more is recorded under it. A part makes its `ctx.call` and remote
calls before it answers: a call made after the part answered is refused
`USAGE_CALL_FOREIGN`, because the call is no longer the part's.

Two limits, stated rather than enforced:
- **Ownership is per worker.** A worker running two calls at once owns both,
  so a module can misattribute between its own concurrent calls, and nothing
  else. R2-1's per-call token (issued and bound by the main thread, so a
  worker cannot forge it) is what closes this.
- **A module that leaves the id off a hop** undercounts its own receipt. It
  cannot inflate anyone else's.

`countinghouse_usage_report`, listed to every key, reports the same counts by
tool, server, scenario (the top-level module a call was made to) or module. A key sees its own calls; an admin sees every
caller by opaque id. `since` and `until` set the window (`since: "all"`: from
the first record; with no `since`, a plain key's window is the last 31 days
and an admin's is everything). The headline is the period's totals, with the
tokens of what the tools read that did not reach the model: an estimate,
`{estimate, method}`, per tool call `max(0, bytes its server calls read -
bytes its result returned) / 4`, rounded per tool call so that the day rows
add up to the total. It counts all of what the tools read as if the model
would have read it. Below it come one row per day with activity (at most 366) and a profile: call and server-call time,
errors by code, and server calls per call.

## When `tools/list` changes

`tools/list` is recomputed from live device specs on every request, so a
loaded module's tools appear on the next call. The server also says when a
client's list changed (a module loaded, unloaded, reloaded, or turned on or
off, or a reload of the auth config that changes the key's grants), where
the client can hear it:

- a 2026-07-28 client opens a `subscriptions/listen` stream with
  `notifications.toolsListChanged`, and gets
  `notifications/tools/list_changed` on it;
- a 2025-11-25 client of a `--stdio` runtime, or of a shared runtime's
  session, gets it unasked, once it has listed
  (`capabilities.tools.listChanged`); its prompts and resources are told the
  same way, with `notifications/prompts/list_changed` and
  `notifications/resources/list_changed`, once it has listed them
  (`capabilities.prompts.listChanged`, `capabilities.resources.listChanged`);
  a session is told of any change to the module set, which may leave its own
  lists the same; a client that goes on in 2026-07-28 after its initialize is
  told nothing unasked;
- a 2025-11-25 client over HTTP has no stream to hear it on, and lists again.

The loop does not wait for the notice: `load_module` returns the names it made
callable, and `call_tool` invokes them.

## Security boundary

**Two independent gates: `--authoringTools` (default off) AND an admin key.**
Neither alone is sufficient, and the flag is checked before any identity work,
so admin-ness cannot substitute for it.

Default-off matters because `load_module` plus `call_tool` is arbitrary code
execution with a friendly name. It must not be one flag-flip away on a
deployment that merely happens to have an admin key configured.

With the flag off, these tools are **byte-identical to tools that do not
exist** — same JSON-RPC envelope, same error code — so a caller cannot detect
that the feature is present. That property is structural: the disabled
response is produced by the same line of code as a genuinely unknown tool, not
by a second call site kept in sync by hand.

`countinghouse_validate_module` runs the module under test in a throwaway
worker set up as a load of that module would be (a child process under
`--moduleSandbox off` and in single-thread mode), so an uncaught error or a
`process.exit()` in caller-supplied code stays in that worker or child and
doesn't reach the gateway ([limit](security-model.md#workers-share-one-process)) — and a re-validated module is never served
from a stale `require` cache.

**This is a local development flow**: an agent holding an admin key against a
runtime the user started. It is not a multi-tenant feature.

## Known limits

- **`load_module` loads into the runtime and cannot be isolated.** A module
  whose entry calls `process.exit()` will take the server down when running
  without `--workerThread`. **Use `--workerThread` when authoring** — the
  worker ends instead, and the call returns a reported failure after a bounded
  15s wait (a fault in native code can still end the server:
  [limit](security-model.md#workers-share-one-process)). Running `validate_module` first (step 4) catches a
  `process.exit()` at load anyway.
- **`discoveryComplete: false`** means the post-load discovery wait ran out;
  `toolNames` may be incomplete. Retry rather than treating it as final.
- **`validate_plan` is deliberately provisional.** It catches a subset of what
  `validate_module` catches, earlier. If agents skip it and go straight to
  writing files, it should be deleted rather than defended.

## Reference

- [`module-development.md`](module-development.md) — the module format itself
- [`composite-tools.md`](composite-tools.md) — modules that call other modules
- [`cli-and-api-reference.md`](cli-and-api-reference.md) — flags and endpoints
- [`security-model.md`](security-model.md) — what worker isolation does and does not provide
