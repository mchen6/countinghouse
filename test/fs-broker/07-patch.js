const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {runBrokered} = require('../helpers/brokered-worker');

const S = (name) => path.join(__dirname, 'scripts', name);

describe('fs-broker 07: the worker patch', function() {
  this.timeout(60000);

  // Node's own methods the patch refuses: no broker operation serves them,
  // so the sweep (F4-6) locks each to throw, as it does anything it doesn't
  // know. Known here, so a method a later Node adds still fails the row
  // below until it is reviewed. (Node 26.14: mkstemp)
  const REFUSED = {fs: ['mkstemp', 'mkstempSync'], promises: ['mkstemp']};

  it('handles every fs, fs.promises and FileHandle method, or knows it as data or as refused; replacements are locked', async () => {
    const m = await runBrokered(S('keys.js'), {extra: {refused: REFUSED}});
    assert.strictEqual(m.ok, true, JSON.stringify(m));
    const {refused, ...r} = m.r;
    const known = (where) => r[where].filter((k) => !REFUSED[where].includes(k));
    assert.deepStrictEqual(Object.assign({}, r, {fs: known('fs'), promises: known('promises')}), {fs: [], promises: [], fileHandle: [], locked: true});
    // (a refused one this Node has is refused: never Node's own, run)
    const has = [].concat(r.fs.map((k) => `fs.${k}`), r.promises.map((k) => `promises.${k}`));
    assert.deepStrictEqual(Object.keys(refused).sort(), has.sort());
    for (const [k, v] of Object.entries(refused)) assert.strictEqual(v, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', k);
  });

  it('locks what it handles nowhere -- each shape a later Node might add it in -- to one that throws, and says which (F4-6)', async () => {
    const m = await runBrokered(S('swept.js'), {extra: {fakeAdded: true}});
    assert.strictEqual(m.ok, true, JSON.stringify(m));
    const U = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
    const r = m.r;
    assert.match(r.refusal, /cannot guard this Node's fs\.fakeFixedSync, fs\.fakeNcLater, fs\.fakeNcUndef, fs\.fakeFixedGetSync, fs\.fakeNcSync .*not starting under enforce -- if it is a constant, add it to PASSTHROUGH in lib\/fs-broker\/patch\.js/);
    for (const [k, v] of Object.entries(r.calls)) assert.strictEqual(v, U, `calling ${k}`);
    // (first, the control: the host file the members try is readable from the host)
    assert.strictEqual(r.ncLater, 'ran');
    for (const [k, v] of Object.entries(r.members)) assert.ok(v !== 'ran' && v !== 'a promise', `${k} reached the host: ${v}`);
    assert.deepStrictEqual(r.lockedShape, [true, true, 'function', 'string']);
    assert.strictEqual(r.copy, 'ran');
    assert.deepStrictEqual(r.primitives, [7, 3]);
    assert.strictEqual(r.ncLater, 'ran');
    assert.deepStrictEqual(r.underBoot, [U, U]);
    assert.deepStrictEqual(r.swept.unsweepable, ['fs.fakeFixedSync', 'fs.fakeNcLater', 'fs.fakeNcUndef', 'fs.fakeFixedGetSync', 'fs.fakeNcSync']);
    for (const k of ['fs.fakeAddedSync', 'fs.fakeSpace', 'fs.fakeData', 'fs.fakeGen', 'fs.fakeIter', 'fs.fakeMapIter', 'fs.fakeBareMap', 'fs.fakeNs', 'fs.promises.fakeAdded']) {
      assert.ok(r.swept.swept.includes(k), `${k} swept`);
    }
    assert.ok(!r.swept.swept.includes('fs.fakeConstant') && !r.swept.swept.includes('fs.fakeNcConst'));
  });

  it('behaves as modules and libraries expect', async () => {
    const m = await runBrokered(S('behaviour.js'));
    assert.strictEqual(m.ok, true, JSON.stringify(m));
    const r = m.r;
    assert.strictEqual(r.readSync, 'hello');
    assert.strictEqual(r.readCb, 'hello');
    assert.strictEqual(r.readPromise, 'hello');
    assert.deepStrictEqual(r.stats, {isStats: true, isFile: true, size: 5, mtimeIsDate: true});
    assert.strictEqual(r.bigint, 'bigint');
    assert.deepStrictEqual(r.dirent, {isDirent: true, name: 'a.txt', isFile: true, parentPath: '/data'});
    assert.deepStrictEqual(r.missing, {code: 'ENOENT', path: '/data/missing', isError: true});
    assert.strictEqual(r.fd1, 10);
    assert.deepStrictEqual(r.console, ['1:to stdout\n']);
    assert.strictEqual(r.stream, 'streamed');
    assert.strictEqual(r.handle, 'handle');
    assert.strictEqual(r.append, 'hello world');
    assert.deepStrictEqual(r.exists, [true, false]);
    assert.strictEqual(r.cp, 'deep');
    assert.deepStrictEqual(r.glob, ['a.txt', 'd/e/f.txt', 'd2/e/f.txt', 'h.txt', 's.txt']);
    assert.deepStrictEqual(r.opendir, ['a.txt', 'd', 'd2', 'h.txt', 's.txt']);
    assert.strictEqual(r.vector, 'abcd');
    assert.strictEqual(r.realpathNative, '/data/a.txt');
    assert.strictEqual(r.blob, 'hello world');
    assert.strictEqual(r.disposable, true);
    assert.strictEqual(r.watch, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    assert.strictEqual(r.utf8Stream, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    assert.strictEqual(r.bigRead, 17 * 1024 * 1024);
    assert.strictEqual(r.fhStream, 'handle');
    assert.strictEqual(r.noEntry, true);
    assert.strictEqual(r.fsync1, true);
    assert.strictEqual(r.brokerFd, true);
    assert.strictEqual(r.readRange, 'ERR_OUT_OF_RANGE');
    assert.deepStrictEqual(r.globAbs, ['/data/d/e/f.txt']);
  });

});
