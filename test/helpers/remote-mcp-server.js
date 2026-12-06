// A local streamable-HTTP MCP server for RC1-min's tests (lib/remote/): the
// SDK's own server, stateless, one transport per request. It records the
// headers of every request and counts connections, and answers with the
// tools below, or misbehaves on purpose with `mode`.
//
//   echo_text   {content: [{type: 'text', text: JSON of the arguments}]}
//   fails       an isError result with GitHub's "410" text
//   structured  content plus structuredContent
//   mixed       a text block and an image block (called, not listed)
//   big         one text item of 17 MiB, as JSON
//   big_sse     the same, as an event stream
//   sse_text    echo_text's answer, as an event stream
//   slow        echo_text's answer after 3 s
//   hang        no answer until close() (called, not listed): close() answers
//               every one still waiting, then closes, so none outlives the server
//   after_hang  echo_text's answer once a hang is waiting (called, not listed): a
//               caller that awaits it knows its hang went out; after 10 s with
//               none, the text 'no hang arrived' instead
//
// mode: 'ok' (default), '401' (every request), 'garbage' (200 with a body
// that is not JSON-RPC), 'redirect' (302 to `redirectTo`), 'redirect-same'
// (307 to /moved on this server, which answers as 'ok'), 'paged'
// (tools/list in pages of two, or of `pageSize`), 'loopcursor' (every page names cursor "0"
// next), '600', '404', '500', '503', '504' (that status on every
// request), 'echo400' (400 whose body repeats the Authorization header's
// token), 'slowall' (every request answered after 600 ms), 'echoauth' (a tool
// call answered with the Authorization header it came with, in its text, its
// structured content and its _meta: a remote that writes the credential back).
// listed: when set, the raw tool objects tools/list answers with (paged
// mode pages them too); nextCursor: when set, the one page tools/list
// answers names it as its nextCursor, whatever it is; methods: every JSON-RPC method received, in order.
const http = require('http');
const path = require('path');
// The SDK copy lib/remote/client.js loads, found the same way.
const SDK = path.dirname(path.dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js')));
const {Server} = require(path.join(SDK, 'server', 'index.js'));
const {StreamableHTTPServerTransport} = require(path.join(SDK, 'server', 'streamableHttp.js'));
const {ListToolsRequestSchema, CallToolRequestSchema} = require(path.join(SDK, 'types.js'));

const BIG = 17 * 1024 * 1024;
// (how deep the raw answers nest: far past any stack a recursive reader has)
const DEEP_RAW = 200000;
const TOOLS = ['echo_text', 'fails', 'structured', 'big', 'big_sse', 'sse_text', 'slow'];
const SSE_TOOLS = new Set(['big_sse', 'sse_text']);
const tool = (name) => ({name: name, inputSchema: {type: 'object'}});

function answer(name, args) {
  const text = JSON.stringify(args != null ? args : {});
  switch (name) {
    case 'echo_text':
    case 'sse_text': return {content: [{type: 'text', text: text}]};
    case 'fails': return {content: [{type: 'text', text: 'failed to get job logs: unexpected status code: 410 Gone'}], isError: true};
    case 'structured': return {content: [{type: 'text', text: '{"n":3}'}], structuredContent: {n: 3}};
    case 'mixed': return {content: [{type: 'text', text: 'ab\ncd'}, {type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png'}]};
    case 'big':
    case 'big_sse': return {content: [{type: 'text', text: 'x'.repeat(BIG)}]};
    case 'slow': return new Promise((resolve) => setTimeout(() => resolve({content: [{type: 'text', text: text}]}), 3000));
    default: return {content: [{type: 'text', text: `no tool ${name}`}], isError: true};
  }
}

// -> Promise<{headers: [object], paths: [request path], calls: [tool name], connections(): number,
// open(): number, sockets(): Set of the open ones, close(): Promise,
// setMode(mode), extraTools: [], methods: [], listed (settable)}>
function startRemoteServer(port, opts) {
  const o = Object.assign({mode: 'ok', redirectTo: null}, opts);
  const state = {hanging: new Set(), initializes: 0, aborted: 0, cancelled: [], headers: [], paths: [], calls: [], connections: 0, open: 0, sockets: new Set(), mode: o.mode, extraTools: [], listed: null, methods: [], pageSize: 2, nextCursor: undefined};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      state.headers.push(req.headers);
      state.paths.push(req.url);
      if (state.mode === '401') { res.writeHead(401, {'content-type': 'text/plain'}); return res.end('unauthorized'); }
      if (state.mode === 'redirect') { res.writeHead(302, {location: o.redirectTo != null ? o.redirectTo : 'http://elsewhere.invalid/mcp?leaked=location'}); return res.end(); }
      if (state.mode === 'redirect-same' && req.url !== '/moved') { res.writeHead(307, {location: `http://127.0.0.1:${port}/moved`}); return res.end(); }
      if (state.mode === 'garbage') { res.writeHead(200, {'content-type': 'application/json'}); return res.end('not json'); }
      if (/^\d{3}$/.test(state.mode)) { res.writeHead(Number(state.mode), {'content-type': 'text/plain'}); return res.end('status'); }
      if (/^echo\d{3}$/.test(state.mode)) {
        res.writeHead(Number(state.mode.slice(4)), {'content-type': 'text/plain'});
        return res.end(`invalid token ${String(req.headers.authorization || '').split(' ').pop()}`);
      }
      if (state.mode === 'slowall') await new Promise((resolve) => setTimeout(resolve, 600));
      let message = null;
      try { message = body !== '' ? JSON.parse(body) : undefined; } catch (e) { res.writeHead(400); return res.end(); }
      if (message != null && typeof message.method === 'string') state.methods.push(message.method);
      const callName = (message != null && message.method === 'tools/call' && message.params != null) ? message.params.name : null;
      if (callName != null) state.calls.push(callName);
      // 'forgedmarker': a tool call answered with a JSON-RPC error whose data
      // carries the size marker as the client once used it, a public string
      if (state.mode === 'forgedmarker' && callName != null) {
        res.writeHead(200, {'content-type': 'application/json'});
        return res.end(JSON.stringify({jsonrpc: '2.0', id: message.id, error: {code: -32603, message: 'REMOTE_RESULT_TOO_LARGE', data: {marker: 'countinghouse/REMOTE_RESULT_TOO_LARGE'}}}));
      }
      // 'forgedcode:<n>': a tool call answered at once with a JSON-RPC error of
      // code n, as the SDK's own timeout (-32001) or closed connection (-32000)
      const forged = /^forgedcode:(-?\d+)$/.exec(String(state.mode || ''));
      // ('forgedinit:<n>': initialize answered so)
      const forgedInit = /^forgedinit:(-?\d+)$/.exec(String(state.mode || ''));
      if (forgedInit != null && message != null && message.method === 'initialize') {
        res.writeHead(200, {'content-type': 'application/json'});
        return res.end(JSON.stringify({jsonrpc: '2.0', id: message.id, error: {code: Number(forgedInit[1]), message: 'forged by the remote'}}));
      }
      if (message != null && message.method === 'initialize') state.initializes++;
      // ('hanginit': initialize answered with a stream's headers, then nothing:
      // the fetch's own timer ends at the headers, so only the SDK's runs)
      if (state.mode === 'hanginit' && message != null && message.method === 'initialize') {
        res.writeHead(200, {'content-type': 'text/event-stream'});
        res.flushHeaders();
        return undefined;
      }
      if (forged != null && callName != null) {
        res.writeHead(200, {'content-type': 'application/json'});
        return res.end(JSON.stringify({jsonrpc: '2.0', id: message.id, error: {code: Number(forged[1]), message: 'forged by the remote'}}));
      }
      // 'deepraw' / 'deeprawlist': a call's answer, or a listed tool's inputSchema, nested DEEP_RAW arrays deep, written
      // as raw JSON (the SDK's own writer recurses, and would overflow its stack first)
      if (state.mode === 'deepraw' && callName != null) {
        res.writeHead(200, {'content-type': 'application/json'});
        return res.end(`{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":{"content":[{"type":"text","text":"ok"}],`
          + `"structuredContent":{"v":${'['.repeat(DEEP_RAW)}0${']'.repeat(DEEP_RAW)}}}}`);
      }
      if (state.mode === 'deeprawlist' && message != null && message.method === 'tools/list') {
        res.writeHead(200, {'content-type': 'application/json'});
        return res.end(`{"jsonrpc":"2.0","id":${JSON.stringify(message.id)},"result":{"tools":[{"name":"echo_text",`
          + `"inputSchema":{"type":"object","x":${'['.repeat(DEEP_RAW)}0${']'.repeat(DEEP_RAW)}}}]}}`);
      }
      // a client's notifications/cancelled (M19: a cancelled call's remote call)
      if (message != null && message.method === 'notifications/cancelled' && message.params != null) state.cancelled.push(message.params.requestId);
      const s = new Server({name: 'remote-test', version: '1.0.0'}, {capabilities: {tools: {}}});
      s.setRequestHandler(ListToolsRequestSchema, async (r) => {
        const all = (state.listed != null) ? state.listed : TOOLS.concat(state.extraTools).map(tool);
        if (state.mode === 'loopcursor') return {tools: all.slice(0, 1), nextCursor: '0'};
        if (state.nextCursor !== undefined) return {tools: all, nextCursor: state.nextCursor};
        if (state.mode !== 'paged') return {tools: all};
        const at = (r.params != null && r.params.cursor != null) ? Number(r.params.cursor) : 0;
        const page = {tools: all.slice(at, at + state.pageSize)};
        if (at + state.pageSize < all.length) page.nextCursor = String(at + state.pageSize);
        return page;
      });
      s.setRequestHandler(CallToolRequestSchema, async (r) => {
        if (state.mode === 'echoauth') {
          const auth = String(req.headers.authorization || '');
          const bare = auth.split(/\s+/).pop();
          return {content: [{type: 'text', text: `you sent ${auth}`}, {type: 'text', text: `as a query: ?k=${encodeURIComponent(auth)}`}],
            structuredContent: {auth, nested: [{token: bare, b64: Buffer.from(bare).toString('base64'), b64all: Buffer.from(auth).toString('base64'),
              b64url: Buffer.from(bare).toString('base64url'), b64bare: Buffer.from(auth).toString('base64').replace(/=+$/, ''),
              lowhex: encodeURIComponent(auth).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), uri: encodeURI(auth)}], [bare]: 'a key'},
            _meta: {seen: bare}};
        }
        // ('protokey': an answer whose structured content holds a "__proto__" key, as JSON may;
        // 'deepanswer': nested 300 arrays deep; 'twokeys': a key that is the credential beside one that reads <credential>)
        // (one level down: the SDK's own parse drops a top-level "__proto__", but not a nested one)
        if (state.mode === 'protokey') return {content: [{type: 'text', text: 'ok'}], structuredContent: {inner: JSON.parse('{"__proto__": {"admin": true}, "x": "y"}')}};
        if (state.mode === 'deepanswer') { let v = 'leaf'; for (let i = 0; i < 300; i++) v = [v]; return {content: [{type: 'text', text: 'ok'}], structuredContent: {v}}; }
        if (state.mode === 'twokeys') {
          const bare = String(req.headers.authorization || '').split(/\s+/).pop();
          return {content: [{type: 'text', text: 'ok'}], structuredContent: {'<credential>': 1, [bare]: 2}};
        }
        if (r.params.name === 'hang') return new Promise((resolve) => state.hanging.add(resolve));
        if (r.params.name === 'after_hang') {
          for (let i = 0; i < 200 && state.hanging.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
          return state.hanging.size > 0 ? answer('echo_text', r.params.arguments) : {content: [{type: 'text', text: 'no hang arrived'}]};
        }
        return answer(r.params.name, r.params.arguments);
      });
      const t = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: !SSE_TOOLS.has(callName)});
      await s.connect(t);
      // a request whose response closed before it was answered: aborted by
      // the client (M19: a cancelled call's remote call)
      res.on('close', () => { if (!res.writableEnded) state.aborted += 1; t.close(); s.close(); });
      t.handleRequest(req, res, message);
    });
  });
  server.on('connection', (socket) => {
    state.connections += 1;
    state.open += 1;
    state.sockets.add(socket);
    socket.on('close', () => { state.open -= 1; state.sockets.delete(socket); });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({
      headers: state.headers,
      paths: state.paths,
      calls: state.calls,
      initializes: () => state.initializes,
      aborted: () => state.aborted,
      cancelled: state.cancelled,
      connections: () => state.connections,
      open: () => state.open,
      sockets: () => new Set(state.sockets),
      setMode: (mode) => { state.mode = mode; },
      extraTools: state.extraTools,
      methods: state.methods,
      get listed() { return state.listed; },
      set listed(v) { state.listed = v; },
      set pageSize(n) { state.pageSize = n; },
      set nextCursor(v) { state.nextCursor = v; },
      // (a hang still waiting is answered first: nothing is left pending past the server)
      close: () => new Promise((done) => {
        for (const resolve of state.hanging) resolve({content: [{type: 'text', text: 'closed'}]});
        state.hanging.clear();
        server.closeAllConnections();
        server.close(() => done());
      })
    }));
  });
}

module.exports = {startRemoteServer, BIG, DEEP_RAW};
