'use strict';
// lib/module-roles.js: a module given, or a part a scenario brings, whose
// package.json "name" or "version" is not a string is refused, the
// field named and its value never shown. A part whose package.json can't be
// read is refused the same way, the part named; a module given loads by the
// package.json its check read. (The parts are found among the directories
// given, by friendly name, as under --partDir.)
// Pure over temporary module trees: no server.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const roles = require('../../lib/module-roles');

const trees = require('../helpers/test-tmp').forFile(['ch-roles03-'], {base: os.tmpdir()});

// A module directory: package.json (`pkg` merged over the default) and an api.json with one action.
function moduleAt(dir, name, pkg = {}) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(Object.assign({name, version: '1.0.0'}, pkg)));
  const device = {friendlyName: name, serviceList: {'urn:x:serviceID:svc': {actionList: [{name: 'run', description: 'run'}]}}};
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device}));
  return dir;
}

describe('module roles 03: a package.json name or version that is not a string', () => {
  let root;
  beforeEach(() => { root = trees.mkdtemp('ch-roles03-'); });

  for (const field of ['name', 'version']) {
    it(`a module given whose ${field} is not a string is refused, the field named`, () => {
      const odd = moduleAt(path.join(root, 'odd'), 'odd', {[field]: 42});
      const plain = moduleAt(path.join(root, 'plain'), 'plain');
      const {load, refused} = roles.expandLoadList([odd, plain]);
      assert.deepStrictEqual(load.map((m) => m.name), ['plain']);
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0].field, field);
      const why = roles.refusedWhy(refused[0]);
      assert.ok(why.includes(`"${field}" is not a string`) && !why.split(root).join('').includes('42'), why);
    });

    it(`a scenario whose part's ${field} is not a string is refused, the part and the field named`, () => {
      const scenario = moduleAt(path.join(root, 'pack'), 'pack', {countinghouse: {role: 'scenario', calls: ['step/svc.run']}});
      const step = moduleAt(path.join(root, 'step'), 'step', {countinghouse: {role: 'part'}, [field]: 42});
      const plain = moduleAt(path.join(root, 'plain'), 'plain');
      const {load, refused} = roles.expandLoadList([scenario, plain], {partDirs: [step]});
      assert.deepStrictEqual(load.map((m) => m.name), ['plain']);
      assert.strictEqual(refused.length, 1);
      assert.ok(refused[0].field === field && refused[0].part === 'step', JSON.stringify(refused[0]));
      const why = roles.refusedWhy(refused[0]);
      assert.ok(why.includes('pack calls step') && why.includes(`"${field}" is not a string`) && !why.includes('42'), why);
    });
  }

  it('a scenario whose part\'s package.json can\'t be read is refused, the part named', () => {
    const scenario = moduleAt(path.join(root, 'pack'), 'pack', {countinghouse: {role: 'scenario', calls: ['step/svc.run']}});
    const step = moduleAt(path.join(root, 'step'), 'step', {countinghouse: {role: 'part'}});
    fs.writeFileSync(path.join(step, 'package.json'), '{"name": "step",');
    const plain = moduleAt(path.join(root, 'plain'), 'plain');
    const {load, refused} = roles.expandLoadList([scenario, plain], {partDirs: [step]});
    assert.deepStrictEqual(load.map((m) => m.name), ['plain']);
    assert.strictEqual(refused.length, 1);
    assert.ok(refused[0].code === 'LOAD_MODULE_FAIL' && refused[0].part === 'step' && refused[0].field == null, JSON.stringify(refused[0]));
    const why = roles.refusedWhy(refused[0]);
    assert.ok(why === 'pack calls step, whose package.json could not be read', why);
  });

  it('a module given loads by the package.json its check read', () => {
    const flip = moduleAt(path.join(root, 'flip'), 'flip');
    const file = path.join(flip, 'package.json');
    const real = fs.readFileSync;
    let reads = 0;
    // (every read after the first finds a name that is not a string)
    fs.readFileSync = function(p, ...rest) {
      if (p === file && ++reads > 1) return JSON.stringify({name: 42, version: '1.0.0'});
      return real.call(this, p, ...rest);
    };
    let out;
    try { out = roles.expandLoadList([flip]); } finally { fs.readFileSync = real; }
    assert.ok(reads >= 1, 'read');
    assert.deepStrictEqual(out.load.map((m) => m.name), ['flip']);
    assert.strictEqual(out.refused.length, 0);
  });

  it('fieldNotString: a name that is not a string, else a version given that is not one; else none', () => {
    assert.strictEqual(roles.fieldNotString({name: 42, version: '1.0.0'}), 'name');
    assert.strictEqual(roles.fieldNotString({version: '1.0.0'}), 'name');
    assert.strictEqual(roles.fieldNotString({name: 'a', version: [1]}), 'version');
    assert.strictEqual(roles.fieldNotString({name: 'a', version: null}), 'version');
    assert.strictEqual(roles.fieldNotString({name: 'a'}), null);
    assert.strictEqual(roles.fieldNotString({name: 'a', version: '1.0.0'}), null);
  });

  trees.hooks();
});
