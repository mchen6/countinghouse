'use strict';
// A module's worker: every uncaught error, and every unhandled rejection, is
// taken by the runtime's own handler, Node's capture callback, set at the
// worker's boot before any module code (lib/lean-worker.js), in every
// sandbox mode. Node calls it in place of emitting 'uncaughtException', so a
// module's own listeners are not called. A module cannot set, clear or add a
// capture callback: those functions are replaced at boot by ones that refuse,
// and cannot be replaced again. process.domain is held at null.
//
// Two of Node's events still reach a module's own listeners: a rejection a
// module's 'unhandledRejection' listener takes is that module's to handle
// (one that throws comes here), and 'uncaughtExceptionMonitor' runs before
// the handler. A monitor that throws ends the worker by Node's fatal path.
//
// The handler runs after module code has run, in the realm that code shares:
// it calls only what it took here, at load, and a value of the module's is
// read once, inside a try, and used only as a primitive string.
const ReflectApply = Reflect.apply;
const StringPrototypeSlice = String.prototype.slice;
const StringSlice = (s, a, b) => ReflectApply(StringPrototypeSlice, s, [a, b]);
const StringOf = String;
const ErrorOf = Error;
const ObjectDefine = Object.defineProperty;
const ObjectDescriptor = Object.getOwnPropertyDescriptor;

const UNCAUGHT_MAX = 8192;
const UNREADABLE = '(an error whose stack could not be read)';

// (the text of what was thrown: its stack where that is a string, else the
// value itself where it is a primitive; anything else is a fixed text)
function textOf(e) {
  try {
    if (e !== null && (typeof(e) === 'object' || typeof(e) === 'function')) {
      const stack = e.stack;
      return typeof(stack) === 'string' ? stack : UNREADABLE;
    }
    const text = StringOf(e);
    return typeof(text) === 'string' ? text : UNREADABLE;
  } catch (readErr) {
    return UNREADABLE;
  }
}

function cut(text) {
  if (text.length <= UNCAUGHT_MAX) return text;
  return `${StringSlice(text, 0, UNCAUGHT_MAX)}... (${text.length} characters)`;
}

// stdioOnly(post, port): the port's original postMessage, given only Node's
// stdio messages, each rebuilt from its parts with its type this file's own;
// anything else is dropped.
const STDIO_PAYLOAD = 'stdioPayload';
const STDIO_WANTS_MORE_DATA = 'stdioWantsMoreData';
function stdioOnly(post, port) {
  return (message) => {
    const type = (message !== null && typeof(message) === 'object') ? message.type : undefined;
    if (type === STDIO_PAYLOAD) return ReflectApply(post, port, [{type: STDIO_PAYLOAD, stream: message.stream, chunks: message.chunks}]);
    if (type === STDIO_WANTS_MORE_DATA) return ReflectApply(post, port, [{type: STDIO_WANTS_MORE_DATA, stream: message.stream}]);
    return undefined;
  };
}
const ObjectSymbols = Object.getOwnPropertySymbols;
function stdioPort() {
  const stdout = process.stdout;
  const keys = ObjectSymbols(stdout);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].description === 'kPort') return stdout[keys[i]];
  }
  return null;
}

// install(logError, refusal): sets the handler and locks the functions that
// set it. logError(err) logs one line; refusal(what) returns the
// error a module's call is answered with (and may report it).
function install(logError, refusal) {
  const handler = (e) => {
    let line;
    try {
      line = new ErrorOf(`Uncaught exception in worker thread: ${cut(textOf(e))}`);
    } catch (buildErr) {
      line = null;
    }
    try {
      if (line != null) logError(line);
    } catch (logErr) { /* nothing left to tell it with */ }
  };
  const set = process.setUncaughtExceptionCaptureCallback;
  const has = process.hasUncaughtExceptionCaptureCallback;
  if (typeof(set) !== 'function' || typeof(has) !== 'function') {
    throw new ErrorOf(`module worker: cannot set the uncaught-error handler under Node ${process.version}; not starting`);
  }
  ReflectApply(set, process, [handler]);
  const refuse = (what) => function() { throw refusal(what); };
  const lock = (key, value) => {
    const d = ObjectDescriptor(process, key);
    ObjectDefine(process, key, {value, writable: false, configurable: false, enumerable: d != null ? d.enumerable : false});
  };
  lock('setUncaughtExceptionCaptureCallback', refuse('process.setUncaughtExceptionCaptureCallback'));
  if (typeof(process.addUncaughtExceptionCaptureCallback) === 'function') {
    lock('addUncaughtExceptionCaptureCallback', refuse('process.addUncaughtExceptionCaptureCallback'));
  }
  lock('hasUncaughtExceptionCaptureCallback', () => ReflectApply(has, process, []));
  lock('domain', null);
  // (not found: a Node that moved it; the lockdown then refuses enforce)
  const port = stdioPort();
  if (port != null && typeof(port.postMessage) === 'function') {
    ObjectDefine(port, 'postMessage', {value: stdioOnly(port.postMessage, port), writable: false, configurable: false, enumerable: false});
  }
}

module.exports = {install, stdioOnly, UNCAUGHT_MAX};
