# Deployment posture

Under `--moduleSandbox enforce`, countinghouse's module sandbox keeps modules
apart **from each other, and from tenants' data,** inside one Node process,
within the limits the [security model](security-model.md) lists. It does
**not** isolate countinghouse from the host. The two are layers: run countinghouse as an
unprivileged user, in a container with memory and CPU limits and the
default seccomp profile, and let the sandbox do the part only it can do.
"Sandboxed" never means "no container needed".

This page says why, gives a reference setup (Docker Compose and Kubernetes),
and lists what the in-process sandbox does not give. The sandbox itself is
described in [security-model.md](security-model.md); this page is about where
to put the process.

## What the sandbox does, and what it doesn't

In worker mode (the default) with `--moduleSandbox enforce`, each module runs
in its own worker thread. Its file access goes through a broker on the main
thread, it sees only its own `/app`, `/data` and `/tmp`, and refused
built-ins and native code are blocked. Every decision that protects one
tenant from another (who may call what, billing, the file namespace, the
quota) is made on the main thread. That is what keeps a module away from
another module's files and from other tenants' keys and balances.

It doesn't keep **countinghouse itself** away from the host: the process,
its user, its kernel. For that, use what the host gives you: a separate
user, a container, cgroup limits, a seccomp filter. In a container, an escape
from the in-process sandbox still faces the kernel boundary.

## What the in-process sandbox does not give

In order of weight:

1. **One process, one address space.** Every module and the main thread
   share one Node process: the descriptor table, the environment, the working
   directory, the user id, memory and CPU. Each worker has its own JavaScript
   heap, but a bug in V8 or Node, or one escape from the JavaScript-level
   lockdown, lands in the main thread, which holds every tenant's keys and
   the balance ledger. In a container the same escape still faces the
   kernel. Native code is denied (`process.dlopen`, `.node` files,
   `process.binding`, `node:ffi`), which removes the easiest route but not
   the shared process.
2. **The sandbox depends on enumerating Node's surface.** The file broker
   decides on the main thread, outside the module's worker, but the patch that
   routes a module's calls to it runs inside the worker and covers a list of
   entry points.
   Every Node release can add one: Node 26 added `fs.openAsBlobSync`, which a
   completeness test caught. The coming network broker will have the same
   shape over a larger surface (`fetch`'s own sockets, `dns`, `dgram`,
   `http2`, WebSocket). A kernel never has to say "we found them all".
3. **Checks inside the worker are only as strong as the worker.** Module code
   shares its worker's runtime and can reach its state (through
   `require.cache`, for instance). Everything that protects other tenants is
   decided on the main thread, so a module tampering with its own worker
   hurts only itself, short of ending the process they share
   ([limit](security-model.md#workers-share-one-process)). But nothing like a container's kernel boundary sits
   between a module and the code that guards it.
4. **No kernel-level resource isolation.** Containers have cgroups;
   countinghouse has per-worker heap limits, message-rate caps, disk quotas,
   job bounds and broker deadlines. A module can still keep a CPU core busy,
   and the descriptor table and libuv's thread pool are shared by the whole
   process. Resource isolation is bounded by policy, not enforced by the
   kernel: a hostile module is likelier to degrade the server than to escape
   it.
5. **The process's privileges are the module's privileges.** Everything a
   module does, the kernel sees as the countinghouse process: the same uid,
   no seccomp filter of its own, no capability drop.
6. **Fragility across Node versions.** `--hardened` rests on Node's
   permission model, which is partly experimental (`--allow-net` on Node 26;
   [nodejs/node#66812](https://github.com/nodejs/node/issues/66812)), and the
   sandbox rests on patching `fs` and on require hooks. Kernel interfaces
   don't move like that.

The network is also not yet a boundary: until sandbox parts 3 and 4, a module
can open outbound connections, so network policy belongs to the container or
host (below). See security-model.md's
[accepted gaps](security-model.md#what-this-explicitly-does-not-provide-accepted-gaps-and-limits)
for the full list.

## The posture

- **An unprivileged user.** Never root. In the official Node images, the
  `node` user (uid 1000).
- **A container,** with:
  - memory and CPU limits;
  - the runtime's default seccomp profile (Docker applies it unless told
    otherwise; in Kubernetes set `seccompProfile: RuntimeDefault`);
  - all capabilities dropped and no privilege escalation;
  - a read-only root file system, with volumes only for the module directory
    and module data.
- **countinghouse's own layer on top:** `--moduleSandbox enforce` (the
  default; `audit`, which only logs, is an explicit choice), and
  optionally `--hardened`, Node's permission model, as a second in-process
  layer. Never `--debug` in production.
- **Redis reachable from countinghouse only.** Redis holds the balance
  ledger, job data and sessions; a module must never reach it. The
  in-process denial of the Redis endpoint is not a network boundary (item 2
  above), so enforce it in the network: a separate network in Compose, a
  NetworkPolicy in Kubernetes.
- **The auth config as a secret,** mounted read-only. With the file provider
  (the default), the file must exist: if it's missing, the provider tries to
  write a demo key to that path, which fails on a read-only mount, and the
  start stops with exit 2 (`AUTH_CONFIG_INVALID`, naming the path).
- **Behind an ingress.** countinghouse binds `127.0.0.1` unless `--bindAddr`
  is given. A loopback bind inside a container is reachable only from the
  same network namespace (a proxy sidecar in the same Kubernetes pod). With
  an ingress in another container, bind `0.0.0.0` inside the container and
  publish the port to nothing but the ingress's network, so the exposure is
  the same.

## Module settings

A module can declare settings (see
[Module settings](module-development.md#module-settings)). On a server you
run, give their values in one file with `--moduleSettings <file>`:

```json
{"@acme/weather-tool": {"units": "imperial", "defaultRepo": "acme/api"}}
```

- The file is read at each module load and reload, and never written by the
  runtime. Mount it read-only beside the policy file.
- Each value is checked against the module's declaration. A `hostname` or
  `url` value must be inside the module's granted `permissions.net`.
- A setting the module declares `required` and the file leaves unset refuses
  that module's load, and the log says which setting.
- As with `--modulePolicy`, a module's file calls can't read it under
  `enforce` and are refused (`EACCES`) under `audit`, but `audit` does not
  confine a module; under `off` nothing keeps a module from it.
- A file that cannot be read, or is not an object of objects, stops the start
  (exit 2).

## Reference: Docker Compose

A sketch to adapt, not a supported image. It assumes the repository checked
out next to it, and your reviewed modules in `./modules`.

```dockerfile
# Dockerfile
FROM node:24-slim
WORKDIR /opt/countinghouse
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY framework.js ./
COPY bin ./bin
COPY lib ./lib
COPY spec ./spec
USER node
EXPOSE 9527
ENTRYPOINT ["node", "/opt/countinghouse/framework.js"]
```

```yaml
# compose.yaml
services:
  countinghouse:
    build: .
    command:
      - --bindAddr=0.0.0.0
      - --moduleSandbox=enforce
      - --redisUrl=redis://redis:6379
      - --authConfigPath=/run/secrets/auth.json
      - --modulePath=/var/lib/countinghouse/modules
      - --moduleDataPath=/var/lib/countinghouse/module_data
      - --loadModule=/var/lib/countinghouse/modules/my-module
    secrets: [auth.json]
    volumes:
      - ./modules:/var/lib/countinghouse/modules:ro
      - module_data:/var/lib/countinghouse/module_data
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    mem_limit: 2g
    cpus: 2
    # a stop drains first: the calls running, up to --requestTimeout and a
    # second, then their charges, up to about 11 s (42 s in all with the
    # defaults); Docker's default 10 s would kill it mid-drain
    stop_grace_period: 45s
    networks: [front, back]
    # no `ports:`: only the ingress, on `front`, reaches it
  redis:
    image: redis:7
    networks: [back]          # countinghouse only
  ingress:
    image: caddy:2             # TLS, then reverse_proxy countinghouse:9527
    ports: ["443:443"]
    networks: [front]
secrets:
  auth.json:
    file: ./secrets/auth.json
volumes:
  module_data:
networks:
  front:
  back:
    internal: true
```

Notes:
- The auth file holds API keys in the clear, and the runtime reads it only
  when it is the runtime user's own and owner-only (mode `0600`); anything
  else refuses the start. A Compose `file:` secret (outside swarm) is a bind
  mount that keeps the host file's owner and mode, so give the host file to
  the image's user and make it owner-only:
  `chmod 600 ./secrets/auth.json && sudo chown 1000 ./secrets/auth.json`
  (the mode first: once the file is another user's, you can no longer
  change it without `sudo`)
  (1000 is the `node` user in `node:*` images).
- `back` holds only countinghouse and Redis, and is `internal`, so it has no
  route out.
- Each module's `data` and `tmp` under `--moduleDataPath` are made 0700 at
  every start of the module, group and setgid bits included: they are the
  module's private directories by design. On Windows the mode has no effect:
  the folders get the access Windows gives new folders there. Keep
  `--moduleDataPath` in a folder only the runtime's user can reach, such as
  one under that user's profile, where the default is. A backup that needs
  them runs as the runtime's user, or backs up `--moduleDataPath` as a whole.
  When it prepares a module's folders (each time a module starts, and at a
  session's first call), the server warns about the module data folder, a
  module's own folder or its sessions folder when other users can write it or
  another user owns it, and about a folder above the module data folder that
  other users can write without the sticky bit. It changes no folder's mode or
  owner, and gives no such warning on Windows. Under `--hardened` the folders
  above it are not checked.
- A module's `data` and `tmp` must not overlap module code. Under `enforce`
  and `audit`, a module doesn't start if its data folder is, holds, or is
  inside another module's folder (one installed in a `--modulePath` folder, a
  `--loadModule` directory, or any module the runtime has loaded), or if it is
  or holds a `--modulePath` folder. An overlap of `data` or `tmp` with the
  module's own directory is refused under `enforce`, and under `audit` with
  `--hardened`; plain `audit` reports it and never empties a `tmp` that
  overlaps. A module whose own code is inside, or holds, a known module's data
  (its data root, or its `data` and `tmp` where they really are) is also
  refused under `enforce`, and under `audit` with `--hardened`; plain `audit`
  reports it.
  `--moduleDataPath` may sit in `--modulePath` beside the modules. Don't
  install modules inside another module's data directory.
- `--modulePath` and `--moduleDataPath` are distinct names: under
  `--hardened`, a granted directory whose name another grant extends is
  refused (`X` beside `X_data`; see
  [cli-and-api-reference.md](cli-and-api-reference.md)).

## Reference: Kubernetes

The same posture, in outline:

- **A Deployment** of one replica: the gateway keeps in-memory state, so
  scaling out needs more design first. A long-running server (the HTTP
  profile) claims its data directory's server id (`.server-id`, which names
  the job queue) on Redis: a second live one with that id on the same Redis
  is refused at start; for more capacity, see this one-replica note. Its
  pod spec has:
  - `securityContext`: `runAsNonRoot: true`, `runAsUser: 1000`,
    `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`,
    `capabilities: {drop: [ALL]}`, `seccompProfile: {type: RuntimeDefault}`;
  - `resources.limits` for memory and CPU;
  - `terminationGracePeriodSeconds: 45` or more: a stop drains first (the
    calls running, up to `--requestTimeout` and a second, then their
    charges, up to about 11 s: 42 s in all with the defaults), and the
    default 30 s would kill it mid-drain, cutting a call running past it.
    Raise it with `--requestTimeout`;
  - the auth config from a **Secret**. A Secret volume's files are owned by
    root, and the runtime reads the auth file only when it is its own user's
    and owner-only (it holds keys), so an initContainer, running as the same
    user, copies it into an `emptyDir` with mode `0600`
    (`install -m 600 /secret/auth.json /run/secrets/auth.json`), and the
    server reads it from there;
  - module data on a **PersistentVolumeClaim**, and modules baked into the
    image or on a read-only volume. Operator review happens when the image
    is built, which keeps "countinghouse never fetches code over the
    network".
- **A ClusterIP Service** and an **Ingress** in front. Bind `0.0.0.0` in the
  container, or bind loopback and run the proxy as a sidecar in the same
  pod.
- **NetworkPolicies:**
  - Redis accepts ingress only from the countinghouse pods;
  - countinghouse's egress is limited to Redis, DNS, and the hosts your
    module policy approves. Until the network broker, this is the network
    boundary for modules.
- **Restart policy:** the Deployment default (`Always`).

## Local mode: `--store local`, no Redis

For a client machine (the client-pack launcher), `--store local` keeps
what the runtime held in Redis in files under `--storePath` (default
`<moduleDataPath>/../store`) and in memory, and opens no socket of its own:
metering (`metering.json` with `--meter`; without it calls are counted in
memory and none is refused), a module's `ctx.redis` data (`kv.json`), and
jobs and MCP tasks in an in-process runner. `--redisUrl` with
`--store local` is refused ("choose one"). Several runtime processes may
share one store directory: every write is locked and merged by key. They
must run on one host and in one PID namespace: the lock judges whether its
holder is alive by its process id and start time, so a store shared across
hosts (a network filesystem) or across PID namespaces (containers sharing a
volume) can take a live holder's lock for a dead one's.

What local mode does not keep: jobs and tasks live in memory only, so a
restart forgets them (`tasks/get` for a task from an earlier process
answers "not found"), and a finished job is kept for `--jobResultTtl`
seconds. The device log is kept in memory only, the last 1000 entries per
device. Over `--stdio`
without `--authConfigPath` the server runs as one user, its key made at
start and written nowhere ([security model](security-model.md)).
A `--stdio` runtime on Redis is one session: its job queue is its own
process's (`{chj-<server id>-<8 hex>}`), so several on one data directory
and one Redis (each MCP client spawning its own) run side by side, none
refused, and the tasks an earlier process queued are not run. Its finished
jobs are removed three hours after they finish (a task's question is kept
two); the few keys its queue leaves on Redis when the process ends (the
queue's meta, its id counter and its events stream) stay.

Writes reach the store's files on a schedule (metering within about half
a second, a module's `ctx.redis` data within five seconds), and at once
when the process stops cleanly: stdin closing (how a `--stdio` client ends
it), SIGINT (Ctrl-C), or SIGTERM on Linux and macOS. On Windows a kill
(`taskkill /F`, a terminated job) ends the process with no handler run, so
the writes since the last scheduled one are lost there: up to about half a
second of metering and five seconds of `ctx.redis` data.

A clean stop drains first. SIGINT, SIGTERM, Ctrl+Break (SIGBREAK) on
Windows, `POST /shutdown` (answered `202 {"ok": true, "draining": true}`
first) and stdin closing each begin it. The runtime keeps accepting
connections, but refuses new work: a new call, task, job or stored result's read is answered
`RUNTIME_BUSY` (retryable), after it is counted against its key's rate
limit, and never runs; a job runner takes no new job (under Redis a job
fetched as the stop began goes back to waiting, for the next start). The stop
then waits for the calls and task passes already running to answer, up to
`--requestTimeout` and a second, and for their charges to be written, up
to the local store's ten-second wait for its lock and a second. Then the
process exits. A file call a module made through the runtime that is still
blocked in the system at the exit (on a network volume that never
answers) would hold the exit for as long as it stays blocked,
so the process waits up to a second for it, then ends by SIGKILL instead,
after its charges are written, and says so on stderr. A call the system itself can't interrupt (on some hard
network mounts) can hold even a `SIGKILL`; then only the volume answering
ends it. A call blocked in the system that the runtime does not track (a
module's DNS lookup, or its compression or crypto on Node's shared thread
pool) still holds the exit. Under `--hardened`, after a SIGTERM or SIGINT
it passes on, the launcher kills the runtime once the stop's bounds and
five seconds have passed, counting the longer of `--requestTimeout` and
the longest call time the settings allow (two minutes), and says so;
otherwise, and for a stop by `/shutdown` or by the end of stdin, the
service manager's stop timeout ends it (systemd's `TimeoutStopSec`). What is still running or pending at a bound is logged (a
charge by its key's fingerprint, never the key). A call still running is
cut there: a task's pass longer than that bound (a `--jobTimeout` longer
than `--requestTimeout`) is cut, and under Redis BullMQ runs it again
later. A charge still pending is kept in the billing journal, owed or
unsure, and its line says which; one the journal can't take is unbilled if
never written. A second signal exits at once, first writing to stderr what
it leaves: the calls still running and each charge not yet written (by its
key's fingerprint and the tool, with what the journal kept). A repeat within two seconds is the same
stop, not a second signal: `--hardened`'s launcher forwards the signal to
the runtime in its process group, so a terminal's Ctrl-C or a service
manager's stop reaches it twice. A stop begun without a signal (stdin's
end, `/shutdown`) is joined by the first. SIGHUP keeps its default and ends
the process without a drain, so a server under `nohup` survives its
terminal; send SIGTERM instead. On Windows, closing the console begins a
drain, but Windows ends the process about ten seconds later whatever it
does, so `POST /shutdown` is the clean stop there. Under `--hardened` on
Windows the launcher forwards no signal (Windows has no way to deliver one
without ending the process): the runtime takes the console's Ctrl+C or
Ctrl+Break itself and drains, and the launcher waits for it. With the default `--requestTimeout`, a stop takes at
most about 42 seconds, within systemd's default `TimeoutStopSec` of 90.

A clean stop also ends, in the usage records, every call still running at
the exit (after the bound, or a second signal): a tools/call not yet
answered and a task's pass its job runner was running are each recorded as
a cancelled call (nothing sent, the time it had run).
A stopped task's job, under Redis, is BullMQ's to run again: its lock runs
out (30 seconds) and a worker's stall check (every 30 seconds) runs it again
as a call of its own, charged again if it succeeds; so does a run whose lock
runs out for any other reason, such as a long pause in the server or a slow
Redis. A job stopped twice in
its life is failed (BullMQ's `maxStalledCount` of 1, kept so a job is not
charged again and again). Under `--store local` the queue is in memory and
ends with the process: a job waiting when it stops is lost. SIGTERM ends
the process with status 143 (SIGINT with 0, as before; under systemd,
`SuccessExitStatus=143` makes it a clean stop, as the unit in the security
model has it).

## Without a container

The same layers on a plain host: a dedicated user, systemd's sandboxing and
limits, and an address filter. security-model.md has a
[systemd unit](security-model.md#hardening-with-systemd) along those lines.
