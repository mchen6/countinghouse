// Calls compose-crasher's refusedThenOk, which answers ok after the runtime
// refused its own call, then throws an untyped error of its own: its failure
// is its own, and the user's answer says nothing of a refusal made in a part
// that went on and answered. If the part was not refused (the case's premise
// does not hold), it answers ok instead of throwing, so the case fails.
module.exports = async (input, ctx) => {
  const r = await ctx.call('compose-crasher/crasherService.refusedThenOk', {});
  if (r == null || r.output == null || r.output.refused == null) return {output: {}};
  throw new Error('the relay failed on its own');
};
