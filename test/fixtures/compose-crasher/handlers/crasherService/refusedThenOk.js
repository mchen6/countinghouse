// Its call is refused by the runtime (composition 25 unloads the callee
// first); it catches that refusal and answers ok. The runtime's note of the
// refusal stays its own: a part that answered never passes it up to its
// caller's failure.
module.exports = async (input, ctx) => {
  try {
    await ctx.call('compose-callee/calleeService.double', {n: 2});
  } catch (e) {
    // (refused, and taken in its stride)
  }
  return {output: {}};
};
