'use strict';
// The language of the runtime's own forms (lib/messages/forms.js), which a
// client shows the user and the model never reads; every other text of the
// runtime is English. The language is the user's `language` in the settings
// file (--settingsFile), which only the user sets, with ch-local at their
// own terminal: countinghouse_settings has no such setting. Its words are
// ch-local's, in --localesPath, read by a name from LANGUAGES alone, at its
// real path in that folder. Both are read at each form, once.
//
// A translation (id -> {en: the hash of the English it was made from,
// text}) is taken only when its English is the table's, and it keeps the
// English's placeholders, in their order and each one the English quotes
// between a matched pair of quotes, its backticked spans and its number of lines,
// holds no hidden character, isn't empty, and is no wider than the
// English's columns plus 20% (a wide character two columns). A line is in
// one language: in the user's when each of its parts has a translation, else
// in English. Anything that can't be read or doesn't pass is English.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LANGUAGES = Object.freeze(['en', 'zh-CN']);
const HIDDEN = new RegExp(`[${require('./conditions-why.json').hiddenClass}\\p{Default_Ignorable_Code_Point}]`, 'u');
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const SPAN = /`[^`]*`/g;

const englishHash = (template) => crypto.createHash('sha256').update(template).digest('hex').slice(0, 16);
const placeholders = (t) => [...t.matchAll(PLACEHOLDER)].map((m) => m[1]);
// (a matched pair of quotes: ASCII's, or a pair the Chinese uses)
const QUOTES = [['"', '"'], ['\u201c', '\u201d'], ['\u300c', '\u300d']];
const quoted = (t) => [...t.matchAll(PLACEHOLDER)].filter((m) => QUOTES.some(([open, close]) => t[m.index - 1] === open && t[m.index + m[0].length] === close)).map((m) => m[1]);
const spans = (t) => t.match(SPAN) || [];
const backticks = (t) => (t.match(/`/g) || []).length;
const same = (a, b) => a.length === b.length && a.every((x, n) => x === b[n]);

// East Asian Wide and Fullwidth, and emoji: two columns; combining marks: none
const WIDE = [[0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x20000, 0x3fffd]];
const EMOJI = [[0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff]];
const COMBINING = [[0x0300, 0x036f], [0x1ab0, 0x1aff], [0x1dc0, 0x1dff], [0x20d0, 0x20ff], [0xfe20, 0xfe2f]];
const within = (ranges, cp) => ranges.some(([lo, hi]) => cp >= lo && cp <= hi);
function columns(text) {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    n += within(COMBINING, cp) ? 0 : within(WIDE, cp) || within(EMOJI, cp) ? 2 : 1;
  }
  return n;
}
const budget = (english) => Math.floor((columns(english) * 12) / 10);
// (no more than two combining marks in a row: the width counts them as none)
function marksPiled(text) {
  let run = 0;
  for (const ch of text) {
    run = within(COMBINING, ch.codePointAt(0)) ? run + 1 : 0;
    if (run > 2) return true;
  }
  return false;
}

function fits(english, text) {
  if (typeof(text) !== 'string' || text === '') return false;
  const lines = (t) => t.split('\n');
  if (lines(text).length !== lines(english).length || lines(text).some((l) => HIDDEN.test(l))) return false;
  if (!same(placeholders(text), placeholders(english)) || !same(spans(text), spans(english)) || backticks(text) !== backticks(english)) return false;
  if (!quoted(english).every((name) => quoted(text).includes(name))) return false;
  return !marksPiled(text) && columns(text) <= budget(english);
}

// The translations in a data file's text that pass: Map id -> text
function load(text, table = require('./messages/forms')) {
  const out = new Map();
  let data;
  try { data = JSON.parse(text); } catch (e) { return out; }
  if (data == null || typeof(data) !== 'object' || Array.isArray(data)) return out;
  for (const [id, entry] of Object.entries(data)) {
    if (!Object.prototype.hasOwnProperty.call(table, id) || entry == null || typeof(entry) !== 'object') continue;
    if (entry.en === englishHash(table[id]) && fits(table[id], entry.text)) out.set(id, entry.text);
  }
  return out;
}

// A file's text, or null: a regular file of at most MAX_BYTES, never
// waiting on a pipe; through a link at its name only with follow
const MAX_BYTES = 1024 * 1024;
function textOf(file, {follow = false} = {}) {
  let fd = null;
  try {
    const {O_RDONLY, O_NONBLOCK, O_NOFOLLOW} = fs.constants;
    fd = fs.openSync(file, process.platform === 'win32' ? 'r' : O_RDONLY | O_NONBLOCK | (follow ? 0 : O_NOFOLLOW));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    const got = fs.readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, got).toString('utf8');
  } catch (e) {
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (e) { /* closed */ }
  }
}

// The user's language, from the settings file: 'en' unless it is one of LANGUAGES
function languageOf(settingsFile) {
  if (typeof(settingsFile) !== 'string') return 'en';
  try {
    // (through a link too, as lib/settings-tool.js reads it)
    const parsed = JSON.parse(textOf(settingsFile, {follow: true}));
    const values = parsed != null && parsed.version === 1 && parsed.values != null && typeof(parsed.values) === 'object' ? parsed.values : {};
    return typeof(values.language) === 'string' && LANGUAGES.includes(values.language) ? values.language : 'en';
  } catch (e) {
    return 'en';
  }
}

// A language's data file's text, or null: <folder>/<language>.json at its
// real path, which must be in the folder's own (a link out of it is none),
// read as textOf reads
function dataFor(language, folder) {
  if (language === 'en' || !LANGUAGES.includes(language) || typeof(folder) !== 'string') return null;
  try {
    const realFolder = require('./hardened-realpaths').realpathSync(folder);
    const real = fs.realpathSync.native(path.join(realFolder, `${language}.json`));
    if (path.dirname(real) !== realFolder) return null;
    return textOf(real);
  } catch (e) {
    return null;
  }
}

// The lines of one form, each [[id, fields], ...] (its parts, joined): each
// in the user's language when every part of it has a translation, else in
// English. settingsFile and localesPath: the runtime's options by default.
function formLines(lines, {settingsFile, localesPath, table = require('./messages/forms')} = {}) {
  const options = require('./cli-options');
  const folder = localesPath !== undefined ? localesPath : options.localesPath;
  // (no words, no language to read: English)
  const language = folder == null ? 'en' : languageOf(settingsFile !== undefined ? settingsFile : options.settingsFile);
  const text = dataFor(language, folder);
  const texts = text == null ? new Map() : load(text, table);
  const fill = (template, id, fields) => template.replace(PLACEHOLDER, (m, name) => {
    if (fields == null || !Object.prototype.hasOwnProperty.call(fields, name)) throw new Error(`${id}: no field ${name}`);
    return String(fields[name]);
  });
  return lines.map((parts) => {
    for (const [id] of parts) if (!Object.prototype.hasOwnProperty.call(table, id)) throw new Error(`no form text ${id}`);
    const translated = texts.size > 0 && parts.every(([id]) => texts.has(id));
    return parts.map(([id, fields]) => fill(translated ? texts.get(id) : table[id], id, fields)).join('');
  });
}

module.exports = {LANGUAGES, MAX_BYTES, englishHash, columns, budget, fits, load, languageOf, dataFor, formLines};
