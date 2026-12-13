---
name: countinghouse-module
description: "Use when writing a new countinghouse module, or when a user asks for a tool to be hosted on a countinghouse runtime. Covers decomposing a requirement into services and actions, the module file layout, and checking it. On ch-local you never load a module yourself: the user adds it with add-module in their own terminal."
---

# Writing a countinghouse module

A countinghouse module is a directory the runtime loads and exposes as one or
more MCP tools. Your job is to turn a user's requirement into that directory,
with the user approving the design before code exists.

## Decide what it may return, before what it does

The output schema decides what the answer can hold. A tool whose output schema
is `{type: 'object'}` promises nothing; a tool whose output schema has fields
for findings and counts, and no field that can hold a file, has nowhere in its
answer to put one, whatever a model asks it to do. That is about the answer
only: the schema doesn't stop a handler from sending data over the network.

So the first question is not "what does this tool do" but **"what is this tool
allowed to return?"** Ask the user. If they say "summarize our logs", ask
whether the summary may quote raw log lines. Their answer is a schema
constraint, and encoding it is most of the value they came for.

## Decomposing a requirement

- **One action is one schema-typed operation.** If describing it needs the word
  "and", consider two actions.
- **A service groups related actions** on one device. Most modules need exactly
  one service; reach for a second only when the two groups would sensibly be
  used independently.
- **A chain belongs in a composite action**, not in the model. If the user's
  request is "read X, then check Y, then report" and the intermediate data is
  large or sensitive, that is one action calling others via `ctx.serviceClient`
  — not three tools the model has to join. See `docs/composite-tools.md`.
- **Name for a reader who has never seen it.** The action `description` is what
  an LLM reads to decide whether to call it, and an action with no description
  is skipped entirely when `tools/list` is built.

## If it must ask the user: ask first, act after

An action may declare questions (`api.json`'s `questions`) and ask one with
`ctx.ask(name, values)`. The handler does not wait: with no answer it ends
(`ASK_PENDING`), and the client's retry runs it again from the top. So put
every `ctx.ask` **before** anything the handler cannot do twice:

- every `ctx.call` before the ask **runs again** on the retry, with
  whatever it costs or changes;
- a message sent, a record written or a payment made before the ask
  **happens twice**, and has happened once even if the user declines.

Never catch `ASK_PENDING` (from your own ask, or a part's through
`ctx.call`): let it pass. Catch `ASK_UNAVAILABLE` to fall back when there is
no one to ask. Keep a question's values the same on every run, and never
treat an answer as proof of a person. Validate cannot check any of this;
say it to the user when you show the split.

## Show the split before writing files

Present the proposed device, services, actions and — most importantly — what
each action may return. Wait for the user. This is where a wrong assumption is
cheap; after four files exist it is not.

Then call `countinghouse_validate_plan` to check names, duplicates, missing
descriptions and collisions with tools already on the runtime.

## The layout

```
my-module/
├── package.json   # name and version
├── api.json       # device, services, actions, schema pointers
├── schema.json    # JSON Schema 2020-12 documents
└── handlers/
    └── greetService/      # service SHORT name (after ":serviceID:")
        └── hello.js       # one file per action
```

That is the only format: no `index.js`, no `device.js`, no `"main"` in
`package.json`. A main entry without `handlers/` is refused
(`MODULE_LAYOUT_UNSUPPORTED`); shared code goes in a plain file the handlers
require.

A handler is `async (input, ctx)`; `input` is already validated.

```js
module.exports = async (input, ctx) => ({output: {text: `hello ${input.name}`}});
```

To fail a call, return the module's own error code (never one of the
runtime's):

```js
module.exports = async (input, ctx) => {
  if (input.name.trim() === '') return ctx.error('INPUT_REJECTED', 'name must not be blank');
  return {output: {text: `hello ${input.name}`}};
};
```

Full reference: `docs/module-development.md`.

## The loop

1. `countinghouse_validate_plan` — before any file exists.
2. Write `package.json`, `api.json`, `schema.json`, `handlers/`.
3. `countinghouse_validate_module` — repeat until `ok: true`. It returns
   *every* problem, each naming the stage and the fix; do not fix them one per
   run.
4. `countinghouse_load_module` — note the `toolNames` it returns. If
   `discoveryComplete` is `false`, `toolNames` may be incomplete; the call is
   worth retrying.
5. `countinghouse_call_tool` with one of those names, and real arguments.
6. Show the user the call and its output.

Without a running server, the installed `countinghouse-validate` is the same
check from a shell (exit 0 clean, 1 problems, 2 unusable path): in a project
that has countinghouse, `npx --no-install countinghouse-validate ./my-module`;
with ch-local, `node "<home>/app/node_modules/countinghouse/bin/countinghouse-validate.js" ./my-module`.
Never a bare `npx countinghouse-validate`: without a local copy it fetches
whatever npm package has that name.

On a hosted runtime, the authoring tools need the runtime started with
`--authoringTools` and an admin key. If they are missing from `tools/list`,
that is why (under ch-local, see below). Keep the
default worker mode: a module whose handler file calls
`process.exit()` while being required by `countinghouse_load_module` is a
reported failure in worker mode, but takes the whole runtime down under
`--no-workerThread`. A handler file that throws is a reported failure in both.
A fault in native code can end the runtime in either mode.

## Under ch-local

You are under ch-local, the user's own install, when `tools/list` has
`countinghouse_validate_plan`, `countinghouse_validate_module` and
`countinghouse_load_module` but no `countinghouse_call_tool`. There the loop
ends differently:

- Write the module in a folder the user chooses, outside the ch-local home
  (`~/.countinghouse`, or `$COUNTINGHOUSE_HOME`). A folder inside it, one
  holding it, or one reached through a link is refused
  (`OWN_MODULE_PATH_REFUSED`).
- Its `package.json` declares `"countinghouse": {"role": "scenario"}`:
  only a scenario's tools are listed here.
- `countinghouse_validate_plan` works as above. `countinghouse_validate_module`
  checks the files without running any of the module's code. A problem with
  the folder itself (a link, a special file, too large) is reported first,
  alone: fix it and validate again before the other checks run.
- `countinghouse_load_module` (with the folder's absolute path) loads
  nothing. It answers `OWN_MODULE_NEEDS_TERMINAL`, which is expected, not a
  failure: its message holds the command the user runs in their own
  terminal. Give the user that command exactly as the answer has it; do not
  rebuild it. Never run it yourself, and never answer its question: the user
  confirms what is added. Step 4's `toolNames` and retry advice do not apply.
- Once the user has added it, its tools are in `tools/list` like a pack's:
  call them directly. `countinghouse_call_tool` does not exist here, and
  calling it is answered like any unknown tool.
- Never suggest `--authoringTools` or an admin key: they are for a hosted
  runtime.
- After any change to the module's code, the user runs `add-module` again
  and confirms again.

## When it does not appear in tools/list

`docs/module-development.md` has the full checklist. The five that account for
almost everything:

1. `MODULE_LAYOUT_UNSUPPORTED` — a main entry (`"main"` or `index.js`) and no
   `handlers/`: the retired format; the error names the file.
2. `DEVICE_SPEC_VALIDATION_FAIL` — `api.json` fails the meta-schema; the error
   names the instance path.
3. `MODULE_NO_DEVICE_ONLINE` — the device assembled from `api.json` failed;
   the message quotes the earlier error.
4. `LOAD_MODULE_FAIL` — a handler file threw while being required.
5. Loaded but absent — an action with no `description`, or whose input or
   output schema holds a hidden character, is skipped; under `--stdio` or the
   shared runtime only a module with `role: "scenario"` is listed (a part
   never is); and `tools/list` is filtered by what the caller may use.
