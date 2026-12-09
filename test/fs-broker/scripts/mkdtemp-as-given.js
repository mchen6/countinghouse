// mkdtemp's answer, as Node's own (fs-broker 36): the prefix as the module
// gave it -- relative or absolute, its "." and ".." and a doubled "/" kept, a
// Buffer's text, a URL's path -- with the six characters made, in every form;
// and the folder made where that prefix names it. Run patched (cwd /data)
// and plain; a plain worker can't change its cwd, so the relative prefixes
// run patched only (extra.relative).
const path = require('path');
const url = require('url');

module.exports = async (fs, root, ctx) => {
  const fsp = require('fs/promises');
  const relative = ctx.extra.relative === true;
  fs.mkdirSync(`${root}/sub`);
  // (a path in the answers, in the same terms for both runs)
  const shown = (s) => (s.startsWith(root) ? `<root>${s.slice(root.length)}` : s);
  // (the made folder there, at the place the answer names, read from the
  // folder holding it)
  const madeAt = (a) => {
    const where = path.posix.resolve(relative ? '/data' : root, a);
    return fs.statSync(a).isDirectory() && fs.readdirSync(path.posix.dirname(where)).includes(path.posix.basename(where));
  };
  // (an answer as the prefix it ends with and its six made characters)
  const row = (given, a) => {
    const text = Buffer.isBuffer(a) ? a.toString() : a;
    const made = /[A-Za-z0-9]{6}$/.test(text) ? 'XXXXXX' : '(not six made characters)';
    return [shown(String(given)), Buffer.isBuffer(a) ? 'buffer' : typeof(a), shown(text.slice(0, -6)) + made, madeAt(text)];
  };
  const prefixes = relative ? ['job-', './job-', 'sub/job-', 'sub/../job-', 'sub/', './']
    : [`${root}/job-`, `${root}/./job-`, `${root}//job-`, `${root}/sub/../job-`, `${root}/sub/`];
  const out = [];
  for (const prefix of prefixes) {
    out.push(['sync', ...row(prefix, fs.mkdtempSync(prefix))]);
    out.push(['promise', ...row(prefix, await fsp.mkdtemp(prefix))]);
    out.push(['callback', ...row(prefix, await new Promise((resolve, reject) => fs.mkdtemp(prefix, (e, r) => (e ? reject(e) : resolve(r)))))]);
  }
  // (a Buffer's text; the encoding asked; a URL's path)
  const asBytes = Buffer.from(relative ? './b-' : `${root}/./b-`);
  out.push(['buffer prefix', ...row(asBytes, fs.mkdtempSync(asBytes))]);
  const enc = relative ? 'e-' : `${root}/e-`;
  out.push(['encoding buffer', ...row(enc, fs.mkdtempSync(enc, {encoding: 'buffer'}))]);
  const u = url.pathToFileURL(`${root}/u -`);
  out.push(['url', ...row(`${root}/u -`, fs.mkdtempSync(u))]);
  // (a prefix the module changes while the call is out: answered by its text
  // when called, as Node's is)
  const changing = Buffer.from(relative ? 'c-' : `${root}/c-`);
  const was = changing.toString();
  const pending = fsp.mkdtemp(changing);
  changing.fill('z');
  out.push(['buffer changed after the call', ...row(was, await pending)]);
  const moving = url.pathToFileURL(`${root}/m-`);
  const answered = new Promise((resolve, reject) => fs.mkdtemp(moving, (e, r) => (e ? reject(e) : resolve(r))));
  moving.host = 'elsewhere.invalid';
  out.push(['url changed after the call', ...row(`${root}/m-`, await answered)]);
  // (the disposable forms, where this Node has them (extra.disposable): the
  // path as Node's, and its remove takes the folder made away)
  if (ctx.extra.disposable !== true) return out;
  const d = relative ? 'd-' : `${root}/./d-`;
  const ds = fs.mkdtempDisposableSync(d);
  const dsRow = row(d, ds.path);
  ds.remove();
  out.push(['disposable', ...dsRow, fs.existsSync(ds.path)]);
  const da = await fsp.mkdtempDisposable(d);
  const daRow = row(d, da.path);
  await da.remove();
  out.push(['async disposable', ...daRow, fs.existsSync(da.path)]);
  return out;
};
