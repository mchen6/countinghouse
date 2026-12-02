'use strict';
// The runtime's listing in the official MCP Registry: server.json, and
// package.json's mcpName, which is how the registry checks that the npm
// package is ours. Checked offline against the registry's own schema,
// vendored once:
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

describe('validation 40: the MCP Registry listing holds to the registry\'s schema', () => {
  let validate;
  before(() => { validate = compile(read(SCHEMA_FILE)); });

  it('the vendored schema is the one fetched once, and the registry\'s current version', () => {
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

  it('package.json\'s mcpName is server.json\'s name, and the package listed is this one, shipped with it', () => {
    const p = pkg();
    const s = server();
    assert.strictEqual(p.mcpName, s.name);
    assert.ok(/^io\.github\.mchen6\//.test(s.name), 'under the GitHub account that publishes it');
    assert.deepStrictEqual(s.packages.map((x) => [x.registryType, x.identifier]), [['npm', p.name]]);
    assert.ok(p.files.includes('server.json'), 'shipped in the package');
  });
});
