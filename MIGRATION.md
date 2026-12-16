# Migration notes

## 8.x -> 9.0.0

Coming from 8.0.0, the breaking changes of 8.0.1 apply too: see [its section in CHANGELOG.md](CHANGELOG.md#801).

### The sqlite auth provider

`--authProvider sqlite` and the `countinghouse-auth-sqlite` command are
removed, and `--authProvider` refuses any value but `file` or `couchdb`.
`auth.json`, the file provider's store, holds all that the sqlite store
held: each key's user name, its device grants (`*` included), `admin`, its
stable `id` (what `set-id` set), and the modules that run as it
(`runsModules`, what `bind-module` set).

To move a store's keys, save the script below as `export-auth-sqlite.js` and
run it with Node 22.16 or later:

```sh
node export-auth-sqlite.js auth.sqlite3 auth.json
```

It needs no countinghouse install and no native module: it uses Node's own
`node:sqlite` (some Node versions print an `ExperimentalWarning` for it). It opens the
database read-only, writes `auth.json` owner-only (mode `0600`), never
replaces a file that is already there, and never prints a key. A device
grant or module binding whose key has no user row was never honoured; it is
left out and counted. On Windows, where a file has no mode, `auth.json`
takes its folder's access list: if others can read it, the server refuses
to start and names the `icacls` command that makes it yours alone.

<!-- export-auth-sqlite:begin -->
```js
'use strict';
// Exports a countinghouse sqlite auth store to auth.json (the file provider's
// shape), owner-only. Usage: node export-auth-sqlite.js <auth.sqlite3> <auth.json>
// Reads the database read-only; never prints a key; refuses to overwrite.
const {DatabaseSync} = require('node:sqlite');
const fs = require('fs');

const [from, to] = process.argv.slice(2);
if (from == null || to == null) {
  console.error('usage: node export-auth-sqlite.js <auth.sqlite3> <auth.json>');
  process.exit(2);
}
const db = new DatabaseSync(from, {readOnly: true});
// (a store made by an older countinghouse may lack the admin or id column)
const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
const pick = ['apiKey', 'userName'].concat(['admin', 'id'].filter((c) => cols.has(c)));
const config = {};
for (const u of db.prepare(`SELECT ${pick.join(', ')} FROM users`).all()) {
  const entry = {};
  if (u.userName != null) entry.userName = u.userName;
  entry.devices = [];
  if (Number(u.admin) === 1) entry.admin = true;
  if (u.id != null) entry.id = u.id;
  config[u.apiKey] = entry;
}
let orphans = 0;
for (const r of db.prepare('SELECT apiKey, deviceID FROM user_devices').all()) {
  if (config[r.apiKey] == null) { orphans++; continue; }
  config[r.apiKey].devices.push(r.deviceID);
}
// (a store made before 6.1.0 has no module_identities table)
const bindings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'module_identities'").get() != null;
for (const r of bindings ? db.prepare('SELECT moduleName, apiKey FROM module_identities').all() : []) {
  if (config[r.apiKey] == null) { orphans++; continue; }
  (config[r.apiKey].runsModules = config[r.apiKey].runsModules || []).push(r.moduleName);
}
db.close();
// 'wx': an existing auth.json is never overwritten
try {
  fs.writeFileSync(to, JSON.stringify(config, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
} catch (e) {
  console.error(e.code === 'EEXIST' ? `${to} already exists; nothing written` : `${to} could not be written (${e.code})`);
  process.exit(1);
}
// (Windows has no file mode: there auth.json takes its folder's access list)
console.log(`wrote ${Object.keys(config).length} entries to ${to}${process.platform === 'win32' ? '' : ' (mode 0600)'}`);
if (orphans > 0) console.log(`skipped ${orphans} grant row(s) whose key has no user row`);
```
<!-- export-auth-sqlite:end -->

Before you start 9.0.0, delete the database (`auth.sqlite3`, with any
`-journal`, `-wal` or `-shm` file beside it), or move it out of the server's
folder and every module folder; keep a copy elsewhere if you want one. It
holds every key. Then start with `--authProvider file` (the default) and
`--authConfigPath auth.json`, or keep `auth.json` in the folder the server
starts from.

What works differently on `auth.json`:

- A change to the sqlite store applied at the next call. A change to
  `auth.json` applies once it is reloaded: `POST /reload-auth`, or the
  `countinghouse_reload_auth` tool.
- A module moved to another identity in `runsModules` takes the new binding
  at its next load or reload, as with `bind-module`.

### The module registry

`--moduleRegistry`, the module registry it read (`countinghouse-modules.db`
in `--modulePath`) and the optional `sqlite3` dependency are removed. A
start given `--moduleRegistry` is refused. Give each module's folder with
`--loadModule <path>`, once per module. To list the modules a registry
held, run this with Node 22.16 or later; it opens the database read-only
and needs no countinghouse install:

```sh
node -e "const {DatabaseSync} = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], {readOnly: true}); for (const r of db.prepare('SELECT name, version, path FROM module_info').all()) console.log(r.name, r.version, r.path)" countinghouse-modules.db
```

Each line is a module's name, its version and its folder: give that folder
to `--loadModule`.

### Also breaking for operators and module authors

- Breaking for operators and module authors: `--moduleSandbox` now defaults to `enforce` (it was `audit`). A module can't start processes or workers or load native code: under `enforce` these can't be granted. It reads files outside its own directory, or gets an environment variable, only when it declares it in its package.json and the operator approves it in `--modulePolicy`. Network hosts are declared and approved there too, but a module's own connections aren't held to them yet: only `CHUtil.request` checks the host (see the security model). A module installed with directory links (pnpm, workspaces, `npm link`) is refused: install it flat. `audit`, which reports these and lets them run, is now an explicit choice: start with `--moduleSandbox audit` to keep the old behaviour. With `--hardened`, `audit` refuses processes, workers and native code too. A module that reads a directory chosen per setup (such as the repo-review example's `defaultRoot`) needs that directory declared and approved, or `audit`. With `--no-workerThread` there is no sandbox (it applies only to module workers), as before, and the start says so. On Windows, `enforce` needs a free drive letter (D: to Z:); with none, the runtime refuses to start rather than run under `audit`.
- Breaking for module authors and operators: a module's remote must declare `tools`, the remote's tools it calls (up to 64 names, visible ASCII); one that names none is refused at load, and `countinghouse-validate` says so with the fix form. The runtime calls no other tool on that remote with its credential, and refuses any other with `REMOTE_TOOL_UNDECLARED` before the call is charged or the remote hears of it. The credential still goes on the connection and the listing of the remote's tools, which holds only the declared ones. A `--remoteCredentials` version 2 binding is always `{slot, url, headers, tools}` with a tool list: a bare slot, or `tools: null`, is refused, in the file and in a load message. A version 1 file (the operator's origin → variables allowance) is unchanged. A module adds its tools to `countinghouse.remotes[].tools`; an operator's version 2 file gives each binding its `url`, `headers` and `tools`.
- Breaking for operators: `--dbUrl` has no default: `--authProvider couchdb` without it is refused at start (exit 2), and `lib/couchdb-adapter/init-db.js` needs it too. A `--dbUrl` that is not a valid URL is refused the same way, before anything can print it. What `init-db.js` prints never shows the URL's user or password.
- Breaking for operators: a `--redisUrl` that names a database, carries a query, gives a user without a password, names port 0 or is a `unix:` URL is refused at start. The refusal says what to give instead.
- Breaking for operators: a start is now refused where `--modulePath`, `--moduleDataPath` or `--storePath` (with `--store local`) is or holds a file countinghouse only reads, whether it is there yet or not, or is inside the device config folder. The files are: the device config folder (by default `config/devices` in the working folder), the `--remoteCredentials`, `--moduleSettings` or `--modulePolicy` file, the auth file while the file provider reads it (by default `auth.json` in the working folder), and the operator's ceiling. This holds under `--moduleSandbox` `enforce` and `audit`. Under `--hardened` it holds in every mode, and the Redis socket (`--redisUrl` a path) is held to the same. A file reached through a link or a folder that sits in a folder modules write in counts as held there, as does the auth file `--authConfigPath` names under `--debug`. A link whose target isn't UTF-8 anywhere on the way to one of those files refuses the start. Where `--hardened` sets Node's permission flags itself, the settings file's folder may not hold the auth file, the operator's ceiling or the Redis socket either. Move the file, or the folder, so that neither holds the other.
- Breaking for operators: a module whose data folder is, holds, or is inside another module's folder, or is or holds a `--modulePath` folder, doesn't start under `--moduleSandbox enforce` or `audit`. One whose `data` or `tmp` folder overlaps its own folder doesn't start under `enforce`, now the default, or under `audit` with `--hardened`. Either can stop a module that started before. Set `--moduleDataPath` to a folder apart from your modules. To keep the data, stop the server first. Copy each module's `data` folder (`<name>/data`) into the new folder, keeping its owner and permissions, and move `.identity-secret`, `.server-id`, `.pins` and `.billing-journal` there where they exist, all under the same names. Leave the modules' code where it is. The old `data` folders keep a copy of the saved data, which uninstalling a module no longer removes; once the modules read their data from the new folder, delete what you don't need there, but not files that came with a module. With `--store local` and no `--storePath`, the store's folder follows `--moduleDataPath`: pass its present folder as `--storePath`. A `--moduleDataPath` beside the modules in a `--modulePath` folder is unaffected.
- Breaking for operators: under `--debug`, `--authConfigPath` naming a file that is not there stops the start; no demo key file is written. `COUNTINGHOUSE_API_KEY` alone no longer reads an `auth.json` from the working folder, so a module that declares calls is bound under `--debug` only through `--authConfigPath` (or, with neither, to the debug key).
- Breaking for `--hardened` operators: `--hardened` now refuses to start on Node 23, and on a Node older than 22.22.2 on 22, 24.14.1 on 24 or 25.8.2 on 25: it exits 2 and names the Node it needs. Node 26 and later is accepted, and only a release build is accepted on any line. Starts without `--hardened` keep the 22.16 minimum.
- Breaking for operators: `--hardened` and `--meter` are on when given alone or as `true`, and off when left out, given as `false`, or given as `--no-hardened` or `--no-meter`. Any other value stops the start (exit 2). Look for either flag with a value in your start commands. A start that gives `--hardened=true` is hardened, and one that gives `--meter=true` with `--store local` keeps balances and limits. Before you upgrade a start with `--hardened=true`, check that it also gives `--workerThread`, that its Node is one `--hardened` accepts (above), that every module is under `--modulePath`, and that no module needs a folder or file it declares: under `--hardened` none is granted; the next point has more. To leave it off, give `--hardened=false` or drop the flag.
- Breaking for operators: more starts are refused, and the refusal names the reason. Refused are a `--requestTimeout` that isn't a number of seconds (such as `1h`), and an `auth.json` that is a JSON array, holds an entry that is not an object, or gives an entry's `devices` as anything but an array. With `--hardened`: Node's permission flags and files of settings or flags for Node, in `NODE_OPTIONS` or on the command line, and a path with a `*` in it. With `--settingsFile`: a `--requestTimeout` or `--maxOutputBytes` above the operator's ceiling, and a looser sandbox where the ceiling forbids one. The [9.0.0 section of CHANGELOG.md](CHANGELOG.md#900) gives each rule.
- Breaking for module authors: `CHDevice.updateDeviceSpec` is removed, with its error code `DEVICE_SPEC_UPDATE_FAIL`. Nothing in countinghouse called it, and it changed what `tools/list` shows without telling clients; in a worker it never reached the runtime's own list at all. A module changes its tools by being reloaded.

## 7.x -> 8.0.0: a module's errors

| 7.x | 8.0.0 |
| --- | --- |
| `throw new DeviceError(code, …)` / `new CHError(code, …)` (module-visible globals) | `return ctx.error(code, message?, details?)` (or throw it, or `callback(err)`); a plain `Error` with a `.code` from a helper without `ctx` |
| any code, the runtime's included (`ARGUMENTS_INVALID`) | the module's own codes only (`INPUT_REJECTED`, …) |

The full list of 8.0.0 changes is in
[docs/upgrading-to-8.md](docs/upgrading-to-8.md).

## 5.x -> 6.0.0: the module shape

**Every existing module keeps working or converts with one command.** Nothing
about `api.json` or `schema.json` changed in 6.0.0 — this is entirely about the
JavaScript around them.

### What changed

A module used to need three files before it did anything: an `index.js` that
answered `discover` by emitting `deviceonline`, a `device.js` that imported each
handler and re-registered it with `setAction(<full URN>, <action>, fn)`, and a
`_getDeviceRootSchema` that read `schema.json` by hand. All three are gone.
`api.json` already declares what exists, so the framework assembles the device
from it.

| 5.x | 6.0.0 |
| --- | --- |
| `index.js` + `device.js` + `com-<ns>-<service>-<action>.js` | `handlers/<serviceShortName>/<actionName>.js` |
| `this.setAction('urn:...:serviceID:greetService', 'hello', fn)` | file path, or a `{greetService: {hello: fn}}` map |
| `function (args, callback)`, reading `args.input` | `(input, ctx)`, returning `{output}` |
| `this` bound to the device | `ctx` |
| `Device.prototype._getDeviceRootSchema` | the framework reads `schema.json` |

Before:

```js
// device.js
const echo = CHUtil.loadFile(`${__dirname}/com-countinghouse-echoService-echo.js`);

function Device() {
  const spec = JSON.parse(fs.readFileSync(`${__dirname}/api.json`).toString());
  CHDevice.call(this, spec);
  this.setAction('urn:countinghouse-com:serviceID:echoService', 'echo', echo.bind(this));
}
CHUtil.inherits(Device, CHDevice);
Device.prototype._getDeviceRootSchema = function() { ... };
module.exports = Device;
```

After:

```js
// handlers/echoService/echo.js  -- and no other file
module.exports = async (input, ctx) => ({output: input});
```

### Running the migrator

```sh
npx countinghouse-migrate-module ./my-module          # or --dry-run first
```

It moves each handler file into `handlers/`, rewrites the signature line and
`args.input` references, deletes `index.js` and `device.js`, and drops the now
meaningless `main` from `package.json`. Handler bodies are otherwise untouched.

It is deliberately conservative and **refuses rather than guesses**. Expect it
to decline, by name, when:

- `index.js` does real discovery (a loop, config reads, more than one
  `deviceonline`). That path is not deprecated — keep the module as it is.
- `device.js` builds a `ServiceClient` in its constructor. That is a
  behavioural change, not a move: see below.
- a handler reads anything on `args` besides `args.input`, or declares a local
  that would collide with the new parameter names.

A refusal leaves the module exactly as it was.

### Composing modules need a hand edit

If your module calls other modules, its clients were built once in the
constructor under a fixed apiKey. In 6.0.0 build them per call from `ctx`:

```js
ctx.serviceClient({deviceID, serviceID, as: 'my-module-internal'}, (err, client) => {
  client.invoke({actionName: 'echo', input: {...}}, (err, data, platformMetering) => { ... });
});
```

`as` is the identity the hop is **authorized** as — your module's own, which
still needs a grant to the target device. The hop is now **billed** to
`ctx.caller` instead, so per-hop cost lands on whoever called your tool. This
is the fix for the "all composite billing shows up under one key" limitation
`docs/composite-tools.md` used to list as a known simplification.

A hop whose billing identity cannot be resolved is refused with
`HOP_IDENTITY_UNRESOLVED` rather than metered for free.

**In 8.0 this changes again:** `as` is refused, and a composing module's hops
authorize as the operator's `runsModules` binding (by the module's
package.json name); `ctx.caller` is `{id, isAdmin}`. See
[docs/upgrading-to-8.md](docs/upgrading-to-8.md#modules-no-longer-receive-api-keys-r2-1).

### Error handling

A typed error (`DeviceError`/`CHError`) keeps its own code whether you throw it
or pass it to a callback — previously a thrown one was flattened to
`DEVICE_INVOKE_EXCEPTION`, so async handlers could not report a typed error at
all. Untyped errors still distinguish "reported" (`callback(err)` ->
`DEVICE_INVOKE_FAIL`) from "crashed" (`throw` -> `DEVICE_INVOKE_EXCEPTION`).

### Deprecated, still supported

- The `(input, ctx, callback)` callback form. Removed in 7.0.0.
- The `com-<reverse-domain>-<service>-<action>.js` filename convention. It has
  no meaning to the framework any more; `handlers/<service>/<action>.js` is
  matched by path.

### Not changed

`api.json`, `schema.json`, the MCP contract, deviceIDs, and the dynamic
discovery path. Converting a module produces byte-identical `tools/list`
output — asserted in `test/mcp-contract/` against a golden sample.


## 4.x -> 5.0.0: the device spec format

**Every existing `api.json` must be converted.** A module whose spec is still
in the 4.x format does not load; the server says so by name and tells you what
to run:

```
DEVICE_SPEC_VALIDATION_FAIL ... stage=validateDeviceSpec -- this api.json is in
the pre-5.0.0 spec format (found a serviceStateTable in service urn:...).
Convert it with: npx countinghouse-migrate-spec <module directory>
```

The converter ships with the package:

```sh
npx countinghouse-migrate-spec ./my-module          # rewrites ./my-module/api.json
npx countinghouse-migrate-spec --stdout ./my-module # print instead, to diff first
```

It is order-preserving and idempotent — running it twice, or over a tree that
mixes converted and unconverted modules, is safe. It converts `api.json` only;
`schema.json` is untouched, and so are the pointers into it.

### What changed

An action now holds its own input, output and fault schemas. Previously it
listed argument *names*, each naming an entry in a `serviceStateTable`, which
held the actual pointer into `schema.json` — two lookups to answer "what does
this tool take?", inherited from UPnP by way of CDIF 3.x. There is no state
table anymore; the state values it nominally held stopped being readable when
`/get-state` was removed earlier in 5.0.0.

```jsonc
// 4.x
"actionList": {
  "echo": {
    "description": "...",
    "argumentList": {
      "input":  {"direction": "in",  "relatedStateVariable": "A_ARG_TYPE_echo_Input"},
      "output": {"direction": "out", "relatedStateVariable": "A_ARG_TYPE_echo_Output"}
    },
    "fault": {"schema": "/fault/echoService/echo/fault"}
  }
},
"serviceStateTable": {
  "A_ARG_TYPE_echo_Input":  {"dataType": "object", "schema": "/echoService/echo/input"},
  "A_ARG_TYPE_echo_Output": {"dataType": "object", "schema": "/echoService/echo/output"}
}

// 5.0.0
"actionList": [
  {
    "name": "echo",
    "description": "...",
    "input":  {"schema": "/echoService/echo/input"},
    "output": {"schema": "/echoService/echo/output"},
    "fault":  {"schema": "/fault/echoService/echo/fault"}
  }
]
```

- `actionList` is an **array**; each element carries its own `name`. This
  mirrors the MCP tools array. Action names must be unique within a service —
  previously implicit (they were object keys), now checked and reported.
- `input`, `output` and `fault` are three optional sibling keys. Each is the
  same `{"schema": "<pointer into schema.json>"}` object `fault` already used.
  An action that declares no `input` takes none.
- `serviceList` is **unchanged**: still an object keyed by service URN.
- **Removed**, and now rejected rather than ignored: `serviceStateTable`,
  `relatedStateVariable`, `direction`, `retval`, `dataType`, `sendEvents`,
  `defaultValue`, `allowedValueRange`, `allowedValueList`, `configId`,
  `specVersion`, `realPrice`, `priceInfo`, `freeCount`, `apiCache`, `apiLog`.

### Scalar arguments must be rewritten by hand — the converter will not guess

Scalar (non-object) arguments are gone with `dataType`: every argument is a
JSON Schema document, and a constraint that used to live in
`allowedValueRange`/`allowedValueList` belongs in that schema.
`--allowSimpleType`, which was what let a scalar argument through at all, was
removed earlier in 5.0.0.

**If your module declares a state variable whose `dataType` is anything other
than `object`, `countinghouse-migrate-spec` stops with an error rather than
converting it:**

```
$ npx countinghouse-migrate-spec ./my-module
./my-module/api.json: urn:...:serviceID:dimming/setLevel/input: state variable
"A_ARG_TYPE_setLevel_Input" has no schema pointer (dataType number). Only
object arguments carry over to the 5.0.0 format.
$ echo $?
1
```

Nothing is written when this happens, and other modules named on the same
command line are still converted; the exit status is 1 if any failed.

This is deliberate. A scalar argument has no schema document to point at, and
inventing one would mean guessing both the wire shape your handler receives and
the property name to wrap it in — a choice that silently changes your tool's
`inputSchema` and breaks every caller. Nothing about that should be automatic.

The rewrite is mechanical. Wrap the scalar in an object, move its constraints
into the schema, and unwrap it in the handler.

**Before** — `api.json`:

```json
"actionList": {
  "setLevel": {
    "description": "Set the dimmer level.",
    "argumentList": {
      "input":  {"direction": "in",  "relatedStateVariable": "A_ARG_TYPE_setLevel_Input"},
      "output": {"direction": "out", "relatedStateVariable": "A_ARG_TYPE_setLevel_Output"}
    }
  }
},
"serviceStateTable": {
  "A_ARG_TYPE_setLevel_Input": {
    "dataType": "number",
    "allowedValueRange": {"minimum": 0, "maximum": 100},
    "defaultValue": 50
  },
  "A_ARG_TYPE_setLevel_Output": {"dataType": "boolean"}
}
```

**After** — `api.json`:

```json
"actionList": [
  {
    "name": "setLevel",
    "description": "Set the dimmer level.",
    "input":  {"schema": "/dimming/setLevel/input"},
    "output": {"schema": "/dimming/setLevel/output"}
  }
]
```

**After** — the matching entries in `schema.json`, where the range and the
default now live:

```json
{
  "dimming": {
    "setLevel": {
      "input": {
        "type": "object",
        "properties": {
          "level": {"type": "number", "minimum": 0, "maximum": 100, "default": 50}
        },
        "required": ["level"],
        "additionalProperties": false
      },
      "output": {
        "type": "object",
        "properties": {"ok": {"type": "boolean"}},
        "required": ["ok"]
      }
    }
  }
}
```

**After** — `device.js`, unwrapping one level:

```js
// before: function(args, callback) { var level = args.input; ... }
function setLevel(args, callback) {
  var level = args.input.level;          // now a property of the input object
  // ...
  return callback(null, {output: {ok: true}});   // was: callback(null, {output: true})
}
```

Mapping for the other retired state-variable fields:

| 4.x state variable | 5.0.0 equivalent |
|---|---|
| `dataType: "number" / "integer"` | `{"type": "number"}` / `{"type": "integer"}` inside the object |
| `dataType: "string"` / `"boolean"` | `{"type": "string"}` / `{"type": "boolean"}` |
| `allowedValueRange: {minimum, maximum}` | `"minimum"` / `"maximum"` on the property |
| `allowedValueList: [...]` | `"enum": [...]` on the property |
| `defaultValue` | `"default"` on the property (advisory; the framework no longer substitutes it) |
| `sendEvents` | nothing — event delivery was removed, see below |

Note that `defaultValue` was only ever *stored*, never substituted into a call:
it fed `/get-state`, which 5.0.0 also removes. Putting it in the schema as
`default` documents the intent for a client without changing behaviour.

After rewriting, re-run the converter over the module: it will report
`already in the 5.0.0 format, unchanged` once no `serviceStateTable` remains,
and the server's own meta-schema validation is the final check.

### What did not change

The MCP contract, for every tool that still exists. A converted module produces
byte-identical `tools/list` output — same tool names, descriptions,
`inputSchema` and `outputSchema`. The spec format describes tools; it is not
part of what a client sees, and this is asserted by a test
(`test/mcp-contract/01-tools-list-unchanged.js`) against a golden sample
captured before the conversion.

### The one tool that did disappear

`echo_device_echoservice_echowithapicache` is gone. It is the **only**
difference between the complete 4.x tool surface and the 5.0.0 one: no other
tool was removed, none was added, and no surviving tool's description or
schemas changed.

The action behind it (`echoWithAPICache` on `echo-device-module`) existed
solely to demonstrate the per-action response cache, which 5.0.0 removes (see
below). It was a demo action on a bundled example module, not part of any
documented API — but it was reachable over MCP, so removing it is a contract
change and is recorded as one rather than left for someone to discover.

This is pinned by `test/mcp-contract/02-approved-tool-changes.js`, which
compares the 5.0.0 surface against a sample captured at commit `31f1316`
(before any 5.0.0 work) and fails if any tool disappears without being listed
as approved. Removing a tool breaks every client that calls it, so it has to be
a decision rather than a side effect.

## Also removed in 5.0.0: the API response cache and the event subsystem

Both are gone, and they went together because the second depended on the first.

### The response cache (`--apiCache`, per-action `apiCache: <ms>`)

**Removed.** A cached response was served without the call reaching the device
module — but metering, rate limiting and the module's own bookkeeping all sit
*on* that call path. A cache hit therefore returned a billable result that
nothing billed for, and the per-apiKey limiter never saw. That is not a tuning
problem, it is the cache and the per-call metering model disagreeing about what
a call *is*, and this project's whole reason to exist is metering per call.

Gone with it: the `Cache-Control: max-age=` response header derived from it,
`Session.apiKeyFreq`, `lib/hash-key.js` and `lib/input-key.js` (no other
consumer), and the `echoWithAPICache` demo action on `echo-device-module`
(see above — it is the one tool this release removes).

If you need caching, put it in front of countinghouse (a reverse proxy) or
inside your module where you can decide what a billable call is. Do not expect
the runtime to serve a response it did not meter.

### The event subsystem (`--sioServer`, `--wsServer`)

**Removed**: the socket.io and WebSocket servers, the
`event-sub` / `event-unsub` / `wss` / `get-state` routes, `Subscriber` and
`WsSubscriber`, and the state machinery `get-state` read.

Two reasons:

1. **It never delivered anything.** `subscribeEvent` validated the request and
   returned success without registering a listener, and
   `Subscriber.prototype.publish` was defined but called from nowhere. A client
   could subscribe successfully and then wait forever. This deletes dead code,
   not a working feature.
2. **It was UPnP-era plumbing, gated on the cache.** Event subscription came
   from the CDIF 3.x device model, where a controller subscribes to a physical
   device's state variables. It was also literally gated on the response cache
   (`subscribeEvent` refused unless `--apiCache` was on *and* the action
   declared `apiCache`), so removing the cache left it unreachable regardless.

The auth story it did have was real — a handshake-time apiKey check plus a
per-`subscribe` device-access check, the same `AuthProvider` every HTTP/MCP
route uses. That is deliberately kept written down in
[`docs/cross-cutting-matrix.md`](https://github.com/mchen6/countinghouse/blob/v9.0.0/docs/cross-cutting-matrix.md)'s event-channel
row, as the bar to meet if event delivery is ever reinstated. MCP's own
server-to-client notification mechanism is the more likely shape for that, not
a second socket.io server.

### Detailed API logging (per-action `apiLog`)

**Removed.** `--apiMonitor` stays and always writes the summary log (timestamp,
start time, isError, isHTTP). The `apiLog` flag switched it to also pushing
every call's input and output *body* into redis — a per-tenant data-retention
decision the spec format has no business making. No bundled module declared it.

## Versioning: why the first real release is 4.0.0

`countinghouse` is not a new package that happens to share code with something
older — it is the continuation of **CDIF 3.x** (`@apemesh/cdif`), renamed. The
version number carries that lineage forward rather than restarting it, so
`4.0.0` reads the way a major bump should: same project, breaking changes
since 3.x.

Those breaking changes, all documented below:

- **The module-facing global API was renamed twice**, `CdifUtil`/`CdifDevice`/
  `CdifError` -> `McpForgeUtil`/... -> `CHUtil`/`CHDevice`/`CHError`. A 3.x
  device module referencing the old names does not run unchanged.
- **`CHUtil.recordCall` was removed** and replaced by `CHUtil.recordUsage`,
  which is app-layer bookkeeping and never touches balance. Balance is now
  deducted exactly once per cross-worker call by the platform itself (the
  "billing authority" rule — see
  [`docs/design-decisions.md`](https://github.com/mchen6/countinghouse/blob/v9.0.0/docs/design-decisions.md)). A module that
  metered itself under 3.x was double-billing and must drop that call.
- **The authorization model was rebuilt around `AuthProvider`**
  (`--authProvider file|sqlite|couchdb`), replacing the inline
  Redis-cache-then-CouchDB logic. Deployments that relied on the old CouchDB
  user schema keep working via the `couchdb` backend, but the default is now
  a flat `auth.json` and a separate `admin` capability gates the
  module-lifecycle endpoints. See
  [`docs/authentication.md`](https://github.com/mchen6/countinghouse/blob/v9.0.0/docs/authentication.md).
- **The metering identity is unified on
  `encodeLegacyTool(deviceID, serviceID, actionName)`** across every entry
  path. Per-tool pricing or free-call quotas keyed by the old MCP tool name
  (`toolPriceRecord`) must be re-keyed.
- **The HTTP header is `X-CH-Key`** (was `X-Apemesh-Key`, then
  `X-MCPForge-Key`).

**About `countinghouse@0.0.1` on npm**: that was a name-reservation
placeholder published before any of this existed. It contains no usable
release and nothing upgrades from it. `4.0.0` is the first real published
version of this package.

**4.0.1 supersedes 4.0.0.** 4.0.0 shipped with `sqlite3` already optional,
but its failure message did not explain *why* the optional backend was
unavailable, and the limitation was undocumented. 4.0.1 adds the diagnosis
(the prebuilt binding needs glibc >= 2.38; the message reports the host's
actual version and both ways forward) and documents it in
[`docs/authentication.md`](https://github.com/mchen6/countinghouse/blob/v8.0.0/docs/authentication.md#sqlite) and README. No API
changes -- if 4.0.0 works for you, 4.0.1 changes nothing but the error text
you see when it doesn't.

---

This project has been rebranded twice: `@apemesh/cdif` -> `mcpforge` -> `countinghouse`
(final name). Project history and origin are preserved (see README); these notes list
what changed on the public API surface for anyone integrating against the framework or
writing device modules, in chronological order.

## apemesh/cdif -> mcpforge

## Package and CLI

- npm package name: `@apemesh/cdif` -> `mcpforge`.
- CLI executable: `cdif` -> `mcpforge` (`bin/cdif` -> `bin/mcpforge`).
- `license` field corrected from the non-standard `"APEMESH standard license"`
  string to `"Apache-2.0"`, matching the repository's `LICENSE` file (Apache 2.0).
  This was a pre-existing typo, not a change of license terms.
- The `@apemesh/cdif-device-db` private-registry dependency was merged in-tree at
  `lib/device-db.js`. No private registry access is required to install anymore.

## Global API surface (breaking)

Device modules access framework helpers via globals injected by the sandbox. These
were renamed:

| Old | New |
|---|---|
| `global.CdifUtil` | `global.McpForgeUtil` |
| `global.CdifDevice` | `global.McpForgeDevice` |
| `global.CdifError` | `global.McpForgeError` |
| `global.DeviceError` | unchanged |

Device modules that reference `CdifUtil`, `CdifDevice`, or `CdifError` by name
(e.g. `CdifUtil.loadFile(...)`) need to update those references.

## HTTP header

- `X-Apemesh-Key` -> `X-MCPForge-Key`.

## Bundled example device modules

- The bundled `echo-device-module` and `echo-device-client-module` URN namespace
  changed: `urn:apemesh-com:serviceID:*` -> `urn:mcpforge-com:serviceID:*`. This
  only affects the framework's own example/test modules — URNs are chosen by each
  device module's author and are not enforced or parsed by the framework itself,
  so third-party device modules using any other namespace are unaffected.

## Not changed

- Device UUID generation (`lib/mcpforge-device.js`, `UUID.v5` namespace seed) was
  deliberately left as `https://registry.apemesh.com/packages/...`. This string is
  never dereferenced as a real URL — it is only a stable hash seed for deriving a
  device's persistent UUID from its `friendlyName`. Changing it would silently
  reassign the UUID of every existing device on upgrade, which is a far more
  disruptive break than the renames above, for no functional or user-visible
  benefit. It stays as-is intentionally.
  (8.0 changed it after all: see the CHANGELOG and docs/upgrading-to-8.md.)
- `error-info.zh-CN.json` (localized error messages) is kept, `zh-CN` is still
  available via `--locale zh-CN`. The default flipped to `en-US` afterward
  (commit `c95384b`); `error-info.en-US.json` has since reached full parity
  with `error-info.zh-CN.json` (same key set, currently 118 each).
  (A later release removed it: the runtime is in English only, and passing
  `--locale` has no effect. See the CHANGELOG.)

## mcpforge -> countinghouse

`mcpforge` conflicted with an existing GitHub project/npm package, so the project
was renamed again to its final name, **countinghouse**, before any public release.

### Package and CLI

- npm package name: `mcpforge` -> `countinghouse`.
- CLI executable: `mcpforge` -> `countinghouse` (`bin/mcpforge` -> `bin/countinghouse`),
  with a short alias `cth` registered alongside it (both point at the same script).

### Global API surface (breaking)

The globals injected by the sandbox for device modules now use a short `CH` prefix
instead of the full `McpForge` prefix:

| mcpforge-era | countinghouse (current) |
|---|---|
| `global.McpForgeUtil` | `global.CHUtil` |
| `global.McpForgeDevice` | `global.CHDevice` |
| `global.McpForgeError` | `global.CHError` |
| `global.DeviceError` | unchanged |

(Combined with the previous rename: `CdifUtil` -> `McpForgeUtil` -> `CHUtil`, and
likewise for `CdifDevice`/`CdifError`.)

### HTTP header

- `X-MCPForge-Key` -> `X-CH-Key`.

### Bundled example device modules

- URN namespace: `urn:mcpforge-com:serviceID:*` -> `urn:countinghouse-com:serviceID:*`
  (framework's own example/test modules only, same caveat as the previous rename).

### Not changed (same reasoning as before)

- Device UUID generation (`lib/countinghouse-device.js`, `UUID.v5` namespace seed)
  is still `https://registry.apemesh.com/packages/...` — untouched by either rename,
  intentionally, to avoid reassigning every existing device's persistent UUID.
  (8.0 changed it after all: see the CHANGELOG and docs/upgrading-to-8.md.)
