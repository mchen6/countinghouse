'use strict';
// --hardened relaunches the server under Node's permission model with the
// grants it chose, in this process's environment: a NODE_OPTIONS holding a
// permission flag (--allow-child-process, --allow-worker, --permission with
// grants of its own, ...) would reach the server and change what it is
// allowed. So under --hardened such a NODE_OPTIONS stops the start, naming
// NODE_OPTIONS and the flag, never the rest of its content. Its words are
// split as Node splits them (lib/fs-broker/worker-entry.js nodeOptionWords:
// a " anywhere toggles quoting, "_" in a flag's name is "-"); and should a
// Node split them otherwise, any word that reads as a permission flag once
// quotes, backslashes and "_" are set aside refuses too (the backstop).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const hardened = require('../../lib/hardened-launch');
const workerEntry = require('../../lib/fs-broker/worker-entry');
const {testPort} = require('../helpers/test-env');
const {whenHardened} = require('../helpers/hardened-node');
const tmp = require('../helpers/test-tmp').forFile(['ch-nopt79-']);

describe('sandbox 79: --hardened refuses a NODE_OPTIONS that holds a permission flag', function() {
  this.timeout(30000);
  const refusal = (text) => hardened.nodeOptionsRefusal({NODE_OPTIONS: text});

  it('each spelling Node reads as a permission flag is refused, naming the flag', () => {
    const rows = [
      ['--allow-child-process', '--allow-child-process'],
      ['--allow-worker', '--allow-worker'],
      ['--allow-addons', '--allow-addons'],
      ['--allow-wasi', '--allow-wasi'],
      ['--allow-inspector', '--allow-inspector'],
      ['--allow-fs-write=/w', '--allow-fs-write'],
      ['--allow-fs-write /w', '--allow-fs-write'],
      ['--max-old-space-size=512 --allow-fs-read=/r', '--allow-fs-read'],
      ['--allow"-worker"', '--allow-worker'],
      ['"--allow-worker"', '--allow-worker'],
      ['--allow_child_process', '--allow-child-process'],
      ['--permission', '--permission'],
      ['--permission-audit', '--permission-audit'],
      ['--experimental-permission', '--experimental-permission'],
      ['--no-permission', '--no-permission'],
      ['--env-file=/e', '--env-file'],
      ['--env-file-if-exists=/e', '--env-file-if-exists'],
      ['--experimental-config-file=/c.json', '--experimental-config-file'],
      ['--experimental-default-config-file', '--experimental-default-config-file'],
      // (Node 26's name for a config file of flags)
      ['--config-file=/c.json', '--config-file']
    ];
    for (const [text, flag] of rows) {
      const said = refusal(text);
      assert.ok(typeof(said) === 'string', `${text}: refused`);
      assert.strictEqual(said, `--hardened: NODE_OPTIONS holds ${flag}, which would loosen Node's permission model for the server. Remove it from NODE_OPTIONS, or run without --hardened.`, text);
    }
  });

  // (a V8 flag that shares the prefix: refused, saying what it does)
  it('--allow-natives-syntax is refused, saying it reaches V8\'s internals', () => {
    assert.strictEqual(refusal('--allow-natives-syntax'), '--hardened: NODE_OPTIONS holds --allow-natives-syntax, which lets code call V8\'s internals outside Node\'s permission model. Remove it from NODE_OPTIONS, or run without --hardened.');
    assert.strictEqual(hardened.commandLineRefusal(['--allow-natives-syntax']), '--hardened: the node command line holds --allow-natives-syntax, which lets code call V8\'s internals outside Node\'s permission model. Start node without it, or run without --hardened.');
  });

  it('names the flag alone, never a value or another word', () => {
    const said = refusal('--title=private-title --permission --allow-fs-read=/very/private/path');
    assert.ok(said.startsWith('--hardened: NODE_OPTIONS holds --permission, '), said);
    assert.ok(!said.includes('private'), said);
    // (a name with more after it than a flag's letters: the letters alone)
    const tab = refusal('--allow-worker\tmore');
    assert.ok(tab.startsWith('--hardened: NODE_OPTIONS holds --allow-worker, '), tab);
    assert.ok(!tab.includes('more'), tab);
  });

  it('a NODE_OPTIONS with no permission flag, or none at all, starts', () => {
    // (the words a flag is named by, only as a flag: a path or a value that holds them starts)
    for (const text of [undefined, '', '--max-old-space-size=512', '--enable-source-maps --title=ch', '-r ./x.js', '--preserve-symlinks',
      '--require /srv/permission-hooks/trace.js', '--title=config-file-reader', '-r "/srv/a b/env-file-loader.js"', '--require /srv/allow-list/x.js']) {
      assert.strictEqual(hardened.nodeOptionsRefusal(text === undefined ? {} : {NODE_OPTIONS: text}), null, String(text));
    }
  });

  describe('the backstop: a split that misses the flag still refuses', () => {
    const split = workerEntry.nodeOptionWords;
    before(() => { workerEntry.nodeOptionWords = () => ['--max-old-space-size=512']; });
    after(() => { workerEntry.nodeOptionWords = split; });
    it('refused, naming NODE_OPTIONS and no word of it', () => {
      for (const text of ['--allow"-worker"', '--allow_worker', '--per\\mission', '--experimental-config-file=/c.json', '--config_file=/c.json', '--no-allow-worker', '"--env-file"=/e']) {
        const said = refusal(text);
        assert.strictEqual(said, '--hardened: NODE_OPTIONS holds something Node may read as a permission flag (--allow-*, --permission) or as a file of flags. Remove it from NODE_OPTIONS, or run without --hardened.', text);
        assert.ok(!said.includes('worker') && !said.includes('/c.json'), said);
      }
      assert.strictEqual(refusal('--max-old-space-size=512'), null);
      // (a path or a value that holds a flag's words, not as a flag, starts here too)
      for (const text of ['--require /srv/permission-hooks/trace.js', '--title=config-file-reader', '--require /srv/allow-list/x.js']) assert.strictEqual(refusal(text), null, text);
    });
  });

  // The node command line (execArgv) is passed on to the server after its
  // grants: a permission flag or a config file of flags there stops the
  // start too, naming the flag; an env file is NODE_OPTIONS' to judge.
  it('the node command line: a permission flag or a config file of flags is refused, naming the flag', () => {
    const rows = [
      [['--allow-child-process'], '--allow-child-process'],
      [['--allow-fs-write=/w'], '--allow-fs-write'],
      [['--allow-fs-write', '/w'], '--allow-fs-write'],
      [['--permission'], '--permission'],
      [['--max-old-space-size=512', '--experimental-config-file=/c.json'], '--experimental-config-file'],
      [['--experimental-default-config-file'], '--experimental-default-config-file'],
      [['--config-file=/c.json'], '--config-file'],
      [['--env-file=/e', '--allow_worker'], '--allow-worker'],
      // (a config file's name by the start of the word: Node 22 and 24.15
      // read --experimental-default-config-file so, a word V8 takes as an
      // option's value included; the other names are refused the same way
      // by choice, as after the script, failing closed, though no Node is
      // known to read them by prefix)
      [['--experimental-default-config-fileX'], '--experimental-default-config-file'],
      [['--logfile', '--experimental-default-config-file-x'], '--experimental-default-config-file'],
      [['--experimental-config-fileX=/c.json'], '--experimental-config-file'],
      [['-config-file1=/c.json'], '--config-file']
    ];
    for (const [argv, flag] of rows) {
      const said = hardened.commandLineRefusal(argv);
      assert.strictEqual(said, `--hardened: the node command line holds ${flag}, which would loosen Node's permission model for the server. Start node without it, or run without --hardened.`, argv.join(' '));
    }
    for (const argv of [[], ['--max-old-space-size=512'], ['--env-file=/e'], ['--env-file-if-exists=/e'], ['--enable-source-maps'], ['--require', '/srv/permission-hooks/trace.js']]) {
      assert.strictEqual(hardened.commandLineRefusal(argv), null, argv.join(' '));
    }
  });

  // (V8 takes a flag with one leading dash: on node's command line it is
  // read as with two)
  it('the node command line: a flag with one leading dash is read as with two', () => {
    assert.strictEqual(hardened.commandLineRefusal(['-allow-natives-syntax']), '--hardened: the node command line holds --allow-natives-syntax, which lets code call V8\'s internals outside Node\'s permission model. Start node without it, or run without --hardened.');
    assert.ok(String(hardened.commandLineRefusal(['-allow_child_process'])).startsWith('--hardened: the node command line holds --allow-child-process, '));
    for (const argv of [['-r', './x.js'], ['-e', 'x'], ['-']]) assert.strictEqual(hardened.commandLineRefusal(argv), null, argv.join(' '));
  });

  // Some Node versions (24.21, say) read a config file of flags from
  // anywhere on the command line, after the script too; the words after it
  // are passed on as well
  it('after framework.js: a config file of flags is refused, naming the flag; anything else is not looked at', () => {
    const rows = [
      [['--hardened', '--experimental-config-file=/c.json'], '--experimental-config-file'],
      [['--experimental-config-file', '/c.json'], '--experimental-config-file'],
      [['--experimental_config_file=/c.json'], '--experimental-config-file'],
      [['--experimental-default-config-file'], '--experimental-default-config-file'],
      [['--workerThread', '--config-file=/c.json'], '--config-file']
    ];
    for (const [args, flag] of rows) {
      assert.strictEqual(hardened.commandLineRefusal([], args), `--hardened: the command line after the script holds ${flag}, which some Node versions read there too, as a file of flags that could loosen Node's permission model for the server. Remove it, or run without --hardened.`, args.join(' '));
    }
    // (an env file there: every Node reads it, and its NODE_OPTIONS shows in
    // neither the environment nor execArgv)
    const ENV = (flag) => `--hardened: the command line after the script holds ${flag}, which Node reads there too, as an env file whose NODE_OPTIONS could loosen Node's permission model for the server. Remove it, or run without --hardened.`;
    for (const [args, flag] of [[['--env-file=/e.env'], '--env-file'], [['--env-file', '/e.env'], '--env-file'], [['--hardened', '--env-file-if-exists=/e.env'], '--env-file-if-exists'],
      [['--env_file=/e.env'], '--env-file']]) {
      assert.strictEqual(hardened.commandLineRefusal([], args), ENV(flag), args.join(' '));
    }
    // (by the start of the word, as some Node versions read
    // --experimental-default-config-file there; every flag-file name so)
    for (const [args, flag] of [[['--experimental-default-config-fileX'], '--experimental-default-config-file'], [['--experimental-default-config-file-x'], '--experimental-default-config-file'],
      [['--experimental-default-config-file=x'], '--experimental-default-config-file'], [['--experimental-config-fileX=/c.json'], '--experimental-config-file'], [['--config-file1=/c.json'], '--config-file']]) {
      assert.strictEqual(hardened.commandLineRefusal([], args), `--hardened: the command line after the script holds ${flag}, which some Node versions read there too, as a file of flags that could loosen Node's permission model for the server. Remove it, or run without --hardened.`, args.join(' '));
    }
    assert.strictEqual(hardened.commandLineRefusal([], ['--env-fileX=/e.env']), ENV('--env-file'));
    // (a word that is a runtime option's value is read as Node reads it, a
    // word of its own: refused)
    assert.strictEqual(hardened.commandLineRefusal([], ['--debugKey', '--env-filex']), ENV('--env-file'));
    // (the runtime's own options, and a path or value that holds the words)
    for (const args of [['--hardened', '--workerThread'], ['--allow-child-process'], ['--modulePath', '/srv/config-file/m'], ['--debugKey=--config-file'], ['-experimental-config-file']]) {
      assert.strictEqual(hardened.commandLineRefusal([], args), null, args.join(' '));
    }
  });

  // A start under Node's permission model that no relaunch handed over to
  // (node --permission by hand) keeps the operator's own grants, by design;
  // but under --permission-audit nothing is refused, so --hardened stops it,
  // and a config file of flags, which may set that unseen, stops it too
  // (in NODE_OPTIONS both are nodeOptionsRefusal's, above, asked first)
  it('by hand under the permission model: --permission-audit, or a config file of flags, is refused; the operator\'s own grants are not', () => {
    const AUDIT = '--hardened: this process runs under --permission-audit, which reports what Node\'s permission model would refuse and refuses nothing. Start node without it, or run without --hardened.';
    const config = (flag) => `--hardened: this process runs under Node's permission model with ${flag} on its command line, a file Node reads settings or flags from, whose contents don't show in the process, so --hardened can't tell what the model refuses. Start node without it, or run without --hardened.`;
    assert.strictEqual(hardened.byHandRefusal(['--permission-audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['--permission_audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['-permission-audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['--experimental-config-file=/c.json'], []), config('--experimental-config-file'));
    assert.strictEqual(hardened.byHandRefusal(['--experimental-default-config-file'], []), config('--experimental-default-config-file'));
    assert.strictEqual(hardened.byHandRefusal(['--logfile', '--experimental-default-config-fileX'], []), config('--experimental-default-config-file'));
    assert.strictEqual(hardened.byHandRefusal(['-experimental-config-file1=/c.json'], []), config('--experimental-config-file'));
    assert.strictEqual(hardened.byHandRefusal([], ['--hardened', '--config-file=/c.json']), config('--config-file'));
    // (an env file after the script, read by every Node, whose NODE_OPTIONS
    // shows nowhere; a config file's name by its start)
    assert.strictEqual(hardened.byHandRefusal([], ['--hardened', '--env-file=/e.env']), config('--env-file'));
    assert.strictEqual(hardened.byHandRefusal([], ['--env-file-if-exists', '/e.env']), config('--env-file-if-exists'));
    assert.strictEqual(hardened.byHandRefusal([], ['--experimental-default-config-file-x']), config('--experimental-default-config-file'));
    // (an env file before the script sets NODE_OPTIONS in the environment,
    // where nodeOptionsRefusal reads it)
    assert.strictEqual(hardened.byHandRefusal(['--env-file=/e.env'], []), null);
    // (in NODE_OPTIONS, refused before this check is asked)
    assert.ok(String(refusal('--permission-audit')).startsWith('--hardened: NODE_OPTIONS holds --permission-audit, '));
    assert.ok(String(refusal('--experimental-config-file=/c.json')).startsWith('--hardened: NODE_OPTIONS holds --experimental-config-file, '));
    for (const execArgv of [['--permission', '--allow-fs-read=*', '--allow-worker', '--allow-child-process'], ['--permission', '--require', '/srv/permission-audit/x.js'], []]) {
      assert.strictEqual(hardened.byHandRefusal(execArgv, ['--hardened', '--workerThread']), null, execArgv.join(' '));
    }
  });

  // A start, spawned detached in its own process group and killed whole on
  // every path (a start past the check would relaunch the server as a
  // grandchild); it names its sandbox mode, though the refusal comes before
  // any module. {status, stdout, stderr}; status a string past 20 s.
  const groups = [];
  afterEach(() => {
    while (groups.length > 0) { try { process.kill(-groups.pop(), 'SIGKILL'); } catch (e) { /* gone */ } }
  });
  // (a variable given as undefined is left out: Node reads an env file's
  // NODE_OPTIONS only where the variable isn't set, even to '')
  const envOf = (env) => {
    const e = Object.assign({}, process.env, env);
    for (const k of Object.keys(env)) if (env[k] === undefined) delete e[k];
    return e;
  };
  // (a by-hand start past the check stops at the module data folder it
  // can't make: exit 2, naming it)
  const PAST_THE_CHECK = (r) => r.status === 2 && r.stderr.includes('--moduleDataPath ') && r.stderr.includes(' cannot be created or is not writable');
  const start = (nodeFlags, top, env, after = []) => new Promise((resolve) => {
    const child = require('child_process').spawn(process.execPath, nodeFlags.concat([path.join(__dirname, '..', '..', 'framework.js'),
      '--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--debug', '--debugKey', 'k', '--port', String(testPort(9864)),
      '--modulePath', path.join(top, 'file', 'modules'), '--moduleDataPath', path.join(top, 'data')], after),
    {cwd: top, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: envOf(env)});
    groups.push(child.pid);
    const r = {stdout: '', stderr: ''};
    child.stdout.on('data', (d) => { r.stdout += d; });
    child.stderr.on('data', (d) => { r.stderr += d; });
    const t = setTimeout(() => { r.status = 'no exit within 20 s'; resolve(r); }, 20000);
    child.on('close', (code) => { clearTimeout(t); r.status = code; resolve(r); });
  });

  whenHardened(it)('end to end: the start exits 2 before it makes or starts anything', async function() {
    // (three starts, each bounded at 20 s)
    this.timeout(75000);
    const top = tmp.mkdtemp('ch-nopt79-');
    // (a module folder that can't be made: a start past the check stops at
    // it, never a server)
    fs.writeFileSync(path.join(top, 'file'), '');
    // (the --no- forms, which every Node takes alone: Node 26 refuses an
    // --allow-* without --permission before framework.js runs)
    for (const [text, flag] of [['--no-allow-child-process', '--no-allow-child-process'], ['--no-allow"-worker"', '--no-allow-worker']]) {
      const r = await start([], top, {NODE_OPTIONS: text});
      assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes(`--hardened: NODE_OPTIONS holds ${flag}, `), r.stderr);
      assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
    }
    // (the node command line)
    const r = await start(['--no-allow-child-process'], top, {NODE_OPTIONS: ''});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: the node command line holds --no-allow-child-process, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
  });

  // (a config file of flags after the script, by a path relative to the
  // start's folder; the file is empty, so it sets nothing. Some Node builds
  // (22.16 and 24.0.0 seen) garble the path and stop before the script runs,
  // with Node's own failure (exit 9, "Cannot read configuration from"),
  // which the runtime never gives: the check never ran, so that run is
  // skipped, never counted as the check's refusal)
  whenHardened(it)('end to end: a config file of flags after framework.js stops the start', async function() {
    this.timeout(45000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    const conf = path.join(tmp.mkdtemp('ch-nopt79-conf-'), 'empty.json');
    fs.writeFileSync(conf, '{}');
    const r = await start([], top, {NODE_OPTIONS: ''}, [`--experimental-config-file=${path.relative(top, conf)}`]);
    if (r.status === 9 && r.stderr.includes('Cannot read configuration from')) return this.skip();
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: the command line after the script holds --experimental-config-file, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
  });

  // (--permission-audit by hand, on a Node that has it, 24.21 and later)
  whenHardened(it)('end to end: a start by hand under --permission-audit stops', async function() {
    if (!process.allowedNodeEnvironmentFlags.has('--permission-audit')) return this.skip();
    this.timeout(45000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    const r = await start(['--permission-audit'], top, {NODE_OPTIONS: ''});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: this process runs under --permission-audit, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
  });
  // (an env file after the script, NODE_OPTIONS unset so Node applies the
  // file's; it sets a harmless limit)
  whenHardened(it)('end to end: an env file after the script stops the start, and by hand under the permission model', async function() {
    this.timeout(75000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    fs.writeFileSync(path.join(top, 'p.env'), 'NODE_OPTIONS=--max-http-header-size=1111\n');
    const r = await start([], top, {NODE_OPTIONS: undefined}, ['--env-file=p.env']);
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: the command line after the script holds --env-file, which Node reads there too, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top).sort(), ['file', 'p.env'], 'nothing made');
    const h = await start(['--permission', '--allow-fs-read=*'], top, {NODE_OPTIONS: undefined}, ['--env-file=p.env']);
    assert.strictEqual(h.status, 2, `${h.stdout}\n${h.stderr}`);
    assert.ok(h.stderr.includes('--hardened: this process runs under Node\'s permission model with --env-file on its command line, '), h.stderr);
    assert.deepStrictEqual(fs.readdirSync(top).sort(), ['file', 'p.env'], 'nothing made');
  });

  // (before the script an env file's NODE_OPTIONS lands in the environment,
  // where nodeOptionsRefusal reads it: one with none goes past the check)
  whenHardened(it)('end to end: by hand under the permission model, an env file before the script with no NODE_OPTIONS goes past the check', async function() {
    this.timeout(45000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    fs.writeFileSync(path.join(top, 'q.env'), 'CH79_UNUSED=1\n');
    const r = await start(['--permission', '--allow-fs-read=*', '--env-file=q.env'], top, {NODE_OPTIONS: undefined});
    assert.ok(!r.stderr.includes('--hardened: this process runs under') && !r.stderr.includes('--hardened: NODE_OPTIONS holds'), r.stderr);
    assert.ok(PAST_THE_CHECK(r), `${r.status}\n${r.stderr}`);
  });

  // (the same, with NODE_OPTIONS in the env file: it lands in the
  // environment, where the NODE_OPTIONS check refuses it, under the model
  // or not)
  whenHardened(it)('end to end: an env file before the script whose NODE_OPTIONS holds a permission flag stops the start, plain or by hand', async function() {
    this.timeout(45000);
    for (const flags of [[], ['--permission', '--allow-fs-read=*']]) {
      const top = tmp.mkdtemp('ch-nopt79-');
      fs.writeFileSync(path.join(top, 'file'), '');
      fs.writeFileSync(path.join(top, 'w.env'), 'NODE_OPTIONS=--no-allow-worker\n');
      const r = await start(flags.concat(['--env-file=w.env']), top, {NODE_OPTIONS: undefined});
      assert.strictEqual(r.status, 2, `${flags.join(' ')}\n${r.stdout}\n${r.stderr}`);
      assert.ok(r.stderr.includes('--hardened: NODE_OPTIONS holds --no-allow-worker, '), r.stderr);
      assert.deepStrictEqual(fs.readdirSync(top).sort(), ['file', 'w.env'], 'nothing made');
    }
  });
  tmp.hooks();
});
