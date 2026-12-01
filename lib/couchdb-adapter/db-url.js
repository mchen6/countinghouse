'use strict';
// --dbUrl as init-db, the CouchDB provider and the start all check it before anything uses or prints it: Node's own
// dump of a URL it can't parse prints it whole, and the start line logs a URL that parses with no user or password as
// it is. So a URL is refused unless it parses, is http: or https:, and, holding an "@", parses with a user (an "@" read
// as part of the path or host means a password was taken for them: admin:1234/<password>@host, or no "http://").
// -> null, or the refusal's words.
const NOT_A_URL = '--dbUrl is not a valid URL: check its port, and percent-encode any / ? # @ or : in its user and password';
const NO_SCHEME = '--dbUrl must begin with http:// or https://';

function dbUrlProblem(url) {
  let u;
  try { u = new URL(url); } catch (e) { return NOT_A_URL; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return NO_SCHEME;
  if (u.username === '' && u.password === '' && String(url).includes('@')) return NOT_A_URL;
  return null;
}

module.exports = {dbUrlProblem, NOT_A_URL, NO_SCHEME};
