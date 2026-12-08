'use strict';
// The runtime's own words in the forms a client shows the user
// (lib/settings-tool.js formFor and moduleFormFor), never to the model: id
// -> template, each {name} a value filled in as it is (lib/locale.js). The
// one table a translation is checked against.
module.exports = Object.freeze({
  'runtime.form.maxOutputBytes': 'Allow countinghouse tools to return up to {new} per call (now {old})? This applies until your client restarts countinghouse.',
  'runtime.form.requestTimeout': 'Allow countinghouse tool calls to run for up to {new} (now {old})? This applies until your client restarts countinghouse.',
  'runtime.form.enabled': 'Turn on {module} {version} in countinghouse for all your sessions? It stays on, now and after a restart, until it is turned off.',
  'runtime.form.session.maxOutputBytes': 'Allow countinghouse tools to return up to {new} per call in this session (now {old})? This applies to this session only, until it ends.',
  'runtime.form.session.requestTimeout': 'Allow countinghouse tool calls to run for up to {new} in this session (now {old})? This applies to this session only, until it ends.',
  'runtime.form.all.maxOutputBytes': 'Allow countinghouse tools in all your sessions to return up to {new} per call (now {old})? This changes the setting for every session, now and after a restart.',
  'runtime.form.all.requestTimeout': 'Allow countinghouse tool calls in all your sessions to run for up to {new} (now {old})? This changes the setting for every session, now and after a restart.',
  'runtime.form.approve': 'Approve',
  // (a module's setting: {version} is " <version>", or nothing when none is known)
  'runtime.form.module': 'Change {package}{version}\'s setting {setting} from "{old}" to "{new}"? This applies to every session of this user.',
  'runtime.form.module.ownWords': ' The module describes it, in its own words, as: "{title}".',
  'runtime.form.allow': 'Allow'
});
