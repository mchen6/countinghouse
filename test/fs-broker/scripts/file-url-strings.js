// The patch installed over a client that records what the broker is asked
// (test/fs-broker/47): a URL object is the path it names before the broker
// sees it; a string, even one that starts with file:, goes as it is, as
// Node's fs reads one; a URL of another scheme is refused as Node refuses
// it. And a granted read (the loader's) takes a file: string as the path it
// spells, never the file a URL of it would name. Run in a plain worker: the
// patch is installed here, over this client alone.
const path = require('path');

module.exports = async () => {
  const patch = require(path.join(__dirname, '..', '..', '..', 'lib', 'fs-broker', 'patch.js'));
  const asked = [];
  const answer = (op, args) => {
    asked.push(`${op} ${typeof(args[0]) === 'string' ? args[0] : typeof(args[0])}`);
    if (op === 'readFile') return new Uint8Array(Buffer.from('from the broker'));
    throw Object.assign(new Error(`file-url-strings client: no ${op}`), {code: 'ENOSYS'});
  };
  const client = {sync: (op, args) => answer(op, args), async: async(op, args) => answer(op, args)};
  const handled = patch.install(client, {consoleWrite: () => {}, platform: 'linux', virtualDrive: null});
  const fs = require('fs');
  const said = (fn) => {
    const from = asked.length;
    let value;
    try { value = fn(); } catch (e) { value = `throws ${e.code}`; }
    return {value: value, asked: asked.slice(from)};
  };
  const out = {};
  out.url = said(() => fs.readFileSync(new URL('file:///app/x.txt'), 'utf8'));
  out.urlFragment = said(() => fs.readFileSync(new URL('file:///app/x.txt#y'), 'utf8'));
  out.relative = said(() => fs.readFileSync('file:x-', 'utf8'));
  out.absoluteString = said(() => fs.readFileSync('file:///app/x.txt', 'utf8'));
  out.otherScheme = said(() => fs.readFileSync(new URL('https://example.invalid/x'), 'utf8'));
  // (module code that replaced the global URL: a URL is still known by URL.prototype as captured at load. glob's cwd
  // reaches p() as given, not through fileArg; what the broker is asked is the point, not glob's answer)
  const RealURL = URL;
  globalThis.URL = class {};
  try {
    out.globCwdUrl = said(() => fs.globSync('*.js', {cwd: new RealURL('file:///app/')}));
  } finally {
    globalThis.URL = RealURL;
  }
  // (a grant held, as the loader holds one while it reads a file: this script's own)
  const release = handled.grant.reading(__filename);
  try {
    out.granted = said(() => fs.readFileSync(__filename, 'utf8').slice(0, 2));
    out.grantedAsUrlString = said(() => fs.readFileSync(`file://${__filename}`, 'utf8').slice(0, 2));
  } finally {
    release();
  }
  return out;
};
