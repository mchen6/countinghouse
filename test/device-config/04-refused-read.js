'use strict';
// The device config reader when its read is refused (Node's permission
// model, under --hardened: test/sandbox/96 starts a server for it): the
// config folder's own stat decides. fs is stubbed, so every OS runs these.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const deviceConfig = require('../../lib/device-config');

describe('device-config 04: a refused read, decided by the folder\'s own stat', () => {
  let real = null;
  const dir = path.join(os.tmpdir(), 'dc04-unit', 'devices');
  let readErr = null;
  let statErr = null;
  let isDir = true;
  let stats = 0;
  let statted = null;
  before(() => {
    real = {readFile: fs.readFile, stat: fs.stat};
    fs.readFile = (p, enc, cb) => setImmediate(() => cb(readErr));
    fs.stat = (p, cb) => { stats += 1; statted = p; setImmediate(() => cb(statErr, statErr == null ? {isDirectory: () => isDir} : undefined)); };
  });
  after(() => {
    fs.readFile = real.readFile;
    fs.stat = real.stat;
  });
  beforeEach(() => { stats = 0; statted = null; isDir = true; });
  const read = () => new Promise((resolve) => deviceConfig.readDeviceConfig({deviceConfigPath: dir}, 'm', (err, config) => resolve({err, config})));
  const coded = (code) => Object.assign(new Error(`stub ${code}`), {code});

  it('refused, and the folder is not there: no config, no error', async () => {
    readErr = coded('ERR_ACCESS_DENIED');
    statErr = coded('ENOENT');
    const r = await read();
    assert.ok(statted === dir, String(statted));
    assert.ok(r.err == null && r.config === null, String(r.err));
    assert.strictEqual(stats, 1);
  });

  it('refused, and the folder is there: an error naming the folder', async () => {
    readErr = coded('ERR_ACCESS_DENIED');
    statErr = null;
    const r = await read();
    assert.ok(statted === dir, String(statted));
    assert.ok(r.err != null && r.err.message.includes(dir) && /made after the server started/.test(r.err.message), String(r.err));
  });

  it('refused, and the path is a file: an error saying it is not a folder', async () => {
    readErr = coded('ERR_ACCESS_DENIED');
    statErr = null;
    isDir = false;
    const r = await read();
    assert.ok(statted === dir, String(statted));
    assert.ok(r.err != null && r.err.message.includes(dir) && /is not a folder/.test(r.err.message), String(r.err));
  });

  it('refused, and a file is in the path: an error saying it is not a folder', async () => {
    readErr = coded('ERR_ACCESS_DENIED');
    statErr = coded('ENOTDIR');
    const r = await read();
    assert.ok(statted === dir, String(statted));
    assert.ok(r.err != null && r.err.message.includes(dir) && /is not a folder/.test(r.err.message), String(r.err));
  });

  it('refused, and the folder\'s stat fails another way: the read\'s own error', async () => {
    readErr = coded('ERR_ACCESS_DENIED');
    statErr = coded('EACCES');
    const r = await read();
    assert.ok(statted === dir, String(statted));
    assert.ok(r.err != null && r.err.code === 'ERR_ACCESS_DENIED', String(r.err));
  });

  it('another read error: that error, and no stat', async () => {
    readErr = coded('EACCES');
    statErr = coded('ENOENT');
    const r = await read();
    assert.ok(r.err != null && r.err.code === 'EACCES', String(r.err));
    assert.strictEqual(stats, 0);
  });
});
