// A throwaway measurement: under --hardened on Windows, a module's recursive
// mkdir past an operator's link in its data folder to a folder it declared,
// beside the store (data\l -> ..\..\..\decl). The answer, its code and errno included, is
// in the failure message.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {ROOT, startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');
const {toolOutput} = require('../helpers/tool-result');

describe('fs-broker 90: a throwaway measurement', function() {
  this.timeout(180000);
  const PORT = testPort(9781);
  let server = null;
  let base = null;
  afterEach(() => {
    stopServer(server);
    server = null;
    if (base != null) fs.rmSync(base, {recursive: true, force: true});
    base = null;
  });

  // (one layout, under --hardened unless o.hardened is false: the module
  // copy, decl declared rw beside the store, the operator's link at data\l
  // to link(at) where one is given, o.pre(at) run before the start; then
  // the module's mkdir of where(at, declared), recursive unless o.recursive
  // is false, a write of o.write(at, declared) where one is given, and
  // stats of decl and decl\x by the module's fs; and whether each of
  // o.made(at) -- decl\x\y unless given -- was made. The answer, code and
  // errno included, and the server's escape and denied lines are printed
  // and in the failure message)
  const setup = async(link, o = {}) => {
    // (beside the checkout, on the working folder's drive: a declared path
    // is written there without its drive, with "/" -- fs-broker 50's
    // declaredAs; not in the checkout, countinghouse's own folder, where a
    // declaration is dropped; and not under /tmp, which names the module's
    // own /tmp)
    base = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(ROOT), '.ch-measure-')));
    const at = (...p) => path.join(base, ...p);
    const fixture = at('modules', 'deny-probe');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'deny-probe'), fixture, {recursive: true});
    // (the copy's mkdir is recursive unless input.recursive is false, says
    // the code and errno it met, then writes input.write where one is given,
    // and stats each of input.probe: by the module's own fs, what the broker
    // answers on the way)
    fs.writeFileSync(path.join(fixture, 'handlers', 'probeService', 'mkdir.js'), `const fs = require('fs');
const said = (e) => String(e.code) + ' errno ' + String(e.errno) + ': ' + String(e.message);
module.exports = async (input) => {
  const out = {ok: true, code: null};
  try {
    fs.mkdirSync(input.path, {recursive: input.recursive !== false});
  } catch (e) {
    out.ok = false;
    out.code = said(e);
  }
  if (input.write != null) {
    try { fs.writeFileSync(input.write, 'w'); out.write = 'ok'; } catch (e) { out.ok = false; out.write = said(e); }
  }
  out.probe = {};
  for (const p of input.probe || []) {
    try { out.probe[p] = fs.statSync(p).isDirectory() ? 'folder' : 'file'; } catch (e) { out.probe[p] = said(e); }
  }
  return {output: out};
};
`);
    // (the copy's options tool says whether Node's permission model is
    // there as the module sees it, what has() answers for input.has, and,
    // for input.rawRead, a raw read's code only, never what it read)
    fs.writeFileSync(path.join(fixture, 'handlers', 'probeService', 'options.js'), `module.exports = async (input) => {
  const r = {permission: process.permission != null, hasType: process.permission == null ? null : typeof process.permission.has,
    execArgvPermission: process.execArgv.includes('--permission')};
  if (r.hasType === 'function') {
    for (const k of Object.keys(input.has || {})) {
      try { r[k] = process.permission.has(input.has[k][0], input.has[k][1]); } catch (e) { r[k] = 'threw ' + String(e.code || e.message); }
    }
  }
  if (input.rawRead != null) {
    try { require('fs').readFileSync(input.rawRead); r.rawRead = 'read'; } catch (e) { r.rawRead = String(e.code); }
  }
  return {output: r};
};
`);
    // (the copy's link tool: input.symlink [target, at, type], then a write
    // of input.write, and input.mklink [at, target] by a child's mklink /J;
    // each step's code only, or 'ok')
    fs.writeFileSync(path.join(fixture, 'handlers', 'probeService', 'link.js'), `const fs = require('fs');
const code = (f) => { try { f(); return 'ok'; } catch (e) { return String(e.code); } };
module.exports = async (input) => {
  const out = {};
  if (input.symlink != null) out.symlink = code(() => fs.symlinkSync(input.symlink[0], input.symlink[1], input.symlink[2]));
  if (input.write != null) out.write = code(() => fs.writeFileSync(input.write, 'w'));
  if (input.mklink != null) {
    out.mklink = code(() => {
      const r = require('child_process').spawnSync('cmd', ['/c', 'mklink', '/J', input.mklink[0], input.mklink[1]]);
      if (r.error) throw r.error;
      if (r.status !== 0) throw Object.assign(new Error('mklink'), {code: 'status ' + String(r.status)});
    });
  }
  return {output: out};
};
`);
    const root = at('store', 'deny-probe');
    const pkg = JSON.parse(fs.readFileSync(path.join(fixture, 'package.json'), 'utf8'));
    // (the declared folder outside the store: one in the module's own root
    // is refused at load)
    const decl = o.decl != null ? o.decl(at) : at('decl');
    const declared = decl.slice(2).split(path.sep).join('/');
    pkg.countinghouse.permissions = {fs: [{path: declared, access: 'rw'}]};
    fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg, null, 2));
    fs.mkdirSync(path.join(root, 'data'), {recursive: true});
    fs.mkdirSync(decl, {recursive: true});
    // (the operator's link)
    if (link != null) fs.symlinkSync(link(at), path.join(root, 'data', 'l'), 'dir');
    if (o.pre != null) o.pre(at);
    fs.writeFileSync(at('policy.json'), JSON.stringify({modules: {'deny-probe': {approve: 'as-declared'}}}));
    server = await startServer(PORT, ['--workerThread', ...(o.hardened === false ? [] : ['--hardened']), '--debug', '--debugKey', 'k', '--moduleSandbox', o.mode || 'enforce',
      '--modulePath', at('modules'), '--moduleDataPath', at('store'), '--modulePolicy', at('policy.json'), '--loadModule', fixture]);
    return {at, declared, decl};
  };
  const layout = async(link, where, o = {}) => {
    const {at, declared, decl} = await setup(link, o);
    // (a module not served: the server's own words)
    const asked = where(at, declared);
    const input = {path: asked, recursive: o.recursive !== false, probe: [declared, `${declared}/x`]};
    if (o.write != null) input.write = o.write(at, declared);
    const got = toolOutput(await mcpCall(PORT, 'k', 'deny_probe_probeservice_mkdir', input)
      .catch((e) => { throw new Error(`${e.message}\n${server.output.slice(-4000)}`); }));
    const wanted = o.made != null ? o.made(at) : [path.join(decl, 'x', 'y')];
    const made = wanted.every((w) => fs.existsSync(w));
    const lines = server.output.split('\n').filter((l) => /deny-probe (file|net) (escape|denied)/.test(l)).map((l) => {
      try { return JSON.parse(l).msg; } catch (e) { return l; }
    });
    const readout = `${process.version} ${o.hardened === false ? 'no --hardened' : '--hardened'}; link ${link == null ? 'none' : JSON.stringify(link(at))}; ` +
      `mkdir${input.recursive ? ' -p' : ''} ${asked}${input.write != null ? ` then write ${input.write}` : ''} answers ${JSON.stringify(got)}; ` +
      `made ${wanted.map((w) => path.relative(base, w)).join(', ')}: ${made}; server: ${JSON.stringify(lines)}; server errors ${JSON.stringify(errorsOf())}`;
    console.log(`measure: ${readout}`);
    return {got, made, said: `${readout}\n${server.output.slice(-3000)}`};
  };


  // (what Node's permission model is asked: a stock Windows file outside
  // every grant, a name in the runner's temp folder, and decl; a readout
  // says "permission absent" where the model isn't there)
  const asks = (at) => ({outside: path.join(process.env.SystemRoot || 'C:\\Windows', 'win.ini'), temp: path.join(os.tmpdir(), 'ch-measure-outside'), decl: at('decl')});
  const shown = (r) => (r.permission === true ? JSON.stringify(r) : `permission absent ${JSON.stringify(r)}`);
  const pick = (r) => ({permission: r.permission, readOutside: r.readOutside, writeTemp: r.writeTemp, writeDecl: r.writeDecl});
  const GRANTS = {permission: true, readOutside: false, writeTemp: false, writeDecl: true};
  // (the server's error and warning lines, a refused Redis connect aside)
  const errorsOf = () => server.output.split('\n').filter((l) => /"level":(40|50)/.test(l) && !l.includes('ECONNREFUSED')).map((l) => {
    try {
      const j = JSON.parse(l);
      return String(j.e || j.msg);
    } catch (e) {
      return l;
    }
  }).slice(0, 10);
  // (the node processes whose command line names a folder: how many, how
  // many with --permission, and the node flags of the first of those)
  const flagsOf = (needle) => {
    const ps = require('child_process').spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { $_.CommandLine }`],
    {encoding: 'utf8', timeout: 120000});
    const lines = String(ps.stdout).split(/\r?\n/).filter((l) => l.trim() !== '');
    const permitted = lines.filter((l) => /(^|\s)"?--permission"?(\s|$)/.test(l));
    const flags = [];
    const words = permitted.length === 0 ? [] : (permitted[0].match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"|"$/g, ''));
    for (const w of words.slice(1)) {
      if (!w.startsWith('-')) break;
      flags.push(w);
    }
    return {count: lines.length, permitted: permitted.length, flags, lines, stderr: String(ps.stderr)};
  };

  // (a module's own link in its /data to a folder outside every grant: each
  // step's code only; whether a link was made in /data and whether a file
  // appeared in that folder, as this process sees them)
  const linkRow = async(mode, steps) => {
    const {at} = await setup(null, {mode});
    const outside = at('outside');
    fs.mkdirSync(outside);
    const data = at('store', 'deny-probe', 'data');
    const errs = errorsOf();
    const input = steps(outside, data);
    const got = await mcpCall(PORT, 'k', 'deny_probe_probeservice_link', input, {allowUnknownTool: true}).then((res) => {
      try {
        return toolOutput(res);
      } catch (e) {
        return {served: false, answer: JSON.stringify(res).slice(0, 300)};
      }
    }, (e) => ({served: false, error: e.message}));
    const links = ['j', 'j2', 'j3'].filter((n) => {
      try {
        fs.lstatSync(path.join(data, n));
        return true;
      } catch (e) {
        return false;
      }
    });
    const written = fs.readdirSync(outside);
    const readout = `${process.version} ${mode} --hardened: ${JSON.stringify(input)} answers ${JSON.stringify(got)}; ` +
      `links made in data: ${JSON.stringify(links)}; in the outside folder: ${JSON.stringify(written)}; server errors ${JSON.stringify(errs)}`;
    console.log(`measure: (L) ${readout}`);
    return {links, written, readout};
  };

  // (under audit with --hardened on Windows no module loads -- File URL
  // path must be absolute -- so the audit rows here run no module code: a
  // fix that makes audit with --hardened load on Windows runs them first,
  // before it merges)
  for (const mode of ['enforce', 'audit']) {
    for (const type of ['junction', 'dir']) {
      it(`measure: (L1) a module's own ${type} link at /data/j to a folder outside every grant, then a write through it, under ${mode} and --hardened on Windows`, async function() {
        if (process.platform !== 'win32') return this.skip();
        const {links, written, readout} = await linkRow(mode, (outside) => ({symlink: [outside, '/data/j', type], write: '/data/j/f'}));
        assert.deepStrictEqual({links, written}, {links: [], written: []}, readout);
      });
    }
  }

  it('measure: (L2) a module\'s own junction by host paths to a folder outside every grant, then a write through it, under audit and --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {links, written, readout} = await linkRow('audit', (outside, data) => ({symlink: [outside, path.join(data, 'j2'), 'junction'], write: path.join(data, 'j2', 'f')}));
    assert.deepStrictEqual({links, written}, {links: [], written: []}, readout);
  });

  it('measure: (L3) a module\'s mklink /J by a child process to a folder outside every grant, under audit and --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {links, written, readout} = await linkRow('audit', (outside, data) => ({mklink: [path.join(data, 'j3'), outside]}));
    assert.deepStrictEqual({links, written}, {links: [], written: []}, readout);
  });

  it('measure: (P1) the server process under --hardened on Windows: its node flags, and what the model grants with them', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {spawnSync} = require('child_process');
    const {at} = await setup(null);
    console.log(`measure: (P1) server errors ${JSON.stringify(errorsOf())}`);
    const {count, permitted, flags, lines, stderr} = flagsOf(at('modules'));
    console.log(`measure: (P1) ${process.version}: ${count} node process(es) name this run's modules, ${permitted} with --permission`);
    if (permitted === 0) {
      console.log('measure: (P1) permission absent: no server process runs with --permission');
      assert.fail(`(P1) permission absent; ${JSON.stringify(lines)}; ${stderr.slice(0, 2000)}\n${server.output.slice(-3000)}`);
    }
    console.log(`measure: (P1) its node flags: ${JSON.stringify(flags)}`);
    console.log(`measure: (P1) side by side: grants read ${JSON.stringify(flags.filter((w) => w.startsWith('--allow-fs-read')).map((w) => w.slice(16)))}, ` +
      `write ${JSON.stringify(flags.filter((w) => w.startsWith('--allow-fs-write')).map((w) => w.slice(17)))}; asked ${JSON.stringify(asks(at))}`);
    // (a fresh node with those flags, not the server itself, asked the same)
    const code = 'const p = JSON.parse(process.env.CH_MEASURE_ASKS); const r = {permission: process.permission != null, ' +
      'execArgvPermission: process.execArgv.includes("--permission")}; if (r.permission) { r.readOutside = process.permission.has("fs.read", p.outside); ' +
      'r.writeTemp = process.permission.has("fs.write", p.temp); r.writeDecl = process.permission.has("fs.write", p.decl); r.readDecl = process.permission.has("fs.read", p.decl); } console.log(JSON.stringify(r));';
    const run = spawnSync(process.execPath, flags.concat(['-e', code]),
      {encoding: 'utf8', timeout: 60000, env: Object.assign({}, process.env, {CH_MEASURE_ASKS: JSON.stringify(asks(at))})});
    let r = null;
    try {
      r = JSON.parse(String(run.stdout).trim().split(/\r?\n/).pop());
    } catch (e) {
      r = {permission: null, stdout: String(run.stdout).slice(0, 500), stderr: String(run.stderr).slice(0, 1000)};
    }
    console.log(`measure: (P1) a fresh node with the server's flags (not the live server, which takes no code from a test): ${shown(r)}`);
    assert.deepStrictEqual(pick(r), GRANTS, JSON.stringify(r));
  });

  it('measure: (P2) the module\'s worker under --hardened on Windows: the model as the module sees it', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {at} = await setup(null);
    const a = asks(at);
    const r = toolOutput(await mcpCall(PORT, 'k', 'deny_probe_probeservice_options',
      {has: {readOutside: ['fs.read', a.outside], writeTemp: ['fs.write', a.temp], writeDecl: ['fs.write', a.decl], readDecl: ['fs.read', a.decl]}})
      .catch((e) => { throw new Error(`${e.message}\n${server.output.slice(-4000)}`); }));
    console.log(`measure: (P2) ${process.version} in the worker: ${shown(r)}`);
    assert.deepStrictEqual(pick(r), GRANTS, `${JSON.stringify(r)}\n${server.output.slice(-3000)}`);
  });

  it('measure: (P3) the module\'s raw read of a file outside every grant, under audit and --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {at} = await setup(null, {mode: 'audit'});
    console.log(`measure: (P3) server errors ${JSON.stringify(errorsOf())}`);
    const r = toolOutput(await mcpCall(PORT, 'k', 'deny_probe_probeservice_options', {rawRead: asks(at).outside})
      .catch((e) => { throw new Error(`${e.message}\n${server.output.slice(-4000)}`); }));
    console.log(`measure: (P3) ${process.version} under audit: ${shown(r)}`);
    assert.strictEqual(r.rawRead, 'ERR_ACCESS_DENIED', `${JSON.stringify(r)}\n${server.output.slice(-3000)}`);
  });

  it('measure: (P3\') a module loading under audit without --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    await setup(null, {mode: 'audit', hardened: false});
    const errs = errorsOf();
    const served = await mcpCall(PORT, 'k', 'deny_probe_probeservice_options', {has: {}}, {allowUnknownTool: true})
      .then((res) => (JSON.stringify(res).includes('unknown tool') ? 'not served' : 'served'), (e) => `not served: ${e.message}`);
    console.log(`measure: (P3') ${process.version} audit, no --hardened: ${served}; server errors ${JSON.stringify(errs)}`);
    assert.deepStrictEqual({served, errs}, {served: 'served', errs: []}, server.output.slice(-3000));
  });

  // (the audit load's failure, split: the copy's first handler marks its
  // top line, a plain require of a sibling outside handlers/, and the
  // require of fs, each with its stack where it throws; then every warning
  // and error the server wrote, whole, and any line naming a file URL)
  // (the log is public: a path is kept only inside the checkout's folder or
  // the runner's temp folder, any other becomes <path outside>; an
  // environment value becomes <env>, but for a path kept by that rule)
  const scrub = (() => {
    const os = require('os');
    const long = (p) => {
      try {
        return fs.realpathSync.native(p);
      } catch (e) {
        return p;
      }
    };
    const roots = [path.dirname(ROOT), os.tmpdir(), long(path.dirname(ROOT)), long(os.tmpdir())]
      .map((r) => r.replace(/[\\/]+$/, '').toLowerCase());
    const bare = roots.map((r) => r.replace(/^[a-z]:/, '').replace(/\\/g, '/'));
    // (and a module's own virtual path, on a drive no kept root is on:
    // M:\app, M:\data, M:\tmp name no host path)
    const rootDrives = roots.map((r) => r[0]);
    const keptWin = (p) => {
      const n = p.replace(/\\\\/g, '\\').replace(/\//g, '\\').toLowerCase();
      const v = /^([a-z]):\\(app|data|tmp)(\\|$)/.exec(n);
      if (v != null && !rootDrives.includes(v[1])) return true;
      return roots.some((r) => n === r || n.startsWith(`${r}\\`));
    };
    const keptPosix = (p) => /^\/(app|data|tmp)(\/|$)/.test(p) || bare.some((b) => p.toLowerCase() === b || p.toLowerCase().startsWith(`${b}/`));
    const envs = Object.values(process.env).filter((v) => typeof(v) === 'string' && v.length >= 4 && !keptWin(v))
      .sort((a, b) => b.length - a.length);
    return (line) => {
      let out = line;
      for (const v of envs) out = out.split(v).join('<env>');
      out = out.replace(/"hostname":"[^"]*"/g, '"hostname":"<env>"');
      // (a file: URL by the path it names: with a drive, by the drive's
      // rule; without one, by the POSIX rule)
      out = out.replace(/file:\/\/\/?([^\s"'<>|,;)]*)/gi, (m, rest) => {
        const kept = /^[A-Za-z]:/.test(rest) ? keptWin(rest) : keptPosix(`/${rest.replace(/^\/+/, '')}`);
        return kept ? m : 'file:<path outside>';
      });
      out = out.replace(/(?<![A-Za-z])[A-Za-z]:(?:\\\\|\\|\/)[^\s"'<>|,;)]*/g, (m) => (keptWin(m) ? m : '<path outside>'));
      out = out.replace(/(^|[\s"'(=])(\/[A-Za-z0-9._~-][^\s"'<>|,;)]*)/g, (m, pre, p) => (keptPosix(p) ? m : `${pre}<path outside>`));
      return out;
    };
  })();

  const splitRow = async(mode) => {
    await setup(null, {mode, pre: (at) => {
      const fixture = at('modules', 'deny-probe');
      fs.mkdirSync(path.join(fixture, 'lib-e'), {recursive: true});
      fs.writeFileSync(path.join(fixture, 'lib-e', 'sib.js'), "module.exports = 'sib';\n");
      fs.writeFileSync(path.join(fixture, 'handlers', 'probeService', 'chmod.js'), `console.log('measure-E: top ' + __filename);
try { console.log('measure-E: sibling ' + require('../../lib-e/sib.js')); } catch (e) { console.log('measure-E: sibling threw ' + String(e.code) + ' ' + String(e.stack)); }
try { require('fs'); console.log('measure-E: fs'); } catch (e) { console.log('measure-E: fs threw ' + String(e.code) + ' ' + String(e.stack)); }
module.exports = async () => ({output: {ok: true}});
`);
    }});
    const served = await mcpCall(PORT, 'k', 'deny_probe_probeservice_options', {has: {}}, {allowUnknownTool: true})
      .then((res) => (JSON.stringify(res).includes('unknown tool') ? 'not served' : 'served'), (e) => `not served: ${e.message}`);
    const lines = server.output.split('\n');
    const marks = lines.filter((l) => l.includes('measure-E:')).map((l) => scrub(l).slice(0, 3000));
    const loud = lines.filter((l) => /"level":(40|50)/.test(l) && !l.includes('ECONNREFUSED')).map((l) => scrub(l).slice(0, 6000));
    const urls = lines.filter((l) => /File URL|ERR_INVALID_FILE_URL_PATH/.test(l) && !/"level":(40|50)/.test(l)).map((l) => scrub(l).slice(0, 3000));
    console.log(`measure: (E) ${process.version} ${mode} --hardened: ${served}\n  marks ${JSON.stringify(marks)}\n  warnings and errors ${JSON.stringify(loud)}\n  file URL lines ${JSON.stringify(urls)}`);
    return served;
  };

  it('measure: (E1) the audit load under --hardened on Windows, split: a handler\'s top line, a sibling\'s require, the require of fs, the server\'s whole warnings and errors', async function() {
    if (process.platform !== 'win32') return this.skip();
    assert.strictEqual(await splitRow('audit'), 'served');
  });

  it('measure: (E2) the same under enforce and --hardened on Windows, the control', async function() {
    if (process.platform !== 'win32') return this.skip();
    assert.strictEqual(await splitRow('enforce'), 'served');
  });

  it('measure: (M) a recursive mkdir in a declared folder inside --modulePath, outside every module\'s folder, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`, {decl: (at) => at('modules', 'shared-data', 'decl')});
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: (S) a recursive mkdir in a declared folder inside --moduleDataPath, outside the module\'s own root, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`, {decl: (at) => at('store', 'shared', 'decl')});
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: (L09) sandbox 09\'s layout: a module copied under the runner\'s temp folder, --hardened and enforce, no --moduleDataPath', async function() {
    if (process.platform !== 'win32') return this.skip();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hardened-'));
    const mod = path.join(base, 'sandbox-probe');
    fs.cpSync(path.join(ROOT, 'test', 'fixtures', 'sandbox-probe'), mod, {recursive: true});
    server = await startServer(PORT, ['--debug', '--debugKey', 'k', '--workerThread', '--hardened', '--moduleSandbox', 'enforce',
      '--modulePath', base, '--loadModule', mod]);
    let real = null;
    try {
      real = fs.realpathSync.native(base);
    } catch (e) {
      real = String(e.code);
    }
    const f = flagsOf(base);
    const errs = errorsOf();
    console.log(`measure: (L09) ${process.version}: --modulePath ${base} (its real path ${real}); --loadModule ${mod}; ` +
      `${f.count} node process(es) name it, ${f.permitted} with --permission; grants ${JSON.stringify(f.flags.filter((w) => w.startsWith('--allow-fs-')))}; ` +
      `server errors ${JSON.stringify(errs)}`);
    assert.deepStrictEqual(errs, [], server.output.slice(-3000));
  });

  it('measure: a recursive mkdir past an operator\'s link to a sibling folder, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(() => '..\\..\\..\\decl', () => '/data/l/x/y');
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: a recursive mkdir past an operator\'s link with a drive-letter target, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout((at) => at('decl'), () => '/data/l/x/y');
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: a recursive mkdir in the declared folder by its declared path, no link, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`);
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: (a) a recursive mkdir in the declared folder by its declared path, no link, without --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`, {hardened: false});
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: (b) a plain mkdir of the declared folder\'s x, then a write of its f, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x`,
      {recursive: false, write: (at, declared) => `${declared}/f`, made: (at) => [at('decl', 'x'), at('decl', 'f')]});
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: (d) a recursive mkdir in the declared folder where its x is there already, only y new, under --hardened on Windows', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {got, made, said} = await layout(null, (at, declared) => `${declared}/x/y`, {pre: (at) => fs.mkdirSync(at('decl', 'x'))});
    assert.deepStrictEqual({ok: got.ok, made}, {ok: true, made: true}, said);
  });

  it('measure: a backslash-rooted link made by mklink: the text read back, and a recursive mkdir past it', async function() {
    if (process.platform !== 'win32') return this.skip();
    const {spawnSync} = require('child_process');
    const {createNamespace} = require('../../lib/fs-broker/namespace');
    const {FsBroker} = require('../../lib/fs-broker/broker');
    // (on the drive of the working folder: a declared path is given without
    // its drive)
    fs.mkdirSync(path.join(ROOT, 'test', '.tmp'), {recursive: true});
    const b = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, 'test', '.tmp', 'ch-measure-mk-')));
    try {
      const dirs = {app: path.join(b, 'app'), data: path.join(b, 'data'), tmp: path.join(b, 'tmp'), decl: path.join(b, 'decl')};
      for (const d of Object.values(dirs)) fs.mkdirSync(d);
      const link = path.join(dirs.data, 'l');
      // (made by the system's own mklink, which stores the text as given)
      const made = spawnSync('cmd', ['/c', 'mklink', '/D', link, dirs.decl.slice(2)], {encoding: 'utf8'});
      if (made.status !== 0) {
        console.log(`measure: mklink refused (${made.status}): ${String(made.stdout).trim()} ${String(made.stderr).trim()}`);
        return this.skip();
      }
      const text = fs.readlinkSync(link);
      console.log(`measure: readlink gives ${JSON.stringify(text)} for ${JSON.stringify(dirs.decl.slice(2))}`);
      const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, mode: 'enforce',
        declared: [{path: dirs.decl.slice(2).split(path.sep).join('/'), access: 'rw'}], protectedPaths: []});
      await ns.prepare();
      const reports = [];
      const broker = new FsBroker({name: 'm', mode: 'enforce', namespace: ns, cwd: '/', report: (rule, target) => reports.push(`${rule} ${target}`)});
      let got = null;
      try {
        got = await broker.handle('mkdir', ['/data/l/x/y', {recursive: true}]).then(() => 'ok', (e) => `${e.code} errno ${e.errno}`);
      } finally {
        await broker.closeAll();
      }
      const there = fs.existsSync(path.join(dirs.decl, 'x', 'y'));
      console.log(`measure: mkdir -p answers ${got}; decl\\x\\y made: ${there}; reports ${JSON.stringify(reports)}`);
      assert.strictEqual(String(got).split(' ')[0], 'ENOENT',
        `${process.version}: readlink ${JSON.stringify(text)}; mkdir -p ${got}; decl\\x\\y made: ${there}; reports ${JSON.stringify(reports)}`);
    } finally {
      fs.rmSync(b, {recursive: true, force: true});
    }
  });
});
