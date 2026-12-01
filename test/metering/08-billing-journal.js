'use strict';
// The billing journal (lib/metering/journal.js): a charge lost after its
// call ran is kept on disk -- appended synced, one line per event -- and
// read back by the next process. Fail closed both ways: a journal that
// can't be written refuses billed calls until a probe of its directory
// succeeds; one that can't be read at start refuses them for the process's
// life, its file copied aside into a directory the runtime made (with its
// marker), never removed. A torn last line (a stop mid-append) is no
// corruption. Compaction rewrites by temp file and rename, only once every
// entry is closed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const journal = require('../../lib/metering/journal');
const jsonFile = require('../../lib/store/json-file');
const {retryAfterOf} = require('../../lib/countinghouse-error');

describe('metering 08: the billing journal', function() {
  this.timeout(30000);
  const trees = require('../helpers/test-tmp').forFile(['ch-metering-08-']);
  const logger = require('../../lib/logger');
  let logged = [];
  let real = null;
  let realFile = null;
  before(() => {
    real = {E: logger.E, I: logger.I, W: logger.W};
    realFile = {appendSynced: jsonFile.appendSynced, probeWrite: jsonFile.probeWrite};
  });
  beforeEach(() => {
    logged = [];
    logger.E = (x) => { logged.push(['E', String(x && x.message != null ? x.message : x)]); };
    logger.I = (x) => { logged.push(['I', String(x)]); };
    logger.W = (x) => { logged.push(['W', String(x)]); };
  });
  afterEach(() => {
    Object.assign(logger, real);
    Object.assign(jsonFile, realFile);
    journal.resetForTests();
  });

  let clock = 0;
  let mono = 0;
  const open = (dir) => {
    clock = 1000000;
    mono = 50000;
    journal.configure({dir, serverId: 'srv', now: () => clock, clock: () => mono});
    return dir;
  };
  const checked = () => new Promise((resolve) => journal.check(resolve));
  const fresh = () => { lastDir = open(path.join(trees.mkdtemp('ch-metering-08-'), journal.DIR)); return lastDir; };
  const fileOf = (dir) => path.join(dir, journal.FILE);
  let lastDir = null;
  const journalDirOf = () => lastDir;
  const linesOf = (dir) => fs.readFileSync(fileOf(dir), 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
  const owe = (n, kind = 'owed') => journal.owe({meter: `m${n}`, fp: `fp${n}`, tool: `tool-${n}`, cost: n, kind});

  it('an owed charge is a synced line: its id is this process\'s source and seq; meter, tool, cost and time kept', async () => {
    const dir = fresh();
    const id = owe(3);
    assert.match(id, /^srv\.[0-9a-f]{16}:1$/);
    const lines = linesOf(dir);
    assert.strictEqual(lines.length, 1);
    assert.deepStrictEqual(lines[0], {v: 1, op: 'owed', id, meter: 'm3', fp: 'fp3', tool: 'tool-3', cost: 3, at: 1000000});
    assert.strictEqual(owe(4).split(':')[1], '2');
    assert.strictEqual(await checked(), null);
  });

  it('the directory and the file are the owner\'s only', function() {
    if (process.platform === 'win32') return this.skip();
    const dir = fresh();
    owe(1);
    assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(fileOf(dir)).mode & 0o777, 0o600);
  });

  it('a kind other than owed or unsure is refused, and nothing is written', () => {
    const dir = fresh();
    assert.throws(() => owe(1, 'settled'), /no kind settled/);
    assert.ok(!fs.existsSync(fileOf(dir)));
  });

  it('a journal not opened refuses an owe (the caller says the charge was not journaled), and asks nothing of a billed call', async () => {
    assert.throws(() => owe(1), (e) => e.code === 'ENOJOURNAL');
    jsonFile.appendSynced = () => { throw new Error('asked'); };
    assert.strictEqual(await checked(), null);
    assert.strictEqual(journal.balanceRefusal(), null);
    assert.strictEqual(journal.isOpen(), false);
  });

  it('closing: settled, refused (its code kept) and dismissed close an entry once; an unknown id or a second close writes nothing', () => {
    const dir = fresh();
    const a = owe(1);
    const b = owe(2);
    const c = owe(3, 'unsure');
    clock += 5;
    assert.strictEqual(journal.close(a, 'settled'), true);
    assert.strictEqual(journal.close(b, 'refused', 'LEDGER_RECORD_INVALID'), true);
    assert.strictEqual(journal.close(c, 'dismissed'), true);
    assert.strictEqual(journal.close(a, 'refused'), false);
    assert.strictEqual(journal.close('srv.x:9', 'settled'), false);
    assert.strictEqual(journal.close(owe(4), 'owed'), false);
    const lines = linesOf(dir);
    assert.deepStrictEqual(lines.slice(3, 6).map((l) => [l.op, l.id, l.code, l.at]),
      [['settled', a, undefined, 1000005], ['refused', b, 'LEDGER_RECORD_INVALID', 1000005], ['dismissed', c, undefined, 1000005]]);
    assert.strictEqual(lines.length, 7);
    assert.deepStrictEqual(journal.openEntries().map((e) => e.cost), [4]);
  });

  it('the next process reads what is open, says it at start, and takes a source of its own', () => {
    const dir = fresh();
    const a = owe(1);
    const b = owe(2, 'unsure');
    owe(3);
    journal.close(a, 'settled');
    journal.resetForTests();
    logged = [];
    open(dir);
    assert.deepStrictEqual(journal.openEntries().map((e) => [e.id, e.kind, e.meter, e.fp, e.tool, e.cost]),
      [[b, 'unsure', 'm2', 'fp2', 'tool-2', 2], [`${a.split(':')[0]}:3`, 'owed', 'm3', 'fp3', 'tool-3', 3]]);
    assert.deepStrictEqual(logged, [['W', `billing journal: 2 charges owed or unsure since ${new Date(1000000).toISOString()}`]]);
    const next = owe(4);
    assert.notStrictEqual(next.split(':')[0], a.split(':')[0]);
    assert.strictEqual(next.split(':')[1], '1');
  });

  it('a line written twice (an append repeated after an fsync refusal) is one entry; its first close counts', () => {
    const dir = fresh();
    const a = owe(1);
    const line = fs.readFileSync(fileOf(dir), 'utf8');
    fs.appendFileSync(fileOf(dir), line);
    journal.close(a, 'refused', 'X');
    fs.appendFileSync(fileOf(dir), `${JSON.stringify({v: 1, op: 'settled', id: a, at: 1})}\n`);
    journal.resetForTests();
    open(dir);
    assert.strictEqual(journal.openEntries().length, 0);
    owe(2);
    journal.resetForTests();
    open(dir);
    assert.deepStrictEqual(journal.openEntries().map((e) => e.cost), [2]);
  });

  it('the settler takes owed entries only, per source in seq order (not by the text of the seq)', () => {
    const dir = fresh();
    const ids = [];
    for (let i = 1; i <= 11; i++) ids.push(owe(i, i === 5 ? 'unsure' : 'owed'));
    journal.close(ids[0], 'settled');
    journal.resetForTests();
    open(dir);
    const other = owe(100);
    const order = journal.owedToSettle().map((e) => e.id);
    const first = ids.filter((id, i) => i !== 0 && i !== 4);
    const src = (id) => id.slice(0, id.lastIndexOf(':'));
    const expected = src(other) < src(ids[0]) ? [other, ...first] : [...first, other];
    assert.deepStrictEqual(order, expected);
  });

  it('the next line after a torn one: the torn bytes taken off first, so every line reads back (the review\'s medium, 1)', () => {
    const dir = fresh();
    const a = owe(1);
    fs.appendFileSync(fileOf(dir), '{"v":1,"op":"owed","id":"srv.x:2","me');
    const b = owe(2);
    assert.deepStrictEqual(linesOf(dir).map((l) => l.id), [a, b]);
    journal.resetForTests();
    open(dir);
    assert.deepStrictEqual(journal.openEntries().map((e) => e.id), [a, b]);
    assert.ok(logged.some(([l, t]) => l === 'W' && /taken off before the next line/.test(t)), JSON.stringify(logged));
  });

  it('a journal read again after a failed read, holding owed entries: a settle round is asked for (the review\'s medium, 4)', async () => {
    const dir = fresh();
    owe(7);
    journal.resetForTests();
    const settler = require('../../lib/metering/settler');
    const realNudge = settler.nudge;
    const realRead = fs.readFileSync;
    let nudged = 0;
    let busy = true;
    settler.nudge = () => { nudged++; };
    fs.readFileSync = function(file, ...rest) {
      if (String(file) === fileOf(dir) && busy) throw Object.assign(new Error('busy'), {code: 'EBUSY'});
      return realRead.call(this, file, ...rest);
    };
    try {
      open(dir);
      assert.strictEqual(nudged, 0);
      busy = false;
      mono += 1000;
      assert.strictEqual(await checked(), null);
      assert.strictEqual(nudged, 1);
    } finally {
      fs.readFileSync = realRead;
      settler.nudge = realNudge;
    }
  });

  it('a torn last line (a stop mid-append) is left out and said once; the journal stays usable', async () => {
    const dir = fresh();
    owe(1);
    fs.appendFileSync(fileOf(dir), '{"v":1,"op":"owed","id":"srv.x:2","me');
    journal.resetForTests();
    logged = [];
    open(dir);
    assert.strictEqual(await checked(), null);
    assert.deepStrictEqual(journal.openEntries().map((e) => e.cost), [1]);
    assert.ok(logged.some(([l, t]) => l === 'W' && /last line was cut short/.test(t)), JSON.stringify(logged));
  });

  describe('a journal that can\'t be read at start', () => {
    const corrupt = (dir, text) => {
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      fs.writeFileSync(fileOf(dir), text, {mode: 0o600});
    };
    for (const [name, text] of [
      ['a line in the middle that is not JSON', '{"v":1,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","cost":1,"at":1}\nnot json\n{"v":1,"op":"settled","id":"a:1","at":2}\n'],
      ['a line of another version', '{"v":2,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","cost":1,"at":1}\n'],
      ['an owed line without its cost', '{"v":1,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","at":1}\n'],
      ['an owed line without its fingerprint', '{"v":1,"op":"owed","id":"a:1","meter":"m","tool":"t","cost":1,"at":1}\n'],
      ['an unknown op', '{"v":1,"op":"paid","id":"a:1","at":1}\n'],
      ['an id with no seq (the review\'s nit, 7)', '{"v":1,"op":"owed","id":"x","meter":"m","fp":"f","tool":"t","cost":1,"at":1}\n'],
      ['an id whose seq is 0', '{"v":1,"op":"owed","id":"x:0","meter":"m","fp":"f","tool":"t","cost":1,"at":1}\n'],
      ['an owed line without its time: refused as corrupt, never a crash at start (the Fable high, L3)', '{"v":1,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","cost":1}\n'],
      ['an owed line whose time is not a number', '{"v":1,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","cost":1,"at":"soon"}\n'],
      ['an owed line whose time no Date can hold', '{"v":1,"op":"owed","id":"a:1","meter":"m","fp":"f","tool":"t","cost":1,"at":1e300}\n']
    ]) {
      it(`${name}: billed calls and balance checks refused (LEDGER_CORRUPT), said, the file copied aside into a directory with its marker, never removed`, async () => {
        const dir = path.join(trees.mkdtemp('ch-metering-08-'), journal.DIR);
        corrupt(dir, text);
        logged = [];
        open(dir);
        const refusal = await checked();
        assert.ok(refusal != null && refusal.code === 'LEDGER_CORRUPT', String(refusal && refusal.code));
        assert.strictEqual(journal.balanceRefusal().code, 'LEDGER_CORRUPT');
        assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), text);
        const aside = path.join(dir, journal.ASIDE);
        assert.ok(fs.existsSync(path.join(aside, journal.ASIDE_MARKER)));
        const copies = fs.readdirSync(aside).filter((n) => n !== journal.ASIDE_MARKER);
        assert.strictEqual(copies.length, 1);
        assert.strictEqual(fs.readFileSync(path.join(aside, copies[0]), 'utf8'), text);
        assert.ok(logged.some(([l, t]) => l === 'E' && /refused until it is repaired/.test(t) && t.includes(copies[0])), JSON.stringify(logged));
        // (and compaction never rewrites it)
        assert.strictEqual(journal.compact(), false);
        assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), text);
      });
    }

    it('a read that fails now (EBUSY, a Windows sharing violation): LEDGER_UNREADABLE, retryable, for billed calls and balance checks; no copy aside; read again at most once a second, and served once it reads', async () => {
      const dir = fresh();
      const a = owe(7);
      journal.resetForTests();
      const realRead = fs.readFileSync;
      let busy = true;
      let reads = 0;
      fs.readFileSync = function(file, ...rest) {
        if (String(file) === fileOf(dir)) {
          reads++;
          if (busy) throw Object.assign(new Error('resource busy or locked'), {code: 'EBUSY'});
        }
        return realRead.call(this, file, ...rest);
      };
      try {
        logged = [];
        open(dir);
        const refusal = await checked();
        assert.ok(refusal != null && refusal.code === 'LEDGER_UNREADABLE', String(refusal && refusal.code));
        assert.strictEqual(require('../../lib/error-catalogue').CODES.LEDGER_UNREADABLE.retryable, true);
        assert.strictEqual(journal.balanceRefusal().code, 'LEDGER_UNREADABLE');
        assert.ok(!fs.existsSync(path.join(dir, journal.ASIDE)), 'no copy aside');
        assert.deepStrictEqual(logged.filter(([l]) => l === 'E').map(([, t]) => t),
          ['billing journal: could not be read (EBUSY); charged calls and balance checks are refused until it can be read']);
        assert.strictEqual(reads, 1);
        busy = false;
        mono += 999;
        assert.strictEqual((await checked()).code, 'LEDGER_UNREADABLE');
        assert.strictEqual(reads, 1, 'not read again within a second');
        mono += 1;
        assert.strictEqual(await checked(), null);
        assert.strictEqual(journal.balanceRefusal(), null);
        assert.deepStrictEqual(journal.openEntries().map((e) => e.id), [a]);
        assert.ok(logged.some(([l, t]) => l === 'I' && /can be read again/.test(t)), JSON.stringify(logged));
      } finally {
        fs.readFileSync = realRead;
      }
    });

    it('a start finding it still corrupt keeps no second copy of the same content, and names the one kept; another content gets its own (the Fable high, L7)', () => {
      const dir = path.join(trees.mkdtemp('ch-metering-08-'), journal.DIR);
      corrupt(dir, 'x\n');
      open(dir);
      const marker = fs.readFileSync(path.join(dir, journal.ASIDE, journal.ASIDE_MARKER), 'utf8');
      const first = fs.readdirSync(path.join(dir, journal.ASIDE)).filter((n) => n !== journal.ASIDE_MARKER);
      for (const at of [2000000, 3000000]) {
        journal.resetForTests();
        logged = [];
        journal.configure({dir, serverId: 'srv', now: () => at});
        assert.ok(logged.some(([l, t]) => l === 'E' && t.includes(first[0])), JSON.stringify(logged));
      }
      assert.strictEqual(fs.readdirSync(path.join(dir, journal.ASIDE)).length, 2, 'the marker and one copy');
      assert.strictEqual(fs.readFileSync(path.join(dir, journal.ASIDE, journal.ASIDE_MARKER), 'utf8'), marker);
      fs.writeFileSync(fileOf(dir), 'y\n');
      journal.resetForTests();
      journal.configure({dir, serverId: 'srv', now: () => 4000000});
      assert.strictEqual(fs.readdirSync(path.join(dir, journal.ASIDE)).length, 3);
    });

    it('the journal\'s directory is no module\'s: its name is one no module data directory can have (the Fable high, L6)', () => {
      const {safeName} = require('../../lib/module-data');
      assert.ok(journal.DIR.startsWith('.'));
      assert.strictEqual(safeName(journal.DIR), false);
      assert.strictEqual(safeName(journal.DIR.slice(1)), true, 'the bare name would be a module\'s');
    });
  });

  describe('a journal that can\'t be written', () => {
    const full = () => {
      jsonFile.appendSynced = () => { throw Object.assign(new Error('no space left on device'), {code: 'ENOSPC'}); };
    };

    const MARKED = (dir) => `billing journal: ${fileOf(dir)} could not be written (ENOSPC); charged calls are refused until it can be: check the disk (space, permissions)`;

    it('the owe throws, the journal is marked: billed calls refused retryably (LEDGER_UNWRITABLE) without asking the disk, said once; a balance check served', async () => {
      const dir = fresh();
      full();
      assert.throws(() => owe(1), (e) => e.code === 'ENOSPC');
      assert.throws(() => owe(2), (e) => e.code === 'ENOSPC');
      let asked = 0;
      jsonFile.appendSynced = () => { asked++; throw new Error('asked'); };
      const refusal = await checked();
      assert.strictEqual(asked, 0, 'the disk not asked within the second');
      assert.ok(refusal != null && refusal.code === 'LEDGER_UNWRITABLE' && retryAfterOf(refusal) === 5, String(refusal && refusal.code));
      assert.strictEqual(journal.balanceRefusal(), null, 'a balance check loses nothing');
      assert.deepStrictEqual(logged.filter(([l]) => l === 'E').map(([, t]) => t), [MARKED(dir)]);
      assert.strictEqual(journal.openEntries().length, 0);
      assert.ok(!fs.existsSync(fileOf(dir)));
    });

    // (the probe is the journal file's own: an empty append, synced, as an
    // entry's append opens it -- the review's medium, 5)
    const probing = (ok) => {
      const seen = {n: 0};
      jsonFile.appendSynced = (file, text) => {
        if (text === '') seen.n++;
        if (!ok()) throw Object.assign(new Error('no space left on device'), {code: 'ENOSPC'});
        return realFile.appendSynced(file, text);
      };
      return seen;
    };

    it('marked: a probe of the journal file at most once a second; one that fails keeps the mark, one that succeeds clears it, said', async () => {
      fresh();
      full();
      assert.throws(() => owe(1));
      let probeOk = false;
      const probes = probing(() => probeOk);
      mono += 1000;
      assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
      assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
      assert.strictEqual(probes.n, 1);
      probeOk = true;
      mono += 999;
      assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
      assert.strictEqual(probes.n, 1);
      mono += 1;
      assert.strictEqual(await checked(), null);
      assert.strictEqual(probes.n, 2);
      assert.ok(logged.some(([l, t]) => l === 'I' && /can be written again; charged calls are served/.test(t)), JSON.stringify(logged));
      assert.match(owe(2), /:2$/);
    });

    it('not known to be writable until it is: the first billed call\'s check probes the journal file, once', async () => {
      fresh();
      const probes = probing(() => true);
      assert.strictEqual(await checked(), null);
      assert.strictEqual(await checked(), null);
      assert.strictEqual(probes.n, 1);
    });

    it('a journal that can\'t be written from the start: the first billed call is refused before it runs, said', async () => {
      const dir = fresh();
      probing(() => false);
      assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
      assert.deepStrictEqual(logged.filter(([l]) => l === 'E').map(([, t]) => t), [MARKED(dir)]);
    });

    it('a probe never waits for the journal\'s lock on a billed call\'s path, nor refuses for it: held by another process\'s ordinary write, the directory\'s probe answers at once (the Fable high, L2)', async () => {
      const dir = fresh();
      const release = jsonFile.tryLock(dir);
      assert.ok(!jsonFile.isBusy(release));
      // (never waits: no waiting take of the lock at all, counted -- never timed)
      const realLock = jsonFile.withStoreLock;
      let waits = 0;
      jsonFile.withStoreLock = (...args) => { waits++; return realLock(...args); };
      try {
        assert.strictEqual(await checked(), null, 'never refused for a lock another write holds');
        assert.strictEqual(waits, 0, 'no wait for the lock');
      } finally {
        jsonFile.withStoreLock = realLock;
        release();
      }
      assert.ok(!logged.some(([l]) => l === 'E'), JSON.stringify(logged));
    });

    it('a held lock and a directory that takes no write: refused, the directory\'s probe answering', async () => {
      fresh();
      const release = jsonFile.tryLock(journalDirOf());
      jsonFile.probeWrite = (d, cb) => cb(Object.assign(new Error('no space'), {code: 'ENOSPC'}));
      try {
        assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
      } finally {
        release();
      }
    });

    it('a journal file that can\'t be opened in a directory that can be written: the probe fails, the mark stays', async function() {
      if (process.platform === 'win32' || (typeof(process.getuid) === 'function' && process.getuid() === 0)) return this.skip();
      const dir = fresh();
      owe(1);
      fs.chmodSync(fileOf(dir), 0o400);
      try {
        assert.throws(() => owe(2), (e) => e.code === 'EACCES');
        mono += 1000;
        assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE', 'a probe of the directory alone would clear it');
      } finally {
        fs.chmodSync(fileOf(dir), 0o600);
      }
      mono += 1000;
      assert.strictEqual(await checked(), null);
    });

    it('a close that can\'t be written leaves the entry open, says which, and marks the journal', async () => {
      const dir = fresh();
      const a = owe(1);
      full();
      assert.strictEqual(journal.close(a, 'refused', 'X'), false);
      assert.deepStrictEqual(journal.openEntries().map((e) => e.id), [a]);
      assert.ok(logged.some(([l, t]) => l === 'E' && t.includes(a) && /still open/.test(t)), JSON.stringify(logged));
      assert.strictEqual(linesOf(dir).length, 1);
      // (and it marks the journal: a further loss couldn't be kept -- the review's nit, 9)
      assert.strictEqual((await checked()).code, 'LEDGER_UNWRITABLE');
    });
  });

  describe('compaction', () => {
    it('with an entry still open: what is done is taken out, the open one kept, and no closed entry\'s meter id stays (the Fable high, L7)', () => {
      const dir = fresh();
      const a = owe(1);
      const b = owe(2, 'unsure');
      journal.close(a, 'settled');
      assert.strictEqual(journal.compact(), true);
      const lines = linesOf(dir);
      assert.deepStrictEqual(lines.map((l) => [l.op, l.id]), [['unsure', b]]);
      assert.ok(!fs.readFileSync(fileOf(dir), 'utf8').includes('"m1"'), 'the settled entry\'s meter id is gone');
      assert.strictEqual(journal.compact(), false, 'nothing more to take out');
      assert.deepStrictEqual(journal.openEntries().map((e) => e.id), [b]);
    });

    it('once every entry is closed: rewritten empty by a new file (temp and rename, never truncated in place), no temp left', () => {
      const dir = fresh();
      const a = owe(1);
      const b = owe(2, 'unsure');
      journal.close(a, 'settled');
      journal.close(b, 'dismissed');
      const inode = fs.statSync(fileOf(dir)).ino;
      assert.strictEqual(journal.compact(), true);
      assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), '');
      if (process.platform !== 'win32') assert.notStrictEqual(fs.statSync(fileOf(dir)).ino, inode);
      assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
      assert.strictEqual(journal.openEntries().length, 0);
      assert.match(owe(3), /:3$/);
      assert.strictEqual(linesOf(dir).length, 1);
    });

    // (the lock taken over between this process's read and its rename: the
    // taker appends an owed line; renaming over it would drop that line)
    // (the taker runs this same code: a torn last line it finds it takes
    // off before its own line goes in)
    const takenOver = (dir, line) => {
      let once = false;
      journal.forTests.beforeRename(() => {
        if (once) return;
        once = true;
        fs.unlinkSync(path.join(dir, '.lock'));
        const text = fs.readFileSync(fileOf(dir), 'utf8');
        fs.writeFileSync(fileOf(dir), `${text.slice(0, text.lastIndexOf('\n') + 1)}${JSON.stringify(line)}\n`);
      });
    };
    const TAKER = {v: 1, op: 'owed', id: 'srv.taker:1', meter: 'm7', fp: 'f7', tool: 't7', cost: 7, at: 5};

    it('a takeover during compaction: no rename, the taker\'s owed line kept, said; the next round compacts', () => {
      const dir = fresh();
      const a = owe(1);
      journal.close(a, 'settled');
      takenOver(dir, TAKER);
      assert.strictEqual(journal.compact(), false);
      assert.deepStrictEqual(linesOf(dir).map((l) => [l.op, l.id]), [['owed', a], ['settled', a], ['owed', TAKER.id]], 'the journal as it was, the taker\'s line on it');
      assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [], 'no temp left');
      assert.ok(logged.some(([lvl, m]) => lvl === 'W' && /could not be compacted: its lock was taken over \(ELOCKLOST\); the journal is left as it was/.test(m)), JSON.stringify(logged));
      assert.strictEqual(journal.compact(), true, 'the next round');
      assert.deepStrictEqual(linesOf(dir), [TAKER]);
    });

    it('a takeover during the torn-line repair: no rename then; the line goes in under a fresh hold, the taker\'s kept', () => {
      const dir = fresh();
      const a = owe(1);
      fs.appendFileSync(fileOf(dir), '{"v":1,"op":"ow');
      takenOver(dir, TAKER);
      const b = owe(2);
      const text = fs.readFileSync(fileOf(dir), 'utf8');
      assert.ok(text.endsWith('\n'), 'no torn tail left');
      const ids = linesOf(dir).map((l) => l.id);
      assert.ok(ids.includes(a) && ids.includes(b) && ids.includes(TAKER.id), JSON.stringify(ids));
    });

    it('a takeover just before an append: the line goes in under a fresh hold, and the taker\'s rename from its older read can\'t drop it', () => {
      const dir = fresh();
      const a = owe(1);
      journal.close(a, 'settled');
      // (the taker: its lock in place of ours, then a compaction from what it
      // read then, renamed later only while its lock is still its own, as
      // this same code does)
      const lock = path.join(dir, '.lock');
      const takerLock = JSON.stringify({pid: 999999, startMs: 1});
      let snapshot = null;
      journal.forTests.beforeAppend(() => {
        if (snapshot != null) return;
        snapshot = fs.readFileSync(fileOf(dir), 'utf8');
        fs.writeFileSync(lock, takerLock);
      });
      const b = owe(2);
      journal.forTests.beforeAppend(null);
      let held = false;
      try { held = fs.readFileSync(lock, 'utf8') === takerLock; } catch (e) { /* gone */ }
      if (held) {
        fs.writeFileSync(fileOf(dir), snapshot.split('\n').filter((l) => l !== '' && !l.includes(a)).map((l) => `${l}\n`).join(''));
        fs.unlinkSync(lock);
      }
      assert.ok(linesOf(dir).some((l) => l.op === 'owed' && l.id === b), `our owed line survives: ${JSON.stringify(linesOf(dir))}`);
    });

    it('another process\'s open line, appended since this one read, is kept and taken in; only what is done goes', () => {
      const dir = fresh();
      const a = owe(1);
      journal.close(a, 'settled');
      fs.appendFileSync(fileOf(dir), `${JSON.stringify({v: 1, op: 'owed', id: 'srv.other:1', meter: 'm9', fp: 'f9', tool: 't9', cost: 9, at: 5})}\n`);
      assert.strictEqual(journal.compact(), true);
      assert.deepStrictEqual(linesOf(dir), [{v: 1, op: 'owed', id: 'srv.other:1', meter: 'm9', fp: 'f9', tool: 't9', cost: 9, at: 5}]);
      assert.deepStrictEqual(journal.openEntries().map((e) => e.id), ['srv.other:1']);
    });

    it('an unsure entry another process closed (the meter command) is seen at compaction: the file compacted', () => {
      const dir = fresh();
      const a = owe(1, 'unsure');
      fs.appendFileSync(fileOf(dir), `${JSON.stringify({v: 1, op: 'dismissed', id: a, at: 9})}\n`);
      assert.strictEqual(journal.compact(), true);
      assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), '');
      assert.strictEqual(journal.openEntries().length, 0);
    });

    it('an empty journal is left as it is; a journal never written is not made', () => {
      const dir = fresh();
      assert.strictEqual(journal.compact(), false);
      assert.ok(!fs.existsSync(fileOf(dir)));
    });

    it('a refused entry is kept through compaction, for the operator, until dismissed (the review\'s medium, 3)', () => {
      const dir = fresh();
      const a = owe(1);
      const b = owe(2);
      journal.close(a, 'refused', 'LEDGER_RECORD_INVALID');
      journal.close(b, 'settled');
      assert.strictEqual(journal.compact(), true);
      const kept = journal.listAt(dir).entries;
      assert.deepStrictEqual(kept.map((e) => [e.id, e.kind, e.fp, e.cost, e.closed.how, e.closed.code]), [[a, 'owed', 'fp1', 1, 'refused', 'LEDGER_RECORD_INVALID']]);
      assert.strictEqual(journal.compact(), false, 'nothing more to take off');
      journal.closeAt(dir, a, 'dismissed');
      assert.strictEqual(journal.compact(), true);
      assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), '');
    });

    it('a torn last line with every entry closed: compacted away', () => {
      const dir = fresh();
      journal.close(owe(1), 'settled');
      fs.appendFileSync(fileOf(dir), '{"v":1,"op":"ow');
      assert.strictEqual(journal.compact(), true);
      assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), '');
    });

    it('a lock held by another process: not compacted now, said, tried again later', () => {
      const dir = fresh();
      journal.close(owe(1), 'settled');
      const realLock = jsonFile.withStoreLock;
      jsonFile.withStoreLock = () => { throw Object.assign(new Error('busy'), {code: 'STORE_BUSY'}); };
      try {
        assert.strictEqual(journal.compact(), false);
      } finally {
        jsonFile.withStoreLock = realLock;
      }
      assert.ok(logged.some(([l, t]) => l === 'W' && /could not be compacted \(STORE_BUSY\)/.test(t)), JSON.stringify(logged));
      assert.strictEqual(linesOf(dir).length, 2);
    });
  });

  describe('settling into the local ledger (--store local --meter)', () => {
    const LocalMeteringProvider = require('../../lib/metering/local-provider');
    const settler = require('../../lib/metering/settler');
    const {meterId, keyFingerprint} = require('../../lib/key-fingerprint');
    const KEY = `journal-key-${process.pid}`;
    const providers = [];
    afterEach(() => {
      settler.resetForTests();
      for (const p of providers.splice(0)) p.close();
    });

    const setup = (record) => {
      const storePath = trees.mkdtemp('ch-metering-08-');
      const dir = open(path.join(storePath, journal.DIR));
      const provider = new LocalMeteringProvider({storePath, meter: true, now: () => mono});
      providers.push(provider);
      if (record !== undefined) {
        fs.writeFileSync(path.join(storePath, 'metering.json'), JSON.stringify({[meterId(KEY)]: record}), {mode: 0o600});
        provider.file.reload();
      }
      // (rounds run by the test alone: none in the background)
      settler.resetForTests({retryMs: 3600000, provider});
      return {storePath, dir, provider};
    };
    const ledger = (storePath) => JSON.parse(fs.readFileSync(path.join(storePath, 'metering.json'), 'utf8'))[meterId(KEY)];
    const oweKey = (cost, kind = 'owed', tool = 't') => journal.owe({meter: meterId(KEY), fp: keyFingerprint(KEY), tool, cost, kind});
    const round = () => new Promise((resolve) => settler.round(resolve));

    it('an owed charge is charged once (a free call first, then the balance), closed settled, said; the journal compacted', async () => {
      const {storePath, dir} = setup({balance: 10, toolPriceRecord: {t: {count: 1}}});
      const a = oweKey(3);
      const b = oweKey(3);
      await round();
      const r = ledger(storePath);
      assert.deepStrictEqual([r.balance, r.toolPriceRecord.t.count, r[`settled:${a.split(':')[0]}`]], [7, 0, 2]);
      assert.strictEqual(journal.openEntries().length, 0);
      assert.strictEqual(fs.readFileSync(fileOf(dir), 'utf8'), '', 'compacted');
      assert.ok(logged.some(([l, t]) => l === 'I' && t === `billing journal: ${b} settled (${keyFingerprint(KEY)}, tool t, charged 3)`), JSON.stringify(logged));
      assert.ok(!logged.some(([, t]) => t.includes(meterId(KEY)) || t.includes(KEY)), 'never the meterId or the key');
    });

    it('an entry the ledger settled already (a stop between the ledger\'s write and the journal\'s line) is refused by the record, closed, charged nothing more', async () => {
      const {storePath, provider} = setup({balance: 10});
      const a = oweKey(4);
      const settle = () => new Promise((resolve) => provider.settleOwed(journal.openEntries()[0], (err, r) => resolve({err, r})));
      const first = await settle();
      assert.deepStrictEqual([first.err, first.r.applied, first.r.charged], [null, true, 4]);
      // (the journal's settled line never written: the entry is still open)
      const again = await settle();
      assert.deepStrictEqual([again.err, again.r], [null, {applied: false}]);
      assert.strictEqual(ledger(storePath).balance, 6);
      await round();
      assert.strictEqual(ledger(storePath).balance, 6);
      assert.ok(logged.some(([l, t]) => l === 'I' && t.includes(`${a} (${keyFingerprint(KEY)}) was settled already`)), JSON.stringify(logged));
    });

    it('an entry its record can\'t take: closed refused, said at error, kept for the operator, never tried again; the next one goes on', async () => {
      const {storePath, provider} = setup({balance: 'not a number'});
      const a = oweKey(1);
      await round();
      assert.deepStrictEqual(journal.openEntries().length, 0);
      assert.ok(logged.some(([l, t]) => l === 'E' && t.includes(a) && /LEDGER_RECORD_INVALID/.test(t) && /kept for the operator/.test(t)), JSON.stringify(logged));
      let asked = 0;
      const real = provider.settleOwed;
      provider.settleOwed = (...args) => { asked++; return real.apply(provider, args); };
      await round();
      assert.strictEqual(asked, 0);
      assert.strictEqual(ledger(storePath).balance, 'not a number');
    });

    it('a ledger that can\'t be written: the round stops at the first entry, nothing after it settled; a later round settles both, in order', async () => {
      const {storePath, provider} = setup({balance: 10});
      oweKey(1);
      oweKey(2);
      const realUpdate = provider.file.update;
      let fail = true;
      const tried = [];
      provider.file.update = (key, fn, cb) => {
        tried.push(key);
        if (fail) return cb(Object.assign(new Error('no space'), {code: 'ENOSPC'}));
        return realUpdate.call(provider.file, key, fn, cb);
      };
      await round();
      assert.strictEqual(tried.length, 1, 'stopped at the first');
      assert.strictEqual(journal.owedToSettle().length, 2);
      // (the ledger is marked: the next round asks its probe, once a second)
      fail = false;
      mono += 1000;
      await round();
      assert.deepStrictEqual([ledger(storePath).balance, journal.openEntries().length], [7, 0]);
    });

    it('an entry its source\'s mark covers, on a record gone bad since: answered settled already, never refused (the review\'s medium, 6)', async () => {
      const {storePath, provider} = setup({balance: 'not a number'});
      const a = oweKey(1);
      const record = JSON.parse(fs.readFileSync(path.join(storePath, 'metering.json'), 'utf8'));
      record[meterId(KEY)][`settled:${a.split(':')[0]}`] = 1;
      fs.writeFileSync(path.join(storePath, 'metering.json'), JSON.stringify(record));
      provider.file.reload();
      await round();
      assert.ok(logged.some(([l, t]) => l === 'I' && t.includes(`${a} (${keyFingerprint(KEY)}) was settled already`)), JSON.stringify(logged));
      assert.ok(!logged.some(([l]) => l === 'E'), JSON.stringify(logged));
    });

    it('an owed entry whose record is gone (removed by the operator) is refused, never made again at minus the cost (the ruling on L9)', async () => {
      const {storePath} = setup({balance: 10});
      const a = oweKey(3);
      fs.writeFileSync(path.join(storePath, 'metering.json'), JSON.stringify({}));
      await round();
      assert.strictEqual(ledger(storePath), undefined, 'no record made');
      assert.ok(logged.some(([l, t]) => l === 'E' && t.includes(a) && /kept for the operator/.test(t)), JSON.stringify(logged));
      assert.deepStrictEqual(journal.listAt(path.join(storePath, journal.DIR)).entries.map((e) => [e.id, e.closed && e.closed.how]), [[a, 'refused']]);
    });

    it('unsure entries are never settled by a round', async () => {
      const {storePath} = setup({balance: 10});
      oweKey(5, 'unsure');
      await round();
      assert.strictEqual(ledger(storePath).balance, 10);
      assert.strictEqual(journal.openEntries().length, 1);
    });

    describe('the meter command\'s journal', () => {
      const {spawnSync} = require('child_process');
      const BIN = path.join(__dirname, '..', '..', 'bin', 'countinghouse-meter.js');
      const meter = (...args) => spawnSync(process.execPath, [BIN, ...args], {encoding: 'utf8', timeout: 30000, env: Object.assign({}, process.env, {COUNTINGHOUSE_SEED_KEY: ''})});

      it('lists the open entries and the refused ones, by id and fingerprint, never a meter id or a key', async () => {
        const {storePath} = setup({balance: 10});
        const owed = oweKey(1);
        const unsure = oweKey(2, 'unsure');
        const bad = oweKey(3);
        journal.close(bad, 'refused', 'LEDGER_RECORD_INVALID');
        journal.close(oweKey(4), 'settled');
        const r = meter('journal', '--dataDir', storePath);
        assert.strictEqual(r.status, 0, r.stderr);
        const lines = r.stdout.trim().split('\n');
        assert.match(lines[0], /: 2 open \(1 owed, 1 unsure\), 1 refused$/);
        assert.ok(lines.some((l) => l.startsWith('owed ') && l.includes(owed) && l.includes(keyFingerprint(KEY)) && /amount 1 /.test(l)), r.stdout);
        assert.ok(lines.some((l) => l.startsWith('unsure ') && l.includes(unsure) && /settle or dismiss/.test(l)), r.stdout);
        assert.ok(lines.some((l) => l.startsWith('refused ') && l.includes(bad) && /LEDGER_RECORD_INVALID/.test(l)), r.stdout);
        assert.strictEqual(lines.length, 4, 'the settled one not listed');
        assert.ok(!r.stdout.includes(meterId(KEY)) && !r.stdout.includes(KEY), 'never the meter id or the key');
      });

      it('nothing open: said; a journal never written: said, not made', () => {
        const storePath = trees.mkdtemp('ch-metering-08-');
        const r = meter('journal', '--dataDir', storePath);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stdout, /: nothing open\n$/);
        assert.ok(!fs.existsSync(path.join(storePath, journal.DIR)));
      });

      it('settle: an unsure entry charged once and closed; again, refused as closed', () => {
        const {storePath} = setup({balance: 10});
        const id = oweKey(3, 'unsure');
        const r = meter('journal', 'settle', id, '--dataDir', storePath, '--storePath', storePath);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stdout, new RegExp(`^settled ${id.replace('.', '\\.')} \\(.*charged 3\\)`));
        assert.deepStrictEqual([ledger(storePath).balance, ledger(storePath)[`settled:${id}`]], [7, Number(id.split(':')[1])]);
        const again = meter('journal', 'settle', id, '--dataDir', storePath, '--storePath', storePath);
        assert.strictEqual(again.status, 2);
        assert.match(again.stderr, /is closed already \(settled\)/);
        assert.strictEqual(ledger(storePath).balance, 7);
      });

      it('settle after an earlier owed entry of its source settled (out of seq order): still charged, by its own mark', async () => {
        const {storePath} = setup({balance: 10});
        const id = oweKey(2, 'unsure');
        oweKey(1);
        await round();
        assert.strictEqual(ledger(storePath).balance, 9);
        const r = meter('journal', 'settle', id, '--dataDir', storePath, '--storePath', storePath);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(ledger(storePath).balance, 7);
      });

      it('settle where the ledger has it already (a stop before the close was written): nothing more charged, closed', () => {
        const {storePath} = setup({balance: 10});
        const id = oweKey(3, 'unsure');
        const record = JSON.parse(fs.readFileSync(path.join(storePath, 'metering.json'), 'utf8'));
        record[meterId(KEY)][`settled:${id}`] = Number(id.split(':')[1]);
        fs.writeFileSync(path.join(storePath, 'metering.json'), JSON.stringify(record));
        const r = meter('journal', 'settle', id, '--dataDir', storePath, '--storePath', storePath);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stdout, /charged already, so nothing more was charged; closed/);
        assert.strictEqual(ledger(storePath).balance, 10);
      });

      it('dismiss: an unsure entry closed, nothing charged; an owed one is the runtime\'s, refused', () => {
        const {storePath, dir} = setup({balance: 10});
        const unsure = oweKey(3, 'unsure');
        const owed = oweKey(4);
        const d = meter('journal', 'dismiss', unsure, '--dataDir', storePath);
        assert.strictEqual(d.status, 0, d.stderr);
        assert.strictEqual(ledger(storePath).balance, 10);
        const closed = journal.listAt(dir).entries.find((e) => e.id === unsure).closed;
        assert.deepStrictEqual([closed.how, closed.code], ['dismissed', undefined]);
        for (const op of ['dismiss', 'settle']) {
          const r = meter('journal', op, owed, '--dataDir', storePath, ...(op === 'settle' ? ['--storePath', storePath] : []));
          assert.strictEqual(r.status, 2);
          assert.match(r.stderr, /is owed: the runtime settles it/);
        }
        const none = meter('journal', 'dismiss', 'srv.x:9', '--dataDir', storePath);
        assert.match(none.stderr, /no entry srv\.x:9/);
      });

      it('a journal that holds a line that is not one: said, exit 2, its content never printed', () => {
        const storePath = trees.mkdtemp('ch-metering-08-');
        fs.mkdirSync(path.join(storePath, journal.DIR));
        fs.writeFileSync(path.join(storePath, journal.DIR, journal.FILE), 'secret-looking text\n');
        const r = meter('journal', '--dataDir', storePath);
        assert.strictEqual(r.status, 2);
        assert.match(r.stderr, /holds a line that is not one/);
        assert.ok(!r.stderr.includes('secret-looking'));
      });

      it('no --dataDir, an unknown option, or a ledger option without settle: refused', () => {
        assert.match(meter('journal').stderr, /--dataDir <dir> is required/);
        assert.match(meter('journal', '--dataDir', 'x', '--balance', '1').stderr, /unknown option --balance/);
        assert.match(meter('journal', '--dataDir', 'x', '--storePath', 'y').stderr, /are for journal settle/);
        assert.match(meter('journal', 'pay', 'a:1', '--dataDir', 'x').stderr, /usage: countinghouse-meter journal/);
      });
    });

    it('the meter command\'s set keeps a record\'s settled marks', () => {
      const {storePath} = setup({balance: 10, 'settled:srv.x': 4});
      const {execFileSync} = require('child_process');
      execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'countinghouse-meter.js'), 'set', '--storePath', storePath, '--balance', '50'],
        {env: Object.assign({}, process.env, {COUNTINGHOUSE_SEED_KEY: KEY}), stdio: 'pipe'});
      assert.deepStrictEqual([ledger(storePath).balance, ledger(storePath)['settled:srv.x']], [50, 4]);
    });
  });

  describe('the funnel, the gate and the drain', () => {
    const CdifInterface = require('../../lib/countinghouse-interface');
    const options = require('../../lib/cli-options');
    const settler = require('../../lib/metering/settler');
    const {keyFingerprint, meterId} = require('../../lib/key-fingerprint');
    const KEY = `journal-funnel-${process.pid}`;
    let realCost;
    before(() => { realCost = options.mcpToolCallCost; options.mcpToolCallCost = 2; });
    after(() => { options.mcpToolCallCost = realCost; });
    afterEach(() => { settler.resetForTests(); require('../../lib/shutdown').resetForTests(); });

    const interfaceWith = (provider) => {
      const ci = Object.create(CdifInterface.prototype);
      ci.emit = () => {};
      ci.meteringProvider = Object.assign(Object.create(require('../../lib/metering/provider').prototype), provider);
      return ci;
    };
    const failing = (code, kind) => ({recordCall: (k, t, c, cb) => cb(Object.assign(new Error('store'), {code})), lostKind: kind != null ? () => kind : undefined});

    it('a charge its store failed is journaled before its callback hears; the site\'s line says it, by fingerprint', async () => {
      const dir = fresh();
      const ci = interfaceWith(failing('ENOSPC', 'owed'));
      const err = await new Promise((resolve) => ci.recordCall(KEY, 'tool-x', 2, resolve));
      const lines = linesOf(dir);
      assert.deepStrictEqual(lines.map((l) => [l.op, l.meter, l.fp, l.tool, l.cost]), [['owed', meterId(KEY), keyFingerprint(KEY), 'tool-x', 2]]);
      assert.deepStrictEqual(journal.journalOf(err), {id: lines[0].id, kind: 'owed'});
      const line = require('../../lib/metering/charge-bound').chargeLost('tool-x', KEY, 2, err).message;
      assert.ok(line.endsWith(`(ENOSPC); journaled as ${lines[0].id}, owed: settled once the ledger takes it`), line);
      assert.ok(!line.includes(meterId(KEY)) && !line.includes(KEY));
      assert.ok(!Object.keys(err).includes('billingJournal'), 'not enumerable');
    });

    it('a provider that can\'t place an error journals it unsure, never owed', async () => {
      const dir = fresh();
      const ci = interfaceWith(failing('ETIMEDOUT'));
      const err = await new Promise((resolve) => ci.recordCall(KEY, 't', 2, resolve));
      assert.strictEqual(linesOf(dir)[0].op, 'unsure');
      assert.match(require('../../lib/metering/charge-bound').chargeLost('t', KEY, 2, err).message, /unsure: it may have landed, so it is left for the operator/);
    });

    it('a charge of 0, a charge that landed, and no journal: nothing written', async () => {
      const dir = fresh();
      const ok = interfaceWith({recordCall: (k, t, c, cb) => cb(null, {charged: c})});
      await new Promise((resolve) => ok.recordCall(KEY, 't', 2, resolve));
      await new Promise((resolve) => interfaceWith(failing('ENOSPC', 'owed')).recordCall(KEY, 't', 0, resolve));
      assert.ok(!fs.existsSync(fileOf(dir)));
      journal.resetForTests();
      const err = await new Promise((resolve) => interfaceWith(failing('ENOSPC', 'owed')).recordCall(KEY, 't', 2, resolve));
      assert.strictEqual(journal.journalOf(err), null);
      assert.ok(!/journaled/.test(require('../../lib/metering/charge-bound').chargeLost('t', KEY, 2, err).message));
    });

    it('a disk-full ledger with a disk-full journal: the lost charge is said not journaled, and the next billed call is refused before it runs', async () => {
      fresh();
      jsonFile.appendSynced = () => { throw Object.assign(new Error('no space left on device'), {code: 'ENOSPC'}); };
      const provider = Object.assign(failing('ENOSPC', 'owed'), {
        rateLimit: (k, cb) => cb(null, {limited: false}),
        chargeable: (k, cb) => cb(null)
      });
      const ci = interfaceWith(provider);
      const err = await new Promise((resolve) => ci.recordCall(KEY, 't', 2, resolve));
      assert.deepStrictEqual(journal.journalOf(err), {not: 'ENOSPC'});
      assert.match(require('../../lib/metering/charge-bound').chargeLost('t', KEY, 2, err).message, /; not journaled \(ENOSPC\)$/);
      const gate = await new Promise((resolve) => ci.rateLimit(KEY, (e, r) => resolve({e, r}), {billed: true}));
      assert.strictEqual(gate.e && gate.e.code, 'LEDGER_UNWRITABLE');
      const asked = await new Promise((resolve) => ci.chargeable(KEY, resolve));
      assert.strictEqual(asked && asked.code, 'LEDGER_UNWRITABLE');
      // (an unbilled call is not refused for it, and a call over its budget gets the limit's answer)
      const unbilled = await new Promise((resolve) => ci.rateLimit(KEY, (e, r) => resolve({e, r}), {billed: false}));
      assert.deepStrictEqual([unbilled.e, unbilled.r.limited], [null, false]);
      ci.meteringProvider.rateLimit = (k, cb) => cb(null, {limited: true, timeLeft: 10, windowMs: 1000});
      const over = await new Promise((resolve) => ci.rateLimit(KEY, (e, r) => resolve({e, r}), {billed: true}));
      assert.deepStrictEqual([over.e, over.r.limited], [null, true]);
    });

    it('a journal that can\'t be read refuses a balance check; one that can, answers it', async () => {
      const dir = path.join(trees.mkdtemp('ch-metering-08-'), journal.DIR);
      fs.mkdirSync(dir, {recursive: true, mode: 0o700});
      fs.writeFileSync(fileOf(dir), 'x\n', {mode: 0o600});
      open(dir);
      const ci = interfaceWith({checkBalance: (k, cb) => cb(null, {balance: 1})});
      const refused = await new Promise((resolve) => ci.checkBalance(KEY, (e, r) => resolve({e, r})));
      assert.strictEqual(refused.e && refused.e.code, 'LEDGER_CORRUPT');
      fresh();
      const served = await new Promise((resolve) => ci.checkBalance(KEY, (e, r) => resolve({e, r})));
      assert.deepStrictEqual([served.e, served.r.balance], [null, 1]);
    });

    it('several charges pending at the exit: one append, under one wait for the lock (the review\'s nit, 10)', async () => {
      const dir = fresh();
      let appends = 0;
      jsonFile.appendSynced = (file, text) => { if (text !== '') appends++; return realFile.appendSynced(file, text); };
      const notes = journal.keepPending([1, 2, 3].map((n) => ({id: `fp${n}`, meter: `m${n}`, tool: 't', cost: n})).concat([{id: 'fp0', meter: 'm0', tool: 't', cost: 0}]));
      assert.strictEqual(appends, 1);
      assert.deepStrictEqual(linesOf(dir).map((l) => l.fp), ['fp1', 'fp2', 'fp3']);
      assert.strictEqual(notes[3], '', 'a charge of nothing kept nothing');
      assert.ok(notes.slice(0, 3).every((n) => /^journaled as /.test(n)), JSON.stringify(notes));
    });

    it('a charge for a read refused when its charge fails (journal: false) is never journaled (the review\'s medium, 2)', async () => {
      const dir = fresh();
      const ci = interfaceWith(failing('ENOSPC', 'owed'));
      await new Promise((resolve) => ci.recordCall(KEY, 'countinghouse:resources/read', 5, resolve, {journal: false}));
      assert.ok(!fs.existsSync(fileOf(dir)));
    });

    it('a charge still unanswered at the drain\'s bound is journaled as the provider places it, then said, by fingerprint', async () => {
      const dir = fresh();
      const exits = [];
      const errors = [];
      logger.E = (x) => { errors.push(String(x && x.message != null ? x.message : x)); };
      const shutdown = require('../../lib/shutdown');
      shutdown.resetForTests({exit: (code) => exits.push(code), callsMs: 50, chargesMs: 50, write: () => {}});
      journal.configure({dir, serverId: 'srv', now: () => clock, clock: () => mono, provider: {pendingKind: () => 'owed'}});
      const ci = interfaceWith({recordCall: () => {}});
      ci.recordCall(KEY, 'tool-p', 2, () => {});
      await shutdown.exitAfterCharges(0);
      assert.deepStrictEqual(exits, [0]);
      const lines = linesOf(dir);
      assert.deepStrictEqual(lines.map((l) => [l.op, l.meter, l.fp, l.tool, l.cost]), [['owed', meterId(KEY), keyFingerprint(KEY), 'tool-p', 2]]);
      assert.ok(errors.some((t) => t.includes(`${keyFingerprint(KEY)} (tool-p; journaled as ${lines[0].id}, owed`)), JSON.stringify(errors));
      // (journaled, not lost: the head says so)
      assert.ok(errors.some((t) => /^exit: 1 charge still unanswered by the store after \d+ ms, each with what the billing journal kept \(a charge not journaled is unbilled if never written\): /.test(t)), JSON.stringify(errors));
      assert.ok(!errors.some((t) => t.includes(meterId(KEY))));
    });

    it('a charge that landed during the written pause, after the drain\'s wait looked, is not journaled at the exit (the Fable high, M2)', async () => {
      const dir = fresh();
      const shutdown = require('../../lib/shutdown');
      let answer = null;
      const ci = interfaceWith({recordCall: (k, t, c, cb) => { answer = cb; }});
      shutdown.resetForTests({exit: () => {}, write: () => {}, callsMs: 0, chargesMs: 0,
        // (the charge lands inside the pause: after the wait's snapshot, before the exit)
        // (a timer longer than the wait's own 0 ms one, both set in the same turn: it fires after the snapshot)
        writtenPause: () => new Promise((resolve) => setTimeout(() => { answer(null, {charged: 2}); resolve(); }, 20))});
      journal.configure({dir, serverId: 'srv', now: () => clock, clock: () => mono, provider: {pendingKind: () => 'owed'}});
      ci.recordCall(KEY, 'tool-m2', 2, () => {});
      await shutdown.drainThenExit(0);
      assert.ok(!fs.existsSync(fileOf(dir)) || linesOf(dir).length === 0, 'nothing owed for a charge that landed');
    });

    it('a charge never to be kept (journal: false) still pending at the exit is not journaled (the Fable high, M1)', async () => {
      const dir = fresh();
      const shutdown = require('../../lib/shutdown');
      shutdown.resetForTests({exit: () => {}, write: () => {}, callsMs: 0, chargesMs: 0, writtenPause: () => Promise.resolve()});
      journal.configure({dir, serverId: 'srv', now: () => clock, clock: () => mono, provider: {pendingKind: () => 'owed'}});
      const ci = interfaceWith({recordCall: () => {}});
      ci.recordCall(KEY, 'countinghouse:resources/read', 5, () => {}, {journal: false});
      ci.recordCall(KEY, 'tool-kept', 2, () => {});
      await shutdown.drainThenExit(0);
      assert.deepStrictEqual(linesOf(dir).map((l) => l.tool), ['tool-kept']);
    });

    it('at a second signal: journaled (unsure by default) before the line that says it; the drain\'s own exit after it journals it no second time', async () => {
      const dir = fresh();
      const written = [];
      const shutdown = require('../../lib/shutdown');
      shutdown.resetForTests({exit: () => {}, write: (t) => written.push(t), now: () => 0, repeatMs: 0, callsMs: 50, chargesMs: 50});
      const ci = interfaceWith({recordCall: () => {}});
      ci.recordCall(KEY, 'tool-q', 2, () => {});
      const leaving = shutdown.signal(0);
      shutdown.signal(0);
      const lines = linesOf(dir);
      assert.deepStrictEqual(lines.map((l) => l.op), ['unsure']);
      assert.ok(written.some((t) => t.includes(`(tool-q; journaled as ${lines[0].id}, unsure`)), JSON.stringify(written));
      assert.ok(written.some((t) => /; 1 charge not yet written, each with what the billing journal kept \(a charge not journaled is lost\): /.test(t)), JSON.stringify(written));
      await leaving;
      assert.strictEqual(linesOf(dir).length, 1);
    });
  });

  trees.hooks();
});
