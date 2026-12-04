// Writes the broker answers with 0 bytes (fs-broker 45): the test's broker
// writes nothing for a 3-byte chunk and answers 0, so a short write writes
// none, and a write one chunk and 3 bytes long writes only its first chunk.
// Node answers a write with what the system call wrote, once.
module.exports = async (fs, root) => {
  const fsp = require('fs/promises');
  const f = `${root}/z.bin`;
  const CHUNK = 16 * 1024 * 1024;
  const out = {};
  const shapes = {
    writeSync: async (fd, buf) => fs.writeSync(fd, buf, 0, buf.length, null),
    'writeSync at 0': async (fd, buf) => fs.writeSync(fd, buf, 0, buf.length, 0),
    write: (fd, buf) => new Promise((res, rej) => fs.write(fd, buf, 0, buf.length, null, (e, n) => (e ? rej(e) : res(n)))),
    writevSync: async (fd, buf) => fs.writevSync(fd, [buf]),
    'FileHandle.write': async (fd, buf, fh) => (await fh.write(buf, 0, buf.length, null)).bytesWritten
  };
  for (const [shape, write] of Object.entries(shapes)) {
    for (const len of [3, CHUNK + 3]) {
      fs.writeFileSync(f, '');
      const fh = await fsp.open(f, 'r+');
      try {
        out[`${shape}, ${len === 3 ? 'short' : 'past a chunk'}`] = await write(fh.fd, Buffer.alloc(len, 'X'), fh);
      } finally { await fh.close(); }
    }
  }
  fs.unlinkSync(f);
  return out;
};
