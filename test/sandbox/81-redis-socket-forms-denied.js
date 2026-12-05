'use strict';
// The Redis socket a --redisUrl names is denied to modules in every form that
// names one: the bare path the runtime connects to, and the unix: and
// redis+unix: URLs the start refuses (denied anyway, so a refused form never
// leaves the socket open), their path percent-decoded. The denied set once
// came from the WHATWG parser alone: a bare path, which isn't a URL, denied
// nothing, and a percent-encoded path denied a name no socket has.
// Under audit and enforce alike, a connection to it is refused EACCES and
// reported 'redis', as sandbox 51 asserts at the handle for a set given
// directly.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {inWorker, LOCKDOWN} = require('../helpers/lockdown-worker');

describe('sandbox 81: the Redis socket a --redisUrl names is denied, in every form', function() {
  this.timeout(60000);
  const trees = require('../helpers/test-tmp').forFile(['ch-sandbox-81-']);
  const config = require('../../lib/module-sandbox-config');

  // (a folder with a space, which a URL percent-encodes)
  let sock;
  before(function() {
    if (process.platform === 'win32') return this.skip();
    const dir = path.join(trees.mkdtemp('ch-sandbox-81-'), 'my redis');
    fs.mkdirSync(dir);
    sock = path.join(dir, 'r.sock');
  });
  const forms = () => {
    const encoded = sock.split('/').map(encodeURIComponent).join('/');
    return {
      bare: sock,
      unix: `unix://${encoded}`,
      'redis+unix': `redis+unix://${encoded}`,
      // (a query, as a refused form may carry one: the path is what is denied)
      'unix with a query': `unix://${encoded}?db=3`
    };
  };

  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a connection to the socket is refused EACCES and reported, whichever form named it`, function() {
      if (process.platform === 'win32') return this.skip();
      for (const [form, redisUrl] of Object.entries(forms())) {
        const denied = config.deniedEndpoints(redisUrl, null);
        assert.ok(denied.socketPaths.includes(sock), `${form}: ${JSON.stringify(denied)}`);
        const r = inWorker(`
          const net = require('net');
          const hits = {sock: 0};
          const server = await new Promise((resolve) => {
            const s = net.createServer((c) => { hits.sock++; c.destroy(); });
            s.listen(${JSON.stringify(sock)}, () => resolve(s));
          });
          const reports = [];
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: ${JSON.stringify(denied)}}, (rule, target) => reports.push(rule + ' ' + target));
          const out = {};
          // (refused where it is asked, a throw, or at the handle, an error)
          out.connect = await new Promise((resolve) => {
            let s;
            try { s = net.connect(${JSON.stringify(sock)}); } catch (e) { return resolve('refused ' + e.code); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          await new Promise((res) => setTimeout(res, 100));
          out.hits = hits;
          out.reports = reports.filter((l) => l.startsWith('redis '));
          await new Promise((res) => server.close(res));
          return out;`);
        const all = `${form}: ${JSON.stringify(r)}`;
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.connect, 'refused EACCES', all);
        assert.strictEqual(r.hits.sock, 0, all);
        assert.ok(r.reports.includes(`redis ${sock}`), all);
      }
    });
  }

  // A socket configured by a path through a link (a /var/run/... that is /run/...) is denied by its real path too,
  // resolved on the main thread when the denied set is built: the denial compares paths as written, so a module
  // connecting by the real path got past it. (A link the module makes itself, or /proc/self/root/..., is the residual
  // the security model names.)
  for (const mode of ['audit', 'enforce']) {
    it(`${mode}: a socket configured through a link is refused by its real path too`, async function() {
      if (process.platform === 'win32') return this.skip();
      const net = require('net');
      const real = path.join(trees.mkdtemp('ch-sandbox-81-'), 'real');
      fs.mkdirSync(real);
      const linked = `${real}-link`;
      fs.symlinkSync(real, linked);
      const realSock = path.join(fs.realpathSync.native(real), 'r.sock');
      // (built before the socket exists: a Redis that makes its socket after the runtime starts)
      const denied = config.deniedEndpoints(path.join(linked, 'r.sock'), null);
      const hits = {sock: 0};
      const server = await new Promise((resolve) => {
        const srv = net.createServer((c) => { hits.sock++; c.destroy(); });
        srv.listen(realSock, () => resolve(srv));
      });
      try {
        assert.ok(denied.socketPaths.includes(path.join(linked, 'r.sock')), `as given: ${JSON.stringify(denied)}`);
        assert.ok(denied.socketPaths.includes(realSock), `by its real path: ${JSON.stringify(denied)}`);
        const r = inWorker(`
          const net = require('net');
          const reports = [];
          require(${JSON.stringify(LOCKDOWN)}).install({moduleName: 'lockdown-probe', moduleRoot: process.cwd(), mode: ${JSON.stringify(mode)},
            denied: ${JSON.stringify(denied)}}, (rule, target) => reports.push(rule + ' ' + target));
          const out = {};
          out.connect = await new Promise((resolve) => {
            let s;
            try { s = net.connect(${JSON.stringify(realSock)}); } catch (e) { return resolve('refused ' + e.code); }
            s.on('error', (e) => resolve('refused ' + e.code));
            s.on('connect', () => { s.destroy(); resolve('connected'); });
          });
          out.reports = reports.filter((l) => l.startsWith('redis '));
          return out;`);
        const all = JSON.stringify(r);
        assert.strictEqual(r.thrown, undefined, all);
        assert.strictEqual(r.connect, 'refused EACCES', all);
        assert.ok(r.reports.includes(`redis ${realSock}`), all);
      } finally {
        await new Promise((res) => server.close(res));
      }
      assert.strictEqual(hits.sock, 0, 'nothing reached the socket');
    });
  }
  trees.hooks();
});
