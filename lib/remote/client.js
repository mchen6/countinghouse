'use strict';
// RC1-min: the main thread's client to one module's remote MCP server
// (spec section 4). One SDK Client over StreamableHTTPClientTransport, with
// lib/remote/fetch.js as its fetch, connected on first use and again after a
// failed connection. A result is returned as the server sent it, with only
// the credential replaced (cleanerFor, below); a tool's isError is a result.
// Every failure is a CountinghouseError with a spec code, and no message
// carries the credential.
const http = require('http');
const https = require('https');
const CountinghouseError = require('../countinghouse-error').CountinghouseError;
const {makeFetch, isTooLarge} = require('./fetch');
const {ownError, ownOf} = require('./own-error');
const {hiddenClass} = require('../conditions-why.json');

// The MCP SDK, loaded on first use: only a module that declares a remote
// needs it, and loading it at require time resolved the SDK's package.json
// on every module's load path, which --hardened refuses where the install
// keeps the SDK outside the read grants (a hoisted or symlinked
// node_modules; fs-broker 14).
let sdkCache = null;
function sdk() {
  if (sdkCache == null) {
    const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
    const {StreamableHTTPClientTransport, StreamableHTTPError} = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const {McpError, ErrorCode, CallToolResultSchema, ResultSchema} = require('@modelcontextprotocol/sdk/types.js');
    sdkCache = {Client, StreamableHTTPClientTransport, StreamableHTTPError, McpError, ErrorCode, CallToolResultSchema, ResultSchema};
  }
  return sdkCache;
}

const VERSION = require('../../package.json').version;
const NETWORK = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE']);
// A certificate's failure, by exact code, never a prefix: OpenSSL's verify codes (CountinghouseError's own list,
// pinned) and Node's two for a certificate's names. Any other ERR_TLS_* or ERR_SSL_* (a handshake's failure: its
// timeout, a protocol version, an alert), and EPROTO (how https.request, which the runtime's fetch uses, reports
// OpenSSL refusing the handshake: an https URL at a plaintext port, an alert the remote sent while it ran), is a
// connection's, unreachable too. EPROTO is never in NETWORK: its message is OpenSSL's text, said by its code alone.
const CERT_CODES = new Set(CountinghouseError.X509_VERIFY_CODES.concat(['ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_CERT_ALTNAME_FORMAT']));
const isCertCode = (code) => CERT_CODES.has(code);

// What a failure's log line may say of the remote's numbers (failure()'s
// logged). An HTTP status is the status line's three digits, so it is said;
// the SDK's -1 (an answer of a content type it can't read) is no status. A
// JSON-RPC error's code is the remote's to pick: JSON-RPC 2.0 reserves
// -32768..-32000 for the protocol's errors and its implementations' (MCP's
// own among them), and leaves every other integer to the application --
// any number at all, a numeric credential included -- so a code in the
// reserved range is said, and one outside it only as the server's own
// ('own'), never its digits.
const RPC_RESERVED_LOW = -32768;
const RPC_RESERVED_HIGH = -32000;
function httpStatusOf(e) {
  const {StreamableHTTPError} = sdk();
  return (e instanceof StreamableHTTPError && Number.isInteger(e.code) && e.code >= 100 && e.code <= 599) ? e.code : null;
}
function rpcCodeOf(e) {
  const {McpError} = sdk();
  if (!(e instanceof McpError)) return null;
  return (Number.isInteger(e.code) && e.code >= RPC_RESERVED_LOW && e.code <= RPC_RESERVED_HIGH) ? e.code : 'own';
}

// The code for a failure, from what the SDK, the transport or our fetch
// threw. own: {closed: the client closed the connection the call used
// itself (close(): the module unloaded or reloaded; not a lost session's,
// which the remote's 404 ended)}. The SDK builds an
// McpError from the wire's error.code as sent, so a remote can answer -32001
// (RequestTimeout) or -32000 (ConnectionClosed) itself, to a call or to
// initialize: never the client's own timeout (its own timer, which fires
// first, says that: an error of its own, own-error.js) nor its closure unless own says so -- else
// REMOTE_PROTOCOL (a remote never picks a retryable code, nor the usage
// record's outcome).
function codeFor(e, own = {}) {
  const {McpError, ErrorCode, StreamableHTTPError} = sdk();
  const cause = (e != null && e.cause != null) ? e.cause : null;
  const mine = ownOf(e);
  if (mine != null) return mine.remoteCode;
  if (e instanceof McpError) {
    if (isTooLarge(e.data)) return 'REMOTE_RESULT_TOO_LARGE';
    // The client was closed under the call: the module was unloaded or
    // reloaded, or the connection ended.
    if (e.code === ErrorCode.ConnectionClosed && own.closed === true) return 'REMOTE_UNREACHABLE';
    return 'REMOTE_PROTOCOL';
  }
  if (e instanceof StreamableHTTPError || (e && e.name === 'UnauthorizedError')) {
    const status = (e.code != null) ? e.code : 401;
    if (status === 401 || status === 403) return 'REMOTE_AUTH_FAILED';
    if (status >= 300 && status < 400) return 'REMOTE_UNREACHABLE';   // a redirect to another origin (or past 5), refused
    if (status === 502 || status === 503) return 'REMOTE_UNREACHABLE';  // a gateway's outage, retryable
    if (status === 504 || status === 408) return 'REMOTE_TIMEOUT';
    // An HTTP status that isn't an MCP answer, said by its class -- the status, never the remote's own text -- but a
    // 404, a session the server no longer knows (lostSession: the next call connects again), and a 429, a rate limit,
    // which a pack reads as a stop of every further call: both stay REMOTE_PROTOCOL
    if (status === 404 || status === 429) return 'REMOTE_PROTOCOL';
    // (a 501, not implemented, won't change on a retry: refused, as a 4xx is)
    if ((status >= 400 && status < 500) || status === 501) return 'REMOTE_REQUEST_REFUSED';
    if (status >= 500 && status < 600) return 'REMOTE_SERVER_FAILED';
    return 'REMOTE_PROTOCOL';
  }
  const sys = (e && e.code) || (cause && cause.code);
  if (typeof(sys) === 'string' && (NETWORK.has(sys) || sys === 'EPROTO' || sys.startsWith('ERR_TLS_') || sys.startsWith('ERR_SSL_') || isCertCode(sys))) {
    return 'REMOTE_UNREACHABLE';
  }
  return 'REMOTE_PROTOCOL';   // a body that is not JSON-RPC, a result that fails its schema
}

// What a failure that is not the remote's words says of its cause, never text the remote chose. The runtime's own
// (an error own-error.js marked, or the cause of one) as it is; a plain socket error as Node wrote it (from the call, the code and
// the address alone: `connect ECONNREFUSED 10.0.0.1:443`, `socket hang up`; for a name whose every address refused,
// the first attempt's); a TLS certificate's failure by its code alone (Node's altname text quotes every name the
// remote's certificate holds); anything else, a code Node adds later included, by its code alone, or none.
const plainSocket = (x) => x != null && typeof(x) === 'object' && typeof(x.code) === 'string' && NETWORK.has(x.code) && typeof(x.syscall) === 'string';
// (each address of a name refused: Node's AggregateError, its message empty (inherited, never its own text), its own
// code the first attempt's (NodeAggregateError takes it, and codeFor reads it), each attempt's own error in errors)
const refusedEach = (x) => x instanceof AggregateError && x.message === '' && Array.isArray(x.errors)
  && typeof(x.code) === 'string' && NETWORK.has(x.code);
function failureText(e) {
  const isObject = e != null && typeof(e) === 'object';
  const cause = (isObject && e.cause != null && typeof(e.cause) === 'object') ? e.cause : null;
  const mine = ownOf(e);
  if (mine != null) return String(mine.message);
  for (const x of [e, cause]) {
    if (!refusedEach(x)) continue;
    const first = x.errors.find(plainSocket);
    if (first != null) return String(first.message);
  }
  const source = (isObject && typeof(e.code) === 'string') ? e : (cause != null && typeof(cause.code) === 'string') ? cause : null;
  const code = (source != null && /^[A-Z0-9_]{1,64}$/.test(source.code)) ? source.code : null;
  if (code == null) return 'the connection to the remote failed (no code)';
  const message = String(source.message);
  if (plainSocket(source)) return message;
  if (code === 'ECONNRESET' && message === 'socket hang up') return message;
  if (isCertCode(code)) return `the remote's TLS certificate was refused (${code})`;
  return `the connection to the remote failed (${code})`;
}

// A session the server no longer knows (404 to its Mcp-Session-Id) or a
// transport that closed: the next call connects again.
const lostSession = (e) => (e instanceof sdk().StreamableHTTPError && e.code === 404) || (e && /Not connected/.test(String(e.message)));

const MAX_PAGES = 100;
// A listing's bounds: at most MAX_PAGES pages, MAX_TOOLS tools, and
// MAX_LISTING_CHARS characters in all of the tools' names and inputSchemas and
// of the cursors, each as JSON (a cursor is held to the end, to find one
// repeated), or the listing is REMOTE_PROTOCOL, its message naming the bound,
// which the load line says. A page's count is checked before any of its tools
// is looked at; each page is read under --remoteMaxBytes first. The SDK's
// listTools, which compiles every tool's outputSchema with Ajv on main, is
// never used.
const MAX_TOOLS = 2048;
// (UTF-16 code units, as String length counts them, never bytes: it caps what main holds once parsed; the wire is capped per page in bytes, --remoteMaxBytes)
const MAX_LISTING_CHARS = 4 * 1024 * 1024;
const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// (MCP's rule for a tool's inputSchema, which the SDK's ListToolsResultSchema held a listing to: type "object";
// properties, if given, an object of objects; required, if given, a list of strings)
const isObjectSchema = (v) => isPlainObject(v) && v.type === 'object'
  && (v.properties === undefined || (isPlainObject(v.properties) && Object.values(v.properties).every((p) => p != null && typeof p === 'object')))
  && (v.required === undefined || (Array.isArray(v.required) && v.required.every((r) => typeof r === 'string')));
// (a listing's bound, raised here: its text is the runtime's own, so the error says it, never the remote's words)
const bound = (why) => ownError(why, 'REMOTE_PROTOCOL');
const TOO_MANY_CHARS = `tools/list listed more than ${MAX_LISTING_CHARS} characters of tool names, input schemas and cursors`;
// (deadlines on the monotonic clock: a step of the wall clock moves none)
const now = () => performance.now();

// remote: a parsed remote (declaration.js). credential: resolveCredential's
// {header, value, source}, or null. opts: {timeoutMs, maxBytes, debug,
// redisEndpoint, resolve? (dns.lookup's signature, for tests)}. timeoutMs is
// one deadline per call or listing, connecting included.
// The Redis endpoint --redisUrl names, for a client given none: the
// resolved-address check fails closed rather than off.
function configuredRedis() {
  const options = require('../cli-options');
  try {
    // (the runtime's default, as lib/cli-options.js has it: never exported there)
    const u = new URL(options.redisUrl || 'redis://127.0.0.1:6379');
    return {host: u.hostname || '127.0.0.1', port: (u.port !== '') ? Number(u.port) : 6379};
  } catch (e) {
    return {host: '127.0.0.1', port: 6379};
  }
}

function createRemoteClient(remote, credential, opts) {
  const {Client, StreamableHTTPClientTransport, CallToolResultSchema, ResultSchema} = sdk();
  const o = Object.assign({timeoutMs: 60000, maxBytes: 16 * 1024 * 1024}, opts);
  if (o.redisEndpoint === undefined) o.redisEndpoint = configuredRedis();
  o.debug = (o.debug === true);
  const headers = Object.assign({}, remote.headers);
  if (credential != null) headers[credential.header] = credential.value;
  const {scrub, cleanDeep} = cleanerFor(credential);
  // The client's own connections, which close() ends.
  const agent = new ((remote.url.protocol === 'https:') ? https : http).Agent({keepAlive: true});
  const timeoutError = () => ownError(`no answer within ${o.timeoutMs} ms`, 'REMOTE_TIMEOUT');
  const failure = (e, own) => {
    const code = codeFor(e, own);
    // A failure's text is the catalogue's -- an HTTP status said by its class with the status alone, a 400 with its
    // likely cause -- never what the remote wrote (its body, its JSON-RPC error's message) nor the transport's words
    // about it, in no text a module or the model is given and in no log: a scrub can't be trusted on a body (escapes,
    // entities, an argument quoted back), so the log names the code, the status, the origin and how many bytes the
    // remote wrote, never what (logged). A refused credential's text is the runtime's own (the status, the variable's
    // name), so it is said.
    // (the remote's words: an MCP error it sent, an HTTP error's body, or an answer that couldn't be read -- never one
    // the client raised itself (own-error.js: its own deadline, its size cap, the address check, a listing's bounds),
    // said as it is, nor a connection's failure, which failureText says in the runtime's words: only a plain socket
    // error is kept as Node wrote it)
    const {McpError, StreamableHTTPError} = sdk();
    const raisedHere = ownOf(e) != null;
    const remoteWords = !raisedHere && (e instanceof McpError || e instanceof StreamableHTTPError || code === 'REMOTE_PROTOCOL' || code === 'REMOTE_REQUEST_REFUSED' || code === 'REMOTE_SERVER_FAILED');
    if (code !== 'REMOTE_AUTH_FAILED' && remoteWords) {
      const status = e != null ? e.code : null;
      // (the hint only where the remote is sent a credential; the new codes' text the status alone, the others' the
      // runtime's own name and origin of the remote, as before)
      const err = (code === 'REMOTE_REQUEST_REFUSED' || code === 'REMOTE_SERVER_FAILED')
        ? CountinghouseError.withFields(code, {status, hint: status === 400 && credential != null ? '; a malformed credential is one possible cause' : ''})
        : new CountinghouseError(code, `${remote.name} at ${remote.shown || remote.origin}`);
      const written = e != null && typeof(e.message) === 'string' ? Buffer.byteLength(e.message) : 0;
      Object.defineProperty(err, 'logged', {value: {status: httpStatusOf(e), rpc: rpcCodeOf(e), origin: remote.shown || remote.origin, bytes: written}, enumerable: false, writable: true, configurable: true});
      err.stack = `${err.name}: ${err.message}`;
      return err;
    }
    // (built only here, where it is said: a remote's words, up to --remoteMaxBytes of them, are never scrubbed to be dropped)
    const detail = (code === 'REMOTE_AUTH_FAILED')
      ? `${remote.name} at ${remote.shown || remote.origin} answered ${(e && e.code) || 401}, with the credential from ${credential != null ? credential.source : 'no variable'}`
      : `${remote.name} at ${remote.shown || remote.origin}: ${scrub(failureText(e))}`;
    const err = new CountinghouseError(code, detail);
    err.stack = `${err.name}: ${err.message}`;   // no frame text from a message that held the credential
    return err;
  };

  let connected = null;   // Promise<Client> while connected or connecting
  let closed = false;     // close() ends the client for good: no call connects it again
  // The connections (connect's promises) close() closed: not the SDK closing
  // one whose initialize failed, nor one a lost session ended, which a
  // remote's answer causes.
  const ours = new WeakSet();
  // (each connection's SDK client, so close() can end one still connecting)
  const clients = new WeakMap();
  // (the SDK's own timers run this far past the client's, so the client's
  // own timeout is always the first to fire, and the SDK's never is ours)
  const SDK_MARGIN_MS = 250;
  // (a lost session's connection: the remote's answer ended it, so the other
  // calls on it are cut off by the remote, not by the client)
  const forget = (which) => {
    if (connected !== which || which == null) return;
    connected = null;
    which.then((client) => client.close(), () => {}).catch(() => {});
  };
  const connect = (ms) => {
    if (closed) return Promise.reject(ownError('the client is closed', 'REMOTE_UNREACHABLE'));
    if (connected != null) return connected;
    const client = new Client({name: 'countinghouse', version: VERSION});
    client.onerror = () => {};   // a failure reaches the call that met it
    const transport = new StreamableHTTPClientTransport(remote.url, {
      fetch: makeFetch({maxBytes: o.maxBytes, timeoutMs: o.timeoutMs, agent: agent,
        debug: o.debug, redisEndpoint: o.redisEndpoint, resolve: o.resolve}),
      requestInit: {headers: headers}
    });
    // (initialize met its own timeout: a timeout for every call waiting on
    // this connection, whatever its own deadline)
    const until = now() + ms;
    const mine = client.connect(transport, {timeout: ms + SDK_MARGIN_MS}).then(() => client, (e) => {
      if (connected === mine) connected = null;
      client.close().catch(() => {});
      const {McpError, ErrorCode} = sdk();
      if (e instanceof McpError && e.code === ErrorCode.RequestTimeout && ownOf(e) == null && now() >= until) {
        throw ownError(`no answer to initialize within ${ms} ms`, 'REMOTE_TIMEOUT');
      }
      throw e;
    });
    client.onclose = () => { if (connected === mine) connected = null; };
    clients.set(mine, client);
    connected = mine;
    return mine;
  };
  // One deadline for the whole operation: connecting (or waiting for a
  // connection another call started) and every request after it.
  const run = async (fn) => {
    const deadline = now() + o.timeoutMs;
    const left = () => {
      const ms = Math.floor(deadline - now());
      if (ms <= 0) throw timeoutError();
      return ms;
    };
    // (what an SDK request is given: past the client's own deadline)
    const sdkLeft = () => left() + SDK_MARGIN_MS;
    let timer = null;
    // (the request cut off at the remote as the client's own timer fires,
    // not when the SDK's, set past it, would)
    const cutoff = new AbortController();
    const expired = new Promise((resolve, reject) => { timer = setTimeout(() => { reject(timeoutError()); cutoff.abort(timeoutError()); }, o.timeoutMs); });
    let which = null;
    try {
      return await Promise.race([expired, (async () => {
        which = connect(left());
        const client = await which;
        return fn(client, sdkLeft, cutoff.signal);
      })()]);
    } catch (e) {
      if (lostSession(e)) forget(which);
      throw failure(e, {closed: closed || (which != null && ours.has(which))});
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    // (text the remote sent, with the credential and its long parts
    // replaced: for what the runtime logs of it, as the load line's tool
    // names; the value itself never leaves this closure)
    scrub,
    // Every tool, following nextCursor: [{name, inputSchema}].
    // A cursor seen before, more than MAX_PAGES pages, more than MAX_TOOLS
    // tools or MAX_LISTING_CHARS characters, or a tool without a string name
    // and an inputSchema of type object, is REMOTE_PROTOCOL. Sent as `call` sends
    // tools/call: the SDK compiles no schema of the remote's.
    list: () => run(async (client, left, cut) => {
      const tools = [];
      const seen = new Set();
      let chars = 0;
      let cursor;
      do {
        if (seen.size >= MAX_PAGES) throw bound(`tools/list went past ${MAX_PAGES} pages`);
        const page = await client.request({method: 'tools/list', params: cursor != null ? {cursor: cursor} : {}}, ResultSchema, {timeout: left(), signal: cut});
        if (!Array.isArray(page.tools)) throw bound('tools/list answered without a list of tools');
        if (tools.length + page.tools.length > MAX_TOOLS) throw bound(`tools/list listed more than ${MAX_TOOLS} tools`);
        for (let i = 0; i < page.tools.length; i++) {
          const t = page.tools[i];
          if (!isPlainObject(t) || typeof t.name !== 'string' || !isObjectSchema(t.inputSchema)) throw bound(`tools/list's tool ${tools.length} needs a string name and an inputSchema of type object`);
          // (with a credential or none, before anything that reads the schema by recursion: JSON.stringify here, the
          // listing's hash)
          if (deeperThan(t.inputSchema, MAX_DEPTH)) throw bound(`tools/list's tool ${tools.length} has an inputSchema nested deeper than ${MAX_DEPTH} levels`);
          chars += JSON.stringify(t.name).length + JSON.stringify(t.inputSchema).length;
          if (chars > MAX_LISTING_CHARS) throw bound(TOO_MANY_CHARS);
          tools.push({name: cleanDeep(t.name, 'the listing'), inputSchema: cleanDeep(t.inputSchema, 'the listing')});
        }
        cursor = page.nextCursor;
        if (cursor != null && typeof cursor !== 'string') throw bound('tools/list answered a nextCursor that is not a string');
        if (cursor != null) {
          // (counted before it is held: a cursor is the remote's text too)
          chars += JSON.stringify(cursor).length;
          if (chars > MAX_LISTING_CHARS) throw bound(TOO_MANY_CHARS);
          // (the runtime's words alone, never the cursor: the load line says this message)
          if (seen.has(cursor)) throw bound('tools/list repeated a cursor');
          seen.add(cursor);
        }
      } while (cursor != null);
      return tools;
    }),
    // signal: an AbortSignal that cuts the request off (M19: the call it was made for was cancelled)
    // The CallToolResult as the server sent it, the credential replaced in every string (cleanDeep).
    call: (tool, args, {signal} = {}) => run((client, left, cut) => client.request({method: 'tools/call', params: {name: tool, arguments: args}},
      CallToolResultSchema, {timeout: left(), signal: signal != null ? AbortSignal.any([signal, cut]) : cut}).then((r) => cleanDeep(r))),
    close: async () => {
      closed = true;
      const c = connected;
      if (c != null) {
        ours.add(c);
        // (one still connecting is ended now, its initialize with it: a call
        // waiting on it is cut off by this close, not by a timeout later)
        await clients.get(c).close().catch(() => {});
      }
      connected = null;
      if (c != null) await c.then((client) => client.close(), () => {});
      agent.destroy();
    }
  };
}

// What a credential is replaced in, and how. The header's value, the token after its declared scheme, and each long part
// of the token ("Bearer <token>" and the bare token, which a server may write back), but never the scheme itself
// ("Negotiate" is the server's own word). Each also in the forms a server may write it back in: URL-encoded (as a
// component, upper- or lower-case hex, with only / left as is, or as a URI), base64 (standard or URL-safe, padded or not), and any of those with / written \/ as JSON
// may. The longest first, so a whole value goes before its parts.
// -> {scrub(text): an error's text or a tool's name, for the runtime's own log and errors: every run of whitespace,
//       hidden characters (module-text's hiddenClass) and default-ignorable code points made one space first, over
//       the whole text, so no echo the log's cleaning would make the credential again, or that draws as it, is
//       missed; then, in one pass, the header's value, its token and each long part, however one space was left
//       between their characters and with / written \/ or not, and every encoded form, longest first, so no
//       replacement is rewritten by a later one; at most SCRUB_MAX characters, cut only after;
//     cleanDeep(value, what): an answer with every form of 8 or more characters replaced in every string and key, its shape
//       kept. One pass a string, and none for a string shorter than the shortest form. Keys are copied as they are but
//       "__proto__", which is defined (never the result's prototype); two keys that clean to one, or an answer nested
//       past MAX_DEPTH, throw REMOTE_PROTOCOL, saying which, and naming what (`what`: 'the answer', or 'the listing'
//       for a listed tool's schema) (never a silent loss). With no credential it returns the answer as is, past
//       MAX_DEPTH refused the same way.}
const MAX_DEPTH = 256;
// (whether a value holds anything more than max levels below it, as cleanDeep counts them: a container at level max
// that holds anything. By a stack of its own, so a value of any depth is measured, with one frame a level -- the
// container, an object's keys (an array's are its indexes), the next to read -- so what it holds is at most max + 1
// frames, whatever the value's breadth; nothing is made for an element that is not a container)
const deeperThan = (value, max) => {
  if (value === null || typeof(value) !== 'object') return false;
  const held = [value];
  const keys = [Array.isArray(value) ? null : Object.keys(value)];
  const next = [0];
  let level = 0;
  while (level >= 0) {
    const v = held[level];
    const k = keys[level];
    const i = next[level];
    if (i >= (k === null ? v.length : k.length)) { level -= 1; continue; }
    if (level >= max) return true;
    next[level] = i + 1;
    const x = (k === null) ? v[i] : v[k[i]];
    if (x !== null && typeof(x) === 'object') {
      level += 1;
      held[level] = x;
      keys[level] = Array.isArray(x) ? null : Object.keys(x);
      next[level] = 0;
    }
  }
  return false;
};
const SCRUB_MAX = 500;
// (what may sit between two characters of an echoed value and still leave it read as the value once the log is
// cleaned, or drawn: whitespace, module-text's hidden characters, and every default-ignorable code point, the
// joiners it keeps between letters among them)
const JOIN = new RegExp(`^[\\s${hiddenClass}\\p{Default_Ignorable_Code_Point}]$`, 'u');
// (a code unit's answer, for the BMP, read once, the first time any is asked: when the first cleaner with a
// credential is made (its spreads ask it), on main; a scrub has a credential, so its cleaner made the table first. A
// pair's code point is asked of JOIN itself)
let joinTable = null;
const isJoin = (cp) => {
  if (cp > 0xffff) return JOIN.test(String.fromCodePoint(cp));
  if (joinTable == null) {
    joinTable = new Uint8Array(0x10000);
    for (let c = 0; c < 0x10000; c++) joinTable[c] = JOIN.test(String.fromCharCode(c)) ? 1 : 0;
  }
  return joinTable[cp] === 1;
};
// (every run of JOIN made one space, in one walk: a regular expression's + over a long run in u mode ran out of
// stack on a body of --remoteMaxBytes)
const collapse = (text) => {
  let out = '';
  let from = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const width = cp > 0xffff ? 2 : 1;
    if (!isJoin(cp)) { i += width; continue; }
    let end = i + width;
    while (end < text.length) {
      const next = text.codePointAt(end);
      if (!isJoin(next)) break;
      end += next > 0xffff ? 2 : 1;
    }
    // (one plain space is already what the run becomes: left in place)
    if (!(cp === 0x20 && end === i + 1)) {
      out += `${text.slice(from, i)} `;
      from = end;
    }
    i = end;
  }
  return out + text.slice(from);
};
// (a value as a pattern's source that matches it with at most one space between any two of its characters, and a
// / written \/ as JSON may; null for a value of joiners only)
const spread = (secret) => {
  const chars = Array.from(secret).filter((ch) => !isJoin(ch.codePointAt(0)));
  return chars.length === 0 ? null : chars.map((ch) => (ch === '/' ? '\\\\?\\/' : ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))).join(' ?');
};
function cleanerFor(credential) {
  // (the declared scheme, credentials.js sent(), taken off exactly; what follows it is the token, and its own parts)
  const scheme = (credential != null && typeof(credential.scheme) === 'string' && credential.scheme !== '') ? credential.scheme : null;
  const token = (credential == null) ? null
    : (scheme != null && credential.value.startsWith(`${scheme} `)) ? credential.value.slice(scheme.length + 1) : credential.value;
  const plainSecrets = (credential == null) ? []
    : [credential.value, token].concat(token.split(/\s+/).filter((part) => part.length >= 8));
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const lowerHex = (s) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  const forms = (s) => {
    const component = encodeURIComponent(s);
    const slashKept = component.replace(/%2F/g, '/');   // (Python's quote(): every reserved character but / encoded)
    const base = [s, component, lowerHex(component), slashKept, lowerHex(slashKept), encodeURI(s), b64(s), b64(s).replace(/=+$/, ''), Buffer.from(s, 'utf8').toString('base64url')];
    return base.concat(base.filter((f) => f.includes('/')).map((f) => f.replace(/\//g, '\\/')));
  };
  const secrets = [...new Set(plainSecrets.flatMap(forms))]
    .filter((s) => s.length >= 8 || plainSecrets.includes(s)).sort((a, b) => b.length - a.length);
  const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const matcher = (list) => (list.length === 0 ? null : new RegExp(list.map(escaped).join('|'), 'g'));
  // (an answer's strings: only forms of 8 or more characters, so a short value never rewrites a remote's own words)
  const answerSecrets = secrets.filter((s) => s.length >= 8);
  const answer = matcher(answerSecrets);
  const shortest = answerSecrets.length === 0 ? Infinity : answerSecrets[answerSecrets.length - 1].length;
  // (one alternation, longest first, a value's spread before a form of its length: one pass, so a <credential>
  // already put in is never matched again)
  const alternatives = [...new Set(plainSecrets)].map((s) => ({length: s.length, source: spread(s)})).filter((a) => a.source != null)
    .concat(secrets.map((s) => ({length: s.length, source: escaped(s)})))
    .sort((a, b) => b.length - a.length);
  const once = alternatives.length === 0 ? null : new RegExp(alternatives.map((a) => a.source).join('|'), 'gu');
  const scrub = (text) => (once == null ? String(text).slice(0, SCRUB_MAX)
    : collapse(String(text)).replace(once, '<credential>').slice(0, SCRUB_MAX));
  const clean = (text) => (text.length < shortest ? text : text.replace(answer, '<credential>'));
  const walk = (v, depth, what) => {
    if (depth > MAX_DEPTH) throw bound(`${what} is nested deeper than ${MAX_DEPTH} levels`);
    if (typeof(v) === 'string') return clean(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, what));
    if (v != null && typeof(v) === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        const key = clean(k);
        if (Object.prototype.hasOwnProperty.call(out, key)) throw bound(`${what} names the credential in two keys`);
        const value = walk(v[k], depth + 1, what);
        if (key === '__proto__') Object.defineProperty(out, key, {value, enumerable: true, writable: true, configurable: true});
        else out[key] = value;
      }
      return out;
    }
    return v;
  };
  const cleanDeep = (v, what = 'the answer') => {
    // (no credential: the answer as it is, once it is known to be within the bound -- whatever reads it next
    // recurses too)
    if (answer == null) {
      if (deeperThan(v, MAX_DEPTH)) throw bound(`${what} is nested deeper than ${MAX_DEPTH} levels`);
      return v;
    }
    return walk(v, 0, what);
  };
  return {scrub, cleanDeep};
}

module.exports = {createRemoteClient, codeFor, configuredRedis, cleanerFor, failureText, MAX_PAGES, MAX_TOOLS, MAX_LISTING_CHARS};
