'use strict';
// module-loading 54: when a module's folders are prepared (lib/module-data.js
// ensureDirs, ensureSessionDirs), the module data folder, a module's own
// folder or its sessions folder that other users can write, or that another
// user owns, is warned about, as is a folder above the module data folder
// that other users can write without the sticky bit. No mode or owner is
// changed. Not on Windows (a mode there is only the read-only attribute).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const LOG = require('../../lib/logger');
const moduleData = require('../../lib/module-data');

const SESSION = 'a'.repeat(32);
const writable = (label, p, mode) => `module data: ${label} ${p} can be written by other users (mode ${mode}), who could change or replace what modules keep there. Make it writable only by the user the server runs as, for example: chmod go-w ${p}`;
// (the owner as the Owned line names it: lib/module-data.js ownerText)
const ownerText = (uid) => `user id ${uid}`;
const owned = (label, p, owner) => `module data: ${label} ${p} is owned by another user (${ownerText(owner)}), who can change or replace what modules keep there. Make it owned by the user the server runs as, for example: chown ${os.userInfo().username} ${p}`;
const above = (p, mode) => `module data: ${p}, a folder above the module data folder, can be written by other users (mode ${mode}, no sticky bit), who could replace the module data folder. Make it writable only by its owner, for example: chmod go-w ${p}`;
const modeOf = (p) => (fs.statSync(p).mode & 0o7777);

(process.platform === 'win32' ? describe.skip : describe)('module-loading 54: a module data folder others can write, or another user owns, is warned about', () => {
  const trees = require('../helpers/test-tmp').forFile(['ch-ml54-']);
  trees.hooks();
  let kept = null;
  let said = [];
  before(() => {
    kept = {W: LOG.W};
    LOG.W = (line) => { said.push(String(line)); };
  });
  after(() => { LOG.W = kept.W; });
  beforeEach(() => { said = []; });
  // (only this test's own folders: the ones above its temp tree are the
  // machine's)
  const saidOf = (base) => said.filter((l) => l.includes(base));

  it('the module data folder, a module\'s folder and its sessions folder others can write: each warned about, its mode unchanged', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(path.join(dataRoot, 'm', 'sessions'), {recursive: true});
    fs.chmodSync(dataRoot, 0o777);
    fs.chmodSync(path.join(dataRoot, 'm'), 0o770);
    fs.chmodSync(path.join(dataRoot, 'm', 'sessions'), 0o703);
    await moduleData.ensureSessionDirs(dataRoot, 'm', SESSION);
    assert.deepStrictEqual(saidOf(base), [
      writable('the module data folder', dataRoot, '0777'),
      writable('the folder of module m', path.join(dataRoot, 'm'), '0770'),
      writable('the sessions folder of module m', path.join(dataRoot, 'm', 'sessions'), '0703')]);
    assert.ok(modeOf(dataRoot) === 0o777 && modeOf(path.join(dataRoot, 'm')) === 0o770 && modeOf(path.join(dataRoot, 'm', 'sessions')) === 0o703);
  });

  it('a module\'s start warns about its own folder, not a sessions folder', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(path.join(dataRoot, '@s', 'm', 'sessions'), {recursive: true, mode: 0o700});
    fs.chmodSync(path.join(dataRoot, '@s', 'm'), 0o750 | 0o020);
    fs.chmodSync(path.join(dataRoot, '@s', 'm', 'sessions'), 0o777);
    await moduleData.ensureDirs(dataRoot, '@s/m');
    assert.deepStrictEqual(saidOf(base), [writable('the folder of module @s/m', path.join(dataRoot, '@s', 'm'), '0770')]);
  });

  it('folders owned by another user: each warned about, naming the owner and the server\'s user', async function() {
    // (root's folders are never warned about: run as root, there is no other owner to make here)
    if (process.getuid() === 0) this.skip();
    const base = trees.mkdtemp('ch-ml54-');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(dataRoot, {mode: 0o700});
    const me = process.getuid();
    const getuid = process.getuid;
    // (as if the server ran as another user: these folders are then another's)
    process.getuid = () => me + 1;
    try {
      await moduleData.ensureSessionDirs(dataRoot, 'm', SESSION);
    } finally { process.getuid = getuid; }
    assert.deepStrictEqual(saidOf(base), [
      owned('the module data folder', dataRoot, me),
      owned('the folder of module m', path.join(dataRoot, 'm'), me),
      owned('the sessions folder of module m', path.join(dataRoot, 'm', 'sessions'), me)]);
  });

  it('a folder above the module data folder others can write without the sticky bit is warned about; with it, not', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const open = path.join(base, 'open');
    const dataRoot = path.join(open, 'data');
    fs.mkdirSync(dataRoot, {recursive: true, mode: 0o700});
    fs.chmodSync(open, 0o777);
    await moduleData.ensureDirs(dataRoot, 'm');
    assert.deepStrictEqual(saidOf(base), [above(open, '0777')]);
    said = [];
    fs.chmodSync(open, 0o1777);
    await moduleData.ensureDirs(dataRoot, 'm');
    assert.deepStrictEqual(saidOf(base), []);
    assert.ok(modeOf(open) === 0o1777);
  });

  it('the folders above the data folder\'s real path are judged too, not only those of its path as given', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const open = path.join(base, 'real', 'open');
    fs.mkdirSync(path.join(open, 'data'), {recursive: true, mode: 0o700});
    fs.chmodSync(path.join(base, 'real'), 0o700);
    fs.chmodSync(open, 0o775);
    fs.mkdirSync(path.join(base, 'given'), {mode: 0o700});
    fs.symlinkSync(path.join(open, 'data'), path.join(base, 'given', 'data'));
    await moduleData.ensureDirs(path.join(base, 'given', 'data'), 'm');
    assert.deepStrictEqual(saidOf(base), [above(open, '0775')]);
  });

  it('under --hardened (Node\'s permission model on) the folders above are not checked: no Above line, no error', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const open = path.join(base, 'open');
    const dataRoot = path.join(open, 'data');
    fs.mkdirSync(dataRoot, {recursive: true, mode: 0o700});
    fs.chmodSync(open, 0o777);
    // (as the hardened server sees it: process.permission there; none here)
    assert.ok(!('permission' in process));
    Object.defineProperty(process, 'permission', {value: {has: () => true}, configurable: true});
    let d = null;
    try {
      d = await moduleData.ensureDirs(dataRoot, 'm');
    } finally { delete process.permission; }
    assert.ok(d != null && d.data === path.join(dataRoot, 'm', 'data'));
    assert.deepStrictEqual(saidOf(base), []);
    // (the same folders, the model off: said)
    await moduleData.ensureDirs(dataRoot, 'm');
    assert.deepStrictEqual(saidOf(base), [above(open, '0777')]);
  });

  it('private folders: nothing is warned about', async () => {
    const base = trees.mkdtemp('ch-ml54-');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(dataRoot, {mode: 0o700});
    await moduleData.ensureSessionDirs(dataRoot, 'm', SESSION);
    await moduleData.ensureDirs(dataRoot, 'n');
    assert.deepStrictEqual(saidOf(base), []);
  });
});
