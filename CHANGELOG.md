# Changelog

Notable changes per release. Releases before 6.1.0 carry their notes in
their annotated git tag (`git show v6.0.0`); this file starts the in-repo
record and 6.0.0 is summarized below as the baseline.

This project follows [semantic versioning](https://semver.org/), where the
public surface is the CLI flags, the MCP contract, the module format, and
the auth config.

## Unreleased

- Each time a module starts, and at a session's first call, the server warns about the module data folder, a module's own folder or its sessions folder when other users can write it or another user owns it, and about a folder above the module data folder that other users can write without the sticky bit. Under `--hardened` the folders above the module data folder are not checked. It changes no folder's mode or owner, and gives no such warning on Windows.
- A module's worker sets its uncaught-error handling at boot, in every sandbox mode: its fatal-exception hook is locked, the runtime's own handler takes its uncaught errors.
- Breaking for module authors: a module that requires `async-listener` (directly or through `continuation-local-storage`) at load does not load, and a later require of it throws: a module's worker locks its fatal-exception hook. Single-thread mode (`--no-workerThread`) is unchanged.
- Breaking for module authors: a module's worker refuses Node's `domain` module in every sandbox mode: requiring or importing it throws an error that names it. A module's worker also locks `process.domain` to `null`, so code in strict mode that assigns it throws.
- Breaking for module authors: in a module's worker, the module's own `process.on('uncaughtException')` listener is not called, and `process.setUncaughtExceptionCaptureCallback` (and `process.addUncaughtExceptionCaptureCallback`) throw `ERR_ACCESS_DENIED`. Below Node 26, requiring `repl`, which loads `domain`, gets `domain`'s error under `audit`, as under `off`.
- Breaking for module authors: under `--moduleSandbox audit`, `inspector` is not found, as under `enforce`.
- On macOS, a module's `open` with `O_NOFOLLOW` and `O_DIRECTORY` at a link in its folders is answered `ENOTDIR`, as the macOS kernel answers it, no longer `ELOOP`.
- Each kind of sandbox report has its own budget. Past it, the log says how many of that kind weren't shown so far, and the latest.
- Under `--debug` with `--no-workerThread`, a module's own load error is logged with its message, cut and cleaned, never its stack. In worker mode the error is named by its code, as with `--no-workerThread`.
- Under `--moduleSandbox enforce`, a module's connect to a Unix socket path outside its folders, or on Windows to any named pipe or other path, answers `EACCES` unless something there accepts the connection; such a connect is reported as `connect-outside` under `audit` and `enforce`.
- In worker mode, a load whose module is unloaded or whose worker ends before its device is registered ends its discovery, as a load whose module is still there does.
- Text a module sends in a sandbox report is cleaned and cut like other module text in the operator's log.
- Under `--debug`, the auth file `--authConfigPath` names is the only one read. A start whose named file is not there or can't be used stops, naming it, and writes none. With `COUNTINGHOUSE_API_KEY` alone, no `auth.json` in the working folder is read, and a module that declares calls needs `--authConfigPath`. Under `--debug --hardened`, the named file is readable, and a module that declares calls is bound by it.
- A `countinghouse.permissions` env entry or fs access that is not a string, or a package.json name that is not a string in a module loaded in place, is refused by its field, never its value.
- A module whose load stops on an error before it answers is refused with `LOAD_MODULE_FAIL` naming the error's code, never its message.
- A module whose package.json `name` is not a string, or whose `version` is given and is not one, is refused with `MODULE_PACKAGE_NAME_TYPE_ERROR` or `MODULE_VERSION_INFO_INVALID` naming the field, never its value. So is a scenario whose part has such a field, and a `/load-module` request whose `name` or `version` is not a string. A setting whose `format` is not a string is refused as an unknown format.
- A module whose `countinghouse.calls` holds an entry that is not a string is refused with `MODULE_COMPOSITION_INVALID` naming the entry by its position (`countinghouse.calls[<i>]`). A composition check that stops on an error refuses its module, named by the error's code.
- A module whose own code stops its load is refused. A composition verdict that stops on an error leaves its device unbound.
- Under `--hardened`, a module whose device config folder (`config/devices`, or `--deviceConfigPath`) is not there loads with an empty device config and no error; a folder made after the server started is named in an error and read once the server restarts, and a path that is not a folder is named in an error.
- Under `--debug` with no auth file (the file auth provider, no `--authConfigPath` and no `COUNTINGHOUSE_API_KEY`, outside the single-identity profile), a module that declares calls is bound to the debug key with no `auth.json` read or made for it, and an `auth.json` already in the working directory is not used for it. An empty `COUNTINGHOUSE_API_KEY` counts as unset there, as it does for the file auth provider.
- Under `audit` and `enforce`, a module's worker is never given an environment variable whose name starts with `NODE_` (such as `NODE_OPTIONS`), other than `NODE_ENV`, whether the `--modulePolicy` sets a value for it or the server has one, as with `COUNTINGHOUSE_*` variables. The validator warns about a module that declares one, and its load notes it.
- The file broker's checks of a protected folder or file take a name in another letter case or Unicode form as the same name, on every host; and where a folder on the way takes a name in another case as the same folder, they compare the protected folder itself too, except for a path outside the module's folders under `enforce`, which is judged by its text alone.
- The file broker refuses a path longer than 32,767 UTF-16 code units, or with a name longer than 255, a symbolic link's target included, with `ENAMETOOLONG`, in every mode and by its text alone, before any other check; a check of whether such a path exists answers that it does not.
- The file broker answers a module only with errors it made itself.
- The file broker takes each argument of a module's file call only in a shape that call takes, and answers any other with `EINVAL`. A call to the file bridge whose id is not a whole number ends the module's worker, as a malformed message to the bridge does.
- Breaking: the sqlite auth provider is removed, with its `countinghouse-auth-sqlite` command. `--authProvider` refuses any value but `file` or `couchdb`. To keep a sqlite store's keys, move them to `auth.json` with the script in [MIGRATION.md](MIGRATION.md#the-sqlite-auth-provider); it needs only Node, so it runs before or after the upgrade. The file broker refuses modules `auth.sqlite3` in the server's working folder and its `-wal`, `-shm` and `-journal` files, whatever `--authProvider` is, in `audit` and `enforce`; a module whose declared folder holds them is refused, as for the broker's other protected paths.
- Breaking: the module registry is removed: `--moduleRegistry`, the `countinghouse-modules.db` it read in `--modulePath`, and the optional `sqlite3` dependency. A start given `--moduleRegistry` is refused (exit 2); give each module's folder with `--loadModule <path>` ([MIGRATION.md](MIGRATION.md#the-module-registry) lists a registry's modules without countinghouse). An uninstall's answer no longer carries `registryEntryRemoved`, the error codes `GET_MODULE_INFO_FAIL` and `REMOVE_MODULE_INFO_FAIL` are gone, and `--hardened` no longer passes `--allow-addons`.
- The confirmation dialogs `countinghouse_settings` shows can now be in the user's language: `ch-local` passes its words with the new `--localesPath`, and a line is shown in them only where they were made from the runtime's English and keep its form; otherwise it is in English.
- Under `enforce`, a path outside a module's folders is judged by its text alone: a protected folder or file named by its own path is refused (`EACCES`), and other paths there answer `ENOENT`, whether or not their names are there.
- Under `audit`, such a path is located by its nearest folder that is there, by that folder's real path, and judged against the protected folders and files at that place, so names that aren't there past that folder don't change where it is judged.
- Under `audit`, a path that leads outside the module's folders through a link to nothing, a link whose target takes a `..` past a name that isn't there, a loop, a folder the broker can't search, or, on Windows, a drive or share that can't be reached is refused (`EACCES`): the broker can't tell where it leads.
- Breaking for operators: a start is now refused where `--modulePath`, `--moduleDataPath` or `--storePath` (with `--store local`) is or holds a file countinghouse only reads, whether it is there yet or not, or is inside the device config folder. The files are: the device config folder (by default `config/devices` in the working folder), the `--remoteCredentials`, `--moduleSettings` or `--modulePolicy` file, the auth file while the file provider reads it (by default `auth.json` in the working folder), and the operator's ceiling. This holds under `--moduleSandbox` `enforce` and `audit`. Under `--hardened` it holds in every mode, and the Redis socket (`--redisUrl` a path) is held to the same. A file reached through a link or a folder that sits in a folder modules write in counts as held there, as does the auth file `--authConfigPath` names under `--debug`. A link whose target isn't UTF-8 anywhere on the way to one of those files refuses the start. Where `--hardened` sets Node's permission flags itself, the settings file's folder may not hold the auth file, the operator's ceiling or the Redis socket either. Move the file, or the folder, so that neither holds the other.
- Under `--hardened`, countinghouse now starts when one folder it is given lies inside another. Before, such a start was refused or hung: Node's permission model refuses to look at a granted folder when a grant inside it was given first. On 8.0.0, keep each folder you give countinghouse outside the others.
- Under `--hardened`, a module folder, module data folder or local store given through a link, or on Windows by a short (8.3) name, now works: before, a module there did not load, and its data folder answered every read and write as not found.
- Under plain `audit` and under `off`, on a volume that gives no file ids, `copyFile` of a file onto itself, by its own name or another (a hard link, or the same file through a second mount), no longer empties it. Before, the copy cut the destination to nothing before reading the source, which was the same file. Where the two can't be told apart, the source is now first copied into a new file, beside the destination or, for a declared file, in the module's data folder, and that file is removed when the copy ends; if the copy fails partway, that file is kept, holding the source, and, under `audit`, unless it is in a declared folder, counts toward the disk limit until it is deleted. In a worker started for one session, or to validate the module, a copy onto a declared file that would be staged this way is refused instead, with `ENOENT`, since that worker's data folder ends with it. Because the source is staged first, such a copy now also needs a folder it can make that file in, and room on the destination's volume for the copy back; without either, it fails before anything changes.
- A module's worker, on a load, reload or restart, checks again once its set-up is done that no later load, reload or unload has taken its place, and starts only if none has.
- Under `audit` and `enforce`, a module starts only from a `--modulePolicy` file that can be used. While the file can't be read, is not JSON, or holds content the loader refuses, a load or restart is refused with `MODULE_POLICY_UNUSABLE`, naming the file and the reason, and the module starts once the file can be used, without another restart; it is never suspended for it. The validate tool reports the same reason.
- `--moduleSandbox audit` under `--hardened` now closes these routes around the file broker, as `enforce` does: the built-ins the sandbox leaves out (such as threads and child processes), native code, `process.binding`, taking over a descriptor, listening on a Unix socket path, an abstract socket name or a Windows named pipe, sending signals, Node's diagnostic reports, compile caches and loader hooks. Module code gets the reduced `module` that `enforce` gives it; Node's full `Module` can still be reached through a loaded module's `module.constructor`, whose file lookups say whether a path exists and read a `package.json`'s name, type, exports and imports. The broker refuses a write to a file outside a module's own folders under `audit`. Everything else is still reported and allowed under `audit`: the network, a connection to a local socket included, and reads of countinghouse's installation and the code it depends on (not the installation's secrets), and, with the sqlite auth store, of the other files in that store's folder (by default the folder the server was started from). Any other read or load outside a module's folders is refused, by the file broker or by Node's permission model, and the permission model's refusal may not be logged. The always-denied files, the runtime's own Redis among them, stay refused, and the starts in the next item are refused too.
- `--moduleSandbox audit` under `--hardened` now closes these routes around the file broker, as `enforce` does: the built-ins the sandbox leaves out (such as threads and child processes), native code, `process.binding`, taking over a descriptor, listening on a Unix socket path, an abstract socket name or a Windows named pipe, sending signals, Node's diagnostic reports, compile caches and loader hooks. Module code gets the reduced `module` that `enforce` gives it; Node's full `Module` can still be reached through a loaded module's `module.constructor`, whose file lookups say whether a path exists and read a `package.json`'s name, type, exports and imports. The broker refuses a write to a file outside a module's own folders under `audit`. Everything else is still reported and allowed under `audit`: the network, a connection to a local socket included, and reads of countinghouse's installation and the code it depends on (not the installation's secrets). Any other read or load outside a module's folders is refused, by the file broker or by Node's permission model, and the permission model's refusal may not be logged. The always-denied files, the runtime's own Redis among them, stay refused, and the starts in the next item are refused too.
- Under `audit` with `--hardened`, a write on a volume that gives no file ids, whose file can't be told from the one the broker checked, is now refused (`ENOENT`, reported as `escape`), as under `enforce`, and a refused create leaves its new, empty file. Before, it went through and was reported once for that volume. Plain `audit` is unchanged. On such a volume no file can then be opened for writing under `--hardened`; to write there, run `audit` without `--hardened`.
- Under `audit` with `--hardened`, a module now doesn't start where `enforce` refuses it:
  - its `/data` or `/tmp` overlaps module code (its own or another module's) or holds a `--modulePath` folder;
  - its own code is inside, or holds, another module's data;
  - its `/data` or `/tmp` is, or is under, one of the dot folders of countinghouse's installation, or is the installation's `auth.json`;
  - its `/data` or `/tmp` holds a symlink with an absolute target, or a hard link to a file that also has a name outside them;
  - a folder it declares read-only lies inside one it can write and doesn't exist yet; or the read-only folder's path can't be checked and lies inside, or may pass through, a folder it can write.
  Nor does a module worker start on a Node whose `fs` has an entry point the file broker can't lock.
- Under `--hardened`, SIGUSR1 sent to countinghouse's launcher, or to the server it starts, no longer opens Node's debugger: the launcher ignores it, and the server starts with Node's `--disable-sigusr1` where Node has that flag (a Node built without the inspector may not, and has no debugger for the signal to open).
- A stop no longer hangs at the exit while a module's file call is blocked in the system (on a network volume that never answers). Once the stop's drain is over, the runtime waits up to a second for such a call, then ends itself by SIGKILL, after its charges are written, and says so on stderr; its exit status is then the signal's, not 143 after SIGTERM or 0 after SIGINT or `/shutdown`. Under `--hardened`, after a SIGTERM or SIGINT it passes on, the launcher kills a runtime still running five seconds past the stop's bounds (counting the longest call time allowed), and says so. A call the system itself can't interrupt (on some hard network mounts) can hold even a `SIGKILL`; then only the volume answering ends it.
- A writable folder a module declares inside another folder it may write now answers `EBUSY` to a rename, removal or replacement through a link or by its real path, as it already did by the name it was declared by, under `enforce` and `audit`. Before, the module could remove it that way.
- Under `enforce`, a module can't listen on a Unix socket path, an abstract socket name or a Windows named pipe, whether through a `net`, `http`, `https`, `http2` or `tls` server or a pipe handle of its own. The listen fails with `EACCES` whether or not anything is at the path, so nothing is made and the module learns nothing about what is there. Under `audit` it runs and is logged; with `--hardened`, `audit` refuses it too. Listening on a TCP port is unchanged.
- A read-only folder that a module declares inside a folder it may write, with folders in between, is now held. Before, the module could rewrite it, under both `enforce` and `audit`, with nothing reported: by moving one of the folders in between away and back, or, for a read-only folder that didn't exist yet at start, by making its folders through a link of its own. Now:
  - Under `enforce`, the module's start is refused, and the refusal says why, while such a folder doesn't exist or its path can't be checked. So is a read-only folder anywhere whose path can't be checked.
  - Under `audit` the module starts and the folder is reported. It stays read-only by its declared name, though the module can still reach it through a link of its own.
  - From the next start after the folder exists, the module can't rename, remove or replace it, or the folders and links between it and the writable folder (`EBUSY`). They're matched by the names the volume gives them, or by real path on a volume without file ids.
- Two workers over the same declared folder (two sessions of one module, or two modules that declare it) no longer act between each other's check and operation. Before, one could rename or remove through a link the other had just changed, and so replace or remove a file in a read-only folder declared inside. Now they take turns: while one of them makes a change, wherever it is, the others' calls wait, and a call still waiting for its turn when its 30 s deadline passes is answered `ETIMEDOUT` and never runs. This holds whether the call is waiting for a folder's lock or in its worker's queue for file calls. A module whose folders no other worker shares waits only while a call its own earlier worker made is still running, in any of its folders, or while another module that declares an overlapping folder starts and checks it. Under `enforce`, a start that can't check its folders within 35 s because a call is still running there is refused with the new `MODULE_START_WAITING` (retryable, HTTP 503). A restart, a load or reload by `/load-module` or `/reload-module`, and a module of the startup list are tried again after their backoff, and this never counts toward suspending the module. A load the control channel makes (as ch-local's does when it applies a change to a home's packs while the runtime runs) is taken back instead and not tried again: the change that asked for it is refused, and its caller may retry. A per-session module's worker for a new session isn't started either, and that session's calls answer `SESSION_WORKER_NOT_STARTED` (retryable) meanwhile; a validate answers `MODULE_START_WAITING` too. Under `audit` the start goes on and logs it.
- A writable folder declared through a link and not there at start can now be made by the module, or by the operator while it runs, and the module can use it from its next call after that, under `enforce` and `audit`. Before, until the next start, every call to it was refused under `enforce`, and every write to it under `audit`.
- A `--redisUrl` the store can't use is now refused at start (exit 2). The refusal says what to give instead and never shows the URL's user, password or query. These forms were read as somewhere other than they name:
  - A `unix:` or `redis+unix:` URL sent the store's data to database 0 of the Redis at 127.0.0.1:6379, if one was there. Give the socket's path itself (`--redisUrl /run/redis/redis.sock`).
  - A database number in the path (`redis://host:6379/5`) put every part of the store in that one database. Leave it out: the store uses its own.
  - A query (`?…`) set connection options, such as another socket or a password. Give a password before the host (`redis://:<password>@host:6379`).
  - A `--redisUrl` beginning `//` (`//host:6379/5`) was read as a host and database, and a database followed by `..` (`redis://host:6379/5/..`) as that database. Both are refused too.
  - Port 0 (`redis://host:0`) sent the store to port 6379. Give the port the Redis listens on.
  The meter CLI refuses the same forms. A Redis socket given as its path is now denied to modules too, by the path as given and by the path it resolves to when each module's worker starts. So is any other path to the same socket: a link to it or to its folder (one the system already has, such as `/var/run` → `/run`, or one a module makes), a hard link, or a `/proc/self/root/…` path (outside Linux with a limit, and not on Windows: see the security model).
- Under `--hardened`, while `--redisUrl` is a Unix socket, a module can no longer connect to a socket outside the folders `--hardened` grants, such as a database's or an agent's socket: the connect is refused with `EACCES`. Declaring the socket's folder for the module doesn't help. Have the service make its socket inside that module's own data folder (under `--moduleDataPath`), or run without `--hardened`.
- On Node 22, a connection the sandbox refuses now fails with `EACCES` on the request, as on Node 24, instead of an unhandled error that surfaced as a misleading "connection reset".
- A Redis password that the Redis rejects is no longer printed. When `--redisUrl` carried a password the Redis refused, at start or on a reconnect, the runtime printed it to stderr as part of a job-queue error. If that output was collected into logs elsewhere, those logs may hold it.
- A Redis error that repeats the arguments of a command it refuses (a Redis with AUTH renamed, or a proxy) no longer puts `--redisUrl`'s user or password in the log.
- The start line no longer shows a `--redisUrl` or `--dbUrl` query, which can carry a password; it shows `?…`.
- A `--dbUrl` or `--redisUrl` whose password holds an unencoded `/`, `?` or `#` is no longer shown on the start line: each ended the URL's host, so the password was read as its path, query or fragment, and a user before it as the host. The line now shows `(not a URL)`, and such a `--redisUrl` is refused at start. Encode them in a password as `%2F`, `%3F` and `%23`.
- A `--redisUrl` with a user and no password (`redis://name@host`) is now refused at start; before, the name was sent as the password. Give a password alone as `redis://:<password>@host`, or both as `redis://<user>:<password>@host`. A user holding an encoded `:` (`a%3Ab`) is now read as written. For a Redis user that needs no password, give any password (`redis://name:x@host`).
- Text a module supplies now has every default-ignorable character (Unicode's Default_Ignorable_Code_Point list) made a space on its way to an MCP client or the log, as other hidden characters already were, except a Mongolian variation selector right after a Mongolian letter, which is part of the word's spelling. Before, a few ranges that show as nothing passed through unchanged: Mongolian variation selectors outside a Mongolian word, Khmer inherent vowels, deprecated format controls and some reserved code points. A declared schema that holds one in a value it checks (an enum member, a name, a pattern) now makes what it declares unavailable, as one holding a zero-width space already did: the tool isn't listed, the action is refused, or the question form can't be asked. A warning names it when the module loads and in countinghouse-validate.
- When a remote MCP server answers a call with a JSON-RPC error, the log line now labels its code correctly, `JSON-RPC error <code>`, where before it said `HTTP <code>`. The log no longer records a remote's own error codes: it gives the code only when JSON-RPC reserves it (-32768 to -32000), and otherwise says the server chose one. An HTTP status is logged as before.
- A reload of the auth configuration (`POST /reload-auth`, `countinghouse_reload_auth`) whose key index can't be rebuilt now answers AUTH_RELOAD_INDEX_FAILED, a new code. That covers an auth provider that doesn't list its entries within 90 s (reason `the auth provider did not list its entries within 90 s`), answers with something other than a list of entries, has an entry that can't be read, fails its list with an error of its own, or lists two entries with the same id. The new configuration and its grants are in force; the key index stays as it was, and if the provider answers later, that answer still updates it. Before, such a reload answered AUTH_RELOAD_INVALID, or got no answer at all; and a provider that gave no list at all (no built-in one does) was read as listing nothing: the reload answered success and the key index dropped every entry the provider lists. AUTH_RELOAD_INVALID now means only that the new configuration couldn't be loaded, and the one in use is unchanged.
- If the auth provider doesn't list its entries within 90 s when the server starts, the start now ends with exit 2 and the line `identity: the id index could not be built from --authProvider <provider>: …`. So does a provider that answers with something other than a list of entries, or whose answer can't be read. Before, such a start could end 0 without serving anything.
- If an unexpected error stops the server while it is starting, before it serves anything, it now exits 1 with one line on stderr (`countinghouse could not start: …`). Before, the error was only logged, and the process could exit 0, so a script or the `--hardened` launcher took it for a good start. Refusals still exit 2 with their own lines, and an error after start-up is still logged while the server keeps serving. Under `--hardened`, such a start no longer also prints an `Error: Error: write EPIPE` stack from the launcher.
- A recursive `mkdir`, or a write past a folder that isn't there yet, through a link whose `..` climbs out of the module's folders and straight back into one (such as an operator's `/data/x` → `../decl`) was refused as outside. It is now judged where the link leads, as the same link with an absolute target already is: a recursive `mkdir` is made in a writable folder or refused as read-only in `/app`, and a write past a folder that isn't there gets the system's own "no such file" answer (`ENOENT`) in a writable folder, and the read-only refusal in `/app`.
- A path through a link whose target leaves the module's folders by `..`, passes a name out there and comes back by `..` (`/data/x` → `../side/../decl`) now answers as one that leads outside, whatever is at that name, under `enforce` and `audit`. A module can't reach anything through such a link, by any call: an exclusive create (`wx`), the module's own `O_NOFOLLOW` and `copyFile` with `COPYFILE_EXCL` included. Under `enforce` it can't tell what is at that name either; under `audit` a read gets the error the system gives it, as any read outside does. An absolute target that applies a `..` to a name it entered outside the module's folders is refused too (`/srv/alias/decl/sub/..`, or `/tmp/work/a/../b` where the folder was declared as `/private/tmp/work`). Its other paths are unchanged, and a folder the operator declared through one still works. On Windows, which takes such a `..` as text, nothing changes. The way to a writable declared folder inside a folder the module can write is now held: none of the runtime's workers can rename, remove or replace the folders and links on it (`EBUSY`) while a worker that started with the folder there runs, and if the way changes anyway while it is held, the folder answers as outside to the worker holding it.
- A writable declared folder reached by a way with `..` through a link in a folder the module can write, or by a way through such a folder that can't be read to its end at start, is not followed: its calls answer `ENOENT`, and under `audit` a write answers `EACCES`. Declare its real path.
- `--hardened`: the server now gets the operator's ceiling from the launcher, so raising a setting in conversation, loading a module that declares settings, and rereading module settings work under `--hardened`, with or without a ceiling; before, they always failed.
- `--hardened` with `--settingsFile`: a call's time limit now defaults to 60 seconds, as at any start with a settings file, never above the operator's ceiling. Under a ceiling that can't be trusted or read, it stays at 30 seconds and 16 MiB. Without `--settingsFile` it stays at 30 seconds, as at any such start.
- `--hardened`: the settings tool can now change settings when the settings file sits in a folder of its own, and that folder alone is granted read and write. A start is refused when that folder is a file system root, has a `*` in its path, is or holds your home folder, is or holds countinghouse's installation, the module folder or the module data folder, holds the store, is inside countinghouse's own code or the code of its dependencies, or holds a link anywhere inside it, or more entries than it can check for one (over 10,000). The refusal names the folder, or the link. A settings file in the store needs nothing more.
- `--hardened`: a relaunched server now refuses to start if its ceiling hand-over doesn't arrive within 15 seconds; before, it waited indefinitely.
- `--hardened`: a start is now refused (exit 2) when `NODE_OPTIONS` holds a Node permission flag (`--permission`, or any `--allow-…` flag or its `--no-` form) or a flag that names a file Node reads settings or flags from (`--env-file`, `--env-file-if-exists`, `--config-file`, `--experimental-config-file`, `--experimental-default-config-file`). Before, such a flag reached the server and could loosen Node's permission model for it. The refusal names `NODE_OPTIONS` and the flag, never the rest of its value; a value Node might split another way is refused without naming any of it.
- `--hardened`: a start is now refused (exit 2) when node's own command line (the flags before the script, `framework.js` or `bin/countinghouse-stdio.js`) holds a Node permission flag or a config file of flags (`--config-file`, `--experimental-config-file`, `--experimental-default-config-file`), or when a file Node reads settings or flags from follows the script: an env file (`--env-file`, `--env-file-if-exists`), which Node reads there too, or a config file of flags, which some Node versions read there. The relaunch passed them on to the server, where they could loosen Node's permission model for it. The refusal names the flag. A start under `--permission` by hand keeps the grants its own command line gives. It is refused only under `--permission-audit`, which refuses nothing, or with an env file after the script or a config file of flags anywhere on its command line, since --hardened can't see their contents.
- `--hardened`: a start is now refused (exit 2) when a path it would grant the server has a `*` in it. Node's permission model reads a `*` as a wildcard, so a grant on `/srv/ch/data*` also reached `/srv/ch/database`. The refusal names the option and the path, or, when the `*` is in a folder that countinghouse or one of its dependencies is installed under, says so, naming the dependency where its name can be shown.
- On a volume that ignores case in names (macOS's and Windows' defaults, or a casefolded folder), a folder declared inside a writable one is judged as declared when a module names it by another case, or, in a casefolded folder, with a character Unicode marks as ignorable (such as a zero-width space): writes into a read-only one are refused, and, where the volume gives file ids, a writable one can't be renamed or removed. `mkdtemp` is now placed, counted and refused by the folder it makes its new folder in. A prefix naming a read-only folder, by any case, no longer makes a folder inside it, and a prefix naming a declared folder by another spelling no longer makes one beside it in the read-only folder holding it. A temporary folder may now be made in a folder that holds the pin records or another protected path, as a plain new folder always could; inside a protected folder it is still refused.
- Under `--hardened`, a setting loosened in conversation is now refused with SETTING_CEILING_HARDENED, which says the server can't read the operator's ceiling and lists what still works (a tighter value; a start option; a start without `--hardened`). Before, the refusal said the ceiling file couldn't be examined and must be readable by every user, even where there was no ceiling file.
- The file broker now refuses a hard link whose source is a symbolic link. Before, on macOS (and on Windows, by its documentation), a module could make a hard link through a symbolic link the operator had placed in one of its writable folders, to a file outside its folders, and then read and write that file.
- The file broker also refuses an `open` whose numeric flags carry a bit no string flag maps to (on Windows such bits can ask for the file to be deleted when closed, or locked), or `O_DIRECTORY` together with `O_CREAT`. At a link in a module's folders, an exclusive create now answers `EEXIST` (in a folder it can write) and an `open` with `O_NOFOLLOW` answers `ELOOP`, whether or not the link's target exists. `copyFile` judges a link at either end before anything else can answer. So a module can no longer learn whether a file outside its folders exists. A link that appears at a path after the broker resolved it is refused, `truncate` included. Under `enforce`, a write at a link in a read-only folder answers `ENOENT` whether or not the link's target exists, so that answer no longer tells either.
- Under `enforce`, a path through a link that can't be resolved now answers `ENOENT` unless the failure is inside the module's folders, so an `ENOTDIR`, `EACCES` or `ELOOP` no longer tells a module what lies outside them.
- Under `audit`, a read through a link that can't be resolved now gets the error the system gives that read, not the resolution check's. For example, on Windows a link to itself now gives `ENOENT` where the check saw `ELOOP`. The broker looks no further along the path than the check did, and the read is still reported. `enforce` is unchanged.
- Through a link the operator made to a folder outside the module's folders, a recursive `mkdir` no longer creates a missing folder there (in both modes), and `rm` with `force` and `symlink` no longer answer differently depending on whether a name there exists.
- The disk quota now counts a write where it lands. A write through a link the operator made from a declared folder into `/data` or `/tmp` counts against `diskMb` and `diskEntries`; a write through one from `/data` or `/tmp` into a declared folder doesn't. Before, a write was counted by the folder its path named.
- A read-only declared folder inside a read-write one, if it didn't exist yet, could be created (with folders inside it) by a recursive `mkdir` through a link the module made; that's now refused as a write into a read-only folder.
- A link the operator made from a module's data folder (`/data`) into its read-only code folder (`/app`) no longer lets the module create folders in `/app` with a recursive `mkdir`: a missing folder past such a link is now placed where the link leads, so the write is refused as a write in `/app`.
- Under `enforce`, a module can't open or create a file on a volume that reports no file id (some network shares): the file broker can't tell one file from another there, so it refuses rather than guess. A create there is refused after the file is made, and the empty file stays.
- A start with `--settingsFile` (what `ch-local start` runs, or the same command typed by hand) now holds the values given at the start to the operator's ceiling too. A `--requestTimeout` or `--maxOutputBytes` above the ceiling's bound stops the start, with one line naming the flag, its value and the bound; so do `--moduleSandbox audit`, `--moduleSandbox off` and `--no-workerThread` where the ceiling forbids loosening the sandbox. If the ceiling exists but can't be trusted or read, the given value runs; where that value is above the `--settingsFile` defaults (60 s and 16 MiB) or loosens the sandbox, one line says the ceiling wasn't applied. `--maxOutputBytes`, when not given, now also defaults to no more than a trusted ceiling's bound, as `--requestTimeout` does. Under `--hardened`, the server can't read the ceiling itself, so the first process reads it and passes the bound on: a cap not given starts at 30 s and 16 MiB, or at a trusted ceiling's bound where that is lower.
- A `--requestTimeout` that isn't a number of seconds (`soon`, `1h`, an empty value, or the flag given twice) now stops any start with "--requestTimeout must be a number of seconds (got "soon")"; before, the default ran silently. A value of 0 or less is still accepted, and every call then expires at once.
- A `--settingsFile` start given no `--requestTimeout` now defaults to 60 s, or to the operator's ceiling if that is lower; if the ceiling can't be trusted or read, it stays 30 s. A start without `--settingsFile` keeps 30 s. ch-local always passes its own `--requestTimeout`, so for its users the change is this: countinghouse_settings now shows `60s` as its default, matching ch-local's own default; before, it showed `30s`, and a time limit set in conversation above 30 s and below 60 s was lost at the next start; now it is kept.
- While a validator was still compiling in the background, one module could hold every other validator, so another module's check could wait, sometimes until it timed out. A module's share now counts only the validators ready to take a check.
- While a validator was still compiling in the background, one module could hold every other validator, so another module's check could wait, sometimes until it timed out. A module's share now counts only the validators ready to take a check. The same held while the validators were being replaced for a larger output limit: a check still running on a validator being retired counted against its module's share. Only validators staying in the pool count now.
- A `--settingsFile` start given no `--requestTimeout` now defaults to 60 s, or to the operator's ceiling if that is lower; if the ceiling can't be trusted or read (always so under `--hardened` today), it stays 30 s. A start without `--settingsFile` keeps 30 s. ch-local always passes its own `--requestTimeout`, so for its users the change is this: countinghouse_settings now shows `60s` as its default, matching ch-local's own default; before, it showed `30s`, and a time limit set in conversation above 30 s and below 60 s was lost at the next start; now it is kept.
- A module's direct call to another module is now checked against the grant of the identity the calling module runs as at that call. Before, a running module moved to another identity went on calling under the grant its connection to the called module was opened with. With the default file provider, the move was made by moving the module to another key's `runsModules` in auth.json and reloading it; with `--authProvider sqlite`, by `bind-module`; either took effect at the next module load. Now such a call is refused with PEER_NOT_GRANTED if the new identity has no grant on the called module.
- A tool's validator that has been idle for a minute or more is warmed up before it checks the next call, so the first call after a long idle is less likely to be refused "its input was not validated within 1000 ms" when the machine has paged the validator out. The warm-up never uses the call's input, and it is bounded by `--validationCompileMs` and the call's own request timeout. If a warm-up fails, the validator is replaced. A call with a request timeout then waits for the new one to start, so a refusal can now take longer than 1 s, but never longer than that request timeout. A call with no request timeout never waits for a start; it gets at most four times `--validationCompileMs` in all for its warm-ups and the waits between them.
- A module's direct call to another module, when the runtime refuses it, now gets the runtime's own refusal instead of an untyped failure: PEER_CALLEE_BUSY ("Refused: the called module was busy; try again", retryable) when the called module is busy, or PEER_CHANNEL_TIMEOUT when the calling module's notice of the call reached the runtime more than 1 s after the called module asked to start it (for example, because the caller was stalled).
- `server.json` follows the MCP Registry's current schema (2025-12-11), and `package.json` names the registry entry (`mcpName`), which the registry checks against the npm package before it lists it.
- The first call after a tool's validator was replaced (after a long idle or a stall) could be refused with "its input was not validated within 1000 ms" though its input was fine: compiling the validator counted against the call's 1 s. A call now waits for that compile, up to `--validationCompileMs` (10 s), and its input is then checked within `--validationTimeoutMs` (1 s). The call's own request timeout still applies: a call past it is answered as before, and its module never receives it. A direct call from one module to another now waits for that compile in the same way. When such a call's input or output check ends after the call's own request timeout, the call is now refused with the direct path's timeout code, PEER_CHANNEL_TIMEOUT, as a routed call past its deadline gets its own timeout rather than the check's; before, it could get VALIDATION_TIMEOUT or DEVICE_INVOKE_EXCEPTION. A check that refused the data itself keeps its own code (INPUT_DATA_VALIDATION_FAIL, OUTPUT_DATA_VALIDATION_FAIL).
- A REST call to a device removed at the runtime's start because it failed its composition check (its module still loaded) now gets the same answer as a device that isn't hosted, MODULE_NOT_LISTED. Before, it answered DEVICE_NOT_FOUND, so a caller could tell an installed module whose device was removed from one never hosted.
- When one module calls another directly, a refusal the called module makes up itself now reaches the caller as an ordinary failure of that module ("Device interface call threw an exception"), never as a runtime refusal, so a module can't pass off its own error as the runtime's. And when a calling module fails with an error of its own after the runtime refused one of its direct calls, whoever called it is told that refusal too ("Before it failed, the runtime refused its call to another module: …"), as already happens for calls the runtime routes.
- A --redisUrl that isn't a Redis URL (a port that is no number, or another scheme) printed the whole URL, password included, as a Node warning, and countinghouse-meter could send the password to Redis's default port on the same host. Now the runtime stops at start and the meter refuses it before connecting; both name the option, never its value.
- With a rediss:// --redisUrl, the job queue now connects over TLS, as the runtime's other Redis connections already did; before, it connected without TLS and sent the password unencrypted.
- The job queue also logs in as the --redisUrl's user (a Redis ACL user); before, it always used the default user, so it couldn't log in where that user is disabled.
- A remote MCP server's HTTP error is now said by its status, not as "The remote MCP server's answer is not a valid MCP response". Any other 4xx, and a 501 (not implemented), is "The remote MCP server refused the request (HTTP <status>)", and a 400 adds "a malformed credential is one possible cause". A 5xx other than a 501 and a gateway's (502, 503, 504) is "The remote MCP server failed on its side (HTTP <status>); asking again later may work", and can be retried. A 408 is now a timeout. 401/403, a 429 and a lost session's 404 are as before. The server's own text is never shown.
- A session refused because ch-local couldn't check the client's configuration (it couldn't be read, the check took too long, the client isn't Claude Code, the session isn't interactive, or the project folder isn't known) is now told so, "this client's configuration could not be checked (...)", not that the configuration could answer forms by itself. ch-local's new reason, "client settings took too long to check", is accepted.
- On a shared runtime, a session can now turn the module sandbox on (enforce) or automatic upgrades off for every session, from the next start, as a change at a terminal would; turning either the other way is still done at a terminal.
- `countinghouse-meter set` refuses a key whose free-call record can't be used, or whose record isn't one: it writes nothing and says why. Before, it set the balance and kept that record, so every billed call of the key was still refused. `--resetFreeCalls` sets the balance and clears the key's remaining free calls for good (every call it makes is then charged to its balance). On Redis, a key that isn't a hash is refused with its type named, never deleted.
- A request that runs past the runtime's time limit is now answered "The request ran past this runtime's time limit (<N> s) and was stopped; ask again, or raise the limit (requestTimeout)", naming the limit in force when it stopped, instead of "Device is not responding". Its code, `DEVICE_NOT_RESPONDING`, is unchanged.
- On Windows, when countinghouse refuses a private file that others may have written, or that another account owns, it now says that someone may already have read or changed it, and what to do: check the file, replace the auth file's API keys, or make a new secret. Where the lines it prints leave a rule in place, it says so. A reload that reads a file it couldn't verify (to apply only what tightens) now reads the very file it checked, and is refused if another was swapped in between. A file owned by Administrators or SYSTEM, which countinghouse already accepts as yours at the start, is now judged the same way when others can only read it: a reload still reads it, to apply only what tightens.
- An operator's ceiling may list `extraCaCerts` in `forbid`: ch-local then keeps its extra certificate authorities at none. Before, a ceiling naming it was not trusted, so no module loaded.
- countinghouse_settings now lists your own modules' on/off too (`enabled.<module>`, marked `own`), under the packs' rule: turned off on request, turned on only by you, with the ch-local command in your own terminal, and held to the operator's ceiling list. The overview's pointer for a turned-off module now covers your own modules as well.
- countinghouse_settings' get now says, on every row, how a loosening of it is made (`changes`: on request, at a terminal only, or fixed by the operator), where only module settings said it before: the runtime's six settings and each module's on/off included, with the operator's ceiling and a shared runtime taken into account. Each page also says how many module rows there are in all (`total`), and on a shared runtime a cap this session holds apart from the others is marked (`override: 'this session'`, with the runtime's value beside it). The overview now points a turned-off pack to its on/off setting, and the server instructions say get lists how each setting may change.
- With `--authProvider couchdb`, a key is now matched exactly. CouchDB matched a key with an invisible character added (a soft hyphen, a zero-width space) to the same user, so one key could be used as several, each with its own rate limit. A key with more than one user document, or a malformed one, is refused. A lookup CouchDB doesn't answer is refused after 10 s (60 s for the list of all users), and while 64 are waiting, new ones are refused at once.
- `--authProvider couchdb` and `lib/couchdb-adapter/init-db.js` work with the current `nano` (11), which dropped callbacks: before, init-db exited without installing the view and the provider never answered a key. Tested with nano 11; it uses the promise API nano has had since 7.
- On Windows, the commands countinghouse prints to make a private file private (the identity secret, the auth file and stores) now work: PowerShell lines, one for each account to remove, as ch-local's are. The single icacls call they replace removed no one. And a reload no longer tightens from an auth file that others may have written (it has no access list, someone else can write it, or its access list can't be read); an auth file that others can only read is still used. Under --hardened on Windows, where a reload can't check the file at all, it still tightens from it as before.
- A `--remoteCredentials` version 2 binding names the endpoint and tools its key was given for: `{"slot", "url", "headers", "tools"}`. A module version that declares another URL or other headers gets no key (`REMOTE_CREDENTIAL_NOT_ALLOWED`, saying what changed: the path, or a header's name, never a query or a value), and so does one that declares a tool outside the bound list. A load in place may only repeat or narrow the start's binding, never widen it. The URL is at most 2048 characters and the headers at most 32, a name of 128 and a value of 1024, in a declaration and a binding alike. ch-local writes this form.
- Breaking for module authors and operators: a module's remote must declare `tools`, the remote's tools it calls (up to 64 names, visible ASCII); one that names none is refused at load, and `countinghouse-validate` says so with the fix form. The runtime calls no other tool on that remote with its credential, and refuses any other with `REMOTE_TOOL_UNDECLARED` before the call is charged or the remote hears of it. The credential still goes on the connection and the listing of the remote's tools, which holds only the declared ones. A `--remoteCredentials` version 2 binding is always `{slot, url, headers, tools}` with a tool list: a bare slot, or `tools: null`, is refused, in the file and in a load message. A version 1 file (the operator's origin → variables allowance) is unchanged. A module adds its tools to `countinghouse.remotes[].tools`; an operator's version 2 file gives each binding its `url`, `headers` and `tools`.
- Breaking for `--hardened` operators: `--hardened` now refuses to start on Node 23, and on a Node older than 22.22.2 on 22, 24.14.1 on 24 or 25.8.2 on 25: it exits 2 and names the Node it needs. Node 26 and later is accepted, and only a release build is accepted on any line. Starts without `--hardened` keep the 22.16 minimum.
- `--moduleSandbox` now defaults to `enforce` (it was `audit`). A module can't start processes or workers or load native code: under `enforce` these can't be granted. It reads files outside its own directory, reaches a network host, or gets an environment variable only when it declares it in its package.json and the operator approves it in `--modulePolicy`. A module installed with directory links (pnpm, workspaces, `npm link`) is refused: install it flat. `audit`, which reports these and lets them run, is now an explicit choice: start with `--moduleSandbox audit` to keep the old behaviour. A module that reads a directory chosen per setup (such as the repo-review example's `defaultRoot`) needs that directory declared and approved, or `audit`. With `--no-workerThread` there is no sandbox (it applies only to module workers), as before, and the start says so. On Windows, `enforce` needs a free drive letter (D: to Z:); with none, the runtime refuses to start rather than run under `audit`.
- On Windows, a local store's write (a charge included) is far less likely to be refused while another process is reading the same file: the replace, which Windows refuses while the file is open, is tried again for a moment before the write backs off.
- A charge lost after its call ran is now kept in a billing journal (`<own dir>/.billing-journal/journal.jsonl`) and settled, exactly once, when the ledger takes writes again. That covers a store that failed the charge, and a charge still unanswered when the runtime stops. On Redis, a charge whose reply was lost is kept as unsure and never settled automatically. `countinghouse-meter journal --dataDir <dir>` lists the open and refused entries; `journal settle <id>` charges an unsure one once, and `journal dismiss <id>` closes it uncharged (or takes a refused one off the list once the operator has dealt with it). Each lost-charge log line now says "journaled as <id>" or "not journaled (<code>)". While the journal can't be written, billed calls are refused (`LEDGER_UNWRITABLE`). While it can't be read, billed calls and balance checks are refused (`LEDGER_UNREADABLE`, or `LEDGER_CORRUPT` for a line that is not one).
- `countinghouse-meter set` on the local store keeps a key's record's other fields (the journal's settled marks), as on Redis, where it sets the one field. Before, it rewrote the record as its balance and free calls alone.
- A local store on a filesystem that can't make hard links now says what the old way of taking its lock risks: a process that stalls for more than 10 s while taking it can have the lock taken while it still holds it, and a stored tool result written then can be lost. Temporary lock files whose removal was refused past the 64 kept in mind are removed at a later take, in any store, and only this process's own. A store is one host's (see deployment).
- A remote MCP server that writes the credential back into its answer (a tool's text, structured content or `_meta`, a tool's name or schema) no longer hands it to the module: it is replaced with `<credential>`, as written, URL-encoded or base64, before a module sees the answer. Errors were already cleaned.
- An `auth.json` that is a JSON array, holds an entry that is not an object, or gives an entry's `devices` as anything but an array, is refused at start (exit 2), as a reload already refused it. Before, an array's first entry answered to the key `"0"`.
- `--dbUrl` has no default: `--authProvider couchdb` without it is refused at start (exit 2), and `lib/couchdb-adapter/init-db.js` needs it too. A `--dbUrl` that is not a valid URL is refused the same way, before anything can print it. The old default carried a development admin credential. What `init-db.js` prints never shows the URL's user or password.
- A runtime that serves keys says once, when it loads a module that declares a remote, that the remote is reached through one connection and one session shared by every key, as its credential is.
- A local store's write whose hold on the store lock was taken over (a stall past two minutes, or the wall clock jumping during it) is no longer renamed over the new holder's write: it fails, keeps what it was writing, and is made again under a new hold. A charge whose write loses the lock twice is logged and not recorded, and charged calls are refused until a write succeeds. A store is one host's: a `--storePath` shared across hosts can still lose a write.
- On Windows, a private file or folder the runtime reads (the identity secret, an auth or private file, the run directory, the operator ceiling) is checked as ch-local's and the native shim's check reads it, pinned by the same vectors. One with no access list at all (a NULL DACL, as on a FAT32 or exFAT drive) is now refused as "… has no access list (as on a FAT32 or exFAT drive), so anyone could read or change it" (a folder: "… what's in it"), with no `icacls` lines, instead of "… is accessible by S-1-1-0". A path swapped between the check's look and its read is refused ("… was read as a file, not as the folder it should be", or the folder/file form). "ACL could not be read" now says "access list could not be read".
- `--hardened` with `--store local` writes its store again on a Node whose permission model refuses `fsync` (some 22.x and 24.x releases, the hosting floor among them): after the first refusal, the store's files are opened for synchronous writes instead. That's as durable as before on Linux; on macOS and Windows it's weaker against a power loss (see the security model's local store section). Before, every charge failed, so the first billed call ran uncharged and the rest were refused. With `--meter`, the first billed call now checks, before it runs, that the store's directory takes a synced write, so a store directory the process can't write or sync refuses that call with `LEDGER_UNWRITABLE` rather than running it uncharged.
- A `tools/call` for a name the key can't use (one never registered, outside its grants, or a runtime tool not listed to it) now counts against `--apiKeyRateLimit` before it's answered. Over the limit it answers `RATE_LIMIT_EXCEEDED`, the same as for a tool the key can use, so the limit tells nothing of which names exist.
- `countinghouse_settings` shows ch-local's `confirmAtTerminal` (on by default) and turns it back on when asked. Turning it off there is refused (`SETTING_LOOSENS_A_GUARD`): that is done at a terminal, with `ch-local settings set confirmAtTerminal off`. An operator's ceiling may list `confirmAtTerminal` in `forbid`.
- The usage report counts the calls a module refused, judging the request wrong (an error it raised through `ctx.error` with `{kind: 'caller'}`), apart from errors: "refused by the module: 3 calls; the module said each request couldn't be answered as asked (not an error)", in a new `profile.refused` (`MODULE_REFUSED`), never by the module's code. Such an error is no longer counted as `CALLER_ERROR`. A `ctx.error` of the default kind (the module's own failure), a thrown error, a crash, a timeout or the runtime's own refusal is still an error. The answer to the caller is unchanged.
- A billed call the usage ledger refuses (`LEDGER_UNWRITABLE`, `LEDGER_RECORD_INVALID`) now counts against its key's per-key rate limit, as every call does. Over the limit, the call gets the limit's answer (`RATE_LIMIT_EXCEEDED`) and the ledger isn't asked; before, the ledger's refusal came first and the call wasn't counted.
- `CHDevice.updateDeviceSpec` is removed, with its error code `DEVICE_SPEC_UPDATE_FAIL`. Nothing called it, no doc named it, and it changed what `tools/list` shows without telling clients; in a worker it never reached the runtime's own list at all. A module changes its tools by being reloaded.
- Where `countinghouse_settings` is served, a size cap's error (`OUTPUT_TOO_LARGE`, `INPUT_TOO_LARGE`) now ends "To allow more:" with the `countinghouse_settings` call only. It no longer names `ch-local settings set maxOutputBytes …` to run in a terminal: the error is built in module workers, which can't know ch-local's real launcher path, and a bare `ch-local` is on no PATH the install sets up. ch-local's README and status still show the terminal command. Unchanged: the operator form (`--maxOutputBytes N`, where the tool isn't served) and the "most allowed here" and untrusted-ceiling answers.
- Under `--moduleSandbox audit`, a write no longer follows a symbolic link that a host process puts at the file's name after the broker's check: it is refused and reported as `link-appeared`, as under `enforce` (on Windows, which has no `O_NOFOLLOW`, as `escape` when the broker's check had seen a file at that name with a known file id, or without one and the file opened reports another device id). Reads under `audit`, and writes through links the broker approved, are unchanged. Under `audit`, on a volume that gives file ids, a write that races with another process changing the file is now refused as under `enforce`, where before it could go through. Under `audit`, a write that doesn't create the file, through a link that leads to nothing, is now refused and reported as `link-dangling`; and a `w` or `a` write to a file another process removed after the check gets `ENOENT` rather than making it again, on any volume. Under `audit`, on a volume that gives no file ids, writes that can't be checked are logged once per volume each time the module's worker starts, rather than each one as an escape; a write whose file opens with another device id than the one checked, or without a file id where the check saw one, is refused as under `enforce`.
- A remote MCP server's tools/list is now held to 2,048 tools and 4,194,304 characters of the tools' names and input schemas and the pages' cursors, counted as JSON (as well as 100 pages, as before); past that the listing fails as `REMOTE_PROTOCOL`. A page over `--remoteMaxBytes` still fails as `REMOTE_RESULT_TOO_LARGE`. The runtime now reads the listing itself and no longer compiles the schemas a remote lists: before, the SDK compiled every output schema on the main thread, and one that couldn't be compiled failed the whole listing. Each tool must still have a name and an input schema of type object.
- The runtime's own log lines and errors about a remote are scrubbed of its credential more thoroughly: every run of whitespace, hidden characters and other characters that print as nothing is made one space first, so an echo with its spacing changed, or split by a hidden character, is replaced too.
- A tools/list that fails now says why on the load line: `tools/list failed (REMOTE_PROTOCOL: <message>); one attempt at the first call`, where it gave only the code.
- A remote whose connection fails is now described in the runtime's own words: a plain socket error as Node writes it (`connect ECONNREFUSED 203.0.113.5:443`), a certificate's failure as `the remote's TLS certificate was refused (<code>)`, and any other failure that leaves the remote unreachable by its code alone (`the connection to the remote failed (<code>)`). A failure the runtime doesn't recognize is `REMOTE_PROTOCOL`, and its error names only the remote and its origin. Before, the error's own text was passed on in the call's error, and a certificate whose names didn't match the remote's host had all of its names quoted there. A certificate failure such as `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` (a private CA's) is now `REMOTE_UNREACHABLE`, where it was `REMOTE_PROTOCOL`, and so is marked retryable to the client, as Node's own TLS errors (`ERR_TLS_*`) already were. So is a TLS handshake that OpenSSL refuses, such as an https URL at a port that speaks plain HTTP, or an alert the remote sent (Node's `EPROTO`, or an `ERR_SSL_*` code): it reads `the connection to the remote failed (<code>)`.
- A remote's answer nested more than 256 levels deep now fails the call as `REMOTE_PROTOCOL` whether or not the remote is sent a credential; without one, it used to be passed on as it was.
- A tool a remote lists with an input schema nested more than 256 levels deep now fails the listing as `REMOTE_PROTOCOL` whether or not the remote is sent a credential (before, only with one).
- A remote's credential now has the whitespace at its ends removed, as a request sends it. A variable holding only whitespace counts as not set (`REMOTE_CREDENTIAL_MISSING`), where before it was sent and the remote refused it. Whitespace at the start of a value given after its declared scheme is no longer sent (`Bearer` with a variable of `  <token>` was sent as `Bearer   <token>`); spaces inside a value are sent as they are.
- A declared folder or file is now held to where its declared path led when the module started, and to the folder holding it there; a folder not there yet, to the folders above it. Where that path now leads elsewhere, every call into it answers as outside, under `enforce` and `audit`; one deleted and made again in its place keeps working. A `mkdir`, `symlink` or `link` in a declared folder whose new name isn't inside it answers as outside, and the operator is told what may be left there.
- Under `--hardened`, a module's file call on a path Node's permission model refuses now gets countinghouse's own answer, the same on every supported Node version, Node 24.21 included, and never Node's refusal (`ERR_ACCESS_DENIED`). In a folder the module declares that countinghouse isn't granted, `exists` answers false, a `rename` to or from a granted folder answers `EXDEV`, `link` answers `EPERM`, and every other call but `symlink` answers `ENOENT`, whether the name is there or not. Where countinghouse is granted only to read a path, a write there answers as in a folder declared read-only (`EROFS` under `enforce`, `EACCES` under `audit`). A declared folder named through a link to a granted folder answers as outside the grants (`ENOENT`). Under `audit`, a read outside the grants answers `ENOENT`. A `symlink` answers `EPERM` in every folder, one the module can write included.
- A folder or file a module declares writable is now refused, in every mode but `off` (a module started in a worker), where it overlaps the code of another module the runtime knows (one loaded, being started, or named with `--loadModule`), by its real path or as declared, either way round; and a module whose own code is inside, or holds, a path another module declares writable doesn't start. Which code is a module's own is decided by the folder it starts from, never by its name. A read-only declaration is unchanged.
- A module now doesn't start, in every mode but `off` (a module started in a worker), where its data folder, or a session's folder under it, is, holds, or is inside the folder of a module installed in a `--modulePath` folder, a `--loadModule` directory, or the code of another module the runtime knows, or is, or holds, a `--modulePath` folder, by its real path or as given. A `--moduleDataPath` beside the modules in a `--modulePath` folder is unchanged. A module also doesn't start while its data folder's real path, a folder in `--modulePath`, or the folder of a module the runtime knows can't be read.
- Under `--hardened`, a start is now refused when the settings file's folder (`--settingsFile`) holds the device config folder or the `--remoteCredentials`, `--moduleSettings` or `--modulePolicy` file, whether it is there yet or not, or is inside the device config folder. A settings file in the store is held to these refusals, by the store's path.
- `--remoteCredentials` and `--modulePolicy` are read, and kept from modules, as the one file each path opens.
- A file id of all ones (as a stat reads -1) is taken as no file id, as 0 is, where the file broker and the module's declared folders compare files: what a volume reporting 0 has refused or kept as written there, one reporting all ones has too.
- A module's `fs.mkdtemp`, in every form and in `mkdtempDisposable`, now answers the prefix as the module gave it, then the six characters made, as Node does: a relative prefix gives a relative path, and `.`, a parent-folder step or a doubled `/` stay as written, and on Windows a drive path or a `\` stays as written. Before, it answered the absolute path the prefix resolved to. The folder is made where it was before.

## 8.0.0

- A pause of the main thread no longer counts as a validator's stall: a check that was answered meanwhile passes, with no strike against its module.
- A call whose validator stopped or missed its deadline is refused, even when no validator can be started in its place; before, such a call could wait for its own time limit instead.
- A call that reaches a runtime while it is still starting, before its module's composition check is decided (a shared runtime lists a module while its parts still load), is now held until the check is decided, for at most 25 s and 2 s inside its request timer, then sent with the module's verdict. It used to be sent at once and fail with `DEVICE_INVOKE_EXCEPTION` once its handler's `ctx.call` ran; a task created in that window failed the same way. Past the bound it answers `CTX_CALL_NOT_READY` (retryable), never sent. A held call whose module fails its check, ends, or is turned off meanwhile is never sent: over MCP it gets the answer a new call would get then, and on the REST routes the route's one answer for a device the caller can't use (`MODULE_NOT_LISTED`, 404). A cancelled or timed-out held call is never sent either.
- `CTX_CALL_NOT_READY` now reads "Not ready yet: the runtime is still checking a module this call needs, so the call to it was not run; retry in a few seconds."
- The answer to a tool a caller can't use now ends "; countinghouse_overview shows what is installed here and which tools you can use", the same words for every caller (the code, -32602, is unchanged).
- In a shared runtime, a session's tightening of a cap for all sessions past its 32 recorded changes still applies at once to every session, but is no longer written to `settings.json`: it lasts until the runtime restarts, and the answer's `applies` and its history line say `all sessions, until the runtime restarts`. Past the budget, taking back a raise stored for the next start changes nothing now and is answered the same way, since the stored raise still applies at the next start. Its history was one line and a count written later, so the stored value was ahead of the history, and ch-local's next start reported the runtime's own change as one made outside. A tightening made at a terminal is stored as before.
- The runtime, its shipped packages and its docs are in English only. `--locale` and the `locale` setting are removed: passing `--locale` has no effect, and every message is in English. `echo-device-client-module`'s service and action are now `x` and `API`; its tool name is unchanged.
- A shared runtime's 2025-11-25 session now hears `notifications/tools/list_changed`, as a `--stdio` client does: declared on its `initialize`, and sent once it has listed, whenever the tool set changes (it may leave that session's list the same, which costs one re-list). Claude Code (2.1.330) falls back to 2025-11-25 when its 3 s `server/discover` probe times out. A slow cold start of the shared runtime does that; a fast one doesn't. A session on 2025-11-25 never heard a tool added or removed.
- A 2025-11-25 client of a `--stdio` runtime or of a shared runtime's session is now told `notifications/prompts/list_changed` and `notifications/resources/list_changed` too, declared on its `initialize` (`capabilities.prompts.listChanged`, `capabilities.resources.listChanged`): once it has listed its prompts or its resources, when that list changes. Before, a cold start's client listed its prompts before the packs had loaded, so the packs' prompts never reached its menu. A client that goes on in 2026-07-28 after its initialize is told none of these unasked, its tools' included.
- In a shared runtime, a notice told to every session (a module that stopped, a module's settings changed, a start-time warning) now also reaches a session that joins later, with a later tool result: the runtime keeps this run's newest 5 of each kind, up to 64 kinds, from the last 24 hours (a module loaded again clears its own), each led by "Earlier, before this session joined (<time>):", or after a runtime restart "After a runtime restart, before this session resumed (<time>):". When kept notices had to be let go, one line says how many earlier notices are not shown. Before, a session that joined later never heard them.
- `countinghouse_usage_report` in a session's own runtime (ch-local's per-session profile) covers that session's calls since its runtime started, not every earlier session's: as on the shared runtime, each session's usage is its own. `countinghouse-usage --usageDir <dir>` still covers every session that writes there.
- `countinghouse_overview` names each local store file that is corrupt and that this runtime holds no copy of, in a new `store` field, with what is refused and, under ch-local, the command that says what to do. It is shown only to an admin or in the user's own runtime, and `metering.json` only with `--meter`.
- A call that fails as a crash or an untyped failure (`DEVICE_INVOKE_EXCEPTION`, `DEVICE_INVOKE_FAIL`) after the runtime refused one of its calls to another module or a remote service now says so in one more sentence, with that refusal's code (a refusal about another module's state, such as one that was unloaded, reads DEVICE_NOT_FOUND; the runtime's log keeps the exact code): "Before it failed, the runtime refused its call to another module: DEVICE_NOT_FOUND." It never names the other module and never repeats the module's own text. It also covers a refusal further down, of a call made by a module it called, even if that module still answered; such a refusal reads DEVICE_NOT_FOUND (the runtime's log keeps the exact code). A later call by the failing module that the runtime lets through clears it, so the sentence names the most recent refusal before the failure; when calls run at the same time, it names one of their refusals. A task run (a task-augmented `tools/call` or a job) adds the same sentence.
- A call that fails as a crash, an untyped failure or a runtime error is now logged at error level without `--debug`, one line each: "a call failed: <module>/<action>: <code> (the module crashed | the module failed | a runtime error)", ending with the runtime's refusal before it when there was one. At most 5 lines per tool in 10 minutes, then one line saying how many more were left out since when. A module's own error answers are not logged, nor any input or module text. Task runs are logged the same way.
- A runtime that met a Redis that was closing as it first connected could spin its main thread at full CPU and stop answering; it now fails the commands it had queued and keeps answering.
- A store write now writes the whole new content before it replaces the file, so a full disk never truncates a store file: the file keeps what it held; a change to settings or stored data is written once a write can, and a usage charge that can't be written is reported as failed.
- Local store: on a filesystem that refuses hard links with EXDEV (some union filesystems) or EACCES (a security profile), taking the store lock now fails with that error instead of falling back to the old way, which wasn't safe against two processes taking the lock at once.


### Changed — a billed call runs only while its charge can be recorded

- A billed call (a tools/call other than a completion's action, an
  invoke-action, a job's run, a hop) is refused retryably before it runs
  while its charge can't be recorded: `LEDGER_UNREACHABLE` (Redis can't be
  reached, or just failed a charge) and `LEDGER_UNWRITABLE` (a local
  ledger's write just failed). Over MCP a refused tools/call is a tool error
  result carrying the code; an HTTP answer is 503 with Retry-After 5 s;
  either way the text ends "retry shortly". Before, with Redis down a billed call ran and was never
  charged. An unbilled call is limited in memory and served, as before.
- One key whose own usage record can't be charged (of the wrong type, a
  free-call record that isn't JSON, or a balance that isn't a number Redis
  can add to) has its billed calls refused with
  `LEDGER_RECORD_INVALID` (not retryable) until the operator repairs it;
  other keys are served. The log names the record by the key's
  fingerprint.
- `GET /balance` with Redis unreachable answers `LEDGER_UNREACHABLE`, never
  the Redis client's own error.
- A charge lost after its call ran is logged by the key's fingerprint, the
  tool and the amount; the ledger is marked and the next billed call is
  refused until a probe (at most one a second) finds it recording again.
  The metering client's commands have a 3 s deadline.
### Changed — a module's name maps to one data folder on every system

A module whose name has a part that ends in a dot or a space ("my-tool."), has
"~" followed by a digit (an 8.3 short name's form, "abcdef~1"), or is a
Windows device name (con, prn, aux, nul, com0–com9, lpt0–lpt9, with or
without an extension: "nul.txt") is refused at load (`MODULE_NAME_INVALID`)
on every system, Windows or not. Windows would put each one in another
module's data folder, or in no folder at all. `validate_module` reports such a
name before the load does. A hosted runtime that loaded a module with such a
name now refuses it: rename the package.

### Changed — one answer for every limit on `/mcp`

A key over its rate limit on `/mcp` (outside `tools/call`) was answered
`-32603 "rate limit exceeded"` with HTTP 200 and no `Retry-After`. It is now
answered as the limit on keys that don't resolve already was: the JSON-RPC
error -32000, the catalogue's message, and `countinghouse/code`, `kind` and
`retryAfter` in its data. A single request's answer is HTTP 429 with
`Retry-After`, or 503 when the runtime itself is at its limit
(`RUNTIME_BUSY`: a module resource read at `--globalRateLimit`) or has as
many subscriptions open as it allows (the new code `SUBSCRIPTIONS_FULL`,
retried once one closes). A legacy batch stays 200, with
`Retry-After` the longest hint. `subscriptions/listen` over a key's or a
session's open subscriptions is the new code `TOO_MANY_SUBSCRIPTIONS` (429).
`tools/call` still answers a limit as a tool error result. A client that read
a limit by `-32603` or its message reads `countinghouse/code` instead.
### Added — authoring your own modules under `ch-local`

In the single-identity profile with `--settingsFile` (`ch-local start`), the local user gets three authoring tools, with no admin key and no `--authoringTools`:

- **`countinghouse_validate_plan`** works as it does for an admin.
- **`countinghouse_validate_module`** checks a folder **without running its code**:
  - it refuses a folder inside the `ch-local` home, `--modulePath`, `--moduleDataPath` or the store, or holding one of them, or reached through a link (`OWN_MODULE_PATH_REFUSED`);
  - it walks the folder first, reading no file: a link, a file with a second name, anything that is neither a file nor a folder (a FIFO, a socket, a device), more than 20,000 entries or more than 16 MiB, and **nothing in it is read**;
  - otherwise each file it reads is opened without following a link and without blocking, and read only if it is a regular file under one name, within a bound;
  - the handler files are checked against `api.json` by name alone;
  - a file that fails to read or parse is named, never quoted;
  - it also reports what `ch-local add-module` will refuse: a module that isn't a scenario, and npm dependencies or `node_modules`.
- **`countinghouse_load_module`** never loads here. It answers `OWN_MODULE_NEEDS_TERMINAL`, naming the command the user runs in their own terminal (`ch-local add-module "<folder>"`). Adding a module is the user's own act.

The overview lists the user's own modules, from `ch-local`'s `own.json`, after the packs, each marked `own: true`, with `tree`: the start of its files' hash as `ch-local add-module` printed it (of the copy loaded, or for one not loaded, of the one last added). The held-back file takes five own-module reasons:
- `changed`: its files changed since the user added it;
- `gone`: its copy is not there at all;
- `sandbox`: the sandbox is not enforced;
- `collision`: another module uses its name, named in `via`;
- `refused`: this release's runtime refuses to load it, with its `code`.

Each has its own `next` line, and `changed`, `gone` and `refused` are given only to an own module. The rest of own-module hosting (add-module, loading the confirmed copy, credentials) is `ch-local`'s.

### Added — the server's instructions, and `countinghouse_overview`

A first-run user's agent can now learn what countinghouse is and what is
installed. `initialize` and `server/discover` carry one fixed paragraph of
`instructions`, the same for every caller. The new platform tool
`countinghouse_overview`, listed to every caller, answers what is
installed here: each pack's state (ready, off or not loaded), what it does,
its tools and example requests, and what is still missing, such as a
credential the user adds in their own terminal, with the command. It shows
only what the caller can already use, writes nothing and takes no
arguments. Its answer is data, sent as JSON text and as `structuredContent`,
at most 8 KiB the two together; what a module wrote (its description and
example requests) stands only under each pack's `byTheModule`, each one
line, cleaned. Under `ch-local` it reads the install record and the new
`--heldBackFile` (set by `ch-local`). tools/list gains the tool.

### Added — requests whose API key doesn't resolve are limited per address

An unauthenticated loop cost one auth-provider lookup per request, with
nothing in its way. Now at most `--unauthRateLimit` (30) lookups of keys
that don't resolve a minute per client address (IPv6 by its /64; each
counted while in flight, a legacy batch's each; ten times that per IPv6
/48 or IPv4 /24, a hundred times that across the process) are made; past
any of them the address is answered 429
`UNAUTH_RATE_LIMITED` with `Retry-After`, before any lookup, the same answer
whatever was wrong with the key and whatever was named. `/device-list` now
resolves its key first (an unknown key still lists nothing). A key that resolved
lately still passes, until it is refused. Only a request's own lookups
count against its address (a worker it happened to start does not).
`--trustProxy` names the proxies whose `X-Forwarded-For` is
believed (none by default: only behind a proxy you control; at most an
IPv4 /8 and an IPv6 /32 together). HTTP only.
### Fixed — a call still running at a stop is recorded, cancelled

A clean stop left the usage record of every call still running begun and
never ended: the local job runner dropped its pass's call on close, the
BullMQ runner had no close at all, and SIGTERM ended the process before any
exit handler ran. Now the job runners end their running passes, and then
every call still open, a tools/call not yet answered included, is recorded
as a cancelled call (nothing sent, the time it had run), in one synchronous
sequence at exit that runs before the local store's last write. SIGTERM
ends the process through it, with status 143; SIGINT's status is unchanged
(0).
### Fixed — a module setting's own words are cleaned before a client sees them

`countinghouse_settings get` returned a module setting's title and
description (`byTheModule`) as the author wrote them, and the confirmation
form quoted the title the same way; nothing on the way out cleaned them.
Both now go through the module-text rule: a hidden character becomes a
space, a title is one line of at most 64 characters, a description at most
512, its line breaks kept.

### Fixed — each runtime's job queue is its own

Every runtime opened its BullMQ job queue under one prefix, `{cdifJob}`, so
two runtimes on one Redis took each other's jobs (a job for a module only
one of them loaded ran on the other and failed). The prefix is now the
server's own, `{chj-<server id>}`: a random 16-hex id made at its first
start and kept beside its data (`<moduleDataPath>/.server-id`, or
`<storePath>/` in the single-identity profile; mode 0600, one name only,
checked as the identity secret is, and in the always-denied set). The same
across restarts and a rotated identity secret; another for a server with its
own data directory. A runtime claims its id on Redis before it takes a job:
a start that finds the id held by another live runtime (two runtimes on one
data directory, or a directory copied with its `.server-id`) is refused,
exit 2, saying so, before it serves; one whose holder has ended, or stops
renewing for a heartbeat, is taken over. A `--stdio` runtime is one
session: its queue is its process's own (`{chj-<server id>-<8 hex>}`), and
it makes no claim, so several on one data directory run side by side,
keeps no job history (nothing could read it), and its finished jobs are
removed three hours after they finish. A server's job history is its
own too, under `jobinfo:{chj-<server id>}:<name>`. Jobs and schedulers left under
`{cdifJob}`, and the history kept under the old unscoped `jobinfo:<name>`
keys, are not moved or read: a start counts them read-only, says how many in
one line, once, and leaves them. Old job history is not carried over.
### Fixed — one shared-runtime session's stalling inputs no longer throttle the others

The validator pool holds an input's stalls against its caller, and after
three in five minutes refuses that caller's calls to the module
(`VALIDATION_CALLER_THROTTLED`). In a shared runtime every session is the
one local user's, one caller id, so one session's stalling inputs throttled
every session. There the caller is now the caller and its session (calls,
routed and direct hops, job runs, `prompts/get`): each session has its own
three stalls, its own validation in flight, and its entries go when it
ends. Over HTTP and `--stdio` it is the caller id, as before (a client
choosing new session ids cannot slip its own throttle).

### Changed — every device ID: countinghouse's own namespace

A device's ID was a UUID v5 of `https://registry.apemesh.com/packages/<friendlyName>`,
a seed under another project's registry. It is now a UUID v5 of the
`friendlyName` in countinghouse's own namespace, fixed for good
(`lib/call-address.js` `CH_DEVICE_NS`), so every ID changed. Grants that
list specific device IDs must be regenerated, in an auth file, sqlite or
CouchDB (`'*'` grants are unaffected); a start logs, once per module, an
auth-file or sqlite grant that still names a loaded module's pre-8.0 ID,
with the new one (again after an auth reload; CouchDB's are not checked).
What is kept under a device ID is orphaned: device logs, and the
metering's per-tool records and a CouchDB user's `priceRecord` (free calls
left on them are lost unless rewritten under the new IDs). Pending jobs and
repeatable schedulers made before the upgrade name the old IDs: remove them
and add them again. Module code that declares its calls names them, never
an ID (composite-demo, perf-caller-demo and a test fixture now ctx.call by
name). The examples' `auth.json` files are regenerated, and the tests,
scripts and examples compute IDs with `deviceIDForName`.

### Changed — the usage report counts a cancelled call apart: `profile.cancelled`

A call cancelled while it ran (M19) was counted among the report's errors.
It is no error: `countinghouse_usage_report` (and `countinghouse-usage`)
now count such calls in `profile.cancelled`, and leave them, and the
server calls the cancel aborted (`CALL_TOKEN_INVALID`), out of
`profile.errors`. A task cancelled with `tasks/cancel` while its run ran
is such a call: its run's record says `cancelled`, whatever the run's end.
### Changed — `tools/call` answers a tool outside the key's grants as an unknown tool

A known key's `tools/call` of a tool outside its grants (an unlisted part's
too) now answers `-32602 unknown tool: <name>`, as a name never registered
does, instead of `-32603` with the no-access text: one answer for every tool
a caller can't see, so a call no longer tells what is installed; so is a
runtime tool not listed to the key (an authoring tool for a non-admin key,
which answered `ADMIN_REQUIRED`; the single-identity profile's hidden
built-ins, which answered `MODULE_NOT_LISTED`). No key and
an unknown key keep their auth refusal, now the same for every name,
the runtime's own `countinghouse_*` tools included.

### Removed — the pack form, `--packsRoot`, a ceiling's `packs`, `fallbackEnv`

Module-level configuration's cleanup (#413 rev 3, section 16, rule 7):
- ch-local's control messages are the module form only. A message carrying
  `scenario`, `pack`, `global` or `remoteCredentials` is refused, and
  `--packsRoot` stops the start (exit 2); ch-local passes `--modulesRoot`.
- The ceiling's `packs` is no longer a key: a ceiling that still holds it is
  not trusted, saying to list each module under `modules`.
- A runtime with `--controlChannel` takes only a version 2
  `--remoteCredentials` file.
- A remote's `fallbackEnv` is refused: a credential is one variable.
- The settings tool no longer reads `packs.json`: with no `modules.json`,
  nothing is installed.
- Usage records and the report say `scenario` for the call's top-level
  module (`groupBy: "scenario"`); a record that says `pack` is still read.
- The catalogue's texts name a module, never a pack.

### Changed — `--settingsFile` outside the single-identity profile stops the start

- **`--settingsFile` is refused (exit 2) outside the single-identity
  profile**, as `--controlChannel` and `--sessionSocket` are:
  `countinghouse_settings` is served only there (ch-local start). Given on a
  hosted server, or with `--authConfigPath` or `--authProvider`, it used to be
  accepted and half-applied: the tool was not served, yet a size cap's error
  told the agent to raise the cap with it. ch-local passes it only in that
  profile.

### Fixed — modules load on Windows when the install is run by an 8.3 short name

An install run by a short-name spelling (`C:\Users\RUNNER~1\...`, as
under GitHub's Windows runner's temporary directory), with no
`--preserve-symlinks`, listed none of its modules under the sandbox: each
failed with `Cannot find module '/app/handlers/...'`. A module's worker
loaded the runtime's files by the short spelling until its file broker was
installed and by the long one after, so one of them was loaded twice. The
worker is now started by its real path, and each file is loaded once.

### Fixed — the settings ceiling is found on Windows with no SystemDrive in the environment

A runtime started with no `SystemDrive` in its environment (ch-local's
daemon is) could not find ProgramData. Every setting that loosens a default
was then refused with `SETTING_CEILING_UNTRUSTED`. The lookup now sets
`SystemDrive` itself, from the system's Windows directory, before asking for
the folder.

### Removed — flags that did nothing, or let a failing module load

- **`--verifyModule`** is gone. With it, the loader carried on past a
  module's failed interface check, `DEVICE_SPEC_VALIDATION_FAIL`,
  `INVALID_MODULE_INSTANCE` and even `DEVICE_OBJECT_CONFLICT`, and
  registered the device anyway. A module that fails a check is now refused
  whatever the options (`test/module-loading/37`). `countinghouse-validate`
  is the way to check a module.
- **`--apiMonitor`** is gone, with the Redis client it opened: it wrote a
  per-call API log that nothing read.
- **`--centralPortalUrl`**, **`--wetty`** and **`--validateData`** are gone:
  nothing read them.
- **`--logStream`** is gone: it chose between the logger's two
  configurations, which had become one (the log goes to the same place with
  it or without).
- **`--heapDump`** stays (a dev aid), and no longer throws every minute when
  Node runs without `--expose-gc`: it says once that it needs it
  (`bin/countinghouse` and `npm run start-heap-dump` pass it) and does
  nothing.

### Added — the shared runtime: one runtime for a user's client sessions (#245–#371)

- **`--sessionSocket <path>`** serves MCP sessions on a Unix socket, or on
  Windows a named pipe with `--sessionDir` (#245, #248, #275). It is
  `ch-local daemon`'s, one runtime per user, which each client session
  reaches through ch-local's native shim. It needs `--store local`,
  `--controlChannel ipc` and the single-identity profile.
- **Each session is its own:**
  - its `server/discover` and `subscriptions/listen` (#249);
  - its settings within the operator's ceiling, a loosening confirmed in
    its own form (B2: #268, #271, #292, #296);
  - its packs (B3: #340, #341, #359);
  - its tasks, which another session cannot see and which its end cancels
    (B5: #334, #366, #371);
  - its usage in the report and its settings history (#352, #360).
- **A session resumes across a runtime restart** with its state (#262, #300,
  #308). A drain lets calls in flight answer before the runtime stops (#255,
  #267).

### Added — modules that keep state per session (R1, #350–#356)

- **`"countinghouse": {"state": "per-session"}`** in a module's
  `package.json` gives it, on the shared runtime, a worker of its own per
  session, started on that session's first call, with its own `ctx.redis`
  keys, `/data` and `/tmp`, removed when the session ends (#350, #351, #353,
  #356).
  - A hosted server refuses such a module (`MODULE_NEEDS_SESSIONS`); under
    `--stdio` it runs as a shared one.
  - Any other value refuses the load (`MODULE_STATE_INVALID`), and a reload
    that changes it is refused (`MODULE_STATE_CHANGED`).
- **`--maxSessionWorkers`** (16 by default) caps how many such workers run
  at once, in all. At the cap the least recently used idle one gives up its
  slot, and with none idle a call is `SESSION_WORKERS_BUSY`. Each costs
  about 24 MB, plus about 15 MB once: about 400 MB at the default cap
  ([measured](docs/benchmarks/lean-worker.md#per-session-workers-shared-runtime-r1),
  #377).

### Changed — a job past its timeout fails `JOB_TIMEOUT` (#375)

- A job run past its own `opts.timeout`, else `--jobTimeout`, fails with
  the catalogued `JOB_TIMEOUT` (retryable, HTTP 504), not a library's text,
  in both job runners. An answer that comes later is dropped. A 2026-07-28
  task that times out is `failed` with that code.

### Added — the tasks extension for 2026-07-28 clients (MCP completeness, M15, #329)

- **A call to an action that declares `longRunning`**, from a client that
  declares `io.modelcontextprotocol/tasks`, is answered at once with a task
  (with `--workerThread`). The client polls `tasks/get`, and may
  `tasks/update` and `tasks/cancel`. Anyone else's call runs inline.
- **A request to those methods without the extension is `-32021`.** Over
  HTTP they, `tools/call`, `resources/read` and `prompts/get` carry an
  `Mcp-Name` header that must agree with the body. A task is its caller's,
  and on a shared runtime its session's. Another's, an unknown id or a
  legacy task is one `-32602` that echoes no id. Legacy-era tasks are
  unchanged.

### Added — prompts (MCP completeness, M10, #321)

- **A device's `promptList`** is served on `prompts/list` and `prompts/get`,
  as `<module>_<name>` (a scenario's under the bare name), to the keys that
  may reach the module. `prompts/get` runs no module code: it checks the
  arguments against the prompt's schema, puts each `{{name}}` in once and
  returns the messages, at most 64 KiB.

### Added — module resources (MCP completeness, M7, #327)

- **An action may be declared a resource** (`resource` in `api.json`), not
  a tool. It is listed on `resources/list` (no variables) or
  `resources/templates/list`, as `countinghouse://m/<module>/<path>`, to the
  keys that may reach its module. `resources/read` runs the action as a
  `tools/call` would: authorized, validated, rate limited and billed, with
  the URI's variables as its input, decoded once. A value with a control
  character, a `/` or a `\`, or that is exactly `.` or `..`, never reaches
  the module.

### Added — a tool's title, annotations and icons (MCP completeness, M2, #319)

- **`tools/list` carries an action's `title`, `annotations` and `icons`**
  when it declares them. The hints are the author's claims; the runtime
  enforces none. Icons, files in the module (PNG, JPEG or WebP, at most
  16 KiB, never SVG or a URL), are read at load and sent inline as `data:`
  URIs. A missing or bad one refuses the load (stage `icons`).

### Added — `tools/list` in pages (MCP completeness, M1, #317)

- **A list longer than `--listPageSize`** (250 by default, 10 to 1000) is
  answered in pages, each but the last with a `nextCursor`. The resource,
  template and prompt lists page the same way. A client can't choose the
  size. A modern list result carries `ttlMs` and `cacheScope` (#379).

### Added — cancelling a call in flight (MCP completeness, M19, #314, #316)

- **A 2026-07-28 request over HTTP is cancelled** when its POST closes
  before the answer. On stdio and a shared runtime's session,
  `notifications/cancelled` cancels a call of the same connection or
  session. A cancelled call writes no answer. A composite stops at its next
  hop, and a remote call made for it is aborted. Work already running
  finishes, its result discarded, and is billed. With `--workerThread`; in
  single-thread mode a cancel only suppresses the answer.

### Changed — output schemas of any JSON value (MCP completeness, M20, #304)

- **A 2026-07-28 `tools/list` advertises an output schema of any root
  type**, and a modern result carries the output, whatever its type, as
  `structuredContent`. A module's output may be any JSON value its schema
  allows, `null` included (before, anything but an object was refused). A
  legacy request is unchanged.

### Added — progress (MCP completeness, M9, #303; M21, #306)

- **A `tools/call` with a `progressToken`** gets `notifications/progress` as
  its hops and remote calls run, at most every 250 ms, before the answer,
  on HTTP (the POST becomes an SSE stream when the first one is due), stdio
  and a session.
- **Breaking: `ctx.job` is never `null`.** Outside a task it is
  `{id: null, progress(n), info(cb)}`: `progress(n)` (0 to 100) is the
  call's own progress, sent with `total: 100`. A module that asked
  `ctx.job == null` asks `ctx.job.id == null`.

### Added — stored results and resource links (MCP completeness, M5, #299; M6, #313)

- **A result's binary values past `--inlineContentBytes`** (1 MiB of decoded
  bytes per result, in schema order) are stored and sent as `resource_link`s.
  `resources/read` returns them to the caller who made the call, in the same
  session, for `--resourceRetention` (24 h).
- **The store is bounded:** `--resourceStoreBytes` in all, and per caller
  `--resourceQuotaBytes` and `--resourceQuotaItems`. A result that would pass
  a limit is refused `RESULT_STORE_FULL`, with nothing stored. It lives in
  Redis db 13, or local files under `<storePath>/resources/`.
  `--resourceReadCost` meters a read. Stored results are never listed.

### Changed — binary values: base64 asserted, and sent as blocks (MCP completeness, M3, #293; M4, #297)

- **Breaking: `contentEncoding: "base64"` is an assertion**, on input and
  output: canonical RFC 4648 base64, or `INPUT_DATA_VALIDATION_FAIL` /
  `OUTPUT_DATA_VALIDATION_FAIL` naming the field.
- **Breaking: a Buffer, typed array or DataView in an output is refused**,
  `OUTPUT_NOT_JSON`, in the module's worker (it was mangled).
- **An `image/*` or `audio/*` base64 field is sent as its own content
  block**, and any other media type as a `resource` block. Each is referenced
  in `structuredContent` as the advertised `outputSchema` says.

### Added — resource and prompt change notices on a listen (MCP completeness, M8)

- **`subscriptions/listen` agrees to `resourcesListChanged`,
  `promptsListChanged` and `resourceSubscriptions`**, on HTTP (the SSE
  stream), stdio and a shared runtime's session, beside `toolsListChanged`.
  A settled change that moves the resources (or templates) or the prompts a
  listener is shown sends one `notifications/resources/list_changed` or
  `notifications/prompts/list_changed`; a reload that lists the same says
  nothing. `server/discover` declares `resources: {listChanged: true,
  subscribe: true}` and `prompts: {listChanged: true}` where a listen is
  served.
- **`resourceSubscriptions`**: of the URIs asked, the acknowledgement agrees
  to those the caller can read (a module resource its key, and its session,
  are listed), in order, at most 64, each at most 2048 bytes; the rest are
  left out. After a call to an action a subscribed resource names in
  `changesWith` succeeds, by any entry path, each of the calling key's
  subscriptions naming one of its URIs is sent
  `notifications/resources/updated`, once per URI per quarter second. On a
  shared runtime a per-session module's change reaches only the calling
  session. A call with no key (`--debug` without `--debugKey`) is not
  recorded, so it announces nothing. An HTTP listen whose client leaves
  more than 1 MiB unread is closed (the listen is cancelled). A resource's
  `changesWith` naming its own read action refuses the load.

Upgrading from 7.x: [`docs/upgrading-to-8.md`](docs/upgrading-to-8.md)
groups everything below by what an operator has to do. Measured cost of the
file broker on the maintainer's 2-CPU VM (at `9246db1`): 250 rounds of a 4 KB
write, read, stat and unlink take about 30 ms with no broker, 1.2 s under
`--moduleSandbox off` and 1.9 s under `enforce`; a module restart takes about
1.3 s (at `cd411ee`), against about 4.2 s on 7.1.2
([benchmarks](docs/benchmarks/sandbox-part2.md)).

### Changed — declared text reaches the client with no hidden characters (MCP completeness, M18)

What a module declares for the client is cleaned as it leaves: a tool's
title and description, a prompt's title, description, arguments'
descriptions and messages, a resource's title and description, and a
question's dialog. Each hidden character (a control, line separator, bidi
control, zero-width character, tag, variation selector or filler) becomes a
space. A prompt's message keeps its line breaks and tabs, and an emoji
keeps its joiner and VS-16. A completion candidate with a hidden character
is no longer offered. Nothing is refused or changed at load.

### Added — completion for resource templates, and completion actions (MCP completeness, M11)

- **`completion/complete` takes `ref/resource`**: one of the caller's listed
  resource templates, by its URI template; the variable's candidates are
  the input property's `enum`, then its `examples`, derived at load and
  matched as a prompt argument's are.
- **A prompt or a resource may name a completion action**
  (`"completion": {"<argument>": "<service>.<action>"}`): called with
  `{argument, value, context}`, it answers `{values: string[]}` (100 kept,
  of at most 256 characters). It runs as a call of that action, authorized
  and rate limited, is not billed and is recorded in usage as
  `completion/complete`; it is not listed as a tool. If it fails, answers
  no values or takes more than 2 s, the schema's candidates are offered,
  and a run past 2 s is cancelled as a cancelled call is.

### Fixed — a 2026-07-28 task's status mirrors the inline answer

- **A task whose module was unloaded, reloaded or suspended while it ran**
  is now `completed`, its result the isError result the same `tools/call`
  gets inline, with the code in `_meta["countinghouse/code"]`
  (`MODULE_UNLOADED`, `MODULE_RELOADING`, `MODULE_SUSPENDED`). It was
  `failed`. The tasks extension uses `failed` only for a request that fails
  with a JSON-RPC error, and a tool result with `isError` is `completed`
  (`tasks.md` l.157-158, l.835-837). A task is still `failed`, with its
  JSON-RPC `error`, when its run left no answer: the runner's
  `--jobTimeout`, or the owner's access refused when the run starts.
  Legacy-era tasks are unchanged.

### Changed — the module sandbox's checks run on intrinsics captured at load; `path`, `url` and `URL` are fixed

- **The lockdown's checks** (the allowed built-ins, a path given to
  `CHUtil.loadFile` or the reduced `module.createRequire`, a granted host
  for `CHUtil.request`) call only functions taken before module code loads,
  and each guard hands a call on through a `Reflect.apply` taken then; so
  do the file broker's routing, grants and loader hook, and the resolve
  shim. The allowed built-ins and
  the loopback names are no longer exported as live sets
  (`ALLOWED_BUILTIN_IDS`, a frozen array, takes the place of the first).
- **A module can no longer patch `EventTarget`, `NodeEventTarget` or
  `MessagePort`** under audit or enforce: their methods are fixed at the
  lockdown, as `path`'s and `url`'s are. A peer channel's port is set up
  by Node with them after module code has loaded. An assignment on an
  instance (`target.addEventListener = fn`) now throws in strict code;
  accessors such as `port.onmessage`, subclasses and
  `Object.defineProperty` on an instance still work, and so do
  `AbortController` and `AbortSignal`. The runtime's own port use (replies,
  stdio, peer channels) goes through methods taken at a worker's boot. The
  keys Node assigns on a port it sets up (`kEvents`, `kHandlers` and the
  rest) are made the port's own without reaching `Object.prototype`, and
  `util.inspect` of a port still works.
- **What a worker's calls go through is loaded at its boot**, before module
  code, and fixed there: the call path's files (call limits, a hop's
  input, peer channels, the service client, the device query and
  `countinghouse-util`, attached to the worker then) are no longer loaded
  on first use, so what module code puts in `require.cache` changes
  nothing the runtime uses, and their exports and classes' prototypes are
  non-writable. A call's token, its queues and its replies are kept in
  containers written as own properties and walked by index, with
  intrinsics taken at boot. About 8 ms more per worker boot.
- **A module can no longer patch `path`, `url` or `URL`** under audit or
  enforce: the functions of the `path`, `path.posix`, `path.win32` and `url`
  exports, `URL.prototype`'s accessors and methods, and `module.isBuiltin`
  are non-writable and non-configurable from the lockdown on. A module that
  patches them runs under `--moduleSandbox off`.

### Added — what a module declares for MCP clients is checked (MCP completeness, M0)

- **`api.json` takes the fields the MCP layer serves**: an action's `title`,
  `annotations`, `icons`, `longRunning`, `questions` and `resource`, and the
  device's `promptList`. The meta-schema holds each one's shape and bounds,
  and an action stays closed to anything else. Each field is served as its
  part of the layer is released.
- **The rules a schema cannot express are checked at load**, in a
  validator, before any of the module's code runs: `MODULE_ASSEMBLY_FAIL` at
  stage `declarations`, for the first problem. `countinghouse-validate`
  reports every problem and warning, and checks the module's icon files.
- **Two things a module could carry before are now refused at load:** a
  binary output field that is not under `properties` or an array's `items`
  (it was served as a plain string), and `x-mcp-header` anywhere in an input
  schema (the server's side of it is not built).

### Added — a task may ask its user a module's question (MCP completeness, M22)

A long-running action run as a 2026-07-28 task may now use `ctx.ask`, when
the request that made the task declared form elicitation. The pass that
asks ends; the task reads `input_required`, with the form in
`inputRequests` and the status message "waiting for an answer"; the client
answers with `tasks/update`, and the handler runs again under the same
`taskId`. The question is held on the server, outside every module's
reach, never in a requestState. The pass that asks is not billed and
spends no attempt. A question waits at most an hour, then the task fails
with the new code `ASK_EXPIRED`; at most 64 of a key's tasks (10,000 in
all) wait on a question at once, past which `ctx.ask` is
`ASK_UNAVAILABLE`.

### Added — a module may ask its user a declared question: `ctx.ask` (MCP completeness, M13)

- **`ctx.ask(name, values)`** puts one of the action's declared questions
  (`api.json`'s `questions`) to the user of a 2026-07-28 client that
  declares form elicitation, and resolves with the form's content, or
  `null` for a decline. The runtime composes what the user reads,
  `<module name>: <message>`.
- **The handler runs again.** With no answer yet `ctx.ask` rejects
  `ASK_PENDING`, the call is answered with the question (an
  `InputRequiredResult`), and the client's retry runs the handler from the
  top. Module authors: ask first, act after
  ([module development](docs/module-development.md#asking-the-user-ctxask)).
- **The retry's `requestState`** is bound to the caller, the session, the
  tool and the arguments, lasts five minutes and is used once, also across
  a restart. New error codes: `ASK_PENDING`, `ASK_UNAVAILABLE`,
  `ASK_NOT_DECLARED`, `ASK_STATE_INVALID`, `ASK_STATE_UNCHECKED`.
- **A call is asked at most eight rounds in all**, three at most of one
  question; after that `ctx.ask` is `ASK_UNAVAILABLE`.
- **`--moduleQuestions off`** turns every module's question off. Under
  `--store redis` the used states' nonces are in Redis db 14, which must
  not evict.
- **A part may ask too (M14).** A module reached through a scenario's
  `ctx.call`, routed or over a direct peer channel, asks the outer call's
  user one of its own action's declared questions. The dialog carries the
  called, listed module's name, never the part's; the usage record
  (`askedBy`) and the runtime's log name the part. The call's rounds are
  the chain's: one question a round, eight in all. The part's
  `ASK_PENDING` rejects the caller's `ctx.call`; a caller that catches it
  and returns a result keeps that result, and the question is dropped.
  In single-thread mode a part has no one to ask.
- **A call that can end on a question** (its own action declares one, or
  one it can reach through declared calls does) refuses `requestState` or
  `inputResponses` in its arguments.
- **A call cancelled while its form is made** is asked nothing: no state
  is made for it, and its record says `cancelled`.

### Changed — a latched session is told why, never that the user declined

- **`SETTING_CLIENT_NOT_CONFIRMED`** (new): a loosening asked in a shared
  runtime's session whose client said its configuration could answer a
  dialog by itself. It says why, as the client line gives it (a reason such
  as "project plugin or marketplace" and a place under the home as
  "~/..."), or "this client could not be confirmed". It was
  `SETTING_DECLINED_THIS_SESSION`, whose text read as if the user had
  declined. While the tested list, read whole, has no client, so that no session
  can be shown a dialog, such a session gets the answer every session gets
  (`SETTING_NEEDS_CONFIRMATION`, with the terminal command), and a lock kept
  across a runtime restart doesn't hold the undo of a session's own lowering.
- **`SETTING_DECLINED_THIS_SESSION`** is a decline's, or two dialogs left
  unanswered: its text no longer speaks of the client's configuration.
- **A session's own lowering is undone in conversation**, with no dialog, up to
  the value for all sessions, also where its client locked its dialogs.
  `SETTING_SESSION_OWN_VALUE_HELD` (new) says what holds it: the user's own
  lock, the ceiling, a lock kept across a restart or one across the user's
  sessions. A loosening in a session whose lock was kept across a restart is
  told `SETTING_LOCKED_THIS_SESSION`.

### Changed — `countinghouse-validate` fails a `schema.json` the load refuses as unsafe

- **A module that passed validate and was then refused at load now fails
  validate too.** `countinghouse-validate` (and the
  `countinghouse_validate_module` tool) runs the load's own schema safety
  check, in the load's order and words: a problem at stage `schemaSafety`,
  code `MODULE_ASSEMBLY_FAIL`, for a `schema.json` over 1 MB, a pattern
  that can backtrack catastrophically or is over 1000 characters, more than
  100,000 schema nodes with `$ref`s expanded, a `$ref` to itself or to no
  place, or a schema nested too deeply to check. Such a schema is not
  walked for its declarations: one problem says why.
- **Validate's problems at the stages `declarations` and `readRootSchema`
  carry `code: "MODULE_ASSEMBLY_FAIL"`**, as the load refuses the module
  with it.
- **The schema path in a `schemaSafety` refusal is cut to 512 characters
  and carries no control character**, at load and in validate: it is made
  of the module's own property names.

### Removed — BSON request bodies

- **An `application/bson` body is no longer taken**, on any route: it is
  answered 415 (`REQUEST_UNSUPPORTED_MEDIA_TYPE`), and not parsed or kept
  (it is discarded as it arrives). MCP is
  JSON only, and `POST /devices/:deviceID/invoke-action`, from the CDIF-era
  HTTP API, was the last route that decoded BSON. Send JSON, with binary
  data as base64.
- **`--maxBsonRequestBody` is gone** (it bounded those bodies, and existed
  only in this release's development). Given, it is ignored, as any flag
  the runtime does not know is.
- The `bson` package is no longer a dependency, and `INVALID_BSON_REQUEST`
  is no longer an error code.

### Added — MCP 2026-07-28 discovery and versioning; `initialize` is the legacy path (#229)

- **`server/discover`**, which 2026-07-28 requires of every server, on HTTP and
  stdio: `supportedVersions` (`["2026-07-28"]`), the capabilities, and
  `_meta["io.modelcontextprotocol/serverInfo"]`. A client that probes with it
  used to get -32601, and by the spec's rule fell back to the legacy handshake.
- **A modern request is checked.** It is one whose `_meta` carries the
  revision's `protocolVersion` or `clientCapabilities`. It must carry both
  (-32602), and name a version served (-32022, with `data: {supported,
  requested}`). Over HTTP it must also match its `MCP-Protocol-Version`,
  `Mcp-Method` and `Mcp-Name` headers (-32020). Each of these is HTTP 400.
  Its result carries `resultType: "complete"`. An unknown method is HTTP 404,
  and a modern request in a batch is refused.
- **`initialize` is unchanged** and selects legacy semantics: results stay
  exactly as before. A legacy session gets no confirmation form for a
  loosening (`InputRequiredResult` is the 2026-07-28 mechanism). It is told
  to run the terminal command.

### Changed — a call over a direct peer channel is checked by the main thread (lean worker step 4, #202)

- **The caller states the call; the callee can't restate it.** The calling
  module's worker announces each peer invoke's target (device, service,
  action) and its input, as bytes, to the main thread, which holds them. The
  port between the two workers carries the invoke's id alone. The callee
  learns the target and the checked input only from the main thread.
- **Input, before any handler runs:** checked at the announcement (strings
  within bounds, an action the caller declared, a device the channel's
  callee hosts: otherwise `CTX_CALL_UNDECLARED` or `PEER_NOT_GRANTED`),
  capped by `--maxOutputBytes` (`INPUT_TOO_LARGE`), then validated against
  the callee's input schema in a validator worker, as a routed hop's is. A
  callee whose spec the main thread doesn't hold is refused: nothing passes
  unchecked.
- **Output, before it reaches the caller:** the callee sends its result or
  error as bytes with its bill request. The main thread caps it
  (`OUTPUT_TOO_LARGE`), validates it against the callee's output schema
  (`OUTPUT_DATA_VALIDATION_FAIL`), bills only a result that passes, and
  delivers it. A result a callee posts on the port is dropped and reported
  as a sandbox violation (`peer-forged-reply`).
- **The pool's bounds apply to peer calls too:** the deadline, the caller
  throttle and strikes against the callee for its own output.
- **Bounded held input:** each calling worker holds at most two hops at the
  cap (at least 16 MiB) of announced input awaiting a match, and all
  callers at most eight (at least 128 MiB); past that, an invoke is refused
  `RATE_LIMITED`. A caller's announcements are released when the call ends
  or its deadline passes. Invoke ids are integers in range.
- **No added round trip:** the input rides the existing announcement and
  match, and the result rides the existing bill request.

### Changed — modules run in lean workers; the main thread registers their devices

- Every module now runs in `lib/lean-worker.js`,
  which loads the module's handler files and little of the runtime: no
  device manager or discovery in the worker, and a `CHUtil` facade whose
  helpers load on first use. The main thread registers a module's device
  from its own reading of `api.json` once the worker has loaded, so a worker
  no longer announces its device. A handler file that throws while it is
  required fails the load with `LOAD_MODULE_FAIL` naming the file. Under
  `--moduleSandbox off`, a module that blocks right after loading is no
  longer ended by the old discovery bound (as with any blocking handler,
  `off` bounds nothing; `audit` and `enforce` have the block watchdog).

### Added — guarding settings by conversation, part 3

- `countinghouse_settings` answers a raised cap or timeout, or a pack
  turned on, with `SETTING_NEEDS_CONFIRMATION`, naming the `ch-local`
  command the user runs to allow it; loosening the sandbox or automatic
  upgrades is terminal only (`SETTING_LOOSENS_A_GUARD`, naming the command).
  Requests not made are recorded in the history, once per kind per start.
- The operator's ceiling (`/etc/countinghouse/ceiling.json`,
  `%ProgramData%\countinghouse\ceiling.json`): lowers the hard bounds or
  forbids a loosening; a file an ordinary user could have written fails
  closed (docs/security-model.md).
- A loosening asked for in conversation can be confirmed by the user in
  their client's own dialog (an MCP elicitation form), for this start only:
  `settings.json` is never written, and the change ends when the client
  restarts countinghouse. A dialog is shown only to a client inside a tested
  version range (`lib/elicitation-clients.json`, shipped empty until
  the maintainer's hand test adds the first range), on a request that declares form
  elicitation, and when ch-local finds nothing in the client's own
  configuration that could answer it. Otherwise the terminal command is
  given, as before. New codes: `SETTING_CONFIRMATION_INVALID`,
  `SETTING_CONFIRMATION_EXPIRED`, `SETTING_CONFIRMATION_USED`,
  `SETTING_DECLINED_THIS_START`, `SETTING_CHANGED_MEANWHILE`,
  `SETTING_CEILING_CHANGED_MEANWHILE`, `SETTING_NOT_APPLIED`
  (docs/security-model.md, "Confirming a loosening in the client's dialog").
- A confirmed `maxOutputBytes` raise resizes the validators first
  (`ValidatorPool.resize`: one slot at a time, the spare first, checks
  answering throughout), then applies; a pack turned on is loaded by
  ch-local at the version the dialog showed. What was applied, or could not
  be, is told to the user as a notice.

### Added — packs in place, runtime side: a control channel, change notices and `countinghouse_settings` (#183)

For ch-local's single-identity runtime (`--store local --stdio`, no auth
configuration). None of it is available to a hosted server.

- **`--controlChannel ipc`:** a channel that only `ch-local start` holds,
  over the IPC descriptor of the process that spawned the runtime.
  - Requests are applied one at a time, in order, each answered by its id.
    `notice {module, text}` and `set {name, value}` are served. `load`,
    `unload` and `reload` follow with the rest of part 2.
  - Refused at start (exit 2) for any other value, outside the
    single-identity profile, without an IPC descriptor, or with
    `--hardened`.
- **Change notices:** a pack change ch-local applies is said once as an MCP
  `notifications/message` (level `notice`), and once as a one-line text
  block on the pack's next result, tasks included.
  - Over stdio the server declares the `logging` capability and answers
    `logging/setLevel`; a level above `notice` stops the notifications, not
    the result line.
  - A notice and its pack name are cleaned of control characters and line
    separators, and bounded. Past 20 pending, the newest are kept and the
    rest counted in one line.
- **`--settingsFile <path>`** (ch-local's `<home>/settings.json`) lists
  **`countinghouse_settings`**, to the one local user only, never through
  `ctx.call`. `get` returns each setting's value, default, bounds, whether
  it guards, when it applies, and the last 50 entries of its history, without ch-local's
  host or pid. `set` changes one setting within its bounds and never
  loosens a guarding one:
  - `SETTING_UNKNOWN`, `SETTING_OUT_OF_BOUNDS` and `SETTING_LOOSENS_A_GUARD`
    (the user loosens with the `ch-local` command).
  - It follows ch-local's protocol: a lock file created whole
    (`settings.lock`), the change appended to `history.jsonl` before the
    file is replaced, and every change logged on stderr. That adds
    `SETTINGS_BUSY`, `SETTINGS_FILE_INVALID` and `SETTING_NOT_RECORDED`.
- **A live `set`** over the control channel applies `locale`,
  `maxOutputBytes` and `requestTimeout` from the next call, and reaches
  every running module worker. A value above what the runtime started with
  applies at the next start, since the validators' heap is sized at start.
  A running call keeps its timer.

### Fixed — `countinghouse-auth-sqlite` and `countinghouse-meter` are installed as commands

- They were in `bin/` but missing from `package.json` `"bin"`, so a package
  install put no such command on the PATH, though the docs name them as
  commands (`countinghouse-auth-sqlite bind-module`,
  `countinghouse-meter set`). Before this, run them as
  `node <install>/bin/<name>.js`.

### Fixed — a worker's durations equal the main thread's (#188, #112)

- A module worker's `jobTimeout` and `jobResultTtl` were 1000 times the main
  thread's: the worker read the main thread's milliseconds as seconds again.
  Its `requestTimeout` was right only through a workaround,
  `requestTimeoutMs`.
- A worker now sets the main thread's options with
  `options.setResolvedOptions(o)`, which keeps durations in milliseconds.
  `setOptions` converts the CLI's seconds once. `requestTimeoutMs` is
  retired: ctx.call's verdict wait and a direct peer channel hop's timeout
  read `requestTimeout`.
- `--requestTimeout`, `--jobTimeout` and `--jobResultTtl` with no number
  (`--no-requestTimeout`, a bare flag, a repeated one) give the default,
  as before. Every value is capped at setTimeout's largest delay
  (2147483647 ms), past which Node fires at once.

### Changed — a routed hop's input crosses the main thread as bytes (#185)

- A `ctx.call` routed through the main thread (`--no-directPeerChannels`)
  sends its input as `v8.serialize` bytes, transferred: the main thread
  checks it in a validator and hands the checked bytes to the called module,
  never deserialising or cloning it. On 1 MB hops the main thread's CPU per
  hop fell from 5.3–6.0 ms to 2.6–3.9 ms (the PR has the table).
- **`INPUT_TOO_LARGE`** (new): a hop's input over `--maxOutputBytes`, the
  one cap, is refused on the main thread before any check or handler runs.
- A hop's input that structured clone cannot carry, or a
  `SharedArrayBuffer` (which a hop used to share between two modules'
  workers), now fails the `ctx.call` in the calling worker.

### Added — a bound on a module's load, in every sandbox mode (#144)

- **`--moduleLoadTimeout <seconds>`** (default 120): a module's worker that
  has not answered its load in time is ended, and the load fails
  `MODULE_LOAD_TIMEOUT`. Requiring a module's files is synchronous, so one
  that blocks while it is required never answers; under `audit` and
  `enforce` the block watchdog already ended it, but under
  `--moduleSandbox off` nothing did and the worker stayed.

### Added — `--moduleSandbox enforce` on Windows (#195)

- A module's files carry a drive on Windows: they are `<V>:\app\...` to
  the module (its `__filename`, `__dirname`, current directory and stack
  frames), V a drive letter the host does not have, picked once per
  process, so Node there can load them as `file:///<V>:/app/...`. The
  runtime keeps naming them `/app/...` and the file broker maps `<V>:\app`
  back to `/app`; enforce keeps a module to its own files on Windows as it
  does elsewhere. The identity loader's checks of countinghouse's code
  roots follow the host's path rules (backslash on Windows), and taking
  module roots out of them folds case there. Off Windows nothing changes.

### Changed — a module's output and its worker's log, bounded

- **Under audit and enforce a module's stdout and stderr are runtime-owned
  streams**: Node's own, which hold its port to the main thread, are never
  handed to module code. Output reaches the log line by line, prefixed with
  the module's name, each line cut at 8 KiB and stripped of control
  characters but tab, at most 256 KiB a minute per stream (then dropped,
  with one line a minute saying how much); to stderr under `--stdio`.
- **A worker's own log crosses as records** (1 MiB a minute, fields cut at
  8 KiB, the module named by the main thread), so a module flooding its
  output cannot crowd them out. Each record now carries `module`.

### Added — a bound on what a module's worker sends the main thread (#170)

- **Every message from a module's worker to the main thread is an envelope of
  serialized bytes**, its length read before anything is decoded. Over
  `--maxOutputBytes` plus 64 KiB it is refused in the worker,
  `MESSAGE_TOO_LARGE` (the file bridge: 16 MiB plus 64 KiB, `EINVAL`; a
  file write is split as before). Under `audit` and `enforce` the lockdown
  pins the worker's ports, so module code that patches
  `MessagePort.prototype` is never handed one; a worker whose message is not
  an envelope, or is over the cap, is ended. Cost: about 20 µs of main-thread
  CPU per message (a `ctx.redis` command is one).

### Changed — `ctx.redis` is per module (#164, breaking)

- **Each key a module names is stored under `m:<module name, URI-encoded>:`**, the name
  the main thread loaded the module under (never one its worker states), so
  one module cannot read, overwrite or delete another's keys, nor the
  runtime's own. Every allowed command has its key positions in a table
  (`lib/redis-namespace.js`); a command whose keys cannot be placed is
  refused. `multi` and `exec` are gone from `ctx.redis`: under
  `--store redis` node_redis's multi runs any command name queued in it.
  Single-thread mode's `ctx.redis` is namespaced the same way.
- **`POST /uninstall-module` deletes the module's `ctx.redis` keys** with its
  data (unless `keepData`), so a later module of the same name inherits none;
  the answer gains `keysDeleted`. A reload or an upgrade keeps them.
- **`POST /uninstall-module` checks everything before it removes anything**,
  then deletes the keys, then the registry entry, then the data directory. A
  store that can't be reached now keeps the registry entry and the data
  (`MODULE_KEYS_NOT_PURGED`, naming the store's error code; a retry deletes
  what is left). A data directory the uninstall couldn't read or write in
  (its permissions, a link that loops) is refused first with the new
  `MODULE_DATA_UNREADABLE`, with nothing removed. A failed registry removal (`REMOVE_MODULE_INFO_FAIL`) now
  says the keys may already be deleted.
- An uninstall that fails at its last step, removing the module's data
  directory (a full or read-only disk, its permissions), now answers
  `MODULE_DATA_NOT_REMOVED`, naming the directory and the error code; the
  directory is kept, perhaps only in part, and uninstalling again finishes
  it. Before, it gave an uncatalogued error and left the data without a
  registry entry.

### Added — `ctx.usage()`: the current call's counts so far

- `ctx.usage()` resolves with the current tools/call's counts so far,
  read-only: `{calls, bytesIn, tokensInEst, servers, sentence}`
  (and `standIn` when a stand-in answered). `sentence` is the first half of
  the receipt's sentence, word for word. Every remote server call made under
  the call is counted, its parts' included. The call's own output is not
  counted, since it is measured when the call returns. A scenario writes its
  receipt sentence from these counts, so the sentence reaches the model in
  its summary. It is `null` outside a counted call, and never carries a key,
  an id or a caller.
- A worker's query is checked on the main thread. The call's token is
  checked first, always: it must be one issued to that worker (else
  `CALL_TOKEN_INVALID`). Then anything but an open call that worker was
  given answers `null` alike, so a module cannot tell another worker's
  open call from a finished one.

### Changed — modules receive no API key and no user name (R2-1, breaking)

- `ctx.caller` is `{id, isAdmin}` (an opaque id, `u_` and 22 characters);
  `ctx.recordUsage` answers `{id, tool, cost, ts}`; `ctx.httpHeaders` drop
  `X-CH-Key`, `X-App-Key` and `Authorization`.
- `ctx.serviceClient` refuses `as` and authorizes as the module's binding,
  like `ctx.call`; `CHUtil.createServiceClient` refuses an `appKey` in a
  worker. The CDIF-era `--debug --verifyModule` portal branch, which sent a
  key over HTTP, is gone.
- No hop message, peer invoke or device query carries a key: the main thread
  authorizes and bills each by the call's token. The worker's composition
  says only that the module is bound. A hop callee's `ctx.caller` is the
  hop identity's `{id, isAdmin}`.
- The global `CHUtil` has no `dm` or `ci` (undocumented, breaking for any
  use); a worker's options carry no `redisUrl`.
- Another module announcing a reloading or restarting module's device ID is
  refused (`DEVICE_OBJECT_CONFLICT`); the device query runs the access check
  for a present device too.
- `MODULE_INSTALL_FAIL` is gone with the unreachable install path that
  raised it (with a stack in its message).

### Changed — a composing module is bound by its module name; its hops and queries reach only what it declared (breaking)

- `runsModules` (and sqlite's `module_identities`) names the module the
  server loaded, by its package.json `name`, not a device's `friendlyName`,
  which a module states for itself: a module could claim another module's
  identity by naming that module's device. One identity runs a module, all
  its devices. The bundled `echo-device-client-module` is bound as
  `echo-device-client-module` now.
- A module's device query answers only for a device it declared calls on;
  any other device, present or not, is `CTX_CALL_UNDECLARED`, and before its
  composition verdict `CTX_CALL_NOT_READY`.
- In worker mode a hop's callee gets no key and no caller identity in its
  `ctx` (the interim `args.ctx` of #130 is gone): its work bills by the
  hop's token. A hop carries only its input, usage call and token to the
  callee, whatever else the calling module put in it. (Single-thread mode,
  which isolates nothing, changes with the rest of `ctx` in R2-1's
  module-facing release.)
- `countinghouse-auth-sqlite bind-module <apiKey> <moduleName>` and
  `unbind-module <moduleName>`; `list` shows each identity's modules (#147).

### Removed — SOAP support: `CHUtil.createSOAPClient` (breaking)

- **`CHUtil.createSOAPClient` is gone**, with the `soap` dependency and its
  lockdown host check (maintainer's decision, 2026-11-13). Nothing in the
  repository, the bundled modules or the packs used it. A module that still needs SOAP
  depends on a SOAP library itself and declares its hosts under
  `countinghouse.permissions.net`. The ONVIF WSDL files under `spec/tools`
  stay, as data.
- **`CHUtil.request` loads postman-request on its first call**, as does a
  remote service client on its first post, instead of in every module
  worker's boot. The first such call in a worker costs about 200-350 ms,
  once. In docker, pack 1's median worker boot went from 1,004 to 802 ms.

### Added — local mode: `--store local`, no Redis (LM1, part B)

- **`--store redis|local`** (default `redis`, unchanged). `local` keeps
  metering, a module's `ctx.redis` data and jobs in files under
  `--storePath` (default `<moduleDataPath>/../store`) and in memory, with
  no Redis client and no queue service; several processes may share one
  store (locked, merged by key). `--redisUrl` with `--store local` exits
  with status 2.
- **Metering:** without `--meter` every call is recorded and none refused
  for balance or rate; with `--meter`, Redis's semantics, balances in
  `metering.json` under each key's fingerprint (never the key);
  `countinghouse-meter set` seeds one, the key read from
  `COUNTINGHOUSE_SEED_KEY` only.
- **`ctx.redis`:** the same 19 commands (21 before #164 removed `multi`
  and `exec`), with Redis's answers and errors.
- **Jobs and MCP tasks:** an in-process runner with job-control's surface;
  not kept across restarts; `--jobResultTtl <seconds>` (default 3600).
- **The single-identity profile** (`--store local --stdio` without
  `--authConfigPath`): one key made at start and written nowhere, no auth
  file, a caller id from `<storePath>/.identity-secret` that survives
  restarts.
- **On Windows:** the store's lock waits while another process is deleting
  it (Windows refuses opens of a file being deleted with EPERM), and a lock
  still refused when the two-second wait ends fails with EPERM and its
  path. A kill there ends the process with no handler run, so the writes
  since the last scheduled one are lost (up to about half a second of
  metering, five seconds of `ctx.redis` data); a clean stop (stdin
  closing, Ctrl-C) writes them.


### Removed — CDIF-style modules: one module format (breaking)

- **A module is `api.json`, `schema.json` and `handlers/<service>/<action>.js`**
  (lean worker, step 1; maintainer's decision, 2026-11-13). A module with a
  main entry (`package.json` `"main"`, or an `index.js`) and no `handlers/`
  directory is
  refused before any of its code runs, at every way in (start, load, reload,
  restart) and by `countinghouse-validate` (stage `layout`), with the new code
  `MODULE_LAYOUT_UNSUPPORTED`, whose text names the file. That retires a
  `device.js` exporting a handler map and an `index.js` class or EventEmitter
  doing its own discovery (`discover`, `deviceonline`, `deviceoffline`). With
  a `handlers/` directory, a main entry is never run, by the runtime or the
  validator (whose `loadModuleEntry` stage is gone).
- **`MODULE_NOT_DISCOVERABLE` is gone**: only the retired shape could raise it.
- `npx countinghouse-migrate-module ./my-module` converts a 5.x module (a
  `CHDevice` with `setAction`); a `device.js` handler map is converted by
  moving each entry into its own handler file.
- `CountinghouseError.withFields(code, fields, ...args)`: a catalogue text's
  `{placeholders}` filled in for the locale.

### Security — a module's input and output are checked in validator workers, out of its reach

- **Every call the main thread sends to a module's worker** (an MCP
  `tools/call`, an HTTP `invoke-action`, a job's run, a hop routed through
  the main thread) is validated (lean worker, step 1(b)). The input is
  checked before the call is sent, so a bad input never reaches the worker,
  and the output on the reply.
- **Where:** in a validator worker (`lib/validator-pool.js`), neither on the
  main thread nor in the module's own worker. No module code runs there.
- **How:** the main thread reads the module's `api.json` and `schema.json`
  before its worker starts (`lib/module-spec.js`) and keeps only structural
  facts: names, the spec text, a hash. The validator compiles the schemas
  lazily with the same `Service` code a worker uses, so every refusal keeps
  its code, text and fault. The module's worker skips its own validation for
  those calls.
- **Why:** the checks ran in the module's own worker, where its code could
  reach them. Under the default sandbox (`audit`) and with none, the
  runtime's `Service` and validator are in the worker's `require.cache`, and
  a module could replace them and return an output its schema refuses
  (`test/sandbox/41`). They could not move to the shared main thread: no
  check made beforehand bounds JSON Schema validation of a module's schema.
  Some patterns take seconds (`^(\w|a)+$`), a 700-byte `anyOf` schema takes
  seconds to compile, and so does `uniqueItems` over 20000 items.
- **`--validatorWorkers <n>`** (default one per spare CPU, 2 to 4) sets the pool's size, each worker
  with resource limits.
- **`--validationTimeoutMs <n>`** (default 1000) is one validation's
  deadline, counted from when it is queued (queue wait plus run). Past it the
  call is refused `VALIDATION_TIMEOUT` (naming the module, the action and the
  side, never a value). A request still queued is dropped, never validated
  nor sent on, and a running one has its validator replaced (at once; only
  workers that keep ending before they are ready back off).
- **Fair between tenants:** one queue per module, served round-robin, and a
  module holds at most all but one READY validator, so another module's
  check takes milliseconds during one module's flood. One caller has one
  validation in flight across the pool, so one key's flood cannot hold it.
- **A slow input is held against its caller, not the module:** it replaces
  its validator and nothing else. A caller whose inputs to a module miss the
  deadline 3 times in 5 minutes has its own calls to that module refused
  `VALIDATION_CALLER_THROTTLED` for a minute; no one else's are, and it
  never takes the last free validator meanwhile. A flood from many keys (a
  distributed one) is for the per-key rate limits, not the pool.
- **`--validationCompileMs <n>`** (default 10000): a module's schemas are
  compiled per action, from one dereference of its document, at load. Past
  the budget the load is refused (`MODULE_ASSEMBLY_FAIL`, stage
  `schemaCompile`). Every new validator compiles every known module, and
  runs each compiled check once, before it takes a call. A call never waits
  past its own deadline: if its action is still compiling it is refused
  `VALIDATION_TIMEOUT` with no strike, and the compile goes on in the
  background.
- **A quarantine:** a module whose own outputs or compiles miss their
  deadline 3 times in 5 minutes is refused `VALIDATION_QUARANTINED`, by
  name, until an operator loads it again. A slow input is not held against
  the module: any caller can send one.
- **`--maxOutputBytes <n>`** (default 16 MiB, at most 256 MiB): a module's
  output, a hop's result to another module included, is measured in its own
  worker before it is posted, and refused `OUTPUT_TOO_LARGE` (naming the
  module and the action) past it.
- **A hop's result crosses the main thread as bytes it never unpacks**
  (lean worker step 2). The callee's worker posts its result as
  `v8.serialize` bytes, transferred, not copied. The main thread refuses
  them `OUTPUT_TOO_LARGE` from their length alone over `--maxOutputBytes`.
  It then has them checked against the callee's output schema in a
  validator worker, and transfers them on to the calling worker, which
  decodes them. A large result between modules no longer stalls the main
  thread for every tenant. Bytes a module forges through its worker are
  refused or checked like any others: a caller only ever decodes bytes a
  validator passed, within the cap. Bytes reach only a request that asked
  for them, and a hop's reply that is not bytes is refused.
- **Every module output is capped by its bytes on the main thread** (the
  review of #165). Every call whose spec the main thread holds answers in
  bytes: a client's, a job's and a hop's, and a failed call's error and
  payload too. The main thread refuses them `OUTPUT_TOO_LARGE` from their
  own length, so a getter, a patched `byteLength`, a huge fault or message
  cannot get a result or an error past the cap. Not yet bounded: a module
  that patches its worker's `MessagePort` can attach extra fields to a
  reply, which the main thread deserialises on receipt, before any length
  check. That is the general module-to-main channel, with no byte bound yet
  (#170). A client's or a
  job's result is unpacked on the main thread once a validator passed it; a
  plain reply where bytes were asked for is refused. A Buffer crosses
  as a Uint8Array, as structured clone gives it, using V8's own serializer.
  A validator's heap follows the cap: four times it plus 64 MB, never under
  256 MB. Final results (an MCP tools/call, an HTTP invoke-action answer, a
  job's result) are unpacked on the main thread as before.
- **Measured** (2 CPUs): 0.17 ms p50 a call for its two checks, 0.53 ms with
  a 100 KB output.
- **A worker's device is registered only if it announces exactly that spec,**
  with schema.json unchanged by hash, and it is listed as the main thread's
  copy. Any other is neither registered nor listed, and the mismatch is
  logged.
- **A service or action named like an `Object.prototype` member**
  (`constructor`, `__proto__`, `toString`...) is the module's own or not
  found, in every mode: an undeclared one is answered `SERVICE_NOT_FOUND` or
  `ACTION_NOT_FOUND`, and a declared one works. A device's services and
  actions were plain objects, so such a name found the prototype's member.
  An undeclared one answered `ACTION_NOT_IMPLEMENTED` or crashed, and a
  declared one's handler was set on `Object.prototype`'s function.
- **Unchanged here:** single-thread mode validates in-process as before. (A
  call over a direct peer channel was still validated in the called worker
  at this point. Lean worker step 4 moved it to the main thread: see its
  entry above.)
- **A courtesy refusal at load** (`MODULE_ASSEMBLY_FAIL`, stage
  `schemaSafety`, naming the module and the schema path, never the pattern),
  run in a validator in worker mode (`lib/schema-safety.js`); a check that
  fails to run refuses the module too. It refuses:
  - a schema.json over 1 MB;
  - a regular expression (`pattern`, a `patternProperties` key, a
    `propertyNames` pattern) over 1000 characters, or with a repetition
    inside a repeated group (`^(a+)+$`) or alternatives that start alike in
    one (`(a|aa)+`);
  - a document over 100,000 nodes with its `$ref`s and `$dynamicRef`s
    expanded (measured without expanding it), a `$ref` cycle, and a `$ref`
    that names no place in schema.json.

  A refused reload leaves the loaded version serving.
- **One answer changes:** a result that cannot cross between threads (a
  function or a Symbol inside a module's output) is answered
  `DEVICE_INVOKE_EXCEPTION` ("the result could not be sent between
  threads"), where the worker's own check used to refuse it first with
  `OUTPUT_DATA_VALIDATION_FAIL`.

### Fixed — on Windows, a module worker never started (#40)

- On Windows every module's start stopped after "file broker: <module>
  spawn walk", with no error, under every `--moduleSandbox` mode, so no
  module was ever listed. Making a module's data directories, the server
  chmod'ed each one `mkdir` had created, walking up from the deepest to
  `mkdir`'s answer and comparing the two as strings. On Windows `mkdir`
  answers in Node's namespaced form (`\\?\C:\...`), so they never met, and
  the walk passed the drive's root and went on forever.
- The walk is gone. `mkdir` already makes every directory at most 0700 (a
  umask can only clear bits), and a module's own `data` and `tmp` are now
  set to 0700 on every start, by their paths, never through a symbolic
  link. A `data` or `tmp` left with other modes is made 0700 at the
  module's next start; the directories above them (`--moduleDataPath`) are
  left as they are.
- On Linux and macOS the walk's two strings always came from the same path
  (the data path is resolved before `mkdir` sees it), so no shipped
  configuration there was affected.

### Added — a remote MCP server per module, called from the main thread (RC1-min)

- A module declares one remote MCP server in `package.json`
  `countinghouse.remotes` (`name`, `transport: "streamable-http"`, an https
  `url`, static `headers`, a `credential` naming an environment variable)
  and calls it with `ctx.call('remote:<name>/<tool>', args)`. The result is
  the server's `CallToolResult` as sent; a tool's `isError` is a result.
  Transport and protocol failures reject with `REMOTE_*` codes.
- The main thread holds the connection and the credential: the module needs
  no `net` permission and never sees the token. A credential is sent only
  where the operator's new `--remoteCredentials <file>` allows that
  variable for the declared URL's exact origin, so a module cannot choose
  where a credential goes.
- `--remoteTimeout` (default 60 s, one deadline for connecting and calling)
  and `--remoteMaxBytes` (default 16 MiB, an answer cut off as it streams).
  A redirect is followed only within the declared URL's origin (at most 5,
  its Authorization kept) and refused to another, and a loopback, private
  or Redis-endpoint address is refused by URL at load and by resolved address before the socket
  opens.
- Each remote call is metered to the outer caller as an inner hop. The
  server's tools/list is recorded at load with a hash in the log; it
  refuses nothing yet.
- `countinghouse-validate` reports declaration problems; a bad declaration
  refuses the load (`REMOTE_DECLARATION_INVALID`).
- Under `--hardened`, the `--remoteCredentials` file is among what the
  server may read (the file alone); before, a server given one under
  `--hardened` exited 2, unable to read it.
- Each remote call is a usage record under the `tools/call` it was made
  for, so the receipt and `countinghouse_usage_report` count it as a
  server call: the remote's name, the tool, the text content's
  bytes (other blocks are passed on, not counted), the time, the outcome
  (`ok`, `isError` or the rejection's code) and the credential's variable
  name. No content and no credential value is recorded. The call id rides
  routed hops; a direct peer channel does not carry it, so when hosting
  (peer channels on) a part's server calls are missing from the outer
  receipt. In the single-identity profile peer channels are off.

### Fixed — under `enforce`, TLS client connections were refused since the sandbox lockdown

- A module under `--moduleSandbox enforce` could make no TLS connection at
  all (`tls.connect`, `https.request`, `fetch` over https): a `TLSSocket`
  hands `net.Socket` the handle Node just made, and the lockdown's
  descriptor backstop read a handle object as adoption. For `net.Socket`,
  adoption is now a descriptor number, as the `fd` option or as Node's
  bare-number form `new net.Socket(fd)`. A handle object is not adoption,
  because a handle a module can build is guarded at its `open(fd)` (below).
  TLS works under `enforce` as under `audit`, `--hardened` included.
- `tls.connect(port, {host})` and `tls.connect(port, host, {host})` were
  read without their options object, so the default Redis denial refused
  them as `localhost`, and `tls.connect` over a given `socket` was read as
  a connection to its `host` and `port`. `tls.connect` has no check of its
  own now: it dials through `Socket#connect`, whose check sees the options
  as tls merged them. A refused connect on a socket the module already has
  connected, over TCP or a pipe, leaves that connection as it was.
  `server.listen` refused an options object with a null prototype or a
  class's as a handle; a handle is now one of the kinds whose `open(fd)` is
  guarded (TCP, Pipe, UDP), and under `audit` it is reported and passed on
  as given.

### Added — usage records, the receipt and `countinghouse_usage_report` (local mode, part C)

- Every `tools/call` on a listed module is counted at the runtime's
  boundary: each call to a declared server (bytes read) and the tool's own
  text result (bytes out). A task-augmented call is counted the same way,
  under its own call id.
- A scenario's successful result carries a receipt:
  `_meta['countinghouse/receipt']` = `{calls, bytesIn, bytesOut, servers}`,
  and a second text block with its sentence. `structuredContent` is the
  module's output exactly as validated.
  `tasks/result` carries the same receipt.
- A scenario's output may not have a top-level `receipt` field
  (`RECEIPT_RESERVED`): there the name is the runtime's. Any other module's
  `receipt` field (a payments receipt, say) passes through untouched, with
  no runtime receipt added.
- `countinghouse_usage_report`, listed to every key, reports the counts by
  tool, server, pack or module: a key sees its own calls, an admin every
  caller by opaque id.
- `--usageDir <dir>` appends the records as daily JSON Lines files (counts,
  names, the credential variable's name and the opaque caller id; never a
  credential value or content), and `countinghouse-usage --usageDir <dir>`
  prints the report in the operator's shell (`--since`, `--groupBy`,
  `--json`, `--csv`). Under `--store local` it defaults to
  `<storePath>/usage`, so every launcher sharing a store writes to one
  directory; under `--store redis` it is explicit-only, and unset nothing is
  written.

### Added — scenarios and parts (local mode, part C)

- `package.json` `countinghouse.role` is `"scenario"` or `"part"`; a module
  with no role is listed as before.
- `--loadModule <scenario>` also loads the parts its `countinghouse.calls`
  names, found from the scenario's directory under their bare names or any
  npm scope; parts that call parts load the same way, each once, at startup.
- A part a scenario loaded is not listed: a `tools/call` or `invoke-action`
  from outside answers `MODULE_NOT_LISTED`, and its scenario's `ctx.call`
  reaches it as before. A scenario's actions are listed under their bare
  names (`ci_failure_triage`).
- A scenario is not loaded when a part is missing (`PART_MISSING`) or a bare
  name is already a listed tool's, a built-in's or an earlier scenario's
  (`TOOL_NAME_TAKEN`); the log says which.

### Added — `--stdio`: MCP over stdin and stdout (local mode, part C)

- `--stdio` serves MCP as newline-delimited JSON-RPC on stdin and stdout,
  with the log on stderr and no port (`--port` with it exits 2). A desktop
  MCP client starts it through `countinghouse-stdio`
  (`bin/countinghouse-stdio.js`), a pure JavaScript entry. When stdin
  closes, the calls in flight drain (up to `--requestTimeout`) and the
  process exits 0, or 1 if the drain ran out. A notification is never
  answered.
- CI runs the stdio tests on Linux, macOS and Windows, with no Redis.
  Windows does not gate a merge yet: the runtime does not bring a module
  online there (issue #40).

### Security — descriptor adoption closed on routes the lockdown missed

- On Node 24.0, `http.Agent.prototype.createConnection` is
  `net.createConnection` itself, taken when `http` loads (22 and 24.14
  give the agent a function of its own that looks `net` up at each call).
  The lockdown wraps `net.connect` and `net.createConnection`, so on 24.0
  an `http` request given an `fd` reached the unwrapped function and was
  not refused at its entry, under `--hardened` included; only the
  `open(fd)` backstop stood. Where the agent holds that original, it is
  replaced by the guarded one as well. Found by the new Node floor CI legs.
- `net.connect({fd})` and `net.createConnection({fd})`, and through them
  an `http` request given an `fd`, adopted the descriptor in every mode.
  They build Node's internal `Socket`, which the `net.Socket` guard never
  saw. Without `--hardened` the native `open(fd)` backstop still
  caught them. Under `--hardened` nothing did, so a module could take the
  main server's listening socket. They are now checked at their entry.
- `tty.ReadStream` and `tty.WriteStream` took a descriptor in every mode
  through their `prototype.constructor`, which was the real constructor
  behind the guard (the guard is a Proxy, whose prototype is its
  target's). tty builds its handle from the descriptor with no `open(fd)`,
  so no backstop saw it, and a module could write to a connection another
  owner held in the process, the main thread's Redis connection included.
  `prototype.constructor` of each is now the guard, and so is
  `net.Socket`'s, and so is the constructor `tls.TLSSocket` and `tty`'s
  streams extend (`Object.getPrototypeOf(tty.WriteStream)`). A real
  `net.Socket` reached another way (Node's internal `JSStreamSocket`
  extends it too) builds only a TCP or Pipe handle from a descriptor, and
  that handle's `open(fd)` is guarded (below).
- Under `--hardened`, `open(fd)` on a TCP, Pipe or UDP handle a module built
  from an instance's constructor was not guarded before this release, since
  the backstop's prototypes came from `process.binding`, which the
  permission model refuses. The lockdown now takes them from instances it
  builds and destroys before module code runs. If it cannot take one, a
  module does not start under `enforce`, and `audit` logs it.
- Each guarded entry point copies its options once, by their own
  enumerable properties as Node's `Socket` constructor reads them, and
  checks the copy, so a getter cannot answer the check `undefined` and Node
  a descriptor number. An inherited or non-enumerable option is dropped. An
  array other than Node's own normalised `[options, cb]` is read as Node
  reads it, by its own properties, so an array with an `fd` property is
  adoption as well.
- The Redis denial now covers every loopback literal (all of 127/8,
  `0.0.0.0`, `::1` and `::`, in the forms the resolver accepts, such as
  `127.1`, and IPv4-mapped or -compatible) and the loopback names
  (Debian's and RHEL and Fedora's: `localhost4`, `localhost6`,
  `localhost4.localdomain4`, `localhost6.localdomain6`), not six
  spellings, as well as an empty host (Node connects to `localhost`),
  every spelling of a configured address (`10.5` for `10.0.0.5`, and its
  IPv4-mapped and IPv4-compatible forms), every spelling of a socket path
  (`..`, `//`, relative), and a port in any string form Node reads as a
  number (`socket.connect('0x18eb', host)` took it for a pipe path).
- `_tls_wrap` and `_tls_common` are refused to modules. They were on the
  allowlist, though a module needs `tls`, not Node's TLS internals behind
  it. A module (or a dependency) that requires them directly now fails to
  load. Use `tls`. So is `_stream_wrap` (deprecated, DEP0125): its
  `JSStreamSocket` extends the real `net.Socket`, so
  `Object.getPrototypeOf(require('_stream_wrap'))` was a constructor past
  the guard. Use `stream.Duplex`. (Node 26 has removed `_stream_wrap`;
  there `require` answers `MODULE_NOT_FOUND`.)

### Added — `ctx.error`: a handler's own error, which it may simply return

- `ctx.error(code, message?, details?)` returns the module's own error
  (it never throws). A handler hands it back by returning it, from a plain
  function or an async one (`return ctx.error('REPO_TOO_LARGE', 'over 2 GB')`),
  or by throwing it, or with `callback(err)`: the same answer, carrying the
  module's code. It answers `REPO_TOO_LARGE: over 2 GB` (the code, then the
  message). Only such an error counts: a returned plain object that looks
  like one is a result.
- `details.cause` is reserved for the underlying error
  (`ctx.error('INNER_CALL_FAILED', `${label}: ${e.message}`, {cause: e})`):
  it is kept on the error and off every serialised form, so it never reaches
  the caller.
- A helper with no `ctx` may throw a plain `Error` carrying the module's
  code instead. Its `.code` counts as the module's when it looks like one
  (`/^[A-Z][A-Z0-9_]{2,}$/`) and is not a system error's (`errno`/`syscall`)
  or someone else's: Node's own (`ERR_…`, `MODULE_NOT_FOUND`, `ABORT_ERR`),
  any errno name (`ECONNRESET` from a dropped socket has no `errno`),
  undici's `UND_ERR_…`, the HTTP parser's `HPE_…`, or one of the 28
  certificate-verification codes Node gives a TLS error (`CERT_HAS_EXPIRED`,
  `INVALID_CA`, …; an exact list, `CountinghouseError.X509_VERIFY_CODES`).
  Anything else is untyped, as before: a crash, `DEVICE_INVOKE_EXCEPTION`.

### Changed — breaking: a module's errors are its own, and no `topic`

- **`DeviceError` and `CHError` are gone**, classes and module-facing
  globals alike: a module that names them fails at call time. Use
  `ctx.error` ([upgrading-to-8.md](docs/upgrading-to-8.md)). A module raises
  only its own codes: the bundled modules and examples now answer
  `INPUT_REJECTED` where they raised `ARGUMENTS_INVALID`, and
  `INNER_CALL_FAILED` (the original as the cause) where they raised
  `DEVICE_ACTION_CALL_FAIL`.
- **Only the runtime issues runtime errors.** An error a module answers
  with is the module's (`origin: 'module'`, no runtime kind, retry or
  status), however it was built, even when its code spells a catalogue
  name; only an error the runtime itself issued to the module (a hop's
  `MODULE_RELOADING`, a `CTX_CALL_…` or `ctx.serviceClient` refusal),
  passed on, stays the runtime's, with the code it was issued with. Any
  sandbox mode freezes the error class in the worker and removes the
  runtime's issuing function from what a module can reach; only `enforce`
  also blocks a require of countinghouse's own files (`audit` records it),
  and single-thread mode has no sandbox.
- **No `topic` in any answer.** An HTTP error body is
  `{code, message, fault?}`; `kind` and `origin` join it with the client
  shapes (logger-design spec §5.2, "Client shapes").
- **Worker mode answers a module's error as single-thread mode does**: the
  worker reply carries its code, message and details, where it used to keep
  only the code (`SHAPE_REJECTED` instead of `SHAPE_REJECTED: shape probe`).
  So do the composition hops (the main thread's reply to a composing worker,
  and a direct peer channel's): a callee module's error reaches the composing
  module's `ctx.call` as it would in single-thread mode, so a callee's code
  that is also a catalogue name stays the callee's rather than turning into
  a runtime error, and one of its own codes arrives with its message and
  details too. So a composite that lets a callee's own error escape answers
  its caller with that code (it used to be `DEVICE_INVOKE_EXCEPTION`, the
  7.x hop rule); the code is the module's, not the runtime's, in every
  mode. A runtime error is still rebuilt from its code alone. Details
  that don't survive JSON (a BigInt, a cycle) arrive as
  `{_details: 'unserialisable'}`, with a warn line, instead of vanishing.
- Only an `Error` is typed by its code: a thrown plain object with a code,
  `throw null`, or `Promise.reject()` is a crash (`DEVICE_INVOKE_EXCEPTION`),
  answered at once with the catalogue's text alone (so is a thrown value
  whose properties throw when read, and an `Error` with no message or a
  blank one; no runtime message ends in a dangling `: ` any more). A
  message that cannot be rendered (circular, or with a throwing `toJSON`)
  reads `[unrenderable value]` instead of leaving the call unanswered, a
  function reads `[function]` (never its source, `ctx.error`'s message
  included, where an object message now reads as JSON, not
  `[object Object]`), and a fault keeps every field it can read, each as
  text. The two before used to
  leave the call unanswered until the device timeout. A callback handler's
  `callback({code: …})` with a plain object is untyped too
  (`DEVICE_INVOKE_FAIL`; it used to keep its code).
- A module's details are a plain object; anything else (an array, a Map, a
  class instance) is `{}`, in every mode. A composing module's `ctx.call`
  gets a copy of a callee's error (never its `cause` or its object), in
  single-thread mode as over a thread reply; its `origin` tells a runtime
  code from a callee's own code of the same name.
- A composition hop to a device never hosted here rejects with
  `DEVICE_NOT_FOUND` on the main-thread path too (it had no code), with the
  same text as over a direct peer channel (no device ID), still only after
  the access check.
- A synchronous throw from a plain (non-async) handler is classified like a
  rejection: `throw ctx.error(…)` keeps its code (it used to be
  `DEVICE_INVOKE_EXCEPTION` whatever was thrown); an untyped throw is still
  `DEVICE_INVOKE_EXCEPTION`.
- Until the worker-side refusals raise the runtime's own error class
  (ledgered as L2), a sandbox refusal a handler lets escape
  (`MODULE_SANDBOX_REFUSED`, `RATE_LIMITED`) reads as a module-kind error
  with the refusal's code: more informative than the
  `DEVICE_INVOKE_EXCEPTION` it was, and harmless.
- Known until the client shapes: a module error's task `statusMessage`
  reads `CODE: CODE: message` (the job worker prefixes the code to a message
  that already starts with it).

### Changed — one error class inside the runtime

- Every error the runtime constructs is a `CountinghouseError`
  (`lib/countinghouse-error.js`); `lib/error-info.*.json` are replaced by
  `lib/error-catalogue.js`, with a name, a real stack, and kind, retryable,
  httpStatus and mcpCode from the catalogue. The error-shape golden
  (`test/mcp-contract/07`) records every answer, and changes only on
  purpose, with the changed answers listed.

### Removed — 23 error codes nothing raised

- The error catalogue (`lib/error-catalogue.js`, which replaces
  `lib/error-info.*.json`) does not carry over codes the runtime never
  raised: `LOAD_MODULE_FILE_FAIL`, `INVALID_ACCESS_TOKEN`,
  `CANNOT_VERIFY_ACCESS_TOKEN`, `DEVICE_ID_GENERATION_FAIL`,
  `INVALID_DEVICE_ID`, `MODULE_IN_DISCOVERING`,
  `CANNOT_GENERATE_ACCESS_TOKEN`, `MODULE_INFO_CONTAINS_PUBLISHCONFIG`,
  `MODULE_PATH_CHMOD_FAIL`, `USERNAME_INVALID`, `PASSWORD_INVALID`,
  `MISSING_INPUT_ARGUMENT`, `DATA_VALIDATION_FAIL`,
  `NOT_ENOUGH_USER_BALANCE`, `SYSTEM_ERROR_NETWORK_ERROR`,
  `SYSTEM_ERROR_DATA_PARSE_ERROR`, `SYSTEM_ERROR_SMSTMPLDB_NA`,
  `SYSTEM_ERROR_USER_UNAUTHORIZED`, `INVALID_BALANCE_FORMAT`,
  `NO_PRICE_RECORD`, `USER_DEVICE_RECORD_FORMAT_INVALID`, `API_ERROR`,
  `DATA_ERROR`. A module that raised one of them gets the code as its
  message instead of the old text; a module's codes are its own (see the
  logger-and-errors spec).

### Fixed — an unknown `--locale` falls back to en-US

- Error messages for a `--locale` with no catalogue text are in en-US, the
  default; they used to fall back to zh-CN.

### Docs — deployment posture

- [`docs/deployment.md`](docs/deployment.md): the module sandbox isolates
  modules from each other and from tenants' data inside one process; it does
  not isolate countinghouse from the host. It gives the posture (an
  unprivileged user, a container with memory and CPU limits, the default
  seccomp profile, Redis reachable from countinghouse only, the auth config
  as a secret, an ingress in front), a reference Docker Compose and
  Kubernetes outline, and what the in-process sandbox does not give.
  Linked from security-model.md, the README and docs/index.md.
- `docs/superpowers/notes/2026-11-10-multi-language-modules-brainstorm.md`:
  notes on modules in other languages, containers and Kubernetes. Notes, not
  a spec: nothing in them is decided.

### Removed — the device fields `rateLimit` and `price` (breaking)

- `api.json`'s device-level `rateLimit` and `price` are CDIF-era and
  retired. `price` was read by nothing; `rateLimit` was read only by a
  per-device limiter on Redis db 9, which is removed with it, so **a
  device's `rateLimit` is no longer enforced**. Use `--apiKeyRateLimit` and
  `--globalRateLimit`; jobs are bounded by the add-job limits. Both fields
  are gone from `spec/schema.json`; a spec that still carries one loads and
  validates (`device` isn't closed), and `countinghouse-validate` warns about
  each. `bin/countinghouse-migrate-spec.js` removes them, while converting an
  old spec and from one already in the 5.0.0 format.

### Added — Node 26 in CI

- CI now tests the newest 26.x as well as 24.15.0 and the newest 24.x (and,
  since the floor moved to 22.16, 22.16.0 and a sandbox-floor job on 22,
  24.0.0 and 24.14; see "8.0.0 platform" below). A new
  push to a pull request cancels that PR's superseded CI run; runs on master
  are never cancelled.
- **Security, Node 26 only:** Node 26 adds `fs.openAsBlobSync`, which the
  worker's file patch did not cover, so on Node 26 module code could read a
  host path through it under every `--moduleSandbox` mode, a gap that
  existed before this release. It is now brokered like `fs.openAsBlob`, and
  installed only where Node has it.
- `--hardened` on Node 26: Node 26's permission model adds a network
  permission, and without it the relaunched server could neither listen nor
  reach Redis. `--hardened` now passes `--allow-net` where Node has the flag
  (Node prints an ExperimentalWarning for it), so the network stays
  unrestricted under `--hardened`, as on Node 24, until the network broker.
- Node 26's new built-in `node:ffi` (native calls from JavaScript) is
  refused to module code. It already was before anyone read it: the
  built-in allowlist is written out, so a built-in a later Node adds is
  refused by default, which is the design working as intended. It is now
  listed explicitly among the refused built-ins. Under `--hardened`, Node's
  permission model refuses FFI as well (`--allow-ffi` is never passed;
  `--allow-addons` does not cover it).
- npm 11.20 (bundled with Node 26) warns that `sqlite3`'s install script is
  not yet covered by `allowScripts`; see
  [`docs/authentication.md`](docs/authentication.md) for what to do if a
  fresh install leaves the SQLite provider without its binding.

### Changed — what a module is always denied (R2-1, part 2)

- Under `--moduleSandbox audit` and `enforce` a module cannot read the
  **auth configuration** (`--authConfigPath`: the JSON file, or the sqlite
  database with its `-wal`, `-shm` and `-journal` side files) or the
  **identity secret** (`<moduleDataPath>/.identity-secret`), however it
  names them -- directly, through a symlink or `..`, or through a hard link
  in a declared directory: `EACCES`, and a `file denied` line in the log.
  Audit used to pass such reads through. `off` decides nothing, as before.
- **`COUNTINGHOUSE_*`** never reaches a worker's environment, declared or
  not; the load logs the denial and `countinghouse-validate` warns about
  the declaration.
- A worker's options carry **no `redisUrl` and no `dbUrl`** (a password in
  either would have reached every module), and a module's own connection to
  the **Redis endpoint** (`net.connect`, `tls.connect`, a raw `Socket`,
  `http.request` over its socket path) is refused with `EACCES` in audit and
  enforce -- an in-worker check until the network broker ships.

### Added — an opaque per-user id, its secret, and the operator's lookup (R2-1, part 1)

- Every user has an **opaque id**, `u_` and 22 characters, the same across
  every module on this server: an HMAC of the auth entry's optional stable
  `id` field, else of its API key, under a server secret. It is what modules
  will see as `ctx.caller.id` (later parts of R2-1); today it names the
  tenant in log lines (in place of `key sha256:…`) and scopes repeatable job
  schedulers (`<id>:<name>`; schedulers stored under the old prefix are
  still found and removed by their owner).
- **The stable `id` field** (file provider: `"id"` on the entry; sqlite:
  `countinghouse-auth-sqlite.js set-id <apiKey> <id>`, a new nullable
  column added on open; CouchDB: an `id` field on the user document, read
  as the view's 5th value once `init-db` is re-run): 1 to 128 printable
  characters, unique. With it, rotating a user's key keeps their id, and so
  their per-user module data and schedulers; without it, the id changes
  with the key. Two file entries sharing an id refuse startup (exit 2,
  "entries 2 and 5 share id", never a key) and refuse a reload.
- **The secret**: 32 random bytes, kept as 64 hex characters in
  `<moduleDataPath>/.identity-secret` (0600, written atomically, never read
  through a link, refused if group- or world-readable), or supplied as
  `COUNTINGHOUSE_IDENTITY_SECRET` in the same form. Generated on first start
  only when neither exists; a variable in another form, or a file and a
  variable that differ, refuse startup with exit 2 and never echo a value.
  Changing the secret changes every id.
- **The operator's lookup**: `POST /identity-lookup {id}` and the authoring
  tool `countinghouse_lookup_identity`, admin only, answer
  `{id, userName, isAdmin}` for an id this server issued and
  `IDENTITY_NOT_FOUND` otherwise, never the key. The index behind them is
  built before the server listens and rebuilt on every `POST /reload-auth`.
- **An unusable `--moduleDataPath` now refuses startup** (exit 2, naming the
  path and what to do): the secret lives there, so a server without a
  usable data directory has no identity. It used to fail each module load
  instead.

### Fixed — with Redis down, calls answer, and billing resumes when it is back

- node_redis queued commands while disconnected, so with Redis down a
  call under `--apiKeyRateLimit` (or to a device with a `rateLimit`) hung
  until Redis returned instead of failing open, and a charge issued in the
  outage landed on whatever balance Redis held when it came back. After an
  hour of failed reconnects the client also stopped for good, and metering
  never resumed. The metering and rate-limit clients now wait only for
  their first connect (at most 2 s; a server started with Redis down still
  answers), then fail a command at once while disconnected, reconnect with
  at most 1 s between attempts for as long as it takes, and each rate-limit
  check has a 500 ms deadline. During an outage a billed call is refused
  before it runs (`LEDGER_UNREACHABLE`, retryable), and a call that costs
  nothing is served.

### Fixed — `--hardened` refuses `--modulePath X` beside `--moduleDataPath X_data` clearly

- With a module folder whose name the data directory extends, the
  relaunched server died at start with "cannot access module folder:
  Access to this API has been restricted", naming nothing: Node's
  permission model refuses creating and checking a granted directory that
  another grant's name extends (nodejs/node#66812), on every 24.x. The
  start-up check now makes those calls too, so such a layout exits with
  status 2 before relaunching, naming both paths and saying to rename one,
  as the `--hardened` reference already promised. The module folder is now
  created before that check, as the server would create it anyway.

### Fixed — `--mcpToolCallCost` takes only a finite number >= 0

- The flag was read with `parseFloat` and never checked: a negative cost
  credited every caller on every call, `NaN` or `Infinity` made each charge
  fail and the call was served free, and `1abc` became `1`. Anything but a
  finite number `>= 0` (including no value) now exits with status 2 before
  the server starts, naming the flag.

### Security — module workers hold no metering provider

- Every module worker built its own metering provider on Redis db 0, the
  balance ledger, and module code reaches its worker's countinghouse
  objects (`CHUtil.ci`): a module could call
  `CHUtil.ci.recordCall(anyKey, tool, -100)` to credit a key, or a
  positive cost to debit anyone. Metering already runs on the main thread
  only, so workers now build none; `recordCall` and `checkBalance` from
  module code answer `SYSTEM_ERROR` and the ledger is untouched. This
  closes countinghouse's own handle on the ledger, not the network: until
  sandbox parts 3 and 4 a module can still open connections of its own.

### Security — sandbox decisions use the kernel's real path

- Node's JS `fs.realpathSync` resolves a link pair such as `x -> "."`,
  `y -> "x/.."` to `x`'s directory; the kernel, and the native form, to
  its parent. The module tree check, the module root, the `--hardened`
  real paths and code roots, and a module worker's `fs.realpathSync` under
  the loader's grant all used the JS form, so they could decide on a place
  other than the one the kernel opens. They now use the native form. A
  module whose code tree holds such a link is refused under `enforce`
  (`MODULE_SANDBOX_REFUSED`, naming the link) and logged under `audit`,
  which now also reports a `require` through it. Before, the module
  loaded, and a `require` through the link failed (the loader looked
  inside the module); it did not load the file outside.
- `--hardened`'s start-up grant probe checks the native form, the one
  countinghouse calls; on Node 24 it is refused for a granted directory
  whose name another grant extends (nodejs/node#66812) on 24.21 as well.

### Security — an open whose folder appeared mid-check is verified

- Under `enforce`, the broker skipped its check after an open when the
  file's parent directory was missing at the moment it checked the path:
  that open had nothing to compare against. A host process creating the
  parent in between, as a link to elsewhere, could steer the open outside
  the module's namespace or a write-open into a read-only root. The
  broker now checks where such a descriptor really landed (the parent's
  real path now, in the root the path names; the name there is the
  opened file) and closes it with `ENOENT` otherwise.

### Security — a module's symlink is decided by where it really leads

- `symlink()` in `/data`, `/tmp` or a declared `rw` path checked the
  target's text only, so `x -> "."` followed by `y -> "x/.."` was accepted
  and `y` led to the directory above the root for anyone following it (a
  host tool, the runtime, another module sharing the path); the module's own
  later use was already refused. The target is now walked on the host from
  the real path of the link's directory, following links on the way, and
  must land in the link's root. It may also hold no `..` segment: a `..`
  that stays inside today can lead out once the module renames a directory
  above it. Breaking for a module that makes links such as `../f`: they
  answer `EPERM` in every `--moduleSandbox` mode.

### Security — what one add-job may ask for is bounded

- A job's runs are not rate limited, only creating it is, so one
  rate-limited `add-job` with `repeat.every: 1` and no limit, or with
  `attempts: 1e9`, was unbounded work billed to its owner. Now
  `repeat.every` must be a whole number of at least 1000 ms (a cron
  pattern's finest step is already a second), `attempts` a whole number
  from 1 to 10, and `repeat.limit`, when given, a whole number of at least
  1; anything else is refused with `ADD_JOB_ERROR` and no job is created.
  Breaking for a caller that repeats more often than once a second or asks
  for more than 10 attempts. The cross-cutting matrix no longer implies
  that a job's runs share the per-key rate limit.

### Security — a job is authorized when it runs

- A job was authorized only when it was added. A queued, delayed, retried
  or scheduled job kept running, and billing its owner's key, after the
  key lost the grant for that device or action or was removed from the
  auth config, and its owner could no longer even cancel it. Now the
  owner's key is checked again before every run, as a synchronous call
  is. A refused run fails for good (not retried, not billed), with
  `USER_HAS_NO_DEVICE` or `SYSTEM_ERROR_UNKNOWN_USER` and never the key in
  the failure, and a refused scheduler is removed. An unreachable auth
  backend (`SYSTEM_ERROR_USERDB_NA`) is retried like any other failure. A
  revocation reaches jobs as it reaches calls: at once for sqlite, after
  `POST /reload-auth` for the file and CouchDB providers.
- The check has a deadline of 10 s: an auth backend that accepts the
  lookup and never answers fails the run `SYSTEM_ERROR_USERDB_NA`, which is
  retried, instead of holding it with no bound.

### Docs — what log-triage costs in model tokens

- [`docs/benchmarks/token-cost.md`](docs/benchmarks/token-cost.md): the same
  triage task through `claude -p`, four ways (the model chaining the leaf
  tools, one composite call, and code mode with and without output types),
  46 runs at `622438f`. Scripts in `perf/token-cost-compare.js` and
  `perf/gen-code-mode-wrappers.js`, results in
  `perf/results/2026-11-05/token/`.

### Fixed — work in flight when a module's worker ends

- **Calls and jobs a worker still owed an answer fail at once, with why.**
  Before, only a crash the supervisor restarts did this. A reload, an
  unload, a failed reload, or any crash under `--moduleSandbox off` left
  synchronous calls waiting for the 30 s `--requestTimeout`
  (`DEVICE_NOT_RESPONDING`) and running jobs active forever. Now every
  worker end answers them: `MODULE_RELOADING` when a new worker replaces
  it, `MODULE_UNLOADED` for an unload or a crash with no supervisor (the
  module stays down), `MODULE_RESTARTING` for a supervised crash, as
  before. A reply the worker posted before it handled the unload is still
  the real answer.
- **A device a worker announces once its unload has begun is not
  registered**, nor one from a worker that has ended or been replaced. It
  used to undo what the unload recorded, so the device then answered
  `DEVICE_NOT_FOUND` instead of `MODULE_UNLOADED`.
- **A direct peer channel is granted only to a callee that is still there.**
  The broker checks the caller's access asynchronously, and a callee that
  ended or began unloading meanwhile still got the channel. A port sent to
  a worker that has already exited never closes, so the caller kept a dead
  channel and every call over it waited out the peer timeout. Now such a
  callee is answered as a missing device (`MODULE_RELOADING`,
  `MODULE_UNLOADED`, ...), one replaced by a reload is granted on its new
  worker, and a caller that ended meanwhile is sent nothing.
- **A request for a module that is gone says why.** After an unload, a
  failed reload, or a crash with no supervisor, a request for one of its
  devices is `MODULE_UNLOADED`; during a reload, until its devices are
  back, `MODULE_RELOADING`, and during a supervisor restart
  `MODULE_RESTARTING` until they are back (not only until the restarted
  worker is running). `DEVICE_NOT_FOUND` is left for a device never
  hosted. The reason is given only after the caller's access check (HTTP,
  composition hops, a job's owner); a caller without access gets
  `USER_HAS_NO_DEVICE` whatever the reason. This also closes an older gap
  where a composition hop answered a missing device before checking
  access. An MCP `tools/call` for an unloaded module's tool is still an
  unknown tool: it is not listed.
- **A reload refused for an invalid version string ends the module's
  worker** under `--workerThread`, as an unload does. Before, the worker
  kept running, unreachable, its devices answered `DEVICE_NOT_FOUND`, and
  uninstall was refused `MODULE_LOADED`.
- **A queued or scheduled job waits through its module's reload** or a
  supervisor restart, up to 30 s, and runs on the new worker. If the
  module ends up unloaded or suspended, the job fails with that code and
  is not retried; if the wait runs out, it fails `MODULE_RELOADING` or
  `MODULE_RESTARTING`, which bullmq retries when `attempts > 1`. A
  synchronous call in the same gap still fails at once. A waiting job
  holds one of the job worker's 1024 concurrency slots.
- **A job's answer after its timeout is dropped.** Once a job's timeout
  (its own, or `--jobTimeout`) has failed it, an answer that still arrives
  from the worker is not billed, the completion hook does not stamp the
  job, and nothing is written over a retry's data; before, such an answer
  was billed and stamped as a completion. A retry running while the first
  attempt's handler is still going owns the job in the worker on its own:
  its progress reports are accepted after that handler returns (they were
  refused, the first return having erased the job's in-flight entry).
- **Jobs failed `MODULE_UNLOADED` or `MODULE_SUSPENDED` are not retried**,
  whatever their `attempts`: the module is gone until an operator acts.
- **A supervised module whose restarted worker crashes before its devices
  are back keeps them**: its tools stay listed while it restarts and once
  it is suspended, and after the third exit its devices answer
  `MODULE_SUSPENDED` (they answered `MODULE_RESTARTING`, with the tools
  gone).
- **A reloaded worker whose discovery does not finish within 15 s is
  unloaded** (logged as an error naming the module), in every sandbox
  mode: its devices are `MODULE_UNLOADED`, the supervisor does not restart
  it, and the worker is terminated. Before, with the sandbox off, a module
  that blocked its worker in discovery left it spinning for good.
- **A reload that reaches a worker still blocked in discovery stays a
  reload**: the old worker's 15 s bound no longer fires during the
  reload's 3 s unload window, where it turned the reload's devices
  `MODULE_UNLOADED` (and failed the jobs waiting for them for good).
- **Operator actions on one module take effect in order, the latest
  winning.** A load, reload or restart that arrives while an earlier
  reload's worker is still coming up supersedes it: that worker ends and
  the earlier caller gets `MODULE_LOAD_SUPERSEDED` (new code). An unload
  arriving then cancels the reload and leaves the module unloaded; it used
  to be refused ("unknown module") and then undone when the reload's
  worker came up. The devices stay `MODULE_RELOADING` until the new worker
  is up, so a job that comes due meanwhile waits and runs; before, the
  second reload's start terminated the first one's loading worker, which
  settled the devices to `MODULE_UNLOADED` and failed the waiting jobs for
  good.
- `countinghouse_validate_module` answers only after its throwaway worker
  and directory are gone, so a validation sent the moment another answers
  is no longer refused as busy.
- Single-thread mode is unaffected (no workers, no job processor); an
  unload there still answers `DEVICE_NOT_FOUND`.

### Changed — a composite sees an inner tool's error code only if it is a runtime code

- Superseded within this release by "a module's errors are its own" above:
  a callee module's own code now reaches the composite, and its caller, as
  the module's; a runtime code is still rebuilt from its code alone. This
  entry is kept as the step between.
- On a composition hop (`ctx.call`, `ctx.serviceClient`), an inner
  failure keeps its code up to the composite's caller only if the code is
  one of the runtime's own (`lib/error-info.en-US.json`); any other code is
  reported as a callee failure, `DEVICE_INVOKE_EXCEPTION`. Before, it
  depended on the path: over a direct peer channel (the default) any code
  passed, so an inner module could pass off an invented code as a runtime
  condition; without peer channels every code was flattened. A callee can
  still raise any runtime code, as it could as a tool of its own.

### Added — reload the auth configuration without a restart

- `POST /reload-auth` (admin key) and the authoring tool
  `countinghouse_reload_auth` re-read the auth configuration: the file
  provider re-reads and checks its file, swapping it in only if it passes
  (otherwise `AUTH_RELOAD_INVALID`, naming the entry by position, and the
  configuration in use stays); CouchDB empties its cache; sqlite already
  reads live. The answer is `{ok, entries, changed}`, never keys. A changed
  `runsModules` binding applies to modules loaded or reloaded afterwards.

### Added — `--jobTimeout`

- `--jobTimeout <seconds>` (default `3600`, `0` for none) bounds a job that
  sets no timeout of its own, so a handler that never answers cannot hold
  a job worker slot forever. A job's own `opts.timeout` wins. Either is
  capped at about 24 days (setTimeout's maximum); a larger value used to
  fail the job at once. It is applied
  when the job runs, so it also bounds jobs queued before the upgrade and
  jobs a scheduler makes from a template stored earlier. Like the other
  numeric flags, a value that is not a number of seconds falls back to the
  default.

### Security — no API key in a log line

- Two server log lines printed a tenant's raw API key: a peer channel
  closed because a grant was revoked, and every module call to
  `ctx.recordUsage`. Both now name the tenant by a short fingerprint
  (`key sha256:<first 8 hex>`), enough to tell tenants apart in a log, not
  to recover the key.

### Fixed — the repo-review example reads only the directory it is given

- **repo-scan's default root comes from the operator's device config**
  (`defaultRoot` in `<--deviceConfigPath>/repo-scan.json`). It used to climb
  five levels up from its handler's `__dirname`, which since sandbox part 2
  is virtual (`/app/handlers/scanService`), so the climb landed on `/`: a
  `repo_review` call with no `path` walked the host's filesystem (allowed
  and logged under `audit`) until the request timed out, which is why
  `examples/repo-review/verify-identity-passthrough.js` failed with "Device
  is not responding".
- **With no `path` and no configured default, the call is refused** with
  `ARGUMENTS_INVALID`, and a filesystem root is refused as `path` or as the
  default. The root check is a tripwire; confining reads is `enforce` with
  a declared fs permission.
- `npm run demo:repo-review` writes that config for the checkout (in
  `examples/repo-review/config/`, git-ignored) and passes
  `--deviceConfigPath`, so the demo still runs with no arguments. The verify
  script and `token-comparison.js` pass `path` explicitly.

### Security — review round R1

- **Request bodies are bounded.** JSON and XML bodies are limited to
  `--maxRequestBody` MB (default 8) on every route. They were 1 GB, read
  before any key was checked, so a few concurrent large posts from an
  unauthenticated client could exhaust the server's memory. An oversized
  body is answered 413. (BSON bodies, which this round first bounded and
  read only for a caller who may use the device, are no longer taken at
  all: see "Removed — BSON request bodies" above.)
- **The server binds `127.0.0.1` by default.** Without `--bindAddr` it used
  to bind the first non-internal IPv4 address. Give `--bindAddr` (for
  example `0.0.0.0`) for remote clients.
- **`--debug` without `--debugKey` starts only on a loopback address**
  (exit 2 otherwise): it accepts every request as an admin, `load_module`
  included.
- **A bare `--debugKey` (no value) refuses to start** (exit 2). It used to
  start with a key no request could match.
- **`text/plain` bodies are no longer parsed as JSON:** a cross-site
  `text/plain` POST needs no CORS preflight, so a web page could drive a
  `--debug` server. Send `application/json`.
- **Form bodies are no longer parsed** (nothing read them), for the same
  reason: a cross-site form post could feed `/load-module` its path.
- **API keys that name `Object.prototype` members no longer authenticate.**
  The file provider looked keys up in a plain object, so `constructor`,
  `__proto__`, `toString` and the like authenticated as a tenant with no
  devices; the CouchDB provider's cache had the same flaw. The environment
  key and `--debugKey` are compared in constant time.
- **The main thread checks a worker's Redis command name.** Module code can
  post a `rediscommand` message itself, and the main thread called whatever
  op it named on the shared client, so an op such as `constructor` or
  `__proto__` could replace or poison that client for every module. Ops
  outside Redis's command list are now refused.
- **`countinghouse_validate_module` runs the module sandboxed.** It requires
  the module's code to resolve the handler map, and ran it in a child
  process with the server's whole environment (API keys included) and no
  sandbox, even under `enforce` and `--hardened`. Under `audit` and
  `enforce` it now runs in a module worker set up as a load of that module
  would be, given no main-thread services and discarded afterwards, at
  most two at a time; under `off` and single-thread mode, in a child with a
  clean environment. The result describes the module; it is not a check a
  hostile module cannot fool.
- **A direct peer channel serves only the devices granted on it.** The
  broker checks one (key, device) per grant, but the callee served any
  device its worker hosts, and module code can post on its own end of a
  channel. Now the callee keeps the set the broker granted (a later grant
  reaches it before the caller is told), and refuses any other device with
  `PEER_NOT_GRANTED`.
- **A module reaches only the jobs it is running.** `CHUtil.jobInfo` and
  `CHUtil.jobProgress` took any job id, and the main thread answered with
  full internal access, so a module could read every tenant's jobs, their
  API keys included, and change their progress. A worker now reads and
  updates only the jobs it is executing, and the job it gets back carries
  neither the creator's API key nor the queue's options.
- **Repeatable job schedulers are per owner.** A scheduler's id was the
  caller's raw `opts.name` in one shared queue, and bullmq replaces a
  scheduler on upsert, so another tenant posting the same name took over
  the first tenant's scheduler (its later runs owned and billed to the
  second). Ids are now scoped to a hash of the owner's key, and an owner
  removes its own scheduler (removing one used to require an admin key).
  Schedulers created before 8.0.0 keep their bare-name ids and keep
  running; an admin removes them by name.
- **Browser origins are checked.** Every route refuses (403) a request whose
  `Origin` is not in `--allowedOrigins` (none by default), as MCP's
  Streamable HTTP transport requires for `/mcp`; and under `--debug` without
  `--debugKey`, a request whose `Host` is not this loopback server is
  refused, which stops DNS rebinding. CORS headers are sent only for
  `--allowedOrigins`; every origin used to be allowed.

### Changed — MCP results conform to their advertised schemas (breaking for MCP clients)

- **`structuredContent` is the tool's output itself.** It used to be the
  handler's `{output: …}`, one level above the advertised `outputSchema`, so
  the official MCP SDK client rejected every module tool with `-32602
  Structured content does not match the tool's output schema` (Claude Code
  does not validate, which is why it never showed). The text block is the
  same object serialized. A synchronous call is shaped with the output
  schema in effect when it started, even if the module reloads before it
  answers. tasks/result follows the module as loaded when it is read: a completed task is stamped with a hash of the output schema its
  result was produced under, and goes text only once the advertised schema
  is a different one (even if the old result would validate against it). No
  module schema is compiled on the main thread for it.
- **Tools without a declared output schema advertise none** and return text
  only. The bundled modules all declare one; their `tools/list` is
  unchanged.
- **Error codes are in `_meta["countinghouse/code"]`**, and error results
  carry no `structuredContent`, because clients validate it against the
  output schema even on errors.
- **`countinghouse_call_tool` advertises no output schema.**
- **`countinghouse_check_balance` returns `{userName, balance}`**, no longer
  the caller's raw API key, which reached model context and logs. A user
  name equal to the key (the file provider's fallback for an entry without
  `userName`) is returned as `null`; under `--debug` it is `debug`.
- ctx.call and HTTP `invoke-action` keep `{output: …}`.
- **The composite examples' internal keys differ from their user names.**
  In `examples/log-triage/auth.json` and `examples/repo-review/auth.json`
  the internal identity's key was its user name, which every bill prints as
  `authorizedAs`, so every caller received a working key (log-triage's reads
  unmasked logs). The keys are now `…-internal-demo-key-not-secret`; the
  user names, `runsModules` and handlers are unchanged.
- **The file auth provider warns at startup** about an entry whose key equals
  its `userName`, or that has no `userName` (the key is then used as the user
  name). It names the entry by position, never prints a key, and starts
  anyway.
- New contract test `test/mcp-contract/03-sdk-client-conformance.js` drives
  `@modelcontextprotocol/sdk` 1.32.2 (exact-pinned devDependency) against
  every bundled and example module; `04-output-shape-after-reload.js` covers
  a reload that changes a schema.

### Changed — 8.0.0 platform

- **Node 22.16 or later is required** (the first 22 with
  `module.registerHooks`). Startup exits with status 2 on an older Node.
  Below 24.15 `module.registerHooks` does not hook `require.resolve` or
  `createRequire().resolve`, so a compatibility shim (`lib/resolve-shim.js`)
  routes them through the sandbox's hooks as 24.15 does; multi-tenant hosting
  of third-party modules should run 24.15 or later, where Node's own hook
  covers it. The floor rises to 24 when Node 22 reaches end of life, on
  2027-04-30. Under enforce, `require.resolve.paths()` from module code no
  longer lists Node's global lookup directory, a host path, on any version.
- **`--workerThread` is on by default.** Pass `--no-workerThread` (or
  `--workerThread false`) for single-thread mode, now meant only for
  debugging modules; startup logs a warning saying so. Worker mode also
  starts, by default, what it always started:
  - the BullMQ job worker on Redis, so the job routes (`POST /add-job`,
    `/get-job`, `/get-job-history`, `/remove-job`) and MCP task-augmented
    `tools/call` are available on a plain start, where they used to refuse;
    pass `--no-workerThread` if you do not want them;
  - modules in worker threads, so direct peer channels are used;
  - the module sandbox in its default `audit` mode (see below).
- **A load must use the module's package.json name** (`MODULE_NAME_MISMATCH`
  otherwise), in every mode, single-thread included; `POST /load-module`
  may omit `name` and then uses it. The module sandbox's policy is looked
  up by that name. Before upgrading, check registry entries, `load_module`
  calls and composite `runsModules` bindings for names that differ from the
  module's package.json. A module that fails to load at startup is now
  logged with the reason.
- **The job worker needs Redis 5.0 or later** (BullMQ; 6.2 recommended). On
  an older Redis, which 7.x ran on as long as jobs were not used, a plain
  start now logs BullMQ's version error and jobs do not run.
- `UV_THREADPOOL_SIZE` defaults to 16 (set it yourself to override).
- **Every module now needs a writable `--moduleDataPath`**, in every mode:
  the default is `$HOME/.countinghouse/module_data`, so where `$HOME` is
  read-only (systemd `ProtectHome` or `ProtectSystem=strict`, a read-only
  container root) set `--moduleDataPath` to a writable directory before
  upgrading, or modules fail to load with `cannot create the module data
  directory`.
- **Modules see their own directory as `/app`**, in every mode under
  `--workerThread`: `__dirname`, `__filename`, `require.resolve`,
  `import.meta`, stack traces, `process.cwd()` (`/app`) and `os.tmpdir()`
  (`/tmp`). A module that builds paths from `__dirname` keeps working; one
  that logs or compares host paths sees `/app/...` instead.
- **countinghouse must not be installed under `/app`** under
  `--workerThread`: startup exits with status 2 if its real install path is
  there, because modules see their own files at `/app` and Node keys loaded
  code by path. Install it elsewhere (for example `/opt/countinghouse`) or
  run with `--no-workerThread`. Modules and data under `/app` are fine.
- A module's device config (`--deviceConfigPath`) is read by the main
  thread and handed to the worker.
- HTTP/2 `respondWithFile` is not available to modules (see Known issues).
- Anything a module left in `/tmp` is gone after a restart.

### Removed — the CDIF-era Docker image

- **`docker/countinghouse/` is gone.** Its Dockerfile built a CDIF image
  (Ubuntu 16.04, Node 12, countinghouse 3.0.21 with code-server) and does not
  run this release: it predates the Node 24.15 floor, and under the new
  `127.0.0.1` default bind nothing outside the container could reach the
  server. It is retired for now rather than updated. A container for 8.x
  must pass `--bindAddr 0.0.0.0`.

### Added — module sandbox, part 2

- **File access from module workers goes through the main thread**, in every
  `--moduleSandbox` mode under `--workerThread`: `fs` is patched before any
  module code loads, and a per-worker broker answers every call. Each module
  gets private `/data` and `/tmp` directories under the new
  **`--moduleDataPath`** (default `$HOME/.countinghouse/module_data`); `/tmp`
  is the module's own, no longer the host's. Under `enforce`, paths outside
  the namespace are `ENOENT`, `/app` and read-only declared paths are
  `EROFS`, and the link rules apply in every mode.
- **The loader is bounded**: from the moment a worker is set up, the loader
  and countinghouse's own worker code reach only the module's directory and
  countinghouse's code (`lib/`, `node_modules/`, `package.json`,
  `spec/schema.json`); `module.parent.require`, `require.cache[...].require`,
  `Module._load` and similar routes cannot read anything else. Refused under
  `enforce`, logged under `audit`.
- **Other routes to files and descriptors**, refused under `enforce` and
  logged under `audit`: adopting a descriptor or handle
  (`new net.Socket({fd})`, `server.listen({fd})` or `listen(handle)` on any
  `net`, `http`, `https`, `http2` or `tls` server, `dgram` `bind({fd})`,
  `tty` streams, HTTP/2 `respondWithFD`), diagnostic report writes, the
  compile cache, and source maps. `repl` and `trace_events` leave the
  built-in allowlist. `process.loadEnvFile` reads through the broker, in
  every mode.

- **A disk quota for each module's `/data` and `/tmp`** (one pool):
  `diskMb` (default 1024) and `diskEntries` (default 100000), declared in
  the module's `limits` and narrowed by `--modulePolicy` like the other
  limits. Under `enforce` a write past it is `ENOSPC`; under `audit` it is
  allowed and logged at 75 % and 100 %; under `off` it is not counted.
- **`/tmp` is emptied whenever a module's worker starts**, never through a
  link. Under `enforce`, a module whose data holds a symlink with an
  absolute target, or a hard link whose other name is outside its data,
  does not start until the operator removes it (the log names the entries
  and says how). Restarts, reloads and uninstalls of one module are
  serialised, and a new worker starts only once the old one's file
  operations have finished (at most 35 s).
- **`POST /uninstall-module {name, keepData}`** (admin key) deletes a
  module's data and its registry entry, never its code. It is refused while
  the module is loaded, restarting or suspended (`MODULE_LOADED`); unload it
  first.

### Known issues — 8.0.0

- HTTP/2 `respondWithFile` is not available to modules
  (`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`): it hands the file's descriptor to
  native code, which cannot read a brokered one. Read the file with `fs` and
  stream it yourself.
- The `__filename` and stack frames of a CommonJS file that an ES module
  imports directly show its host path, not `/app/...` (a Node 24 limit);
  what that file requires is virtual again.
- `--hardened` does not support pnpm installs of countinghouse: Node's
  permission model refuses a granted symlink when another grant extends its
  name (`redis` beside `redis-commands`), a form of
  [nodejs/node#66812](https://github.com/nodejs/node/issues/66812), and
  Node's own module loader resolves pnpm's links. npm installs work, and
  pnpm installs work without `--hardened`.
- From Node 24.22 that bug also refuses a synchronous `realpath` of such a
  directory. `--hardened` resolves countinghouse's own granted directories
  before relaunching, so the server starts; any other granted directory Node
  would refuse (an overlap among the paths you configured) stops startup
  with status 2 and a message naming the paths.

### Added — module sandbox, part 1

- **`--moduleSandbox off|audit|enforce`** (default `audit` under
  `--workerThread`, `off` otherwise). In each module's worker: no native
  code, no process controls, `require` limited to built-ins and the module's
  own directory, built-ins limited to an allowlist (no `child_process`,
  `cluster`, `worker_threads`, `inspector`, `wasi`, `v8`, `node:sqlite`,
  `node:test`, or anything newer than Node 24.21), no OpenSSL engines. `audit` logs violations; `enforce` blocks them.
- **Declared permissions** (`countinghouse.permissions` in a module's
  `package.json`) narrowed by an operator **`--modulePolicy`** file. `env`
  and limits apply now; `fs` and `net` take effect with parts 2 and 3.
  Targets of `CHUtil.request` and `CHUtil.createSOAPClient` are checked
  against the effective `net` entries: under `audit` a disallowed target is
  logged and the request goes ahead; only `enforce` refuses it, and then
  `CHUtil.request` accepts only an allowlist of options.
- **Resource limits**: JS heap, memory outside the heap, a blocked event
  loop (`heapMb`, `externalMb`, `maxBlockMs`), and a worker message rate
  (`--moduleMessageRate`).
- **`--hardened`**: re-launches under Node's permission
  model; every module must live under `--modulePath`.
- `countinghouse-validate` reports dependencies outside the module, native
  code, and (as warnings) install scripts.
- A `sandbox` status key on `POST /get-module-device-list`, and the error
  codes `MODULE_SANDBOX_REFUSED`, `MODULE_RESTARTING`, `MODULE_SUSPENDED`,
  `RATE_LIMITED` and `MODULE_PATH_OUTSIDE_ROOT`.
- Known gaps, documented in `docs/security-model.md`: module code can still
  reach countinghouse's loaded modules through `require.cache`,
  `createRequire`, and a `vm.Script` with dynamic `import()`; it can send
  the main thread any worker message, so the main thread trusts the caller
  and billing key a cross-module call states (as before), and bounds those
  messages on its own side; `fs` and network are not yet brokered, so `CHUtil.request`'s
  host check is not a network boundary, and a module can read files the
  process can read, `/proc/self/environ` included, unless `--hardened` is
  on; `--hardened` follows symlinks and needs `--allow-addons` for SQLite
  auth. This is a strong barrier, not a hard boundary against code written
  to defeat it.

### Changed — what the default `audit` mode does to existing modules

These apply under `--workerThread` unless
`--moduleSandbox off` is given.

- **A module worker's `process.env` holds only the variables the module
  declares** (`countinghouse.permissions.env`), with values from the policy
  file or the server's environment. A module that read other variables, or
  relied on `NODE_PATH`, sees them unset. This keeps secrets out of
  `process.env`, not out of reach: see the known gaps above.
- **Resource limits can end a worker**: over 256 MB of JS heap or of
  external memory, or an event loop blocked for 10 s, by default (the
  module may ask for less; the operator's policy sets the ceiling). More
  than 2000 messages a second to the main thread are refused with
  `RATE_LIMITED`.
- **A module whose worker ends now restarts**: after 1 s, then 2 s,
  and suspended on the 3rd exit within 10 minutes. Calls
  meanwhile get `MODULE_RESTARTING` or `MODULE_SUSPENDED` and the tools stay
  listed. `--moduleSandbox off` keeps the old behaviour, where a crashed
  module stays down. Uncaught exceptions are still caught inside the worker
  and do not end it.
- **Violations are logged**, once per module, rule and target, and each
  module's effective permissions are logged when its worker starts.

### Fixed — a worker that ends while loading

- **A load fails when the module's worker ends before the module has
  loaded**, with the exit reason, instead of never answering. This applies
  under `--moduleSandbox off` too.

### Fixed — a reload runs the module's current code

- **Under `--workerThread`, reloading a module restarts it in a new worker.**
  Loading an already-loaded module (`POST /load-module`,
  `countinghouse_load_module`) used to re-evaluate it inside the same worker,
  where everything its files `require()`d still came from that worker's
  require cache: after editing a helper and reloading, the handler was new
  and the helper was old. A new worker starts with an empty cache, fresh
  globals, and none of the old code's timers or sockets.
- **`POST /reload-module` no longer runs module code in the main thread**
  under `--workerThread`; it restarts the module's worker too.
- **Single-thread mode:** a reload drops the module directory's files from
  the require cache first, so it also runs the current code.
- **Unloading waits for the worker's acknowledgement** instead of a fixed 3
  seconds, which remains the upper bound for a worker that never answers.

### Changed — `CHUtil.loadFile` is a plain `require()`

- **The `rewire` dependency is removed.** `CHUtil.loadFile(path)` now
  returns the same object on repeated calls instead of compiling a new copy
  each time. Existing calls need no change.
- **Release-mode console silencing covers the whole worker.** Without
  `--debug`, module console output was dropped per file by rewire, so a
  module's dependencies kept printing; now the worker's `console` is
  silenced before any module code loads. In single-thread mode module
  console output is no longer silenced, since that mode is for local
  development.
- Test: `test/module-loading/12-reload-fresh-code.js`.

### Docs — every performance number re-measured on 2 vCPUs

- All benchmark figures in `docs/direct-peer-channels.md`,
  `docs/log-triage-performance.md`, both posts under `docs/`, `README.md` and
  `examples/log-triage/README.md` were re-measured on 2026-10-26 on a 2-vCPU
  machine (Node v24.21.0, module sandbox `audit`), three independent runs per
  script. Raw output is in `perf/results/2026-10-26/`; the replaced tables
  are kept under "Retired numbers" in `docs/direct-peer-channels.md`.
- `examples/repo-review/token-comparison.js` runs again (it had failed since
  composition binding started requiring a `runsModules` identity, which its
  `--debug` server lacked; it now loads the demo's `auth.json`). Re-run on
  2026-10-26: 6.08 MB against 10.7 KB, 579× (previously 470×; the repository
  it scans has grown).
- log-triage's in-process baseline now schedules the handlers the way the
  composite does, each file's read and redact chain concurrently; it had run
  them one file after another, which on two CPUs made it run high. With it,
  re-measured on 2026-10-27 (`perf/results/2026-10-27/`), the runtime is most
  of the call for small inputs, 65% at 100 lines per file on the direct path,
  as on one vCPU. A 2026-10-26 docs update that said the opposite is
  withdrawn.
- `perf/`: the four benchmark scripts take `--runs N`, report each cell as
  the median and range across fresh-process runs, count a difference only
  when the ranges do not overlap, and print each table's noise floor and the
  module sandbox mode it ran under.
- Test fixture: `test/fixtures/sandbox-native/build/Release/fake.node` is now
  committed; `build/` in `.gitignore` had kept it out, so sandbox 04 failed on
  a clean checkout.

## 7.1.2

### Security — `package-info` is rate limited

- **`GET /devices/:deviceID/package-info` now enforces `--apiKeyRateLimit`.**
  The 7.0.0 read-path work gated `/balance`, `tasks/*` and the job routes and
  left this one out; `docs/cross-cutting-matrix.md` recorded the cell as
  empty. It shares the per-apiKey budget the other reads and tool calls draw
  on, and a denial answers HTTP **429** with `code: RATE_LIMIT_EXCEEDED`.
- **No change unless `--apiKeyRateLimit` is set.** The limiter still fails
  open, as at every other call site.
- Test: `test/auth/15-read-path-rate-limits.js`.

## 7.1.1

Two leftovers from the PM2 era are removed, and the log-triage example gets
a performance report.

**If a supervisor waits for this server's `ready` process message, read
"Removed" before upgrading**: that message is gone, and the
`countinghouse ready` log line added in 7.1.0 is what to wait for. By this
file's own definition a removed CLI flag is a breaking change. It ships as a
patch because `--withPM2` was never documented, a command line that still
passes it starts unchanged, and nothing in the project consumed what it
produced; the same goes for the IPC listener removed with it.

### Removed

- **`--withPM2`.** The flag dated from when this server ran under PM2 as
  CDIF. It made the server send its parent process a `ready` message at
  startup and a heap-statistics message every ten seconds; nothing in the
  project reads either. Both are gone, with the collection that fed the
  second (a ten-second timer per worker under `--apiMonitor`). The flag was
  never in the CLI reference. A command line that still passes it starts as
  before, since unknown flags are ignored, but **a supervisor waiting for
  the `ready` message will no longer receive one**: wait for the
  `countinghouse ready` log line instead.
- **Module control over the parent-process IPC channel.** `lib/monitor.js`
  listened for messages from the process that started the server and
  loaded, unloaded or restarted a module on request. It was another PM2-era
  path, never gated by `--withPM2`, never documented, and absent from
  `docs/cross-cutting-matrix.md`. Use the admin-gated HTTP module-lifecycle
  routes or `countinghouse_load_module`.

### Added

- `docs/log-triage-performance.md` and `perf/log-triage-perf.js` — how the
  log-triage composite's latency follows its input on both hop paths, what
  the runtime adds over the same work done in one process, and one composite
  call against the same hops made by a client. Measured on a one-CPU VM and
  framed accordingly.

### Tests

- No fixed startup wait of four seconds or more remains in the suite or the
  example scripts. The waits after a run-time module load now follow the
  ready line too, and the cluster-mode tests wait on it in place of the
  removed `ready` message.

## 7.1.0

A second composite example, direct peer channels as the default hop path,
and two billing fixes found while building the example.

**One change alters what an unchanged command line does:** module-to-module
hops now take the direct path, which checks authorization when a channel
opens instead of on every hop. Read "Changed" below before upgrading;
`--no-directPeerChannels` keeps the 7.0.0 behaviour. Operators who run
composites should also read "Fixed": both bugs were present in 7.0.0.

### Added

- `examples/log-triage` — a second composite example, whose bill follows its
  input. It triages a directory of logs with one `list` hop, a concurrent
  read-then-redact chain per file and one `cluster` hop: `2N + 2` metered hops
  for `N` files, capped by the caller's `maxFiles`. `npm run demo:log-triage`
  starts it; `examples/log-triage/verify-cost-bound.js` asserts the bill on
  both hop paths, and the suite runs that script.

- **The server logs `countinghouse ready` when it can serve.** The line is
  written once every preloaded module is discovered and every composing
  module's verdict has been delivered to its worker, which is the point from
  which `ctx.call` stops answering `CTX_CALL_NOT_READY`; it is written again
  after each later discovery pass, such as a module loaded at run time. "all
  module discovered" is logged earlier and was never that signal. A deploy
  script can wait on the new line; the test suite and the example verify
  scripts now do, in place of fixed startup sleeps.

### Changed — direct peer channels are the default

- **Module-to-module hops now go worker-to-worker directly unless
  `--no-directPeerChannels` is passed.** `--directPeerChannels` was opt-in
  through 7.0.0; it is still accepted and now changes nothing. An unchanged
  command line therefore takes a different hop path after upgrading.
  `ServiceClient.invoke()` and `ctx.call` keep the same signature, error
  shape and timeout behaviour, and billing is identical on both paths, but
  two things differ and an operator should choose knowingly:
  - **Authorization between modules is checked when a channel opens, not on
    every hop**, and a channel is good for every device its callee worker
    hosts. A grant revoked while the server runs (possible with the sqlite
    and CouchDB AuthProviders, not with the default file one) closes the
    channel on the broker's next re-check, every
    `--peerChannelAuthRecheckSeconds` (new, 5 by default; `0` turns it off),
    so a revoked module identity can keep reaching a device for up to that
    long. On the main-thread-routed path it applies to the next hop.
  - **Module code can receive four more error codes:** `PEER_GONE`,
    `PEER_CHANNEL_TIMEOUT`, `PEER_SELF_TARGET`, `PEER_NO_HANDLER`.

  Pass `--no-directPeerChannels` to keep the 7.0.0 behaviour. See
  `docs/direct-peer-channels.md`, "What the default means for an operator".

### Fixed — two ways a composite's hops were billed wrongly

Both were found by running `ctx.call` hops concurrently, which no composite in
the tree did.

- **Overlapping charges overwrote each other.** `recordCall` read the balance
  and wrote it back as two Redis round trips, so calls that overlapped all
  read the same balance and all wrote the same result: ten concurrent hops at
  cost 1 moved the caller's balance by 2. The same race let a free-call quota
  of 5 serve 20 overlapping calls. The deduction is now a single atomic step.
  This applied to every charge on one key, not only to hops — any two calls
  metered at the same moment could lose one.
- **`--directPeerChannels` billed the composing module, not the caller.** The
  peer-invoke message was built without the billing identity, so the callee
  fell back to the identity the channel was granted under. Hops made through
  `ctx.call` or `ctx.serviceClient` were charged to the module's own identity
  and the caller paid only for the outer call. The default, main-thread-routed
  path was not affected.

An operator who ran composites with `--directPeerChannels` will find those
hops on the module identity's balance rather than on callers'.

## 7.0.0

The "deployable and defensible" release. It closes the last open item from
the pre-release security audit, removes the entry paths inherited from the
2015 IoT device gateway this project grew out of, and settles what
countinghouse actually is.

Most of it is subtraction. Four HTTP entry paths and a whole OAuth subsystem
are gone, and **every one of them was already broken** — each called a method
that was never defined, or sat behind a flag hardcoded to `false`. The
breaking changes to the HTTP surface therefore remove almost no working
behavior; what they remove is the appearance of it. Two guards now keep that
from recurring: a route inventory that fails the suite until a new entry path
is declared, and an error log where an unresolvable tool schema used to be
downgraded in silence.

**Not in this release, and originally planned for it:** real payment
settlement, and a second composite example. The 7.0.0 scope was first drawn
around six items; four are here. Settlement lands on the module format and
the auth config, both inside this file's definition of the public surface, so
it is expected to need its own major. That is a deliberate re-scope, not an
oversight — the alternative was holding these security fixes behind an
open-ended payments design.

### Security — the authenticated read paths are now rate limited

- **`GET /balance`, the `countinghouse_check_balance` MCP tool, and
  `tasks/get` / `tasks/result` / `tasks/list` / `tasks/cancel` now enforce
  `--apiKeyRateLimit`.** All five were authenticated but unlimited: each was
  one Redis round trip that an authenticated caller could poll as fast as it
  liked. This closes the last open item from the pre-release audit's security
  findings.
- **`POST /devices/:deviceID/add-job` is now limited too, closing a real
  bypass.** MCP task creation is deliberately limited at creation time
  (unbounded queue growth being the resource protected), but `add-job`
  creates the same jobs over HTTP and was not limited at all — so the MCP
  limit could be sidestepped by choosing the other door. The three HTTP job
  *read* routes (`get-job`, `get-job-history`, `remove-job`) are gated as
  well; `docs/cross-cutting-matrix.md` had asserted a limit for all four that
  the route stack never actually applied.
- **Reads share the existing per-apiKey budget** rather than getting a flag
  of their own. A client that polls `tasks/get` while a task runs draws down
  the same allowance its tool calls use. No new CLI flag.
- **New error code `RATE_LIMIT_EXCEEDED`** (both locales). HTTP denials
  answer **429**, not the 500 the pre-existing limiters produce via
  `lib/session.js`; `invoke-action`'s existing 500 is unchanged. MCP denials
  keep each surface's existing shape — a tool error for
  `countinghouse_check_balance`, a JSON-RPC error for `tasks/*`.
- **Unchanged: the limiter still fails open** — flag unset, no metering
  provider, unresolved key, or Redis down all pass the request through, as
  every pre-existing rate-limit call site already did.
- Not covered, deliberately: both direct-peer-channel paths (unchanged
  decision) and `tools/list`.
- Test: `test/auth/15-read-path-rate-limits.js`.
### Fixed — an unresolvable tool schema is no longer a silent downgrade

- **A declared schema pointer that fails to resolve is now logged at error
  level**, naming the tool, which schema (input vs output), the pointer, the
  concrete reason, and the consequence. `resolveSchemas`
  (`lib/mcp/tool-registry.js`) previously dropped the error on both branches
  and advertised `{type: 'object', properties: {}}` — "any object is fine" —
  in place of the real schema, so a client would send what that permits and
  the call would then fail server-side in `validateActionCall`, with nothing
  upstream to explain it. New error code `TOOL_SCHEMA_RESOLVE_FAIL`.
- **Behavior is otherwise unchanged**: the tool is still advertised, still
  with the permissive default schema. Omitting it instead would move the
  `tools/list` surface, and is deliberately out of scope here.
- Worth knowing if you relied on `--debug` to surface this: there was an
  incidental error log on this path from `lib/session.js`, but it fires only
  under `--debug` and names neither the tool nor which schema. A normal
  (non-`--debug`) run produced **no** error records at all for a dangling
  pointer.
- "No schema declared" stays silent — that is legitimate and common.
- Test: `test/module-loading/10-schema-pointer-not-silent.js`.

### Removed — the IoT-era HTTP surface

- **The dead entry paths are gone**: `/devices/:deviceID/connect` and
  `/disconnect` (both called a `CdifInterface` method that was never
  defined, so every POST threw `TypeError`), `/discover` and
  `/stop-discover` (mounted only under `allowDiscover`, which
  `cli-options.js` hardcoded to `false`), and
  `/devices/:deviceID/presentation` (dead twice over — nothing emitted the
  event that mounts it, and the mount handler called an undefined method).
  Breaking on paper; no behavior change in fact.
- **The vestigial flag-gated surface is gone**, and this one *is* a
  behavior change: the OpenStack simulation (`--simOpenStackAPI`) and
  `/load-profile` (`--loadProfile`), together with both flags. The
  OpenStack routes were mounted with **no authentication at all** and
  hardcoded a single 2015 vendor target; `/load-profile` was the only
  reader of the `loadLevel` counter, which goes with it. **Unknown flags
  are ignored**, so a startup script still passing either one boots
  normally and simply gets no route.
- **`device_access_token` plumbing removed.** `ensureDeviceState` took the
  token and never read it, `lib/device-auth.js` was imported by nothing,
  and `/connect` — which would have issued one — is removed above. A
  client still sending the field is unaffected: it was already ignored.
- **Error codes removed** (both locales): `PRESENTATION_NOT_SUPPORTED`,
  `GET_DEVICE_ROOTURL_FAIL`, `PARSE_DEVICE_ROOTURL_FAIL`.
- **Capability genuinely lost:** the OpenStack-shaped simulation shim.
  Nothing else here worked.
- **Not removed, deliberately:** `/devices/:deviceID/package-info`,
  `/download-package`, `/verify-module` and `/get-module-device-list`.
  They are untested and undocumented, but they are also the only existing
  bones of the publish/listing story, so they wait on that design rather
  than being pre-decided here.
- **New guard:** `test/module-loading/11-route-inventory.js` diffs the
  mounted routes against `test/fixtures/route-inventory.json`, so a new
  entry path fails the suite until it is declared and given its
  cross-cutting-matrix row.
- **The `start-allow-discover` npm script is gone**, along with the
  `--allowDiscover` flag it passed — the flag was removed earlier in this
  section, leaving the script to boot an ordinary server under a name that
  promised discovery it no longer performed.
- **`devicePresentation` is gone from the device spec schema.** Its only
  reader, `CHDevice.prototype.getDeviceRootUrl`, was deleted with the dead
  entry paths above; the field was already inert — the route that would
  have reached it never worked, so nothing read it.
- Tests: `test/auth/16-removed-iot-routes.js`,
  `test/module-loading/11-route-inventory.js`.

### Removed — the dead device-callback entry path

- **`/callbacks/:deviceID/*` is gone**, together with
  `CdifInterface.invokeDeviceCallbacks`, `DeviceManager.onInvokeDeviceCallback`,
  `CHDevice.invokeDeviceCallback`, the `invoke-device-callback` worker message,
  and the `DEVICE_CALLBACK_NOT_AVAILABLE` / `DEVICE_INVOKE_CALLBACK_FAIL` error
  codes. This is a breaking change to the HTTP surface and to `CHDevice`, which
  is why it lands in a major — but nothing functional is lost. The chain ended
  at `this._deviceCallbackHandler`, **a property nothing in the repo ever
  assigned**, so every request that reached the route came back
  `DEVICE_CALLBACK_NOT_AVAILABLE`. It was dead code in the same sense as the
  event subsystem removed in 5.0.0: the front door worked, the delivery never
  did.
- The route was also mounted with no authentication at all ("callback don't do
  user auth"), reachable whenever the server was. It was flagged in the
  pre-release audit as needing review before any public deployment; the review
  concluded there was nothing there to secure.
- A CDIF-era inbound webhook has no MCP equivalent, and since 5.0.0 removed
  event delivery there is no path from an inbound request to a connected
  client. Reinstating inbound webhooks means supplying both halves.
- Test: `test/auth/14-removed-callback-routes.js`.

### Removed — the OAuth device path

- **`/callback_url` is gone**, together with `lib/oauth/`, the `oauth` npm
  dependency, `CHDevice.setOAuthAccessToken`, `CHDevice.oauthTokenValidate`,
  the `oauth_version` branch in `DeviceManager.onDeviceOnline`, and the
  `CANNOT_SET_OAUTH_ACCESS_TOKEN_INVALID_INTERFACE` /
  `OAUTH_ACCESS_TOKEN_NOT_AVAILABLE` error codes. Nothing regresses, because
  none of it was reachable: `lib/routes/oauth-callback.js` called
  `cdifInterface.setDeviceOAuthAccessToken(...)`, **a method never defined on
  `CdifInterface`**, so every GET threw `TypeError` and answered 500. It also
  read `req.session`, which only `routes/user.js` and `routes/admin-only.js`
  ever set, and neither was mounted on that path. Nothing outside
  `lib/oauth/oauth.js` itself ever set `oauth_version`, and
  `oauthTokenValidate` had no callers at all.
- **What this does remove is a module's ability to hold a third-party API's
  OAuth token.** MCP's authorization framework covers client→server — which is
  what AuthProvider and `X-CH-Key` already do — and deliberately leaves
  server→third-party credentials to the implementation. That gap is now
  unfilled rather than filled-but-broken, and wants its own design when a
  module actually needs it.
- A module's *own* redirect flow is untouched: `connectionState:
  'redirecting'` is driven by a module's `_connect` returning a `redirectObj`
  and never depended on any of the above.

### Changed — countinghouse is a runtime, not a marketplace

- **The project description is corrected** in `server.json` and
  `package.json`. It claimed to be a "monetization/marketplace backend";
  it is a multi-tenant runtime for MCP tools with metering and per-key
  access control. The marketplace half never existed in this repo.
- **Modules are distributed over npm**, to whichever npm-compatible
  registry an operator configures. countinghouse builds no publish,
  storage or browse machinery: `npm publish` is the publish story, and
  the operator installs with the tooling they already have. **The runtime
  never fetches code over the network.**
- **Removed with no replacement**: `POST /verify-module` and its tarball
  verifier (superseded by `countinghouse_validate_module`, which runs in a
  child process, cross-checks the handler map, and reports every problem);
  `GET /devices/:deviceID/download-package` and its chain (npm serves
  packages now); and `--regUrl`, the old private registry default. Six
  error codes and two dependencies (`tar`, `npm-registry-client`) went with
  them. (The 2015 CouchDB publish script needed no removal — `example/` has
  been untracked since 182db48.)
- **Kept**: `/get-module-device-list` and `/devices/:deviceID/package-info`,
  which now have tests and cross-cutting-matrix rows for the first time.
- **`USER_HAS_NO_DEVICE`'s message no longer sends users to a marketplace
  that doesn't exist.** It now says the apiKey lacks access and points at
  the operator's auth config, the last user-visible instance of the claim
  this section fixes.
- **Consequence for payments**: settlement is between an operator and
  their own users. Module authors are not paid through countinghouse, and
  there is no revenue share, payout or escrow.
- Background and the full reasoning:
  `docs/superpowers/specs/2026-09-04-marketplace-backend-design.md`.

## 6.1.0

Two new subsystems, both additive: a toolchain for authoring modules, and an
API for modules to call each other by name. `api.json`, `schema.json` and the
MCP contract are unchanged — `tools/list` remains byte-identical to the golden
sample, asserted on every commit.

### Added — composition: modules call each other by name

- **`ctx.call(address, input, opts)`**. A handler reaches another module as
  `<module>/<service>.<action>` — `repo-scan/scanService.scan` — instead of a
  pasted deviceID UUID, a service URN and a hand-built client. `opts.detail`
  returns `{data, platformMetering}` where the plain form returns `data`.
- **`countinghouse.calls` in `package.json`** declares every address a module
  is allowed to call. An address outside the declared set is refused.
- **`runsModules` in the auth config** binds the identity a module's hops are
  *authorized* as. Which identity a module runs as is the operator's decision,
  not the author's, so the same module can be deployed twice under two
  identities. Both auth backends implement it (`identityForModule` on the file
  and sqlite providers).
- **Everything is verified at load time, not at first call.** Every declared
  address is resolved against the target's real spec, the identity is bound, a
  duplicate binding is refused, and the bound identity's grant to each target
  is checked. A typo fails the module at startup with a message naming the
  module, the address and the file to fix.
- Authorization and billing stay two different identities: a hop is authorized
  as the bound identity and billed to `ctx.caller`, the real outer caller, so
  per-hop cost lands on whoever made the outer call.
- `ctx.serviceClient` remains the escape hatch for a per-call identity override
  or a module that legitimately needs two identities.

### Added — the module-authoring toolchain

- **`--authoringTools`** (default off) exposes four MCP tools behind a second,
  independent admin-key gate: `countinghouse_validate_plan`,
  `countinghouse_validate_module`, `countinghouse_load_module` and
  `countinghouse_call_tool`. Default-off matters because `load_module` plus
  `call_tool` is arbitrary code execution with a friendly name. With the flag
  off the tools are byte-identical to tools that do not exist — same envelope,
  same error code, produced by the same line of code as a genuinely unknown
  tool.
- **`countinghouse-validate`**, a new bin: the same validation oracle from a
  shell, no server required. `--json` emits a machine-readable result.
- `countinghouse_validate_module` runs the module under test in a **spawned
  child process**, so a crash or a `process.exit()` in caller-supplied code
  kills the child rather than the gateway, and a re-validated module is never
  served from a stale `require` cache.
- The `countinghouse-module` skill ships in-repo (`.claude/skills/`), so
  pointing a coding agent at a clone is enough.

### Fixed

- **`ctx.call` refusals now carry typed error codes** — `CTX_CALL_NOT_READY`,
  `CTX_CALL_UNBOUND`, `CTX_CALL_UNDECLARED`, `CTX_CALL_BAD_ADDRESS`,
  `CTX_CALL_UNRESOLVED` — reaching an MCP client in `structuredContent.code`.
  They previously collapsed into the generic `DEVICE_INVOKE_EXCEPTION`, making
  a misconfigured chain indistinguishable from a callee that genuinely crashed.
- **The startup window identifies itself.** Composition verification is
  asynchronous and runs after discovery, while a device is already listed and
  serving. A call landing in that window is now refused with
  `CTX_CALL_NOT_READY` ("retry") instead of being blamed on an auth config that
  was already correct.
- **A bare instance completes discovery.** `allmodulediscovered` was gated on a
  startup module count an instance with no `--loadModule` flags never reached,
  so composition verification never ran there and every runtime-loaded module's
  `ctx.call` was refused. This was exactly the `--authoringTools` workflow,
  which is designed to start with no modules.
- **A deviceID already registered by a different module is refused** rather
  than silently taking over the existing registration.
- Re-verification after a runtime module load no longer purges devices that are
  already online and serving; it only clears their composition binding.
- `errCode` now rides the main-thread-routed reply envelope, so an inner hop's
  error code survives the worker boundary on the default path as it already did
  under `--directPeerChannels`.
- The heap-stat timer is installed once per process instead of once per
  discovery event.
- Authoring fixes: a module's own load-time stdout no longer shadows the CLI's
  `--json` line, `load_module`'s wait on a hanging module is bounded, and
  `validate_plan` resolves `plan.calls` against live specs and catches
  duplicates.

### Changed

- `spec/schema.json` relaxes a device's `modelDescription` to 4096 characters,
  matching what an action's `description` already allowed.

### Docs

- `examples/repo-review` — a composite tool that reads a repository and never
  returns the source it read — with `npm run demo:repo-review` to start it in
  one command.
- The README leads with composition; reference material moved into `docs/`.
- All three benchmarks re-measured, with every citing document updated.

## 6.0.0

A breaking release for module authors; `api.json`, `schema.json` and the MCP
contract were unchanged. A module became its handlers — `index.js` and
`device.js` are gone, handlers are `async (input, ctx) => ({output})`, and the
framework assembles the device from `api.json`. See
[`MIGRATION.md`](MIGRATION.md) for the conversion, `git show v6.0.0` for the
full notes, and `npx countinghouse-migrate-module` for the automated path.
