# Authentication

Every request carries an API key (`X-CH-Key` header for HTTP and MCP
alike), and `AuthProvider` decides which devices that key can see and
call. There are two built-in backends, selected with
`--authProvider file|couchdb` (default `file`); any other value is refused
at start. See
[`design-decisions.md`](design-decisions.md#authprovider-pluggable-backends-one-narrow-interface)
for why the interface is scoped this narrowly.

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

**Before exposing it**: the auto-generated demo key is for local
development and evaluation only — it grants wildcard access to every
device, with no expiry and no way to distinguish it from a real key once
issued. Replace it (edit `auth.json`, or set `COUNTINGHOUSE_API_KEY`)
before anything reachable outside localhost. See
[`security-model.md`](security-model.md) for the full threat model this
sits inside.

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
file backend. `balance` is read by this provider's underlying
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
`POST /reload-auth`, which reads the new key in under the same `id`. CouchDB keeps the users it looked up cached until a reload or a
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
Use `couchdb` only if you already operate a CouchDB instance for this
deployment; it doesn't offer anything `file` doesn't, aside from fitting
into an existing CouchDB-centric setup.
