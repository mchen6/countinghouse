'use strict';
// What a refusal of a prompt argument not in its form says of it, in one
// place: lib/mcp/prompts.js refusalOf builds the refusal with it, and
// validation's warning (lib/declarations.js) says with it what a refusal will
// show, so the two can't disagree (the medium on the pattern warning).
// The argument is named with its description, the module's words, cleaned as
// prompts/list's are (every hidden character a space), its \n and \t spaces,
// and said to be the module's, as a JSON string, so it can't end its own
// quotes. It is quoted only whole: one that is blank once cleaned, longer than
// DECLARED_TEXT_MAX, or past what is left of the refusal's bound, isn't, and
// the refusal shows its error (the pattern) instead.
const specText = require('./spec-text');
const {declaredText, DECLARED_TEXT_MAX} = require('./schema-safety');

// the gateway's bound on a refusal's whole text, less its lead
const MAX_REFUSAL_CHARS = 2048 - 'invalid arguments: '.length;

// -> {text, description} (the refusal's words for it, and the description as
// they quote it), or null: the error is shown instead. left: what is left of
// the refusal's bound (one argument refused alone: all of it).
function described(name, description, left = MAX_REFUSAL_CHARS) {
  const cleaned = typeof(description) === 'string' ? specText.cleanText('argument', 'description', description).replace(/[\n\t]/g, ' ') : '';
  if (cleaned.trim() === '' || cleaned.length > DECLARED_TEXT_MAX) return null;
  const text = `${JSON.stringify(declaredText(name))} is not in the form it takes; the module describes it, in its own words, as: ${JSON.stringify(cleaned)}`;
  return text.length <= left ? {text, description: cleaned} : null;
}

module.exports = {described, MAX_REFUSAL_CHARS};
