// Calls compose-crasher's refusedThenOk, which answers ok after the runtime
// refused its own call, then throws an untyped error of its own: its failure
// is its own, and the user's answer says nothing of a refusal made in a
// part that went on and answered.
module.exports = async (input, ctx) => {
  await ctx.call('compose-crasher/crasherService.refusedThenOk', {});
  throw new Error('the relay failed on its own');
};
