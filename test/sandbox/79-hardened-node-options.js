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
const tmp = require('../helpers/test-tmp').forFile(['ch-nopt79-']);

// Whether this Node runs a script that has a config file of flags after it
// (Node 22.16 reads the file's path wrongly and stops before the script; a
// one-line script of its own, no runtime started)
const takesConfigAfter = (conf) => {
  const script = path.join(path.dirname(conf), 'probe.js');
  fs.writeFileSync(script, '');
  return require('child_process').spawnSync(process.execPath, [script, `--experimental-config-file=${conf}`], {encoding: 'utf8', timeout: 20000}).status === 0;
};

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
      [['--env-file=/e', '--allow_worker'], '--allow-worker']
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
      assert.strictEqual(hardened.commandLineRefusal([], args), `--hardened: the command line after framework.js holds ${flag}, which some Node versions read there too, as a file of flags that could loosen Node's permission model for the server. Remove it, or run without --hardened.`, args.join(' '));
    }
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
    const config = (flag) => `--hardened: this process runs under Node's permission model with ${flag} on its command line, a file of flags that could switch on --permission-audit, which refuses nothing. Start node without it, or run without --hardened.`;
    assert.strictEqual(hardened.byHandRefusal(['--permission-audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['--permission_audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['-permission-audit'], []), AUDIT);
    assert.strictEqual(hardened.byHandRefusal(['--experimental-config-file=/c.json'], []), config('--experimental-config-file'));
    assert.strictEqual(hardened.byHandRefusal(['--experimental-default-config-file'], []), config('--experimental-default-config-file'));
    assert.strictEqual(hardened.byHandRefusal([], ['--hardened', '--config-file=/c.json']), config('--config-file'));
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
  const start = (nodeFlags, top, env, after = []) => new Promise((resolve) => {
    const child = require('child_process').spawn(process.execPath, nodeFlags.concat([path.join(__dirname, '..', '..', 'framework.js'),
      '--workerThread', '--moduleSandbox', 'enforce', '--hardened', '--debug', '--debugKey', 'k', '--port', String(testPort(9864)),
      '--modulePath', path.join(top, 'file', 'modules'), '--moduleDataPath', path.join(top, 'data')], after),
    {cwd: top, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, env)});
    groups.push(child.pid);
    const r = {stdout: '', stderr: ''};
    child.stdout.on('data', (d) => { r.stdout += d; });
    child.stderr.on('data', (d) => { r.stderr += d; });
    const t = setTimeout(() => { r.status = 'no exit within 20 s'; resolve(r); }, 20000);
    child.on('close', (code) => { clearTimeout(t); r.status = code; resolve(r); });
  });

  it('end to end: the start exits 2 before it makes or starts anything', async function() {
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

  // (a config file of flags after framework.js: where this Node reads one
  // there and runs the script -- Node 22.16 can't read its path -- the start
  // exits 2 at the check; the file is empty, so it sets nothing)
  it('end to end: a config file of flags after framework.js stops the start', async function() {
    this.timeout(45000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    const conf = path.join(tmp.mkdtemp('ch-nopt79-conf-'), 'empty.json');
    fs.writeFileSync(conf, '{}');
    if (!takesConfigAfter(conf)) return this.skip();
    const r = await start([], top, {NODE_OPTIONS: ''}, [`--experimental-config-file=${conf}`]);
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: the command line after framework.js holds --experimental-config-file, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
  });

  // (--permission-audit by hand, on a Node that has it, 24.21 and later)
  it('end to end: a start by hand under --permission-audit stops', async function() {
    if (!process.allowedNodeEnvironmentFlags.has('--permission-audit')) return this.skip();
    this.timeout(45000);
    const top = tmp.mkdtemp('ch-nopt79-');
    fs.writeFileSync(path.join(top, 'file'), '');
    const r = await start(['--permission-audit'], top, {NODE_OPTIONS: ''});
    assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`);
    assert.ok(r.stderr.includes('--hardened: this process runs under --permission-audit, '), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(top), ['file'], 'nothing made');
  });
  tmp.hooks();
});
