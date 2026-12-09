'use strict';
// A --redisUrl, read by the WHATWG URL parser, never the legacy url.parse, which prints an invalid URL whole -- password
// and all -- as a deprecation warning (DEP0170), and reads a port that is no number as none, so a client falls back to
// Redis's default port. Every reader of --redisUrl takes it from here: the start's check, the store's clients
// (lib/redis-resilient.js), the job queue, the meter CLI and the module sandbox's denied set.
//
// node_redis (lib/redis-resilient.js) and the job queue's ioredis are given the connection this one parse names
// (connectionOf), never the string. A URL the legacy url.parse, which node_redis once read it with, would read another
// way is still not taken, so no reader of it reaches another Redis than the one checked: only a host of letters,
// digits, dots and dashes, or a bracketed IPv6 address, a user and password that decode, and no character the two
// read differently (a tab, a space, a backslash, a '#'). A Unix socket is given as its absolute path itself; one that
// begins "//" or "/\" url.parse reads as a host, and it isn't a Redis URL here.
//
// Refused, each with its own line, because node_redis would otherwise connect somewhere the runtime never checked:
// - port 0. node_redis dials 6379 for it.
// - unix: and redis+unix: URLs. node_redis reads their path as a database name and connects to 127.0.0.1:6379.
// - a database in the path (redis://host:6379/5). node_redis lets it override every store client's own database.
// - a query (redis://host:6379/?path=...). node_redis makes each of its keys a client option: a path, a password, a
//   database.
// A refusal shows the URL's scheme, host, port and path, never its user, password or query (#669).
const PLAIN_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/;

// What a refusal says of a URL that isn't one: the option, never its value
const NOT_A_REDIS_URL = '--redisUrl is not a valid Redis URL (redis:// or rediss://[user:password@]host[:port])';

// (string) -> {url: URL} | {socket: path} | {refused: line} | null (not a Redis URL at all)
function readRedisUrl(text) {
  if (typeof(text) !== 'string' || text === '') return null;
  // (a path whose first two characters url.parse reads as "//" is a host to node_redis: //host:port/5, /\host, and
  // ///path, which goes to 127.0.0.1:6379)
  if (text.startsWith('/')) return /^\/[^/\\]/.test(text) ? {socket: text} : null;
  let u;
  try { u = new URL(text); } catch (e) { return null; }
  // (what a refusal may show of it: "…@" for a user or password, "?…" for a query)
  const userinfo = (u.username !== '' || u.password !== '') ? '…@' : '';
  // (an '@' after the authority: a userinfo holding an unencoded '/', '?' or '#', where WHATWG ends the authority,
  // so the password with it is read as the path, the query or the fragment, and the user, before a password of
  // digits, as the host. No refusal may show any of it)
  if (`${u.pathname}${u.search}${u.hash}`.includes('@')) return null;
  if (u.protocol === 'redis+unix:' || u.protocol === 'unix:') {
    const socket = socketOf(u);
    if (socket == null) return null;
    // (a path to paste only when it is absolute: the start refuses a relative one)
    const word = socket.startsWith('/') ? shellWord(socket) : null;
    // (as given: unix:run/x has no "//", and showing one would name "run" as a host)
    const slashes = u.href.slice(u.protocol.length).startsWith('//') ? '//' : '';
    return {refused: `--redisUrl ${u.protocol}${slashes}${userinfo}${u.host}${u.pathname}${u.search !== '' ? '?…' : ''} isn't a form the store can use. ` +
      `Give the socket's path itself${word != null ? ` (--redisUrl ${word})` : ''}. Earlier versions sent the store's data with this ` +
      'form to database 0 of the Redis at 127.0.0.1:6379, if one was there.', socket};
  }
  if ((u.protocol !== 'redis:' && u.protocol !== 'rediss:') || !PLAIN_HOST.test(u.host.replace(/:\d+$/, ''))) return null;
  // (what the two parsers read differently: WHATWG drops a tab or newline and keeps a backslash, url.parse makes a
  // backslash a slash; a '#' ends the authority, where a password might hold one)
  if (/[\u0000-\u0020\u007f\\#]/.test(text)) return null;
  try { decodeURIComponent(u.username); decodeURIComponent(u.password); } catch (e) { return null; }
  const base = `${u.protocol}//${userinfo}${u.host}`;
  // (what to give: the operator's own URL without what is refused, their user and password where "…" shows)
  const yours = userinfo !== '' ? ', with your own user and password where it shows …' : '';
  const give = userinfo !== '' ? `${base} (with your own user and password where it shows …)` : base;
  // (port 0, however written -- WHATWG reads :00000 as 0: node_redis dials 6379 for it, ioredis 0, and the denied
  // set would hold 0, so a module could reach the Redis on 6379)
  if (u.port === '0') {
    return {refused: `--redisUrl ${base} names port 0, which no connection can reach. The store would have dialed ` +
      `port 6379 instead. Give the port the Redis listens on (${u.protocol}//${userinfo}${u.hostname}:<port>${yours}).`, url: u};
  }
  // (the path as written, which node_redis reads: WHATWG removes dot segments, so /5/.. is / to it and the database
  // "5/.." to node_redis)
  const path = /^[^:]*:\/\/[^/?]*([^?]*)/.exec(text)[1];
  if (u.search !== '' || text.includes('?')) {
    const instead = userinfo !== '' ? `${give}.` :
      `${base}, with a user and password, if they are needed, before the host (${u.protocol}//<user>:<password>@${u.host}).`;
    return {refused: `--redisUrl ${base}${path}?… can't carry options: the store sets its own. Give ${instead}`, url: u};
  }
  if (path !== '' && path !== '/') {
    return {refused: `--redisUrl ${base}${path} can't choose a database: the store uses its own. Give ${give}.`, url: u};
  }
  // (a user with no password: node_redis sends no AUTH and ioredis "AUTH <user> ''", so the store and the job queue
  // would be two users; and redis://<password>@host once sent its name as the password)
  if (u.username !== '' && u.password === '') {
    return {refused: `--redisUrl ${base} names a user with no password. Give the password with it ` +
      `(${u.protocol}//<user>:<password>@${u.host}), or a password alone as ${u.protocol}//:<password>@${u.host}. ` +
      'For a Redis user that needs no password, give any password.', url: u};
  }
  return {url: u};
}

// A path as a shell takes it whole: itself when no character in it splits or expands; else in single quotes; null when
// it holds a single quote or anything but printable ASCII -- a control character, which would reach the terminal raw;
// a format or line-separator character (U+202E, a zero-width space, U+2028), or a letter that looks like another,
// which would show other than it runs (the refusal then names no command to paste)
function shellWord(p) {
  if (/^[A-Za-z0-9_/.,:@%+=-]+$/.test(p)) return p;
  return /^[\x20-\x26\x28-\x7e]+$/.test(p) ? `'${p}'` : null;
}

// A unix: URL's socket path, decoded (a space is %20 in the URL, and the socket's real name has the space), or null
function socketOf(u) {
  if (u.pathname === '' || u.pathname === '/') return null;
  try { return decodeURIComponent(u.pathname); } catch (e) { return null; }
}

// (string) -> {url: URL} | {socket: path}, or null when it isn't one the runtime connects to
function redisUrlOf(text) {
  const read = readRedisUrl(text);
  return read == null || read.refused != null ? null : read;
}

// What a client connects with, from this parse (redisUrlOf's answer): the socket's path, or the host and port, the
// user and password decoded, and TLS for rediss:. node_redis (lib/redis-resilient.js) and BullMQ's ioredis
// (lib/job-control.js) are given these, never the URL string, so no second parser reads it: url.parse decodes the
// user and password before it splits them at the first ':', and takes a user alone as the password.
// -> {path} | {host, port, user?, password?, tls?}
function connectionOf(read) {
  if (read.socket != null) return {path: read.socket};
  const u = read.url;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const connection = {host, port: u.port !== '' ? Number(u.port) : 6379};
  if (u.username !== '') connection.user = decodeURIComponent(u.username);
  if (u.password !== '') connection.password = decodeURIComponent(u.password);
  // (the name the certificate is checked against; none for an address, which TLS can't send as a server name)
  if (u.protocol === 'rediss:') connection.tls = require('net').isIP(host) !== 0 ? {} : {servername: host};
  return connection;
}

// (string) -> null when the runtime takes it, else the line that refuses it
function redisUrlProblem(text) {
  const read = readRedisUrl(text);
  if (read == null) return NOT_A_REDIS_URL;
  return read.refused != null ? read.refused : null;
}

// What the module sandbox denies for a --redisUrl (lib/module-sandbox-config.js): the socket or the host the URL
// itself names, whether or not the runtime takes it, so a unix: form refused here still has its socket denied. Not a
// socket or host a query's options would name: the start refuses a query. What isn't a Redis URL at all denies
// nothing: the start refuses it.
// -> {url: URL} | {socket: path} | null
function deniedTargetOf(text) {
  const read = readRedisUrl(text);
  if (read == null) return null;
  return read.socket != null ? {socket: read.socket} : {url: read.url};
}

// Text a Redis or a client says of an error, with the user and password redisUrl carries cut out, decoded and as
// written: a server that echoes a command's arguments (Redis's reply to an unknown command, with AUTH renamed away; a
// proxy) puts AUTH's in it, and the store's clients and the job queue log it. Redis's own echo of the arguments is
// dropped whole. Elsewhere, a password of CUT_FROM characters or more is cut wherever CUT_FROM or more of its
// characters stand in a row, from anywhere in it and in either form; a shorter one, and the user (no secret of its
// own, and often a word -- "default"), only where it stands alone, between characters that are not a letter or a
// digit, so a password "e" or a user "default" leaves every other word whole. (string, string) -> string
const REDIS_ECHO = /(with args beginning with: ).*$/s;
const CUT_FROM = 6;
function withoutCredentials(text, redisUrl) {
  let out = String(text).replace(REDIS_ECHO, '$1…');
  const read = typeof(redisUrl) === 'string' && redisUrl !== '' ? readRedisUrl(redisUrl) : null;
  if (read == null || read.url == null) return out;
  const forms = (written) => {
    if (written === '') return [];
    try { return [written, decodeURIComponent(written)]; } catch (e) { return [written]; }
  };
  const passwords = forms(read.url.password);
  // (the long password's forms together, so one form's cut never leaves the other's rest: they share their start)
  const long = passwords.filter((p) => p.length >= CUT_FROM);
  if (long.length > 0) out = withoutRuns(out, long);
  const tokens = passwords.filter((p) => p.length < CUT_FROM).concat(forms(read.url.username));
  tokens.sort((a, b) => b.length - a.length);
  for (const token of tokens) out = withoutToken(out, token);
  return out;
}

// text with every run of CUT_FROM characters or more that stands, whole, somewhere in one of parts made "…": at each
// place the longest such run
function withoutRuns(text, parts) {
  const pieces = new Set();
  for (const part of parts) for (let j = 0; j + CUT_FROM <= part.length; j++) pieces.add(part.slice(j, j + CUT_FROM));
  const within = (run) => parts.some((part) => part.includes(run));
  let out = '';
  let i = 0;
  while (i < text.length) {
    let n = 0;
    if (pieces.has(text.slice(i, i + CUT_FROM))) {
      n = CUT_FROM;
      while (i + n < text.length && within(text.slice(i, i + n + 1))) n++;
    }
    if (n >= CUT_FROM) {
      out += '…';
      i += n;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

// text with part made "…" where it stands alone: with no letter or digit just before or after it
function withoutToken(text, part) {
  const quoted = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<![A-Za-z0-9])${quoted}(?![A-Za-z0-9])`, 'g'), '…');
}

module.exports = {redisUrlOf, redisUrlProblem, deniedTargetOf, connectionOf, withoutCredentials, NOT_A_REDIS_URL};
