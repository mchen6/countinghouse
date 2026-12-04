// A recursive mkdir that fails part-way keeps counted the folders it made:
// Node's makes each missing folder in turn, so one refused at its leaf (a
// name too long) leaves its parents there, and they are entries.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {Quota} = require('../../lib/fs-broker/quota');
const tmp = require('../helpers/test-tmp').forFile(['quota-mkdirp-']);

async function setup(mode, maxEntries = 1000) {
  const base = fs.realpathSync(tmp.mkdtemp('quota-mkdirp-'));
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  const report = () => {};
  const namespace = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: [], protectedPaths: [], mode});
  await namespace.prepare();
  const quota = new Quota({maxBytes: 1e6, maxEntries, enforce: mode === 'enforce', report});
  const broker = new FsBroker({name: 'm', mode, namespace, cwd: '/', report, quota});
  return {dirs, broker, quota, h: (op, args) => broker.handle(op, args), used: () => [quota.bytes, quota.entries], done: () => broker.closeAll()};
}

// every name under dir, at any depth
function entriesUnder(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
    n++;
    if (e.isDirectory()) n += entriesUnder(path.join(dir, e.name));
  }
  return n;
}

// (one name longer than any filesystem here takes: ENAMETOOLONG at the leaf)
const LONG = 'x'.repeat(300);

describe('fs-broker 44: a recursive mkdir that fails part-way keeps what it made counted', function() {
  this.timeout(20000);

  for (const mode of ['enforce', 'audit']) {
    it(`a mkdir -p refused at its leaf counts the folders it made (${mode})`, async() => {
      const t = await setup(mode);
      try {
        await assert.rejects(t.h('mkdir', [`/data/a/b/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        assert.ok(fs.statSync(path.join(t.dirs.data, 'a', 'b')).isDirectory(), 'a and a/b were made');
        assert.deepStrictEqual(t.used(), [0, entriesUnder(t.dirs.data)]);
        assert.deepStrictEqual(t.used(), [0, 2]);
      } finally { await t.done(); }
    });

    it(`repeated, it never frees an entry: the count stays at what is there (${mode})`, async() => {
      const t = await setup(mode);
      try {
        for (let i = 0; i < 5; i++) {
          await assert.rejects(t.h('mkdir', [`/data/d${i}/e/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        }
        assert.deepStrictEqual(t.used(), [0, entriesUnder(t.dirs.data)]);
        assert.deepStrictEqual(t.used(), [0, 10]);
      } finally { await t.done(); }
    });

    it(`the folders a failed mkdir -p made count against diskEntries: the next new name past it is refused under enforce (${mode})`, async() => {
      const t = await setup(mode, 3);
      try {
        await assert.rejects(t.h('mkdir', [`/data/a/b/${LONG}`, {recursive: true}]), {code: 'ENAMETOOLONG'});
        await t.h('writeFile', ['/data/f', Buffer.alloc(1), 'w', 0o666]);
        const past = t.h('writeFile', ['/data/g', Buffer.alloc(1), 'w', 0o666]);
        if (mode === 'enforce') await assert.rejects(past, {code: 'ENOSPC'});
        else { await past; assert.deepStrictEqual(t.used(), [2, 4], 'audit counts past the limit'); }
      } finally { await t.done(); }
    });

    it(`a mkdir -p refused before it makes anything frees its whole reservation (${mode})`, async() => {
      const t = await setup(mode);
      try {
        // (a file where a folder is asked: ENOTDIR or EEXIST at once, nothing made)
        await t.h('writeFile', ['/data/f', Buffer.alloc(1), 'w', 0o666]);
        await assert.rejects(t.h('mkdir', ['/data/f/a/b', {recursive: true}]));
        assert.deepStrictEqual(t.used(), [1, 1]);
        assert.deepStrictEqual(t.used(), [1, entriesUnder(t.dirs.data)]);
      } finally { await t.done(); }
    });
  }
});
