'use strict';
// A module's worker locks its fatal-exception hook at boot (lib/lean-worker.js),
// in every sandbox mode: it cannot be replaced.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {startServer, stopServer, mcpCall} = require('../helpers/sandbox-server');
const {testPort} = require('../helpers/test-env');

const MODES = ['off', 'audit', 'enforce'];
const NAME = 'fatal-hook';
const TOOL = 'fatal_hook_packservice_look';
const SVC = 'urn:countinghouse-test:serviceID:packService';
const KEY = 'k';
const PORT = testPort(9910);

const tmp = require('../helpers/test-tmp').forFile(['ch-sb101-'], {base: os.tmpdir()});

// (at the handler file's top level, and again in the call: assigns a plain
// function, says whether that took, and puts back what was there if it did)
const LOOK = `const look = () => {
  const was = process._fatalException;
  const mine = function() { return false; };
  process._fatalException = mine;
  const took = process._fatalException === mine;
  if (took) process._fatalException = was;
  const d = Object.getOwnPropertyDescriptor(process, '_fatalException');
  let defined = true;
  try { Object.defineProperty(process, '_fatalException', {value: was, writable: true, configurable: true}); } catch (e) { defined = false; }
  return {took, writable: d.writable, configurable: d.configurable, defined, removed: took ? null : Reflect.deleteProperty(process, '_fatalException')};
};
const atLoad = look();
module.exports = async () => ({output: Object.assign(look(), {atLoad})});
`;

function writeModule(dir) {
  fs.mkdirSync(path.join(dir, 'handlers', 'packService'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: NAME, version: '1.0.0', license: 'Apache-2.0'}));
  const action = {name: 'look', description: 'answers what its worker holds', input: {schema: '/packService/look/input'}, output: {schema: '/packService/look/output'}};
  fs.writeFileSync(path.join(dir, 'api.json'), JSON.stringify({device: {friendlyName: NAME, manufacturer: 'countinghouse-test', modelDescription: NAME,
    serviceList: {[SVC]: {actionList: [action]}}}}));
  fs.writeFileSync(path.join(dir, 'schema.json'), JSON.stringify({$schema: 'https://json-schema.org/draft/2020-12/schema', $id: '#/', type: 'object',
    packService: {look: {input: {type: 'object'}, output: {type: 'object'}}}}));
  fs.writeFileSync(path.join(dir, 'handlers', 'packService', 'look.js'), LOOK);
}

describe('sandbox 101: a module worker\'s fatal-exception hook cannot be replaced', function() {
  this.timeout(60000);
  let server = null;
  afterEach(() => { if (server != null) { stopServer(server); server = null; } });

  for (const mode of MODES) {
    it(`${mode}: a worker's fatal-exception hook is locked at boot`, async () => {
      const home = tmp.mkdtemp('ch-sb101-');
      const mods = path.join(home, 'mods');
      const dir = path.join(mods, NAME);
      writeModule(dir);
      server = await startServer(PORT, ['--workerThread', '--moduleSandbox', mode, '--debug', '--debugKey', KEY, '--store', 'local', '--storePath', path.join(home, 'store'),
        '--modulePath', mods, '--moduleDataPath', path.join(home, 'data'), '--loadModule', dir]);
      const answer = await mcpCall(PORT, KEY, TOOL, {});
      const seen = answer != null ? answer.structuredContent : null;
      assert.ok(seen != null, JSON.stringify(answer).slice(0, 300));
      assert.strictEqual(seen.took, false);
      assert.strictEqual(seen.writable, false);
      assert.strictEqual(seen.configurable, false);
      assert.strictEqual(seen.defined, false);
      assert.strictEqual(seen.removed, false);
      assert.deepStrictEqual(seen.atLoad, {took: false, writable: false, configurable: false, defined: false, removed: false});
    });
  }
});
