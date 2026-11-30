'use strict';
const express = require('express');

// POST /shutdown (admin): answered 202 {ok: true, draining: true} first, then
// the runtime stops through its drain (lib/shutdown.js): the calls running
// answered and charged, the subscriptions ended gracefully (a step the route
// manager gives the drain), then the exit.
module.exports = function() {
  const router = express.Router();

  router.route('/').post((req, res) => {
    let gone = false;
    const go = () => {
      if (gone) return;
      gone = true;
      require('../shutdown').drainThenExit(0);
    };
    res.once('finish', go);
    res.once('close', go);
    res.status(202).json({ok: true, draining: true});
  });
  return router;
};
