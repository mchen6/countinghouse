'use strict';
// The runtime's entry for the official MCP Registry: server.json, and
// package.json's mcpName, which is how the registry checks that the npm
// package is ours. Both are kept valid; whether the entry is published is
// the maintainer's decision. Checked offline against the registry's own
// schema, vendored once:
//   test/validation/fixtures-mcp-server-schema-2025-12-11.json
//   from https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
//   (the version the registry's publisher uses), sha256
//   3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0
// Validated with the ajv already in dependencies, in strict mode: a keyword
// or format it doesn't know fails the compile, so a newer schema can't pass
// unread. The one exception is "example", which only describes. Nothing here
// fetches. The versions server.json names are validation 37's.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const ROOT = path.resolve(__dirname, '../..');
const SCHEMA_FILE = path.join(__dirname, 'fixtures-mcp-server-schema-2025-12-11.json');
const SCHEMA_SHA256 = '3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0';
const SCHEMA_ID = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const pkg = () => read(path.join(ROOT, 'package.json'));
const server = () => read(path.join(ROOT, 'server.json'));

// strictRequired is off: the schema's anyOf branches name a required
// property their own branch doesn't define, which is valid JSON Schema
function compile(schema) {
  const ajv = new Ajv({strict: true, strictRequired: false, allErrors: true});
  addFormats(ajv);
  ajv.addKeyword({keyword: 'example'});
  return ajv.compile(schema);
}

// -> 'instancePath keyword' for each error, '' when valid
function problems(validate, value) {
  return validate(value) ? '' : validate.errors.map((e) => `${e.instancePath} ${e.keyword} ${e.message}`).join('\n');
}

// The registry's own checks at publish, which run after the schema's and
// refuse the publish, each named by the code the registry answers with:
// modelcontextprotocol/registry at 0a04a16817d437563b0106b6ec978149ec70ee0e,
// internal/validators/validators.go (ValidateServerJSON's semantic half,
// collectAvailableVariables, validatePackageTransport) and utils.go
// (IsValidRepositoryURL, IsValidTemplatedURL). Where this is stricter, it
// says so. -> [code]
function registryRefusals(s) {
  const out = [];
  const parts = String(s.name || '').split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') out.push('invalid-server-name');
  if (typeof s.title === 'string' && s.title !== '' && s.title.trim() === '') out.push('title-whitespace-only');
  if (s.repository !== undefined) {
    // (stricter: GitLab's form isn't accepted here; neither repository uses it)
    if (s.repository.source !== 'github' || !/^https?:\/\/(www\.)?github\.com\/[\w.-]+\/[\w.-]+\/?$/.test(String(s.repository.url))) out.push('invalid-repository-url');
  }
  if (s.websiteUrl !== undefined && s.websiteUrl !== '') {
    let u = null;
    try { u = new URL(s.websiteUrl); } catch { out.push('website-url-must-be-absolute'); }
    if (u !== null && u.protocol !== 'https:') out.push('website-url-invalid-scheme');
    if (/["'<> \t\n\r]/.test(s.websiteUrl)) out.push('website-url-invalid-characters');
  }
  // (stricter: an exact version, which the registry's range check implies for npm)
  const version = (v) => (v === 'latest' ? ['reserved-version-string'] : /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(v)) ? [] : ['version-looks-like-range']);
  out.push(...version(s.version));
  for (const p of s.packages || []) {
    out.push(...version(p.version));
    if (/ /.test(String(p.identifier))) out.push('package-name-has-spaces');
    const args = [...(p.runtimeArguments || []), ...(p.packageArguments || [])];
    for (const a of args) {
      if (a.type === 'named') {
        if (typeof a.name !== 'string' || a.name === '') out.push('named-argument-name-required');
        else {
          if (/[<> $]/.test(a.name)) out.push('invalid-named-argument-name');
          if (typeof a.value === 'string' && a.value !== '' && a.value.startsWith(a.name)) out.push('argument-value-starts-with-name');
          if (typeof a.default === 'string' && a.default !== '' && a.default.startsWith(a.name)) out.push('argument-default-starts-with-name');
        }
      } else if (a.type === 'positional') {
        if (a.value === undefined && !a.valueHint) out.push('positional-argument-value-or-hint-required');
      } else out.push('invalid-argument-type');
    }
    const t = p.transport || {};
    if (t.type === 'stdio') {
      if (t.url) out.push('stdio-transport-url-not-empty');
    } else if (t.type === 'streamable-http' || t.type === 'sse') {
      if (!t.url) out.push('streamable-transport-url-required');
      else {
        // a {var} resolves to an environment variable's name, an argument's
        // name exactly as written ("--port"), or an argument's valueHint --
        // never an argument's own "variables" map
        const names = new Set([...(p.environmentVariables || []).map((e) => e.name), ...args.flatMap((a) => [a.name, a.valueHint])].filter((n) => typeof n === 'string' && n !== ''));
        const vars = [...t.url.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        // (and the URL, its templates filled as the registry fills them, is http(s) with a host)
        const filled = t.url.replaceAll('{host}', 'example.com').replaceAll('{port}', '8080').replace(/:(\{[^}]+\})(\/|$)/g, ':8080$2').replace(/\{[^}]+\}/g, 'placeholder');
        let u = null;
        try { u = new URL(filled); } catch { /* refused below */ }
        if (!vars.every((v) => names.has(v)) || u === null || !['http:', 'https:'].includes(u.protocol) || u.hostname === '') out.push('invalid-templated-url');
      }
    } else out.push('unsupported-transport-type');
  }
  return out;
}

// each refusal, from server.json changed in one place -> [[what, code]]
const REFUSED = [
  ['two slashes in the name', (s) => { s.name += '/x'; }, 'invalid-server-name'],
  ['a title of spaces', (s) => { s.title = '  '; }, 'title-whitespace-only'],
  ['a repository URL at a branch', (s) => { s.repository.url = 'https://github.com/mchen6/x/tree/main'; }, 'invalid-repository-url'],
  ['an http website', (s) => { s.websiteUrl = 'http://example.invalid/'; }, 'website-url-invalid-scheme'],
  ['a website with a space', (s) => { s.websiteUrl = 'https://example.invalid/a b'; }, 'website-url-invalid-characters'],
  ['a relative website', (s) => { s.websiteUrl = 'example.invalid'; }, 'website-url-must-be-absolute'],
  ['"latest"', (s) => { s.version = 'latest'; }, 'reserved-version-string'],
  ['a range', (s) => { s.packages[0].version = '^1.0.0'; }, 'version-looks-like-range'],
  ['a package name with a space', (s) => { s.packages[0].identifier = 'a b'; }, 'package-name-has-spaces'],
  ['a stdio URL', (s) => { s.packages[0].transport = {type: 'stdio', url: 'http://127.0.0.1:1/mcp'}; }, 'stdio-transport-url-not-empty'],
  ['an http transport with no URL', (s) => { s.packages[0].transport = {type: 'streamable-http'}; }, 'streamable-transport-url-required'],
  ['a URL variable nothing names', (s) => { s.packages[0].transport = {type: 'streamable-http', url: 'http://{nowhere}/mcp'}; }, 'invalid-templated-url'],
  ['a URL variable only an argument\'s own variables map names', (s) => {
    s.packages[0].transport = {type: 'streamable-http', url: 'http://127.0.0.1:{p}/mcp'};
    s.packages[0].runtimeArguments = [{type: 'named', name: '--port', variables: {p: {default: '1'}}}];
  }, 'invalid-templated-url'],
  ['a flag name with its value', (s) => { (s.packages[0].runtimeArguments ||= []).push({type: 'named', name: '--debug 1'}); }, 'invalid-named-argument-name'],
  ['a default that repeats the flag', (s) => { (s.packages[0].runtimeArguments ||= []).push({type: 'named', name: '--debug', default: '--debug=1'}); }, 'argument-default-starts-with-name'],
  ['a positional with neither value nor valueHint', (s) => { (s.packages[0].packageArguments ||= []).push({type: 'positional'}); }, 'positional-argument-value-or-hint-required'],
];

describe('validation 40: the MCP Registry entry holds to the registry\'s schema and its checks at publish', () => {
  let validate;
  before(() => { validate = compile(read(SCHEMA_FILE)); });

  it('the vendored schema is the one fetched once, pinned by its sha256 and $id', () => {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(SCHEMA_FILE)).digest('hex');
    assert.strictEqual(digest, SCHEMA_SHA256);
    assert.strictEqual(read(SCHEMA_FILE).$id, SCHEMA_ID);
  });

  it('strict mode is real: a keyword ajv doesn\'t know fails the compile', () => {
    assert.throws(() => compile({type: 'object', uniqueThings: true}), /unknown keyword: "uniqueThings"/);
  });

  it('server.json names that schema and holds to it', () => {
    assert.strictEqual(server().$schema, SCHEMA_ID, 'the schema it names is the one it is checked against');
    assert.strictEqual(problems(validate, server()), '');
  });

  it('the check is real: no description, "latest" for a version, or a long description is refused', () => {
    const {description, ...noDescription} = server();
    assert.ok(description.length > 0);
    assert.match(problems(validate, noDescription), /required must have required property 'description'/);
    const latest = server();
    latest.packages[0].version = 'latest';
    assert.match(problems(validate, latest), /^\/packages\/0\/version not /m);
    const long = server();
    long.description = 'x'.repeat(101);
    assert.match(problems(validate, long), /^\/description maxLength /m);
  });

  it('server.json passes the registry\'s own checks at publish, which run after the schema\'s', () => {
    assert.deepStrictEqual(registryRefusals(server()), []);
  });

  it('those checks are real: server.json changed in one place is refused for that alone', () => {
    for (const [what, change, code] of REFUSED) {
      const s = server();
      change(s);
      assert.deepStrictEqual(registryRefusals(s), [code], what);
    }
  });

  it('package.json\'s mcpName is server.json\'s name, and the package listed is this one, shipped with it', () => {
    const p = pkg();
    const s = server();
    assert.strictEqual(p.mcpName, s.name);
    assert.ok(/^io\.github\.mchen6\//.test(s.name), 'under the GitHub account the name belongs to');
    assert.deepStrictEqual(s.packages.map((x) => [x.registryType, x.identifier]), [['npm', p.name]]);
    assert.ok(p.files.includes('server.json'), 'shipped in the package');
  });
});
