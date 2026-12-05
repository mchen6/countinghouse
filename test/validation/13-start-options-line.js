// The start line's options (framework.js "start with options:"), reviewer,
// 2026-11-13, from a dogfooding log: it showed CDIF-era settings a local
// install never uses, and the default --dbUrl with its password. The line is
// getOptionsForLog(): --dbUrl only under --authProvider couchdb, and no
// credential in any URL. The settings read nowhere (--wetty,
// --centralPortalUrl, --verifyModule, --apiMonitor) are gone altogether, as is
// --logStream, which changed nothing (both of the logger's branches were one).
// Server-free, except one spawned stdio start that checks the line itself.
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const {mkdtemp, remove} = require('../helpers/test-tmp');
const cli = require('../../lib/cli-options');

describe('validation 13: the start line\'s options', () => {
  afterEach(() => cli.setOptions({workerThread: false}));

  it('leaves out --dbUrl where nothing reads it, and has none of the retired settings', () => {
    cli.setOptions({workerThread: false});
    const o = cli.getOptionsForLog();
    for (const k of ['wetty', 'centralPortalUrl', 'verifyModule', 'apiMonitor', 'logStream', 'dbUrl']) assert.ok(!(k in o), k);
    assert.strictEqual(o.workerThread, false, 'the rest is there');
  });

  it('takes --logStream as no option at all (it changed nothing), and no boolean flag of that name', () => {
    cli.setOptions({workerThread: false, logStream: true});
    assert.ok(!('logStream' in cli), 'not an option');
    assert.ok(!('logStream' in cli.getOptions()), 'not passed to a worker');
    assert.ok(!cli.BOOLEAN_FLAGS.includes('logStream'));
  });

  // The settings tool is served only in the single-identity profile, with
  // --settingsFile; a size cap's hint names it only then (the review of the
  // --settingsFile refusal): never on --settingsTool, nor outside the profile.
  it('settingsTool on the main thread: only a --settingsFile in the single-identity profile', () => {
    const file = '/nowhere/settings.json';
    cli.setOptions({workerThread: false, store: 'local', stdio: true, settingsFile: file});
    assert.strictEqual(cli.settingsTool, true, 'the profile, with the file');
    cli.setOptions({workerThread: false, store: 'local', stdio: true, settingsFile: file, authConfigPath: '/nowhere/auth.json'});
    assert.strictEqual(cli.settingsTool, false, 'an auth file: not the profile');
    cli.setOptions({workerThread: false, settingsFile: file});
    assert.strictEqual(cli.settingsTool, false, 'a hosted start');
    cli.setOptions({workerThread: false, settingsTool: true});
    assert.strictEqual(cli.settingsTool, false, '--settingsTool alone, hosted');
    cli.setOptions({workerThread: false, store: 'local', stdio: true, settingsTool: true});
    assert.strictEqual(cli.settingsTool, false, '--settingsTool alone, in the profile: no file, no tool');
    cli.setOptions({workerThread: false, settingsFile: true});
    assert.strictEqual(cli.settingsFileInvalid, true, 'a bare --settingsFile');
  });

  // --requestTimeout's default is 60 s in the profile that serves the
  // settings tool (a --settingsFile start, as ch-local starts it), the
  // default the tool says; 30 s for every other start. A value given wins.
  it('--requestTimeout\'s default: 60 s with --settingsFile, the settings tool\'s own default; 30 s otherwise', () => {
    const file = '/nowhere/settings.json';
    cli.setOptions({workerThread: false, store: 'local', stdio: true, settingsFile: file});
    assert.strictEqual(cli.requestTimeout, 60000, 'the settings tool\'s profile');
    assert.strictEqual(require('../../lib/settings-tool').ALLOWLIST.requestTimeout.default, cli.requestTimeout, 'the default get says is the one it runs by under no ceiling (framework.js holds it to a lower one)');
    assert.strictEqual(cli.requestTimeoutGiven, false, 'none given: the start may hold it to the ceiling (framework.js)');
    cli.setOptions({workerThread: false, store: 'local', stdio: true, settingsFile: file, requestTimeout: 45});
    assert.strictEqual(cli.requestTimeout, 45000, 'a value given wins');
    assert.strictEqual(cli.requestTimeoutGiven, true, 'given: the operator\'s own, never moved');
    cli.setOptions({workerThread: false, store: 'local', stdio: true});
    assert.strictEqual(cli.requestTimeout, 30000, 'no settings file: the runtime\'s own 30 s');
    cli.setOptions({workerThread: false, settingsFile: file});
    assert.strictEqual(cli.requestTimeout, 30000, 'a settings file on a hosted start serves no tool (and stops the start): 30 s');
    cli.setOptions({workerThread: false});
    assert.strictEqual(cli.requestTimeout, 30000, 'a hosted start');
  });

  // An unparsable --requestTimeout stops the start in every profile
  // (framework.js), never read as none given; 0 or less is a value (it
  // expires at once). A worker's options, already resolved, are never judged.
  it('an unparsable --requestTimeout stops the start in every profile; 0 or less is a value', () => {
    const file = '/nowhere/settings.json';
    for (const profile of [{}, {store: 'local', stdio: true}, {store: 'local', stdio: true, settingsFile: file}]) {
      for (const v of ['soon', '1h', '', true, [30, 40]]) {
        cli.setOptions({workerThread: false, ...profile, requestTimeout: v});
        assert.deepStrictEqual(cli.requestTimeoutInvalid, {name: 'requestTimeout', value: v, what: 'a number of seconds'}, `${JSON.stringify(profile)} ${JSON.stringify(v)}`);
      }
      for (const v of [0, -1, 45, '45', 0.5]) {
        cli.setOptions({workerThread: false, ...profile, requestTimeout: v});
        assert.strictEqual(cli.requestTimeoutInvalid, null, `${JSON.stringify(profile)} ${JSON.stringify(v)}`);
      }
      cli.setOptions({workerThread: false, ...profile});
      assert.strictEqual(cli.requestTimeoutInvalid, null, 'none given');
      cli.setOptions({workerThread: false, ...profile, requestTimeout: null});
      assert.strictEqual(cli.requestTimeoutInvalid, null, 'null: none given');
    }
    cli.setOptions({workerThread: false, requestTimeout: 99999999});
    assert.strictEqual(cli.requestTimeoutAsGiven, '99999999', 'as typed, for the line that names it');
    cli.setResolvedOptions({workerThread: false, requestTimeout: 30000});
    assert.strictEqual(cli.requestTimeoutInvalid, null, 'a worker\'s resolved options');
    assert.strictEqual(cli.requestTimeoutAsGiven, null, 'a worker\'s: none');
  });

  // --workerThread off, named as typed for the line that names it (settings-tool startLimits)
  it('names a --workerThread turned off as it was typed', () => {
    for (const [v, named] of [[false, '--no-workerThread'], ['false', '--workerThread false'], [true, null], [undefined, null]]) {
      cli.setOptions({workerThread: v});
      assert.strictEqual(cli.workerThreadAsGiven, named, JSON.stringify(v));
    }
    cli.setResolvedOptions({workerThread: false});
    assert.strictEqual(cli.workerThreadAsGiven, null, 'a worker\'s: none');
  });

  it('keeps --dbUrl under couchdb, without credentials', () => {
    const secret = `pw${'X'.repeat(8)}`;
    // (a user is masked too: an old redis://<password>@host is read as a user)
    const name = `us${'Y'.repeat(8)}`;
    cli.setOptions({workerThread: false, debug: true, authProvider: 'couchdb', dbUrl: `http://admin:${secret}@127.0.0.1:5984`,
      redisUrl: `redis://${name}:${secret}@127.0.0.1:9749`});
    let o = cli.getOptionsForLog();
    assert.ok('dbUrl' in o);
    assert.ok(![secret, name].some((s) => JSON.stringify(o).includes(s)), JSON.stringify({dbUrl: o.dbUrl, redisUrl: o.redisUrl}));
    assert.match(o.dbUrl, /127\.0\.0\.1:5984/);
    assert.match(o.redisUrl, /127\.0\.0\.1:9749/);
    cli.setOptions({workerThread: false, redisUrl: `redis://${name}@127.0.0.1:9749`});
    o = cli.getOptionsForLog();
    assert.ok(!JSON.stringify(o).includes(name), o.redisUrl);
    // (an unencoded '/' in the userinfo ends WHATWG's authority there: the password with it is read as the path)
    cli.setOptions({workerThread: false, debug: true, authProvider: 'couchdb', dbUrl: `http://admin:12/${secret}@127.0.0.1:5984`,
      redisUrl: `redis://${name}:12/${secret}@127.0.0.1:9749`});
    o = cli.getOptionsForLog();
    assert.ok(![secret, name].some((s) => JSON.stringify(o).includes(s)), JSON.stringify({dbUrl: o.dbUrl, redisUrl: o.redisUrl}));
    assert.strictEqual(o.dbUrl, '(not a URL)');
    assert.strictEqual(o.redisUrl, '(not a URL)');
  });

  // Each character that ends a URL's host or path early, in a password: the rest is read as a path, a query or a
  // fragment, and the user as the host when the password begins with digits (a port). Such a URL is shown as
  // "(not a URL)". A second '@' is the password's own (the last '@' ends the userinfo): shown as the host alone.
  it('a password holding an unencoded /, ?, # or @ shows no part of the user or password', () => {
    const pw = require('crypto').randomBytes(12).toString('hex');
    const name = `u${require('crypto').randomBytes(12).toString('hex')}`;
    const pieces = [];
    for (const v of [pw, name]) for (let i = 0; i + 12 <= v.length; i++) pieces.push(v.slice(i, i + 12));
    const wrong = [];
    for (const c of ['/', '?', '#', '@']) {
      for (const lead of ['12', 'ab']) {
        cli.setOptions({workerThread: false, debug: true, authProvider: 'couchdb', dbUrl: `http://${name}:${lead}${c}${pw}@127.0.0.1:5984`,
          redisUrl: `redis://${name}:${lead}${c}${pw}@127.0.0.1:9749`});
        const o = cli.getOptionsForLog();
        const want = c === '@' ? ['http://127.0.0.1:5984/', 'redis://127.0.0.1:9749'] : ['(not a URL)', '(not a URL)'];
        const shown = pieces.filter((p) => JSON.stringify(o).toLowerCase().includes(p.toLowerCase()));
        if (shown.length > 0 || o.dbUrl !== want[0] || o.redisUrl !== want[1]) {
          wrong.push(`${c} after ${lead}: ${shown.length} pieces shown; ${shown.length > 0 ? 'masked' : `${o.dbUrl} ${o.redisUrl}`}`);
        }
      }
    }
    assert.deepStrictEqual(wrong, []);
  });

  // A query may carry a password (node_redis takes ?password=), and a start
  // that doesn't use the Redis store logs --redisUrl without refusing it: the
  // query is shown as "?…". A socket path, which --redisUrl takes, is shown
  // as itself.
  it('shows no query of either URL, and a --redisUrl socket path as its path', () => {
    const secret = `pw${'Q'.repeat(8)}`;
    cli.setOptions({workerThread: false, debug: true, authProvider: 'couchdb', dbUrl: `http://127.0.0.1:5984/?password=${secret}`,
      redisUrl: `redis://127.0.0.1:9749/?password=${secret}`});
    let o = cli.getOptionsForLog();
    assert.ok(!JSON.stringify(o).includes(secret), JSON.stringify({dbUrl: o.dbUrl, redisUrl: o.redisUrl}));
    assert.strictEqual(o.redisUrl, 'redis://127.0.0.1:9749/?…');
    assert.strictEqual(o.dbUrl, 'http://127.0.0.1:5984/?…');
    cli.setOptions({workerThread: false, redisUrl: '/run/my redis/redis.sock'});
    o = cli.getOptionsForLog();
    assert.strictEqual(o.redisUrl, '/run/my redis/redis.sock');
    // (one node_redis reads as a host, with a user and password: never shown)
    cli.setOptions({workerThread: false, redisUrl: `//u:${secret}@127.0.0.1:9749`});
    o = cli.getOptionsForLog();
    assert.strictEqual(o.redisUrl, '(not a URL)');
  });

  // The map is announced on its own lines once it is in effect (framework.js,
  // "remote origin mapped: ... (acceptance only)"); the start line, logged
  // first, does not repeat it.
  it('leaves out --remoteOriginMap: it has its own lines once in effect', () => {
    cli.setOptions({workerThread: false, remoteOriginMap: 'https://origin-13.invalid=http://127.0.0.1:9741'});
    assert.ok(cli.remoteOriginMapArg != null, 'the option was read');
    const o = cli.getOptionsForLog();
    assert.ok(!Object.keys(o).some((k) => /remoteOriginMap/.test(k)), Object.keys(o).join(', '));
    assert.ok(!JSON.stringify(o).includes('origin-13.invalid'));
  });

  it('the line a start logs holds none of them, and no default password', function() {
    this.timeout(60000);
    const home = mkdtemp('validation-13-');
    try {
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'countinghouse-stdio.js'), '--workerThread', '--store', 'local',
        '--storePath', path.join(home, 'store'), '--moduleDataPath', path.join(home, 'md'), '--modulePath', path.join(home, 'modules')],
      {input: '', encoding: 'utf8', timeout: 30000});
      const line = r.stderr.split('\n').find((l) => l.includes('start with options:'));
      assert.ok(line != null, r.stderr.slice(-1500));
      for (const s of ['wetty', 'centralPortalUrl', 'dbUrl', '5984', 'api.countinghouse.com']) assert.ok(!line.includes(s), s);
      assert.ok(!/DEP0176|fs\.W_OK is deprecated/.test(r.stderr), 'no fs.W_OK deprecation warning');
    } finally {
      remove(home);
    }
  });
});
