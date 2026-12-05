'use strict';
// Listening on a path: a module's net server could listen on a Unix socket
// or a named pipe anywhere the system user can write, under enforce and
// under --hardened (Node's permission model doesn't check the bind, and
// server.listen's guard checked only descriptors and handles). It learned
// whether a file outside its root exists (EADDRINUSE against EACCES:
// libuv answers EACCES for a folder that isn't there), made socket entries
// there, and could take a path first: the
// runtime's own --sessionSocket, which then stopped the start.
// Every such bind ends in the Pipe handle's bind(name), whatever the entry
// (net, http, https, http2 and tls servers, a handle built from an
// instance's constructor): locked there. Under enforce it answers EACCES
// whatever the path, so nothing is made and nothing is learned; under audit
// it is reported ('listen-path') and runs as written. TCP is untouched.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const {inWorker, install, CAPTURE_SOURCE} = require('../helpers/lockdown-worker');

const WIN = process.platform === 'win32';
const LINUX = process.platform === 'linux';

describe('sandbox 80: a module cannot listen on a path or a pipe', function() {
  this.timeout(60000);
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-80-']);

  // (also under the permission model, as --hardened relaunches: the Pipe
  // prototype is then taken from a socket, not the binding)
  const ways = [];
  for (const mode of ['audit', 'enforce']) for (const permission of [false, true]) ways.push([mode, permission]);
  // a named pipe that isn't there: ENOENT (Windows: what nothing made)
  const absent = (name) => new Promise((resolve) => {
    const s = net.connect(name);
    s.on('connect', () => { s.destroy(); resolve('connected'); });
    s.on('error', (e) => resolve(e.code));
  });
  ways.forEach(([mode, permission]) => {
    it(`${mode}${permission ? ', under the permission model' : ''}: every listen on a path or pipe ${mode === 'enforce' ? 'is refused EACCES, makes nothing and says nothing of what is there' : 'is reported and runs as written'}; TCP listens`, async() => {
      const dir = trees.mkdtemp('ch-sandbox-80-');
      // something already there, and a folder that isn't
      fs.writeFileSync(path.join(dir, 'exists'), 'a file of the host\'s\n');
      const tag = `${mode}${permission ? 'p' : ''}`;
      const at = (name) => (WIN ? `\\\\.\\pipe\\ch-80-${tag}-${name}-${process.pid}` : path.join(dir, `${name}.sock`));
      const places = {
        plain: at('plain'),
        options: at('options'),
        http: at('http'),
        https: at('https'),
        tls: at('tls'),
        http2: at('http2'),
        listen2: at('listen2'),
        createHandle: at('createHandle'),
        handle: at('handle'),
        // (Windows: a name that isn't a pipe path, which the bind takes as
        // given -- shown as given, never resolved against a drive's folder)
        relative: WIN ? `Z:ch-80-${tag}-${process.pid}` : null,
        // (Windows' other spelling of a pipe)
        verbatim: WIN ? `\\\\?\\pipe\\ch-80-${tag}-verbatim-${process.pid}` : null,
        abstract: LINUX ? `\0ch-80-${tag}-${process.pid}` : null,
        exists: WIN ? null : path.join(dir, 'exists'),
        missing: WIN ? null : path.join(dir, 'none', 'x.sock')
      };
      const r = inWorker(`
        const net = require('net');
        const http = require('http');
        const https = require('https');
        const tls = require('tls');
        const http2 = require('http2');
        ${CAPTURE_SOURCE}
        const P = ${JSON.stringify(places)};
        ${install({mode})}
        const out = {};
        // a server's listen: 'listening' or the error's code, and closed
        const outcome = (server, args) => new Promise((resolve) => {
          server.on('error', (e) => resolve('error ' + e.code));
          try {
            server.listen(...args, () => server.close(() => resolve('listening')));
          } catch (e) { resolve('threw ' + (e.code || e.message)); }
        });
        out.plain = await outcome(net.createServer(), [P.plain]);
        out.options = await outcome(net.createServer(), [{path: P.options, readableAll: true}]);
        out.http = await outcome(http.createServer(), [P.http]);
        out.https = await outcome(https.createServer(), [P.https]);
        out.tls = await outcome(tls.createServer(), [P.tls]);
        out.http2 = await outcome(http2.createServer(), [P.http2]);
        // (net's own internals: the legacy _listen2, and _createServerHandle,
        // which answers a handle or an error number)
        out.listen2 = await new Promise((resolve) => {
          const server = net.createServer();
          server.on('error', (e) => resolve('error ' + e.code));
          server.on('listening', () => server.close(() => resolve('listening')));
          try { server._listen2(P.listen2, -1, -1, 511); } catch (e) { resolve('threw ' + (e.code || e.message)); }
        });
        const made = net._createServerHandle(P.createHandle, -1, -1);
        out.createHandle = typeof(made) === 'number' ? made : 'handle';
        if (typeof(made) !== 'number') made.close();
        if (P.verbatim != null) out.verbatim = await outcome(net.createServer(), [P.verbatim]);
        if (P.abstract != null) out.abstract = await outcome(net.createServer(), [P.abstract]);
        if (P.exists != null) out.exists = await outcome(net.createServer(), [P.exists]);
        if (P.missing != null) out.missing = await outcome(net.createServer(), [P.missing]);
        // the Pipe handle itself, built from its prototype's constructor
        // (1: a server pipe), bound directly
        const pipe = capture.Pipe();
        const d = Object.getOwnPropertyDescriptor(pipe, 'bind');
        out.bindLocked = d != null && d.writable === false && d.configurable === false;
        const h = new pipe.constructor(1);
        out.handleBind = h.bind(P.handle);
        h.close();
        // (a name that isn't a string: refused EINVAL in both modes, and
        // reported by its type)
        const odd = new pipe.constructor(1);
        out.oddBind = odd.bind({toString: () => P.handle});
        odd.close();
        if (P.relative != null) {
          const rel = new pipe.constructor(1);
          rel.bind(P.relative);
          rel.close();
        }
        // a name far longer than any bind takes: reported cut, as a
        // require's name is (an abstract one, so no file is ever made)
        if (P.abstract != null) {
          // (two that differ only past the cut: each reported, as they are two)
          for (const end of ['a', 'b']) {
            const long = new pipe.constructor(1);
            long.bind(P.abstract + 'L'.repeat(5000) + end);
            long.close();
          }
        }
        out.tcp = await outcome(net.createServer(), [0, '127.0.0.1']);
        out.reports = reports.filter((l) => l.startsWith('listen-path '));
        return out;`, {permission});
      const all = JSON.stringify(r);
      assert.strictEqual(r.thrown, undefined, all);
      assert.strictEqual(r.bindLocked, true, all);
      assert.strictEqual(r.tcp, 'listening', all);
      const made = (p) => !WIN && fs.existsSync(p);
      // (as the bind reaches it: resolved, an abstract name's NUL as @)
      const shown = (p) => (p.startsWith('\0') ? `@${p.slice(1)}` : path.resolve(p));
      const served = ['plain', 'options', 'http', 'https', 'tls', 'http2', 'listen2'].concat(WIN ? ['verbatim'] : [], LINUX ? ['abstract'] : []);
      if (mode === 'enforce') {
        for (const k of served) assert.strictEqual(r[k], 'error EACCES', `${k}: ${all}`);
        // what is there or not answers the same
        if (!WIN) {
          assert.strictEqual(r.exists, 'error EACCES', all);
          assert.strictEqual(r.missing, 'error EACCES', all);
          for (const k of served.concat(['handle', 'createHandle'])) if (places[k] != null && !places[k].startsWith('\0')) assert.strictEqual(made(places[k]), false, `${k} made: ${all}`);
        } else {
          for (const k of served.concat(['handle', 'createHandle'])) assert.strictEqual(await absent(places[k]), 'ENOENT', `${k} made: ${all}`);
        }
        assert.ok(r.handleBind < 0, `the handle's own bind went through: ${all}`);
        assert.ok(typeof(r.createHandle) === 'number' && r.createHandle < 0, `_createServerHandle made a handle: ${all}`);
      } else {
        for (const k of served) assert.strictEqual(r[k], 'listening', `${k}: ${all}`);
        if (!WIN) {
          // as written: what is there answers as it would (libuv's EACCES
          // for a folder that isn't there)
          assert.strictEqual(r.exists, 'error EADDRINUSE', all);
          assert.strictEqual(r.missing, 'error EACCES', all);
        }
        assert.strictEqual(r.handleBind, 0, all);
        assert.strictEqual(r.createHandle, 'handle', all);
      }
      // (not a string: EINVAL in both modes, reported by its type)
      assert.ok(typeof(r.oddBind) === 'number' && r.oddBind < 0, `a name that isn't a string was bound: ${all}`);
      assert.ok(r.reports.includes('listen-path a object'), `not reported by its type: ${all}`);
      if (WIN) assert.ok(r.reports.includes(`listen-path ${places.relative}`), `a name that isn't a pipe path, as given: ${all}`);
      // reported in both modes, each path once, as given (an abstract name
      // with @ for its leading NUL)
      for (const k of served.concat(['handle', 'createHandle'])) {
        const n = r.reports.filter((l) => l === `listen-path ${shown(places[k])}`).length;
        assert.ok(n === 1, `${k} reported ${n} times: ${all}`);
      }
      if (LINUX) {
        const long = r.reports.filter((l) => l.startsWith(`listen-path ${shown(places.abstract)}L`));
        assert.ok(long.length === 2 && long.every((l) => l.length === 'listen-path '.length + 200), `the long names' reports: ${long.map((l) => l.length)}`);
      }
    });
  });
  trees.hooks();
});
