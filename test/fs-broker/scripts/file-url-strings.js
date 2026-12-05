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
  // (made once: a case below replaces Buffer.from)
  const FROM_THE_BROKER = Buffer.from('from the broker');
  const answer = (op, args) => {
    asked.push(`${op} ${typeof(args[0]) === 'string' ? args[0] : typeof(args[0])}`);
    if (op === 'readFile') return new Uint8Array(FROM_THE_BROKER);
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
  out.tmpUrl = said(() => fs.readFileSync(new URL('file:///tmp/y'), 'utf8'));
  // (mkdtemp's prefix: a URL object's path decoded -- a query dropped, a "." segment read -- and a string as it is)
  out.mkdtempUrls = ['file:///data/a%20b-', 'file:///data/caf%C3%A9-', 'file:///data/sub/?q', 'file:///data/sub/%2e']
    .map((href) => said(() => fs.mkdtempSync(new URL(href))).asked[0]);
  out.mkdtempString = said(() => fs.mkdtempSync('file:///data/a%20b-')).asked[0];
  // (the separator as the path's own, once a URL is its path: a fragment is not part of it, so the link itself; a
  // query is not either, so the separator before it stays, and asks for where the link leads)
  out.lstatFragment = said(() => fs.lstatSync(new URL('file:///data/link#/')));
  out.lstatQuery = said(() => fs.lstatSync(new URL('file:///data/link/?x')));
  // (bytes are known and decoded by what the patch took at load: a module's Buffer.from never consulted)
  const BufferFrom = Buffer.from;
  Buffer.from = () => {
    throw Object.assign(new Error('a module\'s Buffer.from'), {code: 'MODULE_BUFFER_FROM'});
  };
  try {
    out.bytes = said(() => fs.lstatSync(new Uint8Array([0x2f, 0x64, 0x61, 0x74, 0x61, 0x2f, 0x62])));
  } finally {
    Buffer.from = BufferFrom;
  }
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
