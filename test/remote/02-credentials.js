// RC1-min (spec sections 2 and 3): the operator's --remoteCredentials
// allowance, and the credential a remote is called with. A module cannot
// choose where a credential goes: a declared variable is read only where
// the allowance names it for the declared URL's exact origin.
const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const {parseRemotes} = require('../../lib/remote/declaration');
const {loadFile, resolveCredential} = require('../../lib/remote/credentials');
const {testPort} = require('../helpers/test-env');

// Synthetic and low-entropy, built here, never a realistic literal.
const TOKEN = `ghp_${'A'.repeat(36)}`;
const OTHER = `ghp_${'B'.repeat(36)}`;

const remoteFor = (url, credential) => {
  const r = parseRemotes({name: 'm', countinghouse: {remotes: [{name: 'gh', transport: 'streamable-http', url: url, credential: credential, tools: ['actions_list']}]}},
    {debug: true, redisEndpoint: {host: '127.0.0.1', port: 6379}});
  assert.deepStrictEqual(r.problems, []);
  return r.remotes[0];
};
const GH = remoteFor('https://api.githubcopilot.com/mcp/', {env: 'COUNTINGHOUSE_GITHUB_TOKEN'});
const allowance = (obj) => {
  const file = path.join(tmpDirs.mkdtemp('ch-remote-02-'), 'remote-credentials.json');
  fs.writeFileSync(file, typeof(obj) === 'string' ? obj : JSON.stringify(obj));
  const loaded = loadFile(file);
  assert.strictEqual(loaded.version, 1);
  return loaded.origins;
};
const ALLOWED = () => allowance({'https://api.githubcopilot.com': ['COUNTINGHOUSE_GITHUB_TOKEN', 'GITHUB_TOKEN']});

// this file's temporary trees, in os.tmpdir() (a module a runtime loads
// stays outside the runtime's tree) and removed (test/helpers/test-tmp.js
// forFile); nothing left there
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-remote-02'], {base: require('os').tmpdir()});

describe('remote 02: the credential allowance', () => {
  // (fetch sends a header through Headers, which takes HTTP whitespace off the value's ends: what is sent, and so every
  // form the cleaners build, is the value without it)
  it('a value with whitespace at its ends is sent and cleaned as it is sent, without it', () => {
    const {cleanerFor} = require('../../lib/remote/client');
    const c = resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: `\t ${TOKEN}\r\n`}, ALLOWED());
    assert.strictEqual(c.value, `Bearer ${TOKEN}`);
    const bare = remoteFor('https://api.githubcopilot.com/mcp/', {env: 'COUNTINGHOUSE_GITHUB_TOKEN', scheme: ''});
    // (a value of two short parts: only the whole value's forms catch an encoded echo of it)
    const spaced = ['Ab12', 'Cd34'].join(' ');
    const s = resolveCredential(bare, {COUNTINGHOUSE_GITHUB_TOKEN: ` ${spaced}\n`}, ALLOWED());
    assert.strictEqual(s.value, spaced);
    const {cleanDeep, scrub} = cleanerFor(s);
    assert.strictEqual(cleanDeep(`saw ${encodeURIComponent(spaced)} here`), 'saw <credential> here');
    assert.strictEqual(scrub(`saw ${Buffer.from(spaced).toString('base64')} here`), 'saw <credential> here');
    // (nothing left once it is taken off: no credential to send, as unset)
    assert.deepStrictEqual(resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: ' \t\n'}, ALLOWED()),
      {missing: 'unset', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'});
  });

  it('reads env when allowed for the exact origin', () => {
    const c = resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: TOKEN, GITHUB_TOKEN: OTHER}, ALLOWED());
    assert.deepStrictEqual(c, {header: 'Authorization', value: `Bearer ${TOKEN}`, scheme: 'Bearer', source: 'COUNTINGHOUSE_GITHUB_TOKEN'});
  });

  // M6: one variable; another allowed and set is never read in its place
  it('env unset or empty is unset, whatever else is set', () => {
    for (const env of [{GITHUB_TOKEN: OTHER}, {COUNTINGHOUSE_GITHUB_TOKEN: '', GITHUB_TOKEN: OTHER}]) {
      assert.deepStrictEqual(resolveCredential(GH, env, ALLOWED()), {missing: 'unset', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'});
    }
  });

  it('does not read a variable allowed for another port or scheme', () => {
    for (const origin of ['https://api.githubcopilot.com:8443', 'https://githubcopilot.com']) {
      const c = resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: TOKEN}, allowance({[origin]: ['COUNTINGHOUSE_GITHUB_TOKEN']}));
      assert.deepStrictEqual(c, {missing: 'not-allowed', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'}, origin);
      assert.ok(!JSON.stringify(c).includes(TOKEN));
    }
    // The scheme, where both are possible (a loopback origin).
    const local = remoteFor(`http://127.0.0.1:${testPort(9688)}/mcp`, {env: 'CH_TEST_REMOTE_TOKEN'});
    const c = resolveCredential(local, {CH_TEST_REMOTE_TOKEN: TOKEN}, allowance({[`https://127.0.0.1:${testPort(9688)}`]: ['CH_TEST_REMOTE_TOKEN']}));
    assert.deepStrictEqual(c, {missing: 'not-allowed', variable: 'CH_TEST_REMOTE_TOKEN', origin: `http://127.0.0.1:${testPort(9688)}`});
  });

  it('an allowance for another variable only: not allowed', () => {
    const another = allowance({'https://api.githubcopilot.com': ['GITHUB_TOKEN']});
    assert.deepStrictEqual(resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: TOKEN, GITHUB_TOKEN: OTHER}, another),
      {missing: 'not-allowed', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'});
  });

  it('no allowance means no credential is read', () => {
    assert.deepStrictEqual(resolveCredential(GH, {COUNTINGHOUSE_GITHUB_TOKEN: TOKEN}, null),
      {missing: 'not-allowed', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'});
  });

  it('an allowed but unset variable is unset', () => {
    assert.deepStrictEqual(resolveCredential(GH, {}, ALLOWED()),
      {missing: 'unset', variable: 'COUNTINGHOUSE_GITHUB_TOKEN', origin: 'https://api.githubcopilot.com'});
  });

  it('a remote with no credential block has none to resolve', () => {
    assert.strictEqual(resolveCredential(remoteFor('https://example.com/mcp'), {GITHUB_TOKEN: TOKEN}, ALLOWED()), null);
  });

  it('the header and the scheme are the declaration\'s, and the scheme "" sends the bare token', () => {
    const r = remoteFor('https://api.githubcopilot.com/mcp/', {env: 'GITHUB_TOKEN', header: 'X-Api-Key', scheme: ''});
    assert.deepStrictEqual(resolveCredential(r, {GITHUB_TOKEN: TOKEN}, ALLOWED()), {header: 'X-Api-Key', value: TOKEN, scheme: '', source: 'GITHUB_TOKEN'});
  });

  it('a version 1 file (loadFile) refuses what is not the documented shape', () => {
    const bad = [
      '[]', '"x"', 'not json',
      {'https://api.githubcopilot.com/mcp': ['A']},     // a path, not an origin
      {'http://example.com': ['A']},                    // plain http, not loopback
      {'https://*.example.com': ['A']},                 // no wildcards
      {'https://example.com': 'A'},                     // not an array
      {'https://example.com': [1]},                     // not a variable name
      {'ftp://example.com': ['A']},
      {'http://127.evil.com': ['A']}                    // a name, not a loopback address (code review)
    ];
    bad.forEach((b) => assert.throws(() => allowance(b), /remoteCredentials/, JSON.stringify(b)));
  });

  it('a version 1 file accepts an http loopback origin, for the tests\' local server', () => {
    const a = allowance({[`http://127.0.0.1:${testPort(9688)}`]: ['CH_TEST_REMOTE_TOKEN']});
    assert.ok(a.get(`http://127.0.0.1:${testPort(9688)}`).has('CH_TEST_REMOTE_TOKEN'));
  });
  tmpDirs.hooks();
});

// M3 (#413 sections 6.4 and 6.5): version 2 binds a credential to one
// module, through a slot (COUNTINGHOUSE_CREDENTIAL_<n>); the start's file
// fixes each slot for the life of the runtime.
describe('remote 02: version 2, by module', () => {
  const credentials = require('../../lib/remote/credentials');
  const ORIGIN = 'https://api.githubcopilot.com';
  const SLOT1 = 'COUNTINGHOUSE_CREDENTIAL_1';
  const SLOT2 = 'COUNTINGHOUSE_CREDENTIAL_2';
  const v2file = (modules) => {
    const file = path.join(tmpDirs.mkdtemp('ch-remote-02b-'), 'remote-credentials.json');
    fs.writeFileSync(file, typeof(modules) === 'string' ? modules : JSON.stringify({version: 2, modules: modules}));
    return file;
  };
  const load = (modules) => credentials.loadFile(v2file(modules));
  // a binding as the file writes it: its slot, and the endpoint and tools the key is for (by default GHV2's own)
  const bind = (slot, origin = ORIGIN, tools = ['actions_list']) => ({slot: slot, url: `${origin}/mcp/`, headers: {}, tools: tools});
  const BOUND = {'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}};
  const short = (url, variable) => parseRemotes({name: 'm', countinghouse: {remotes: [{name: 'gh', url: url, credential: variable, tools: ['actions_list']}]}},
    {debug: true, redisEndpoint: null}).remotes[0];
  const GHV2 = short(`${ORIGIN}/mcp/`, 'GITHUB_TOKEN');
  const entryOf = (loaded, name) => loaded.modules.get(name);

  it('parses version 2 into module -> origin -> variable -> slot, and the slots it fixes', () => {
    const l = load(Object.assign({}, BOUND, {'@acme/tracker-access': {'https://api.tracker.example': {TRACKER_KEY: bind(SLOT2, 'https://api.tracker.example')}}}));
    assert.strictEqual(l.version, 2);
    assert.deepStrictEqual(entryOf(l, '@countinghouse/ch-access-github').get(ORIGIN).get('GITHUB_TOKEN'), bind(SLOT1));
    assert.deepStrictEqual(l.slots.get(SLOT2), {module: '@acme/tracker-access', origin: 'https://api.tracker.example', variable: 'TRACKER_KEY', binding: bind(SLOT2, 'https://api.tracker.example')});
    assert.strictEqual(load({}).modules.size, 0, 'an empty version 2 file binds nothing');
  });

  it('version 1 still loads as before, through loadFile', () => {
    const file = v2file(JSON.stringify({[ORIGIN]: ['GITHUB_TOKEN']}));
    const l = credentials.loadFile(file);
    assert.strictEqual(l.version, 1);
    assert.ok(l.origins.get(ORIGIN).has('GITHUB_TOKEN'));
  });

  it('refuses any environment name that is not a slot, and every other malformed version 2 file, naming the file and never a value', () => {
    const bad = [
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('COUNTINGHOUSE_IDENTITY_SECRET')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('PATH')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('COUNTINGHOUSE_CREDENTIAL_0')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('COUNTINGHOUSE_CREDENTIAL_01')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('COUNTINGHOUSE_CREDENTIAL_10000')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind('countinghouse_credential_1')}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: bind(1)}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: 1}}},
      {m: {[ORIGIN]: {GITHUB_TOKEN: SLOT1}}},                                         // a bare slot: no endpoint, no tools
      {m: {[ORIGIN]: {GITHUB_TOKEN: {...bind(SLOT1), tools: null}}}},                 // no tool list: every tool
      {m: {[ORIGIN]: {'NOT A VAR': bind(SLOT1)}}},
      {m: {[ORIGIN]: ['GITHUB_TOKEN']}},
      {m: {[`${ORIGIN}/mcp`]: {GITHUB_TOKEN: bind(SLOT1)}}},
      {m: {'http://example.com': {GITHUB_TOKEN: bind(SLOT1, 'http://example.com')}}},
      {m: {'https://*.example.com': {GITHUB_TOKEN: bind(SLOT1, 'https://*.example.com')}}},
      {'Bad Name': {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}},
      {'@scope': {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}},
      {'../x': {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}},
      {m: []},
      {a: {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}, b: {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}},       // one slot for two bindings
      {a: {[ORIGIN]: {A: bind(SLOT1), B: bind(SLOT1)}}}
    ];
    bad.forEach((b) => assert.throws(() => load(b), (e) => /--remoteCredentials/.test(e.message), JSON.stringify(b)));
    const shapes = ['{"version": 2}', '{"version": 2, "modules": []}', '{"version": 3, "modules": {}}', '{"version": 2, "modules": {}, "x": 1}',
      '{"version": "2", "modules": {}}'];
    shapes.forEach((t) => assert.throws(() => credentials.loadFile(v2file(t)), /--remoteCredentials/, t));
  });

  // (as version 1: fetch takes HTTP whitespace off a header value's ends, so the slot's value is held as sent; nothing
  // left is no credential, as unset)
  it('a bound slot\'s value with whitespace at its ends is sent without it; one of whitespace alone is unset', () => {
    const l = load(BOUND);
    const entry = entryOf(l, '@countinghouse/ch-access-github');
    const c = credentials.resolveModuleCredential(GHV2, {[SLOT1]: `\t ${TOKEN}\r\n`}, entry, '@countinghouse/ch-access-github');
    assert.strictEqual(c.value, `Bearer ${TOKEN}`);
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, {[SLOT1]: ' \t\n'}, entry, '@countinghouse/ch-access-github'),
      {missing: 'unset', variable: 'GITHUB_TOKEN', origin: ORIGIN});
  });

  it('resolves only the module\'s own binding: the bound module sends its slot\'s value, under its declared header', () => {
    const l = load(BOUND);
    const env = {[SLOT1]: TOKEN, GITHUB_TOKEN: OTHER};
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, env, entryOf(l, '@countinghouse/ch-access-github'), '@countinghouse/ch-access-github'),
      {header: 'Authorization', value: `Bearer ${TOKEN}`, scheme: 'Bearer', source: 'GITHUB_TOKEN'});
  });

  it('a second module declaring the same variable and origin gets nothing: no binding names it', () => {
    const l = load(BOUND);
    const c = credentials.resolveModuleCredential(GHV2, {[SLOT1]: TOKEN, GITHUB_TOKEN: OTHER}, entryOf(l, '@evil/copycat'), '@evil/copycat');
    assert.deepStrictEqual(c, {missing: 'not-allowed', why: 'unbound', variable: 'GITHUB_TOKEN', origin: ORIGIN});
  });

  it('another origin, or another variable, of the bound module gets nothing, each with its own reason (#422 high review, 6)', () => {
    const l = load(BOUND);
    const e = entryOf(l, '@countinghouse/ch-access-github');
    const env = {[SLOT1]: TOKEN, OTHER_TOKEN: OTHER};
    assert.deepStrictEqual(credentials.resolveModuleCredential(short('https://api.example.com/mcp', 'GITHUB_TOKEN'), env, e, 'x'),
      {missing: 'not-allowed', why: 'new-origin', variable: 'GITHUB_TOKEN', origin: 'https://api.example.com'});
    assert.deepStrictEqual(credentials.resolveModuleCredential(short(`${ORIGIN}/mcp/`, 'OTHER_TOKEN'), env, e, 'x'),
      {missing: 'not-allowed', why: 'new-variable', variable: 'OTHER_TOKEN', origin: ORIGIN});
    // an entry that binds nothing is no binding
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, env, new Map(), 'x'),
      {missing: 'not-allowed', why: 'unbound', variable: 'GITHUB_TOKEN', origin: ORIGIN});
  });

  // A binding names the endpoint its key was given for: the remote's whole URL, its declared headers and its tools.
  // Another server at the origin, other headers, or a tool outside the list gets no key until rebound ('new-endpoint',
  // 'new-tools'), saying what changed; a narrower list gets it; a bare slot, or a binding with no tool list, is refused.
  it('a binding\'s endpoint: the same URL, headers and tools within it get the key; a change gets none, saying what', () => {
    const EP = {slot: SLOT1, url: `${ORIGIN}/mcp/`, headers: {'X-MCP-Readonly': 'true'}, tools: ['actions_list', 'get_job_logs', 'list_commits']};
    const l = load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: EP}}});
    const e = entryOf(l, '@countinghouse/ch-access-github');
    assert.deepStrictEqual(e.get(ORIGIN).get('GITHUB_TOKEN'), EP);
    assert.deepStrictEqual(l.slots.get(SLOT1), {module: '@countinghouse/ch-access-github', origin: ORIGIN, variable: 'GITHUB_TOKEN', binding: EP});
    const env = {[SLOT1]: TOKEN};
    const decl = ({path = '/mcp/', headers = {'x-mcp-readonly': 'true'}, tools} = {}) => parseRemotes({name: 'm', countinghouse: {remotes: [{name: 'gh', url: `${ORIGIN}${path}`, credential: 'GITHUB_TOKEN', headers,
      ...(tools !== undefined ? {tools} : {})}]}}, {debug: true, redisEndpoint: null}).remotes[0];
    const got = (d) => credentials.resolveModuleCredential(d, env, e, 'x');
    assert.strictEqual(got(decl({tools: ['list_commits', 'actions_list']})).value, `Bearer ${TOKEN}`, 'narrower, in another order; a header name\'s case is no change');
    assert.deepStrictEqual(got(decl({tools: ['actions_list', 'create_issue']})), {missing: 'not-allowed', why: 'new-tools', variable: 'GITHUB_TOKEN', origin: ORIGIN, tools: ['create_issue']});
    // (no list: the declaration is refused; a remote with none -- which a declaration never has -- gets none, fail closed)
    assert.strictEqual(decl({}), undefined, 'a declaration with no tools is refused');
    assert.deepStrictEqual(got({...decl({tools: ['actions_list']}), tools: null}), {missing: 'not-allowed', why: 'new-tools', variable: 'GITHUB_TOKEN', origin: ORIGIN, tools: []}, 'no list: none');
    assert.deepStrictEqual(got(decl({path: '/other/', headers: {}, tools: ['actions_list']})),
      {missing: 'not-allowed', why: 'new-endpoint', variable: 'GITHUB_TOKEN', origin: ORIGIN, changes: ['the path is now /other/', 'the header X-MCP-Readonly is no longer sent']});
    assert.deepStrictEqual(got(decl({headers: {'X-MCP-Readonly': 'false'}, tools: ['actions_list']})).changes, ['the header X-MCP-Readonly has another value']);
    // (a URL that differs in no part shown -- a bare '?' -- still says what changed)
    const q = load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, url: `${ORIGIN}/mcp/?`}}}});
    assert.deepStrictEqual(credentials.resolveModuleCredential(decl({tools: ['actions_list']}), env, entryOf(q, '@countinghouse/ch-access-github'), 'x').changes, ['its URL changed']);
    // (as long as a declaration's may be, and no longer: the same caps on both, so nothing declarable is unbindable)
    assert.doesNotThrow(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, headers: {['X'.repeat(128)]: 'v'.repeat(1024)}}}}}));
    for (const headers of [{['X'.repeat(129)]: 'v'}, {A: 'v'.repeat(1025)}, Object.fromEntries(Array.from({length: 33}, (_, i) => [`X-H${i}`, 'v']))]) {
      assert.throws(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, headers}}}}), /GITHUB_TOKEN/, JSON.stringify(headers).slice(0, 60));
    }
    for (const name of ['Connection', 'transfer-encoding', 'Host', 'mcp-session-id']) {
      assert.throws(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, headers: {[name]: 'v'}}}}}), /GITHUB_TOKEN/, name);
    }
    // (a slot with no start binding recorded is refused, never "anything narrows")
    assert.strictEqual(credentials.withinStart(undefined, {...EP}), false);
    assert.strictEqual(credentials.withinStart({slot: SLOT1, url: null, headers: null, tools: null}, {...EP}), false, 'a bare start: nothing narrows it');
    // (many headers, as a declaration may have: a binding can say what it says)
    const many = Object.fromEntries(Array.from({length: 32}, (_, i) => [`X-H${i}`, 'v'.repeat(1024)]));
    assert.doesNotThrow(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, headers: many}}}}));
    // (a bound null list would be every tool: refused, naming the binding)
    assert.throws(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: {...EP, tools: null}}}}), /GITHUB_TOKEN\.tools must be a list/);
    // (a bare slot would bind no endpoint: refused, naming the binding)
    assert.throws(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: SLOT1}}}), /GITHUB_TOKEN must be exactly \{"slot", "url", "headers", "tools"\}/);
  });

  it('a binding\'s endpoint is checked as a declaration is: its slot, its URL on its origin, its headers, its tools, nothing else', () => {
    const EP = {slot: SLOT1, url: `${ORIGIN}/mcp/`, headers: {}, tools: ['a']};
    for (const bad of [{...EP, tools: []}, {...EP, tools: 'a'}, {...EP, tools: ['a', 'a']}, {...EP, tools: ['‮x']}, {...EP, url: 'https://other.invalid/mcp/'},
      {...EP, url: 'not a url'}, {...EP, headers: {'bad name': 'v'}}, {...EP, headers: {A: 1}},
      {slot: SLOT1, tools: ['a']}, {...EP, tools: null}, SLOT1, {...EP, more: 1}, {...EP, slot: 'GITHUB_TOKEN'}, {...EP, headers: {'X-A': '1', 'x-a': '2'}}, {...EP, headers: {A: 'line\nbreak'}}]) {
      assert.throws(() => load({'@countinghouse/ch-access-github': {[ORIGIN]: {GITHUB_TOKEN: bad}}}), /GITHUB_TOKEN/, JSON.stringify(bad));
    }
  });

  it('two modules with one variable name and two values each send their own', () => {
    const l = load({a: {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}, b: {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT2)}}});
    const env = {[SLOT1]: TOKEN, [SLOT2]: OTHER};
    assert.strictEqual(credentials.resolveModuleCredential(GHV2, env, entryOf(l, 'a'), 'a').value, `Bearer ${TOKEN}`);
    assert.strictEqual(credentials.resolveModuleCredential(GHV2, env, entryOf(l, 'b'), 'b').value, `Bearer ${OTHER}`);
  });

  it('an empty slot is unset; another variable bound is never read in its place', () => {
    const l = load(BOUND);
    const e = entryOf(l, '@countinghouse/ch-access-github');
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, {[SLOT1]: ''}, e, 'x'),
      {missing: 'unset', variable: 'GITHUB_TOKEN', origin: ORIGIN});
    const both = load({m: {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1), COUNTINGHOUSE_GITHUB_TOKEN: bind(SLOT2)}}});
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, {[SLOT2]: OTHER}, entryOf(both, 'm'), 'm'),
      {missing: 'unset', variable: 'GITHUB_TOKEN', origin: ORIGIN});
    const another = load({m: {[ORIGIN]: {COUNTINGHOUSE_GITHUB_TOKEN: bind(SLOT2)}}});
    assert.deepStrictEqual(credentials.resolveModuleCredential(GHV2, {[SLOT2]: OTHER}, entryOf(another, 'm'), 'm'),
      {missing: 'not-allowed', why: 'new-variable', variable: 'GITHUB_TOKEN', origin: ORIGIN});
  });

  it('the result carries the value only where it is sent', () => {
    const l = load(BOUND);
    for (const name of ['@countinghouse/ch-access-github', '@evil/copycat']) {
      const c = credentials.resolveModuleCredential(short('https://api.example.com/mcp', 'GITHUB_TOKEN'), {[SLOT1]: TOKEN}, entryOf(l, name), name);
      assert.ok(!JSON.stringify(c).includes(TOKEN), name);
    }
  });

  describe('the start\'s file fixes the slots', () => {
    let saved = null;
    const B = 'https://api.b.example';
    const B_BOUND = bind(SLOT2, B, ['x']);
    beforeEach(() => { saved = credentials.snapshot(); credentials.configure(v2file(Object.assign({}, BOUND, {b: {[B]: {B_KEY: B_BOUND}}}))); });
    afterEach(() => credentials.restore(saved));

    it('the start\'s bindings are each module\'s allowance', () => {
      assert.strictEqual(credentials.version(), 2);
      assert.strictEqual(credentials.allowance(), null, 'no process-wide (version 1) allowance under version 2');
      assert.strictEqual(credentials.moduleEntry('@countinghouse/ch-access-github').get(ORIGIN).get('GITHUB_TOKEN').slot, SLOT1);
      assert.strictEqual(credentials.moduleEntry('@evil/copycat'), undefined);
    });

    it('a later entry that repeats the start\'s is taken; it is set and dropped by module', () => {
      const m = credentials.checkEntry('b', {[B]: {B_KEY: B_BOUND}});
      assert.strictEqual(m.get('https://api.b.example').get('B_KEY').slot, SLOT2);
      // dropped at its unload: the start's own binding stays (M4a's
      // medium review, finding 2); a module the start bound nothing for
      // has none
      credentials.setModule('b', new Map());
      credentials.dropModule('b');
      assert.strictEqual(credentials.moduleEntry('b').get('https://api.b.example').get('B_KEY').slot, SLOT2);
      credentials.setModule('@t/unbound', m);
      credentials.dropModule('@t/unbound');
      assert.strictEqual(credentials.moduleEntry('@t/unbound'), undefined);
      credentials.setModule('b', m);
      assert.strictEqual(credentials.moduleEntry('b').get('https://api.b.example').get('B_KEY').slot, SLOT2);
    });

    it('a later entry naming a slot the start did not name, or one named for another module, variable or origin, is refused', () => {
      const refused = [
        ['b', {[B]: {B_KEY: {...B_BOUND, slot: 'COUNTINGHOUSE_CREDENTIAL_3'}}}],
        ['b', {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}],                        // the slot of another module
        ['b', {[B]: {OTHER_KEY: B_BOUND}}],                                    // another variable
        ['b', {'https://api.other.example': {B_KEY: bind(SLOT2, 'https://api.other.example', ['x'])}}],   // another origin
        ['@evil/copycat', {[ORIGIN]: {GITHUB_TOKEN: bind(SLOT1)}}],
        ['b', {[B]: {B_KEY: {...B_BOUND, slot: 'PATH'}}}],
        ['b', {[B]: {B_KEY: SLOT2}}],                                          // a bare slot, even the start's
        ['b', {[B]: ['B_KEY']}]
      ];
      refused.forEach(([name, obj]) => assert.throws(() => credentials.checkEntry(name, obj), JSON.stringify([name, obj])));
    });

    it('a later entry never widens what the start bound: a bare slot, another URL or headers, a wider or no tool list are refused; the same or narrower is taken', () => {
      const C = 'https://api.c.example';
      const EP = {slot: 'COUNTINGHOUSE_CREDENTIAL_3', url: `${C}/mcp/`, headers: {'X-Ro': 'true'}, tools: ['a', 'b']};
      credentials.configure(v2file(Object.assign({}, BOUND, {b: {[B]: {B_KEY: B_BOUND}}, c: {[C]: {C_KEY: EP}}})));
      const later = (b, name = 'c', v = 'C_KEY') => credentials.checkEntry(name, {[C]: {[v]: b}});
      for (const wider of [{...EP, tools: ['a', 'b', 'c']}, {...EP, url: `${C}/other/`}, {...EP, headers: {}}, {...EP, headers: {'X-Ro': 'false'}}]) {
        assert.throws(() => later(wider), /wider than the start's/, JSON.stringify(wider));
      }
      // (a bare slot, or no tool list, is refused as the start's file would refuse it: no binding names every tool)
      assert.throws(() => later(EP.slot), /C_KEY must be exactly \{"slot", "url", "headers", "tools"\}/);
      assert.throws(() => later({...EP, tools: null}), /C_KEY\.tools must be a list/);
      assert.deepStrictEqual(later(EP).get(C).get('C_KEY'), EP);
      assert.deepStrictEqual(later({...EP, tools: ['b']}).get(C).get('C_KEY').tools, ['b'], 'narrower');
      assert.deepStrictEqual(later({...EP, headers: {'x-ro': 'true'}}).get(C).get('C_KEY').tools, ['a', 'b'], 'a header name\'s case is no change');
      // (bound for every tool -- no list -- at the start: the start's file is refused, so no later list can narrow it)
      const D = {...EP, slot: 'COUNTINGHOUSE_CREDENTIAL_4'};
      assert.throws(() => credentials.loadFile(v2file({d: {[C]: {D_KEY: {...D, tools: null}}}})), /D_KEY\.tools must be a list/);
      // (a bare slot at the start: refused too, never "anything narrows it")
      assert.throws(() => credentials.loadFile(v2file({b: {[B]: {B_KEY: SLOT2}}})), /B_KEY must be exactly \{"slot", "url", "headers", "tools"\}/);
      assert.strictEqual(credentials.checkEntry('b', {[B]: {B_KEY: B_BOUND}}).get(B).get('B_KEY').tools[0], 'x');
    });

    it('a binding of a variable that holds no secret (PATH, HOME, LANG, LC_*, TZ, ...) is refused, naming it; in a later entry too', () => {
      for (const name of ['PATH', 'HOME', 'USER', 'LANG', 'TZ', 'TMPDIR', 'LC_ALL']) {
        assert.throws(() => load({m: {[ORIGIN]: {[name]: bind(SLOT1)}}}), (e) => /--remoteCredentials/.test(e.message) && e.message.includes(`${name} is not a credential`), name);
      }
      assert.throws(() => credentials.checkEntry('b', {[B]: {PATH: B_BOUND}}), /PATH is not a credential/);
    });

    it('the names denied to workers under version 2: the slots and every variable name the file binds (#422 high review, 2)', () => {
      assert.deepStrictEqual([...credentials.namesReadFrom()].sort(), ['B_KEY', SLOT1, SLOT2, 'GITHUB_TOKEN']);
    });
  });

  it('the names an allowance reads from: under version 1, the start\'s variables', () => {
    const saved = credentials.snapshot();
    try {
      credentials.configure(v2file(JSON.stringify({[ORIGIN]: ['GITHUB_TOKEN']})));
      assert.deepStrictEqual([...credentials.namesReadFrom()].sort(), ['GITHUB_TOKEN']);
    } finally {
      credentials.restore(saved);
    }
  });
  tmpDirs.hooks();
});

describe('remote 02: the allowance at start', function() {
  this.timeout(30000);
  const {spawnSync} = require('child_process');
  const ROOT = path.join(__dirname, '..', '..');
  const start = (args) => spawnSync(process.execPath, ['framework.js', '--no-workerThread', '--debug', '--port', String(testPort(9689))].concat(args),
    {cwd: ROOT, encoding: 'utf8', timeout: 20000});

  it('a malformed --remoteCredentials file stops the start, naming the file', () => {
    const file = path.join(tmpDirs.mkdtemp('ch-remote-02-'), 'bad.json');
    fs.writeFileSync(file, JSON.stringify({'https://example.com/mcp': ['A']}));
    const r = start(['--remoteCredentials', file]);
    assert.strictEqual(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes('--remoteCredentials') && r.stderr.includes(file), r.stderr);
  });

  it('a version 2 file whose environment name is not a slot stops the start (M3)', () => {
    for (const name of ['COUNTINGHOUSE_IDENTITY_SECRET', 'PATH', 'COUNTINGHOUSE_CREDENTIAL_0']) {
      const file = path.join(tmpDirs.mkdtemp('ch-remote-02-'), 'v2.json');
      fs.writeFileSync(file, JSON.stringify({version: 2, modules: {m: {'https://api.githubcopilot.com': {GITHUB_TOKEN: {slot: name, url: 'https://api.githubcopilot.com/mcp/', headers: {}, tools: ['actions_list']}}}}}));
      const r = start(['--remoteCredentials', file]);
      assert.strictEqual(r.status, 2, `${name}: ${r.stderr}`);
      assert.ok(r.stderr.includes('--remoteCredentials') && r.stderr.includes(file), r.stderr);
    }
  });

  it('--remoteCredentials with no file stops the start', () => {
    const r = start(['--remoteCredentials']);
    assert.strictEqual(r.status, 2, r.stderr);
  });

  it('an all-digit file path is a path, not a number (code review)', () => {
    const dir = tmpDirs.mkdtemp('ch-remote-02n-');
    fs.writeFileSync(path.join(dir, '123'), JSON.stringify({'https://example.com/mcp': ['A']}));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--no-workerThread', '--debug', '--port', String(testPort(9689)), '--remoteCredentials', '123'],
      {cwd: dir, encoding: 'utf8', timeout: 20000});
    assert.strictEqual(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes('is not an origin'), `read the file, not "needs a file": ${r.stderr}`);
  });

  it('the remote options survive getOptions, as a worker receives them (code review)', () => {
    const cli = require('../../lib/cli-options');
    cli.setOptions({workerThread: false, remoteCredentials: '/x/allow.json', remoteTimeout: 5, remoteMaxBytes: 1024});
    const round = cli.getOptions();
    assert.deepStrictEqual([round.remoteCredentials, round.remoteTimeout, round.remoteMaxBytes], ['/x/allow.json', 5, 1024]);
    cli.setOptions(round);
    assert.deepStrictEqual([cli.remoteCredentials, cli.remoteTimeout, cli.remoteMaxBytes], ['/x/allow.json', 5, 1024]);
    cli.setOptions({workerThread: false});
  });

  it('a limit that is not a positive number stops the start', () => {
    for (const [flag, value] of [['--remoteTimeout', '0'], ['--remoteMaxBytes', 'lots']]) {
      const r = start([flag, value]);
      assert.strictEqual(r.status, 2, `${flag} ${value}: ${r.stderr}`);
      assert.ok(r.stderr.includes(flag), r.stderr);
    }
  });
  tmpDirs.hooks();
});

describe('remote 02: countinghouse-validate reads the declaration', () => {
  // (set in before(), the process's put back after: B-loadopts-2)
  const {snapshot: optionsNow, restore: restoreOptions} = require('../helpers/options-scope');
  let keptOptions = null;
  before(() => { keptOptions = optionsNow(); require('../../lib/cli-options').setOptions({workerThread: false}); });
  after(() => { restoreOptions(keptOptions); });
  const moduleValidator = require('../../lib/module-validator');
  const withRemotes = (remotes) => {
    const dir = path.join(tmpDirs.mkdtemp('ch-remote-02v-'), 'm');
    fs.cpSync(path.join(__dirname, '..', 'fixtures', 'compose-caller'), dir, {recursive: true});
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.countinghouse = Object.assign({}, pkg.countinghouse, {remotes: remotes});
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    return dir;
  };
  const remotesProblems = (dir) => new Promise((resolve, reject) => moduleValidator.validateModule(dir, (err, result) =>
    (err != null ? reject(err) : resolve(result.problems.filter((p) => p.stage === 'countinghouse.remotes')))));

  it('reports a bad declaration', async () => {
    const problems = await remotesProblems(withRemotes([{name: 'gh', transport: 'streamable-http', url: 'http://example.com/mcp', tools: ['actions_list']}]));
    assert.strictEqual(problems.length, 1, JSON.stringify(problems));
    assert.ok(problems[0].message.includes('remotes[0].url'), problems[0].message);
  });

  it('accepts the first pack\'s declaration', async () => {
    const problems = await remotesProblems(withRemotes([{name: 'github', transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/',
      headers: {'X-MCP-Toolsets': 'actions,repos'},
      credential: {env: 'COUNTINGHOUSE_GITHUB_TOKEN', header: 'Authorization', scheme: 'Bearer'}, tools: ['actions_list', 'list_commits']}]));
    assert.deepStrictEqual(problems, []);
  });

  it('reports a declaration that names no tools', async () => {
    const problems = await remotesProblems(withRemotes([{name: 'gh', url: 'https://api.githubcopilot.com/mcp/', credential: 'GITHUB_TOKEN'}]));
    assert.strictEqual(problems.length, 1, JSON.stringify(problems));
    assert.ok(problems[0].message.includes('remotes[0] names no tools'), problems[0].message);
  });
  tmpDirs.hooks();
});
