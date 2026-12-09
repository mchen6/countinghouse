// mkdtemp as on win32 with the virtual drive M (#195), over a client that
// answers as the broker does, in the namespace's form (test/fs-broker/33):
// the module is answered its prefix as it wrote it -- M:\..., /tmp/..., a
// relative name with "\" -- then the six characters made, and the broker is
// asked in the namespace's form. The patch reads the module's own spelling
// in only on win32, so this worker runs as one (process.platform) before the
// patch loads. Run in a plain worker: the patch is installed here.
const path = require('path');

module.exports = async () => {
  Object.defineProperty(process, 'platform', {value: 'win32', configurable: true});
  const patch = require(path.join(__dirname, '..', '..', '..', 'lib', 'fs-broker', 'patch'));
  const asked = [];
  // (the broker's answer: the namespace path made, a relative prefix
  // resolved in /tmp, the cwd here)
  const answer = (op, args) => {
    const at = String(args[0]);
    asked[asked.length] = `${op} ${at}`;
    if (op === 'mkdtemp') return `${at.startsWith('/') ? '' : '/tmp/'}${at}abcdef`;
    if (op === 'rm') return null;
    throw new Error(`mkdtemp-win32-form client: no ${op}`);
  };
  const client = {sync: (op, args) => answer(op, args), async: async(op, args) => answer(op, args)};
  patch.install(client, {consoleWrite: () => {}, platform: 'win32', virtualDrive: 'M'});
  const fs = require('fs');
  const fsp = require('fs/promises');
  const out = {
    drive: fs.mkdtempSync('M:\\tmp\\ch-'),
    drivePromise: await fsp.mkdtemp('M:\\tmp\\ch-'),
    driveCallback: await new Promise((resolve, reject) => fs.mkdtemp('M:\\tmp\\ch-', (e, r) => (e ? reject(e) : resolve(r)))),
    posix: fs.mkdtempSync('/tmp/ch-'),
    relative: fs.mkdtempSync('sub\\job-'),
    bytes: fs.mkdtempSync(Buffer.from('M:\\tmp\\b-'))
  };
  const ds = fs.mkdtempDisposableSync('M:\\tmp\\d-');
  out.disposable = ds.path;
  ds.remove();
  const da = await fsp.mkdtempDisposable('M:\\tmp\\d-');
  out.asyncDisposable = da.path;
  await da.remove();
  out.asked = asked;
  return out;
};
