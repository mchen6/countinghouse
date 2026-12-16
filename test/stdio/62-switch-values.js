'use strict';
// --hardened and --meter: on given alone or as true, off when absent, false
// or --no-..., and any other value stops the start. (What a server does once
// they are on: sandbox 09, metering 11.)
const assert = require('assert');
const path = require('path');
const {spawnSync} = require('child_process');
const minimist = require('minimist');
const {testPort} = require('../helpers/test-env');
const tmpTrees = require('../helpers/test-tmp').forFile(['ch-stdio-62-']);

const ROOT = path.join(__dirname, '..', '..');
const WHAT = 'given alone, or as true or false';

describe('stdio 62: --hardened and --meter take true or false', function() {
  this.timeout(60000);
  const cli = require('../../lib/cli-options');
  after(() => cli.setOptions({workerThread: false}));
  // (as the command line gives them: lib/cli-options.js reads minimist's answer)
  const read = (name, words) => { cli.setOptions(Object.assign(minimist(words), {workerThread: false})); return {on: cli[name], invalid: cli[`${name}Invalid`]}; };

  for (const name of ['hardened', 'meter']) {
    const flag = `--${name}`;
    it(`${flag}: on given alone or as true, off when absent, false or --no-${name}`, () => {
      for (const words of [[flag], [`${flag}=true`], [flag, 'true'], [flag, '--debug'], [flag, flag], [`${flag}=true`, `${flag}=true`], [`${flag}=false`, flag]]) {
        assert.deepStrictEqual(read(name, words), {on: true, invalid: null}, words.join(' '));
      }
      for (const words of [[], [`${flag}=false`], [flag, 'false'], [`--no-${name}`], [flag, `${flag}=false`]]) {
        assert.deepStrictEqual(read(name, words), {on: false, invalid: null}, words.join(' '));
      }
    });

    it(`${flag}: any other value is refused, wherever it stands when the flag is given more than once`, () => {
      for (const [words, value] of [[[`${flag}=1`], 1], [[flag, '0'], 0], [[flag, 'x'], 'x'], [[`${flag}=`], ''], [[`${flag}=on`], 'on'], [[`${flag}=TRUE`], 'TRUE'], [[flag, `${flag}=yes`], 'yes'],
        [[`${flag}=on`, `${flag}=false`], 'on'], [[`${flag}=yes`, `${flag}=true`], 'yes'], [[`${flag}=on`, flag], 'on'], [[`${flag}=false`, `${flag}=x`, `${flag}=true`], 'x']]) {
        assert.deepStrictEqual(read(name, words), {on: false, invalid: {name, value, what: WHAT}}, words.join(' '));
      }
    });

    it(`--no-${name} takes no value: one given with =, true and false included, is refused`, () => {
      for (const value of ['false', 'true', 'x', '']) {
        for (const words of [[`--no-${name}=${value}`], [flag, `--no-${name}=${value}`]]) {
          assert.deepStrictEqual(read(name, words), {on: false, invalid: {name: `no-${name}`, value, what: 'given alone'}}, words.join(' '));
        }
      }
    });

    it(`${flag}: the options a worker is given read the same`, () => {
      for (const on of [true, false]) {
        cli.setOptions({workerThread: false, [name]: on});
        assert.deepStrictEqual([cli[name], cli[`${name}Invalid`]], [on, null]);
      }
    });

    for (const [words, said] of [[[`${flag}=1`], `${flag} must be ${WHAT} (got "1")`], [[flag, 'x'], `${flag} must be ${WHAT} (got "x")`],
      [[`--no-${name}=false`], `--no-${name} must be given alone (got "false")`]]) {
      it(`${words.join(' ')}: the start stops, exit 2, with one line naming the flag and what it takes`, () => {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'framework.js'), '--workerThread', '--moduleSandbox', 'enforce', '--port', String(testPort(9655)), ...words],
          {cwd: tmpTrees.mkdtemp('ch-stdio-62-'), encoding: 'utf8', timeout: 30000});
        assert.strictEqual(r.status, 2, `${r.stdout}\n${r.stderr}`.slice(0, 600));
        assert.deepStrictEqual(r.stderr.split('\n').filter((l) => l.includes(name)), [said]);
      });
    }
  }

  tmpTrees.hooks();
});
