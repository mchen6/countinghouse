// write.js -- writes one of the file broker's chunks and 3 bytes more, at
// positions Node takes as none (-1, a bigint) and at none, through the
// module's fs (sync and a FileHandle), each after a read moved the
// descriptor's own position to 2; then one byte at none. Answers where each
// landed (fs-broker 45). input.root: where to write, /data in a module.
const fs = require('fs');

const CHUNK = 16 * 1024 * 1024;
const POSITIONS = [['-1', -1], ['5n', 5n], ['null', null]];

module.exports = async (input) => {
  const f = `${input.root || '/data'}/w.bin`;
  const buf = Buffer.alloc(CHUNK + 3, 'X');
  buf[buf.length - 1] = 0x5a;
  const look = (fd) => {
    const size = fs.fstatSync(fd).size;
    const at = (p, n) => { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(fd, b, 0, n, p)).toString('latin1'); };
    return {size, head: at(0, 4), aroundChunk: at(CHUNK - 2, 8), tail: at(size - 4, 4)};
  };
  const out = {};
  for (const [name, pos] of POSITIONS) {
    for (const how of ['writeSync', 'FileHandle.write']) {
      fs.writeFileSync(f, 'abcdefgh');
      const fh = await fs.promises.open(f, 'r+');
      try {
        await fh.read(Buffer.alloc(2), 0, 2, null);
        let wrote;
        try {
          wrote = how === 'writeSync' ? fs.writeSync(fh.fd, buf, 0, buf.length, pos) : (await fh.write(buf, 0, buf.length, pos)).bytesWritten;
        } catch (e) { wrote = `throws ${e.code || e.name}`; }
        fs.writeSync(fh.fd, 'Q');
        out[`${how} at ${name}`] = Object.assign({wrote}, look(fh.fd));
      } finally { await fh.close(); }
    }
  }
  fs.unlinkSync(f);
  return {output: out};
};
