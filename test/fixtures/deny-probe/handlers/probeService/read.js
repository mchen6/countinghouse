// read.js -- reads input.path with the module's fs: the content, or the error code.
// input.url: true reads it as a URL object, input.path resolved against this file's own URL (as a module names a
// file of its own on every platform), not a string.
module.exports = async (input) => {
  try {
    const at = input.url === true ? new URL(input.path, require('url').pathToFileURL(__filename)) : input.path;
    return {output: {content: require('fs').readFileSync(at, 'utf8'), code: null}};
  } catch (e) {
    return {output: {content: null, code: String(e.code)}};
  }
};
