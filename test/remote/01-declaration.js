// RC1-min (docs/superpowers/specs/2026-11-11-rc1-min-remote-mcp-design.md,
// section 1): package.json's countinghouse.remotes, parsed and refused at
// load with the declaration's position and field.
const assert = require('assert');
const {parseRemotes, fixFormOf} = require('../../lib/remote/declaration');

// The first pack's declaration, as @countinghouse/ch-access-github writes it.
const GITHUB = {
  name: 'github',
  transport: 'streamable-http',
  url: 'https://api.githubcopilot.com/mcp/',
  headers: {'X-MCP-Toolsets': 'actions,repos'},
  credential: {env: 'COUNTINGHOUSE_GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'},
  tools: ['actions_list', 'get_job_logs', 'list_commits']
};
// (the same with no tools: refused, as every remote names its tools)
const NO_TOOLS = (() => { const r = Object.assign({}, GITHUB); delete r.tools; return r; })();
const REDIS = {host: '127.0.0.1', port: 6379};
const pkgWith = (remotes) => ({name: 'm', countinghouse: {role: 'part', remotes: remotes}});
const one = (fields) => pkgWith([Object.assign({}, GITHUB, fields)]);
const parse = (pkg, opts) => parseRemotes(pkg, Object.assign({debug: false, redisEndpoint: REDIS}, opts));

describe('remote 01: the remotes declaration', () => {
  it('accepts the first pack\'s declaration as written', () => {
    const r = parse(pkgWith([GITHUB]));
    assert.deepStrictEqual(r.problems, []);
    assert.strictEqual(r.remotes.length, 1);
    const g = r.remotes[0];
    assert.strictEqual(g.name, 'github');
    assert.strictEqual(g.origin, 'https://api.githubcopilot.com');
    assert.strictEqual(g.url.href, 'https://api.githubcopilot.com/mcp/');
    assert.deepStrictEqual(g.headers, {'X-MCP-Toolsets': 'actions,repos'});
    assert.deepStrictEqual(g.credential, {env: 'COUNTINGHOUSE_GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'});
  });

  // a remote names the tools it is used for, so its credential goes to those only
  it('tools: the remote tools it is used for, as a list of names, kept exactly', () => {
    const r = parse(one({tools: ['actions_list', 'get_job_logs', 'list_commits']}));
    assert.deepStrictEqual(r.problems, []);
    assert.deepStrictEqual(r.remotes[0].tools, ['actions_list', 'get_job_logs', 'list_commits']);
    // (absent: refused, naming the field; its fix form asks for the list -- a remote's key goes to named tools only)
    const absent = parse(pkgWith([NO_TOOLS]));
    assert.deepStrictEqual([absent.remotes, absent.problems], [[], ['countinghouse.remotes[0] names no tools: list the remote tools the module calls, as "tools": ["<tool>", ...]']]);
    assert.match(fixFormOf(pkgWith([NO_TOOLS])), /"tools":\["<tool>"\]/);
  });

  // (the same caps a binding has -- URL 2048, 32 headers, a name of 128 and a value of 1024 -- so every declaration can
  // be bound: the Fable high on the per-tool binding)
  it('a remote\'s URL and headers are bounded as a binding\'s are', () => {
    const at = 'countinghouse.remotes[0]';
    assert.deepStrictEqual(parse(one({headers: Object.fromEntries(Array.from({length: 32}, (_, i) => [`X-H${i}`, 'v'.repeat(1024)])), tools: ['a']})).problems, []);
    for (const [extra, problem] of [
      [{url: `https://api.githubcopilot.com/${'p'.repeat(2048)}`}, `${at}.url is longer than 2048 characters`],
      [{headers: Object.fromEntries(Array.from({length: 33}, (_, i) => [`X-H${i}`, 'v']))}, `${at}.headers holds more than 32 headers`],
      [{headers: {['X'.repeat(129)]: 'v'}}, `${at}.headers: a name is longer than 128 characters`],
      [{headers: {A: 'v'.repeat(1025)}}, `${at}.headers.A: the value is longer than 1024 characters`]]) {
      assert.deepStrictEqual(parse(one({tools: ['a'], ...extra})).problems, [problem], problem);
    }
  });

  it('tools: a list that isn\'t 1 to 64 names, a name that isn\'t one, or one named twice is refused, by position', () => {
    const at = 'countinghouse.remotes[0].tools';
    const shape = `${at} must be a list of 1 to 64 tool names`;
    for (const [tools, problem] of [
      ['actions_list', shape], [[], shape], [Array.from({length: 65}, (_, i) => `t${i}`), shape],
      [['actions_list', 'bell\u0007'], `${at}[1] is not a tool name`], [['\u202elist'], `${at}[0] is not a tool name`], [[''], `${at}[0] is not a tool name`],
      [[42], `${at}[0] is not a tool name`], [['x'.repeat(129)], `${at}[0] is not a tool name`], [['a', 'b', 'a'], `${at}[2] names a tool already listed`]]) {
      const r = parse(one({tools}));
      assert.deepStrictEqual([r.remotes, r.problems], [[], [problem]], JSON.stringify(tools).slice(0, 60));
    }
    assert.deepStrictEqual(parse(one({tools: Array.from({length: 64}, (_, i) => `t${i}`)})).problems, [], '64 is allowed');
    // (visible ASCII: a slash or a colon is a name; a space, a joiner, a look-alike letter or a non-breaking space is not,
    // as what a user binds a key to must print as it is -- #647's Fable high, L1; null is no list -- L5)
    assert.deepStrictEqual(parse(one({tools: ['repos/list', 'a:b']})).problems, []);
    for (const bad of ['list commits', 'dele\u200cte_file', '\u0430ctions_list', '\u00a0list', 'caf\u00e9']) {
      assert.deepStrictEqual(parse(one({tools: [bad]})).problems, [`${at}[0] is not a tool name`], JSON.stringify(bad));
    }
    assert.deepStrictEqual(parse(one({tools: null})).problems, [shape], 'null');
  });

  it('tools: the validate meaning names them, and a refused declaration\'s fix form keeps them (a placeholder for a bad list)', () => {
    const {meaningOf} = require('../../lib/remote/declaration');
    const g = parse(one({tools: ['actions_list', 'list_commits']})).remotes[0];
    assert.strictEqual(meaningOf(g), 'sends the credential COUNTINGHOUSE_GITHUB_TOKEN to https://api.githubcopilot.com as "Authorization: Bearer <value>", when it connects and lists the tools, and to call only "actions_list", "list_commits"');
    assert.match(fixFormOf(one({tools: ['bell\u0007']})), /"tools":\["<tool>"\]/);
    // (a refused list's fix form names each tool once -- L2)
    assert.match(fixFormOf(pkgWith([{name: 'github', url: 'https://api.githubcopilot.com/mcp/', credential: 'GITHUB_TOKEN', tools: ['a', 'b', 'a']}])), /"tools":\["a","b"\]/);
    assert.match(fixFormOf(pkgWith([{name: 'github', url: 'https://api.githubcopilot.com/mcp/', credential: 'GITHUB_TOKEN', tools: ['actions_list']}])), /^the shortest form is \{"name":"github","url":"https:\/\/api\.githubcopilot\.com\/mcp\/","credential":"GITHUB_TOKEN","tools":\["actions_list"\]\}/);
  });

  // M6 (#413 rev 3 section 16, rule 7): a credential is one variable
  it('a fallbackEnv is refused: it is no longer read', () => {
    const r = parse(one({credential: {env: 'COUNTINGHOUSE_GITHUB_TOKEN', fallbackEnv: 'GITHUB_TOKEN'}}));
    assert.deepStrictEqual(r.remotes, []);
    assert.deepStrictEqual(r.problems, ['countinghouse.remotes[0].credential.fallbackEnv is no longer read: a credential is one variable, named by env']);
  });

  it('gives the credential its defaults and allows no credential at all', () => {
    const d = parse(one({credential: {env: 'TOKEN'}})).remotes[0];
    assert.deepStrictEqual(d.credential, {env: 'TOKEN', header: 'Authorization', scheme: 'Bearer'});
    const none = Object.assign({}, GITHUB);
    delete none.credential;
    assert.strictEqual(parse(pkgWith([none])).remotes[0].credential, null);
  });

  // M3 (#413 section 6.1): the shortest declaration, and what it expands to.
  it('the short form: a string credential and no transport parse to the expanded form', () => {
    const short = {name: 'github', url: 'https://api.githubcopilot.com/mcp/', credential: 'GITHUB_TOKEN', tools: ['actions_list']};
    const r = parse(pkgWith([short]));
    assert.deepStrictEqual(r.problems, []);
    const g = r.remotes[0];
    assert.deepStrictEqual(g.credential, {env: 'GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'});
    assert.strictEqual(g.origin, 'https://api.githubcopilot.com');
    assert.strictEqual(JSON.stringify(g.declared), '{"name":"github","transport":"streamable-http","url":"https://api.githubcopilot.com/mcp/","tools":["actions_list"],' +
      '"credential":{"env":"GITHUB_TOKEN","header":"Authorization","scheme":"Bearer"}}');
  });

  it('the expanded form keeps headers when given, and has no credential when none is declared', () => {
    const g = parse(pkgWith([GITHUB])).remotes[0];
    assert.deepStrictEqual(g.declared, {name: 'github', transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/',
      tools: ['actions_list', 'get_job_logs', 'list_commits'], headers: {'X-MCP-Toolsets': 'actions,repos'},
      credential: {env: 'COUNTINGHOUSE_GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'}});
    const none = {name: 'open', url: 'https://example.com/mcp', tools: ['search']};
    assert.deepStrictEqual(parse(pkgWith([none])).remotes[0].declared, {name: 'open', transport: 'streamable-http', url: 'https://example.com/mcp', tools: ['search']});
  });

  it('a string credential that is not a variable name is refused, by position; a given transport must still be streamable-http', () => {
    for (const bad of ['', 'GITHUB TOKEN', '1TOKEN', 'TOKEN=x']) {
      const r = parse(one({credential: bad}));
      assert.deepStrictEqual(r.remotes, [], JSON.stringify(bad));
      assert.ok(r.problems.some((p) => p.includes('remotes[0].credential')), `${JSON.stringify(bad)}: ${JSON.stringify(r.problems)}`);
    }
    assert.ok(parse(one({transport: 'sse'})).problems.some((p) => p.includes('remotes[0].transport')));
    assert.ok(parse(one({transport: null})).problems.some((p) => p.includes('remotes[0].transport')));
  });

  it('a module with no remotes has none, and no problem', () => {
    assert.deepStrictEqual(parse({name: 'm'}), {remotes: [], problems: []});
    assert.deepStrictEqual(parse({name: 'm', countinghouse: {calls: []}}), {remotes: [], problems: []});
  });

  // Each row: [label, package, the field the problem names].
  const REFUSED = [
    ['not an array', pkgWith({github: GITHUB}), 'remotes'],
    ['two entries', pkgWith([GITHUB, Object.assign({}, GITHUB, {name: 'other'})]), 'remotes[1]'],
    ['an unknown field', one({foo: 1}), 'remotes[0].foo'],
    ['a name with a capital', one({name: 'GitHub'}), 'remotes[0].name'],
    ['an unknown transport', one({transport: 'stdio'}), 'remotes[0].transport'],
    ['http without debug', one({url: 'http://example.com/mcp'}), 'remotes[0].url'],
    ['user info in the url', one({url: 'https://u:p@example.com/mcp'}), 'remotes[0].url'],
    ['a fragment in the url', one({url: 'https://example.com/mcp#x'}), 'remotes[0].url'],
    ['a relative url', one({url: '/mcp'}), 'remotes[0].url'],
    ['a header name that is not a token', one({headers: {'Bad Name': 'x'}}), 'remotes[0].headers'],
    ['a header value with CR LF', one({headers: {'X-A': 'a\r\nX-B: b'}}), 'remotes[0].headers'],
    ['a header value that is not a string', one({headers: {'X-A': 1}}), 'remotes[0].headers'],
    ['Authorization with no credential block', (() => { const r = Object.assign({}, GITHUB, {headers: {authorization: 'x'}}); delete r.credential; return pkgWith([r]); })(), 'remotes[0].headers'],
    ['the credential\'s own header', one({headers: {Authorization: 'x'}}), 'remotes[0].headers'],
    ['a hop-by-hop header', one({headers: {Connection: 'close'}}), 'remotes[0].headers'],
    ['a header Connection names', one({headers: {'Keep-Alive': 'x'}}), 'remotes[0].headers'],
    ['the transport\'s Host', one({headers: {Host: 'x'}}), 'remotes[0].headers'],
    ['the transport\'s session id', one({headers: {'mcp-session-id': 'x'}}), 'remotes[0].headers'],
    ['a grant credential', one({credential: {grant: 'refresh-token'}}), 'remotes[0].credential'],
    ['a credential with no env', one({credential: {header: 'Authorization'}}), 'remotes[0].credential.env'],
    ['a private IPv4 address', one({url: 'https://10.1.2.3/mcp'}), 'remotes[0].url'],
    ['a short-form private address', one({url: 'https://10.5/mcp'}), 'remotes[0].url'],
    ['an IPv6 loopback', one({url: 'https://[::1]/mcp'}), 'remotes[0].url'],
    ['an IPv4-mapped private address', one({url: 'https://[::ffff:192.168.1.1]/mcp'}), 'remotes[0].url'],
    ['localhost', one({url: 'https://localhost/mcp'}), 'remotes[0].url'],
    ['a RHEL loopback name', one({url: 'https://localhost4/mcp'}), 'remotes[0].url']
  ];
  REFUSED.forEach(([label, pkg, field]) => {
    it(`refuses ${label}, naming ${field}`, () => {
      const r = parse(pkg);
      assert.deepStrictEqual(r.remotes, [], label);
      assert.ok(r.problems.length > 0 && r.problems.some((p) => p.includes(field)), `${label}: ${JSON.stringify(r.problems)}`);
    });
  });

  it('refuses a duplicate name', () => {
    const r = parseRemotes(pkgWith([GITHUB, GITHUB]), {debug: false, redisEndpoint: REDIS, maxRemotes: 2});
    assert.ok(r.problems.some((p) => p.includes('remotes[1].name')), JSON.stringify(r.problems));
  });

  it('refuses the Redis endpoint, even under debug', () => {
    for (const debug of [false, true]) {
      const r = parse(one({url: 'http://127.0.0.1:6379/'}), {debug: debug});
      assert.ok(r.problems.some((p) => p.includes('remotes[0].url')), `debug ${debug}: ${JSON.stringify(r.problems)}`);
    }
  });

  // Review Focus 3: the set of headers sent is never ambiguous.
  it('header names are compared case-insensitively', () => {
    assert.ok(parse(one({headers: {'X-A': '1', 'x-a': '2'}})).problems.some((p) => p.includes('remotes[0].headers')));
    assert.ok(parse(one({headers: {AUTHORIZATION: 'x'}})).problems.some((p) => p.includes('remotes[0].headers')));
  });

  it('http to a loopback host is accepted only under debug', () => {
    const local = one({url: 'http://127.0.0.1:9688/mcp'});
    assert.deepStrictEqual(parse(local, {debug: true}).problems, []);
    assert.strictEqual(parse(local, {debug: true}).remotes[0].origin, 'http://127.0.0.1:9688');
    assert.ok(parse(local, {debug: false}).problems.length > 0);
    assert.ok(parse(one({url: 'http://example.com/mcp'}), {debug: true}).problems.length > 0, 'http elsewhere stays refused under debug');
  });
});

// The literal check, which Task 2b reuses on resolved addresses (code
// review of Task 1).
describe('remote 01: refusedAddress', () => {
  const {refusedAddress} = require('../../lib/remote/declaration');
  const refused = (host) => refusedAddress(host, 443, {debug: false, redisEndpoint: REDIS});

  it('reads every IPv4-embedding IPv6 form, hex or dotted, as its IPv4 address', () => {
    for (const host of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.1.1', '::127.0.0.1', '::7f00:1',
      '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '[::ffff:10.0.0.1]']) {
      assert.notStrictEqual(refused(host), null, host);
    }
  });

  it('refuses the non-public IPv4 ranges', () => {
    for (const host of ['100.64.0.1', '100.100.100.200', '100.127.255.254', '198.18.0.1', '192.0.0.8', '224.0.0.1',
      '255.255.255.255', '0.1.2.3', '169.254.169.254']) {
      assert.notStrictEqual(refused(host), null, host);
    }
  });

  it('refuses unique-local, link-local and multicast IPv6, and only those', () => {
    for (const host of ['fc00::1', 'fd12:3456::1', 'fe80::1', 'febf::1', 'ff02::1']) assert.notStrictEqual(refused(host), null, host);
    for (const host of ['fc::1', 'fe8::1', '2001:db8::1', '2606:4700::1111']) assert.strictEqual(refused(host), null, host);
  });

  it('leaves public addresses and names alone', () => {
    for (const host of ['140.82.112.21', '100.63.255.255', '100.128.0.1', '198.20.0.1', 'api.githubcopilot.com']) {
      assert.strictEqual(refused(host), null, host);
    }
  });
});

describe('remote 01: header values', () => {
  it('refuses a value Node\'s http would refuse at request time', () => {
    for (const v of ['café\u0001', 'a\u007fb', 'Ā', 'x y']) {
      assert.ok(parse(one({headers: {'X-A': v}})).problems.some((p) => p.includes('remotes[0].headers')), JSON.stringify(v));
    }
    assert.deepStrictEqual(parse(one({headers: {'X-A': 'café \tok'}})).problems, []);
  });
});
