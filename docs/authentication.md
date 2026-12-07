# Authentication

Every request carries an API key (`X-CH-Key` header for HTTP and MCP
alike), and `AuthProvider` decides which devices that key can see and
call. There are three built-in backends, selected with
`--authProvider file|sqlite|couchdb` (default `file`). See
[`design-decisions.md`](design-decisions.md#authprovider-three-pluggable-backends-one-narrow-interface)
for why the interface is scoped this narrowly and why three backends
exist at all.

`--debug` (used by this repo's own test suite) bypasses `AuthProvider`
entirely — every apiKey is accepted. That's for local iteration only, not
for anything reachable beyond localhost.

## `file` (default)

A flat JSON file, `auth.json` in the working directory by default
(`--authConfigPath` to point elsewhere):

```json
{
  "your-api-key":   {"userName": "you",      "devices": ["*"]},
  "your-admin-key": {"userName": "operator", "devices": ["*"], "admin": true}
}
```

`devices` may list specific deviceIDs, or the literal string `"*"` for
every device.

**The file holds API keys in the clear, so keep it yours alone.** The
runtime reads `auth.json` only when it is this user's own, a regular file
under one name (never through a link) and owner-only: mode `0600` on
Linux and macOS, an ACL that lets only you read it on Windows. Anything
else refuses the start (exit 2), naming the fix, for example:

```
/path/to/auth.json is accessible by group or others (mode 644); it must be 0600, as it holds API keys: chmod 600 /path/to/auth.json
```

Create it with `install -m 600 /dev/null auth.json` (or `chmod 600
auth.json` after writing it), and keep it so when you edit it.

A `POST /reload-auth` of your own file that others may only read (an edit
such as `jq ... > tmp && mv tmp auth.json` leaves it `0644`) still applies
what tightens, so a revoked key never stays live: an entry removed, devices
or `runsModules` narrowed, `admin` dropped. A module that two entries
claimed stays unbound when one of them drops it. The reload refuses what
adds or widens: a new key, a changed `id` or `userName`, or any wider grant.
Its answer is `ok: false` while anything was refused, with `changed` (the
entries changed) and a `note` naming each refused change by entry number and
the fix: `chmod 600`, then reload again. A file another user owns, one others
may write in, a link, or a file that is not a regular one under one name is
refused whole, and the current config is kept.

Under `--hardened`, the server creates a missing `auth.json`, the demo
key, before it relaunches itself under Node's permission model. The
relaunched server may read the file but never write it. On Windows the file's
ACL is checked then too. The relaunched server can't read an ACL, so every
`POST /reload-auth` there applies only what tightens, as above: restart it
to apply what adds or widens.

An entry with no `userName` has no name to callers: bills and
`check_balance` show `null`, and the start warns. It is never named by its
key.

`admin` is optional and defaults to `false`. It is a **separate capability
from `devices`** — see [Admin keys](#admin-keys) below. A key can have
`devices: ["*"]` and still not be admin (that is exactly what the
auto-generated demo key is), or be admin without any device grants.

**Zero-config first run**: if `auth.json` doesn't exist yet, a demo key
with wildcard access is generated and written to `auth.json`, owner-only
(so it survives a restart). The key itself is never printed, only where to
read it:

```
============================================================
countinghouse: no /path/to/countinghouse/auth.json found.
Generated a demo API key with access to every device, written to
/path/to/countinghouse/auth.json (readable by you only); the key is not printed.
Read it there, and replace it before any real deployment.

Edit /path/to/countinghouse/auth.json to add real keys (keep it mode 0600), or set
COUNTINGHOUSE_API_KEY for single-key mode instead.
============================================================
```

An *existing* `auth.json` — even an empty `{}` — is never overwritten;
that's treated as a deliberate "no one is authorized yet" state, not a
first-run gap to paper over.

**`COUNTINGHOUSE_API_KEY`**: for deployments where writing a file is
friction (a container, say), set this environment variable instead. That
key gets wildcard access without `auth.json` needing to exist at all, and
works independently of (and in addition to) whatever the file contains.

**Security boundary**: the auto-generated demo key is for local
development and evaluation only — it grants wildcard access to every
device, with no expiry and no way to distinguish it from a real key once
issued. Replace it (edit `auth.json`, or set `COUNTINGHOUSE_API_KEY`)
before anything reachable outside localhost. See
[`security-model.md`](security-model.md) for the full threat model this
sits inside.

## `sqlite`

Same zero-external-service property as `file`, but a real db file instead
of hand-edited JSON — useful once there are more keys than are
comfortable to maintain by hand.

> **Platform limitation — this backend needs a working `sqlite3` native
> module, and that is not available everywhere.**
>
> `sqlite3` is an **optionalDependency**. It ships a prebuilt native binding
> linked against **glibc 2.38**, so on a host with an older glibc (Ubuntu
> 22.04 LTS ships 2.35) the package installs successfully and then fails to
> *load*, with `ERR_DLOPEN_FAILED`. Marking it optional is therefore
> necessary but not sufficient: npm only skips a dependency that fails to
> install, and this one installs fine.
>
> Selecting `--authProvider sqlite` on such a host fails at startup with an
> explicit message naming the cause, this system's glibc version, and both
> ways forward:
>
> ```
> --authProvider sqlite requires the optional "sqlite3" package, which is
> installed but cannot be loaded on this host.
>   Cause:   sqlite3 ships a prebuilt native binding that requires glibc >= 2.38;
>            this system has glibc 2.35.
>   Fix (a): rebuild sqlite3 from source against this system's glibc:
>              npm install sqlite3 --build-from-source
>            (needs a C++ toolchain: build-essential and python3)
>   Fix (b): use --authProvider file (the default), which needs no native
>            modules at all
> ```
>
> **Nothing else is affected.** The `file` and `couchdb` backends, the MCP
> gateway, metering, rate limiting and the module-lifecycle routes all work
> normally without `sqlite3` — the documented `--loadModule` startup path
> never touches the module registry DB (the only other thing that uses it).
> Covered by `test/module-loading/02-sqlite3-unavailable.js`, which runs the
> whole file-backend flow with `sqlite3` made unloadable.
>
> **npm and install scripts.** With npm 11.20.0 (bundled with Node 26.13.0),
> `npm install` still ran `sqlite3`'s install script, which fetches its
> binding, but warned that it is "not yet covered by allowScripts", and
> `npm help install-scripts` already describes dependency install scripts as
> blocked by default; if a fresh install leaves `sqlite3` without its
> binding, allow it with `npm install-scripts approve sqlite3` (it records
> the approval in your `package.json`'s `allowScripts`).

The CLI below has the same requirement, and reports the same diagnosis.

Start the server with `--authProvider sqlite` (`--authConfigPath` sets the
db file path, default `./auth.sqlite3`), then manage users with the
bundled CLI (it operates on the db file directly, not through the running
server). The database holds keys in the clear: the CLI and the server
create it owner-only (`0600`), and refuse one that is not this user's own
and owner-only, naming the `chmod 600` that fixes it. SQLite's own files
beside it (`-journal`, `-wal`, `-shm`) are held to the same rule. On Linux
and macOS its directory must be one only you can write in (your own or
root's, and not group- or world-writable, sticky or not), because SQLite
plays back a `-journal` it finds beside the database, whoever put it there.
Every directory above it must be yours or root's, and writable by no one
else, except a sticky one such as `/tmp`, or your own primary group's. That
group is accepted because most Linux systems give each user a private group
of their own, and a umask of `0002` then leaves the directories in a home
group-writable (`0775`) with no one else in the group. The store's own
directory stays strict either way. If your primary group is shared with
other users, keep the store under directories that group can't write in. So
keep the database out of a shared directory such as `/tmp` itself. On Windows
the directory is not checked: keep the database in a folder only you can
create files in. Under `--hardened` on Windows the sqlite store is refused at
every start (its ACL can't be checked there); use the file provider there.
Under `--hardened` the database's directory must also be a folder of its own (the server is granted write on it): a start is refused when it is or holds your home folder, countinghouse's installation, its module folders or store, is inside countinghouse's code, or holds a link. The default, `./auth.sqlite3`, is refused when the working folder is one of those; give `--authConfigPath` a folder of its own.

A command about a user reads that user's API key from **stdin**, never
from an argument (an argument would sit in your shell history and in the
process list): pipe it in, or run the command at a terminal and type it at
the prompt `API key (input hidden): `, which does not show what you type.
Nothing the CLI prints holds a key; `list` names users by name and id.

```sh
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js add-user alice
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js grant '*'
node bin/countinghouse-auth-sqlite.js list
# alice (id -): *

printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js revoke '*'
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js grant some-specific-device-id
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js remove-user

# admin rights (see "Admin keys" below) -- independent of device grants
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js set-admin true
node bin/countinghouse-auth-sqlite.js list
# alice (id -, admin): some-specific-device-id
printf '%s\n' "$KEY" | node bin/countinghouse-auth-sqlite.js set-admin false

# a composing module's identity (the sqlite form of auth.json's runsModules,
# docs/composite-tools.md): by the module's package.json name
printf '%s\n' "$INTERNAL_KEY" | node bin/countinghouse-auth-sqlite.js bind-module composite-demo
node bin/countinghouse-auth-sqlite.js list
# composite-demo-identity (id -): *; runs modules: composite-demo
node bin/countinghouse-auth-sqlite.js unbind-module composite-demo
```

A binding, a rebind (which says which identity the module moved from) and an
unbinding take effect at the module's next load or reload: a running module
keeps the binding it was verified with. `remove-user` removes the key's
bindings too. The CLI's ok lines name users by user name, never by key, and
a database it creates is owner-only (mode 0600).

Pass `--dbPath <path>` before the subcommand if not using the default
location. `grant`/`revoke` take a deviceID or the literal `'*'` for
wildcard access, matching `file`'s convention.

There's deliberately no HTTP endpoint for managing keys — an endpoint for
"who's allowed to authenticate" would itself need authenticating, which is
circular complexity this doesn't need.

## `couchdb`

For an existing CouchDB-backed deployment. Needs the optional `nano`
package, not installed by default:

```sh
npm install nano
```

Tested with the current nano (11); it uses the promise API that nano has had since 7.

Without it, starting with `--authProvider couchdb` fails fast with:

```
CouchDBAuthProvider requires the "nano" package, which is not installed. Run: npm install nano
```

On a fresh CouchDB instance, set up the `_users` db and the design
document this provider queries:

```sh
node lib/couchdb-adapter/init-db.js --dbUrl http://admin:password@127.0.0.1:5984
```

(safe to re-run — it updates the design document in place rather than
failing on a conflict). Start the server with `--authProvider couchdb
--dbUrl <same url>`. Both need `--dbUrl`: there is no default URL, and so no
built-in admin credential. What they print never shows the URL's user or
password.

User documents look like:

```json
{
  "type": "user",
  "appKey": "your-api-key",
  "userName": "you",
  "balance": 0,
  "devices": [{"deviceID": "some-device-id"}],
  "admin": false
}
```

`devices` may also contain `{"deviceID": "*"}` for wildcard access — an
addition on top of the original schema, kept for consistency with the
other two backends. `balance` is read by this provider's underlying
document but not part of `authenticate()`'s result; balance and pricing
are `MeteringProvider`'s domain, not `AuthProvider`'s.

## Admin keys

Device access answers *"which tools may this key call?"*. It says nothing
about *"may this key change what the server is running?"* — that is a second,
independent capability, `admin`.

**These endpoints require an admin key**, and reject everything else with
`403 ADMIN_REQUIRED` (`lib/routes/admin-only.js`):

| Endpoint | What it does |
|---|---|
| `POST /load-module` | Load a module from a filesystem path into the running server |
| `POST /unload-module` | Unload a loaded module |
| `POST /restart-module` | Restart a loaded module's worker |
| `POST /reload-module` | Reload a module from its current code (under `--workerThread`, a restart in a new worker) |
| `POST /shutdown` | Stop the server process: answered `202`, then the calls running drain and are billed before the exit |
| `POST /get-module-device-list` | List the devices a named module provides |

Treat an admin key as an operator credential, not a tenant credential:
`/load-module` takes a filesystem path and runs whatever module is there,
with the full privileges of the server process (see
[`security-model.md`](security-model.md)). It is not something to hand to a
tenant so they can install their own tools.

How to grant it:

```jsonc
// file backend -- auth.json
{"your-admin-key": {"userName": "operator", "devices": ["*"], "admin": true}}
```

```sh
# sqlite backend (the key on stdin)
printf '%s\n' "$ADMIN_KEY" | node bin/countinghouse-auth-sqlite.js add-user operator
printf '%s\n' "$ADMIN_KEY" | node bin/countinghouse-auth-sqlite.js set-admin true
```

```sh
# COUNTINGHOUSE_API_KEY is admin as well as wildcard-device -- it is the
# single-shared-key mode, so it has to be usable end to end on its own.
COUNTINGHOUSE_API_KEY=... node ./framework.js ...
```

For `couchdb`, set `"admin": true` on the user document (the design document
emits it, see `lib/couchdb-adapter/init-db.js`).

**Two things worth knowing before you go looking for why a call is 403:**

- **The auto-generated demo key is *not* admin.** It gets
  `{"userName": "demo", "devices": ["*"]}` — wildcard device access, no admin
  rights. A fresh checkout can call every tool immediately, but cannot
  `/load-module`. Add `"admin": true` to it in `auth.json`, then
  `POST /reload-auth` with an admin key or restart, if you want that from
  the demo key. (A reload from a file that can't be verified as yours applies
  only what tightens and refuses "admin granted": restart then.)
- **`--debug` bypasses this, along with everything else.** Under `--debug`
  every key resolves to an admin session, which is why the repo's own test
  suite can call these endpoints freely. That is a property of `--debug`, not
  a way to configure admin access. **Normal use does not need `--debug`** —
  including hot-loading modules, which is what an admin key is for. See
  [`cli-and-api-reference.md`](cli-and-api-reference.md).

## The opaque user id

Each user gets an opaque id, the same across every module on this server
and nothing a module under `enforce` can turn back into a key or a name: `u_` and 22
characters, an HMAC-SHA256 under the server's identity secret. Its source
is the auth entry's optional `id` field when there is one, else the API key
(domain-separated, so an `id` equal to another user's key never gives that
user's id). Per-user module data and repeatable job schedulers are scoped by
it. With a stable `id`, rotating the key keeps the user's id; without one,
the id changes with the key.

The secret is 32 random bytes, kept as 64 hex characters in
`<moduleDataPath>/.identity-secret` (`<storePath>/.identity-secret` in
ch-local's single-identity profile; owner-only, generated on first start)
or given as `COUNTINGHOUSE_IDENTITY_SECRET` in the same form; both present
and different refuses the start. Changing the secret changes every id. A
worker is never given the secret or the index of ids; under `enforce` it can't
read the secret file either (under `audit` it can: see the security model's
[audit limit](security-model.md#what-the-module-sandbox-adds-and-what-it-does-not-stop)).

## Rotating a key

A repeatable job's scheduler belongs to the user that created it: its id is
the job's name scoped to the user's [opaque id](#the-opaque-user-id) (8.0.0).
**Give the entry a stable `id` first**: then a rotated key keeps the same
opaque id, and the schedulers and per-user module data stay the user's.
Without a stable id, the new key cannot reach the old key's schedulers.
Before rotating such a key, remove its repeatable jobs
(`POST /devices/:id/remove-job` `{name, isRepeat: true}` with the old key)
and recreate them with the new one, or have an admin remove them afterwards
by their full scheduler id (`<id>:<name>`, as bullmq lists it) in place of
the name. A job is
authorized each time it runs. With a stable `id`, the schedulers stay the
user's through a rotation. On the file provider the rotation takes effect at
`POST /reload-auth`, which reads the new key in under the same `id`. On
sqlite no reload is needed: a run whose key the database no longer holds
makes the runtime read the entries once more, and the run goes on under the
new key. CouchDB keeps the users it looked up cached until a reload or a
restart, so there the old key keeps working until then. A request with a key
the provider accepts but the runtime hasn't read in yet waits briefly (at
most 1.5 s) for that read, so it reaches the user's jobs; one that can't wait
so long goes on under an id of its own until the read lands. A key the
provider's listing doesn't show is not waited for again for 30 s, or until a
reload or another read changes the index. Without a stable `id`, once the old key is gone
from the config (after `POST /reload-auth`, for the file and CouchDB
providers), its schedulers' next runs are refused `SYSTEM_ERROR_UNKNOWN_USER`
and the schedulers removed, and its queued jobs fail the same way; recreate
what is still wanted with the new key.

## Choosing a backend

Start with `file` — it's the default for a reason, and covers everything
from local evaluation through a handful of hand-managed production keys.
Move to `sqlite` once editing JSON by hand for every new key stops
scaling. Use `couchdb` only if you already operate a CouchDB instance for
this deployment; it doesn't offer anything the other two don't, aside
from fitting into an existing CouchDB-centric setup.
