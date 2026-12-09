'use strict';
const fs           = require('fs');
const path         = require('path');
const _            = require('lodash');
const isMainThread = require('worker_threads').isMainThread;
const jsonSyntaxWhere = require('./json-syntax-where');

// File-backed device config (previously a CouchDB `device-config` db, view
// `byModuleName` -- see docs/design-decisions.md's
// AuthProvider section for why CouchDB is being retired as a hard
// dependency across the board, not just for auth). Keyed by module name,
// not individual deviceID -- this loads once per module load, before any
// of that module's devices have even come online (module-manager.js calls
// this right after constructing the module instance, before its
// 'deviceonline' events fire), so a per-deviceID key was never actually
// possible here. Not migrated from CouchDB: this repo never had a write
// path to that db either (config had to be hand-inserted directly), so
// there's no existing data to preserve compatibility with beyond the
// `global.DeviceConfig` shape device modules already read.
//
// Split in two for --workerThread (sandbox part 2): the main thread reads
// the file (readDeviceConfig) and hands the parsed config to the worker in
// the load-module message, where applyDeviceConfig sets the global. A worker
// sees only its own /app, /data and /tmp, never the operator's config
// directory.
function readDeviceConfig(opts, moduleName, callback) {
  const configDir  = opts.deviceConfigPath || (`${process.cwd()}/config/devices`);
  const configPath = path.join(configDir, `${moduleName}.json`);

  fs.readFile(configPath, 'utf8', (err, raw) => {
    if (err) {
      // no file for this module is not an error -- just an empty config,
      // same as CouchDB's "no matching row" case was.
      if (err.code === 'ENOENT') return callback(null, null);
      // Under --hardened, Node's permission model grants a folder as it was
      // when the server started: a read under one that wasn't there is
      // refused, never answered "no such file", even once the folder is
      // made. The folder's own stat, which that grant still allows, says
      // which: a folder that isn't there holds no config; one that is was
      // made after the start; a file there, or in its path, is no folder.
      if (err.code === 'ERR_ACCESS_DENIED') {
        return fs.stat(configDir, (statErr, stats) => {
          if (statErr != null && statErr.code === 'ENOENT') return callback(null, null);
          const where = path.resolve(configDir);
          if ((statErr == null && !stats.isDirectory()) || (statErr != null && statErr.code === 'ENOTDIR')) {
            return callback(new Error(`the device config path ${where} is not a folder`));
          }
          if (statErr == null) {
            return callback(new Error(`the device config folder ${where} was made after the server started; ` +
              'it is read once the server restarts'));
          }
          return callback(err);
        });
      }
      return callback(err);
    }

    let config;
    try {
      config = JSON.parse(raw);
    } catch (e) {
      // The location only: a device config holds a module's credentials,
      // and V8's message would quote them.
      return callback(new Error(`${configPath} is not valid JSON${jsonSyntaxWhere(e, raw)}`));
    }
    return callback(null, config);
  });
}

// Sets global.DeviceConfig from a parsed config (null: none for this module).
function applyDeviceConfig(opts, config) {
  if (config == null) {
    // initialize empty global DeviceConfig object in case no data available
    if (global.DeviceConfig == null) global.DeviceConfig = {};
  } else if (isMainThread === true && opts.workerThread === false) {
    // Under single thread mode, we merge all configs into one large object
    // this could cause conflicts in config keys, we should aware user of this pitfall in manual

    // And under single thread mode, we have to restart the whole COUNTINGHOUSE instance to
    // refresh the new config value from disk.

    // Multi-thread mode doesn't have this limit because each worker thread will be recreated
    // when we restart the module, causing new config value being read from disk.
    // (merged into a new object: a config that can't be copied leaves the one there as it was)
    global.DeviceConfig = JSON.parse(JSON.stringify(_.merge({}, global.DeviceConfig, config)));
  } else {
    global.DeviceConfig = JSON.parse(JSON.stringify(config));
  }
}

function loadDeviceConfigFromFile(opts, moduleName, callback) {
  readDeviceConfig(opts, moduleName, (err, config) => {
    if (err) {
      if (global.DeviceConfig == null) global.DeviceConfig = {};
      return callback(err);
    }
    applyDeviceConfig(opts, config);
    return callback();
  });
}

module.exports = loadDeviceConfigFromFile;
module.exports.readDeviceConfig = readDeviceConfig;
module.exports.applyDeviceConfig = applyDeviceConfig;
