'use strict';
const {cutAt, moduleText} = require('./module-text');

const MAX = 4096;
const NO_MESSAGE = '(an error with no message)';

// err -> {message, code}: message, the error's own where it is text (a
// thrown string's too), cut and cleaned; code, its code where that is text,
// cut only (compared as it was thrown)
function workerError(err) {
  let message = NO_MESSAGE;
  let code;
  try {
    if (typeof(err) === 'string') {
      message = moduleText(err, MAX);
    } else if (err != null && (typeof(err) === 'object' || typeof(err) === 'function')) {
      const m = err.message;
      if (typeof(m) === 'string') message = moduleText(m, MAX);
      const c = err.code;
      if (typeof(c) === 'string') code = cutAt(c, MAX);
    }
  } catch (readErr) {
    message = NO_MESSAGE;
    code = undefined;
  }
  if (message === '') message = NO_MESSAGE;
  return {message, code};
}

module.exports = {workerError, MAX, NO_MESSAGE};
