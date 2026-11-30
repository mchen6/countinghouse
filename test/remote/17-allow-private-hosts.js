// --allowPrivateHosts (the guard stays): a host on a
// private network is allowed by name, by the operator. Only a private
// network's addresses are liftable (10/8, 172.16/12, 192.168/16, fc00::/7);
// a loopback, link-local or other non-public address, and the Redis endpoint,
// stay refused for every name. It is by the name a remote's own declaration
// connects to, so it grants nothing a module doesn't declare.
const assert = require('assert');
const net    = require('net');
const {parseRemotes} = require('../../lib/remote/declaration');
const {guardedLookup} = require('../../lib/remote/fetch');

const resolverFor = (map) => (hostname, options, cb) => {
  const address = map[hostname];
  if (address == null) return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {code: 'ENOTFOUND'}));
  const entry = {address: address, family: net.isIPv6(address) ? 6 : 4};
  return (options != null && options.all) ? cb(null, [entry]) : cb(null, entry.address, entry.family);
};
const REDIS = {host: '127.0.0.1', port: 6379};
// -> the addresses passed, or the refusal's message
const lookup = (name, address, allow, port = 443) => new Promise((resolve) => guardedLookup(resolverFor({[name]: address}),
  {debug: false, port: port, redisEndpoint: REDIS, allowPrivateHosts: allow})(name, {all: true},
  (err, addresses) => resolve(err != null ? (err.remoteCode === 'REMOTE_ADDRESS_REFUSED' ? err.message : `other: ${err.message}`) : addresses.map((a) => a.address))));

describe('remote 17: --allowPrivateHosts lifts the private-network refusal by name', () => {
  it('a listed name resolving to a private network\'s address is allowed, in any spelling of the name', async () => {
    for (const address of ['10.0.0.5', '172.20.0.1', '192.168.1.1', 'fd00::1', 'fc00::1']) {
      assert.deepStrictEqual(await lookup('ghe.example.invalid', address, ['ghe.example.invalid:443']), [address], address);
    }
    assert.deepStrictEqual(await lookup('GHE.example.invalid', '10.0.0.5', ['ghe.example.invalid:443']), ['10.0.0.5']);
    assert.deepStrictEqual(await lookup('ghe.example.invalid.', '10.0.0.5', ['ghe.example.invalid:443']), ['10.0.0.5']);
  });

  // (by host and port: a bare host is port 443 only; a listed host on another port is no allowance, and the refusal says the way)
  it('a listed host is allowed on its listed port only: another port is refused, naming the entry to add', async () => {
    assert.deepStrictEqual(await lookup('ghe.example.invalid', '10.0.0.5', ['ghe.example.invalid:443'], 443), ['10.0.0.5']);
    assert.strictEqual(await lookup('ghe.example.invalid', '10.0.0.5', ['ghe.example.invalid:443'], 8443),
      'ghe.example.invalid resolves to 10.0.0.5, which is refused: it is a private address, and --allowPrivateHosts names ghe.example.invalid for port 443 only, not 8443; the operator can add ghe.example.invalid:8443');
    assert.deepStrictEqual(await lookup('ghe.example.invalid', '10.0.0.5', ['ghe.example.invalid:8443'], 8443), ['10.0.0.5']);
    assert.match(await lookup('ghe.example.invalid', '10.0.0.5', ['ghe.example.invalid:8443', 'ghe.example.invalid:9443'], 22), /names ghe\.example\.invalid for ports 8443, 9443 only, not 22;/);
  });

  it('a name not listed is refused, and the refusal says who may allow it', async () => {
    assert.strictEqual(await lookup('other.example.invalid', '10.0.0.5', ['ghe.example.invalid:443']),
      'other.example.invalid resolves to 10.0.0.5, which is refused: it is a private address; a host on a private network can be allowed by name and port, by the operator, with --allowPrivateHosts');
    assert.strictEqual(await lookup('other.example.invalid', '10.0.0.5', []),
      'other.example.invalid resolves to 10.0.0.5, which is refused: it is a private address; a host on a private network can be allowed by name and port, by the operator, with --allowPrivateHosts');
  });

  it('a listed name resolving to an address no name can lift is refused, saying so: loopback, link-local, other non-public, the Redis endpoint', async () => {
    const even = (address, why) => `ghe.example.invalid resolves to ${address}, which is refused even with ghe.example.invalid in --allowPrivateHosts: it is ${why}`;
    for (const address of ['127.0.0.1', '::1', '0.0.0.0', '::']) assert.strictEqual(await lookup('ghe.example.invalid', address, ['ghe.example.invalid:443']), even(address, 'a loopback address'), address);
    for (const address of ['169.254.169.254', 'fe80::1']) assert.strictEqual(await lookup('ghe.example.invalid', address, ['ghe.example.invalid:443']), even(address, 'a link-local address (where cloud metadata lives)'), address);
    for (const address of ['100.100.100.200', '198.18.0.1', '224.0.0.1', '192.0.0.8', 'fec0::1', 'ff02::1']) {
      assert.strictEqual(await lookup('ghe.example.invalid', address, ['ghe.example.invalid:443']), even(address, 'a non-public address other than a private network\'s'), address);
    }
    // (listed for the Redis endpoint's own port, still refused)
    assert.strictEqual(await lookup('ghe.example.invalid', '127.0.0.1', ['ghe.example.invalid:6379'], 6379), even('127.0.0.1', 'the Redis endpoint'));
  });

  it('a module reaches only the host its own declaration names: a listed host it does not declare is no allowance for it', async () => {
    // (its declared host resolves into the private network the listed one is on)
    assert.match(await lookup('evil.example.invalid', '10.0.0.5', ['ghe.example.invalid:443']), /^evil\.example\.invalid resolves to 10\.0\.0\.5, which is refused: it is a private address/);
  });

  it('a private address written in a declaration is refused, saying it can be allowed only by name', () => {
    const r = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http', url: 'https://10.0.0.5/mcp'}]}}, {debug: false, redisEndpoint: REDIS});
    assert.deepStrictEqual(r.problems.map(String).filter((p) => p.includes('10.0.0.5') || p.includes('refused')).length > 0, true, JSON.stringify(r.problems));
    assert.ok(r.problems.some((p) => String(p).endsWith('is refused: it is a private or non-public address (a private host can be allowed only by name and port, by the operator, with --allowPrivateHosts)')), JSON.stringify(r.problems));
  });

  it('the client takes the names: a listed name\'s private address is tried, the same name unlisted refused, before any socket', async () => {
    const {createRemoteClient} = require('../../lib/remote/client');
    const remote = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http', url: 'https://ghe.example.invalid/mcp'}]}},
      {debug: false, redisEndpoint: REDIS}).remotes[0];
    // (10.255.255.1: a private address nothing answers, so a call tried there fails or times out;
    // answered a turn later, as dns.lookup is, so the connection's error reaches the call)
    const sync = resolverFor({'ghe.example.invalid': '10.255.255.1'});
    const resolve = (hostname, options, cb) => setImmediate(() => sync(hostname, options, cb));
    const codeWith = async(allow) => {
      const c = createRemoteClient(remote, null, {timeoutMs: 800, maxBytes: 1024, debug: false, redisEndpoint: REDIS, resolve, allowPrivateHosts: allow});
      try { return await c.call('echo_text', {}).then(() => 'resolved', (e) => e.code); } finally { await c.close(); }
    };
    assert.strictEqual(await codeWith([]), 'REMOTE_ADDRESS_REFUSED');
    assert.notStrictEqual(await codeWith(['ghe.example.invalid:443']), 'REMOTE_ADDRESS_REFUSED');
  });

  it('a literal no name can lift gets no hint that a name would', () => {
    for (const url of ['https://100.100.100.200/mcp', 'https://224.0.0.1/mcp']) {
      const r = parseRemotes({countinghouse: {remotes: [{name: 'probe', transport: 'streamable-http', url}]}}, {debug: false, redisEndpoint: REDIS});
      assert.ok(r.problems.some((p) => String(p).endsWith('is refused: it is a private or non-public address')), JSON.stringify(r.problems));
    }
  });

  describe('the option', () => {
    const options = require('../../lib/cli-options');
    before(() => { options.setOptions({workerThread: false, allowPrivateHosts: 'GHE.example.invalid., other.example.invalid'}); });
    after(() => { options.setOptions({workerThread: false}); });
    it('is read as host:port entries (a bare host is :443), lower-cased and without a trailing dot, and is the main thread\'s alone: never in what a worker is given', () => {
      assert.deepStrictEqual(options.allowPrivateHosts, ['ghe.example.invalid:443', 'other.example.invalid:443']);
      assert.strictEqual(options.allowPrivateHostsInvalid, null);
      assert.ok(!Object.prototype.hasOwnProperty.call(options.getOptionsForWorker(), 'allowPrivateHosts'));
      // (said in the start line)
      assert.deepStrictEqual(options.getOptionsForLog().allowPrivateHosts, ['ghe.example.invalid:443', 'other.example.invalid:443']);
    });
    it('anything but a host or host:port stops the start: an IP in any spelling, a loopback name, a pattern, a bare flag', () => {
      const {allowedHostNames} = require('../../lib/remote/declaration');
      for (const bad of ['10.0.0.5', '10.0.0', '167772165', '0x0a000005', 'fd00::1', 'localhost', '*.corp.invalid', 'ghe.example.invalid:0', 'ghe.example.invalid:65536', 'ghe.example.invalid:x', '10.0.0.5:443', true, ['ghe.example.invalid', true], 167772165]) {
        assert.notStrictEqual(allowedHostNames(bad).invalid, null, JSON.stringify(bad));
      }
      assert.deepStrictEqual(allowedHostNames('a.example.invalid,b.example.invalid:8443,a.example.invalid:443').names, ['a.example.invalid:443', 'b.example.invalid:8443']);
    });
  });
});
