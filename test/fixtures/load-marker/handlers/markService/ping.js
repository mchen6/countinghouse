// ping.js -- when the worker loads this file (the module's load), it writes
// /data/loaded in the module's data directory, so a test can tell whether the
// module's load ran.
const fs = require('fs');

fs.writeFileSync('/data/loaded', String(process.pid));

module.exports = async () => ({output: {ok: true}});
