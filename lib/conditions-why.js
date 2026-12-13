'use strict';
// Why a session's client said "conditions: no" (contract 2's conditionsWhy).
// ch-local's conditions child adds it to a status-ok client line whose
// conditions is "no": exactly {reason} or {reason, at}. reason is one of
// REASONS; at is "~/" and a path under the user's home, at most 200
// characters, with no hidden character. A path outside the home is never
// sent, and the user's name never is (the home is "~").
//
// It reaches the agent's context, and so the model's provider, in the
// settings tool's refusal for a latched session. So it is checked here
// again, whatever the shim and the daemon checked, and a little more
// strictly than the vectors: no "..", no empty segment, no backslash (on
// Windows one is a separator, so "~/..\\.." would leave the home). A why the
// rule refuses is no why, and is never shown.
//
// The rule is lib/conditions-why.json: the published package has no docs/,
// and test/sessions/23 holds the file equal to the shared vectors.
//
//   check(value) -> a copy of {reason, at?}, or null
//   said(why)    -> the refusal's sentence; null: "could not be confirmed"
//   lasting(why) -> whether the client's answer can only be the same for as long as it runs
const RULE = require('./conditions-why.json');

const REASONS = Object.freeze(RULE.reasons.slice());
const HIDDEN = new RegExp(`[${RULE.hiddenClass}]`, 'u');
const MAX_AT = RULE.maxAt;

const isObject = (v) => v != null && typeof(v) === 'object' && !Array.isArray(v);

function check(value) {
  if (!isObject(value) || !Object.keys(value).every((k) => k === 'reason' || k === 'at')) return null;
  if (typeof(value.reason) !== 'string' || !REASONS.includes(value.reason)) return null;
  if (value.at === undefined) return {reason: value.reason};
  const at = value.at;
  if (typeof(at) !== 'string' || !at.startsWith('~/') || Array.from(at).length > MAX_AT || HIDDEN.test(at) || at.includes('\\')) return null;
  const segments = at.slice(2).split('/');
  if (segments.some((s) => s === '' || s === '..')) return null;
  return {reason: value.reason, at: at};
}

// The reason is a token of the closed set, said as it is: one that names
// what was found in the configuration (a hook, a plugin's hook, a project's
// plugin or marketplace) says it could answer forms by itself; every other
// says it could not be checked -- unreadable, past the scan's time, a client
// whose conditions aren't known, a session that isn't interactive, a project
// directory not known, and any reason added later -- never a finding that
// wasn't made.
const FOUND = new Set(['client hook present', 'plugin hook present', 'project plugin or marketplace']);
// (each a reason of the closed set: a finding renamed there is a load-time error, never said as not checked)
for (const r of FOUND) if (!REASONS.includes(r)) throw new Error(`conditions-why: the finding "${r}" is not one of the reasons`);
// The one reason that can't change while the client runs: ch-local takes it from the environment the client's shim was
// started with, before it looks at anything else. A hook or a plugin found can be removed, settings that couldn't be read
// can be read later, and a why that is none says nothing
const LASTING = 'not an interactive session';
if (!REASONS.includes(LASTING)) throw new Error(`conditions-why: "${LASTING}" is not one of the reasons`);
const lasting = (why) => { const w = check(why); return w != null && w.reason === LASTING; };

function said(why) {
  const w = check(why);
  if (w == null) return 'this client could not be confirmed';
  const what = `${w.reason}${w.at !== undefined ? `: ${w.at}` : ''}`;
  return FOUND.has(w.reason) ? `this client's configuration could answer forms by itself (${what})` : `this client's configuration could not be checked (${what})`;
}

module.exports = {check, said, lasting, REASONS};
