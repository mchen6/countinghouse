'use strict';
// A probe, not a test, and never merged: what each realpath answers for a
// path spelled in another case than the one on disk. Logs one line per
// answer, with paths relative to a fresh folder in the runner's temp
// directory; always passes.
const fs   = require('fs');
const os   = require('os');
const path = require('path');

describe('probe: realpath and case', function() {
  this.timeout(20000);
  it('logs each realpath\'s answer for another case', async() => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rp-')));
    fs.mkdirSync(path.join(base, 'ProbeCase', 'Inner'), {recursive: true});
    fs.writeFileSync(path.join(base, 'ProbeCase', 'Inner', 'File.txt'), 'x');
    const rel = (p) => (typeof(p) === 'string' && p.startsWith(base)) ? `<base>${p.slice(base.length).split(path.sep).join('/')}` : String(p);
    const say = (what, got) => console.log(`PROBE-REALPATH ${process.platform} node ${process.version} ${what}: ${got}`);
    const asked = {
      exact: path.join(base, 'ProbeCase', 'Inner', 'File.txt'),
      lower: path.join(base, 'probecase', 'inner', 'file.txt'),
      upperDir: path.join(base, 'PROBECASE', 'Inner'),
      lowerMissing: path.join(base, 'probecase', 'inner', 'missing.txt')
    };
    say('found by another case', fs.existsSync(asked.lower));
    const ways = {
      'fs.realpathSync': (p) => fs.realpathSync(p),
      'fs.realpathSync.native': (p) => fs.realpathSync.native(p),
      'fs.promises.realpath': (p) => fs.promises.realpath(p),
      'fs.realpath (callback)': (p) => new Promise((res, rej) => fs.realpath(p, (e, r) => e ? rej(e) : res(r))),
      'fs.realpath.native (callback)': (p) => new Promise((res, rej) => fs.realpath.native(p, (e, r) => e ? rej(e) : res(r)))
    };
    for (const p of Object.values(asked)) {
      for (const [way, fn] of Object.entries(ways)) {
        let got;
        try { got = rel(await fn(p)); } catch (e) { got = `error ${e.code}`; }
        say(`${way} ${rel(p)}`, got);
      }
    }
    // (whether the volume takes a name with a default-ignorable code point
    // in it -- U+200B, U+00AD -- for the name without it)
    fs.mkdirSync(path.join(base, 'vendor'));
    for (const [what, name] of [['zero-width space', 'ven\u200Bdor'], ['soft hyphen', 'ven\u00ADdor']]) {
      const p = path.join(base, name);
      say(`ignorable ${what}: found`, fs.existsSync(p));
      let got;
      try { fs.mkdirSync(p); got = `made; entries ${fs.readdirSync(base).filter((n) => n.startsWith('ven')).length}`; fs.rmdirSync(p); } catch (e) { got = `error ${e.code}`; }
      say(`ignorable ${what}: mkdir`, got);
    }
    fs.rmSync(base, {recursive: true, force: true});
  });
});
