// auth 68: the CouchDB provider and init-db use nano's promise API, the only one nano 11 has (it dropped callbacks: a
// callback given is never called). Each lookup is answered once: a row that can't be read, a view that never answers
// (bounded), a rejection with no reason and a throw are each an error, never a hang or a throw outside; nano's error is
// answered without the looked-up key. A row is the user's only when its key IS the key asked: CouchDB matches view keys by
// ICU collation, so the key with an ignorable character added finds the real user's row. Unit level: the provider is
// built with a stand-in usersDB (no nano loaded), and init-db's setUp is given a promise-only stand-in nano.
const assert = require('assert');
const Provider = require('../../lib/couchdb-adapter/couchdb-auth-provider');

const KEY = 'k-ok-0123456789';
const TWO = 'k-two-012345678';
const ROWS = [{key: KEY, value: ['u1', 0, [{deviceID: 'dev-a'}], true]}, {key: TWO, value: ['u2', 0, [{deviceID: '*'}], false]}];
const UNREADABLE = 'CouchDB\'s row for this key can\'t be read: its user document is malformed';
// (the characters ICU collation ignores at the primary level: a soft hyphen, a zero-width space, a zero-width joiner, two
// control characters -- built from their code points)
const IGNORABLE = [0xAD, 0x200B, 0x200D, 0x01, 0x00].map((c) => String.fromCharCode(c));
const strip = (s) => [...String(s)].filter((ch) => !IGNORABLE.includes(ch)).join('');
// a stand-in usersDB whose view matches keys as CouchDB's collation does: ignorable characters ignored
const collating = (rows = ROWS) => ({view: (ddoc, view, qs) => Promise.resolve({rows: (qs && qs.key != null) ? rows.filter((r) => strip(r.key) === strip(qs.key)) : rows})});
const provider = (usersDB) => Object.assign(Object.create(Provider.prototype), {_cache: new Map(), usersDB});
const call = (fn) => new Promise((resolve) => fn((err, value) => resolve({err, value})));
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('auth 68: CouchDB through nano\'s promise API: each lookup answered once, a row the key\'s own only exactly', function() {
  this.timeout(5000);
  let loggerWas;
  before(() => {
    const LOG = require('../../lib/logger');
    loggerWas = LOG.logger;
    LOG.createLogger();
  });
  after(() => { require('../../lib/logger').logger = loggerWas; Provider.forTests.lookupMs(null); Provider.forTests.listMs(null); Provider.forTests.maxWaiting(null); });

  it('authenticate(): a known key with its device is let in; another device, or an unknown key, is not; listDevices answers', async () => {
    const p = provider(collating());
    const ok = (await call((cb) => p.authenticate(KEY, 'dev-a', null, null, cb))).value;
    assert.deepStrictEqual([ok.ok, ok.userName, ok.isAdmin], [true, 'u1', true]);
    assert.strictEqual((await call((cb) => p.authenticate(KEY, 'dev-b', null, null, cb))).value.ok, false);
    assert.strictEqual((await call((cb) => p.authenticate('k-unknown-000000', 'dev-a', null, null, cb))).value.ok, false);
    assert.deepStrictEqual((await call((cb) => p.listDevices(TWO, cb))).value, {devices: ['*']});
  });

  it('the key with an ignorable character added (which CouchDB collates as the real key) is no user, in every lookup', async () => {
    for (const ch of IGNORABLE) {
      for (const alias of [KEY + ch, ch + KEY, KEY.slice(0, 4) + ch + KEY.slice(4)]) {
        const p = provider(collating());
        const r = (await call((cb) => p.authenticate(alias, 'dev-a', null, null, cb))).value;
        assert.strictEqual(r.ok, false, `U+${ch.charCodeAt(0).toString(16)}`);
        assert.strictEqual(r.userName, null);
        assert.deepStrictEqual((await call((cb) => p.listDevices(alias, cb))).value, {devices: []});
      }
    }
  });

  it('entries(): every user of the view', async () => {
    const list = (await call((cb) => provider(collating()).entries(cb))).value;
    assert.deepStrictEqual(list.map((e) => [e.apiKey, e.userName, e.isAdmin]), [[KEY, 'u1', true], [TWO, 'u2', false]]);
  });

  it('a row that can\'t be read is an error answered once, never a hang (authenticate, listDevices, entries)', async () => {
    const bad = [
      [{key: KEY, value: ['u1', 0, [null, {deviceID: 'dev-a'}], false]}],
      [{key: KEY, value: null}],
      [{key: KEY}]
    ];
    bad.push([{key: KEY, value: [{not: 'a name'}, 0, [], false]}]);
    for (const rows of bad) {
      for (const run of [(p, cb) => p.authenticate(KEY, 'dev-a', null, null, cb), (p, cb) => p.listDevices(KEY, cb)]) {
        let calls = 0;
        let said = null;
        run(provider(collating(rows)), (err) => { calls++; said = err; });
        for (let t = 0; t < 5; t++) await tick();
        assert.strictEqual(calls, 1, JSON.stringify(rows));
        assert.strictEqual(said && said.message, UNREADABLE, JSON.stringify(rows));
      }
    }
    // (entries: a row that can't be read is left out, never the whole list failed, and how many is said)
    const LOG = require('../../lib/logger');
    const realW = LOG.W;
    const warned = [];
    LOG.W = (line) => { warned.push(String(line)); };
    try {
      const listed = (await call((cb) => provider({view: () => Promise.resolve({rows: [null, {key: KEY, value: null}, {key: 7, value: ['x', 0, [], false]}, {key: TWO, value: ['u2', 0, [], false]}]})}).entries(cb))).value;
      assert.deepStrictEqual(listed.map((e) => e.apiKey), [TWO]);
      assert.deepStrictEqual(warned, ['CouchDB: 3 user documents left out of the list of users (malformed, or more than one for the same key); their keys can\'t sign in until they\'re fixed']);
      warned.length = 0;
      await call((cb) => provider({view: () => Promise.resolve({rows: [{key: KEY, value: null}, {key: TWO, value: ['u2', 0, [], false]}]})}).entries(cb));
      assert.deepStrictEqual(warned, ['CouchDB: 1 user document left out of the list of users (malformed, or more than one for the same key); its key can\'t sign in until it\'s fixed']);
    } finally { LOG.W = realW; }
  });

  it('a user document with no userName is a user named null (as identity takes it), in a lookup and the list', async () => {
    const rows = [{key: KEY, value: [undefined, 0, [{deviceID: '*'}], false]}];
    const r = (await call((cb) => provider(collating(rows)).authenticate(KEY, 'd', null, null, cb))).value;
    assert.deepStrictEqual([r.ok, r.userName], [true, null]);
    assert.deepStrictEqual((await call((cb) => provider(collating(rows)).entries(cb))).value.map((e) => [e.apiKey, e.userName]), [[KEY, null]]);
  });

  it('devices that are not a list, or a deviceID that is not text: malformed, in a lookup; left out of the list, and counted', async () => {
    const LOG = require('../../lib/logger');
    const realW = LOG.W;
    const warned = [];
    LOG.W = (line) => { warned.push(String(line)); };
    try {
      for (const devices of ['dev-a', 7, [7], [{deviceID: 7}], [['dev-a']]]) {
        const rows = [{key: KEY, value: ['u1', 0, devices, false]}];
        assert.strictEqual((await call((cb) => provider(collating(rows)).listDevices(KEY, cb))).err.message, UNREADABLE, JSON.stringify(devices));
        warned.length = 0;
        assert.deepStrictEqual((await call((cb) => provider(collating(rows.concat({key: TWO, value: ['u2', 0, [], false]}))).entries(cb))).value.map((e) => e.apiKey), [TWO]);
        assert.strictEqual(warned.length, 1, JSON.stringify(devices));
      }
    } finally { LOG.W = realW; }
  });

  it('an answer that comes after the bound is neither a second callback nor cached: the next lookup asks again', async () => {
    Provider.forTests.lookupMs(20);
    try {
      let asked = 0;
      const late = provider({view: () => { asked++; return new Promise((resolve) => setTimeout(() => resolve({rows: ROWS}), 60)); }});
      let calls = 0;
      let first = null;
      late.authenticate(KEY, 'dev-a', null, null, (err) => { calls++; first = err; });
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.strictEqual(calls, 1);
      assert.match(String(first && first.message), /^CouchDB didn't answer within /);
      assert.strictEqual(late._cache.size, 0, 'the late answer cached nothing');
      await call((cb) => late.authenticate(KEY, 'dev-a', null, null, cb));
      assert.strictEqual(asked, 2, 'asked again');
    } finally { Provider.forTests.lookupMs(null); }
  });

  it('a key holding a lone surrogate (encodeURIComponent refuses it) still gets one answer, the plain failure', async () => {
    const odd = KEY + String.fromCharCode(0xD800);
    let calls = 0;
    let said = null;
    provider({view: () => Promise.reject(new Error(`failed for ${odd}`))}).authenticate(odd, 'd', null, null, (err) => { calls++; said = err; });
    for (let t = 0; t < 5; t++) await tick();
    assert.strictEqual(calls, 1);
    assert.strictEqual(said.message, 'CouchDB lookup failed');
  });

  it('two user documents for one key: refused, never the first one taken; left out of the list too', async () => {
    const rows = [{key: KEY, value: ['u1', 0, [{deviceID: '*'}], false]}, {key: KEY, value: ['evil', 0, [{deviceID: '*'}], true]}, {key: TWO, value: ['u2', 0, [], false]}];
    assert.strictEqual((await call((cb) => provider(collating(rows)).authenticate(KEY, 'dev-a', null, null, cb))).err.message, 'CouchDB has more than one user document for this key');
    const LOG = require('../../lib/logger');
    const realW = LOG.W;
    LOG.W = () => {};
    try {
      assert.deepStrictEqual((await call((cb) => provider(collating(rows)).entries(cb))).value.map((e) => e.apiKey), [TWO]);
    } finally { LOG.W = realW; }
  });

  it('lookups still out on a CouchDB that doesn\'t answer are capped by provider, a burst in one turn included; a slot is freed when its request settles', async () => {
    Provider.forTests.maxWaiting(2);
    Provider.forTests.lookupMs(30);
    const pending = [];
    try {
      let asked = 0;
      const hung = provider({view: () => { asked++; return new Promise((resolve) => pending.push(resolve)); }});
      // (three in one turn: the third refused at once, no request opened for it)
      const runs = ['k-a-0123456789', 'k-b-0123456789', 'k-c-0123456789'].map((k) => call((cb) => hung.authenticate(k, 'd', null, null, cb)));
      const third = await runs[2];
      assert.strictEqual(third.err.message, 'CouchDB isn\'t answering: 2 lookups are still waiting');
      await Promise.all(runs.slice(0, 2));
      assert.strictEqual(asked, 2, 'no further request opened');
      assert.strictEqual(hung._slots.n, 2, 'answered at the bound, still out');
      // (another provider has its own slots)
      const other = provider({view: () => Promise.resolve({rows: []})});
      const o = await call((cb) => other.authenticate('k-d-0123456789', 'd', null, null, cb));
      assert.strictEqual(o.err, null, o.err && o.err.message);
      assert.strictEqual(o.value.ok, false);
      // (the requests settle: their slots freed)
      for (const resolve of pending.splice(0)) resolve({rows: []});
      for (let t = 0; t < 5; t++) await tick();
      assert.strictEqual(hung._slots.n, 0);
      // (asked again, never refused at the cap: its view still hangs, so it ends at the lookup's bound)
      const again = await call((cb) => hung.authenticate('k-e-0123456789', 'd', null, null, cb));
      assert.strictEqual(asked, 3, 'asked again');
      assert.match(String(again.err && again.err.message), /^CouchDB didn't answer within /);
    } finally {
      for (const resolve of pending.splice(0)) resolve({rows: []});
      Provider.forTests.maxWaiting(null);
      Provider.forTests.lookupMs(null);
    }
  });

  it('the list of all users has its own bound', async () => {
    Provider.forTests.listMs(30);
    const pending = [];
    try {
      const r = await call((cb) => provider({view: () => new Promise((resolve) => pending.push(resolve))}).entries(cb));
      assert.match(String(r.err && r.err.message), /^CouchDB didn't answer within 0\.03 s$/);
    } finally { for (const resolve of pending.splice(0)) resolve({rows: []}); Provider.forTests.listMs(null); }
  });

  it('a lookup that fails is answered once, with nano\'s message and status but never the key; a rejection with no reason is said so', async () => {
    const p = provider({view: () => Promise.reject(Object.assign(new Error(`GET /_users/_design/user/_view/byAppKeyWithBasicInfo?key=${encodeURIComponent(JSON.stringify(KEY))} failed: ${KEY}`), {statusCode: 500, request: {uri: `?key=${KEY}`}}))});
    let calls = 0;
    let said = null;
    p.authenticate(KEY, 'dev-a', null, null, (err) => { calls++; said = err; });
    for (let t = 0; t < 5; t++) await tick();
    assert.strictEqual(calls, 1);
    assert.ok(!String(said.message).includes(KEY) && !String(said.message).includes(encodeURIComponent(KEY)), said.message);
    assert.ok(said.message.includes('<key>'), said.message);
    assert.strictEqual(said.statusCode, 500);
    assert.strictEqual(said.request, undefined, 'never nano\'s request, which holds the key');
    // (a key JSON escapes -- an ignorable control character in it -- hidden in its escaped forms too; the code kept)
    const alias = KEY + String.fromCharCode(1);
    const url = `?key=${encodeURIComponent(JSON.stringify(alias))}`;
    const r = provider({view: () => Promise.reject(Object.assign(new Error(`GET ${url} failed (${JSON.stringify(alias)})`), {code: 'ECONNRESET'}))});
    const e2 = (await call((cb) => r.authenticate(alias, 'd', null, null, cb))).err;
    assert.ok(!e2.message.includes('k-ok-0123456789'), e2.message);
    assert.strictEqual(e2.code, 'ECONNRESET');
    // (form-encoded: a key with ~ and ! is written %7E and %21 there, not as encodeURIComponent writes it)
    const tilde = 'k-ok~0123456789!';
    const formed = new URLSearchParams({k: JSON.stringify(tilde)}).toString().slice(2);
    const e3 = (await call((cb) => provider({view: () => Promise.reject(new Error(`GET ?key=${formed} failed`))}).authenticate(tilde, 'd', null, null, cb))).err;
    assert.ok(!e3.message.includes(formed) && !e3.message.includes('0123456789'), e3.message);
    for (const reason of [null, undefined, 0, '']) {
      const q = provider({view: () => Promise.reject(reason)});
      assert.strictEqual((await call((cb) => q.authenticate(KEY, 'dev-a', null, null, cb))).err.message, 'CouchDB lookup failed');
    }
    // (a view that throws, a nano before 7 answering with no promise, an answer with no rows)
    assert.strictEqual((await call((cb) => provider({view: () => { throw new Error('view threw'); }}).authenticate(KEY, 'd', null, null, cb))).err.message, 'view threw');
    assert.strictEqual((await call((cb) => provider({view: () => ({on() {}})}).authenticate(KEY, 'd', null, null, cb))).err.message, 'CouchDB\'s answer has no rows: nano 7 or later is needed');
    assert.strictEqual((await call((cb) => provider({view: () => Promise.resolve({})}).authenticate(KEY, 'd', null, null, cb))).err.message, 'CouchDB\'s answer has no rows');
  });

  it('a CouchDB that never answers: refused at the lookup\'s bound, answered once', async () => {
    Provider.forTests.lookupMs(30);
    const hanging = [];
    try {
      let calls = 0;
      let said = null;
      provider({view: () => new Promise((resolve) => hanging.push(resolve))}).authenticate(KEY, 'dev-a', null, null, (err) => { calls++; said = err; });
      for (let i = 0; i < 200 && calls === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await tick();
      assert.strictEqual(calls, 1);
      assert.match(String(said && said.message), /^CouchDB didn't answer within /);
    } finally { for (const resolve of hanging.splice(0)) resolve({rows: []}); Provider.forTests.lookupMs(null); }
  });

  describe('init-db\'s setUp, through promises', () => {
    const initDb = require('../../lib/couchdb-adapter/init-db');
    // a promise-only stand-in nano: create/get/insert as given, every call seen
    const fakeNano = (seen, {create = () => Promise.resolve({ok: true}), get = () => Promise.reject(Object.assign(new Error('missing'), {statusCode: 404})), insert = () => Promise.resolve({ok: true})} = {}) => () => ({db: {
      create: (name) => { seen.push(['create', name]); return create(); },
      use: (name) => ({
        get: (id) => { seen.push(['get', name, id]); return get(); },
        insert: (doc) => { seen.push(['insert', name, doc._id, doc._rev]); return insert(); }
      })
    }});

    it('creates _users and installs the view', async () => {
      const seen = [];
      await initDb.setUp('http://127.0.0.1:5984', fakeNano(seen));
      assert.deepStrictEqual(seen, [['create', '_users'], ['get', '_users', '_design/user'], ['insert', '_users', '_design/user', undefined]]);
    });

    it('_users there already (412) is no error; a design document there is updated in place, its _rev carried', async () => {
      const seen = [];
      await initDb.setUp('http://127.0.0.1:5984', fakeNano(seen, {create: () => Promise.reject(Object.assign(new Error('exists'), {statusCode: 412})), get: () => Promise.resolve({_id: '_design/user', _rev: '3-abc'})}));
      assert.deepStrictEqual(seen[2], ['insert', '_users', '_design/user', '3-abc']);
    });

    it('a create failing otherwise, or a read failing other than "not there": said as its step, nothing written', async () => {
      const seen = [];
      await assert.rejects(initDb.setUp('http://127.0.0.1:5984', fakeNano(seen, {create: () => Promise.reject(Object.assign(new Error('unauthorized'), {statusCode: 401}))})),
        (e) => e.step === 'failed to create _users db' && e.message === 'unauthorized');
      assert.ok(!seen.some((s) => s[0] === 'insert'));
      const seen2 = [];
      await assert.rejects(initDb.setUp('http://127.0.0.1:5984', fakeNano(seen2, {get: () => Promise.reject(Object.assign(new Error('internal'), {statusCode: 500}))})),
        (e) => e.step === 'failed to read _design/user' && e.message === 'internal');
      assert.ok(!seen2.some((s) => s[0] === 'insert'), 'never written over');
    });
  });
});
