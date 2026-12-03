'use strict';
// The end of a tools/call on a listed module (local-mode spec §5, as amended
// by the reviewer, 2026-11-11). The gateway hands over the MCP result it built:
//   - the Out record counts the module's own text content (every text block
//     of the result as built), never the receipt sentence;
//   - a scenario's successful result gains _meta['countinghouse/receipt'] =
//     {calls, bytesIn, bytesOut, servers}, beside
//     countinghouse/code, and the sentence as a second text block after the
//     module's text. structuredContent is never touched: it is the module's
//     validated output, and a client that checks it against the closed output
//     schema must keep passing;
//   - a scenario's failed or refused result that reached a server gains the
//     same receipt and its own sentence (failedSentence), after the module's
//     text; one that read nothing gains none. A cancelled call has no result
//     to carry one (MCP sends a cancelled request no answer);
//   - a receipt taken while a server call it made still ran says so
//     (complete: false) and its sentence is a floor: a server call that ends
//     after the answer is never recorded. Running means sent (lib/remote
//     counts a server call from the moment it goes out): a hop still on its
//     way to a part whose server call has not gone out yet is not counted. In single-thread mode
//     the call id is the module's own word (not a sandbox, lib/remote), as
//     for its In records;
//   - a failed task keeps no receipt (lib/usage/task.js): job-control keeps
//     nothing a failed run's hook returns;
//   - receiptReserved(data) is true for an output with a top-level
//     `receipt` field. The gateway refuses it RECEIPT_RESERVED only for a
//     scenario's tool, where the runtime adds its own receipt; any other
//     module's `receipt` field passes through untouched (reviewer,
//     2026-11-12: a payments module's receipt is ordinary).
const {textBytes, WORDS} = require('./index');
const {CODES} = require('../error-catalogue');
const {decodedLength} = require('../binary-fields');

// required on first use, then kept (lib/require-once.js): no require() on the call path
const requireOnce = require('../require-once');
const noticesLib = requireOnce(() => require('../notices'));
const {RESULT_KIND, RESULT_ORIGIN} = require('../countinghouse-error');

const RECEIPT_META_KEY = 'countinghouse/receipt';

function receiptReserved(data) {
  const output = data != null && typeof data === 'object' ? data.output : null;
  return output != null && typeof output === 'object' && !Array.isArray(output) && Object.prototype.hasOwnProperty.call(output, 'receipt');
}

// -> the result to send: the same object, with the receipt added for a
// scenario's success, or its failure or refusal that reached a server. `call` null (counting unavailable): unchanged.
// The notices of pack changes (lib/notices.js) for this tool's module, each
// once, after the receipt: in a shared runtime, the calling session's only.
function withNoticesOf(result, module, session) {
  const said = noticesLib().take(module, session);
  if (said.length === 0) return result;
  result.content = [...(Array.isArray(result.content) ? result.content : []), ...said.map((t) => ({type: 'text', text: t}))];
  return result;
}

// takeNotices false: a task's completion (lib/usage/task.js), whose result is
// kept for its receipt only, never sent: the notices stay for a result that is.
// outcome: the Out record's outcome when the caller knows better than the
// result (M19: 'cancelled', one record, whatever the result was)
// A result's Out record fields -- what it sent (text, inline and linked
// bytes), its outcome, an error's code and whose fault --
// the one reading of a result for its record (finishToolCall; a task's
// pass recorded at a stop, lib/usage/task.js outcomeOf).
function outFieldsOf(result) {
  const text = (Array.isArray(result.content) ? result.content : []).filter((c) => c != null && c.type === 'text').map((c) => c.text).join('\n');
  const bytes = textBytes(text);
  // an image or audio block's decoded bytes (M4) and an inline resource
  // block's (M6): what entered the model's context beside the text; a
  // resource link's size is what stayed behind it (M6)
  const blocks = Array.isArray(result.content) ? result.content : [];
  const inlineBytes = blocks
    .filter((c) => c != null && (c.type === 'image' || c.type === 'audio') && typeof(c.data) === 'string')
    .reduce((n, c) => n + decodedLength(c.data), 0) +
    blocks.filter((c) => c != null && c.type === 'resource' && c.resource != null && typeof(c.resource.blob) === 'string')
      .reduce((n, c) => n + decodedLength(c.resource.blob), 0);
  const linkedBytes = blocks.filter((c) => c != null && c.type === 'resource_link' && Number.isInteger(c.size) && c.size > 0)
    .reduce((n, c) => n + c.size, 0);
  const failed = result.isError === true;
  // an error's code, for the report's errors by code (recordOut keeps it only
  // when it reads as a code)
  const code = failed && result._meta != null ? result._meta['countinghouse/code'] : undefined;
  // whose fault, when a module said it is the caller's (toolCallResult's mark)
  const kind = failed && result[RESULT_KIND] === 'caller' ? 'caller' : undefined;
  // The module's refusal, counted apart from errors: an error its module
  // raised itself through ctx.error with kind 'caller' -- it judged the
  // request wrong -- which crossed back as its answer (the gateway's
  // RESULT_ORIGIN mark; a thrown Error, a crash, a timeout or a runtime
  // refusal carries none). Its default kind, the module reporting its own
  // failure, stays an error (MODULE_ERROR); anything unsure is an error.
  const refused = failed && result[RESULT_ORIGIN] === 'module' && kind === 'caller';
  return {bytes, inlineBytes, linkedBytes, outcome: refused ? 'refused' : (failed ? 'error' : 'ok'), code, kind};
}

function finishToolCall({usage, call, result, role, tool, module = null, session = null, takeNotices = true, startedMs, now = Date.now, outcome = undefined}) {
  const withNotices = takeNotices ? withNoticesOf : (r) => r;
  if (call == null || usage == null) return withNotices(result, module, session);
  const fields = outFieldsOf(result);
  // (a refusal is as failed as an error for what the model is sent: only usage tells them apart)
  const failed = fields.outcome === 'error' || fields.outcome === 'refused';
  const receipt = usage.recordOut(call, Object.assign({tool, ms: Math.max(0, now() - startedMs)}, fields, outcome != null ? {outcome} : {}));
  if (role !== 'scenario') return withNotices(result, module, session);
  // A failed or refused call has a receipt only when it reached a server (a
  // server call ended, or one still ran, or a direct peer hop was matched
  // under it, whose part's server calls are not counted): one that read
  // nothing has none.
  // (and a cancelled one has none: no answer is sent to carry it)
  if (failed && (outcome === 'cancelled' || (receipt.calls === 0 && receipt.complete !== false && receipt.directHops !== true))) return withNotices(result, module, session);
  result._meta = {...(result._meta || {}), [RECEIPT_META_KEY]: receipt};
  result.content = [...(Array.isArray(result.content) ? result.content : []), {type: 'text', text: failed ? failedSentence(usage, call, fields) : usage.receiptSentenceOf(call)}];
  return withNotices(result, module, session);
}

// A failed or refused call's sentence: what was read, how the call ended, and
// that only the answer's text reached the model. The runtime's own
// words, after the module's text, never in it. A code is named only when it
// is the runtime's catalogue code: a module's own code is never named (it is
// the module's text, already in the answer). A refusal -- the module's own
// ctx.error with kind 'caller', main's mark (outFieldsOf) -- says so.
function failedSentence(usage, call, fields) {
  const how = fields.outcome === 'refused' ? WORDS.refused
    : (typeof fields.code === 'string' && Object.prototype.hasOwnProperty.call(CODES, fields.code) ? WORDS.coded(fields.code) : WORDS.failed);
  return `${WORDS.lead}${usage.readSentenceOf(call)}; ${how}; ${WORDS.tail}`;
}

module.exports = {finishToolCall, outFieldsOf, receiptReserved, RECEIPT_META_KEY, FAILURE_WORDS: WORDS};
