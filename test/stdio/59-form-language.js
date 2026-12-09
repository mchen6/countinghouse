'use strict';
// The language of the runtime's own forms, server-free: the user's
// `language` in the settings file, and ch-local's words for it in
// --localesPath (lib/locale.js). Anything that can't be read or doesn't pass
// is English; a line is in one language. The words here are made up: each
// English word one wide character, the placeholders and backticked spans
// kept.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const options = require('../../lib/cli-options');
const settingsTool = require('../../lib/settings-tool');
const confirmModule = require('../../lib/settings-confirm');
const locale = require('../../lib/locale');
const FORMS = require('../../lib/messages/forms');
const tmpDirs = require('../helpers/test-tmp').forFile(['ch-s59-']);

const NO_MODULES = {modules: {}};
const MiB = 1024 * 1024;
const CLIENT = {clientInfo: {name: 'claude-code', version: '2.1.323'}, capabilities: {elicitation: {}}, session: 'session-1'};
const WIDE = '\u4e2d';
// each word outside a placeholder or a backticked span: one wide character
const madeUp = (english) => english.split(/(\{[A-Za-z][A-Za-z0-9]*\}|`[^`]*`)/).map((part, n) => (n % 2 === 1 ? part : part.replace(/[A-Za-z']+/g, WIDE))).join('');
const entry = (id, text = madeUp(FORMS[id])) => ({en: locale.englishHash(FORMS[id]), text});
const allEntries = () => Object.fromEntries(Object.keys(FORMS).map((id) => [id, entry(id)]));
const fill = (template, fields) => template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (m, name) => String(fields[name]));

describe('stdio 59: the runtime\'s forms in the user\'s language (lib/locale.js)', function() {
  this.timeout(20000);
  let dir;
  let file;
  let locales;
  let saved;
  const settings = (values) => fs.writeFileSync(file, JSON.stringify({version: 1, values}));
  const words = (data) => fs.writeFileSync(path.join(locales, 'zh-CN.json'), typeof(data) === 'string' ? data : JSON.stringify(data));
  const tool = () => settingsTool.create({mm: NO_MODULES, file, lockWaitMs: 200,
    ceiling: () => ({state: 'none'}),
    mayElicit: async () => ({ok: true, client: {name: 'claude-code', version: '2.1.323'}}),
    applyChange: async (staged) => { options[staged.name] = staged.next; }});
  // (each a fresh start's form: one staged before is no longer in the way)
  const raiseForm = async () => {
    confirmModule.resetForTests();
    settingsTool.resetForTests();
    return (await tool().set('maxOutputBytes', '32MiB', 'settings tool', CLIENT)).inputRequired.inputRequests.approve.params;
  };
  const ENGLISH = {message: fill(FORMS['runtime.form.maxOutputBytes'], {old: '16MiB', new: '32MiB'}), title: FORMS['runtime.form.approve']};
  const MADE_UP = {message: fill(madeUp(FORMS['runtime.form.maxOutputBytes']), {old: '16MiB', new: '32MiB'}), title: madeUp(FORMS['runtime.form.approve'])};
  const shown = (p) => ({message: p.message, title: p.requestedSchema.properties.approve.title});

  beforeEach(() => {
    dir = tmpDirs.mkdtemp('ch-s59-');
    file = path.join(dir, 'home', 'settings.json');
    locales = path.join(dir, 'locales');
    fs.mkdirSync(path.dirname(file));
    fs.mkdirSync(locales);
    saved = {maxOutputBytes: options.maxOutputBytes, requestTimeout: options.requestTimeout, localesPath: options.localesPath};
    Object.assign(options, {maxOutputBytes: 16 * MiB, requestTimeout: 30000, localesPath: locales});
    confirmModule.resetForTests();
    settingsTool.resetForTests();
  });
  afterEach(() => {
    Object.assign(options, saved);
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it('the language the user chose, with words that pass: the form and its button in it', async () => {
    settings({language: 'zh-CN'});
    words(allEntries());
    assert.deepStrictEqual(shown(await raiseForm()), MADE_UP);
    if (process.platform === 'win32') return;
    // (the settings file through a link: read as the settings tool reads it)
    const real = path.join(dir, 'settings-elsewhere.json');
    fs.renameSync(file, real);
    fs.symlinkSync(real, file);
    assert.deepStrictEqual(shown(await raiseForm()), MADE_UP, 'a link');
  });

  it('English: no language, English, one not on the list, a value not text, or no --localesPath', async () => {
    words(allEntries());
    for (const values of [{}, {language: 'en'}, {language: 'fr'}, {language: 'zh-cn'}, {language: ['zh-CN']}]) {
      settings(values);
      assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, JSON.stringify(values));
    }
    settings({language: 'zh-CN'});
    options.localesPath = null;
    assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, 'no --localesPath');
  });

  it('English: no words file, one that is not JSON, not an object, larger than the most read, a pipe, or a link out of the folder', async () => {
    settings({language: 'zh-CN'});
    assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, 'no file');
    for (const text of ['{', '[]', 'null', '"x"', JSON.stringify(Object.assign(allEntries(), {pad: 'x'.repeat(locale.MAX_BYTES)}))]) {
      words(text);
      assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, text.slice(0, 40));
    }
    if (process.platform === 'win32') return;
    // (a pipe in its place: English, never waiting on it)
    fs.rmSync(path.join(locales, 'zh-CN.json'));
    assert.strictEqual(require('child_process').spawnSync('mkfifo', [path.join(locales, 'zh-CN.json')]).status, 0);
    assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, 'a pipe');
    fs.rmSync(path.join(locales, 'zh-CN.json'));
    const outside = path.join(dir, 'zh-CN.json');
    fs.writeFileSync(outside, JSON.stringify(allEntries()));
    fs.symlinkSync(outside, path.join(locales, 'zh-CN.json'));
    assert.deepStrictEqual(shown(await raiseForm()), ENGLISH, 'a link out of the folder');
  });

  it('a file named as no language on the list is never read', async () => {
    settings({language: '../zh-CN'});
    words(allEntries());
    fs.writeFileSync(path.join(dir, 'zh-CN.json'), JSON.stringify(allEntries()));
    assert.deepStrictEqual(shown(await raiseForm()), ENGLISH);
  });

  it('a translation that doesn\'t pass is English, that line alone', async () => {
    settings({language: 'zh-CN'});
    const id = 'runtime.form.maxOutputBytes';
    const english = FORMS[id];
    const bad = {
      'made from other English': {en: locale.englishHash(`${english} `), text: madeUp(english)},
      'a placeholder dropped': entry(id, madeUp(english).replace('{old}', '')),
      'a placeholder added': entry(id, `${madeUp(english)}{other}`),
      'a backtick added': entry(id, `${madeUp(english)}\``),
      'a line added': entry(id, `${madeUp(english)}\n${WIDE}`),
      'a hidden character': entry(id, `${madeUp(english)}\u200b`),
      'empty': entry(id, ''),
      'not text': entry(id, 7),
      'wider than the English and a fifth': entry(id, `${madeUp(english)}${WIDE.repeat(english.length)}`)
    };
    for (const [why, e] of Object.entries(bad)) {
      words(Object.assign(allEntries(), {[id]: e}));
      assert.deepStrictEqual(shown(await raiseForm()), {message: ENGLISH.message, title: MADE_UP.title}, why);
    }
  });

  it('a translation keeps the English\'s order of placeholders, and a matched pair of quotes around each one the English quotes', () => {
    const change = FORMS['runtime.form.module'];
    const own = FORMS['runtime.form.module.ownWords'];
    assert.strictEqual(locale.fits(change, madeUp(change)), true);
    const swapped = madeUp(change).replace('"{old}"', '"{was}"').replace('"{new}"', '"{old}"').replace('"{was}"', '"{new}"');
    assert.strictEqual(locale.fits(change, swapped), false, '{old} and {new} swapped');
    assert.strictEqual(locale.fits(own, madeUp(own)), true);
    assert.strictEqual(locale.fits(own, madeUp(own).replace('"{title}"', '{title}')), false, '{title} without its quotes');
    assert.strictEqual(locale.fits(own, madeUp(own).replace('"{title}"', '"{title}')), false, '{title} with one quote');
    for (const [open, close] of [['\u201c', '\u201d'], ['\u300c', '\u300d']]) {
      assert.strictEqual(locale.fits(own, madeUp(own).replace('"{title}"', `${open}{title}${close}`)), true, `${open}{title}${close}`);
      assert.strictEqual(locale.fits(own, madeUp(own).replace('"{title}"', `${close}{title}${open}`)), false, `${close}{title}${open}`);
    }
    assert.strictEqual(locale.fits(own, madeUp(own).replace('"{title}"', '\u201c{title}\u300d')), false, 'quotes of two kinds');
  });

  it('the widest a translation may be: the English\'s columns and a fifth, a wide character two', () => {
    const english = 'abcdefghij';
    assert.strictEqual(locale.budget(english), 12);
    assert.strictEqual(locale.fits(english, WIDE.repeat(6)), true);
    assert.strictEqual(locale.fits(english, WIDE.repeat(7)), false);
    assert.strictEqual(locale.fits(english, 'x'.repeat(12)), true);
    assert.strictEqual(locale.fits(english, 'x'.repeat(13)), false);
    // (no more than two combining marks in a row: the width counts them as none)
    assert.strictEqual(locale.fits(english, `x${'\u0301'.repeat(2)}`), true);
    assert.strictEqual(locale.fits(english, `x${'\u0301'.repeat(3)}`), false);
  });

  it('a module\'s setting: the line in one language, English when a part of it has no translation', () => {
    settings({language: 'zh-CN'});
    const ch = {pkg: '@acme/weather-tool', version: '1.2.0', setting: 'defaultRepo', old: 'a/b', next: 'c/d', decl: {title: 'The repository to look in'}};
    const fields = {package: ch.pkg, version: ' 1.2.0', setting: 'defaultRepo', old: 'a/b', new: 'c/d'};
    const ofForm = (r) => ({message: r.params.message, title: r.params.requestedSchema.properties.approve.title});
    words(allEntries());
    assert.deepStrictEqual(ofForm(settingsTool.moduleFormFor(ch, 'module.@acme/weather-tool.defaultRepo', file)), {
      message: fill(madeUp(FORMS['runtime.form.module']), fields) + fill(madeUp(FORMS['runtime.form.module.ownWords']), {title: 'The repository to look in'}),
      title: madeUp(FORMS['runtime.form.allow'])});
    const some = allEntries();
    delete some['runtime.form.module.ownWords'];
    words(some);
    assert.deepStrictEqual(ofForm(settingsTool.moduleFormFor(ch, 'module.@acme/weather-tool.defaultRepo', file)), {
      message: fill(FORMS['runtime.form.module'], fields) + fill(FORMS['runtime.form.module.ownWords'], {title: 'The repository to look in'}),
      title: madeUp(FORMS['runtime.form.allow'])});
  });

  it('the language is read from the settings file for each form: changed between two forms, the second follows it', () => {
    const ch = {pkg: '@acme/weather-tool', version: '1.2.0', setting: 'defaultRepo', old: 'a/b', next: 'c/d', decl: {}};
    const fields = {package: ch.pkg, version: ' 1.2.0', setting: 'defaultRepo', old: 'a/b', new: 'c/d'};
    const form = () => {
      const r = settingsTool.moduleFormFor(ch, 'module.@acme/weather-tool.defaultRepo', file);
      return {message: r.params.message, title: r.params.requestedSchema.properties.approve.title};
    };
    const inWords = {message: fill(madeUp(FORMS['runtime.form.module']), fields), title: madeUp(FORMS['runtime.form.allow'])};
    const inEnglish = {message: fill(FORMS['runtime.form.module'], fields), title: FORMS['runtime.form.allow']};
    words(allEntries());
    settings({language: 'zh-CN'});
    assert.deepStrictEqual(form(), inWords);
    settings({language: 'en'});
    assert.deepStrictEqual(form(), inEnglish);
    settings({language: 'zh-CN'});
    assert.deepStrictEqual(form(), inWords);
  });

  it('language is not a setting of the tool: not listed, not set, and kept by a write', async () => {
    settings({language: 'zh-CN'});
    const got = await tool().get();
    assert.ok(!got.settings.some((r) => r.name === 'language'), 'not listed');
    await assert.rejects(tool().set('language', 'en', 'settings tool', CLIENT), (e) => e.code === 'SETTING_UNKNOWN');
    await tool().set('requestTimeout', '20s', 'settings tool', CLIENT);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(written.values.language, 'zh-CN');
    assert.strictEqual(written.values.requestTimeout, 20000);
  });

  it('each English text is the one its words were made from: a changed one is a new hash', () => {
    for (const [id, english] of Object.entries(FORMS)) {
      assert.match(locale.englishHash(english), /^[0-9a-f]{16}$/, id);
      assert.notStrictEqual(locale.englishHash(english), locale.englishHash(`${english}.`), id);
    }
  });
  it('the words\' folder is one of the file broker\'s protected paths, and no module worker is given it', () => {
    const broker = require('../../lib/fs-broker');
    const paths = broker.protectedPaths({localesPath: locales, modulePath: path.join(dir, 'm'), moduleDataPath: path.join(dir, 'd')});
    assert.ok(paths.includes(path.resolve(locales)), JSON.stringify(paths));
    assert.strictEqual(options.getOptions().localesPath, locales);
    assert.ok(!Object.prototype.hasOwnProperty.call(options.getOptionsForWorker(), 'localesPath'));
  });
  tmpDirs.hooks();
});
