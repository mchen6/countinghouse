'use strict';
// A connect the lockdown refuses at the native handle (a denied socket by
// another path, a denied endpoint through a rewritten connect) fails as the
// kernel's own failure would: its request completes later, from the event
// loop, with the code. A TCP connect refused there starts nothing; a Unix
// socket one is made to a place that is no socket, and fails there
// (sandbox 99). On Node 22,
// http attaches its socket's error listener a tick after the connect starts,
// so a code returned at once became an unhandled 'error' there (the worker
// logged it and lived on, and the module's request saw ECONNRESET), not the
// request's own EACCES. Under audit and enforce alike (the Redis denial is
// under both).
const assert = require('assert');
const {inWorker, LOCKDOWN} = require('../helpers/lockdown-worker');

describe('sandbox 83: a connect refused at the handle fails on its request, as the kernel\'s own failure would', function() {
  this.timeout(60000);
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-83-']);

  ['audit', 'enforce'].forEach((mode) => {
    it(`${mode}: http, net and a handle's own connect each get EACCES later, with nothing unhandled and nothing reached`, function() {
      if (process.platform === 'win32') return this.skip();
      const top = trees.mkdtemp('ch-sandbox-83-');
      const r = inWorker(`
        const net = require('net');
        const http = require('http');
        const fs = require('fs');
        const path = require('path');
        // as a module worker has it: an error nobody handled is logged, the worker lives on
        const uncaught = [];
        process.on('uncaughtException', (e) => uncaught.push(String(e && e.code)));
        const hits = {pipe: 0, denied: 0, allowed: 0};
        const listen = (at, key) => new Promise((resolve) => {
          const s = http.createServer((q, a) => { hits[key]++; a.end('x'); });
          s.on('connection', () => { if (key !== 'allowed') hits[key]++; });
          s.listen(...at, () => resolve(s));
        });
        const top = ${JSON.stringify(top)};
        const sock = path.join(top, 'r.sock');
        const servers = [await listen([sock], 'pipe'), await listen([0, '127.0.0.1'], 'denied'), await listen([0, '127.0.0.1'], 'allowed')];
        const DENIED = servers[1].address().port;
        const ALLOWED = servers[2].address().port;
        // another path to the denied socket: the main thread's answer for it is "the socket"
        const link = path.join(top, 'link.sock');
        fs.symlinkSync(sock, link);
        const asked = [];
        require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
          denied: {endpoints: [{host: '127.0.0.1', port: DENIED}], socketPaths: [sock]}}, () => {},
          {connectTarget: (p) => { asked.push(p); return p === link; }, connectDone: () => {}});
        const out = {};
        const viaHttp = (opts) => new Promise((resolve) => {
          let req;
          try { req = http.request(Object.assign({path: '/', method: 'GET'}, opts)); } catch (e) { return resolve('threw ' + e.code); }
          req.once('response', (res) => { res.resume(); resolve('connected'); });
          req.once('error', (e) => resolve('error ' + e.code));
          setTimeout(() => { req.destroy(); resolve('timeout'); }, 3000);
          req.end();
        });
        // 1. http over the link to the denied socket
        out.httpLink = await viaHttp({socketPath: link});
        // 2. http whose socket's handle is given a prototype of its own whose
        // connect calls the original toward the denied port
        let tcp = null;
        // (no agent: one of http's own would make its connection itself, never by createConnection)
        out.httpTcp = await viaHttp({host: '127.0.0.1', port: ALLOWED, createConnection: () => {
          const s = new net.Socket();
          s.connect({port: ALLOWED, host: 'localhost', family: 4, lookup: (h, o, cb) => {
            tcp = Object.getPrototypeOf(s._handle);
            const mine = Object.create(tcp);
            Object.defineProperty(mine, 'connect', {value: function(req, addr) { return tcp.connect.call(this, req, addr, DENIED); }});
            Object.setPrototypeOf(s._handle, mine);
            cb(null, '127.0.0.1', 4);
          }});
          return s;
        }});
        // 3. a raw net.connect over the link: the call returns, connecting, and the error comes later
        out.net = await new Promise((resolve) => {
          const s = net.connect(link);
          const connecting = s.connecting;
          let errors = 0;
          s.on('error', () => { errors++; });
          s.once('error', (e) => s.once('close', () => setTimeout(() => resolve((connecting ? 'connecting, then ' : 'not connecting, then ') + e.code + ', closed, errors ' + errors), 100)));
          s.once('connect', () => { s.destroy(); resolve('connected'); });
        });
        // 4. the module calls a handle's connect itself, with a request of its own
        out.own = await new Promise((resolve) => {
          const probe = net.connect(path.join(top, 'none.sock'));
          probe.on('error', () => {});
          const Handle = probe._handle.constructor;
          probe.destroy();
          const handle = new Handle(0);
          let returned = false;
          let calls = 0;
          let first = null;
          const req = {oncomplete(status, h, q, readable, writable) {
            calls++;
            if (calls > 1) return;
            first = {status, sameHandle: h === handle, sameReq: q === req, readable, writable, afterReturn: returned, fd: handle.fd >= 0 ? 'set' : 'none'};
            // closed after its error, as net closes it: no second completion, and the close completes
            handle.close(() => { first.closed = true; });
            setTimeout(() => resolve(Object.assign(first, {calls})), 300);
          }};
          const rc = handle.connect(req, link);
          returned = true;
          out.ownReturned = rc;
          // (bounded: a request never completed is said, not waited for)
          setTimeout(() => resolve('never completed'), 2000);
        });
        await new Promise((res) => setTimeout(res, 200));
        // an allowed connect still connects
        out.allowed = await viaHttp({host: '127.0.0.1', port: ALLOWED, agent: false});
        out.hits = hits;
        out.uncaught = uncaught;
        out.askedLink = asked.filter((p) => p === link).length;
        for (const s of servers) await new Promise((res) => s.close(() => res()));
        return out;`);
      const all = JSON.stringify(r);
      assert.strictEqual(r.hits.pipe, 0, `the denied socket was reached: ${all}`);
      assert.strictEqual(r.hits.denied, 0, `the denied endpoint was reached: ${all}`);
      assert.deepStrictEqual(r.uncaught, [], `an unhandled error: ${all}`);
      assert.strictEqual(r.httpLink, 'error EACCES', all);
      assert.strictEqual(r.httpTcp, 'error EACCES', all);
      assert.strictEqual(r.net, 'connecting, then EACCES, closed, errors 1', all);
      // the handle's connect answers its own request later, in the shape the native side does: a Unix socket's is
      // made where no socket is (its handle has a socket), and fails there
      assert.strictEqual(r.ownReturned, 0, all);
      assert.deepStrictEqual(r.own, {status: -13, sameHandle: true, sameReq: true, readable: false, writable: false, afterReturn: true, fd: 'set', closed: true, calls: 1}, all);
      // (asked once for each connect by the link: http, net and the handle's own)
      assert.strictEqual(r.askedLink, 3, all);
      assert.strictEqual(r.allowed, 'connected', all);
    });
  });
  // (the operator's log says what happened: a refusal made under audit is
  // logged as blocked, never "allowed, audit")
  it('a refusal the lockdown makes in every mode is logged as blocked under audit too', () => {
    const {violationBlocked} = require('../../lib/module-manager');
    for (const rule of ['redis', 'connect-check']) {
      assert.strictEqual(violationBlocked(rule, 'audit'), true, rule);
      assert.strictEqual(violationBlocked(rule, 'enforce'), true, rule);
    }
    // (a rule audit only reports: sandbox 05's cachedData line)
    assert.strictEqual(violationBlocked('vm', 'audit'), false);
    assert.strictEqual(violationBlocked('vm', 'enforce'), true);
  });
  trees.hooks();
});
