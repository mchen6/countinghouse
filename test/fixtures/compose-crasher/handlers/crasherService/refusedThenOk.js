// Its call is refused by the runtime (composition 25 unloads the callee
// first); it catches that refusal and answers ok, saying the code it caught.
// The runtime's note of the refusal stays its own: a part that answered never
// passes it up to its caller's failure.
module.exports = async (input, ctx) => {
  let refused = null;
  try {
    await ctx.call('compose-callee/calleeService.double', {n: 2});
  } catch (e) {
    refused = (e != null && typeof(e.code) === 'string') ? e.code : 'unknown';
  }
  return {output: {refused: refused}};
};
