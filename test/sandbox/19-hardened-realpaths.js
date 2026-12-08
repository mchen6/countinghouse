// --hardened: the unrestricted parent resolves the directories the server
// realpaths at startup (the install directory, module roots, protected paths,
// each dependency in the code-root walk) and hands them to the relaunched
// child on fd 3, because Node 24.22+ refuses a sync realpath of a granted
// directory whose name another grant extends (nodejs/node#66812). Grants are
// unchanged; the child just never makes that call (user decision, 2026-11-04).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const realpaths = require('../../lib/hardened-realpaths');
const {readerFlags} = require('../../lib/hardened-launch');
const {mkdtemp} = require('../helpers/test-tmp');

const ROOT = path.join(__dirname, '..', '..');
const LIB = path.join(ROOT, 'lib', 'hardened-realpaths');

// A child under --permission with only these read grants, given `known` on
// fd 3 as the relaunch does, and the install's links with it (undefined:
// none handed). It prints what the expression `ask` gives, with r the
// library, read once its output has closed.
function childGives(grants, known, links, ask, ceiling, settingsFile, configFiles) {
  return new Promise((resolve, reject) => {
    const code = `const r = require(${JSON.stringify(LIB)}); r.receive(); process.stdout.write(JSON.stringify(${ask}));`;
    // (the relaunch's own grants for reading the hand-over)
    const flags = ['--permission'].concat(readerFlags(), grants.map((g) => `--allow-fs-read=${g}`), [`--allow-fs-read=${path.dirname(LIB)}`]);
    const child = spawn(process.execPath, flags.concat(['-e', code]),
      {env: Object.assign({}, process.env, realpaths.childEnv()), stdio: ['ignore', 'pipe', 'pipe', 'pipe']});
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`the child printed ${JSON.stringify(out)}; stderr: ${err.slice(-2000)}`)); } });
    realpaths.send(child, known, links, ceiling, settingsFile, undefined, configFiles);
  });
}

// What realpathSync gave that child for each of `ask`, and whether the
// marker is still in its environment.
function childSees(grants, known, ask) {
  return childGives(grants, known, undefined, `(() => {
    const out = {}; for (const p of ${JSON.stringify(ask)}) { try { out[p] = r.realpathSync(p); } catch (e) { out[p] = e.code; } }
    out.env = process.env[r.ENV] == null ? 'gone' : 'still set';
    return out; })()`);
}

// A child under --permission given `text` on fd 3 under the marker, as a
// forged or broken hand-over would be: what receive() did ({took: whether it
// returned and received() says so, or the error it threw}).
function childTakes(text) {
  return new Promise((resolve, reject) => {
    const code = `const r = require(${JSON.stringify(LIB)}); let out; try { r.receive(); out = {took: r.received()}; } catch (e) { out = {threw: String(e && e.message)}; } process.stdout.write(JSON.stringify(out));`;
    const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${path.dirname(LIB)}`, ...readerFlags(), '-e', code],
      {env: Object.assign({}, process.env, realpaths.childEnv()), stdio: ['ignore', 'pipe', 'pipe', 'pipe']});
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`the child printed ${JSON.stringify(out)}; stderr: ${err.slice(-2000)}`)); } });
    child.stdio[3].end(text);
  });
}

describe('sandbox 19: --hardened precomputed real paths', function() {
  this.timeout(30000);
  let base = null;
  afterEach(() => { if (base) fs.rmSync(base, {recursive: true, force: true}); base = null; });

  it('records what a realpath function resolved, keyed by the spelling asked', () => {
    base = mkdtemp('realpaths-');
    fs.mkdirSync(path.join(base, 'real'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    const rec = realpaths.recorder(fs.realpathSync);
    assert.strictEqual(rec.realpath(path.join(base, 'link')), path.join(base, 'real'));
    assert.throws(() => rec.realpath(path.join(base, 'missing')), {code: 'ENOENT'});
    assert.deepStrictEqual(rec.known(), {[path.join(base, 'link')]: path.join(base, 'real')});
  });

  it('a child under --permission gets an overlapping directory\'s real path without a refused realpath', async () => {
    base = mkdtemp('realpaths-');
    const ch = path.join(base, 'ch');
    ['ch', 'ch_data'].forEach((d) => fs.mkdirSync(path.join(base, d)));
    const seen = await childSees([ch, `${ch}_data`], {[ch]: ch}, [ch]);
    assert.strictEqual(seen[ch], ch, JSON.stringify(seen));
    assert.strictEqual(seen.env, 'gone', 'the marker is removed so descendants never read fd 3');
  });

  it('a differently written spelling of a precomputed path is answered too (review)', async () => {
    base = mkdtemp('realpaths-');
    const ch = path.join(base, 'ch');
    ['ch', 'ch_data'].forEach((d) => fs.mkdirSync(path.join(base, d)));
    const rec = realpaths.recorder(fs.realpathSync);
    rec.realpath(`${ch}/`);
    assert.deepStrictEqual(rec.known(), {[ch]: ch}, 'recorded under the resolved spelling');
    const seen = await childSees([ch, `${ch}_data`], rec.known(), [`${ch}/`, `${ch}/.`]);
    assert.strictEqual(seen[`${ch}/`], ch, JSON.stringify(seen));
    assert.strictEqual(seen[`${ch}/.`], ch, JSON.stringify(seen));
  });

  it('anything not precomputed falls back to the real call', async () => {
    base = mkdtemp('realpaths-');
    fs.mkdirSync(path.join(base, 'other'));
    const other = path.join(base, 'other');
    const seen = await childSees([base], {}, [other, path.join(base, 'missing')]);
    assert.strictEqual(seen[other], other);
    assert.strictEqual(seen[path.join(base, 'missing')], 'ENOENT');
  });

  // #280's follow-up: the links countinghouse is reached through
  // (lib/fs-broker/index.js protectedLinks) are found by lstat-ing every
  // directory above each path, which the child may not do. The parent's
  // lists, one a path, travel with the real paths.
  it('each path\'s links travel with the real paths, and are no real path\'s answer', async () => {
    base = mkdtemp('realpaths-');
    const place = path.join(base, 'r', 'install');
    const handed = {[path.join(base, 'install')]: [place], [path.join(base, 'data')]: []};
    const seen = await childGives([base], {[base]: base}, handed, `({links: r.linkPlaces(), real: r.realpathSync(${JSON.stringify(base)})})`);
    assert.deepStrictEqual(seen, {links: handed, real: base});
    assert.deepStrictEqual(await childGives([base], {}, {}, 'r.linkPlaces()'), {}, 'none found is an answer too');
    // a relaunched server handed none has an empty map, not "look for yourself": it may not
    assert.deepStrictEqual(await childGives([base], {}, undefined, 'r.linkPlaces()'), {}, 'nothing handed over');
    assert.strictEqual(realpaths.linkPlaces(), null, 'null only in a process that was not relaunched');
    // the map has no prototype to replace, and "__proto__" is no path
    assert.deepStrictEqual(await childGives([base], {}, {['__proto__']: [place]},
      '({proto: Object.getPrototypeOf(r.linkPlaces()), own: Object.keys(r.linkPlaces()), inherited: r.linkPlaces().toString === undefined})'),
    {proto: null, own: [], inherited: true});
    // what is not a list of places for a path is dropped, never taken for
    // one; a path and a place are absolute, or they are not one (the review of #282, M2)
    assert.deepStrictEqual(await childGives([base], {}, {[base]: 'x', [path.join(base, 'ok')]: [place, 7, 'relative/x', ''], 'relative/key': [place]}, 'r.linkPlaces()'),
      {[path.join(base, 'ok')]: [place]});
  });

  it('the broker goes by the parent\'s list for a path; for one it was handed none for, it cannot look, and has none', async () => {
    base = mkdtemp('realpaths-');
    const place = path.join(base, 'r', 'data-link');
    const options = {modulePath: path.join(base, 'modules'), moduleDataPath: path.join(base, 'data'), authConfigPath: path.join(base, 'auth.json'),
      deviceConfigPath: path.join(base, 'devices')};
    const broker = `require(${JSON.stringify(path.join(ROOT, 'lib', 'fs-broker'))})`;
    const ask = `(() => { try { return {links: ${broker}.protectedLinks(${JSON.stringify(options)})}; } catch (e) { return {refused: [e.code, e.message]}; } })()`;
    // handed a list for every path it asks about: the parent's lists, nothing looked for
    const every = `(() => { const b = ${broker}; const all = {}; for (const p of b.pathsWalked(${JSON.stringify(options)})) all[p] = []; return Object.keys(all); })()`;
    const paths = await childGives([ROOT, base], {}, {}, every);
    const handed = Object.fromEntries(paths.map((p) => [p, p === options.moduleDataPath ? [place] : []]));
    assert.deepStrictEqual(await childGives([ROOT, base], {}, handed, ask), {links: [place]});
    // one path it was handed nothing for: it may not lstat above its grants,
    // and does not go on without it (the review of #282, M1)
    delete handed[options.modulePath];
    const some = await childGives([ROOT, base], {}, handed, ask);
    assert.strictEqual(some.refused[0], 'MODULE_SANDBOX_REFUSED');
    assert.ok(some.refused[1].includes(options.modulePath) && /--permission.*--hardened/.test(some.refused[1]), some.refused[1]);
    // framework.js asks this when it starts under the permission model, and
    // refuses the start with what it says: nothing for a --hardened
    // relaunch, the reason for a process restricted another way
    const problem = `require(${JSON.stringify(path.join(ROOT, 'lib', 'hardened-launch'))}).startProblem()`;
    assert.match(await childGives([ROOT, base], {}, undefined, problem), /--permission.*--hardened/);
  });

  // The hand-over is what the parent sends: a plain object of real paths that
  // carries the links (send always does, an empty map when it has none).
  // Anything else is no hand-over, and receive refuses it, never taking it for
  // an empty one (the focused review of #681's fold, N4); nothing on fd 3, or
  // text that is not JSON, is refused with the same one line.
  it('a hand-over that is not one is refused: not a plain object, or without its links', async () => {
    for (const text of ['', 'not a hand-over', '{"\\u0000linkPlaces": {}', '0', '[]', 'null', '"x"', '{}', JSON.stringify({'/a': '/a'}), JSON.stringify({'\0linkPlaces': []}), JSON.stringify({'\0linkPlaces': null})]) {
      const got = await childTakes(text);
      assert.ok(typeof(got.threw) === 'string' && got.threw.includes('hand-over'), `${text}: ${JSON.stringify(got)}`);
    }
    assert.deepStrictEqual(await childTakes(JSON.stringify({'/a': '/a', '\0linkPlaces': {}})), {took: true});
  });

  // A start under --permission with the marker and no valid hand-over stops:
  // it never serves as a relaunched child (its line silent) nor as a start by
  // hand, and its exit is 2, through the stdio entry too
  it('a start given the marker without a valid hand-over does not serve', async function() {
    this.timeout(60000);
    base = mkdtemp('realpaths-');
    const {INITIALIZE} = require('../helpers/stdio-client');
    const entry = path.join(ROOT, 'bin', 'countinghouse-stdio.js');
    const child = spawn(process.execPath, ['--permission', '--allow-fs-read=*', `--allow-fs-write=${base}`, ...readerFlags(), '--allow-child-process', entry,
      '--workerThread', '--moduleSandbox', 'enforce', '--store', 'local', '--storePath', path.join(base, 'store'), '--modulePath', path.join(base, 'modules'),
      '--moduleDataPath', path.join(base, 'module_data')],
    {env: Object.assign({}, process.env, realpaths.childEnv()), stdio: ['pipe', 'pipe', 'pipe', 'pipe']});
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const ended = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    child.stdio[3].end('[]');
    child.stdin.write(`${JSON.stringify({...INITIALIZE, id: 1})}\n`);
    const bound = new Promise((resolve) => setTimeout(() => resolve('still running'), 30000));
    const got = await Promise.race([ended, bound]);
    if (got === 'still running') { try { process.kill(child.pid, 'SIGKILL'); } catch (e) { /* gone */ } }
    assert.notStrictEqual(got, 'still running', `it went on: ${out.slice(0, 500)}; ${err.slice(-1500)}`);
    assert.ok(!out.includes('"result"'), `it served: ${out.slice(0, 500)}`);
    assert.ok(err.includes('hand-over'), err.slice(-1500));
    assert.strictEqual(got, 2, err.slice(-1500));
  });

  it('without the marker it reads nothing (an ordinary start)', () => {
    const was = process.env[realpaths.ENV];
    delete process.env[realpaths.ENV];
    try {
      realpaths.receive();
      assert.strictEqual(realpaths.realpathSync(__dirname), fs.realpathSync(__dirname));
    } finally {
      if (was != null) process.env[realpaths.ENV] = was;
    }
  });

  // A child that ends before it reads the hand-over (a start refused early, a
  // crash) closes fd 3, and the parent's write still under way fails (EPIPE).
  // That is the child's exit's to say, which the parent passes on: the
  // write's error is no uncaught exception, whose stack the parent would
  // print. Before, fd 3 had no 'error' listener. (A hand-over larger than the
  // socket's buffer, as many links make: the write is still under way when the
  // child, which never reads, ends.)
  it('a child that ends before reading the hand-over: the write\'s error is not thrown in the parent', async () => {
    let uncaught = null;
    const onUncaught = (e) => { uncaught = e; };
    // (mocha's own listener stays; this one records what reached the process)
    process.on('uncaughtException', onUncaught);
    // (and nothing said: a child that ended is its exit's to say)
    const printed = [];
    const own = console.error;
    console.error = (...a) => { printed.push(a.join(' ')); };
    try {
      const child = spawn(process.execPath, ['-e', 'process.exit(3)'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe']});
      const exited = new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
      const links = {};
      // (some 3.4 MB: far past the buffer, within the bound the parent checks)
      for (let i = 0; i < 15000; i++) links[`/links/${i}/${'x'.repeat(200)}`] = ['/real'];
      realpaths.send(child, {}, links);
      assert.strictEqual(await exited, 3);
      // (fd 3 ends with the child: its write failed, or was dropped)
      const deadline = Date.now() + 10000;
      while (child.stdio[3].destroyed !== true && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(child.stdio[3].destroyed === true, 'fd 3 ended');
      // (the write did fail, so the listener was what kept it from the process)
      const errored = child.stdio[3].errored;
      assert.ok(errored != null && ['EPIPE', 'ECONNRESET'].includes(errored.code), String(errored && errored.code));
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(uncaught, null, uncaught == null ? '' : String(uncaught.stack));
      assert.deepStrictEqual(printed, []);
    } finally {
      console.error = own;
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  // Any other failure of the write is said, by its code alone (the child,
  // short of a whole hand-over, refuses to serve; only the parent knows why).
  // EPIPE and ECONNRESET, a child that ended, are its exit's to say.
  it('another failure of the hand-over\'s write is said in one line, by its code', async () => {
    const {Writable} = require('stream');
    const said = [];
    const error = console.error;
    console.error = (...a) => { said.push(a.join(' ')); };
    try {
      for (const code of ['EIO', 'EPIPE', 'ECONNRESET']) {
        const stream = new Writable({write(chunk, enc, done) { done(Object.assign(new Error('the write failed'), {code})); }});
        const closed = new Promise((resolve) => stream.on('close', resolve));
        realpaths.send({stdio: [null, null, null, stream]}, {'/a/private/path': '/real'}, {});
        await closed;
      }
    } finally {
      console.error = error;
    }
    assert.deepStrictEqual(said, ['--hardened: the hand-over to the relaunched server could not be written (EIO)']);
  });

  // A hand-over past the bound the child reads is the parent's to refuse,
  // naming its size, before any child is made; one at the bound is written.
  it('a hand-over past the bound the relaunched server reads is refused by the parent, naming its size; one at it is written', () => {
    const MAX = 4 * 1024 * 1024;
    const room = MAX - realpaths.handOverText({'/p': ''}, {}).length;
    const at = realpaths.handOverText({'/p': 'x'.repeat(room)}, {});
    assert.strictEqual(Buffer.byteLength(at), MAX);
    assert.throws(() => realpaths.handOverText({'/p': 'x'.repeat(room + 1)}, {}),
      (e) => e.message === `--hardened: the server's grants (their real paths and links) come to ${MAX + 1} bytes, more than the 4,194,304 the relaunched server reads, so the start is refused. Run without --hardened, and tell us at https://github.com/mchen6/countinghouse/issues.`);
  });

  // The operator's ceiling travels on fd 3 too, the parent's read, and the
  // relaunched server's readCeiling answers it without looking (granted no
  // read on it, a look would be refused, ERR_ACCESS_DENIED): only the hand-over
  // gives it, so none handed is a ceiling it can't read (fail closed).
  it('the parent\'s read of the ceiling travels on fd 3, and is the relaunched server\'s read; none handed is one it can\'t read', async () => {
    const ceiling = require('../../lib/settings-ceiling');
    const ask = `(() => ({handed: r.ceiling() === undefined ? 'none' : r.ceiling(), read: require(${JSON.stringify(path.join(ROOT, 'lib', 'settings-ceiling'))}).readCeiling()}))()`;
    const trusted = {state: 'trusted', file: '/etc/countinghouse/ceiling.json', ceiling: ceiling.parse('{"version":1,"requestTimeout":7000,"moduleSettings":{"w.units":{"fixed":"metric"}}}').ceiling};
    for (const c of [{state: 'none'}, trusted, {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the file is not owned by root'}]) {
      const got = await childGives([], {}, {}, ask, ceiling.handOver(c));
      assert.deepStrictEqual(got.handed, JSON.parse(JSON.stringify(ceiling.handOver(c))));
      assert.deepStrictEqual(got.read, JSON.parse(JSON.stringify(c)), c.state);
    }
    const none = await childGives([], {}, {}, ask, undefined);
    assert.deepStrictEqual(none, {handed: 'none', read: {state: 'untrusted', file: '/etc/countinghouse/ceiling.json', problem: 'the relaunching process handed the server no ceiling', hardened: true}});
  });

  // The settings file by the spelling of the folder the parent granted (its
  // real path: lib/hardened-launch.js permissionFlags), for the server to
  // reach it by; an absolute path or none.
  it('the settings file\'s granted spelling travels on fd 3; none, or one not absolute, is none', async () => {
    const ask = `(r.settingsFile() === undefined ? 'none' : r.settingsFile())`;
    const file = path.join(path.parse(process.cwd()).root, 'srv', 'conf', 'settings.json');
    assert.strictEqual(await childGives([], {}, {}, ask, undefined, file), file);
    assert.strictEqual(await childGives([], {}, {}, ask, undefined, undefined), 'none');
    assert.strictEqual(await childGives([], {}, {}, ask, undefined, path.join('conf', 'settings.json')), 'none');
  });

  // --remoteCredentials and --modulePolicy as the parent placed them
  // (lib/config-files.js): each an absolute path; any other is none.
  it('the config files\' places travel on fd 3; one not absolute, or not a path, is none', async () => {
    const ask = `(r.configFiles() === undefined ? 'none' : r.configFiles())`;
    const at = path.join(path.parse(process.cwd()).root, 'srv', 'conf');
    assert.deepStrictEqual(await childGives([], {}, {}, ask, undefined, undefined,
      {modulePolicy: path.join(at, 'policy.json'), remoteCredentials: path.join('conf', 'creds.json'), other: path.join(at, 'other.json')}), {modulePolicy: path.join(at, 'policy.json')});
    assert.deepStrictEqual(await childGives([], {}, {}, ask, undefined, undefined, {remoteCredentials: 5, modulePolicy: [path.join(at, 'policy.json')]}), {});
    assert.deepStrictEqual(await childGives([], {}, {}, ask, undefined, undefined, [path.join(at, 'policy.json')]), {});
    assert.deepStrictEqual(await childGives([], {}, {}, ask, undefined, undefined, undefined), {});
  });
});
