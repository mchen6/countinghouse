// Every fs, fs.promises and FileHandle method is either handled by the patch
// or a known data/class export; anything else fails the test (fail closed).
module.exports = async (fs, root, ctx) => {
  const fsp = require('fs/promises');
  const pass = ctx.patch.PASSTHROUGH;
  const before = fs.readFileSync;
  try { fs.readFileSync = null; } catch (e) { /* non-writable */ }
  // (each of Node's own methods the patch refuses, called: what it answers,
  // where this Node has it -- the sweep's lock throws at once, the promise
  // form's too. The prefix is in the run's own tree, so a refusal that
  // failed would make nothing outside it)
  const refused = {};
  const answer = async(f) => { try { await f(); return 'ran'; } catch (e) { return e.code; } };
  for (const [where, obj] of [['fs', fs], ['promises', fsp]]) {
    for (const k of (ctx.extra.refused || {})[where] || []) {
      if (typeof(obj[k]) === 'function') refused[`${where}.${k}`] = await answer(() => obj[k](`${root}/r-`, () => {}));
    }
  }
  return {
    refused,
    fs: Object.keys(fs).filter((k) => !ctx.handled.fs.has(k) && !pass.fs.includes(k)),
    promises: Object.keys(fsp).filter((k) => !ctx.handled.promises.has(k) && !pass.promises.includes(k)),
    fileHandle: ctx.realFileHandleKeys.filter((k) => !ctx.handled.fileHandle.has(k)),
    locked: fs.readFileSync === before
  };
};
