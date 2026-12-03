// The receipt on a tools/call result (local-mode spec §5, as amended by the
// reviewer, 2026-11-11): the Out record counts the module's own text content;
// a scenario's result gains _meta['countinghouse/receipt'] and the sentence as
// a second text block; structuredContent is never touched; a module output
// with a top-level `receipt` is refused RECEIPT_RESERVED.
const assert = require('assert');
const {createUsage} = require('../../lib/usage');
const {finishToolCall, receiptReserved} = require('../../lib/usage/receipt');

const result = (output) => ({isError: false, content: [{type: 'text', text: JSON.stringify(output)}], structuredContent: output});

describe('the receipt on a tools/call result', () => {
  let t;
  beforeEach(() => { t = Date.parse('2026-11-11T10:00:00Z'); });
  const usage = () => createUsage({usageDir: null, pid: 1, startMs: 1, now: () => t++});

  it('a scenario\'s result gains the receipt in _meta and its sentence, structuredContent unchanged', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'ch-pack-ci-failure-triage', tool: 'ci_failure_triage', caller: 'u_a'});
    for (let i = 0; i < 3; i++) u.recordIn(call, {server: 'github', module: 'ch-access-github', tool: 'get_job_logs', bytes: 1000, ms: 1, outcome: 'ok', credential: 'GITHUB_TOKEN'});
    const output = {summary: 'x', coverage: {logsFetched: 3}};
    const r = finishToolCall({usage: u, call, result: result(output), role: 'scenario', tool: 'ci_failure_triage', startedMs: t - 5, now: () => t});
    assert.deepStrictEqual(r.structuredContent, output);
    assert.strictEqual(r.content.length, 2);
    assert.strictEqual(r.content[0].text, JSON.stringify(output));
    assert.match(r.content[1].text, /^read 2\.9 KB in 3 calls to github; \d+ B reached the model\.$/);
    assert.deepStrictEqual(r._meta['countinghouse/receipt'], {calls: 3, bytesIn: 3000, bytesOut: Buffer.byteLength(JSON.stringify(output)), servers: ['github']});
  });

  it('the Out record counts the module\'s text only, not the sentence', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    const text = JSON.stringify({a: 'line1\nline2'});
    finishToolCall({usage: u, call, result: result({a: 'line1\nline2'}), role: 'scenario', tool: 't', startedMs: t, now: () => t});
    const out = u.records().find((r) => r.server === undefined || r.server === null);
    assert.strictEqual(out.bytesOut, Buffer.byteLength(text));
    assert.ok(!Object.keys(out).some((k) => /line/i.test(k)), JSON.stringify(out));
  });

  // M4: an image or audio block's decoded bytes are counted as inlineBytesOut
  // beside the text, and a record without one is written as before
  it('the Out record counts an image or audio block\'s decoded bytes as inlineBytesOut', () => {
    const u = usage();
    const call = u.beginCall({scenario: null, tool: 't', caller: 'u_a'});
    const r = {isError: false, structuredContent: {img: {mimeType: 'image/png', bytes: 5, block: 1}},
      content: [{type: 'text', text: '{"img":{}}'}, {type: 'image', data: Buffer.from('12345').toString('base64'), mimeType: 'image/png'},
        {type: 'audio', data: Buffer.from('ab').toString('base64'), mimeType: 'audio/wav'}]};
    finishToolCall({usage: u, call, result: r, role: 'part', tool: 't', startedMs: t, now: () => t});
    const out = u.records().find((x) => x.server === undefined || x.server === null);
    assert.strictEqual(out.inlineBytesOut, 7);
    assert.strictEqual(out.bytesOut, Buffer.byteLength('{"img":{}}'), 'the text alone');
    const plain = u.beginCall({scenario: null, tool: 't', caller: 'u_a'});
    finishToolCall({usage: u, call: plain, result: result({a: 1}), role: 'part', tool: 't', startedMs: t, now: () => t});
    const second = u.records().filter((x) => x.server === undefined || x.server === null)[1];
    assert.ok(!('inlineBytesOut' in second), JSON.stringify(second));
  });

  it('a scenario\'s receipt carries the inline bytes and its sentence says so', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    u.recordIn(call, {server: 'github', module: 'ch-access-github', tool: 'get_job_logs', bytes: 1000, ms: 1, outcome: 'ok', credential: 'GITHUB_TOKEN'});
    const r = {isError: false, structuredContent: {img: {mimeType: 'image/png', bytes: 2048, block: 1}},
      content: [{type: 'text', text: '{"img":1}'}, {type: 'image', data: Buffer.alloc(2048).toString('base64'), mimeType: 'image/png'}]};
    const out = finishToolCall({usage: u, call, result: r, role: 'scenario', tool: 't', startedMs: t, now: () => t});
    assert.strictEqual(out._meta['countinghouse/receipt'].inlineBytesOut, 2048);
    assert.match(out.content[out.content.length - 1].text, / reached the model, and 2\.0 KB inline \(images, audio, files\)\.$/);
  });

  // M6: an inline resource block's bytes are inline too (they enter the
  // model's context), and a resource link's size is linkedBytesOut
  it('M6: an inline resource block counts as inline, a link\'s size as linkedBytesOut, and the sentence says both', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    u.recordIn(call, {server: 'github', module: 'ch-access-github', tool: 'get_job_logs', bytes: 1000, ms: 1, outcome: 'ok', credential: 'GITHUB_TOKEN'});
    const r = {isError: false, structuredContent: {},
      content: [{type: 'text', text: '{}'},
        {type: 'resource', resource: {uri: 'countinghouse://r/R', mimeType: 'application/pdf', blob: Buffer.alloc(1024).toString('base64')}},
        {type: 'resource_link', uri: 'countinghouse://r/L', name: 'big', mimeType: 'application/pdf', size: 3 * 1024 * 1024}]};
    const out = finishToolCall({usage: u, call, result: r, role: 'scenario', tool: 't', startedMs: t, now: () => t});
    const receipt = out._meta['countinghouse/receipt'];
    assert.deepStrictEqual([receipt.inlineBytesOut, receipt.linkedBytesOut], [1024, 3 * 1024 * 1024]);
    assert.match(out.content[out.content.length - 1].text, / reached the model, and 1\.0 KB inline \(images, audio, files\); 3\.0 MB stored behind links\.$/);
    const rec = u.records().find((x) => x.bytesOut !== undefined);
    assert.strictEqual(rec.linkedBytesOut, 3 * 1024 * 1024);
  });

  it('a module that is not a scenario gets an Out record and no receipt', () => {
    const u = usage();
    const call = u.beginCall({scenario: null, tool: 'plain_svc_go', caller: 'u_a'});
    const r = finishToolCall({usage: u, call, result: result({ok: true}), role: null, tool: 'plain_svc_go', startedMs: t, now: () => t});
    assert.strictEqual(r.content.length, 1);
    assert.ok(r._meta == null || !('countinghouse/receipt' in r._meta));
    assert.strictEqual(u.records().length, 1);
  });

  it('an error result is counted with outcome error, keeps its code, and gets no receipt', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    const err = {isError: true, content: [{type: 'text', text: 'it broke'}], _meta: {'countinghouse/code': 'X'}};
    const r = finishToolCall({usage: u, call, result: err, role: 'scenario', tool: 't', startedMs: t, now: () => t});
    assert.deepStrictEqual(r._meta, {'countinghouse/code': 'X'});
    assert.strictEqual(r.content.length, 1);
    assert.strictEqual(u.records()[0].outcome, 'error');
  });

  it('a module output with a top-level receipt is reserved', () => {
    assert.strictEqual(receiptReserved({output: {receipt: {calls: 1}}}), true);
    assert.strictEqual(receiptReserved({output: {summary: 'x', coverage: {receipt: 1}}}), false, 'only the top level is the runtime\'s');
    assert.strictEqual(receiptReserved({output: 'text'}), false);
    assert.strictEqual(receiptReserved(null), false);
  });

  it('with no call (counting unavailable) the result passes through unchanged', () => {
    const r = result({a: 1});
    assert.strictEqual(finishToolCall({usage: usage(), call: null, result: r, role: 'scenario', tool: 't', startedMs: t, now: () => t}), r);
  });
});

// A failed or refused call that reached a server gets a receipt too (what
// was read, and that only the answer's text reached the model); one that
// read nothing gets none. It names a code only when it is the runtime's
// catalogue code: a module's own code is never named. While a server call
// still runs, the figures are a floor. A success's sentence is unchanged.
describe('the receipt on a failed or refused call', () => {
  const {RESULT_KIND, RESULT_ORIGIN} = require('../../lib/countinghouse-error');
  const {FAILURE_WORDS} = require('../../lib/usage/receipt');
  let t;
  beforeEach(() => { t = Date.parse('2026-12-03T10:00:00Z'); });
  const usage = () => createUsage({usageDir: null, pid: 1, startMs: 1, now: () => t++});
  const failed = (text, code, {origin, kind} = {}) => {
    const r = {isError: true, content: [{type: 'text', text}], ...(code != null ? {_meta: {'countinghouse/code': code}} : {})};
    if (origin != null) r[RESULT_ORIGIN] = origin;
    if (kind != null) r[RESULT_KIND] = kind;
    return r;
  };
  const readOne = (u, call, bytes = 12000) => u.recordIn(call, {server: 'github', module: 'ch-access-github', tool: 'actions_list', bytes, ms: 1, outcome: 'ok', credential: 'GITHUB_TOKEN'});
  const finish = (u, call, r) => finishToolCall({usage: u, call, result: r, role: 'scenario', tool: 'ci_failure_triage', startedMs: t, now: () => t});

  it('a refusal the module raised (kind caller) reads as refused, never naming the module\'s code', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 'ci_failure_triage', caller: 'u_a'});
    readOne(u, call);
    const text = 'RUN_NOT_FOUND: run 9 is not among the last 50 runs of a/b';
    const r = finish(u, call, failed(text, 'RUN_NOT_FOUND', {origin: 'module', kind: 'caller'}));
    assert.strictEqual(r.content.length, 2);
    assert.strictEqual(r.content[0].text, text);
    assert.strictEqual(r.content[1].text, `${FAILURE_WORDS.lead}read 11.7 KB in 1 call to github; ${FAILURE_WORDS.refused}; ${FAILURE_WORDS.tail}`);
    assert.ok(!r.content[1].text.includes('RUN_NOT_FOUND'), r.content[1].text);
    assert.deepStrictEqual(r._meta['countinghouse/receipt'], {calls: 1, bytesIn: 12000, bytesOut: Buffer.byteLength(text), servers: ['github']});
    assert.strictEqual(r._meta['countinghouse/code'], 'RUN_NOT_FOUND');
  });

  it('an error with the runtime\'s catalogue code names it', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    readOne(u, call);
    const r = finish(u, call, failed('the output could not be checked in time', 'VALIDATION_TIMEOUT'));
    assert.strictEqual(r.content[1].text, `${FAILURE_WORDS.lead}read 11.7 KB in 1 call to github; ${FAILURE_WORDS.coded('VALIDATION_TIMEOUT')}; ${FAILURE_WORDS.tail}`);
  });

  it('an error with a module\'s own code, or none, reads as failed, the code never named', () => {
    for (const [code, opts] of [['PROBE_BROKEN', {origin: 'module'}], [undefined, {}], ['RUN_NOT_FOUND', {}]]) {
      const u = usage();
      const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
      readOne(u, call);
      const r = finish(u, call, failed('it broke', code, opts));
      assert.strictEqual(r.content[1].text, `${FAILURE_WORDS.lead}read 11.7 KB in 1 call to github; ${FAILURE_WORDS.failed}; ${FAILURE_WORDS.tail}`, String(code));
      if (code != null) assert.ok(!r.content[1].text.includes(code), r.content[1].text);
    }
  });

  it('a failed or refused call that read nothing gets no receipt', () => {
    for (const opts of [{origin: 'module', kind: 'caller'}, {}]) {
      const u = usage();
      const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
      const r = finish(u, call, failed('no', 'SYSTEM_ERROR', opts));
      assert.strictEqual(r.content.length, 1);
      assert.ok(r._meta['countinghouse/receipt'] === undefined);
    }
  });

  it('a cancelled call\'s failure gets no receipt: no answer is sent to carry it', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    readOne(u, call);
    const r = finishToolCall({usage: u, call, result: failed('no', 'DEVICE_NOT_RESPONDING'), role: 'scenario', tool: 't', startedMs: t, now: () => t, outcome: 'cancelled'});
    assert.strictEqual(r.content.length, 1);
    assert.ok(r._meta['countinghouse/receipt'] === undefined);
    assert.strictEqual(u.records().find((x) => x.server == null).outcome, 'cancelled');
  });

  it('a non-scenario tool\'s failure gets no receipt, as its success gets none', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    readOne(u, call);
    const r = finishToolCall({usage: u, call, result: failed('no', 'SYSTEM_ERROR'), role: null, tool: 't', startedMs: t, now: () => t});
    assert.strictEqual(r.content.length, 1);
  });

  it('a server call still running makes the figures a floor, on a failure and on a success', () => {
    for (const r0 of [failed('timed out', 'SYSTEM_ERROR'), {isError: false, content: [{type: 'text', text: '{}'}]}]) {
      const u = usage();
      const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
      readOne(u, call);
      const release = u.serverCallBegun(call);
      assert.strictEqual(u.serverCallsRunning(call), 1);
      const r = finish(u, call, r0);
      const said = r.content[r.content.length - 1].text;
      assert.ok(said.includes(`${FAILURE_WORDS.floor}read 11.7 KB in 1 call to github ${FAILURE_WORDS.running}`), said);
      assert.strictEqual(r._meta['countinghouse/receipt'].complete, false);
      // the call that ends after the answer: released once, never counted below zero, and never recorded
      release();
      release();
      assert.strictEqual(u.serverCallsRunning(call), 0);
    }
  });

  it('a release taken twice, or for a call never begun, changes nothing', () => {
    const u = usage();
    const call = u.beginCall({scenario: 'p', tool: 't', caller: 'u_a'});
    const a = u.serverCallBegun(call);
    const b = u.serverCallBegun(call);
    a(); a();
    assert.strictEqual(u.serverCallsRunning(call), 1);
    b();
    assert.strictEqual(u.serverCallsRunning(call), 0);
    u.serverCallBegun(999)();
    assert.strictEqual(u.serverCallsRunning(999), 0);
  });
});
