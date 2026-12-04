// Writes at each position Node takes, and at each it takes as none (the
// descriptor's own), through every write shape: run patched and plain
// (fs-broker 45). One write of each is longer than one of the broker's
// chunks, so its later chunks must land after its first.
const path = require('path');

const CHUNK = 16 * 1024 * 1024;
const POSITIONS = [['4', 4], ['-1', -1], ['-2', -2], ['-1n', -1n], ['5n', 5n], ['"4"', '4'], ['1.5', 1.5], ['2**53', 2 ** 53], ['NaN', NaN], ['null', null]];

module.exports = async (fs, root) => {
  const fsp = require('fs/promises');
  const f = path.posix.join(root, 'w.bin');
  const shapes = {
    writeSync: async (fd, buf, pos) => fs.writeSync(fd, buf, 0, buf.length, pos),
    'writeSync(string)': async (fd, buf, pos) => fs.writeSync(fd, buf.toString('latin1'), pos, 'latin1'),
    write: (fd, buf, pos) => new Promise((res, rej) => fs.write(fd, buf, 0, buf.length, pos, (e, n) => (e ? rej(e) : res(n)))),
    writevSync: async (fd, buf, pos) => fs.writevSync(fd, [buf], pos),
    writev: (fd, buf, pos) => new Promise((res, rej) => fs.writev(fd, [buf], pos, (e, n) => (e ? rej(e) : res(n)))),
    'FileHandle.write': async (fd, buf, pos, fh) => (await fh.write(buf, 0, buf.length, pos)).bytesWritten,
    'FileHandle.writev': async (fd, buf, pos, fh) => (await fh.writev([buf], pos)).bytesWritten
  };
  // (what the file holds: its size, and a few bytes where a write lands)
  const look = (fd) => {
    const size = fs.fstatSync(fd).size;
    const at = (p, n) => {
      if (p < 0 || p >= size) return null;
      const b = Buffer.alloc(Math.min(n, size - p));
      fs.readSync(fd, b, 0, b.length, p);
      return b.toString('latin1');
    };
    return {size, head: at(0, 8), aroundChunk: at(CHUNK - 2, 8), tail: at(size - 4, 4)};
  };
  const out = {};
  for (const [shape, write] of Object.entries(shapes)) {
    for (const [name, pos] of POSITIONS) {
      for (const len of [3, CHUNK + 3]) {
        const key = `${shape} at ${name}, ${len === 3 ? 'short' : 'past a chunk'}`;
        if (len !== 3 && shape === 'writeSync(string)' && name !== '-1' && name !== '4') continue;
        fs.writeFileSync(f, 'abcdefgh');
        const fh = await fsp.open(f, 'r+');
        try {
          // (the descriptor's own position moved to 2 by a read)
          await fh.read(Buffer.alloc(2), 0, 2, null);
          const buf = Buffer.alloc(len, 'X');
          buf[len - 1] = 0x5a;
          let r;
          try { r = {wrote: await write(fh.fd, buf, pos, fh)}; } catch (e) { r = {throws: e.code || e.name}; }
          out[key] = Object.assign(r, look(fh.fd));
        } finally { await fh.close(); }
      }
    }
  }
  fs.unlinkSync(f);
  return out;
};
