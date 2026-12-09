// Under the permission model (--permission, as --hardened runs the
// server), a module's declared folder the runtime isn't granted: every
// call answers as on a Node whose file calls refuse cleanly (24.21), with
// no uncaught error, under enforce and audit, and the same call on a
// granted folder goes through (symlink aside, which 24.21 allows only with
// the whole file system granted). The broker runs in a child under
// --permission; the uncaught errors are counted there.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync, spawnSync} = require('child_process');
const {startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');
const {whenHardened} = require('../helpers/hardened-node');

const ROOT = fs.realpathSync(path.join(__dirname, '..', '..'));
const LIB = (...p) => JSON.stringify(path.join(ROOT, 'lib', 'fs-broker', ...p));

// The child: spec.ns the namespace (its mode added), spec.ops the broker
// calls, spec.brokerDenied a denied set for the broker, spec.refresh the
// paths of a denied set refreshed twice, spec.direct calls of checked-fs
// itself ({url}, {buffer}, {bytes} and {urlish} given as a file URL, a
// Buffer, a Uint8Array and an object Node takes for a URL; {number} as
// it is); spec.watch: each fs/promises call made on a path its access isn't
// granted on is listed (out.raw), and every one is counted (out.seen).
// Each answer: ok, true or false (exists), the code, or "no code";
// " +uncaught" when an uncaught error came with it.
const CHILD = `const uncaught = [];
  process.on('uncaughtException', (e) => uncaught.push(e));
  // (until no file request is in flight: an uncaught error one raises has
  // come by then. On 24.21 a request the permission model refused stays
  // listed until it is collected, so a raw call on a refused path fails
  // here too)
  const settle = async() => {
    for (let n = 0; n < 1000; n++) {
      await new Promise((r) => setImmediate(r));
      if (!process.getActiveResourcesInfo().some((t) => t.startsWith('FSReq'))) return;
    }
    throw new Error('file requests still listed as in flight');
  };
  const spec = JSON.parse(process.env.CH_SPEC);
  const answer = (op, r) => (op === 'exists' ? String(r) : 'ok');
  const failed = (e) => (e != null && typeof(e.code) === 'string' ? (spec.fields ? [e.code, e.syscall, e.path, e.dest].join(' ') : e.code) : 'no code');
  (async () => {
    const out = {answers: [], reports: [], direct: [], denied: null, raw: [], seen: 0};
    if (spec.watch) {
      const raw = require('fs/promises');
      // (the access each path of a call needs: read, and write unless the
      // call only reads it -- copyFile's source, open read-only: flag 'r',
      // or flags whose access mode is O_RDONLY)
      const READS = new Set(['access', 'stat', 'lstat', 'realpath', 'readlink', 'readdir', 'statfs', 'opendir', 'readFile']);
      const {O_WRONLY, O_RDWR} = require('fs').constants;
      const readOnly = (fl) => fl == null || fl === 'r' || (typeof(fl) === 'number' && (fl & (O_WRONLY | O_RDWR)) === 0);
      const writes = (name, args, i) => !READS.has(name) && !(name === 'copyFile' && i === 0) && !(name === 'open' && readOnly(args[1]));
      const has = (scope, a) => process.permission.has(scope, a);
      for (const name of Object.keys(raw)) {
        const f = raw[name];
        if (typeof(f) !== 'function') continue;
        raw[name] = function(...args) {
          out.seen++;
          args.forEach((a, i) => {
            if (typeof(a) === 'string' && a.startsWith('/') && (!has('fs.read', a) || (writes(name, args, i) && !has('fs.write', a)))) out.raw.push(name + ' ' + a);
          });
          return f.apply(this, args);
        };
      }
    }
    const marked = async(fn, ok) => {
      const before = uncaught.length;
      const a = await fn().then(ok, failed);
      await settle();
      return a + (uncaught.length > before ? ' +uncaught' : '');
    };
    if (spec.ops != null) {
      const {createNamespace} = require(${LIB('namespace')});
      const {FsBroker} = require(${LIB('broker')});
      const {DeniedSet} = require(${LIB('denied')});
      const namespace = createNamespace(Object.assign({protectedPaths: [], mode: spec.mode}, spec.ns));
      await namespace.prepare();
      const broker = new FsBroker({name: 'm', mode: spec.mode, namespace, cwd: '/', report: (rule, target) => out.reports.push(rule + ' ' + target),
        denied: spec.brokerDenied != null ? new DeniedSet(spec.brokerDenied) : undefined});
      for (const [op, args] of spec.ops) out.answers.push(await marked(() => broker.handle(op, args), (r) => answer(op, r)));
      await broker.closeAll();
    }
    if (spec.refresh != null) {
      const {DeniedSet} = require(${LIB('denied')});
      const d = new DeniedSet(spec.refresh);
      const first = await marked(() => d.refresh(), () => 'ok');
      d.at = 0;
      const second = await marked(() => d.refresh(), () => 'ok');
      out.denied = {refreshes: [first, second], matches: await marked(() => d.matches(spec.refresh[0]), String)};
    }
    if (spec.direct != null) {
      const checked = require(${LIB('checked-fs')});
      const {pathToFileURL} = require('url');
      const urlish = (p) => { const u = pathToFileURL(p); return {href: u.href, protocol: u.protocol, hostname: u.hostname, pathname: u.pathname}; };
      const given = (a) => (a == null || typeof(a) !== 'object' ? a : a.url != null ? pathToFileURL(a.url) : a.buffer != null ? Buffer.from(a.buffer)
        : a.bytes != null ? new Uint8Array(Buffer.from(a.bytes)) : a.urlish != null ? urlish(a.urlish) : a.number);
      for (const [op, args] of spec.direct) {
        const before = uncaught.length;
        const a = await checked[op](...args.map(given)).then(async(r) => { if (r != null && typeof(r.close) === 'function') await r.close(); return 'ok'; },
          (e) => (e != null && e.code === 'ERR_ACCESS_DENIED' ? [e.code, e.permission, e.resource].join(' ') : failed(e)));
        await settle();
        out.direct.push(a + (uncaught.length > before ? ' +uncaught' : ''));
      }
    }
    if (spec.rewrite != null) {
      const {rewrite} = require(${LIB('errors')});
      out.rewritten = spec.rewrite.map(([fields, syscall, enforce]) => {
        const e = rewrite(Object.assign(new Error('refused'), fields), syscall, {virtual: '/v'}, null, enforce);
        return [e.code, e.syscall, e.path].join(' ');
      });
    }
    out.uncaught = uncaught.length;
    console.log(JSON.stringify(out));
  })().catch((e) => { console.log(JSON.stringify({threw: String(e && e.stack)})); });`;

function underPermission(grants, spec) {
  const flags = ['--permission', `--allow-fs-read=${ROOT}`].concat(grants.read.map((p) => `--allow-fs-read=${p}`), grants.write.map((p) => `--allow-fs-write=${p}`));
  const run = spawnSync(process.execPath, flags.concat(['-e', CHILD]),
    {encoding: 'utf8', timeout: 25000, killSignal: 'SIGKILL', env: Object.assign({}, process.env, {CH_SPEC: JSON.stringify(spec)})});
  assert.strictEqual(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim().split('\n').pop());
  assert.strictEqual(out.threw, undefined, out.threw);
  return out;
}

// Each running process as [_, pid, ppid, args] (listed from /proc on Linux,
// by ps elsewhere)
function processes() {
  if (process.platform !== 'linux') {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], {encoding: 'utf8'}).split('\n')
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => m != null);
  }
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } };
  return fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map((pid) => {
    const stat = read(`/proc/${pid}/stat`);
    const cmdline = read(`/proc/${pid}/cmdline`);
    if (stat == null || cmdline == null) return null;
    // (the fields after the name, which ends at the last ")": state, ppid)
    const ppid = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
    return [null, pid, ppid, cmdline.replace(/\0$/, '').split('\0').join(' ')];
  }).filter((m) => m != null);
}

describe('fs-broker 55: a declared folder outside the permission model\'s grants', function() {
  this.timeout(60000);
  if (process.platform === 'win32') {
    it('not run on Windows: its calls use POSIX owners and links, and the --hardened rows list processes with ps', function() { this.skip(); });
    return;
  }
  let base = null;
  // (each tree is made here with an owner file holding this run's token, and
  // removed only when it is one of them: a .ch-fsb55- folder right in the
  // home folder, holding that file)
  const OWNER = '.ch-fsb55-owner';
  const TOKEN = `fs-broker 55 ${process.pid} ${Date.now()}`;
  const makeBase = () => {
    removeBase();
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.ch-fsb55-')));
    fs.writeFileSync(path.join(base, OWNER), TOKEN);
    return base;
  };
  function removeBase() {
    const at = base;
    base = null;
    if (at == null) return;
    let ours = false;
    try {
      ours = path.dirname(at) === fs.realpathSync(os.homedir()) && /^\.ch-fsb55-[^/]+$/.test(path.basename(at)) &&
        fs.readFileSync(path.join(at, OWNER), 'utf8') === TOKEN;
    } catch (e) {
      ours = false;
    }
    if (ours) fs.rmSync(at, {recursive: true, force: true});
  }
  afterEach(removeBase);

  // (in the home folder, as fs-broker 10: test-tmp's trees are inside the
  // repository, which the child is granted)
  // mod: the module; store: its data; in: a declared rw folder granted;
  // out: a declared rw folder not granted; outr: a declared read-only one
  // not granted; else: an undeclared folder; in/away: a link from in to it.
  function fixture() {
    makeBase();
    const at = (...p) => path.join(base, ...p);
    for (const d of ['mod', 'store/m/data', 'store/m/tmp', 'in/d', 'in/e', 'out/d', 'outr/d', 'else']) fs.mkdirSync(at(d), {recursive: true});
    for (const f of ['in/f', 'in/g', 'in/h', 'in/r', 'in/u', 'in/v', 'in/w', 'in/secret', 'out/f', 'out/secret', 'outr/f', 'else/x']) fs.writeFileSync(at(f), 'x');
    for (const d of ['in', 'out', 'outr']) fs.symlinkSync('f', at(d, 'l'));
    fs.symlinkSync(at('else', 'x'), at('in', 'away'));
    const ns = {moduleRoot: at('mod'), dataDir: at('store/m/data'), tmpDir: at('store/m/tmp'),
      declared: [{path: at('in'), access: 'rw'}, {path: at('out'), access: 'rw'}, {path: at('outr'), access: 'r'}]};
    const grants = {read: [at('mod'), at('store'), at('in')], write: [at('store'), at('in')]};
    return {at, ns, grants};
  }
  const listing = (at) => ['in', 'out', 'outr', 'else'].map((d) => `${d  }: ${  fs.readdirSync(at(d)).sort().join(' ')}`);

  // Every broker call that takes a path, on a folder: d is in, out or
  // outr. Two-path calls: both in d, from d to in, from in to d.
  const calls = (at, d) => {
    const p = (n) => at(d, n);
    const uid = process.getuid();
    const gid = process.getgid();
    return [['access', [p('f')]], ['exists', [p('f')]], ['stat', [p('f')]], ['lstat', [p('f')]], ['realpath', [p('f')]],
      ['readlink', [p('l')]], ['readdir', [p('d')]], ['statfs', [p('d')]], ['mkdir', [p('m')]], ['mkdtemp', [p('t-')]],
      ['rmdir', [p(d === 'in' ? 'e' : 'd')]], ['rm', [p(d === 'in' ? 'r' : 'f')]], ['unlink', [p(d === 'in' ? 'u' : 'f')]],
      ['rename', [p(d === 'in' ? 'v' : 'f'), p('v2')]], ['rename', [p(d === 'in' ? 'w' : 'f'), at('in', 'v3')]], ['rename', [at('in', 'h'), p('v4')]],
      ['copyFile', [p('f'), p('c1')]], ['copyFile', [p('f'), at('in', 'c2')]], ['copyFile', [at('in', 'g'), p('c3')]],
      ['link', [p('f'), p('k1')]], ['link', [p('f'), at('in', 'k2')]], ['link', [at('in', 'g'), p('k3')]],
      ['symlink', ['f', p('s')]], ['chmod', [p('f'), 0o644]], ['chown', [p('f'), uid, gid]], ['lchown', [p('f'), uid, gid]],
      ['utimes', [p('f'), 1, 1]], ['lutimes', [p('f'), 1, 1]], ['truncate', [p('f')]],
      ['open', [p('f'), 'r']], ['open', [p('n'), 'w']], ['readFile', [p('f')]], ['writeFile', [p('w'), 'x']]];
  };
  const NAMES = calls(() => '', 'in').map(([op]) => op);
  // (a call whose answer is the same on the granted folder in each case)
  const table = (answers) => NAMES.map((op, i) => `${op} ${answers[i]}`);
  // the answers on a declared rw folder not granted, a declared read-only
  // one not granted (w: its writes' answer), and a granted one, where
  // symlink is refused (24.21 allows it only with the whole file system
  // granted): the broker's own, where Node refuses a path as a path it
  // can't place, ENOENT, and a symlink as the broker refuses one, EPERM
  const OUT = table(['ENOENT', 'false', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT',
    'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'EXDEV', 'EXDEV', 'ENOENT', 'ENOENT', 'ENOENT',
    'EPERM', 'EPERM', 'EPERM', 'EPERM', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT',
    'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT']);
  const OUTR = (w) => table(['ENOENT', 'false', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', w, w,
    w, w, w, w, w, w, 'ENOENT', 'ENOENT', 'ENOENT',
    'EPERM', 'EPERM', w, w, 'ENOENT', 'ENOENT', w, 'ENOENT', w, 'ENOENT',
    'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT']);
  const IN = table(NAMES.map((op) => (op === 'exists' ? 'true' : op === 'symlink' ? 'EPERM' : 'ok')));
  // a declared rw folder granted only to read (w: the read-only answer):
  // reads go through, and a write answers as in a read-only folder, never
  // ENOENT for a name a stat shows; a rename or link to or from a granted
  // folder answers as on the folder not granted
  const ROG = (w) => table(['ok', 'true', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', w, w,
    w, w, w, w, 'EXDEV', 'EXDEV', w, 'ok', w,
    w, 'EPERM', 'EPERM', 'EPERM', w, w, w, w, w, w,
    'ok', w, 'ok', w]);
  const readOnlyAnswer = (mode) => (mode === 'enforce' ? 'EROFS' : 'EACCES');

  it('a declared rw folder not granted: each call gets the broker\'s answer, never Node\'s refusal, with no uncaught error, enforce and audit', () => {
    const want = OUT;
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const before = listing(at);
      const ops = calls(at, 'out').concat([['stat', [at('in', 'g')]]]);
      const out = underPermission(grants, {mode, ns, ops});
      assert.deepStrictEqual({answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), reports: out.reports, uncaught: out.uncaught},
        {answers: want.concat(['stat ok']), reports: [], uncaught: 0}, mode);
      assert.deepStrictEqual(listing(at), before, mode);
    }
  });

  it('a declared read-only folder not granted: each call gets the broker\'s answer, never Node\'s refusal, with no uncaught error, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const before = listing(at);
      const ops = calls(at, 'outr').concat([['stat', [at('in', 'g')]]]);
      const out = underPermission(grants, {mode, ns, ops});
      assert.deepStrictEqual({answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), uncaught: out.uncaught}, {answers: OUTR(readOnlyAnswer(mode)).concat(['stat ok']), uncaught: 0}, mode);
      assert.deepStrictEqual(listing(at), before, mode);
    }
  });

  // Every fs/promises call the broker makes on the main thread goes through
  // the permission model's check first: none is made on a path its access
  // isn't granted on -- a folder not granted, or granted for reading only
  // (rog) -- while the calls on the granted folder are made, and answer.
  // On rog, a write answers as in a read-only folder.
  it('the broker makes no file call on a path its access isn\'t granted on, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      fs.mkdirSync(at('rog', 'd'), {recursive: true});
      fs.writeFileSync(at('rog', 'f'), 'x');
      fs.symlinkSync('f', at('rog', 'l'));
      ns.declared.push({path: at('rog'), access: 'rw'});
      grants.read.push(at('rog'));
      // (rog last: its calls into in are no part of in's answers)
      const ops = calls(at, 'out').concat(calls(at, 'outr'), calls(at, 'in'), calls(at, 'rog'));
      const out = underPermission(grants, {mode, ns, ops, watch: true});
      const n = NAMES.length;
      const answers = out.answers.map((a, i) => `${ops[i][0]} ${a}`);
      assert.deepStrictEqual({raw: out.raw.map((r) => r.split(base).join('<base>')), uncaught: out.uncaught,
        out: answers.slice(0, n), outr: answers.slice(n, 2 * n), in: answers.slice(2 * n, 3 * n), rog: answers.slice(3 * n)},
      {raw: [], uncaught: 0, out: OUT, outr: OUTR(readOnlyAnswer(mode)), in: IN, rog: ROG(readOnlyAnswer(mode))}, mode);
      // (and the watch sees what the calls on the granted folder make)
      assert.ok(out.seen >= n, `${mode}: ${out.seen} calls seen`);
    }
  });

  // The control: the same calls on a granted declared folder go through on
  // every Node, both modes, symlink aside: Node 24.21 allows it only with
  // the whole file system granted, and checked-fs answers so on every Node.
  it('the same calls on a granted declared folder go through, symlink aside, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const ops = calls(at, 'in');
      const out = underPermission(grants, {mode, ns, ops});
      assert.deepStrictEqual({answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), reports: out.reports, uncaught: out.uncaught},
        {answers: IN, reports: [], uncaught: 0}, mode);
    }
  });

  // In a declared folder not granted, a name that is there and one that
  // isn't get the same answer, ENOENT, from the calls that place a name
  // without following it; symlink answers EPERM there and in a granted
  // folder, its target relative or absolute; and nothing changes.
  it('a declared rw folder not granted: a name there and one not there get the same answer, ENOENT, and symlink EPERM anywhere, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const o = (n) => at('out', n);
      const i = (n) => at('in', n);
      const before = listing(at);
      // [op, what it is called on, args there, args not there]
      const pairs = [['lstat', 'out', [o('f')], [o('n')]], ['readlink', 'out', [o('l')], [o('n')]], ['unlink', 'out', [o('f')], [o('n')]],
        ['rename', 'out', [o('f'), o('v2')], [o('n'), o('v2')]], ['mkdir', 'out', [o('d')], [o('n')]],
        ['symlink', 'out, relative', ['g', o('f')], ['g', o('n')]], ['symlink', 'out, absolute', [i('g'), o('f')], [i('g'), o('n')]],
        ['symlink', 'in, relative', ['g', i('f')], ['g', i('n')]], ['symlink', 'in, absolute', [i('g'), i('f')], [i('g'), i('n')]]];
      const ops = [].concat(...pairs.map(([op, , there, not]) => [[op, there], [op, not]]));
      const labels = [].concat(...pairs.map(([op, on]) => [`${op} ${on}, there`, `${op} ${on}, not there`]));
      const out = underPermission(grants, {mode, ns, ops});
      assert.deepStrictEqual({answers: out.answers.map((a, n) => `${labels[n]} ${a}`), uncaught: out.uncaught},
        {answers: labels.map((l) => `${l} ${l.startsWith('symlink') ? 'EPERM' : 'ENOENT'}`), uncaught: 0}, mode);
      assert.deepStrictEqual(listing(at), before, mode);
    }
  });

  // On a declared folder not granted, rw or read-only, every call answers a
  // name not there as it answers one there, and reports the same: each name
  // there swapped for one not there; each name not there made present, in
  // the folder and in the granted one; the folder itself not there, a file,
  // or a link to a protected folder or to a granted one. Calls on the folder
  // itself too. mkdtemp takes a prefix, which has no name to be there.
  for (const mode of ['enforce', 'audit']) {
    it(`a declared folder not granted, rw and read-only: every call answers a name not there as one there, ${mode}`, function() {
      // (six children under --permission for each folder, each bounded at 25 s)
      this.timeout(12 * 25000);
      const there = ['f', 'l', 'd'];
      const notThere = ['n', 'w', 'v2', 'c1', 'k1', 'k3', 'v4', 'c3', 's'];
      const onRoot = (at, kind) => [['access', [at(kind)]], ['exists', [at(kind)]], ['stat', [at(kind)]], ['lstat', [at(kind)]],
        ['realpath', [at(kind)]], ['readdir', [at(kind)]], ['statfs', [at(kind)]], ['mkdir', [at(kind)]], ['rmdir', [at(kind)]],
        ['rm', [at(kind)]], ['open', [at(kind), 'r']], ['rename', [at(kind), `${at(kind)}x`]], ['rename', [at(kind), at('in', 'z')]],
        ['symlink', ['f', at(kind)]], ['writeFile', [at(kind), 'x']]];
      for (const kind of ['out', 'outr']) {
        const want = kind === 'out' ? OUT : OUTR(readOnlyAnswer(mode));
        // (each folder's names, or the code its listing gets: a folder here may
        // be missing or a file)
        const names = (at) => ['in', 'out', 'outr', 'else'].map((d) => {
          try { return `${d}: ${fs.readdirSync(at(d)).sort().join(' ')}`; } catch (e) { return `${d}: ${e.code}`; }
        });
        // (the answers, and the reports with the fixture's own folder taken out
        // and a name's twin named as the name: a report names the path called)
        const twin = new RegExp(`/${kind}/(${there.join('|')})2$`);
        const run = (prep, name = (at) => at) => {
          const {at, ns, grants} = fixture();
          prep(at);
          const before = names(at);
          const ops = calls(name(at), kind).concat(onRoot(at, kind));
          const out = underPermission(grants, {mode, ns, ops});
          assert.deepStrictEqual(names(at), before, `${mode} ${kind}: nothing changes`);
          return {answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), reports: out.reports.map((r) => r.split(base).join('<base>').replace(twin, `/${kind}/$1`)),
            uncaught: out.uncaught};
        };
        const asIs = run(() => {});
        assert.deepStrictEqual(asIs.answers.slice(0, want.length), want, `${mode} ${kind}`);
        assert.strictEqual(asIs.uncaught, 0, `${mode} ${kind}`);
        const cases = {
          'names not there': [() => {}, (at) => (d, n) => ((d === kind && there.includes(n)) ? at(d, `${n}2`) : at(d, n))],
          'names made present': [(at) => {
            for (const n of notThere) fs.writeFileSync(at(kind, n), 'x');
            fs.mkdirSync(at(kind, 'm'));
            for (const n of ['v3', 'c2', 'k2']) fs.writeFileSync(at('in', n), 'x');
          }],
          'the folder not there': [(at) => fs.rmSync(at(kind), {recursive: true})],
          'the folder a file': [(at) => { fs.rmSync(at(kind), {recursive: true}); fs.writeFileSync(at(kind), 'x'); }],
          'the folder a link to a protected folder': [(at) => { fs.rmSync(at(kind), {recursive: true}); fs.symlinkSync(at('store'), at(kind)); }],
          'the folder a link to a granted folder': [(at) => { fs.rmSync(at(kind), {recursive: true}); fs.symlinkSync(at('in'), at(kind)); }]
        };
        for (const [label, [prep, name]] of Object.entries(cases)) {
          const got = run(prep, name);
          assert.deepStrictEqual(got, asIs, `${mode} ${kind}, ${label}`);
        }
      }
    });
  }

  // A symlink refused for want of the whole file system answers as the
  // broker's own refusal of one, the target as its path and the link as its
  // dest; a mkdtemp refused names the module's prefix as given.
  it('a refused symlink answers as the broker refuses one, and a refused mkdtemp names the prefix, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const rel = (a) => a.split(base).join('<base>');
      const ops = [['symlink', ['g', at('in', 's1')]], ['symlink', [at('in', 'g'), at('in', 's2')]], ['symlink', ['f', at('out', 's3')]],
        ['mkdtemp', [at('out', 't-')]], ['mkdtemp', [at('else', 't-')]]];
      const out = underPermission(grants, {mode, ns, ops, fields: true});
      assert.deepStrictEqual({answers: out.answers.map(rel), uncaught: out.uncaught}, {answers: ['EPERM symlink g <base>/in/s1', 'EPERM symlink <base>/in/g <base>/in/s2',
        'EPERM symlink f <base>/out/s3', 'ENOENT mkdtemp <base>/out/t- ', `${mode === 'enforce' ? 'ENOENT' : 'EACCES'} mkdtemp <base>/else/t- `], uncaught: 0}, mode);
    }
  });

  // Node's own refusal, not one checked-fs made, answers by the same rule:
  // a write on a path whose read is granted, the read-only answer; any
  // other path, ENOENT; a symlink, EPERM; any other error stays itself.
  it('rewrite answers Node\'s own refusal as checked-fs\'s: the read-only answer where the read is granted, else ENOENT, symlink EPERM', () => {
    const {at, grants} = fixture();
    const denied = (permission, resource) => ({code: 'ERR_ACCESS_DENIED', permission, resource});
    const cases = [[denied('FileSystemWrite', at('in', 'g')), 'open', true], [denied('FileSystemWrite', at('mod')), 'mkdir', true],
      [denied('FileSystemWrite', at('mod')), 'mkdir', false], [denied('FileSystemWrite', at('out', 'f')), 'unlink', true],
      [denied('FileSystemRead', at('out', 'f')), 'stat', true], [denied('FileSystemWrite', ''), 'mkdir', true], [{code: 'ERR_ACCESS_DENIED'}, 'stat', true],
      [denied('', ''), 'symlink', false], [{code: 'EEXIST', errno: -17}, 'mkdir', true]].concat(process.platform === 'win32' ? [[denied('FileSystemWrite', `\\\\?\\${at('in', 'g')}`), 'open', true], [denied('FileSystemWrite', `\\\\?\\${at('out', 'f')}`), 'unlink', true]] : []);
    const out = underPermission(grants, {rewrite: cases});
    const {unprefixed} = require(path.join(ROOT, 'lib', 'fs-broker', 'checked-fs'));
    assert.deepStrictEqual(['\\\\?\\UNC\\srv\\s\\x', '\\\\?\\unc\\srv\\s\\x', '\\\\?\\C:\\x', 'C:\\x', '/a'].map(unprefixed),
      ['\\\\srv\\s\\x', '\\\\srv\\s\\x', 'C:\\x', 'C:\\x', '/a']);
    assert.deepStrictEqual({rewritten: out.rewritten, uncaught: out.uncaught}, {rewritten: ['EROFS open /v', 'EROFS mkdir /v', 'EACCES mkdir /v', 'ENOENT unlink /v',
      'ENOENT stat /v', 'ENOENT mkdir /v', 'ENOENT stat /v', 'EPERM symlink /v', 'EEXIST mkdir /v'].concat(process.platform === 'win32' ? ['EROFS open /v', 'ENOENT unlink /v'] : []), uncaught: 0});
  });

  // Only checked-fs and the worker's patch load fs/promises in
  // lib/fs-broker, and every call made through checked-fs is one it wraps
  // (read from the files' text: a name it doesn't wrap would be a TypeError
  // at run time)
  it('only checked-fs and the worker\'s patch load fs/promises in lib/fs-broker, and every call through checked-fs is one it wraps', () => {
    const dir = path.join(ROOT, 'lib', 'fs-broker');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
    const code = (f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const RAW = /require\(\s*['"](?:node:)?fs\/promises['"]\s*\)|require\(\s*['"](?:node:)?fs['"]\s*\)\.promises|\bfs\.promises\.\w+\s*\(|promisify\(/;
    assert.deepStrictEqual(files.filter((f) => RAW.test(code(f))), ['checked-fs.js', 'patch.js']);
    const wrapped = new Set(Object.keys(require(path.join(dir, 'checked-fs'))));
    const used = [];
    const binders = [];
    for (const f of files) {
      const text = code(f);
      for (const [, name] of text.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]\.\/checked-fs['"]\s*\)/g)) {
        binders.push(f);
        for (const [, prop] of text.matchAll(new RegExp(`\\b${name}\\.(\\w+)`, 'g'))) used.push(`${f} ${prop}`);
      }
    }
    assert.deepStrictEqual(binders, ['broker.js', 'denied.js', 'errors.js', 'index.js', 'namespace.js', 'spawn-walk.js']);
    assert.ok(used.length >= 20, used.join('\n'));
    assert.deepStrictEqual(used.filter((u) => !wrapped.has(u.split(' ')[1])), []);
  });

  // An undeclared name, a denied file, a link in a folder leading out of
  // it: the same answers on every Node.
  it('an undeclared name, a denied file and a link leading out answer the same on every Node, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      const ops = [['stat', [at('else', 'x')]], ['open', [at('else', 'x'), 'r']], ['readdir', [at('else')]], ['mkdir', [at('else', 'm')]],
        ['stat', [at('in', 'secret')]], ['open', [at('in', 'secret'), 'r']],
        ['stat', [at('in', 'away')]], ['open', [at('in', 'away'), 'r']], ['readlink', [at('in', 'away')]], ['lstat', [at('in', 'away')]]];
      const out = underPermission(grants, {mode, ns, ops, brokerDenied: [at('in', 'secret')]});
      assert.deepStrictEqual({answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), uncaught: out.uncaught}, {answers: (mode === 'enforce' ? ['stat ENOENT', 'open ENOENT', 'readdir ENOENT', 'mkdir ENOENT'] :
        ['stat ENOENT', 'open ENOENT', 'readdir ENOENT', 'mkdir EACCES']).concat(['stat EACCES', 'open EACCES',
        'stat ENOENT', 'open ENOENT', 'readlink ok', 'lstat ok']), uncaught: 0}, mode);
    }
  });

  // Under audit, an undeclared path outside the grants, in no denied set or
  // protected tree: lstat, realpath, readlink and stat answer ENOENT, a
  // missing name as one that is there, and nothing is read.
  it('audit: an undeclared path outside the grants answers lstat, realpath, readlink and stat ENOENT, there or not', () => {
    const {at, ns, grants} = fixture();
    fs.symlinkSync('x', at('else', 'lnk'));
    const ops = [['lstat', [at('else', 'x')]], ['realpath', [at('else', 'x')]], ['readlink', [at('else', 'lnk')]], ['stat', [at('else', 'x')]],
      ['lstat', [at('else', 'lnk')]], ['realpath', [at('else', 'lnk')]], ['stat', [at('else', 'lnk')]],
      ['lstat', [at('else', 'nope')]], ['realpath', [at('else', 'nope')]], ['readlink', [at('else', 'nope')]], ['stat', [at('else', 'nope')]]];
    const out = underPermission(grants, {mode: 'audit', ns, ops});
    const answers = out.answers.map((a, i) => `${ops[i][0]} ${ops[i][1][0].slice(base.length + 1)} ${a}`);
    assert.deepStrictEqual({answers, reports: out.reports.map((r) => r.split(base).join('<base>')), uncaught: out.uncaught},
      {answers: ops.map(([op, [p]]) => `${op} ${p.slice(base.length + 1)} ENOENT`),
        reports: ['outside <base>/else/x', 'outside <base>/else/lnk', 'outside <base>/else/nope'], uncaught: 0});
  });

  // A grant given by a name through a link, and a declared folder given by
  // a name through a link to a granted one: as Node's own check takes the
  // path (as given, from the working directory, not resolved), answered as
  // outside the grants.
  it('a grant or a declared folder named through a link answers as outside the grants, enforce and audit', () => {
    for (const mode of ['enforce', 'audit']) {
      const {at, ns, grants} = fixture();
      fs.mkdirSync(at('gr'));
      fs.writeFileSync(at('gr', 'f'), 'x');
      fs.symlinkSync(at('gr'), at('glink'));
      fs.symlinkSync(at('in'), at('dlink'));
      ns.declared.push({path: at('glink'), access: 'rw'}, {path: at('dlink'), access: 'rw'});
      grants.read.push(at('glink'));
      grants.write.push(at('glink'));
      const ops = [['stat', [at('glink', 'f')]], ['open', [at('glink', 'f'), 'r']], ['readdir', [at('glink')]], ['mkdir', [at('glink', 'm')]],
        ['stat', [at('dlink', 'f')]], ['open', [at('dlink', 'f'), 'r']], ['readdir', [at('dlink', 'd')]], ['mkdir', [at('dlink', 'm')]]];
      const out = underPermission(grants, {mode, ns, ops});
      assert.deepStrictEqual({answers: out.answers.map((a, i) => `${ops[i][0]} ${a}`), uncaught: out.uncaught}, {answers: ['stat ENOENT', 'open ENOENT', 'readdir ENOENT', mode === 'enforce' ? 'mkdir ENOENT' : 'mkdir EACCES',
        'stat ENOENT', 'open ENOENT', 'readdir ENOENT', 'mkdir ENOENT'], uncaught: 0}, mode);
    }
  });

  it('a denied set holding a path outside the grants refreshes with no uncaught error', () => {
    const {at, grants} = fixture();
    const out = underPermission(grants, {refresh: [at('out', 'secret')]});
    assert.deepStrictEqual({denied: out.denied, uncaught: out.uncaught}, {denied: {refreshes: ['ok', 'ok'], matches: 'true'}, uncaught: 0});
  });

  // checked-fs itself: a refused path answers Node's refusal (code,
  // permission, resource) with nothing done; two paths are each checked,
  // either refused; symlink is refused unless the whole file system is
  // granted, as on 24.21; a path given as bytes or as an object Node takes
  // for a URL is checked as the path it names, anything else left to Node's
  // own validation; an allowed path goes through.
  it('checked-fs refuses a path the model refuses, either of two, as Node does, and passes one it allows', () => {
    const {at, grants} = fixture();
    const o = (n) => at('out', n);
    const i = (n) => at('in', n);
    const before = listing(at);
    const direct = [['stat', [o('f')]], ['lstat', [o('f')]], ['realpath', [o('f')]], ['access', [o('f')]], ['readdir', [o('d')]], ['opendir', [o('d')]],
      ['mkdir', [o('m')]], ['unlink', [o('f')]], ['rm', [o('f')]], ['truncate', [o('f')]],
      ['rename', [o('f'), i('x1')]], ['rename', [i('g'), o('x2')]], ['link', [o('f'), i('x3')]], ['link', [i('g'), o('x4')]],
      ['copyFile', [o('f'), i('x5')]], ['copyFile', [i('g'), o('x6')]], ['symlink', [o('f'), i('x7')]], ['symlink', [i('g'), o('x8')]],
      ['symlink', [i('g'), i('x11')]], ['symlink', ['g', i('x12')]],
      ['open', [o('f'), 'r']], ['open', [o('f'), 'a']], ['open', [o('f'), fs.constants.O_WRONLY]], ['open', [o('f'), fs.constants.O_RDONLY | fs.constants.O_CREAT]],
      ['stat', [{url: o('f')}]], ['stat', [{buffer: o('f')}]], ['stat', [{bytes: o('f')}]], ['stat', [{urlish: o('f')}]], ['stat', [{number: 7}]], ['identStat', [o('f')]],
      ['stat', [i('g')]], ['open', [i('g'), 'r+']], ['copyFile', [i('g'), i('x9')]], ['rename', [i('x9'), i('x10')]], ['stat', [{url: i('g')}]],
      ['stat', [{bytes: i('g')}]], ['stat', [{urlish: i('g')}]], ['identStat', [i('g')]]];
    const out = underPermission(grants, {direct});
    const R = (p) => `ERR_ACCESS_DENIED FileSystemRead ${p}`;
    const W = (p) => `ERR_ACCESS_DENIED FileSystemWrite ${p}`;
    // (symlink: Node 24.21's answer, its permission and resource empty)
    const S = 'ERR_ACCESS_DENIED  ';
    assert.deepStrictEqual({direct: out.direct, uncaught: out.uncaught}, {direct: [R(o('f')), R(o('f')), R(o('f')), R(o('f')), R(o('d')), R(o('d')),
      W(o('m')), W(o('f')), R(o('f')), R(o('f')),
      R(o('f')), W(o('x2')), R(o('f')), W(o('x4')),
      R(o('f')), W(o('x6')), S, S,
      S, S,
      R(o('f')), W(o('f')), W(o('f')), R(o('f')),
      R(o('f')), R(o('f')), R(o('f')), R(o('f')), 'ERR_INVALID_ARG_TYPE', R(o('f')),
      'ok', 'ok', 'ok', 'ok', 'ok',
      'ok', 'ok', 'ok'], uncaught: 0});
    assert.deepStrictEqual(listing(at), before.map((l) => (l.startsWith('in: ') ? `in: ${  fs.readdirSync(at('in')).sort().join(' ')}` : l)));
    assert.deepStrictEqual(fs.readdirSync(at('in')).filter((n) => /^x/.test(n)), ['x10']);
  });

  // The server itself, --hardened: a module declaring such a folder starts
  // and is served; its calls there answer as above, the server logs no
  // uncaught error, and a call in /data after them goes through.
  whenHardened(describe)('--hardened: a module that declares such a folder', () => {
    let server = null;
    afterEach(() => { stopServer(server); server = null; });
    const PORT = testPort(9770);
    const call = (action, input) => mcpCall(PORT, 'k', `deny_probe_probeservice_${action}`, input).then(toolOutput);

    ['enforce', 'audit'].forEach((mode) => {
      it(`${mode}: it starts, its calls in the folder get the broker's answer, and nothing is logged uncaught`, async () => {
        makeBase();
        const at = (...p) => path.join(base, ...p);
        const fixture = at('modules', 'deny-probe');
        fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'deny-probe'), fixture, {recursive: true});
        const pkg = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'));
        pkg.countinghouse.permissions = {fs: [{path: at('outside'), access: 'rw'}]};
        fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
        fs.mkdirSync(at('outside'));
        fs.writeFileSync(at('outside', 'f'), 'x');
        // (under enforce a declaration is granted only by the operator's policy)
        fs.writeFileSync(at('policy.json'), JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
        server = await startServer(PORT, ['--workerThread', '--hardened', '--debug', '--debugKey', 'k', '--moduleSandbox', mode,
          '--modulePath', at('modules'), '--moduleDataPath', at('store'), '--modulePolicy', at('policy.json'), '--loadModule', fixture]);
        const got = {
          read: await call('read', {path: at('outside', 'f')}),
          list: await call('list', {path: at('outside')}),
          write: await call('write', {path: at('outside', 'w'), content: 'x'}),
          mkdir: await call('mkdir', {path: at('outside', 'm')}),
          remove: await call('remove', {path: at('outside', 'f')}),
          rename: await call('rename', {from: at('outside', 'f'), to: at('outside', 'g')}),
          data: await call('write', {path: '/data/x', content: 'x'})
        };
        // (the process started, which relaunched the server, and its one child,
        // which serves under --permission: told apart by their arguments, and
        // both still running)
        const procs = processes();
        const permission = / --(?:experimental-)?permission(?: |$)/;
        const output = server.output;
        const parent = procs.filter((m) => Number(m[1]) === server.pid);
        const child = procs.filter((m) => Number(m[2]) === server.pid && /framework\.js/.test(m[3]));
        assert.deepStrictEqual({parent: parent.map((m) => permission.test(m[3])), child: child.map((m) => permission.test(m[3]))},
          {parent: [false], child: [true]}, output.slice(-3000));
        // (every answer, the call in /data last, comes from the child: the
        // only process serving the port)
        const refused = {code: 'ENOENT', ok: false};
        assert.deepStrictEqual(got, {read: {code: 'ENOENT', content: null}, list: {code: 'ENOENT', names: null}, write: {code: 'ENOENT', ok: false},
          mkdir: refused, remove: refused, rename: refused, data: {code: null, ok: true}}, output.slice(-3000));
        assert.strictEqual(server.exitCode, null, output.slice(-3000));
        // (the two share one output, the child's inherited from the parent; an
        // uncaught error is logged as "Error: " and its stack, and only the
        // child, under --permission, can be refused a path)
        assert.deepStrictEqual(output.split('\n').filter((l) => /^Error: |could not start|uncaught|Access to this API has been restricted|ERR_ACCESS_DENIED|incompatible receiver/i.test(l)), [], output.slice(-3000));
        assert.deepStrictEqual(fs.readdirSync(at('outside')), ['f']);
      });
    });
  });
});
