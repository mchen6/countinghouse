'use strict';
const express = require('express');
const Session = require('../session');

// POST /reload-auth (admin only): re-read the auth configuration without a
// restart -- see AuthProvider.prototype.reload. The answer is counts only,
// never keys; a configuration that fails its checks is refused and the
// working one stays (AUTH_RELOAD_INVALID); one reloaded whose id index can't
// be rebuilt is in force with the index as it was (AUTH_RELOAD_INDEX_FAILED).
// lib/auth reloadRefusal names which.
module.exports = function() {
  const router = express.Router();

  router.route('/').post((req, res) => {
    const session = new Session(req, res, 'debug', 'debug', 0, null, null, null);
    // (the grant sets and the id index follow it: lib/auth reloadAuth)
    const auth = require('../auth');
    auth.reloadAuth((err, result, stage) => (err != null
      ? session.callbackWithoutTimer(auth.reloadRefusal(err, stage))
      : session.callbackWithoutTimer(null, result)));
  });
  return router;
};
