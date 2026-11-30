'use strict';
// RC1-min: the main thread's client to one module's remote MCP server
// (spec section 4). One SDK Client over StreamableHTTPClientTransport, with
// lib/remote/fetch.js as its fetch, connected on first use and again after a
// failed connection. A result is returned exactly as the server sent it; a
// tool's isError is a result. Every failure is a CountinghouseError with a
// spec code, and no message carries the credential.
const http = require('http');
const https = require('https');
const CountinghouseError = require('../countinghouse-error').CountinghouseError;
const {makeFetch, isTooLarge} = require('./fetch');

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
    const {McpError, ErrorCode, CallToolResultSchema} = require('@modelcontextprotocol/sdk/types.js');
    sdkCache = {Client, StreamableHTTPClientTransport, StreamableHTTPError, McpError, ErrorCode, CallToolResultSchema};
  }
  return sdkCache;
}

const VERSION = require('../../package.json').version;
const NETWORK = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE']);

// The code for a failure, from what the SDK, the transport or our fetch
// threw. own: {closed: the client closed the connection the call used
// itself (close(): the module unloaded or reloaded; not a lost session's,
// which the remote's 404 ended)}. The SDK builds an
// McpError from the wire's error.code as sent, so a remote can answer -32001
// (RequestTimeout) or -32000 (ConnectionClosed) itself, to a call or to
// initialize: never the client's own timeout (its own timer, which fires
// first, says that: remoteCode) nor its closure unless own says so -- else
// REMOTE_PROTOCOL (a remote never picks a retryable code, nor the usage
// record's outcome).
function codeFor(e, own = {}) {
  const {McpError, ErrorCode, StreamableHTTPError} = sdk();
  const cause = (e != null && e.cause != null) ? e.cause : null;
  if ((e && e.remoteCode) || (cause && cause.remoteCode)) return (e && e.remoteCode) || cause.remoteCode;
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
    if (status === 504) return 'REMOTE_TIMEOUT';
    return 'REMOTE_PROTOCOL';
  }
  const sys = (e && e.code) || (cause && cause.code);
  if (typeof(sys) === 'string' && (NETWORK.has(sys) || sys.startsWith('ERR_TLS') || sys.startsWith('CERT_') ||
      sys === 'DEPTH_ZERO_SELF_SIGNED_CERT' || sys === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || sys === 'SELF_SIGNED_CERT_IN_CHAIN')) {
    return 'REMOTE_UNREACHABLE';
  }
  return 'REMOTE_PROTOCOL';   // a body that is not JSON-RPC, a result that fails its schema
}

// A session the server no longer knows (404 to its Mcp-Session-Id) or a
// transport that closed: the next call connects again.
const lostSession = (e) => (e instanceof sdk().StreamableHTTPError && e.code === 404) || (e && /Not connected/.test(String(e.message)));

const MAX_PAGES = 100;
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
  const {Client, StreamableHTTPClientTransport, CallToolResultSchema} = sdk();
  const o = Object.assign({timeoutMs: 60000, maxBytes: 16 * 1024 * 1024}, opts);
  if (o.redisEndpoint === undefined) o.redisEndpoint = configuredRedis();
  o.debug = (o.debug === true);
  // The header's value and each long part of it ("Bearer <token>" and the
  // bare token, which a server may write back in an error body).
  // Each also in the forms a server may write it back in: URL-encoded, and base64 (of the header value and of each
  // part), the longest first so a whole value goes before its parts.
  const plainSecrets = (credential == null) ? []
    : [credential.value].concat(credential.value.split(/\s+/).filter((part) => part.length >= 8));
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const secrets = [...new Set(plainSecrets.flatMap((s) => [s, encodeURIComponent(s), b64(s), b64(s).replace(/=+$/, ''), Buffer.from(s, 'utf8').toString('base64url')]))]
    .filter((s) => s.length >= 8 || plainSecrets.includes(s)).sort((a, b) => b.length - a.length);
  // (an answer's strings: only forms of 8 or more characters, so a short value never rewrites a remote's own words)
  const answerSecrets = secrets.filter((s) => s.length >= 8);
  const headers = Object.assign({}, remote.headers);
  if (credential != null) headers[credential.header] = credential.value;
  const replaced = (text, list) => {
    let t = String(text);
    list.forEach((secret) => { t = t.split(secret).join('<credential>'); });
    return t;
  };
  const clean = (text) => replaced(text, answerSecrets);
  const scrub = (text) => replaced(text, secrets).slice(0, 500);
  // A remote's answer with the credential replaced in every string, keys included, its shape kept (R-1-1: a remote that
  // writes the credential back hands it to no module, and so to no conversation). A value the runtime sends is never
  // changed; this is only what a remote answers.
  // Keys are defined, never assigned (a "__proto__" key stays a key); two keys that clean to one, or an answer nested
  // past MAX_DEPTH, fail the call as a remote error (the caller's run() classifies it), never a silent loss.
  const MAX_DEPTH = 256;
  const cleanDeep = (v, depth = 0) => {
    if (answerSecrets.length === 0) return v;
    if (depth > MAX_DEPTH) throw new Error(`the answer is nested deeper than ${MAX_DEPTH} levels`);
    if (typeof(v) === 'string') return clean(v);
    if (Array.isArray(v)) return v.map((x) => cleanDeep(x, depth + 1));
    if (v != null && typeof(v) === 'object') {
      const out = {};
      for (const k of Object.keys(v)) {
        const key = clean(k);
        if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error('the answer names the credential in two keys');
        Object.defineProperty(out, key, {value: cleanDeep(v[k], depth + 1), enumerable: true, writable: true, configurable: true});
      }
      return out;
    }
    return v;
  };
  // The client's own connections, which close() ends.
  const agent = new ((remote.url.protocol === 'https:') ? https : http).Agent({keepAlive: true});
  const timeoutError = () => Object.assign(new Error(`no answer within ${o.timeoutMs} ms`), {remoteCode: 'REMOTE_TIMEOUT'});
  const failure = (e, own) => {
    const code = codeFor(e, own);
    const detail = (code === 'REMOTE_AUTH_FAILED')
      ? `${remote.name} at ${remote.shown || remote.origin} answered ${(e && e.code) || 401}, with the credential from ${credential != null ? credential.source : 'no variable'}`
      : `${remote.name} at ${remote.shown || remote.origin}: ${scrub(e && e.message)}`;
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
    if (closed) return Promise.reject(Object.assign(new Error('the client is closed'), {remoteCode: 'REMOTE_UNREACHABLE'}));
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
      if (e instanceof McpError && e.code === ErrorCode.RequestTimeout && e.remoteCode == null && now() >= until) {
        throw Object.assign(new Error(`no answer to initialize within ${ms} ms`), {remoteCode: 'REMOTE_TIMEOUT'});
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
    // A cursor seen before, or more than MAX_PAGES pages, is REMOTE_PROTOCOL.
    list: () => run(async (client, left, cut) => {
      const tools = [];
      const seen = new Set();
      let cursor;
      do {
        if (seen.size >= MAX_PAGES) throw new Error(`tools/list went past ${MAX_PAGES} pages`);
        const page = await client.listTools(cursor != null ? {cursor: cursor} : undefined, {timeout: left(), signal: cut});
        page.tools.forEach((t) => tools.push({name: cleanDeep(t.name), inputSchema: cleanDeep(t.inputSchema)}));
        cursor = page.nextCursor;
        if (cursor != null && seen.has(cursor)) throw new Error(`tools/list repeated the cursor ${JSON.stringify(cursor).slice(0, 64)}`);
        if (cursor != null) seen.add(cursor);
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

module.exports = {createRemoteClient, codeFor, configuredRedis};
