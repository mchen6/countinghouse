// Writes at each position Node takes, and at each it takes as none (the
// descriptor's own), through every write shape: run patched and plain
// (fs-broker 45). One write of each is longer than one of the broker's
// chunks, so its later chunks must land after its first. After each, one
// byte written at none shows where the descriptor's own position was left.
const path = require('path');
const util = require('util');

const CHUNK = 16 * 1024 * 1024;
const POSITIONS = [['4', 4], ['-1', -1], ['-2', -2], ['-1n', -1n], ['5n', 5n], ['"4"', '4'], ['1.5', 1.5], ['2**53', 2 ** 53], ['NaN', NaN], ['null', null]];
// (shapes that take no position, or only a number: writeFile and appendFile
// on a descriptor, and a stream, at none and at 4)
const NONE_OR_INT = new Set(['null', '4']);
const NONE = new Set(['null']);

module.exports = async (fs, root) => {
  const fsp = require('fs/promises');
  const f = path.posix.join(root, 'w.bin');
  const cb = (fn) => new Promise((res, rej) => fn((e, n) => (e ? rej(e) : res(n))));
  const str = (buf) => buf.toString('latin1');
  const shapes = {
    writeSync: [null, async (fd, buf, pos) => fs.writeSync(fd, buf, 0, buf.length, pos)],
    'writeSync(options)': [null, async (fd, buf, pos) => fs.writeSync(fd, buf, {position: pos})],
    'writeSync(string)': [null, async (fd, buf, pos) => fs.writeSync(fd, str(buf), pos, 'latin1')],
    write: [null, (fd, buf, pos) => cb((k) => fs.write(fd, buf, 0, buf.length, pos, k))],
    'write(string)': [null, (fd, buf, pos) => cb((k) => fs.write(fd, str(buf), pos, 'latin1', k))],
    'promisify(write)': [null, async (fd, buf, pos) => (await util.promisify(fs.write)(fd, buf, 0, buf.length, pos)).bytesWritten],
    writevSync: [null, async (fd, buf, pos) => fs.writevSync(fd, [buf], pos)],
    writev: [null, (fd, buf, pos) => cb((k) => fs.writev(fd, [buf], pos, k))],
    'FileHandle.write': [null, async (fd, buf, pos, fh) => (await fh.write(buf, 0, buf.length, pos)).bytesWritten],
    'FileHandle.write(options)': [null, async (fd, buf, pos, fh) => (await fh.write(buf, {position: pos})).bytesWritten],
    'FileHandle.write(string)': [null, async (fd, buf, pos, fh) => (await fh.write(str(buf), pos, 'latin1')).bytesWritten],
    'FileHandle.writev': [null, async (fd, buf, pos, fh) => (await fh.writev([buf], pos)).bytesWritten],
    'writeFileSync(fd)': [NONE, async (fd, buf) => { fs.writeFileSync(fd, buf); return 'done'; }],
    'appendFileSync(fd)': [NONE, async (fd, buf) => { fs.appendFileSync(fd, buf); return 'done'; }],
    'writeFile(fd)': [NONE, (fd, buf) => cb((k) => fs.writeFile(fd, buf, (e) => k(e, 'done')))],
    'FileHandle.writeFile': [NONE, async (fd, buf, pos, fh) => { await fh.writeFile(buf); return 'done'; }],
    'promises.writeFile(FileHandle)': [NONE, async (fd, buf, pos, fh) => { await fsp.writeFile(fh, buf); return 'done'; }],
    createWriteStream: [NONE_OR_INT, (fd, buf, pos) => new Promise((res, rej) => {
      const ws = fs.createWriteStream(null, Object.assign({fd, autoClose: false}, pos == null ? {} : {start: pos}));
      ws.on('error', rej);
      ws.end(buf, () => res(ws.bytesWritten));
    })]
  };
  // (what the file holds: its size, a few bytes where a write lands, and
  // where the one byte written at none after it went)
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
  for (const [shape, [only, write]] of Object.entries(shapes)) {
    for (const [name, pos] of POSITIONS) {
      if (only && !only.has(name)) continue;
      for (const len of [3, CHUNK + 3]) {
        const key = `${shape} at ${name}, ${len === 3 ? 'short' : 'past a chunk'}`;
        fs.writeFileSync(f, 'abcdefgh');
        const fh = await fsp.open(f, 'r+');
        try {
          // (the descriptor's own position moved to 2 by a read)
          await fh.read(Buffer.alloc(2), 0, 2, null);
          const buf = Buffer.alloc(len, 'X');
          buf[len - 1] = 0x5a;
          let r;
          try { r = {wrote: await write(fh.fd, buf, pos, fh)}; } catch (e) { r = {throws: e.code || e.name}; }
          fs.writeSync(fh.fd, 'Q');
          out[key] = Object.assign(r, look(fh.fd), {nextAt: fs.readFileSync(f).indexOf('Q')});
        } finally { await fh.close(); }
      }
    }
  }
  fs.unlinkSync(f);
  return out;
};
