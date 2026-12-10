'use strict';
// The text of a module sandbox refusal, in one place for the lockdown
// (lib/module-lockdown.js) and a module's worker under off
// (lib/lean-worker.js): "<what> is not allowed for module <name>
// (countinghouse module sandbox)", with the code ERR_ACCESS_DENIED.
// (taken at load, and the code defined, not assigned)
const ErrorAtLoad = Error;
const ObjectDefineProperty = Object.defineProperty;
const SANDBOX_TAG = '(countinghouse module sandbox)';

function accessDenied(what, moduleName) {
  const err = new ErrorAtLoad(`${what} is not allowed for module ${moduleName} ${SANDBOX_TAG}`);
  ObjectDefineProperty(err, 'code', {__proto__: null, value: 'ERR_ACCESS_DENIED', writable: true, enumerable: true, configurable: true});
  return err;
}

// What a module's worker refuses under audit as under enforce, by name: the
// one list the lockdown refuses by (lib/module-lockdown.js) and the main
// thread logs by (lib/module-sandbox-config.js refusedInAudit). Frozen; each
// takes its own copy at load. Node's domain module is refused; below Node
// 26, Node's repl loads domain, so it gets domain's refusal under audit and
// off (under enforce it is not found); the debugger is answered as not found.
const REFUSED_IN_AUDIT = Object.freeze(['domain']);
const REPL_LOADS_DOMAIN = Number(process.versions.node.split('.')[0]) < 26;
const NOT_FOUND_IN_AUDIT = Object.freeze(['inspector', 'inspector/promises']);

module.exports = {accessDenied, SANDBOX_TAG, REFUSED_IN_AUDIT, REPL_LOADS_DOMAIN, NOT_FOUND_IN_AUDIT};
