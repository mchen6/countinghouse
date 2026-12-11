'use strict';
// Worker side of the module sandbox: runs once, on set-options, before any
// module code loads (lib/lean-worker.js). Design: docs/superpowers/specs/
// 2026-10-15-module-sandbox-foundation-design.md, section 3.
//
// In enforce a violation throws the error Node itself would throw; in audit it
// is reported and the original runs. Either way report() hears about it once.
//
// This is a barrier inside the same process, not a boundary: see the spec's
// "What this can and cannot promise".
const Module = require('module');
const resolveShim = require('./resolve-shim');
const path   = require('path');
const url    = require('url');

const modulePermissions = require('./module-permissions');
// The error module and the one runtime file that takes its issue(), loaded
// with this file, before install() puts any guard up: loaded inside install
// they came after the built-in guard, and on Node 26 their own
// require('worker_threads') was refused as a module's would be (#52's Node
// 26 leg). install() freezes the class and removes issue from these
// exports (d2b).
const errorsModule = require('./countinghouse-error');
// Taken here, with the other loads before install() puts a guard up (#170).
const {parentPort, MessagePort, MessageChannel, isMainThread} = require('worker_threads');
const asyncHooks = require('async_hooks');
const vmLib = require('vm');
const {pinPort} = require('./message-envelope');
// (taken at load, before module code runs)
const {kindOf: reportKindOf, budget: reportBudget, NOT_SHOWN: REPORT_NOT_SHOWN} = require('./sandbox-report-kinds');
// (its fromWinFor and roots.js's underFor are on captured intrinsics, as
// the checks here are)
const {fromWinFor, reachesLib: identityReachesLib} = require('./fs-broker/identity');
const {underFor} = require('./fs-broker/roots');
const workerStdio = require('./worker-stdio');
// Whether a value is a MessagePort, decided with what was taken at load.
const isPortOf = Function.prototype.call.bind(Object.prototype.isPrototypeOf);
const isPort = (v) => v != null && typeof(v) === 'object' && isPortOf(MessagePort.prototype, v);
// A list without its ports, by index: no Array.prototype method a module
// could have replaced is called with the unfiltered list, and each element
// is defined, not assigned (an assignment to an index runs a setter a module
// put on Array.prototype, with the list as `this`).
const withoutPorts = (list) => {
  const out = [];
  for (let i = 0; i < list.length; i++) if (!isPort(list[i])) own(out, out.length, list[i]);
  return out;
};
// WeakMap's methods as they are now, called with a port as the key.
const weakGet = Function.prototype.call.bind(WeakMap.prototype.get);
const weakSet = Function.prototype.call.bind(WeakMap.prototype.set);
// Node's own port for a worker's stdout and stderr (one port, held by both
// streams under a kPort symbol), found while this file loads; null on the
// main thread, or if a Node release moves it (install() then refuses
// enforce, as for the other internals it cannot guard).
const STDIO_PORT = (() => {
  if (isMainThread) return null;
  const key = Object.getOwnPropertySymbols(process.stdout).find((k) => k.description === 'kPort');
  return (key != null && isPort(process.stdout[key])) ? process.stdout[key] : null;
})();
require('./handler-ctx');
// one rule with the remote client's URL check; it runs on functions taken
// when that file loads, before any module code (#207)
const {isLoopbackHost} = require('./loopback-names');

// The built-ins module code may load, written out from Node 24.21's
// builtinModules. A literal on purpose: a built-in a later Node adds is
// refused until someone has read it. Left out: child_process, cluster,
// worker_threads (new processes and threads outside every check),
// inspector, inspector/promises, v8 (the debugger and heap internals), wasi,
// sqlite (loadExtension dlopens), test and test/reporters (run() spawns
// unsandboxed child processes), and sea. Node 26's ffi (calls native code) is
// not on it either, so it is refused like every built-in a later Node adds.
// Nor are _tls_wrap and _tls_common: a module needs tls, not the internals
// behind it. Nor is _stream_wrap (DEP0125): its JSStreamSocket extends the
// real net.Socket, a constructor past the guard (L1 round 5).
const ALLOWED_BUILTINS = new Set([
  '_http_agent', '_http_client', '_http_common', '_http_incoming', '_http_outgoing', '_http_server',
  '_stream_duplex', '_stream_passthrough', '_stream_readable', '_stream_transform',
  '_stream_writable', 'assert', 'assert/strict', 'async_hooks', 'buffer',
  'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises',
  'events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'path/posix',
  'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'readline/promises',
  'stream', 'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys',
  'timers', 'timers/promises', 'tls', 'tty', 'url', 'util', 'util/types', 'vm', 'zlib'
]);
// Refused in audit as in enforce, by name, and answered not found in audit as
// in enforce: lib/sandbox-refusal.js's lists (the main thread logs by the
// same ones), copied here at load.
const auditLists = require('./sandbox-refusal');
const REFUSED_IN_AUDIT = new Set(auditLists.REFUSED_IN_AUDIT);
const REPL_LOADS_DOMAIN = auditLists.REPL_LOADS_DOMAIN;
const NOT_FOUND_IN_AUDIT = new Set(auditLists.NOT_FOUND_IN_AUDIT);
const WATCHED = new Set(['fs', 'fs/promises', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'dns', 'dns/promises']);
// The only CHUtil.request options enforce passes on to postman-request (read
// against its request.js: none can change the destination host, port, socket
// or resolver; a `host` header only sets the Host header, the connection goes
// to uri.hostname). Everything else -- agent, agents, agentOptions, pool,
// forever, lookup, socketPath, localAddress, urlParser, httpModules, har,
// baseUrl, proxy, disableUrlEncoding, followAllRedirects... -- is refused.
// CHUtil.request's options as postman-request's extend copies them (every
// enumerable key, own or inherited, an undefined value skipped), read once
// into an object with no prototype; a string (a URL) or a non-object as given.
// Audit's: what it reports is what is sent.
function flatRequestOptions(opts) {
  if (opts == null || (typeof(opts) !== 'object' && typeof(opts) !== 'function')) return opts;
  const flat = {__proto__: null};
  for (const key in opts) {
    const value = opts[key];
    if (value !== undefined) own(flat, key, value);
  }
  return flat;
}
const REQUEST_OPTIONS = new Set(['method', 'headers', 'body', 'json', 'form', 'formData', 'multipart',
  'preambleCRLF', 'postambleCRLF', 'qs', 'qsParseOptions', 'qsStringifyOptions', 'useQuerystring', 'timeout',
  'gzip', 'brotli', 'encoding', 'auth', 'oauth', 'hawk', 'aws', 'httpSignature', 'jar', 'followRedirect',
  'followOriginalHttpMethod', 'maxRedirects', 'removeRefererHeader', 'strictSSL', 'rejectUnauthorized', 'ca',
  'cert', 'key', 'passphrase', 'time', 'callback', 'url', 'uri']);
// _kill is the raw signal call behind process.kill. The other underscore
// functions on a worker's process (_rawDebug, _getActiveRequests,
// _getActiveHandles, _tickCallback) send no signals, load no
// native code and open no bindings; _linkedBinding is locked with binding.
// (_fatalException is locked at the worker's boot: lib/lean-worker.js)
// Under --hardened, what audit otherwise reports and lets run that gets
// past the file broker is refused too: a thread or process the sandbox
// doesn't hold (an off-list built-in, a loader hook), native code,
// process.binding, a descriptor adopted, a diagnostic report written or set
// up, a compile cache, a signal (SIGUSR1 opens the debugger of a Node
// process that doesn't block it -- the launcher's, the ch-local daemon's --
// whose code runs with that process's rights), a listen on a Unix socket
// path or a named pipe (a socket made past the broker). What stays reported and
// allowed: a load outside the module's root and source maps, which go
// through the broker; the network, a local socket included; and Node's own
// Module's file lookups, reached through module.constructor (a known limit,
// docs/security-model.md).
const HARDENED_RULES = new Set(['builtin', 'native', 'process.binding', 'process._linkedBinding', 'descriptor', 'report',
  'compile-cache', 'module.register', 'module.registerHooks', 'process.kill', 'process._kill', 'listen-path']);
const PROCESS_CONTROLS = ['kill', '_kill', 'abort', 'chdir', 'setuid', 'setgid', 'seteuid', 'setegid', 'setgroups', 'initgroups'];
const REDUCED_MODULE   = Symbol.for('countinghouse.lockdown.module');
const {accessDenied, SANDBOX_TAG} = require('./sandbox-refusal');

// Every check below that runs after module code has loaded calls only what
// was taken here, when this file loads (before any module code): never a
// String, Array, Set, RegExp or Function method, nor a property of a shared
// module object (require('path').resolve, require('url').fileURLToPath,
// require('module').isBuiltin, an export of a runtime file), looked up when
// the check runs. Module code shares this realm and can replace any of
// those; a check that called one would answer what the module chose. An
// original a guard hands a call on to is called with ReflectApply, never
// its own call or apply, which would hand the original to a replaced
// Function.prototype.call or apply.
const ReflectApply = Reflect.apply;
const ReflectConstruct = Reflect.construct;
const uncurry = (fn) => Function.prototype.call.bind(fn);
const SetHas = uncurry(Set.prototype.has);
const SetAdd = uncurry(Set.prototype.add);
const RegExpExec = uncurry(RegExp.prototype.exec);
const SetForEach = uncurry(Set.prototype.forEach);
const MapHasP = uncurry(Map.prototype.has);
const MapGet = uncurry(Map.prototype.get);
const StringCtor = String;
const StringStartsWith = uncurry(String.prototype.startsWith);
// (taken at load: the reduced module's confined _nodeModulePaths judges by
// it after module code runs; C-compat's medium)
const PathPosixResolve = path.posix.resolve;
const StringEndsWith = uncurry(String.prototype.endsWith);
const StringSlice = uncurry(String.prototype.slice);
const StringIndexOf = uncurry(String.prototype.indexOf);
const StringCharCodeAt = uncurry(String.prototype.charCodeAt);
const StringToLowerCase = uncurry(String.prototype.toLowerCase);
const StringToUpperCase = uncurry(String.prototype.toUpperCase);
const ObjectIsPrototypeOf = uncurry(Object.prototype.isPrototypeOf);
const ModuleIsBuiltin = Module.isBuiltin;
const isBuiltin = (id) => ReflectApply(ModuleIsBuiltin, Module, [id]);
const FileURLToPath = url.fileURLToPath;
const fileURLToPath = (u) => ReflectApply(FileURLToPath, url, [u]);
const PathResolve = path.resolve;
const PathWin32Basename = path.win32.basename;   // '/' and '\\' alike (a report's paths)
const pathResolve = (...parts) => ReflectApply(PathResolve, path, parts);
const PATH_SEP = path.sep;
const PathJoin = path.join;
const hostAllowed = modulePermissions.hostAllowed;
const ModuleCreateRequire = Module.createRequire;
const ReflectOwnKeys = Reflect.ownKeys;
const EventTargetCtor = globalThis.EventTarget;
const TypeErrorCtor = TypeError;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
// EventEmitter, required once and taken at load: its prependListener; and,
// for a refused request's stand-in (refused, below), its own methods and the
// fields its init sets on a new emitter (copied from one made here, so the
// runtime never calls init, a static module code can replace, nor needs
// Node's private kCapture symbol by name), so a module that replaces
// EventEmitter's methods or statics never has the runtime call its own
const EventEmitterCtor = require('events');
const EmitterProto = EventEmitterCtor.prototype;
const PrependListener = uncurry(EmitterProto.prependListener);
const EmitterEmitFn = EmitterProto.emit;
const EmitterEmit = uncurry(EmitterEmitFn);
const EmitterListenerCount = uncurry(EmitterProto.listenerCount);
const EmitterAddFns = [['on', EmitterProto.on], ['addListener', EmitterProto.addListener], ['once', EmitterProto.once],
  ['prependListener', EmitterProto.prependListener], ['prependOnceListener', EmitterProto.prependOnceListener]];
// every one of EventEmitter's own methods (removeListener, off, listeners
// ... too: Node's once wrapper calls this.target.removeListener inside an
// emit), as taken at load
const EMITTER_METHODS = (() => {
  const keys = Reflect.ownKeys(EmitterProto);
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const d = Object.getOwnPropertyDescriptor(EmitterProto, keys[i]);
    if (keys[i] !== 'constructor' && d != null && typeof(d.value) === 'function') out.push([keys[i], d.value]);
  }
  return out;
})();
// The fields EventEmitter's init sets on a new emitter, copied from one made
// here, so init is never called and no private symbol is named. Its
// captureRejections field is the one symbol both the emitter and
// EventEmitter.prototype own (init copies the prototype's value, which
// EventEmitter.captureRejections' setter writes): a stand-in takes its value
// from the getter as taken at load, as a real Request does (the reviewer on
// #474, round 2, 4). Found, not toggled: setting captureRejections writes
// EventEmitter.prototype, which a frozen intrinsic refuses (its medium, 3).
// Where there isn't exactly one, it isn't honoured.
const CaptureRejectionsGet = Object.getOwnPropertyDescriptor(EventEmitterCtor, 'captureRejections').get;
const EMITTER_FIELDS = (() => {
  const probe = new EventEmitterCtor();
  const keys = Reflect.ownKeys(probe);
  const out = [];
  for (let i = 0; i < keys.length; i++) out.push([keys[i], Object.getOwnPropertyDescriptor(probe, keys[i])]);
  return out;
})();
const CAPTURE_KEY = (() => {
  const onProto = Reflect.ownKeys(EmitterProto);
  const both = EMITTER_FIELDS.map((f) => f[0]).filter((k) => typeof(k) === 'symbol' && onProto.includes(k));
  return both.length === 1 ? both[0] : null;
})();
const ObjectCreate = Object.create;
const SetImmediate = setImmediate;
const WeakMapCtor = WeakMap;
const WeakMapGet = uncurry(WeakMap.prototype.get);
const WeakMapSet = uncurry(WeakMap.prototype.set);
const ProcessNextTick = process.nextTick;

function bare(specifier) {
  const s = StringCtor(specifier);
  return StringStartsWith(s, 'node:') ? StringSlice(s, 5) : s;
}

// id: a specifier Node reports as built-in, with or without node:.
function builtinAllowed(id) {
  return SetHas(ALLOWED_BUILTINS, bare(id));
}

// (each code defined, not assigned: an assignment runs a setter a module
// put on Object.prototype or Error.prototype; accessDenied: lib/sandbox-refusal.js)
function notFound(specifier) {
  const err = new Error(`Cannot find module '${specifier}' ${SANDBOX_TAG}`);
  own(err, 'code', 'MODULE_NOT_FOUND');
  return err;
}

// True when a bare specifier names a file in countinghouse's own lib/, the
// route NODE_PATH=lib would open: by the names identity listed at a worker's
// boot, resolving nothing (#194's PR 1; it used require.resolve then).
const reachesLib = identityReachesLib;

// 'host:port' of an absolute URL string, or null when it is not one.
// (base: a URL string to read href against, as new URL(href, base))
function hostPort(href, base) {
  try {
    const u = base !== undefined ? new URLCtor(href, base) : new URLCtor(href);
    const port = URLPort(u);
    return {host: URLHostname(u), port: port !== '' ? ParseInt(port, 10) : (URLProtocol(u) === 'https:' ? 443 : 80), href: URLHref(u)};
  } catch (e) {
    return null;
  }
}

// Enforce-side normalisation of CHUtil.request's options, so that what is
// checked is exactly what postman-request will use: one string uri, no har /
// baseUrl / proxy or other key to move it (only REQUEST_OPTIONS pass), no
// environment proxy (an own `proxy: null` stops postman-request's
// getProxyFromURI), and every redirect checked.
// Returns {refusal: null, options} or {refusal: <target>, options: null}.
// onRedirectDenied(target) is called when a redirect is refused.
// A request's target, read in one place, by the check and by audit alike
// (the medium on #474's last commits): uri != null ? uri : url, as
// postman-request picks it; an object's href read once, a getter that
// throws or a value that is no string giving none. options: an own-data copy
// (no prototype, so no accessor of module code's runs on reading its keys).
// -> the target string, or null
function requestTarget(options) {
  let target = options.uri != null ? options.uri : options.url;
  if (target != null && typeof(target) === 'object') {
    try { target = target.href; } catch (e) { return null; }
  }
  return typeof(target) === 'string' ? target : null;
}

function normaliseRequestOptions(opts, net, onRedirectDenied) {
  const refuse = (target) => ({refusal: target, options: null});
  const given = typeof(opts) === 'string' ? {uri: opts} : opts;
  // (a function's properties are copied as an object's: postman-request's
  // extend copies from any value)
  if (given == null || (typeof(given) !== 'object' && typeof(given) !== 'function')) return refuse('invalid');
  // Read each value once, into the copy that is checked and then used: each
  // the copy's own (no prototype: a missing key reads as undefined, never
  // through an Object.prototype getter).
  const options = {__proto__: null};
  const keys = ObjectKeys(given);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const value = given[key];
    if (value === undefined) continue;
    if (!SetHas(REQUEST_OPTIONS, key)) return refuse(key);
    own(options, key, value);
  }
  // (an object's href read once, requestTarget: a getter that throws is an
  // invalid uri, never a throw out of CHUtil.request; the reviewer on #474,
  // round 2, 5)
  const target = requestTarget(options);
  if (target == null) return refuse('invalid');
  const parsed = hostPort(target);
  if (parsed == null) return refuse('invalid');
  if (!hostAllowed(net, parsed.host, parsed.port)) return refuse(`${parsed.host}:${parsed.port}`);

  delete options.url;
  own(options, 'uri', parsed.href);
  own(options, 'proxy', null);
  if (options.followRedirect !== false) {
    const original = options.followRedirect;
    // postman-request calls followRedirect with the request as `this`.
    own(options, 'followRedirect', function(response) {
      const location = response != null && response.headers != null ? response.headers.location : null;
      // postman-request's uri: a url.parse result (its own href), or a URL
      const u = this != null ? this.uri : null;
      let base = null;
      try {
        if (u != null && typeof(u) === 'object') base = ObjectIsPrototypeOf(URLCtor.prototype, u) ? URLHref(u) : (ObjectHasOwn(u, 'href') ? u.href : null);
      } catch (e) {
        base = null;
      }
      if (typeof(base) !== 'string') base = null;
      const next = (typeof(location) === 'string' && base != null) ? hostPort(location, base) : null;
      if (next == null || !hostAllowed(net, next.host, next.port)) {
        onRedirectDenied(next != null ? `${next.host}:${next.port}` : 'invalid');
        return false;
      }
      return typeof(original) === 'function' ? ReflectApply(original, this, [response]) : true;
    });
  }
  // what postman-request reads from, every value the checked one: with no
  // prototype, so nothing inherited (a proxy put on Object.prototype) rides
  // along in the options themselves (postman-request's extend copies own and
  // inherited keys; it reads its options' own keys through
  // Object.prototype.hasOwnProperty.call, never a method of theirs)
  const out = {__proto__: null};
  const outKeys = ObjectKeys(options);
  for (let i = 0; i < outKeys.length; i++) own(out, outKeys[i], options[outKeys[i]]);
  return {refusal: null, options: out};
}

function lock(obj, key, value) {
  ObjectDefineProperty(obj, key, {__proto__: null, value: value, writable: false, configurable: false, enumerable: false});
}

// opts.beforeLock(registerHooks): called once, after this lockdown's own
// hooks are registered and before Module.registerHooks is locked, with the
// original registerHooks -- so the file broker's loader hook
// (lib/fs-broker/identity.js) registers after ours and runs first. Nothing
// else gets it.
// The native handle prototypes whose open(fd) adopts a descriptor, taken
// while process.binding is still the original (install locks it). Under
// --permission (--hardened) process.binding is refused: then each is taken
// from an instance built here, before any module code runs, and destroyed.
// Before 8.0 they were not taken at all there, so a handle a module built
// from an instance's constructor could open any descriptor (review of #36,
// F1). A kind taken neither way is left in UNGUARDED_HANDLES, and install
// refuses to start under enforce.
const fromBinding = (binding, cls) => {
  try { return process.binding(binding)[cls].prototype; } catch (e) { return null; }
};
// A Socket's connect builds its handle before it validates the port or the
// path, and a handle has no socket until it binds or connects: an invalid
// one gives the handle with no syscall. A setter on the instance sees it
// before connect throws.
const fromSocket = (connectArgs) => {
  let proto = null;
  try {
    const s = new (require('net').Socket)();
    let handle = null;
    Object.defineProperty(s, '_handle', {configurable: true, enumerable: true, get: () => handle,
      set: (v) => { handle = v; if (v != null && proto == null) proto = Object.getPrototypeOf(v); }});
    try { s.connect(connectArgs); } catch (e) { /* the invalid port or path, as intended */ }
    s.destroy();
  } catch (e) {
    return null;
  }
  return proto;
};
// A dgram socket makes its handle at once; it has no socket until bind.
const fromDgram = () => {
  try {
    const u = require('dgram').createSocket('udp4');
    const state = Object.getOwnPropertySymbols(u).map((k) => u[k]).find((v) => v != null && typeof(v) === 'object' && v.handle != null &&
      typeof(v.handle.open) === 'function' && typeof(v.handle.bind) === 'function');
    const proto = (state != null) ? Object.getPrototypeOf(state.handle) : null;
    u.close();
    return proto;
  } catch (e) {
    return null;
  }
};
const CAPTURE = {
  TCP: () => fromSocket({host: '127.0.0.1', port: 'none'}),
  Pipe: () => fromSocket({path: 1}),
  UDP: () => fromDgram()
};
const HANDLES = {
  TCP: fromBinding('tcp_wrap', 'TCP') || CAPTURE.TCP(),
  Pipe: fromBinding('pipe_wrap', 'Pipe') || CAPTURE.Pipe(),
  UDP: fromBinding('udp_wrap', 'UDP') || CAPTURE.UDP()
};
// The Pipe handle's connect request (PipeConnectWrap), taken at load as the
// handles are: from the binding, or, where process.binding is refused
// (--hardened), from the request net's own connect gives a handle -- a
// handle of this file's making whose own connect keeps the request's class
// and answers EINVAL, so nothing is connected. The lockdown makes every Pipe
// connect with a request of this class (connectOwn).
// (net's Socket, taken here at load, outside any function)
const NetSocketAtLoad = require('net').Socket;
const PIPE_REQUEST = (() => {
  try {
    const c = process.binding('pipe_wrap').PipeConnectWrap;
    if (typeof(c) === 'function') return c;
  } catch (e) { /* --hardened: from net, below */ }
  let got = null;
  try {
    const s = new NetSocketAtLoad();
    let handle = null;
    s.on('error', () => {});
    Object.defineProperty(s, '_handle', {configurable: true, enumerable: true, get: () => handle,
      set: (v) => {
        handle = v;
        if (v != null && got == null) {
          Object.defineProperty(v, 'connect', {configurable: true, value: (req) => {
            if (req != null && typeof(req.constructor) === 'function') got = req.constructor;
            return -22;
          }});
        }
      }});
    s.connect('/');
    s.destroy();
  } catch (e) {
    return null;
  }
  return got;
})();
const guardable = (p) => p != null && typeof(p.open) === 'function';
const HANDLE_PROTOTYPES = Object.values(HANDLES).filter(guardable);
const UNGUARDED_HANDLES = Object.keys(HANDLES).filter((k) => !guardable(HANDLES[k]));
// The symbol by which Socket.prototype.connect knows the [options, cb]
// array net.connect has normalised: it reads that array's [0] as the
// options, and any other array as an object of its own properties (review
// of #36, round 2). Taken from the array net._normalizeArgs, which
// net.connect uses, marks.
const fromNormalize = () => {
  try {
    const normalized = require('net')._normalizeArgs([{}]);
    return Object.getOwnPropertySymbols(normalized).find((k) => normalized[k] === true) || null;
  } catch (e) {
    return null;
  }
};
const NORMALIZED = fromNormalize();
// The process's directory, which a relative socket path is read from.
// Workers cannot chdir, and once the namespace is in place process.cwd()
// answers the module's view (/app), so it is read here, at load.
const CWD = process.cwd();
const IS_WIN32 = process.platform === 'win32';
// Taken when this file loads, before any module code: the handle guards
// below (the review of #206) call nothing a module can replace at call time:
// not Function.prototype.apply, nor String's, Set's or BlockList's methods.
const NumberIsInteger = Number.isInteger;
const {BlockList} = require('net');
const BlockListCheck = BlockList.prototype.check;
// And for the net-level Redis check (#207): the host it reads is canonical
// by these alone, never by a String, RegExp, Array or URL method looked up
// when a module connects, nor by net's own isIP functions.
const NumberCtor = Number;
const ParseInt = parseInt;
const ArrayIsArray = Array.isArray;
const URLCtor = URL;
const urlGetter = (key) => uncurry(Object.getOwnPropertyDescriptor(URL.prototype, key).get);
const URLHostname = urlGetter('hostname');
const URLPort = urlGetter('port');
const URLProtocol = urlGetter('protocol');
const URLHref = urlGetter('href');
// (and for a refused request's uri: read only on a URL the runtime made
// from a string; any getter of a URL whose searchParams module code holds
// can run that object's own toString to sync the query, Node 22.16 to
// 26.13, the reviewer on #474)
const URLPathname = urlGetter('pathname');
const URLSearch = urlGetter('search');
const URLHash = urlGetter('hash');
const URLUsername = urlGetter('username');
const URLPassword = urlGetter('password');
// the port written in an absolute URL's authority (WHATWG URL drops a
// default one; url.parse keeps it)
const AUTHORITY_PORT = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#\\]*@)?(?:\[[^\]]*\]|[^:/?#\\]*)(?::(\d*))?/i;
// a URL string as WHATWG URL reads it: leading and trailing C0 controls and
// spaces stripped, tab, LF and CR removed (url.parse also trims U+00A0 and
// U+FEFF, which URL refuses: such a uri gives href only)
const cleanedHref = (s) => {
  let start = 0;
  let end = s.length;
  while (start < end && StringCharCodeAt(s, start) <= 0x20) start += 1;
  while (end > start && StringCharCodeAt(s, end - 1) <= 0x20) end -= 1;
  let inner = false;
  for (let i = start; i < end && !inner; i++) {
    const c = StringCharCodeAt(s, i);
    inner = c === 9 || c === 10 || c === 13;
  }
  if (!inner) return StringSlice(s, start, end);
  let out = '';
  for (let i = start; i < end; i++) {
    const c = StringCharCodeAt(s, i);
    if (c !== 9 && c !== 10 && c !== 13) out += s[i];
  }
  return out;
};
const NetIsIPv4 = require('net').isIPv4;
const NetIsIPv6 = require('net').isIPv6;
const ObjectKeys = Object.keys;
const ObjectHasOwn = Object.hasOwn;
const ObjectDefineProperty = Object.defineProperty;
const ObjectPreventExtensions = Object.preventExtensions;
const ObjectFreeze = Object.freeze;
const ArrayBufferIsView = ArrayBuffer.isView;
const ObjectSetPrototypeOf = Object.setPrototypeOf;
// Node's own lookup-path builder, as taken at load: the reduced module's
// confined _nodeModulePaths asks it for a virtual directory only
const ModuleNodeModulePaths = Module._nodeModulePaths;
const ProxyCtor = Proxy;
const SetCtor = Set;
const MapCtor = Map;
const MapSetP = uncurry(Map.prototype.set);
const MapGetP = uncurry(Map.prototype.get);
const ReflectSet = Reflect.set;
const ObjectDefinePropertyLive = Object.defineProperty;
const ObjectDefinePropertiesLive = Object.defineProperties;
const ReflectDefinePropertyLive = Reflect.defineProperty;
const ReflectGet = Reflect.get;
const ReflectDeleteProperty = Reflect.deleteProperty;
// Node's own parent accessor (non-configurable, Module.prototype's), whose
// value lives in a private slot: the seal reads it and clears it by these,
// as taken at load (#434's Fable pass, F6)
const ModuleParentDesc = Object.getOwnPropertyDescriptor(Module.prototype, 'parent');
const ModuleParentGet = (ModuleParentDesc != null && typeof(ModuleParentDesc.get) === 'function') ? ModuleParentDesc.get : null;
const ModuleParentSet = (ModuleParentDesc != null && typeof(ModuleParentDesc.set) === 'function') ? ModuleParentDesc.set : null;
const ObjectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
const WeakSetHas = uncurry(WeakSet.prototype.has);
const WeakSetAdd = uncurry(WeakSet.prototype.add);
const BlockListAddAddress = uncurry(BlockList.prototype.addAddress);
const BlockListAddSubnet = uncurry(BlockList.prototype.addSubnet);
// A SocketAddress built from options that are all its own (no prototype),
// with every field it reads given: BlockList.check(string) and
// addAddress(string) build one from {address, family}, and on some Node
// versions (22.23.4, 24.15.0) that reads port and flowlabel through
// Object.prototype, where a module could set them so the check throws and
// answers false (the security review of #227). Throws on a bad address.
const SocketAddressCtor = require('net').SocketAddress;
const socketAddress = (address, family) => new SocketAddressCtor({__proto__: null, address: address, family: family, port: 0, flowlabel: 0});
// an own data property, with no setter on any prototype run (a plain
// assignment to an object or array runs one an Object.prototype or
// Array.prototype accessor of that name defines)
// (the descriptor has no prototype: defineProperty reads get and set, which an
// Object.prototype accessor would otherwise answer)
const own = (o, key, value) => ObjectDefineProperty(o, key, {__proto__: null, value: value, writable: true, enumerable: true, configurable: true});

// A refused request's stand-in (the register's "post-rel request refusal
// shape", from #425; the reviewer's high review of #474). The Request
// methods it answers: postman-request's Request.prototype and caseless's
// httpify methods, as its pinned version has them. A static list, since
// a worker whose module declares no net never loads postman-request
// (sandbox 40); test/sandbox/66 compares the list with Request.prototype,
// so it can't drift.
const REQUEST_METHODS = ['debug', 'init', 'getNewAgent', 'start', 'onRequestError', 'onRequestResponse', 'readResponseBody', 'abort',
  'pipeDest', 'qs', 'form', 'multipart', 'json', 'getHeader', 'enableUnixSocket', 'auth', 'aws', 'httpSignature', 'hawk', 'oauth', 'jar',
  'pipe', 'write', 'end', 'pause', 'resume', 'destroy', 'clearTimeout', 'toJSON', 'setHeader', 'hasHeader', 'removeHeader'];
// each stand-in's own state (refused, below), never a property module code
// could set or read through an accessor
const STAND_IN_STATE = new WeakMapCtor();
// The stand-ins' one prototype, made at install, before any module code
// runs: inheriting EventEmitter's, each method defined (never assigned, so
// no accessor module code puts on a prototype runs) and the whole frozen,
// every EventEmitter method on it as taken at load, emit among them. The
// runtime itself always emits through the load-time emit (EmitterEmit);
// each stand-in has its own writable copy of each method, as a Request's are
// assignable, so a module may replace its own emit, which Node's emit then
// calls for an 'error' monitor (this.emit(kErrorMonitor)): the module's own
// code on its own object, during its own delivery.
function makeStandInProto() {
  const proto = ObjectCreate(EmitterProto);
  const def = (key, fn) => ObjectDefineProperty(proto, key, {__proto__: null, value: fn, writable: true, enumerable: false, configurable: true});
  // form()'s inert FormData, each call its own plain, mutable object (a
  // literal, so no module accessor runs; a module may wrap its methods in
  // strict code: the reviewer's round 2, 2)
  const formMethods = {
    append() { return undefined; },
    getHeaders() { return {}; },
    getBoundary() { return ''; },
    getLengthSync() { return 0; },
    hasKnownLength() { return true; },
    getLength(cb) { if (typeof(cb) === 'function') ReflectApply(ProcessNextTick, process, [() => cb(null, 0)]); },
    pipe(dest) { return dest; },
    on() { return this; },
    once() { return this; }
  };
  const methods = {
    self() { return this; },
    nothing() { return undefined; },
    // abort, as postman-request's: _aborted set, 'abort' emitted (each
    // call), and no refusal after it, neither 'error' nor the callback
    abort() {
      const st = WeakMapGet(STAND_IN_STATE, this);
      if (st != null) {
        st.aborted = true;
        ObjectDefineProperty(this, '_aborted', {__proto__: null, value: true, writable: true, enumerable: true, configurable: true});
        EmitterEmit(this, 'abort');
      }
      return undefined;
    },
    pipe(dest) { return dest; },
    // (as postman-request's: nothing once aborted)
    write() {
      const st = WeakMapGet(STAND_IN_STATE, this);
      return (st != null && st.aborted) ? undefined : true;
    },
    // form(fields) sets the body and returns the request; form() its FormData
    form(fields) {
      if (fields) return this;
      return {...formMethods};
    },
    no() { return false; },
    // (as postman-request's: its own uri, method and headers as they are now)
    toJSON() { return {uri: this.uri, method: this.method, headers: this.headers}; }
  };
  for (let i = 0; i < EMITTER_METHODS.length; i++) def(EMITTER_METHODS[i][0], EMITTER_METHODS[i][1]);
  for (let i = 0; i < REQUEST_METHODS.length; i++) def(REQUEST_METHODS[i], methods.self);
  const quiet = ['init', 'start', 'debug', 'onRequestError', 'onRequestResponse', 'readResponseBody', 'destroy', 'clearTimeout', 'getHeader', 'end', 'pipeDest'];
  for (let i = 0; i < quiet.length; i++) def(quiet[i], methods.nothing);
  def('abort', methods.abort);
  def('pipe', methods.pipe);
  def('write', methods.write);
  def('form', methods.form);
  def('hasHeader', methods.no);
  def('removeHeader', methods.no);
  def('toJSON', methods.toJSON);
  // An 'error' listener added after the refusal went unheard gets it by one
  // emit on the next tick, at whatever depth the add was made (one inside a
  // module's 'newListener' handler included). The refusal stays unheard
  // until that emit is made: a listener removed before the tick leaves it
  // for the next one added, and one tick is pending at a time, so it is
  // delivered once (the reviewer's round 2, 1)
  for (let i = 0; i < EmitterAddFns.length; i++) {
    const name = EmitterAddFns[i][0];
    const addFn = EmitterAddFns[i][1];
    def(name, {[name](event, listener) {
      ReflectApply(addFn, this, [event, listener]);
      const st = WeakMapGet(STAND_IN_STATE, this);
      if (st != null && event === 'error' && st.unheard != null && !st.aborted && !st.pending) {
        const req = this;
        st.pending = true;
        ReflectApply(ProcessNextTick, process, [() => {
          st.pending = false;
          if (st.aborted || st.unheard == null || EmitterListenerCount(req, 'error') === 0) return;
          const err = st.unheard;
          st.unheard = null;
          EmitterEmit(req, 'error', err);
        }]);
      }
      return this;
    }}[name]);
  }
  ObjectFreeze(proto);
  // (its methods as [key, fn], once, for each stand-in's own copies)
  const keys = ReflectOwnKeys(proto);
  const methodsList = [];
  for (let i = 0; i < keys.length; i++) methodsList[methodsList.length] = [keys[i], ObjectGetOwnPropertyDescriptor(proto, keys[i]).value];
  standInMethods = methodsList;
  return proto;
}
let standInMethods = null;
let standInProto = null;
// lower-case hex digits, as the URL parser writes an address
const isHexGroup = (s) => {
  if (s.length < 1 || s.length > 4) return false;
  for (let i = 0; i < s.length; i++) {
    const c = StringCharCodeAt(s, i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
};
// '::ffff:H:L' or '::H:L' (an IPv4-mapped or -compatible address, as the URL
// parser writes it) -> its IPv4 one; anything else -> null
const mappedAfter = (v6, prefix) => {
  if (!StringStartsWith(v6, prefix)) return null;
  const rest = StringSlice(v6, prefix.length);
  const colon = StringIndexOf(rest, ':');
  if (colon === -1 || StringIndexOf(rest, ':', colon + 1) !== -1) return null;
  const hi = StringSlice(rest, 0, colon);
  const lo = StringSlice(rest, colon + 1);
  if (!isHexGroup(hi) || !isHexGroup(lo)) return null;
  const high = ParseInt(hi, 16);
  const low = ParseInt(lo, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
};
// (no loop over a list: an array's iterator is looked up when it runs)
const mappedV4 = (v6) => {
  const mapped = mappedAfter(v6, '::ffff:');
  return mapped != null ? mapped : mappedAfter(v6, '::');
};


// #170: every message to the main thread is an envelope of bounded bytes
// (lib/message-envelope.js), sent on a port module code cannot reach. The
// worker's own port is pinned (pinPort): a patched MessagePort.prototype
// method, or one of an EventTarget above it, is never handed it as `this`.
// A diagnostic report with nothing of the process or its host in it (F4-2),
// by an allowlist, so a field a later Node adds is left out: of the header,
// the runtime's versions, word size, arch, platform, glibc and OS name; the
// JavaScript heap, resource use and limits; and of the shared objects only
// libc's and the dynamic loader's names (no paths), what native-addon loaders
// (detect-libc) read. Out: the environment, command line, working directory,
// host, network, OS release, version, machine and CPUs, the libuv handles,
// worker reports, and the native and JavaScript stacks (the server's own
// paths, this file's among them; a module has its own stack in any Error).
// Built with own() (null-prototype descriptors, Object.hasOwn): module code
// has run by the time it is called.
const REPORT_HEADER_KEPT = ['reportVersion', 'nodejsVersion', 'glibcVersionRuntime', 'glibcVersionCompiler', 'wordSize', 'arch', 'platform',
  'componentVersions', 'release', 'osName'];
const REPORT_KEPT = ['javascriptHeap', 'resourceUsage', 'uvthreadResourceUsage', 'userLimits'];
const REPORT_LIBC = ['libc.', 'libc-', 'ld-musl-', 'ld-linux'];
const basenameOf = (p) => ReflectApply(PathWin32Basename, path.win32, [p]);
function redactedReport(r) {
  if (r == null || typeof(r) !== 'object') return r;
  const out = {};
  const header = ObjectHasOwn(r, 'header') ? r.header : null;
  if (header != null && typeof(header) === 'object') {
    const kept = {};
    for (let i = 0; i < REPORT_HEADER_KEPT.length; i++) {
      if (ObjectHasOwn(header, REPORT_HEADER_KEPT[i])) own(kept, REPORT_HEADER_KEPT[i], header[REPORT_HEADER_KEPT[i]]);
    }
    own(out, 'header', kept);
  }
  for (let i = 0; i < REPORT_KEPT.length; i++) {
    if (ObjectHasOwn(r, REPORT_KEPT[i])) own(out, REPORT_KEPT[i], r[REPORT_KEPT[i]]);
  }
  const objects = ObjectHasOwn(r, 'sharedObjects') ? r.sharedObjects : undefined;
  if (objects !== undefined) {
    const kept = [];
    if (ArrayIsArray(objects)) {
      for (let i = 0; i < objects.length; i++) {
        if (typeof(objects[i]) !== 'string') continue;
        const base = basenameOf(objects[i]);
        for (let j = 0; j < REPORT_LIBC.length; j++) {
          if (StringStartsWith(base, REPORT_LIBC[j])) { own(kept, kept.length, base); break; }
        }
      }
    }
    own(out, 'sharedObjects', kept);
  }
  return out;
}

function install(cfg, report, opts) {
  const enforce = (cfg.mode === 'enforce');
  // (main's own --hardened, handed over at spawn with the mode and read here,
  // before any module code runs)
  const hardened = (cfg.hardened === true);
  const refuses = (rule) => enforce || (hardened && SetHas(HARDENED_RULES, rule));
  // (the module a built-in is refused as under audit: domain's own, or
  // domain's for repl where repl loads it; else null)
  const refusedInAuditAs = (b) => SetHas(REFUSED_IN_AUDIT, b) ? b : ((REPL_LOADS_DOMAIN && b === 'repl' && !refuses('builtin')) ? 'domain' : null);
  // a route the lockdown can't guard refuses the start under either
  const refusesStart = enforce || hardened;
  const notStarting = enforce ? 'not starting under enforce' : 'not starting under --hardened';
  // (#194's PR 2: set once the runtime's modules are sealed, seal() below)
  let sealed = false;
  // a third-party file's own lazy require of another the runtime warmed for
  // it, answered from what it was at the lockdown (seal): its Module ->
  // {request, exports}
  const lazyHits = new MapCtor();
  const name    = cfg.moduleName;
  const root    = path.resolve(cfg.moduleRoot);
  const seen    = new Set();
  // each kind's budget, so one kind can't hide another's
  // (lib/sandbox-report-kinds.js): the worker's, shared with identity's
  // reports, where it gives one
  const budget  = (opts != null && opts.reportBudget != null) ? opts.reportBudget : reportBudget();

  // (target, what is told apart; shown, what the report says, when the two
  // differ: a name cut for the report, deduplicated whole)
  const once = (rule, target, shown) => {
    const key = `${rule}\0${target}`;
    if (SetHas(seen, key)) return;
    // A module in a loop could otherwise flood the main thread with distinct
    // targets: past its kind's budget, how many weren't shown is said now
    // and then (at the first, the tenth, the hundredth).
    const said = shown === undefined ? target : shown;
    const taken = budget.take(reportKindOf(rule), said);
    if (taken === true) {
      SetAdd(seen, key);
      return report(rule, said);
    }
    if (taken != null) report(REPORT_NOT_SHOWN, taken.latest, taken.kind, taken.count);
  };
  const violate = (rule, target, makeError, shown) => {
    once(rule, target, shown);
    if (refuses(rule)) throw makeError();
  };
  const unguarded = [];
  if (UNGUARDED_HANDLES.length > 0) unguarded.push(`open(fd) on the ${UNGUARDED_HANDLES.join(' and ')} handle`);
  if (NORMALIZED == null) unguarded.push('the connect arguments net.connect normalises');
  if (!isMainThread && STDIO_PORT == null) unguarded.push('Node\'s stdio port (not found on process.stdout)');
  // (the Pipe handle's connect and bind, each locked below: a Node whose
  // Pipe lacks either leaves a path unguarded, so enforce, and audit under
  // --hardened, doesn't start)
  // (its own: one a later Node inherited would be locked here while the
  // original stayed callable on the parent)
  if (HANDLES.Pipe != null) {
    const missing = ['connect', 'bind'].filter((key) => !(ObjectHasOwn(HANDLES.Pipe, key) && typeof(HANDLES.Pipe[key]) === 'function'));
    if (missing.length > 0) unguarded.push(`${missing.join(' and ')} on the Pipe handle`);
    if (PIPE_REQUEST == null) unguarded.push('the Pipe handle\'s connect request');
  }
  if (unguarded.length > 0) {
    const what = `${unguarded.join(' and ')} under Node ${process.version}`;
    if (refusesStart) throw new Error(`module sandbox: cannot guard ${what}; ${notStarting}`);
    // The lockdown's own state, not something the module did.
    report('unguarded', what);
  }
  pinPort(parentPort);
  // Under the file broker a module names its own files /app/..., and on
  // Windows <V>:\app\... (#195: the same files, the form Node there has):
  // both are the module's.
  // (each on what this file took at load: see the top)
  const virtualRoot = cfg.virtualRoot != null ? StringCtor(cfg.virtualRoot) : null;
  const virtualDrive = cfg.virtualDrive != null ? StringToUpperCase(StringCtor(cfg.virtualDrive)) : null;
  // every "from" character of s as "to" (one character each), by index
  const swapped = (s, from, to) => {
    let out = '';
    for (let i = 0; i < s.length; i++) out += (s[i] === from ? to : s[i]);
    return out;
  };
  const isSlash = (c) => c === '/' || c === '\\';
  // <V>:\app... -> /app..., the identity loader's own rule
  const fromWin = fromWinFor(virtualDrive);
  const hostOf = (given) => {
    const file = fromWin(given);
    if (virtualRoot == null || typeof(file) !== 'string') return file;
    if (!(file === virtualRoot || StringStartsWith(file, `${virtualRoot}/`))) return file;
    const rest = StringSlice(file, virtualRoot.length);
    return root + (PATH_SEP === '\\' ? swapped(rest, '/', '\\') : rest);
  };
  // the host's rules (the drive letter in either case on Windows), the
  // file broker's own (lib/fs-broker/roots.js underFor)
  const under = underFor(process.platform);
  const roots = [root];
  const inside = (file) => {
    const f = hostOf(file);
    return typeof(f) === 'string' && under(f, roots);
  };
  // Module code is a file inside the module root, or anything that is not a
  // file at all (a data: module a module imported has no location of its own
  // and must not become a way out). An undefined parent is the entry point.
  const fromModule = (parentURL) => {
    if (typeof(parentURL) !== 'string') return false;
    if (!StringStartsWith(parentURL, 'file:')) return !StringStartsWith(parentURL, 'node:');
    try { return inside(fileURLToPath(parentURL)); } catch (e) { return false; }
  };
  const fromPath = (from) => {
    if (from != null && typeof(from) === 'object' && ObjectIsPrototypeOf(URLCtor.prototype, from)) return fileURLToPath(URLHref(from));
    if (typeof(from) === 'string' && StringStartsWith(from, 'file:')) return fileURLToPath(from);
    // path.resolve drops a trailing separator, which createRequire reads as
    // "this is a directory".
    const given = StringCtor(from);
    const resolved = pathResolve(given);
    return given.length > 0 && isSlash(given[given.length - 1]) && !StringEndsWith(resolved, PATH_SEP) ? resolved + PATH_SEP : resolved;
  };

  // 0. What Node's own loader, and the checks here, read from objects a
  // module can reach: the path, path.posix, path.win32 and url exports,
  // URL.prototype's accessors and methods (Node's internals read a URL's
  // href, pathname and the rest through them), and Module.isBuiltin. Made
  // non-writable and non-configurable, in audit and enforce alike, so a
  // module can't show the loader or a check one path and have another one
  // used. A module can no longer patch path, url or URL; the intrinsics
  // (Array, String, Set...) stay as they are: the checks take theirs at load.
  const fix = (obj) => {
    const keys = ReflectOwnKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      const d = ObjectGetOwnPropertyDescriptor(obj, keys[i]);
      if (d == null || d.configurable !== true) continue;
      ObjectDefineProperty(obj, keys[i], ObjectHasOwn(d, 'value')
        ? {__proto__: null, value: d.value, writable: false, configurable: false, enumerable: d.enumerable}
        : {__proto__: null, get: d.get, set: d.set, configurable: false, enumerable: d.enumerable});
    }
  };
  fix(path);
  if (path.posix !== path) fix(path.posix);
  if (path.win32 !== path) fix(path.win32);
  fix(url);
  fix(URLCtor.prototype);
  // A port's methods, and its event targets': Node's own set-up of a port
  // that reaches this worker after module code has loaded (a peer channel's)
  // calls `this.on`, so a replaced method would be handed the port before
  // the runtime ever holds it.
  // Node also assigns keys of its own on every port it sets up (kEvents,
  // kHandlers, the listener limits; on a port, kCurrentlyReceivingPorts):
  // plainly, so a setter module code put on Object.prototype for one would
  // be handed each new port. Each gets an accessor here, on the prototype
  // Node's instances inherit from, whose setter makes the value the
  // instance's own: Object.prototype is never reached. The keys are a real
  // port's own, so one Node adds is covered. EventTarget.prototype's
  // kNewListener and kRemoveListener are among them: an inspected port is
  // copied (Object.assign) onto an object inheriting them, which a fixed,
  // non-writable method would refuse; as accessors they read as the
  // methods, and the copy gets its own.
  const eventTargetProto = ObjectGetPrototypeOf(ObjectGetPrototypeOf(MessagePort.prototype));
  const assignedOwn = (proto, key) => {
    const d = ObjectGetOwnPropertyDescriptor(proto, key);
    if (d != null && (d.configurable !== true || !ObjectHasOwn(d, 'value'))) return;
    const inherited = (d != null) ? d.value : undefined;
    ObjectDefineProperty(proto, key, {__proto__: null, configurable: false, enumerable: d != null ? d.enumerable : false,
      get() { return inherited; },
      set(value) {
        if (this === proto) throw new TypeErrorCtor(`Cannot assign to read only property '${StringCtor(key)}' of object`);
        ObjectDefineProperty(this, key, {__proto__: null, value, writable: true, enumerable: true, configurable: true});
      }});
  };
  {
    const probe = new MessageChannel();
    const portKeys = ReflectOwnKeys(probe.port1);
    probe.port1.close();
    probe.port2.close();
    const targetKeys = ReflectOwnKeys(new EventTargetCtor());
    const onEveryTarget = (key) => {
      if (ObjectHasOwn(eventTargetProto, key)) return true;
      for (let j = 0; j < targetKeys.length; j++) if (targetKeys[j] === key) return true;
      return false;
    };
    for (let i = 0; i < portKeys.length; i++) assignedOwn(onEveryTarget(portKeys[i]) ? eventTargetProto : MessagePort.prototype, portKeys[i]);
  }
  fix(MessagePort.prototype);
  fix(ObjectGetPrototypeOf(MessagePort.prototype));
  fix(eventTargetProto);
  if (ObjectGetOwnPropertyDescriptor(Module, 'isBuiltin').configurable === true) lock(Module, 'isBuiltin', ModuleIsBuiltin);

  // 1. Native code.
  const dlopen = process.dlopen;
  lock(process, 'dlopen', (...args) => {
    violate('native', StringCtor(args[1]), () => accessDenied('loading native code', name));
    return ReflectApply(dlopen, process, args);
  });
  const nodeLoader = Module._extensions['.node'];
  Module._extensions['.node'] = function(mod, filename) {
    violate('native', StringCtor(filename), () => accessDenied('loading native code', name));
    return ReflectApply(nodeLoader, this, arguments);
  };
  Object.defineProperty(Module._extensions, '.node', {writable: false, configurable: false});
  ['binding', '_linkedBinding'].forEach((key) => {
    const original = process[key];
    lock(process, key, (...args) => {
      violate(`process.${key}`, StringCtor(args[0]), () => accessDenied(`process.${key}`, name));
      return ReflectApply(original, process, args);
    });
  });

  // OpenSSL engines are shared libraries too: crypto.setEngine and the TLS
  // options privateKeyEngine and clientCertEngine load them. The TLS options
  // end in two methods of the native SecureContext prototype, which every
  // context shares; it is reached through a throwaway context, so nothing
  // becomes reachable that module code could not already reach the same way.
  const crypto = require('crypto');
  const setEngine = crypto.setEngine;
  lock(crypto, 'setEngine', (...args) => {
    violate('native', `engine ${StringCtor(args[0])}`, () => accessDenied('loading an OpenSSL engine', name));
    return ReflectApply(setEngine, crypto, args);
  });
  const contextProto = Object.getPrototypeOf(require('tls').createSecureContext().context);
  ['setEngineKey', 'setClientCertEngine'].forEach((key) => {
    const original = contextProto[key];
    if (typeof(original) !== 'function') return;
    lock(contextProto, key, function(...args) {
      violate('native', `engine ${StringCtor(args[args.length - 1])}`, () => accessDenied('loading an OpenSSL engine', name));
      return ReflectApply(original, this, args);
    });
  });

  // Descriptors and handles (part 2 spec, section 2, "Other routes to
  // files"). The design spike showed a worker's new net.Socket({fd}) adopting
  // the main thread's listening socket, and server.listen({fd}) on a net or
  // http server taking over its connections: a descriptor number is a way
  // past the broker. The public entry points check their arguments; the
  // native open(fd) of the TCP, Pipe and UDP handles is the backstop for code
  // that reaches the real constructors through an instance.
  const adopt = (what) => violate('descriptor', what, () => accessDenied(`adopting ${what}`, name));
  // Each guarded entry copies an options object once into a plain object,
  // checks the copy and passes the copy on, so a getter or a Proxy cannot
  // answer the check one value and Node another (review of #36, F2). The
  // copy reads each own enumerable property once, as Node's Socket
  // constructor reads them ({...options}). An inherited or non-enumerable
  // property is dropped: the safe direction, since where Node would read an
  // inherited one (connect, listen) the call then fails as if it were
  // absent. Node's normalised [options, cb] array is copied as an array with
  // its marker, options copied; any other array is read as Node reads it,
  // as an object of its own properties. A copy is made once: the
  // prototype connect behind net.connect, which gets net.connect's copy
  // back inside the normalised array, passes it on as it is. The copies go
  // to Node only, never back to module code.
  const copies = new WeakSet();
  // (#207: on the functions taken at load, each property defined as the
  // copy's own, so no accessor on a prototype runs, and each of the
  // module's own read once, here)
  const copyOf = (o) => {
    if (o == null || typeof(o) !== 'object' || WeakSetHas(copies, o)) return o;
    const copy = {};
    const keys = ObjectKeys(o);
    for (let i = 0; i < keys.length; i++) own(copy, keys[i], o[keys[i]]);
    WeakSetAdd(copies, copy);
    return copy;
  };
  // The marker a normalised array carries, or null. Without NORMALIZED
  // (install has then reported it as unguarded, and refused under enforce),
  // a symbol under Node's description.
  const markerOf = (a) => {
    if (!ArrayIsArray(a)) return null;
    if (NORMALIZED != null) return (a[NORMALIZED] === true) ? NORMALIZED : null;
    const symbols = ObjectGetOwnPropertySymbols(a);
    for (let i = 0; i < symbols.length; i++) {
      if (symbols[i].description === 'normalizedArgs' && a[symbols[i]] === true) return symbols[i];
    }
    return null;
  };
  // an array's elements into a new array, by index (no slice or concat: a
  // species constructor or a spreadable flag is looked up when they run)
  const elements = (a, from) => {
    const out = [];
    for (let i = from; i < a.length; i++) own(out, i - from, a[i]);
    return out;
  };
  const copyArgs = (args) => {
    if (args.length === 0) return args;
    let first = args[0];
    const marker = markerOf(first);
    if (marker != null) {
      const copy = elements(first, 0);
      own(copy, 0, copyOf(copy[0]));
      own(copy, marker, true);
      first = copy;
    } else {
      first = copyOf(first);
    }
    const out = elements(args, 0);
    own(out, 0, first);
    return out;
  };
  // After copyArgs, an array is a normalised one.
  const optionsOf = (args) => (ArrayIsArray(args[0]) ? args[0][0] : args[0]);
  // An fd option. Where a bare number is a port (net.connect, dgram bind),
  // this is the whole check.
  const hasFd = (o) => o != null && typeof(o) === 'object' && o.fd != null;
  const fdOrHandle = (o) => hasFd(o) || (o != null && typeof(o) === 'object' && (o.handle != null || o._handle != null));
  // For net.Socket, adoption is a descriptor number: the fd option, or
  // Node's bare-number form new Socket(fd). A handle object is never a way
  // to a foreign descriptor inside a worker: the bindings that make one are
  // locked, and open(fd) on the TCP, Pipe and UDP prototypes is guarded in
  // every mode, --hardened included (HANDLE_PROTOTYPES). Node's own
  // TLSSocket and JSStreamSocket construct net.Socket with {handle}, and
  // refusing that (as 7.x did) left a module under enforce with no TLS
  // connection at all.
  const adoptsFd = (o) => typeof(o) === 'number' || hasFd(o);
  const net = require('net');
  const Socket = net.Socket;
  const guardedSocket = new Proxy(Socket, {
    construct(target, args, newTarget) {
      args = copyArgs(args);
      if (adoptsFd(args[0])) adopt('a descriptor (net.Socket)');
      return ReflectConstruct(target, args, newTarget);
    },
    apply(target, self, args) {
      args = copyArgs(args);
      if (adoptsFd(args[0])) adopt('a descriptor (net.Socket)');
      return ReflectApply(target, self, args);
    }
  });
  lock(net, 'Socket', guardedSocket);
  lock(net, 'Stream', guardedSocket);
  // A Proxy's prototype is its target's, so prototype.constructor (and an
  // instance's constructor) was the real constructor (L1 round 4). So was
  // the [[Prototype]] of each exported subclass, the constructor it extends.
  // A real net.Socket reached another way (Node's internal JSStreamSocket
  // extends it too) builds only a TCP or Pipe handle from a descriptor, and
  // that handle's open(fd) is guarded (HANDLE_PROTOTYPES).
  lock(net.Socket.prototype, 'constructor', guardedSocket);
  const tls = require('tls');
  const tty = require('tty');
  [tls.TLSSocket, tty.ReadStream, tty.WriteStream].forEach((sub) => {
    if (Object.getPrototypeOf(sub) === Socket) Object.setPrototypeOf(sub, guardedSocket);
  });
  // net.connect and createConnection (one function) build Node's internal
  // Socket, not the exported one, so the guard above never sees them; the
  // http agent reaches them through net.createConnection (review of #36).
  const netConnect = net.connect;
  const guardedConnect = function(...args) {
    args = copyArgs(args);
    if (hasFd(optionsOf(args))) adopt('a descriptor (net.connect)');
    return ReflectApply(netConnect, this, args);
  };
  lock(net, 'connect', guardedConnect);
  lock(net, 'createConnection', guardedConnect);
  // Node 24.0 and 22.16 bind http.Agent.prototype.createConnection to
  // net.createConnection itself when http loads (later 22s and 24.14 wrap it
  // in a function of their own that looks net up at each call), so there the
  // agent reached the unwrapped function: an http.request given an fd was
  // not refused at its entry (the floor-shim PR's 24.0.0 CI leg).
  //
  // Guarded as an accessor, not a read-only value: a subclass assigns its
  // own createConnection to its prototype as it loads (https's Agent,
  // forever-agent's ForeverAgentSSL under postman-request, any util.inherits
  // agent), and a read-only inherited property refuses that assignment (a
  // TypeError in strict code, silently dropped in sloppy code). A lean worker
  // loads those libraries on first use, after the lockdown, so a first
  // require('https') threw, and a TLS agent would have kept the guarded plain
  // connect. Any other receiver gets its own property, as an ordinary
  // assignment would give it (module code cannot reach the original
  // net.createConnection to put there); http.Agent.prototype's own stays the
  // guarded one, and an assignment to it is ignored.
  const httpAgent = require('http').Agent;
  if (httpAgent.prototype.createConnection === netConnect) {
    const agentProto = httpAgent.prototype;
    Object.defineProperty(agentProto, 'createConnection', {configurable: false, enumerable: false,
      get: () => guardedConnect,
      set: function(value) {
        if (this === agentProto) return;
        Object.defineProperty(this, 'createConnection', {value: value, writable: true, configurable: true, enumerable: true});
      }});
  }
  // The Redis endpoint (R2-1, the always-denied set): EACCES in audit and
  // enforce alike, and recorded. One wrap on Socket.prototype.connect covers
  // net.connect and createConnection, a raw Socket, a TLSSocket (it connects
  // through it) and http(s) over a socketPath (the agent's createConnection).
  // tls.connect dials through it with the options as _tls_wrap merged them,
  // and given a socket dials nothing, so it has no check of its own (L1
  // round 4: a second reading of its arguments refused tls.connect(port,
  // {host}) as localhost). A refused socket that is connecting with a
  // handle is destroyed: a fresh TLSSocket (tls marks it connecting before it
  // connects), so its handle does not outlive the call, or one already
  // connecting, which Node itself ends with EALREADY. One that is connected,
  // over TCP or a pipe, is left as it was (L1 round 5). A
  // loopback Redis is denied under every loopback literal and name
  // (isLoopback). An in-worker check, not a boundary, until the network
  // broker (sandbox parts 3 and 4) moves connections to the main thread.
  const denied = (cfg.denied != null) ? cfg.denied : {endpoints: [], socketPaths: []};
  // Loopback: an IPv4 literal in 127/8 or 0.0.0.0 in every form getaddrinfo
  // takes (127.1, 0x7f.1, 2130706433; WHATWG's host parser reads them the
  // same way), ::1 and :: however written, the IPv4-mapped and
  // IPv4-compatible forms of those IPv4 ones, and the loopback names. A name that reaches loopback only through /etc/hosts or
  // DNS, or through a lookup function the module passes, is not caught
  // until the network broker. The names are lib/loopback-names.js's.
  // A host as it will be connected to: an empty one is localhost (Node's own
  // default), a literal address in its one canonical spelling (so 10.5 is
  // 10.0.0.5 and fd00:0:0::5 is fd00::5; an IPv4-mapped or IPv4-compatible
  // address is its IPv4 one, so ::ffff:a00:5 and ::10.0.0.5 are 10.0.0.5),
  // a name lower-cased without its trailing dot.
  // (#207: on the functions taken at load only; host is a primitive)
  const canonicalHost = (host) => {
    // any falsy host is Node's localhost (host || 'localhost'), as before
    let h = StringToLowerCase(!host ? 'localhost' : StringCtor(host));
    const zone = StringIndexOf(h, '%');
    if (zone !== -1) h = StringSlice(h, 0, zone);
    if (h.length >= 2 && StringCharCodeAt(h, 0) === 91 && StringCharCodeAt(h, h.length - 1) === 93) h = StringSlice(h, 1, -1);
    if (NetIsIPv6(h)) {
      const v6 = StringSlice(URLHostname(new URLCtor(`http://[${h}]/`)), 1, -1);
      const v4 = mappedV4(v6);
      return v4 != null ? v4 : v6;
    }
    let parsed = null;
    try { parsed = URLHostname(new URLCtor(`http://${h}/`)); } catch (e) { /* not a host a URL can carry */ }
    if (parsed != null && NetIsIPv4(parsed)) return parsed;
    // a name as the URL parser maps it (IDNA, as Node's lookup does: a
    // fullwidth or otherwise mapped spelling is its plain one), else as given
    const name = parsed != null && parsed !== '' ? parsed : h;
    return StringEndsWith(name, '.') ? StringSlice(name, 0, -1) : name;
  };
  const isLoopback = isLoopbackHost;
  // Each denied endpoint's host, canonical and whether it is loopback, once.
  const endpoints = denied.endpoints.map((e) => {
    const canonical = canonicalHost(e.host);
    return {port: e.port, canonical: canonical, loopback: isLoopback(canonical)};
  });
  const ENDPOINTS = endpoints.length;
  const anyLoopback = endpoints.some((e) => e.loopback);
  // A socket path as the connect reaches it: a relative one from the
  // process's directory, with . , .. and // resolved. An abstract (Linux)
  // name is left as it is. Any other path to the socket (a link, a hard
  // link, a /proc/self/root/... spelling) is the main thread's to catch, by
  // the file it reaches (pipeGuard, connectTarget); on Windows nothing does.
  const socketPathOf = (p) => (StringStartsWith(p, '\0') ? p : pathResolve(CWD, p));
  const socketPaths = new Set(denied.socketPaths.map((p) => socketPathOf(String(p))));
  // Only primitives are read (#207): Node itself refuses a host, port or
  // path that is not one (ERR_INVALID_ARG_TYPE, ERR_SOCKET_BAD_PORT), so a
  // module's toString or valueOf is never called here, and what the check
  // reads is what the connect reads.
  const primitive = (v) => (v != null && (typeof(v) === 'object' || typeof(v) === 'function') ? undefined : v);
  const endpointOf = (args) => {
    const first = args[0];
    const a = ArrayIsArray(first) ? first[0] : first;   // net.connect hands its normalised [options, cb] on
    if (a != null && typeof(a) === 'object') {
      // read once, and written back as the copy's own (copyArgs's), so Node
      // reads what the check read: a value an Object.prototype getter gave
      // is never asked for again (the security review of #227)
      const t = {host: primitive(a.host), port: primitive(a.port), path: primitive(a.path)};
      // (each by name: a loop over a list would look up its iterator now).
      // Written even as undefined: a getter that answered undefined (or an
      // object, which is not read) is otherwise asked again by Node.
      if (!ObjectHasOwn(a, 'host')) own(a, 'host', t.host);
      if (!ObjectHasOwn(a, 'port')) own(a, 'port', t.port);
      if (!ObjectHasOwn(a, 'path')) own(a, 'path', t.path);
      return t;
    }
    // Node's isPipeName: a string is a path unless it reads as a number
    // (0x18eb, ' 6379' and 6.379e3 are all port 6379).
    if (typeof(a) === 'string' && !(NumberCtor(a) >= 0)) return {path: a};
    return {port: primitive(a), host: typeof(args[1]) === 'string' ? args[1] : undefined};
  };
  const deniedTarget = (t) => {
    if (t.path) {   // Node: a pipe when path is truthy
      const p = socketPathOf(StringCtor(t.path));
      return SetHas(socketPaths, p) ? p : null;
    }
    const host = canonicalHost(t.host);
    const port = NumberCtor(t.port);
    const loopback = anyLoopback && isLoopback(host);
    for (let i = 0; i < ENDPOINTS; i++) {
      const e = endpoints[i];
      if (e.port === port && (host === e.canonical || (e.loopback && loopback))) return `${host}:${port}`;
    }
    return null;
  };
  const refuseDenied = (socket, args) => {
    const target = deniedTarget(endpointOf(args));
    if (target == null) return;
    once('redis', target);
    if (socket._handle != null && socket.connecting) socket.destroy();
    const err = accessDenied(`a connection to the Redis endpoint ${target}`, name);
    own(err, 'code', 'EACCES');
    throw err;
  };
  const socketConnect = net.Socket.prototype.connect;
  lock(net.Socket.prototype, 'connect', function(...args) {
    args = copyArgs(args);
    refuseDenied(this, args);
    // what was checked is handed on with what was taken at load (#207)
    return ReflectApply(socketConnect, this, args);
  });
  // http, https, http2 and tls servers inherit this listen. Unlike
  // net.Socket it stays strict about handles: a module has no need to listen
  // on a handle, and nothing of Node's builds a server from one.
  // A handle given to listen (L1 round 4: not any prototype other than
  // Object's) is one of the kinds whose open(fd) is guarded: Node's listen
  // takes a TCP handle as its handle and reads any other's fd. It is passed
  // on as given, so audit reports it and the call runs as written; any other
  // object is copied, so Node never sees a handle the check did not. A kind
  // the lockdown could not take (reported at install) is copied as well,
  // and Node refuses the copy, which has neither a port nor a path
  // (ERR_INVALID_ARG_VALUE).
  const listen = net.Server.prototype.listen;
  const isListenHandle = (o) => {
    if (o == null || typeof(o) !== 'object') return false;
    for (let i = 0; i < HANDLE_PROTOTYPES.length; i++) if (ObjectIsPrototypeOf(HANDLE_PROTOTYPES[i], o)) return true;
    return false;
  };
  lock(net.Server.prototype, 'listen', function(...args) {
    const handle = isListenHandle(args[0]);
    if (!handle) args = copyArgs(args);
    if (handle || fdOrHandle(args[0])) adopt('a descriptor or handle (server.listen)');
    return ReflectApply(listen, this, args);
  });
  const dgram = require('dgram');
  const bind = dgram.Socket.prototype.bind;
  lock(dgram.Socket.prototype, 'bind', function(...args) {
    args = copyArgs(args);
    if (hasFd(args[0])) adopt('a descriptor (dgram bind)');
    return ReflectApply(bind, this, args);
  });
  // tty builds its handle from the fd itself, with no open(fd), so no
  // backstop sees a real constructor: prototype.constructor is the guard too.
  ['ReadStream', 'WriteStream'].forEach((key) => {
    const guarded = new Proxy(tty[key], {
      construct(target, args, newTarget) { adopt(`a descriptor (tty.${key})`); return ReflectConstruct(target, args, newTarget); },
      apply(target, self, args) { adopt(`a descriptor (tty.${key})`); return ReflectApply(target, self, args); }
    });
    lock(tty, key, guarded);
    lock(tty[key].prototype, 'constructor', guarded);
  });
  // An HTTP/2 server stream's respondWithFD(fd) sends a real descriptor's
  // contents (found by the plan 3 sweep). The stream prototype is not
  // exported: it is locked the first time a server stream appears, by a
  // listener that runs before any of the module's.
  const http2 = require('http2');
  let streamGuarded = false;
  const guardStream = (stream) => {
    const proto = ObjectGetPrototypeOf(stream);
    if (streamGuarded || proto == null || typeof(proto.respondWithFD) !== 'function') return;
    const respondWithFD = proto.respondWithFD;
    lock(proto, 'respondWithFD', function(...args) {
      adopt('a descriptor (http2 respondWithFD)');
      return ReflectApply(respondWithFD, this, args);
    });
    streamGuarded = true;
  };
  // (EventEmitter's prependListener as taken at load: one a module replaced
  // would never put the guard up)
  const guardSession = (session) => PrependListener(session, 'stream', guardStream);
  ['createServer', 'createSecureServer'].forEach((key) => {
    const create = http2[key];
    lock(http2, key, (...args) => {
      const server = ReflectApply(create, http2, args);
      PrependListener(server, 'session', guardSession);
      return server;
    });
  });
  if (typeof(http2.performServerHandshake) === 'function') {
    const handshake = http2.performServerHandshake;
    lock(http2, 'performServerHandshake', (...args) => {
      const session = ReflectApply(handshake, http2, args);
      guardSession(session);
      return session;
    });
  }
  HANDLE_PROTOTYPES.forEach((proto) => {
    const open = proto.open;
    lock(proto, 'open', function(...args) {
      adopt('a descriptor (handle open)');
      return ReflectApply(open, this, args);
    });
  });
  // The handle prototypes' connect and connect6 (found reviewing #177):
  // writable, module code could wrap them to swap the port or path that
  // net.Socket.prototype.connect had checked, and reach a denied endpoint or
  // socket path. Locked, and checking the destination themselves (TCP:
  // (req, address, port); Pipe: (req, path)), so a handle given a prototype
  // of its own that calls them is checked too. Every TCP connect ends here
  // with an address, so a name that resolved to a denied loopback endpoint
  // is caught here as well. The arguments are taken as primitives of the
  // types Node passes (anything else is EINVAL: a port object could read as
  // one port for the check and another for the native side), checked with
  // what was taken when this file loaded, and passed on exactly. A refusal
  // completes the connect's request with libuv's EACCES (refuseLater, below),
  // which net reports as the connect's error; reported
  // like the Redis check above. UDP's methods that take a destination are
  // locked as they are (the denial is of Redis over TCP and pipes).
  const uvCode = (want, fallback) => {
    for (const [code, [errName]] of require('util').getSystemErrorMap()) if (errName === want) return code;
    return fallback;
  };
  const UV_EACCES = uvCode('EACCES', -13);
  const UV_EINVAL = uvCode('EINVAL', -22);
  // A TCP refusal at the handle fails as the kernel's own failure would: the
  // connect starts nothing (no connect(2) is made, the handle stays
  // unconnected) and answers 0, and its request completes from the event
  // loop with the code, in the shape the native side calls it (status,
  // handle, request, readable, writable), so net reports the connect's error
  // where it reports any other. Returned at once, Node 22's http saw it as
  // an unhandled 'error' (its socket's listener comes a tick later), not
  // the request's own. The request's oncomplete is read once, here; one
  // that has none (a caller's own request) gets the code returned at once.
  // A Pipe connect ends here only where it isn't refused but answered with a
  // code (a path in the module's own folders that isn't there; under audit,
  // one outside them), on Windows, and where the Pipe request couldn't be
  // taken at load; a Pipe refusal otherwise goes to the kernel (connectOwn).
  const refuseLater = (handle, req, status) => {
    let done;
    try {
      done = (req != null && (typeof(req) === 'object' || typeof(req) === 'function')) ? req.oncomplete : undefined;
    } catch (e) {
      return status;
    }
    if (typeof(done) !== 'function') return status;
    // (scheduled by the setImmediate taken at load, never the global a module can replace)
    ReflectApply(SetImmediate, globalThis, [() => { ReflectApply(done, req, [status, handle, req, false, false]); }]);
    return 0;
  };
  // port -> {ipv4, ipv6}: the denied addresses for that port, in a
  // BlockList (native matching: every spelling of an address is the same)
  const byPort = new Map();
  // every denied endpoint's port has its list from install, a name's too (its
  // addresses come later, denyAddresses): nothing is ever set at call time
  for (const e of endpoints) if (!byPort.has(Number(e.port))) byPort.set(Number(e.port), new BlockList());
  // a port whose later address could not be added: denied whole
  const portsDenied = new Set();
  for (const e of endpoints) {
    if (!(net.isIPv4(e.canonical) || net.isIPv6(e.canonical) || e.loopback)) continue;   // a name: net's check
    const bl = byPort.get(Number(e.port));
    if (e.loopback) {
      bl.addSubnet('127.0.0.0', 8, 'ipv4');
      bl.addAddress('0.0.0.0', 'ipv4');
      bl.addAddress('::1', 'ipv6');
      bl.addAddress('::', 'ipv6');
      bl.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');
      bl.addAddress('::ffff:0.0.0.0', 'ipv6');
    } else if (net.isIPv4(e.canonical)) {
      bl.addAddress(e.canonical, 'ipv4');
      bl.addAddress(`::ffff:${e.canonical}`, 'ipv6');
    } else {
      bl.addAddress(e.canonical, 'ipv6');
    }
  }
  // Addresses the main thread resolved the denied name to later (a refresh,
  // lib/module-sandbox-config.js): added, never removed, so a worker that
  // started before a name resolved, or before it moved, is caught up. Only
  // ever more restrictive; the worker's message handler calls it.
  // A loopback address (a name that resolves to it) adds every loopback
  // spelling, as install does for a loopback endpoint; one that cannot be
  // added denies the whole port.
  const denyAddresses = (addresses, port) => {
    if (!ArrayIsArray(addresses) || typeof(port) !== 'number' || !NumberIsInteger(port)) return;
    const bl = MapGet(byPort, port);
    if (bl === undefined) return;   // not a denied endpoint's port
    for (let i = 0; i < addresses.length; i++) {
      const a = addresses[i];
      if (typeof(a) !== 'string') continue;
      try {
        if (isLoopbackHost(a)) {
          BlockListAddSubnet(bl, socketAddress('127.0.0.0', 'ipv4'), 8);
          BlockListAddAddress(bl, socketAddress('0.0.0.0', 'ipv4'));
          BlockListAddAddress(bl, socketAddress('::1', 'ipv6'));
          BlockListAddAddress(bl, socketAddress('::', 'ipv6'));
          BlockListAddSubnet(bl, socketAddress('::ffff:127.0.0.0', 'ipv6'), 104);
          BlockListAddAddress(bl, socketAddress('::ffff:0.0.0.0', 'ipv6'));
        } else if (NetIsIPv4(a)) {
          BlockListAddAddress(bl, socketAddress(a, 'ipv4'));
          BlockListAddAddress(bl, socketAddress(`::ffff:${a}`, 'ipv6'));
        } else if (NetIsIPv6(a)) {
          BlockListAddAddress(bl, socketAddress(a, 'ipv6'));
        }
      } catch (e) {
        SetAdd(portsDenied, port);
      }
    }
  };
  const tcpGuard = (original, family) => function(req, address, port, ...rest) {
    if (typeof(address) !== 'string' || typeof(port) !== 'number' || !NumberIsInteger(port) || port < 0 || port > 65535) return UV_EINVAL;
    if (SetHas(portsDenied, port)) {
      once('redis', `${address}:${port}`);
      return refuseLater(this, req, UV_EACCES);
    }
    const bl = MapGet(byPort, port);
    if (bl !== undefined) {
      let hit;
      // a SocketAddress of the guard's own making (socketAddress), never a
      // string Node would turn into one through Object.prototype; one that
      // cannot be made is refused
      try { hit = ReflectApply(BlockListCheck, bl, [socketAddress(address, family)]); } catch (e) { return UV_EINVAL; }
      if (hit) {
        once('redis', `${address}:${port}`);
        return refuseLater(this, req, UV_EACCES);
      }
    }
    return ReflectApply(original, this, [req, address, port, ...rest]);
  };
  // Every connect to a path on the system's file tree (not an abstract name;
  // on Windows, pipeGuard below) is asked about, in audit and
  // enforce, through opts.connectTarget(path) (lib/fs-broker/broker.js
  // connectTarget), once for each connect, its answer used for that connect
  // alone: the main thread looks at what the kernel reaches. So another path
  // to the Redis socket than the one denied -- a link to it or to its
  // folder, a /proc/self/root/... spelling, a hard link -- is told by the
  // file, and so is a path outside the module's folders. The answer: false,
  // connect by the path as given; on Linux, /proc/self/fd/N, the file the
  // main thread checked, held open for this connect, which is made by it
  // (whatever the module changes after the check, the connect lands on the
  // file checked) and then let go (opts.connectDone); ENOENT or ENOTDIR,
  // answered as the connect would; true, it is the socket: refused, reported
  // 'redis'. Each of the first three may come marked 'outside:': the
  // connect reaches outside the module's folders. It is reported
  // 'connect-outside', once for a path, in both modes; under enforce every
  // outcome but a connection is EACCES, and every refusal completes by one
  // route (connectOwn, NO_SOCKET), so neither the code nor how the connect
  // completes tells a module what a host path holds; under audit the
  // kernel's own answer stands. No asker, an asker that throws (the main
  // thread didn't answer), 'unchecked' (the main thread couldn't make the
  // check) or any other answer: refused, in both modes, and reported
  // 'connect-check' -- a check not made. Any answer but false and a pin may
  // carry, after '#', the number of a file the main thread holds while the
  // connect is made (heldOf), let go of as a pin is. A path refused here by
  // name, the Redis socket's, is asked about too, for that file alone.
  // The path asked about is the one the connect resolves: absolute as
  // given, or a relative one joined to the working folder, never with its
  // '..' taken as text (a worker can't change its working folder).
  const connectTarget = (opts != null && typeof(opts.connectTarget) === 'function') ? opts.connectTarget : null;
  const connectDone = (opts != null && typeof(opts.connectDone) === 'function') ? opts.connectDone : null;
  const PIN_DIR = '/proc/self/fd/';
  const OUTSIDE = 'outside:';
  const UV_ENOENT = uvCode('ENOENT', -2);
  const UV_ENOTDIR = uvCode('ENOTDIR', -20);
  // -> false, a pin's path, a libuv code to answer, true (the socket), or
  // null (refused: no check made); outside, whether it came marked
  const answerOf = (a) => {
    if (a === false || a === true) return a;
    if (a === 'ENOENT') return UV_ENOENT;
    if (a === 'ENOTDIR') return UV_ENOTDIR;
    if (typeof(a) === 'string' && StringStartsWith(a, PIN_DIR) && a.length > PIN_DIR.length) return a;
    return null;
  };
  // (a file the main thread holds while the connect is made, its number
  // after '#': let go of as a pin is, once the connect is made or refused --
  // connectDone. -> the answer without it, and its pin path, or null)
  const heldOf = (a) => {
    if (typeof(a) !== 'string') return {__proto__: null, a, held: null};
    const at = StringIndexOf(a, '#');
    if (at < 0) return {__proto__: null, a, held: null};
    const n = StringSlice(a, at + 1);
    let digits = n.length > 0;
    for (let i = 0; i < n.length; i++) {
      const c = StringCharCodeAt(n, i);
      if (c < 0x30 || c > 0x39) digits = false;
    }
    const rest = StringSlice(a, 0, at);
    // (a number that isn't one: no answer the main thread gives, refused)
    return {__proto__: null, a: digits ? (rest === 'true' ? true : rest) : null, held: digits ? `${PIN_DIR}${n}` : null};
  };
  const askTarget = (p) => {
    if (connectTarget == null) return {__proto__: null, answer: null, outside: false, held: null};
    let got;
    try {
      got = heldOf(connectTarget(p));
    } catch (e) {
      return {__proto__: null, answer: null, outside: false, held: null};
    }
    const a = got.a;
    if (typeof(a) === 'string' && StringStartsWith(a, OUTSIDE)) {
      const rest = StringSlice(a, OUTSIDE.length);
      const answer = rest === 'false' ? false : answerOf(rest);
      // (true marked outside is no answer the main thread gives)
      return {__proto__: null, answer: answer === true ? null : answer, outside: answer !== null && answer !== true, held: got.held};
    }
    return {__proto__: null, answer: answerOf(a), outside: false, held: got.held};
  };
  // Every Pipe connect is made with a request of the lockdown's own
  // (PIPE_REQUEST, taken at load). The caller's request's oncomplete is read
  // once; the lockdown's own request, given its own
  // fixed oncomplete (never a plain assignment), passes the outcome on to it,
  // once -- the native side's arguments by position: status, the handle, the
  // caller's request, readable, writable. With eacces, any failure is passed
  // on as EACCES, and one the native side returns at once (a path too long
  // for a socket's) is made again to NO_SOCKET, as every refusal is. A
  // caller's request with no oncomplete to call is answered at once, with no
  // connect made: EACCES with eacces, else EINVAL. The lockdown's own
  // requests are left out of what module code is handed (async hooks, the
  // active requests: as ports are, below). Where the request couldn't be
  // taken at load (install has reported it, and enforce doesn't start), the
  // caller's request goes as it is and a refusal completes later
  // (refuseLater).
  // -> what the native connect returned, or that code
  const ownRequests = new WeakMap();
  let makingOwn = false;
  const isOwnRequest = (v) => v != null && typeof(v) === 'object' && weakGet(ownRequests, v) === true;
  const connectOwn = (original, handle, req, target, extra, eacces) => {
    if (PIPE_REQUEST == null) {
      if (target === NO_SOCKET) return refuseLater(handle, req, UV_EACCES);
      const rc = ReflectApply(original, handle, [req, target, extra]);
      return (eacces && typeof(rc) === 'number' && rc < 0) ? UV_EACCES : rc;
    }
    let done;
    try {
      done = (req != null && (typeof(req) === 'object' || typeof(req) === 'function')) ? req.oncomplete : undefined;
    } catch (e) {
      done = undefined;
    }
    if (typeof(done) !== 'function') return eacces ? UV_EACCES : UV_EINVAL;
    let settled = false;
    // (the third argument is the lockdown's own request: the caller's goes in its place)
    const passOn = function(status, h, ownReq, readable, writable) {
      if (settled) return undefined;
      settled = true;
      return ReflectApply(done, req, [(eacces && typeof(status) === 'number' && status < 0) ? UV_EACCES : status, h, req, readable, writable]);
    };
    const start = (to) => {
      let mine;
      makingOwn = true;
      try {
        mine = new PIPE_REQUEST();
      } finally {
        makingOwn = false;
      }
      weakSet(ownRequests, mine, true);
      ObjectDefineProperty(mine, 'oncomplete', {__proto__: null, value: passOn, writable: false, configurable: false, enumerable: true});
      return ReflectApply(original, handle, [mine, to, extra]);
    };
    const rc = start(target);
    if (!eacces || typeof(rc) !== 'number' || rc >= 0) return rc;
    if (target === NO_SOCKET) return UV_EACCES;
    // (Windows: no connect made to NO_SOCKET, as for every refusal there)
    if (IS_WIN32) return refuseLater(handle, req, UV_EACCES);
    const again = start(NO_SOCKET);
    return (typeof(again) === 'number' && again < 0) ? UV_EACCES : again;
  };
  // A Pipe refusal goes to the kernel, as a connect the kernel refuses
  // does: made to '/', no socket and never one, and failing there, its
  // failure EACCES (connectOwn). So the handle gets a socket and the request
  // completes where any failed connect's does, whatever the refusal: what is
  // or isn't at a path outside the module's folders, a check not made and the
  // Redis socket complete alike. (Windows: refuseLater, no connect made.)
  const NO_SOCKET = '/';
  // Windows: a name in the pipe namespace -- \\.\pipe\ or \\?\pipe\, either
  // slash, any case -- with a name after it whose every step the system's
  // path rules keep as written, and no control character in it. Any other
  // name the system would open as something else: under enforce it is
  // refused with no connect made. (On the name as given, which is what the
  // native side opens: a resolved path can read as one in the namespace
  // when the name isn't. Some names the system would keep there are refused
  // too: refused is the side to err on.)
  const PIPE_NAMESPACE = /^[\\/][\\/][.?][\\/]pipe[\\/]/i;
  const inPipeNamespace = (name) => {
    if (RegExpExec(PIPE_NAMESPACE, name) === null) return false;
    let last = 92;
    for (let i = 9; i <= name.length; i++) {
      const c = i < name.length ? StringCharCodeAt(name, i) : 92;
      if (c < 32 || ((c === 47 || c === 92) && (last === 47 || last === 92 || last === 46 || last === 32))) return false;
      last = c;
    }
    return true;
  };
  // (its arguments by position, never spread: a spread runs the array
  // iterator, which module code can have replaced, between the answer and
  // the connect; Node passes two, a third is carried as bindGuard does)
  const pipeGuard = (original) => function(req, where, extra) {
    if (typeof(where) !== 'string') return UV_EINVAL;
    const handle = this;
    const refuse = () => (IS_WIN32 ? refuseLater(handle, req, UV_EACCES) : connectOwn(original, handle, req, NO_SOCKET, extra, true));
    const abstract = StringStartsWith(where, '\0');
    const p = abstract ? where : pathResolve(CWD, where);
    // (shown as the path asked about, its '..' kept as the connect resolves
    // it, cut as a module's text is; counted once by the path resolved)
    const asked = IS_WIN32 ? p : (StringStartsWith(where, '/') ? where : `${CWD}/${where}`);
    if (SetHas(socketPaths, p)) {
      once('redis', p);
      if (abstract || IS_WIN32) return refuse();
      // (asked as any other path is, only for the file the main thread holds
      // while the connect is made, so this refusal is made as theirs are)
      const {answer: a, held} = askTarget(asked);
      try {
        return refuse();
      } finally {
        if (connectDone != null) {
          const pinned = typeof(a) === 'string' && StringStartsWith(a, PIN_DIR) ? a : null;
          if (held != null) try { connectDone(held); } catch (e) { /* the broker's close lets go of it */ }
          if (pinned != null) try { connectDone(pinned); } catch (e) { /* the broker's close lets go of it */ }
        }
      }
    }
    if (abstract && !IS_WIN32) return connectOwn(original, handle, req, where, extra, false);
    // (Windows: no pipe is in a module's folders, so every connect there is
    // one outside them, whatever its path's form, a name starting with NUL
    // included, with nothing to ask)
    const {answer: a, outside, held} = IS_WIN32 ? {__proto__: null, answer: false, outside: true, held: null} : askTarget(asked);
    try {
      return pipeAnswered(original, handle, req, where, extra, p, asked, a, outside, refuse);
    } finally {
      if (held != null && connectDone != null) {
        try { connectDone(held); } catch (e) { /* the broker's close lets go of it */ }
      }
    }
  };
  // (pipeGuard, past its ask: the connect as the answer has it)
  const pipeAnswered = (original, handle, req, where, extra, p, asked, a, outside, refuse) => {
    if (a === true) {
      once('redis', p, StringSlice(asked, 0, 200));
      return refuse();
    }
    if (a === null) {
      once('connect-check', p, StringSlice(asked, 0, 200));
      return refuse();
    }
    const refused = outside && refuses('connect-outside');
    if (outside) once('connect-outside', p, StringSlice(asked, 0, 200));
    if (refused && IS_WIN32 && !inPipeNamespace(where)) return refuse();
    if (typeof(a) === 'number') return refused ? refuse() : refuseLater(handle, req, a);
    // (the connect is made inside this call -- libuv's connect(2) -- so the
    // pin can go as it returns, whatever it returned or threw)
    try {
      return connectOwn(original, handle, req, a === false ? where : a, extra, refused);
    } finally {
      if (a !== false && connectDone != null) {
        try { connectDone(a); } catch (e) { /* the broker's close lets go of it */ }
      }
    }
  };
  if (HANDLES.TCP != null) {
    if (typeof(HANDLES.TCP.connect) === 'function') lock(HANDLES.TCP, 'connect', tcpGuard(HANDLES.TCP.connect, 'ipv4'));
    if (typeof(HANDLES.TCP.connect6) === 'function') lock(HANDLES.TCP, 'connect6', tcpGuard(HANDLES.TCP.connect6, 'ipv6'));
  }
  if (HANDLES.Pipe != null && ObjectHasOwn(HANDLES.Pipe, 'connect') && typeof(HANDLES.Pipe.connect) === 'function') lock(HANDLES.Pipe, 'connect', pipeGuard(HANDLES.Pipe.connect));
  // The Pipe prototype's bind: where every listen on a path or pipe ends --
  // net, http, https, http2 and tls servers, any spelling of a Windows pipe,
  // an abstract name, a handle built from an instance's constructor. A
  // module has no need to serve on a path (the runtime serves its tools).
  // Reported ('listen-path': a relative name resolved from the process's
  // directory, as socketPathOf resolves a connect's -- on Windows the bind
  // takes such a name as a pipe name, never a file, so the path shown there
  // is only where it would be as a file; an abstract name with @ for its
  // NUL, which no resolved path starts with; cut to 200 characters, as a
  // require's name is, since the name is the module's own);
  // under enforce, and under audit with --hardened, refused with libuv's
  // EACCES, which a missing folder gets anyway, so nothing is made and
  // nothing learned; under plain audit run as written. The name is taken as the string Node passes (anything else is
  // EINVAL) and passed on exactly, with the arguments after it by position
  // (never through an iterator module code could have replaced). The main
  // thread, where the runtime's own session socket listens, never installs
  // this.
  const LISTEN_REFUSED = {};
  const bindGuard = (original) => function(name, a, b) {
    if (typeof(name) !== 'string') {
      once('listen-path', `a ${typeof(name)}`);
      return UV_EINVAL;
    }
    // (on Windows a name that isn't a path of its own -- no leading \\ --
    // is shown as given: resolving it would read the process's live folder
    // for a drive, which the module can change)
    const whole = StringStartsWith(name, '\0') ? `@${StringSlice(name, 1)}`
      : (IS_WIN32 && !StringStartsWith(name, '\\\\') ? name : socketPathOf(name));
    try {
      violate('listen-path', whole, () => LISTEN_REFUSED, StringSlice(whole, 0, 200));
    } catch (e) {
      if (e === LISTEN_REFUSED) return UV_EACCES;
      throw e;
    }
    return ReflectApply(original, this, [name, a, b]);
  };
  if (HANDLES.Pipe != null && ObjectHasOwn(HANDLES.Pipe, 'bind') && typeof(HANDLES.Pipe.bind) === 'function') lock(HANDLES.Pipe, 'bind', bindGuard(HANDLES.Pipe.bind));
  if (HANDLES.UDP != null) {
    ['connect', 'connect6', 'send', 'send6'].forEach((key) => {
      if (typeof(HANDLES.UDP[key]) === 'function') lock(HANDLES.UDP, key, HANDLES.UDP[key]);
    });
  }

  // Files written by native code, past the broker: diagnostic reports, the
  // compile cache, and source maps (which make Node read .map files).
  const procReport = process.report;
  // Its settings (F4-2). excludeEnv and excludeNetwork are the worker's own in
  // Node: set on here, once, so no report Node builds in this worker (a
  // getReport, a writeReport, one it writes on its own at a fatal error) has
  // the process's environment in it or makes host lookups. compact is the
  // process's. A module sees all three as values of its own: read and set
  // freely (detect-libc sets excludeNetwork around its getReport, then puts it
  // back), a boolean as Node takes, never reaching the real ones. Every other
  // setting (directory, filename, signal, reportOn*, and any Node adds) is
  // locked: refused under enforce, reported under audit.
  const reportKeys = ReflectOwnKeys(procReport);
  const moduleView = {__proto__: null};
  for (let i = 0; i < reportKeys.length; i++) {
    const key = reportKeys[i];
    const d = ObjectGetOwnPropertyDescriptor(procReport, key);
    if (d == null || typeof(d.set) !== 'function') continue;
    if (key === 'compact' || key === 'excludeNetwork' || key === 'excludeEnv') {
      moduleView[key] = ReflectApply(d.get, procReport, []) === true;
      if (key !== 'compact') ReflectApply(d.set, procReport, [true]);
      ObjectDefineProperty(procReport, key, {__proto__: null, get: () => moduleView[key], enumerable: true, configurable: false, set: (v) => {
        // Node's own check, and its own error (ERR_INVALID_ARG_TYPE), for
        // anything but a boolean: its setter validates before it sets
        if (typeof(v) !== 'boolean') {
          ReflectApply(d.set, procReport, [v]);
          throw new TypeErrorCtor(`The "${StringCtor(key)}" property must be of type boolean`);
        }
        moduleView[key] = v;
      }});
      continue;
    }
    ObjectDefineProperty(procReport, key, {__proto__: null, get: d.get, enumerable: true, configurable: false, set: (v) => {
      violate('report', StringCtor(key), () => accessDenied(`process.report.${StringCtor(key)}`, name));
      ReflectApply(d.set, procReport, [v]);
    }});
  }
  // A written report: refused under enforce; under audit, which guards no
  // file (audited reads run too), written as Node writes it, with the
  // worker's environment and network excluded, in the PROCESS's compact: the
  // module's own compact is not lent to the process for the call, as two
  // workers writing at once could leave the process's changed for good
  const writeReport = procReport.writeReport;
  lock(procReport, 'writeReport', (...args) => {
    violate('report', StringCtor(args[0] != null ? args[0] : ''), () => accessDenied('process.report.writeReport', name));
    return ReflectApply(writeReport, procReport, args);
  });
  // A report read in the worker (F4-2): Node builds it from the process, not
  // the worker, so it held the process's own environment and command line
  // (the --redisUrl and --dbUrl passwords, --debugKey, every token in the
  // server's environment), its working directory, its open handles and the
  // paths of everything it loaded, whatever env the worker was given. In
  // every mode it answers with what redactedReport keeps. It is not refused:
  // native-addon loaders such as detect-libc read its header's runtime facts,
  // and libc's name among the shared objects.
  const getReport = procReport.getReport;
  if (typeof(getReport) === 'function') lock(procReport, 'getReport', (...args) => redactedReport(ReflectApply(getReport, procReport, args)));
  ['enableCompileCache', 'flushCompileCache'].forEach((key) => {
    const original = Module[key];
    if (typeof(original) !== 'function') return;
    lock(Module, key, (...args) => {
      violate('compile-cache', key, () => accessDenied(`module.${key}`, name));
      return ReflectApply(original, Module, args);
    });
  });
  [[process, 'setSourceMapsEnabled'], [Module, 'setSourceMapsSupport']].forEach(([obj, key]) => {
    const original = obj[key];
    if (typeof(original) !== 'function') return;
    lock(obj, key, (...args) => {
      violate('source-maps', key, () => accessDenied(key, name));
      return ReflectApply(original, obj, args);
    });
  });

  // F4-7: V8 checks a code cache against its source's length only, so a
  // cache made for one source runs in place of another of that length: code
  // the module never showed, where any check of its source would look. Every
  // vm route that takes options is given a copy of the module's own ones
  // (read once, on no prototype, so one put on Object.prototype is never
  // taken): under enforce without cachedData and produceCachedData (a module
  // compiles from its source; only speed is lost), the script marked
  // cachedDataRejected; under audit as given, and reported. The vm object is
  // the runtime's too (it uses none), and an import's named exports are
  // synced to it.
  // (every key the options have, own or inherited, strings and symbols,
  // each taken from the first object along their prototype chain that has
  // it, stopping at Object.prototype and Function.prototype, at most 32
  // deep, and read once: an option a later Node adds still reaches it, and
  // one planted on Object.prototype is never taken. cachedData and
  // produceCachedData are present when not undefined, as Node reads them;
  // under enforce a valid one (a buffer view; a boolean) is dropped, an
  // invalid one handed on, so Node refuses it as it would. hadData: a cache
  // was dropped, which alone marks the script rejected. The high review of
  // #440.)
  // (under --hardened too: a code cache is bytes V8 takes as compiled code,
  // past every check made in JavaScript, as native code is; still reported)
  const dropsCache = enforce || hardened;
  const ObjectProto = Object.prototype;
  const FunctionProto = Function.prototype;
  const ArrayProto = Array.prototype;
  const optionKeys = (given) => {
    const keys = [];
    const seen = new SetCtor();
    let o = given;
    for (let depth = 0; o != null && o !== ObjectProto && o !== FunctionProto && o !== ArrayProto && depth < 32; depth++) {
      const own = ReflectOwnKeys(o);
      for (let i = 0; i < own.length; i++) {
        if (SetHas(seen, own[i])) continue;
        SetAdd(seen, own[i]);
        ObjectDefineProperty(keys, keys.length, {__proto__: null, value: own[i], writable: true, enumerable: true, configurable: true});
      }
      o = ObjectGetPrototypeOf(o);
    }
    return keys;
  };
  const vmOptions = (given) => {
    // (any object or function: Node reads options off either; anything else
    // handed on for Node's own type error; the second round on #440)
    if (given == null || (typeof(given) !== 'object' && typeof(given) !== 'function')) return {__proto__: null, options: given, had: false, hadData: false};
    // (the copy the kind given, so Node's own type check answers it as it
    // would the original: a function where Node takes one, an array or a
    // function refused where Node refuses them; the review of the second
    // round)
    let copy;
    if (typeof(given) === 'function') copy = ObjectSetPrototypeOf(() => {}, null);
    else if (ArrayIsArray(given)) copy = ObjectSetPrototypeOf([], null);
    else copy = {__proto__: null};
    let had = false;
    let hadData = false;
    const keys = optionKeys(given);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = given[k];
      if (k === 'cachedData' && v !== undefined && ArrayBufferIsView(v)) {
        had = true;
        hadData = true;
        if (dropsCache) continue;
      } else if (k === 'produceCachedData' && typeof(v) === 'boolean') {
        if (v === true) had = true;
        if (dropsCache) continue;
      }
      // (an array's length is its own, never a configurable copy)
      if (k === 'length' && ArrayIsArray(copy)) continue;
      ObjectDefineProperty(copy, k, {__proto__: null, value: v, writable: true, enumerable: true, configurable: true});
    }
    if (had) once('vm', 'cachedData');
    return {__proto__: null, options: copy, had, hadData};
  };
  const vmArgs = (args, at) => {
    const a = [];
    for (let i = 0; i < args.length; i++) ObjectDefineProperty(a, i, {__proto__: null, value: args[i], writable: true, enumerable: true, configurable: true});
    const o = vmOptions(a[at]);
    if (a.length > at) ObjectDefineProperty(a, at, {__proto__: null, value: o.options, writable: true, enumerable: true, configurable: true});
    return {__proto__: null, args: a, dropped: dropsCache && o.hadData};
  };
  const rejected = (made, dropped) => {
    if (dropped && made != null && (typeof(made) === 'object' || typeof(made) === 'function')) {
      try { ObjectDefineProperty(made, 'cachedDataRejected', {__proto__: null, value: true, writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
    }
    return made;
  };
  // (what vm is given in place of its own, held at the end of install as
  // the loader's statics are: under audit a reporting accessor, under
  // enforce a locked value; the high review of #440)
  const vmPending = [];
  const vmHeld = (key, value) => { ObjectDefineProperty(vmPending, vmPending.length, {__proto__: null, value: [key, value], writable: true, enumerable: true, configurable: true}); };
  // A view of one of vm's classes: a Proxy over a shadow function of its
  // own, with the class's own properties (length, name, statics) and its
  // prototype object, whose own prototype is Function.prototype, so no
  // prototype of the view leads past it (Node's native ContextifyScript
  // beneath Script, vm.Module beneath the module classes) and freezing it
  // never touches Node's class. A newTarget that is any view is its class
  // (Node's own checks, an abstract vm.Module's included, see what they
  // would). The class's prototype constructor names the view; `beneath`
  // repoints the one below it too (Script's native class, not vm.Module,
  // which is public). (The medium passes on PR 3; the high review of #440.)
  const viewOf = new MapCtor();
  const viewTarget = (newTarget, View, Orig) => {
    if (newTarget === View) return Orig;
    const of = MapGetP(viewOf, newTarget);
    return of !== undefined ? of : newTarget;
  };
  const makeView = (Orig, name, onConstruct, beneath) => {
    let View = null;
    const shadow = {[name]: function() {}}[name];
    // (its prototype defined as the class's, never left to the copy below:
    // failing that, the lockdown fails)
    ObjectDefineProperty(shadow, 'prototype', {__proto__: null, value: Orig.prototype, writable: false, enumerable: false, configurable: false});
    const statics = ReflectOwnKeys(Orig);
    for (let i = 0; i < statics.length; i++) {
      const k = statics[i];
      if (k === 'caller' || k === 'arguments' || k === 'prototype') continue;
      const d = ObjectGetOwnPropertyDescriptor(Orig, k);
      if (d == null) continue;
      try { ObjectDefineProperty(shadow, k, d); } catch (e) { /* the shadow's own, kept */ }
    }
    View = new ProxyCtor(shadow, {__proto__: null,
      construct: (target, args, newTarget) => onConstruct(args, viewTarget(newTarget, View, Orig)),
      apply: () => { throw new TypeError(`Class constructor ${name} cannot be invoked without 'new'`); }
    });
    MapSetP(viewOf, View, Orig);
    // (a class whose prototype constructor can't be repointed leads past
    // its view: enforce doesn't start, audit says so and goes on)
    try { ObjectDefineProperty(Orig.prototype, 'constructor', {__proto__: null, value: View, writable: true, enumerable: false, configurable: true}); } catch (e) {
      if (refusesStart) throw new Error(`module sandbox: cannot guard vm.${name}'s prototype constructor; ${notStarting}`);
      report('unguarded', `vm.${name}'s prototype constructor (not repointed to its view)`);
    }
    if (beneath) {
      const below = ObjectGetPrototypeOf(Orig.prototype);
      if (below != null && below !== ObjectProto && ObjectHasOwn(below, 'constructor')) {
        ObjectDefineProperty(below, 'constructor', {__proto__: null, value: View, writable: true, enumerable: false, configurable: true});
      }
    }
    return View;
  };
  const ScriptOrig = vmLib.Script;
  if (typeof(ScriptOrig) === 'function') {
    const ScriptView = makeView(ScriptOrig, 'Script', (args, newTarget) => {
      const c = vmArgs(args, 1);
      return rejected(ReflectConstruct(ScriptOrig, c.args, newTarget), c.dropped);
    }, true);
    vmHeld('Script', ScriptView);
    // (and vm.createScript, which makes Node's own Script directly: through
    // the view, as new vm.Script does; the second round on #440)
    // (a function as Node's is: named, and callable with new)
    if (typeof(vmLib.createScript) === 'function') {
      const createScript = function createScript(code, options) {
        return ReflectConstruct(ScriptView, [code, options], ScriptView);
      };
      vmHeld('createScript', createScript);
    }
  }
  // vm's module classes exist only with --experimental-vm-modules, which a
  // worker inherits from the server's own Node flags: each takes a cache by
  // more routes than a view can close. Under enforce, and under --hardened
  // (a cache is compiled code), they are deleted from module code's vm (the
  // key gone, so feature detection falls back); under audit each is a view
  // that says its use (a module enforce would break), unfiltered.
  for (const key of ['SourceTextModule', 'SyntheticModule', 'Module']) {
    const Orig = vmLib[key];
    if (typeof(Orig) !== 'function') continue;
    if (dropsCache) {
      if (!ReflectDeleteProperty(vmLib, key)) vmHeld(key, undefined);
      continue;
    }
    vmHeld(key, makeView(Orig, key, (args, newTarget) => {
      once('vm', `${key} (--experimental-vm-modules: removed under enforce)`);
      return ReflectConstruct(Orig, args, newTarget);
    }, false));
  }
  for (const [key, at] of [['compileFunction', 2], ['runInThisContext', 1], ['runInContext', 2], ['runInNewContext', 2]]) {
    const orig = vmLib[key];
    if (typeof(orig) !== 'function') continue;
    vmHeld(key, (...args) => {
      const c = vmArgs(args, at);
      return rejected(ReflectApply(orig, vmLib, c.args), c.dropped && key === 'compileFunction');
    });
  }

  // 2. Process controls. process.exit stays: in a worker it ends only this module.
  PROCESS_CONTROLS.forEach((key) => {
    const original = process[key];
    if (typeof(original) !== 'function') return;
    lock(process, key, (...args) => {
      violate(`process.${key}`, key, () => accessDenied(`process.${key}`, name));
      return ReflectApply(original, process, args);
    });
  });

  // 2b. No port through a listing or an async resource (the review of #186,
  // HIGH 1): the worker's port to the main thread, the file bridge's and
  // Node's own are MessagePorts, and holding one would post past the
  // envelope. In audit and enforce alike, like pinPort: nothing a module
  // legitimately does needs a port from these. The runtime runs the
  // callbacks it dispatches from a port in a scope of its own
  // (lib/port-scope.js), so executionAsyncResource() there is not the port;
  // here, every route that still hands out resources leaves ports out.
  // Node's stdio port posts through MessagePort.prototype as well: pinned
  // like the worker's own. And module code never gets the streams that hold
  // it: process.stdout, stderr and stdin, console's, and _rawDebug go to
  // runtime-owned streams whose output reaches the main thread bounded
  // (lib/worker-stdio.js).
  if (STDIO_PORT != null) pinPort(STDIO_PORT);
  if (!isMainThread) workerStdio.installModuleStdio(name);
  ['_getActiveHandles', '_getActiveRequests'].forEach((key) => {
    const original = process[key];
    if (typeof(original) !== 'function') return;
    lock(process, key, (...args) => {
      const list = withoutPorts(ReflectApply(original, process, args));
      const out = [];
      for (let i = 0; i < list.length; i++) if (!isOwnRequest(list[i])) own(out, out.length, list[i]);
      return out;
    });
  });
  // A port's stand-in, the same object for the same port (code that keys
  // context on the resource still finds its own).
  const standIns = new WeakMap();
  const standIn = (port) => {
    let s = weakGet(standIns, port);
    if (s === undefined) { s = Object.create(null); weakSet(standIns, port, s); }
    return s;
  };
  const executionAsyncResource = asyncHooks.executionAsyncResource;
  lock(asyncHooks, 'executionAsyncResource', () => {
    const r = executionAsyncResource();
    return (isPort(r) || isOwnRequest(r)) ? standIn(r) : r;
  });
  const createHook = asyncHooks.createHook;
  lock(asyncHooks, 'createHook', (callbacks) => {
    if (callbacks == null || typeof(callbacks.init) !== 'function') return createHook(callbacks);
    // Node takes the callbacks once, here, and calls each with the hook as
    // `this`: so does the wrapper.
    const init = callbacks.init;
    const wrapped = {init: function(id, type, trigger, resource) { return ReflectApply(init, this, [id, type, trigger, (makingOwn || isPort(resource) || isOwnRequest(resource)) ? standIn(resource) : resource]); },
      before: callbacks.before, after: callbacks.after, destroy: callbacks.destroy, promiseResolve: callbacks.promiseResolve};
    return createHook(wrapped);
  });

  // 4 (reduced `module`). Served in enforce in place of the real one, and in
  // audit under --hardened: the real one's statics (_stat, _findPath,
  // _readPackage, findPackageJSON) read through Node's bindings, past the
  // file broker.
  const reducesModule = enforce || hardened;
  const REDUCED = Object.freeze({
    builtinModules: Module.builtinModules.slice(),
    isBuiltin:      Module.isBuiltin,
    createRequire:  (from) => {
      let file = null;
      try { file = fromPath(from); } catch (e) { file = null; }
      if (file == null || !inside(file)) {
        violate('require', StringCtor(file != null ? file : from), () => notFound(StringCtor(from)));
      }
      return ReflectApply(ModuleCreateRequire, Module, [file]);
    },
    // The two statics resolve-from and import-fresh use, confined (the
    // compatibility PR after #194's PR 3): lookup paths only for a virtual
    // directory inside the module's root, and only those inside it, nothing
    // for any other; a resolution only through the locked
    // Module._resolveFilename, identity's: under enforce with every refusal
    // enforce has and a module file answered by its virtual name, never a
    // host path; under audit with --hardened as audit's own, the one
    // module.constructor reaches (docs/security-model.md, its known limit).
    _nodeModulePaths: (dir) => {
      const out = [];
      if (typeof(dir) !== 'string' || virtualRoot == null) return out;
      // (a directory given with one trailing separator is that directory:
      // the separator dropped before it is judged, as Node's own list drops
      // it; #480's high, round 1, item 4)
      let v = fromWin(dir);
      if (typeof(v) === 'string' && v.length > 1 && StringEndsWith(v, '/')) v = StringSlice(v, 0, -1);
      if (typeof(v) !== 'string' || StringIndexOf(v, '\\') !== -1 || ReflectApply(PathPosixResolve, null, [v]) !== v) return out;
      if (!(v === virtualRoot || StringStartsWith(v, `${virtualRoot}/`))) return out;
      // (Node's own list for the directory in the form the host's path
      // module takes: on Windows the virtual drive's, whichever form was
      // given -- '/app/x' alone would be resolved against the current drive)
      const asked = (PATH_SEP === '\\' && virtualDrive != null) ? `${virtualDrive}:${swapped(v, '/', '\\')}` : v;
      const all = ReflectApply(ModuleNodeModulePaths, Module, [asked]);
      for (let i = 0; i < all.length; i++) {
        const p = fromWin(all[i]);
        if (typeof(p) === 'string' && (p === virtualRoot || StringStartsWith(p, `${virtualRoot}/`))) {
          ObjectDefineProperty(out, out.length, {__proto__: null, value: all[i], writable: true, enumerable: true, configurable: true});
        }
      }
      return out;
    },
    // (Module._resolveFilename's own: a data property under enforce; under
    // audit the reporting accessor held() made, whose getter gives the
    // runtime's kept value, as the seal reads it)
    _resolveFilename: (request, parent, isMain, options) => {
      const own = dataOf(Module, '_resolveFilename');
      return ReflectApply(own !== undefined ? own : Module._resolveFilename, Module, [request, parent, isMain, options]);
    }
  });
  lock(globalThis, REDUCED_MODULE, REDUCED);
  // The reduced `module`, as the resolve hook below serves it: to require as
  // CommonJS, and to import as an ES module, with its names as named
  // exports. Served as an ES module where it can be, an import never comes
  // through Module._load (whose fourth argument the wrapper below drops:
  // from Node 24.21 the CommonJS translator would load it with no parent,
  // which no hook knew, #406's high review).
  const REDUCED_CJS = 'countinghouse-lockdown:module';
  const REDUCED_ESM = 'countinghouse-lockdown:module-esm';
  // (CommonJS unless the request is an import: a require whose conditions
  // can't be read still gets the object itself)
  const reducedFor = (esm) => (esm ? {url: REDUCED_ESM, format: 'module', shortCircuit: true} : {url: REDUCED_CJS, format: 'commonjs', shortCircuit: true});
  // A CommonJS parent always gets the CommonJS form, its conditions
  // whatever they say: on Node 22.16 and 24.0 a require in a CommonJS file
  // whose source a load hook gave is resolved with the import conditions,
  // and Node then takes CommonJS exports from what it loaded (an ES module
  // has none: the require threw). A CommonJS file's own import('module')
  // gets the same form, its names listed below for Node's export scan.
  // (identity's one test of a require, through the handle the worker holds;
  // the conditions alone without it)
  const isRequireOf = (opts != null && typeof(opts.isRequire) === 'function') ? opts.isRequire : null;
  const asImport = (specifier, context) => {
    if (isRequireOf != null) {
      let said = null;
      try { said = isRequireOf(specifier, context); } catch (e) { said = null; }
      if (said === true) return false;
    }
    return resolveShim.hasCondition(context, 'import');
  };
  // every name the real `module` exports, so an import of any links: the
  // reduced one's own, and undefined for the rest (a package that imports
  // findPackageJSON behind a feature check still loads)
  // (every own name of Node's module, enumerable or not: a few are made
  // non-enumerable when they are locked, and an import of one must link)
  const reducedNames = [...new Set(ObjectKeys(REDUCED).concat(ReflectOwnKeys(Module).filter((k) => typeof(k) === 'string')))]
    .filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== 'default');
  const reducedEsmSource = `const m = globalThis[Symbol.for('countinghouse.lockdown.module')];\nexport default m;\n${
    reducedNames.map((k) => `export const ${k} = m.${k};`).join('\n')}\n`;
  // the CommonJS form: the object itself, and its names where Node's export
  // scan finds them (never run), so an import of it links each name too
  const reducedCjsSource = `module.exports = globalThis[Symbol.for("countinghouse.lockdown.module")];\nif (0) {\n${
    reducedNames.map((k) => `  exports.${k} = 0;`).join('\n')}\n}\n`;

  const getBuiltinModule = process.getBuiltinModule;
  if (typeof(getBuiltinModule) === 'function') {
    lock(process, 'getBuiltinModule', (id) => {
      // read once, as a string: what is checked is what Node is given
      const given = StringCtor(id);
      const b = bare(given);
      // Node's own answer for an id it does not know is undefined.
      const refusedAs = isBuiltin(given) ? refusedInAuditAs(b) : null;
      if (refusedAs != null) {
        once('builtin', b);
        throw accessDenied(`the ${refusedAs} module`, name);
      }
      if (isBuiltin(given) && !builtinAllowed(b)) {
        once('builtin', b);
        if (refuses('builtin') || SetHas(NOT_FOUND_IN_AUDIT, b)) return undefined;
      }
      if (b === 'module' && reducesModule) return REDUCED;
      return ReflectApply(getBuiltinModule, process, [given]);
    });
  }

  // 3 and 4. The require boundary and blocked built-ins. Registered through
  // the resolve shim, which below Node 24.15 also runs this hook for
  // require.resolve and createRequire().resolve (lib/resolve-shim.js).
  resolveShim.registerHooks(Module.registerHooks, {
    resolve(specifier, context, nextResolve) {
      const b = bare(specifier);
      // (after the seal every resolution is module code's: the runtime makes
      // none, Node's own of an imported CommonJS file is a module file's, and
      // a parent that names a runtime file, forged, handed over or made by
      // createRequire, is module code holding it; #194's PR 2)
      // (under audit, inside a runtime load the net reported, one from a
      // file outside the root is that load's own: the library's own
      // requires, each not said again against the module)
      const moduleCode = fromModule(context.parentURL) || (sealed && (runtimeLate === 0 || lateSpoiled));
      // its own scheme, for a re-resolution (which has no parent, Node's
      // CommonJS translator's): judged by the parent's place alone, so a
      // module file's own request of it is refused and reported as any
      // other, and a parentless one served, unreported (the reduced module
      // is what a module file's require('module') is anyway)
      if (!fromModule(context.parentURL) && (specifier === REDUCED_CJS || specifier === REDUCED_ESM)) return reducedFor(specifier === REDUCED_ESM);
      if (isBuiltin(specifier)) {
        // Blocked for every caller: hooks run on each built-in require, and
        // countinghouse's own worker code took what it needs before lockdown,
        // except the libraries it loads on first use (lib/lazy-require.js),
        // whose first call test/sandbox/40 makes under enforce.
        const refusedAs = refusedInAuditAs(b);
        if (refusedAs != null) {
          once('builtin', b);
          throw accessDenied(`the ${refusedAs} module`, name);
        }
        if (SetHas(NOT_FOUND_IN_AUDIT, b)) {
          once('builtin', b);
          throw notFound(specifier);
        }
        if (!builtinAllowed(b)) violate('builtin', b, () => notFound(specifier));
        if (moduleCode && SetHas(WATCHED, b)) once('uses', b);
        if (moduleCode && b === 'module' && reducesModule) {
          return reducedFor(asImport(specifier, context));
        }
        return nextResolve(specifier, context);
      }
      let resolved = null;
      try {
        resolved = nextResolve(specifier, context);
      } catch (e) {
        // A sandboxed worker's env never has NODE_PATH
        // (lib/module-permissions.js), so such a require fails on its own.
        // Still report the attempt, and in enforce say why it failed.
        if (moduleCode && e && e.code === 'MODULE_NOT_FOUND' && reachesLib(specifier)) {
          violate('require', specifier, () => notFound(specifier));
        }
        throw e;
      }
      if (moduleCode && typeof(resolved.url) === 'string' &&
          !(StringStartsWith(resolved.url, 'file:') && inside(fileURLToPath(resolved.url)))) {
        const what = StringSlice(StringCtor(specifier), 0, 200);
        violate('require', what, () => notFound(what));
      }
      return resolved;
    },
    load(hookUrl, context, nextLoad) {
      // (inside the late load's window, Node's wrapper checked again here,
      // just before Node compiles this file, as well as when its load
      // began: the review of #434's round 4; only after the seal, as the
      // window is, and the install's own loads run here before it)
      if (sealed && runtimeLate > 0) checkLateWrapper();
      if (hookUrl === REDUCED_CJS) {
        return {format: 'commonjs', shortCircuit: true, source: reducedCjsSource};
      }
      if (hookUrl === REDUCED_ESM) return {format: 'module', shortCircuit: true, source: reducedEsmSource};
      return nextLoad(hookUrl, context);
    }
  });
  if (opts != null && typeof(opts.beforeLock) === 'function') opts.beforeLock(Module.registerHooks);
  // Below 24.15, Module._resolveFilename is the shim's way in: locked like
  // the routes below under enforce (where the file broker has already
  // wrapped and locked it); under audit the shim stays unlocked, as on
  // 24.15 and later, and _resolveFilename is held below as the other
  // statics are (a replacement reported, never taking effect; F7).
  if (enforce) resolveShim.lock();
  // No later hook may run ahead of ours (except the one just handed over).
  ['registerHooks', 'register'].forEach((key) => {
    lock(Module, key, () => {
      violate(`module.${key}`, key, () => accessDenied(`module.${key}`, name));
    });
  });
  // Module._load takes a fourth, internal argument that skips the resolve
  // hooks, where the built-in gate above and the file broker's bound live
  // (shouldSkipModuleHooks; from Node 24.21 also a resolution handed over,
  // `resolved`, and `source` compiled under any filename: #194's review,
  // B1). Module code reaches _load (module.constructor), so in both modes it
  // is a wrapper that forwards exactly (request, parent, isMain), and every
  // load it makes runs the hooks, apart from what Node answers from its own
  // caches (what a module can plant there, and what a parent it forges
  // decides, is #194's: its PR 1 leaves the runtime no load after the
  // lockdown for either to reach). A gate in the load hook alone would not
  // do: given `resolved`, that hook is shown whatever URL the caller chose.
  // Node's own callers that pass the argument (an imported CommonJS file,
  // from the ESM translators) run the hooks again too, with no parent: the
  // file broker answers such a file by its lasting grant
  // (lib/fs-broker/identity.js), and the hook above its own scheme.
  //
  // A request that is no string, or isMain (only Node's own start of the
  // worker uses it, before the lockdown), is refused under enforce, with a
  // line; under audit it is reported, and the request made a string, once,
  // and isMain passed as given.
  const originalLoad = Module._load;
  // the runtime's own Modules, taken at the lockdown (seal, below)
  let genuine = null;
  const dataOf = (o, key) => {
    const d = ObjectGetOwnPropertyDescriptor(o, key);
    return (d != null && ObjectHasOwn(d, 'value')) ? d.value : undefined;
  };
  const said = (request, problem) => {
    const shown = typeof(request) === 'string' ? StringSlice(request, 0, 200) : `a ${typeof(request)}`;
    if (enforce) {
      once('require', `${shown} (${problem})`);
      throw notFound(shown);
    }
    once('require', `${shown} (${problem})`);
  };
  // (audit only: inside lazy-require's own load after the lockdown, the one
  // the runtime makes there (a module with no net's first request), which
  // the net let through and reported, how deep; the resolutions it makes
  // from files outside the module's root are the library's own, not the
  // module's. Any other runtime parent opens no window: module code holding
  // one is said as module code.)
  let runtimeLate = 0;
  let lazyRequireModule = null;
  // (the window opens once, for lazy-require's own request of
  // postman-request, and only while Node's wrapper of a file's source is
  // still its own: a Module.wrap or Module.wrapper module code set, which
  // Node's non-configurable accessors let it, would run module code inside
  // the window; the review of e0f39de9)
  let lateOpened = false;
  let lateSpoiled = false;
  const WRAP_AT_LOAD = Module.wrap;
  const WRAPPER_AT_LOAD = [Module.wrapper[0], Module.wrapper[1]];
  // (the very object, too: a Proxy module code set in its place could
  // answer Node's strings and still not be Node's; PR 3)
  const WRAPPER_OBJECT_AT_LOAD = Module.wrapper;
  // (inside the window: a change closes it for the rest, said)
  const checkLateWrapper = () => {
    if (lateSpoiled || loaderAsAtLoad()) return;
    lateSpoiled = true;
    once('require', 'Module.wrap set during the runtime\'s late load (its window closed)');
    if (onLateLoad != null) { try { onLateLoad(-1); } catch (e) { /* identity's own */ } }
  };
  // (the wrapper's entries read by descriptor: an accessor module code put
  // on one never runs, and counts as a change)
  const loaderAsAtLoad = () => {
    try {
      const w = Module.wrapper;
      if (Module.wrap !== WRAP_AT_LOAD || w == null || w !== WRAPPER_OBJECT_AT_LOAD) return false;
      const keys = ReflectOwnKeys(w);
      if (keys.length !== 3) return false;
      const d0 = ObjectGetOwnPropertyDescriptor(w, '0');
      const d1 = ObjectGetOwnPropertyDescriptor(w, '1');
      return d0 != null && d1 != null && ObjectHasOwn(d0, 'value') && ObjectHasOwn(d1, 'value') &&
        d0.value === WRAPPER_AT_LOAD[0] && d1.value === WRAPPER_AT_LOAD[1];
    } catch (e) {
      return false;
    }
  };
  // What that load put in the cache, outside the module's root, moved out
  // when it ends, as the seal moved the rest (A): module code finds none of
  // its Modules, so none is a parent it can load through; each is one of
  // the runtime's own from then on (the net's), its parent cut.
  // (only what that load added: an entry outside the root already there, a
  // file module code itself required under audit, stays as it was)
  // (by key and Module: one the load put in place of an entry already
  // there is the load's)
  // (every entry, inside the root too: a new one there made with a runtime
  // parent has that parent cut)
  const outsideKeys = () => {
    const before = new MapCtor();
    const cache = Module._cache;
    const keys = ReflectOwnKeys(cache);
    for (let i = 0; i < keys.length; i++) MapSetP(before, keys[i], dataOf(cache, keys[i]));
    return before;
  };
  // (and the load's parent's children put back as they were: Node adds a
  // Module it loads, or finds cached, to its parent's, and the parent is one
  // of the runtime's)
  const sweepLate = (before, parent, parentChildren) => {
    const cache = Module._cache;
    const keys = ReflectOwnKeys(cache);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (MapHasP(before, key) && MapGetP(before, key) === dataOf(cache, key)) continue;
      if (typeof(key) === 'string' && inside(key)) {
        // (a module file the load made: kept, but no runtime parent)
        const made = dataOf(cache, key);
        let was = null;
        try { was = (made != null && ModuleParentGet != null) ? ReflectApply(ModuleParentGet, made, []) : null; } catch (e) { was = null; }
        if (was != null && genuine != null && SetHas(genuine, was)) {
          if (ModuleParentSet != null) { try { ReflectApply(ModuleParentSet, made, [undefined]); } catch (e) { /* its own */ } }
          try { ObjectDefineProperty(made, 'parent', {__proto__: null, value: undefined, writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
        }
        continue;
      }
      const own = MapHasP(before, key) ? MapGetP(before, key) : undefined;
      const m = dataOf(cache, key);
      // (an entry the load put in place of one already there: that one put
      // back, the module's own as it had it)
      if (own !== undefined) cache[key] = own;
      else delete cache[key];
      if (m == null || typeof(m) !== 'object') continue;
      if (genuine != null) SetAdd(genuine, m);
      if (ModuleParentSet != null) { try { ReflectApply(ModuleParentSet, m, [undefined]); } catch (e) { /* its own */ } }
      try { ObjectDefineProperty(m, 'parent', {__proto__: null, value: undefined, writable: false, enumerable: true, configurable: false}); } catch (e) { /* its own */ }
      // (and its children emptied, as the seal empties a runtime Module's:
      // none leads on to another; the review of #434's round 4, E4)
      try { ObjectDefineProperty(m, 'children', {__proto__: null, value: [], writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
    }
    // (the parent's children as they were before the load: Node adds what
    // it loads, or finds cached, to a runtime parent's)
    if (parent != null && typeof(parent) === 'object' && ArrayIsArray(parentChildren)) {
      try { ObjectDefineProperty(parent, 'children', {__proto__: null, value: parentChildren, writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
    }
  };
  // (identity's own mark of it, through the handle the worker holds)
  const onLateLoad = (opts != null && typeof(opts.onLateLoad) === 'function') ? opts.onLateLoad : null;
  const load = function _load(request, parent, isMain) {
    let late = false;
    let netted = false;
    // The net (#194's PR 2): after the lockdown the runtime loads nothing
    // (its PR 1), so a load with one of the runtime's own Modules as its
    // parent (the genuine set, taken at the lockdown) is module code's,
    // holding such a Module, or a runtime load PR 1 missed: refused under
    // enforce, with one line in both modes (a built-in is no file: the
    // resolve hook's gate decides it)
    if (genuine != null && parent != null && (typeof(parent) === 'object' || typeof(parent) === 'function') && SetHas(genuine, parent)
        && !(typeof(request) === 'string' && isBuiltin(request))) {
      // (the one exception: a listed third-party lazy require, its answer
      // as it was at the lockdown, never compiled or resolved again)
      const hit = MapGetP(lazyHits, parent);
      if (hit != null && request === hit.request) return hit.exports;
      const shown = typeof(request) === 'string' ? StringSlice(request, 0, 200) : `a ${typeof(request)}`;
      violate('require', `${shown} (a load by the runtime after the lockdown)`, () => notFound(shown));
      netted = true;
      late = !lateOpened && lazyRequireModule != null && parent === lazyRequireModule && request === 'postman-request' && loaderAsAtLoad();
      if (late) lateOpened = true;
    }
    if (typeof(request) !== 'string') {
      said(request, 'a request that is no string');
      request = StringCtor(request);
    }
    if (isMain) said(request, 'as the main module');
    // (inside the window, Node's wrapper of a file's source checked before
    // each file it loads: one module code sets there, from a getter the
    // library reads, closes the window for the rest, said)
    if (runtimeLate > 0) checkLateWrapper();
    if (!netted) return ReflectApply(originalLoad, this, [request, parent, !enforce && isMain]);
    const before = outsideKeys();
    let parentChildren = null;
    if (parent != null && typeof(parent) === 'object') {
      const c = dataOf(parent, 'children');
      if (ArrayIsArray(c)) {
        parentChildren = [];
        for (let k = 0; k < c.length; k++) parentChildren[parentChildren.length] = c[k];
      }
    }
    // (a load the net let through, under audit: what it put in the cache
    // moved out after it, window or not)
    let marked = false;
    if (late) runtimeLate += 1;
    try {
      if (late && onLateLoad != null) { onLateLoad(1); marked = true; }
      return ReflectApply(originalLoad, this, [request, parent, !enforce && isMain]);
    } finally {
      if (late) runtimeLate -= 1;
      if (marked && !lateSpoiled) { try { onLateLoad(-1); } catch (e) { /* identity's own */ } }
      sweepLate(before, parent, parentChildren);
    }
  };
  // Held: under enforce, locked; a property this lockdown must hold that
  // something has already made non-configurable, and isn't what it would
  // hold, means it can't guard it, so (as for the other internals it can't
  // guard) it doesn't start. Under audit, held too (#434's Fable pass, F7):
  // an accessor whose setter reports a replacement and keeps the runtime's,
  // since Node hands each of these the runtime's own Modules; a dependency
  // that patches one (proxyquire, an APM hook, module-alias) needs off. An
  // assignment on another object that inherits it (`someModule.load = fn`)
  // is that object's own.
  // A property locked to a value (non-writable, non-configurable,
  // enumerable as it was: Node finds a file by the extensions it lists). One
  // already non-configurable that holds this value is made read-only as it
  // is (a function's prototype is writable but not configurable); one that
  // holds another value can't be guarded: under enforce the lockdown doesn't
  // start, under audit it is said. held() under enforce, and the seal's
  // statics in both modes (#194's PR 2), use it.
  // What the lockdown holds, by object and key, with its name: under audit
  // a redefinition of one is reported (Object.defineProperty and the like,
  // below), as an assignment is by the accessor (the review of e0f39de9:
  // audit reports what it stops)
  const guarded = new MapCtor();
  // (each key's label and the rule it is said under: 'vm' for vm's, else
  // 'require')
  const guard = (target, key, label, rule = 'require') => {
    let keys = MapGetP(guarded, target);
    if (keys == null) {
      keys = new MapCtor();
      MapSetP(guarded, target, keys);
    }
    MapSetP(keys, key, {__proto__: null, label, rule});
  };
  const guardedLabel = (target, key) => {
    if (target == null || (typeof(target) !== 'object' && typeof(target) !== 'function')) return null;
    const keys = MapGetP(guarded, target);
    if (keys == null) return null;
    const held = MapGetP(keys, key);
    return held === undefined ? null : held;
  };
  // Under audit a held property is an accessor whose setter reports and
  // keeps the runtime's value: Node calls the loader's with the runtime's
  // own Modules (a load's genuine parent, the Module it loads), so one
  // module code put in place would be handed them (#434's Fable pass, F7),
  // and the statics are the runtime's (S). Non-configurable, as under
  // enforce; a write on another object (one Module's own load) is that
  // object's.
  const reportingAccessor = (target, key, value, label, d, rule = 'require') => {
    let replaced = 0;
    ObjectDefineProperty(target, key, {__proto__: null, enumerable: d == null || d.enumerable === true, configurable: false,
      get: () => value,
      set: function(fn) {
        if (this !== target) {
          try { ObjectDefineProperty(this, key, {__proto__: null, value: fn, writable: true, enumerable: true, configurable: true}); } catch (e) { /* not set */ }
          return;
        }
        replaced += 1;
        once(rule, `${label} replaced${replaced > 1 ? ` (${replaced})` : ''} (the runtime's kept)`);
      }});
  };
  const lockValue = (target, key, value, label, rule = 'require') => {
    const d = ObjectGetOwnPropertyDescriptor(target, key);
    if (d != null && d.configurable !== true) {
      if (ObjectHasOwn(d, 'value') && d.value === value) {
        if (d.writable === true) ObjectDefineProperty(target, key, {__proto__: null, writable: false});
        guard(target, key, label, rule);
        return;
      }
      if (refusesStart) throw new Error(`module sandbox: cannot guard ${label} (already locked by something else); ${notStarting}`);
      report('unguarded', `${label} (already locked by something else)`);
      return;
    }
    guard(target, key, label, rule);
    if (!enforce) {
      reportingAccessor(target, key, value, label, d, rule);
      return;
    }
    ObjectDefineProperty(target, key, {__proto__: null, value, writable: false, configurable: false, enumerable: d == null || d.enumerable === true});
  };
  const held = (target, key, value, label, rule = 'require') => {
    // (the key's own rule, for what audit says of it: a vm key's under 'vm'
    // wherever it is held, a locked one included)
    if (enforce) {
      lockValue(target, key, value, label, rule);
      return;
    }
    const d = ObjectGetOwnPropertyDescriptor(target, key);
    if (d != null && d.configurable !== true) {
      // (under --hardened as under enforce: the runtime's own value, locked
      // where it is, or the start is refused)
      if (hardened) {
        lockValue(target, key, value, label, rule);
        return;
      }
      report('unguarded', `${label} (already locked by something else)`);
      return;
    }
    guard(target, key, label, rule);
    reportingAccessor(target, key, value, label, d, rule);
  };
  held(Module, '_load', load, '_load');
  held(Module, '_resolveFilename', Module._resolveFilename, '_resolveFilename');
  // what compiles a load's file: a replacement would run inside every load
  // Node makes, the runtime's included (#406's reviews)
  held(Module.prototype, 'load', Module.prototype.load, 'Module.prototype.load');
  // The handlers that compile what a load reads ('.node' is locked above,
  // with the native loader), and the table itself: Node picks the longest
  // extension a filename ends in, so a new one ('.min.js') would take over a
  // file the runtime asks for. In both modes the table takes no new
  // extension and the property is locked (a handler's replacement is
  // reported under audit, by held).
  const extensions = Module._extensions;
  const installedExtensions = ReflectOwnKeys(extensions);
  for (let i = 0; i < installedExtensions.length; i++) {
    const ext = installedExtensions[i];
    if (ext !== '.node' && typeof(dataOf(extensions, ext)) === 'function') held(extensions, ext, dataOf(extensions, ext), `Module._extensions['${StringCtor(ext)}']`);
  }
  // (in both modes, S: the table takes no new extension and the property
  // is locked. What module code reaches is a view of it that reports a key
  // added, redefined or removed and refuses it, where the table alone would
  // drop it silently or throw unsaid; an assignment to a held handler goes
  // through to its accessor, which reports it. The review of e0f39de9.)
  ObjectPreventExtensions(extensions);
  const tableView = new ProxyCtor(extensions, {
    __proto__: null,
    set: (t, key, value) => {
      // (a held handler: its accessor reports under audit; under enforce
      // it is a locked value, so said here)
      if (ObjectHasOwn(t, key)) {
        const done = ReflectApply(ReflectSet, null, [t, key, value, t]);
        // (said in both modes when refused: a locked handler, '.node', has
        // no accessor of its own to say it under audit; PR 3)
        if (!done) once('require', `Module._extensions[${StringCtor(key)}] replaced (refused)`);
        return done;
      }
      once('require', `Module._extensions[${StringCtor(key)}] added (refused)`);
      return false;
    },
    defineProperty: (t, key) => {
      once('require', `Module._extensions[${StringCtor(key)}] ${ObjectHasOwn(t, key) ? 'redefined' : 'added'} (refused)`);
      return false;
    },
    deleteProperty: (t, key) => {
      if (ObjectHasOwn(t, key)) once('require', `Module._extensions[${StringCtor(key)}] removed (refused)`);
      return !ObjectHasOwn(t, key);
    }
  });
  lockValue(Module, '_extensions', tableView, 'Module._extensions');
  // Under audit a redefinition of anything held (Object.defineProperty,
  // Object.defineProperties, Reflect.defineProperty) is reported, then
  // handed on as given: it fails as it would, the property being
  // non-configurable, but is said, as an assignment is
  if (!enforce) {
    // (the key as the engine takes it, converted once, by a computed key,
    // and that key handed on: an object's toString runs once, so it can't
    // answer one thing here and another there) -> the key
    // (only for a target that is an object: the engine refuses any other
    // before it converts the key, so neither is done here)
    const said = (target, key) => {
      if (target == null || (typeof(target) !== 'object' && typeof(target) !== 'function')) return key;
      const k = (typeof(key) === 'symbol' || typeof(key) === 'string') ? key : ReflectOwnKeys({__proto__: null, [key]: 0})[0];
      const held = guardedLabel(target, k);
      if (held != null) once(held.rule, `${held.label} redefined (the runtime's kept)`);
      return k;
    };
    // (and Object.prototype's own definers, which define as defineProperty
    // does)
    for (const name of ['__defineGetter__', '__defineSetter__']) {
      const original = ObjectGetOwnPropertyDescriptor(Object.prototype, name);
      if (original == null || typeof(original.value) !== 'function') continue;
      const definer = original.value;
      ObjectDefineProperty(Object.prototype, name, {__proto__: null, value: {[name](key, fn) {
        // (a definer that isn't a function is refused by the engine first)
        return ReflectApply(definer, this, [typeof(fn) === 'function' ? said(this, key) : key, fn]);
      }}[name], writable: true, enumerable: false, configurable: true});
    }
    // (a descriptor that is no object is refused by the engine: no report)
    const isDesc = (desc) => desc != null && (typeof(desc) === 'object' || typeof(desc) === 'function');
    ObjectDefineProperty(Object, 'defineProperty', {__proto__: null, value: function defineProperty(target, key, desc) {
      return ReflectApply(ObjectDefinePropertyLive, Object, [target, isDesc(desc) ? said(target, key) : key, desc]);
    }, writable: true, enumerable: false, configurable: true});
    ObjectDefineProperty(Reflect, 'defineProperty', {__proto__: null, value: function defineProperty(target, key, desc) {
      return ReflectApply(ReflectDefinePropertyLive, Reflect, [target, isDesc(desc) ? said(target, key) : key, desc]);
    }, writable: true, enumerable: false, configurable: true});
    // (props read once, as the engine reads them, into a copy that is what
    // is defined: a Proxy that answered one set of keys here and another to
    // the engine would define what was never said; PR 3)
    ObjectDefineProperty(Object, 'defineProperties', {__proto__: null, value: function defineProperties(target, props) {
      if (target == null || (typeof(target) !== 'object' && typeof(target) !== 'function') ||
          props == null || (typeof(props) !== 'object' && typeof(props) !== 'function')) {
        return ReflectApply(ObjectDefinePropertiesLive, Object, [target, props]);
      }
      const copy = {__proto__: null};
      const keys = ReflectOwnKeys(props);
      for (let i = 0; i < keys.length; i++) {
        const d = ObjectGetOwnPropertyDescriptor(props, keys[i]);
        if (d == null || d.enumerable !== true) continue;
        const desc = props[keys[i]];
        ObjectDefineProperty(copy, keys[i], {__proto__: null, value: desc, writable: true, enumerable: true, configurable: true});
        if (isDesc(desc)) said(target, keys[i]);
      }
      return ReflectApply(ObjectDefinePropertiesLive, Object, [target, copy]);
    }, writable: true, enumerable: false, configurable: true});
    // (and Reflect.deleteProperty, which fails on anything held as the
    // delete operator does; the operator itself can't be watched: PR 3)
    const ReflectDeletePropertyLive = Reflect.deleteProperty;
    ObjectDefineProperty(Reflect, 'deleteProperty', {__proto__: null, value: function deleteProperty(target, key) {
      if (target != null && (typeof(target) === 'object' || typeof(target) === 'function')) {
        const k = (typeof(key) === 'symbol' || typeof(key) === 'string') ? key : ReflectOwnKeys({__proto__: null, [key]: 0})[0];
        const held = guardedLabel(target, k);
        if (held != null) once(held.rule, `${held.label} removed (the runtime's kept)`);
        return ReflectApply(ReflectDeletePropertyLive, Reflect, [target, k]);
      }
      return ReflectApply(ReflectDeletePropertyLive, Reflect, [target, key]);
    }, writable: true, enumerable: false, configurable: true});
  }

  // The error class a module reaches through any error it is given
  // (e.constructor): its statics are how the runtime answers and encodes a
  // handler's failure (answerable, replyFields, fromModule, ...), and the
  // catalogue's getters say what a code means. Frozen (the prototype
  // non-extensible, its getters fixed, review of #45), so a module cannot
  // replace them in its worker to pass a catalogue code off as the
  // runtime's (d2b; the brand itself, lib/countinghouse-error.js ISSUED, is
  // private to that file).
  const {CountinghouseError} = errorsModule;
  ['kind', 'retryable', 'httpStatus', 'mcpCode'].forEach((key) => {
    const d = Object.getOwnPropertyDescriptor(CountinghouseError.prototype, key);
    if (d != null && d.configurable === true) Object.defineProperty(CountinghouseError.prototype, key, {get: d.get, enumerable: d.enumerable, configurable: false});
  });
  Object.preventExtensions(CountinghouseError.prototype);
  Object.freeze(CountinghouseError);
  // issue(), which brands an error as the runtime's, leaves the exports a
  // module can reach (require.cache holds this very object): the runtime
  // files that issue took it when they loaded, handler-ctx.js among them,
  // loaded with this file (above) so it has (the high review of #45: a
  // module found it through require.cache, under enforce too).
  delete errorsModule.issue;

  // 5. CHUtil's own routes out (global in every worker, lib/lean-worker.js).
  const CHUtil = global.CHUtil;
  if (CHUtil != null) {
    const loadFile = CHUtil.loadFile;
    lock(CHUtil, 'loadFile', (file) => {
      // resolved once, and that path both checked and read
      const resolved = pathResolve(StringCtor(file));
      if (!inside(resolved)) violate('loadFile', resolved, () => notFound(resolved));
      return ReflectApply(loadFile, CHUtil, [resolved]);
    });
    // Reports (and in enforce refuses) one URL. Returns an error to refuse.
    const checkHref = (href) => {
      const parsed = hostPort(href);
      const host = parsed != null ? parsed.host : null;
      const port = parsed != null ? parsed.port : null;
      if (host == null || !hostAllowed(cfg.net, host, port)) {
        once('net', `${host}:${port}`);
        if (enforce) return accessDenied(`network access to ${host}:${port}`, name);
      }
      return null;
    };
    const request = CHUtil.request;
    // A refused request answers as postman-request's own call would, a
    // Request-like object, never undefined, so module code that streams or
    // builds one gets the refusal, not a TypeError (the register's "post-rel
    // request refusal shape", from #425): a stand-in made from the one
    // frozen prototype (makeStandInProto), its emitter fields defined as
    // EventEmitter's init sets them (EMITTER_FIELDS, a fresh null-prototype
    // _events), its uri and method from what was asked. The refusal is its
    // 'error', on setImmediate (when postman-request starts its own request),
    // to every 'error' listener, the callback among them as postman-request
    // binds it; heard then, it is delivered, and a later listener gets
    // nothing; unheard, the first listener added later gets it, once; with
    // none, nothing is emitted (never an unhandled 'error' that would end the
    // worker; the refusal is reported either way). After abort(), nothing.
    const refused = (what, callback, given) => {
      const denied = accessDenied(`network access to ${what}`, name);
      const req = ObjectCreate(standInProto);
      for (let i = 0; i < EMITTER_FIELDS.length; i++) {
        const key = EMITTER_FIELDS[i][0];
        const d = EMITTER_FIELDS[i][1];
        const value = key === '_events' ? ObjectCreate(null) : (key === CAPTURE_KEY ? ReflectApply(CaptureRejectionsGet, EventEmitterCtor, []) === true : d.value);
        ObjectDefineProperty(req, key, {__proto__: null, value, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable});
      }
      // its methods its own too, writable, as a Request's are assignable: the
      // frozen prototype stays everyone's, and a module that wraps one of
      // its own (req.emit = wrap(req.emit)) never meets a read-only
      // inherited property (the medium on the high round of #474, 1)
      for (let i = 0; i < standInMethods.length; i++) {
        ObjectDefineProperty(req, standInMethods[i][0], {__proto__: null, value: standInMethods[i][1], writable: true, enumerable: false, configurable: true});
      }
      const st = {__proto__: null, aborted: false, unheard: null, pending: false};
      WeakMapSet(STAND_IN_STATE, req, st);
      own(req, 'uri', requestUriOf(given));
      own(req, 'method', requestMethodOf(given));
      own(req, 'headers', {});
      own(req, '_aborted', false);
      if (typeof(callback) === 'function') ReflectApply(EmitterAddFns[0][1], req, ['error', callback]);
      ReflectApply(SetImmediate, globalThis, [() => {
        if (st.aborted) return;
        if (EmitterListenerCount(req, 'error') > 0) EmitterEmit(req, 'error', denied);
        else st.unheard = denied;
      }]);
      return req;
    };
    // what was asked, as the stand-in shows it: the uri as a URL-like
    // {href} when it was given as a string (or as an object with its own
    // string href), else null; the method as given, else GET. Read only
    // from the checked copy's own data (never an accessor of module code's)
    const requestUriOf = (given) => {
      let v = given;
      if (given != null && typeof(given) === 'object') {
        const u = ObjectGetOwnPropertyDescriptor(given, 'uri');
        const l = ObjectGetOwnPropertyDescriptor(given, 'url');
        // (as normaliseRequestOptions: uri != null ? uri : url; the reviewer's round 2, 3)
        v = (u != null && ObjectHasOwn(u, 'value') && u.value != null) ? u.value : (l != null && ObjectHasOwn(l, 'value') ? l.value : undefined);
      }
      // a string, or an object's own string href; a URL object's fields are
      // never read (its getters can run module code: above), so it gives null
      let href = null;
      if (typeof(v) === 'string') href = v;
      else if (v != null && typeof(v) === 'object') {
        const h = ObjectGetOwnPropertyDescriptor(v, 'href');
        href = (h != null && ObjectHasOwn(h, 'value') && typeof(h.value) === 'string') ? h.value : null;
      }
      if (href == null) return null;
      // as postman-request's own uri is a parsed URL: its parts, from URL
      // as taken at load (the medium on the high round of #474, 5); a plain,
      // mutable object, made by a literal (no module accessor runs on a
      // literal's own data), so 'to ' + uri or uri.hasOwnProperty works as
      // on a real one (the reviewer's round 2, 2)
      // url.parse's fields, as postman-request's uri has them (its medium, 4):
      // the port only as written (WHATWG drops a default one), an IPv6
      // hostname unbracketed, query and hash without their marks, auth
      const out = {protocol: null, slashes: null, auth: null, host: null, port: null, hostname: null, hash: null, search: null, query: null,
        pathname: null, path: null, href};
      let parsed = null;
      try { parsed = new URLCtor(href); } catch (e) { parsed = null; }
      if (parsed != null) {
        // (matched on the string as both parsers read it: leading and
        // trailing C0 controls and spaces stripped, tabs and newlines
        // removed; with no literal scheme://, a backslash form say, the port
        // URL gives, the reviewer's final high on #474, 1)
        const written = RegExpExec(AUTHORITY_PORT, cleanedHref(href));
        const hostname = URLHostname(parsed);
        const search = URLSearch(parsed);
        const hash = URLHash(parsed);
        const user = URLUsername(parsed);
        const pass = URLPassword(parsed);
        out.protocol = URLProtocol(parsed);
        out.slashes = true;
        out.auth = user === '' && pass === '' ? null : (pass === '' ? user : `${user}:${pass}`);
        const urlPort = URLPort(parsed);
        out.port = written != null ? (written[1] != null && written[1] !== '' ? written[1] : null) : (urlPort === '' ? null : urlPort);
        out.hostname = StringStartsWith(hostname, '[') ? StringSlice(hostname, 1, -1) : hostname;
        out.host = out.port != null ? `${hostname}:${out.port}` : hostname;
        out.hash = hash === '' ? null : hash;
        out.search = search === '' ? null : search;
        out.query = search === '' ? null : StringSlice(search, 1);
        out.pathname = URLPathname(parsed);
        out.path = out.pathname + search;
      }
      return out;
    };
    const requestMethodOf = (given) => {
      if (given == null || typeof(given) !== 'object') return 'GET';
      const m = ObjectGetOwnPropertyDescriptor(given, 'method');
      return (m != null && ObjectHasOwn(m, 'value') && typeof(m.value) === 'string') ? m.value : 'GET';
    };
    // CHUtil.request(uri, [options], callback), its arguments put together
    // as postman-request's initParams does (a function second is the
    // callback; an object second is copied, uri on top; else uri alone),
    // into the one options value checked and handed on, so a second
    // argument is never handed on unchecked (Fable's check of #425).
    // copy(value): what is read of an options value (enforce: own keys;
    // audit: postman-request's own copy).
    const combined = (uri, options, callback, copy) => {
      if (typeof(options) === 'function') return {given: copy(uri), callback: options};
      if (options !== null && typeof(options) === 'object') {
        const given = copy(options);
        own(given, 'uri', uri);
        return {given, callback};
      }
      return {given: copy(uri), callback};
    };
    const ownCopy = (v) => {
      if (v == null || (typeof(v) !== 'object' && typeof(v) !== 'function')) return v;
      const out = {__proto__: null};
      const keys = ObjectKeys(v);
      for (let i = 0; i < keys.length; i++) own(out, keys[i], v[keys[i]]);
      return out;
    };
    // the callback postman-request would call: the positional one, else the
    // options' own callback (its initParams: callback || params.callback)
    const callbackIn = (given, cb) => (typeof(cb) === 'function' ? cb
      : (given != null && (typeof(given) === 'object' || typeof(given) === 'function') && typeof(given.callback) === 'function' ? given.callback : undefined));
    // (the stand-ins' prototype, made now, before any module code runs)
    if (standInProto == null) standInProto = makeStandInProto();
    lock(CHUtil, 'request', (uri, options, callback) => {
      // a worker that only validates a module: no request, in either mode
      // (cfg.noRequests, lib/lean-worker.js; #425's final review)
      if (cfg.noRequests === true) {
        once('net', 'a request while validating');
        const validating = combined(uri, options, callback, ownCopy);
        const cb = callbackIn(validating.given, validating.callback);
        return refused('a request while validating', cb, validating.given);
      }
      if (enforce) {
        // only the checked own keys, each read once, are handed on
        const combinedArgs = combined(uri, options, callback, ownCopy);
        const given = combinedArgs.given;
        const cb = callbackIn(given, combinedArgs.callback);
        const result = normaliseRequestOptions(given, cfg.net, (target) => once('net', target));
        if (result.refusal != null) {
          once('net', result.refusal);
          return refused(result.refusal, cb, given);
        }
        return ReflectApply(request, CHUtil, [result.options, cb]);
      }
      // Audit hands on what postman-request itself would read (its extend's
      // copy: every enumerable key, own or inherited, each read once), made
      // once, here, and reports over that same copy: what is reported is
      // what is sent (an inherited proxy, a getter that changes its value).
      const combinedArgs = combined(uri, options, callback, flatRequestOptions);
      const flat = combinedArgs.given;
      const cb = combinedArgs.callback;
      // Audit previews enforce, so what it reports is what is sent (the
      // reviewer on #474): the target is read once (requestTarget: the key
      // postman-request picks, an object's href once), and what is handed on
      // is what enforce would send, its normalised href as uri. A target
      // that can't be read or parsed is reported invalid and nothing is
      // handed on as uri, so postman-request contacts nothing (the medium on
      // its last commits, 1 to 4). So an object uri goes as its href, never
      // by its own host fields.
      let sent = flat;
      if (flat != null && (typeof(flat) === 'object' || typeof(flat) === 'string')) {
        const own0 = typeof(flat) === 'string' ? {__proto__: null, uri: flat} : flat;
        const target = requestTarget(own0);
        const parsed = target != null ? hostPort(target) : null;
        if (typeof(flat) === 'string') {
          sent = parsed != null ? parsed.href : undefined;
        } else {
          ReflectDeleteProperty(flat, 'url');
          own(flat, 'uri', parsed != null ? parsed.href : undefined);
        }
      }
      const result = normaliseRequestOptions(sent === undefined ? {__proto__: null} : sent, cfg.net, (target) => once('net', target));
      if (result.refusal != null) once('net', result.refusal);
      return ReflectApply(request, CHUtil, [sent, cb]);
    });
  }
  // vm's wrappers held as the loader's statics are (under audit a
  // replacement reported and never taking, under enforce locked), and
  // every builtin patched by now: an import's named exports synced to them,
  // last (the high review of #440)
  for (let i = 0; i < vmPending.length; i++) held(vmLib, vmPending[i][0], vmPending[i][1], `vm.${StringCtor(vmPending[i][0])}`, 'vm');
  seal();
  // (after the seal too, which changes node:module's and node:process's
  // exports: an import's named exports see what module code is left)
  if (typeof(Module.syncBuiltinESMExports) === 'function') ReflectApply(Module.syncBuiltinESMExports, Module, []);
  return {denyAddresses: denyAddresses};

  // 6. The runtime's own modules, out of module code's reach (#194's PR 2),
  // last, when everything the runtime will use is loaded (its PR 1):
  // A: every require.cache entry of a file outside the module root moved
  //    out (into a private Map, the exports as they are now) and deleted
  //    from the real cache, in place; Module._cache then locked, still that
  //    object. Every require.cache, module code's and a runtime file's own,
  //    is it, so util.inspect, which reads past any view, finds no runtime
  //    file in it (Revision 6, blocking 1);
  // C: each runtime Module's parent and children emptied; no main module
  //    (process.mainModule undefined, so a module file's require.main too);
  // S: the loader's statics locked, in both modes (_load, _resolveFilename,
  //    Module.prototype.load and the extension handlers held as above):
  //    _pathCache a view that lists nothing, keeping only module-root files
  //    privately, the resolver's helpers, require and _compile,
  //    Module.prototype, and the extensions table, which takes no new key
  //    and whose property is held.
  function seal() {
    const cache = Module._cache;
    const modules = new SetCtor();
    const kept = [];
    const runtimeKeys = [];
    // (first every entry sorted, before anything is deleted)
    const keys = ReflectOwnKeys(cache);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const m = dataOf(cache, key);
      if (typeof(key) === 'string' && inside(key)) {
        if (m != null && typeof(m) === 'object') kept[kept.length] = m;
        continue;
      }
      runtimeKeys[runtimeKeys.length] = key;
      if (m != null && typeof(m) === 'object') SetAdd(modules, m);
    }
    // a third-party file's own lazy require of another the runtime warmed
    // for it (opts.lazyHits, the files as the warm-up resolved them,
    // lib/lean-worker.js): its answer taken now, by the requiring file's
    // own Module, both runtime files (never one in the module's root)
    const hits = (opts != null && ArrayIsArray(opts.lazyHits)) ? opts.lazyHits : [];
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      if (hit == null || typeof(hit.parentFile) !== 'string' || typeof(hit.file) !== 'string' || typeof(hit.request) !== 'string') continue;
      if (inside(hit.parentFile) || inside(hit.file)) continue;
      const parent = dataOf(cache, hit.parentFile);
      const target = dataOf(cache, hit.file);
      if (parent != null && typeof(parent) === 'object' && target != null && typeof(target) === 'object') {
        // (its exports frozen: diagnostics_channel's require tracing shows
        // them to module code, and sshpk is answered with this object;
        // #434's Fable pass, F8)
        const exported = dataOf(target, 'exports');
        if (exported != null && (typeof(exported) === 'object' || typeof(exported) === 'function')) {
          try { ObjectFreeze(exported); } catch (e) { /* its own */ }
        }
        MapSetP(lazyHits, parent, {__proto__: null, request: hit.request, exports: exported});
      } else {
        // (said, never silent: its files are not in the cache at the
        // lockdown; the load, if made, is the net's: refused under enforce,
        // reported and loaded under audit, its built-ins refused under
        // --hardened; main says so, module-manager.js)
        report('unguarded-late', StringSlice(hit.request, 0, 80));
      }
    }
    // (lazy-require's own Module, by its file as this file's neighbour: the
    // one parent whose late load is the runtime's, under audit)
    const lazyModule = dataOf(cache, pathResolve(__dirname, 'lazy-require.js'));
    if (lazyModule != null && typeof(lazyModule) === 'object') lazyRequireModule = lazyModule;
    for (let i = 0; i < runtimeKeys.length; i++) delete cache[runtimeKeys[i]];
    // A Module's parent cut (C): Node's private slot cleared by its own
    // setter, so Module.prototype's getter, called on it directly, answers
    // nothing, and an own property that can't be deleted to reach that
    // getter (#434's Fable pass, F6).
    // (a runtime Module's own property locked; a module file's own kept
    // writable, its slot cleared all the same: it is module code's, and a
    // delete reaches only the cleared slot; the review of e0f39de9)
    const cutParent = (m, locked = true) => {
      if (ModuleParentSet != null) { try { ReflectApply(ModuleParentSet, m, [undefined]); } catch (e) { /* its own */ } }
      try { ObjectDefineProperty(m, 'parent', {__proto__: null, value: undefined, writable: !locked, enumerable: true, configurable: !locked}); } catch (e) { /* its own */ }
    };
    // a module file loaded before the lockdown by the runtime keeps no
    // runtime Module as its parent or child (its parent read from Node's
    // slot, under any own property)
    for (let i = 0; i < kept.length; i++) {
      const m = kept[i];
      let parent = null;
      try { parent = ModuleParentGet != null ? ReflectApply(ModuleParentGet, m, []) : ReflectGet(m, 'parent'); } catch (e) { parent = null; }
      if (parent != null && SetHas(modules, parent)) cutParent(m, false);
      const children = dataOf(m, 'children');
      if (ArrayIsArray(children)) {
        const own = [];
        for (let j = 0; j < children.length; j++) if (!SetHas(modules, children[j])) own[own.length] = children[j];
        try { ObjectDefineProperty(m, 'children', {__proto__: null, value: own, writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
      }
    }
    SetAdd(modules, Module);
    genuine = modules;
    // (each by what this file took at load: a module file kept from before
    // the lockdown could have changed Set's or Array's own methods)
    SetForEach(modules, (m) => {
      if (m === Module) return;
      cutParent(m);
      try { ObjectDefineProperty(m, 'children', {__proto__: null, value: [], writable: true, enumerable: true, configurable: true}); } catch (e) { /* its own */ }
    });
    lockValue(Module, '_cache', cache, 'Module._cache');
    // Node's path cache: a private Map behind a locked view, so resolution
    // keeps its speed while the view lists and describes nothing. It keeps
    // only a file inside the module's root, so what it answers is never a
    // host path: not one Node found for a resolution the resolve hook then
    // refused (Node caches before the hook judges), and not one module code
    // plants to steer a later resolution. Each trap answers yes: a refusal
    // would make Node's loader throw.
    const pathEntries = new MapCtor();
    const pathCache = new ProxyCtor({__proto__: null}, {
      __proto__: null,
      // (never read inside lazy-require's late load, under audit: an entry
      // module code planted can't answer the runtime's own resolution)
      get: (t, key) => ((runtimeLate === 0 || lateSpoiled) && typeof(key) === 'string' && MapHasP(pathEntries, key) ? MapGetP(pathEntries, key) : undefined),
      // (judged as resolved: <root>/../.. is outside, and is kept only as
      // written when that is how it resolves, so what is served is what was
      // judged)
      set: (t, key, value) => {
        // (and in its host form: a virtual /app path is a literal host path
        // to Node, and is no module file however inside() would map it; a
        // host root that is itself under /app is judged as the host's)
        if (typeof(key) === 'string' && typeof(value) === 'string' && pathResolve(value) === value && under(value, roots)) MapSetP(pathEntries, key, value);
        return true;
      },
      has: (t, key) => (runtimeLate === 0 || lateSpoiled) && typeof(key) === 'string' && MapHasP(pathEntries, key),
      deleteProperty: () => true,
      defineProperty: () => true,
      ownKeys: () => [],
      getOwnPropertyDescriptor: () => undefined
    });
    lockValue(Module, '_pathCache', pathCache, 'Module._pathCache');
    const STATICS = ['_nodeModulePaths', '_initPaths', '_findPath', '_resolveLookupPaths', '_stat', '_readPackage', 'findPackageJSON'];
    // (under enforce Module._initPaths does nothing: the global lookup
    // directories it would write are none, frozen at the seal -- C-lows b;
    // a module's NODE_PATH idiom calls it, and is no error)
    const initPathsNone = function _initPaths() { return undefined; };
    for (let i = 0; i < STATICS.length; i++) {
      const key = STATICS[i];
      if (!ObjectHasOwn(Module, key)) continue;
      const value = (enforce && key === '_initPaths') ? initPathsNone : (dataOf(Module, key) !== undefined ? dataOf(Module, key) : Module[key]);
      lockValue(Module, key, value, `Module.${key}`);
    }
    lockValue(Module, 'prototype', Module.prototype, 'Module.prototype');
    const PROTO = ['require', '_compile'];
    for (let i = 0; i < PROTO.length; i++) lockValue(Module.prototype, PROTO[i], dataOf(Module.prototype, PROTO[i]), `Module.prototype.${PROTO[i]}`);
    // (the extensions table and its property: locked at install, both modes)
    // no main module: a module file's require.main is process.mainModule
    // as it is compiled
    try { delete process.mainModule; } catch (e) { /* its own */ }
    lockValue(process, 'mainModule', undefined, 'process.mainModule');
    // BroadcastChannel lets module code in two workers send each other
    // messages past the main thread's bounds: under enforce it is gone
    // from module code's realm (worker_threads, its other route, is a
    // built-in module code is refused); under audit it stays, and its
    // first construction is reported (#194, ruling 7)
    const Broadcast = globalThis.BroadcastChannel;
    if (typeof(Broadcast) === 'function') {
      if (enforce) {
        delete globalThis.BroadcastChannel;
      } else {
        // (a view of the original, not a subclass: no prototype of it leads
        // to the original unreported)
        const Reported = new ProxyCtor(Broadcast, {__proto__: null, construct: (target, args, newTarget) => {
          once('uses', 'BroadcastChannel');
          return ReflectConstruct(target, args, newTarget === Reported ? target : newTarget);
        }});
        ObjectDefineProperty(globalThis, 'BroadcastChannel', {__proto__: null, value: Reported, writable: true, enumerable: false, configurable: true});
        // (nor its prototype's constructor: that names the view too)
        ObjectDefineProperty(Broadcast.prototype, 'constructor', {__proto__: null, value: Reported, writable: true, enumerable: false, configurable: true});
      }
    }
    // Web Locks (navigator.locks, Node 24.5+) are process-wide, and query()
    // lists other workers' locks: a channel between workers as
    // BroadcastChannel is. Under enforce gone from module code's realm
    // (worker_threads.locks, the other route, is a built-in module code is
    // refused); under audit its first read is reported (#434's Fable pass,
    // F9).
    let navProto = null;
    try { navProto = globalThis.navigator != null ? ObjectGetPrototypeOf(globalThis.navigator) : null; } catch (e) { navProto = null; }
    const locksDesc = navProto != null ? ObjectGetOwnPropertyDescriptor(navProto, 'locks') : undefined;
    if (locksDesc != null && locksDesc.configurable === true && typeof(locksDesc.get) === 'function') {
      if (enforce) {
        ReflectDeleteProperty(navProto, 'locks');
      } else {
        const locksGet = locksDesc.get;
        ObjectDefineProperty(navProto, 'locks', {__proto__: null, enumerable: locksDesc.enumerable === true, configurable: true,
          get() {
            once('uses', 'navigator.locks');
            return ReflectApply(locksGet, this, []);
          }});
      }
    } else if (locksDesc != null) {
      if (refusesStart) throw new Error(`module sandbox: cannot guard navigator.locks (already locked by something else); ${notStarting}`);
      report('unguarded', 'navigator.locks (already locked by something else)');
    }
    sealed = true;
    // (identity: no resolution is the runtime's own from here on, item 7;
    // through the handle its install gave the worker, opts.onSeal; with the
    // runtime's files as the cache held them, the list the runtime's own
    // logs then name its frames by, require.cache holding module files only)
    if (opts != null && typeof(opts.onSeal) === 'function') opts.onSeal(ObjectFreeze(runtimeKeys));
  }
}

// HANDLE_CAPTURE: for the tests, which build the same handles as a module
// would, so a Node change to how a handle is taken needs one edit.
// The allowed list as a frozen array: the Set the checks read is this
// file's own, never handed out (an export is reachable through the require
// cache, and a Set's add or delete cannot be frozen away).
const ALLOWED_BUILTIN_IDS = Object.freeze(Array.from(ALLOWED_BUILTINS));
module.exports = {install, HARDENED_RULES: ObjectFreeze([...HARDENED_RULES]), REQUEST_METHODS: ObjectFreeze(REQUEST_METHODS.slice()), normaliseRequestOptions, builtinAllowed, ALLOWED_BUILTIN_IDS,
  HANDLE_CAPTURE: {fromSocket, fromDgram, CAPTURE}};
