'use strict';
// A --redisUrl, read by the WHATWG URL parser, never the legacy url.parse, which prints an invalid URL whole -- password
// and all -- as a deprecation warning (DEP0170), and reads a port that is no number as none, so a client falls back to
// Redis's default port. Whoever refuses one names the option, never its value.
//
// node_redis (lib/redis-resilient.js) still reads the same string with url.parse, so only a URL both parsers read alike
// is taken: a host of letters, digits, dots and dashes, or a bracketed IPv6 address (a percent-encoded or otherwise
// unusual host parses differently in the two, and its clients would reach another Redis than the one checked), and a
// user and password that decode. A unix socket -- redis+unix: or unix: with a path, or a bare absolute path, as
// node_redis and the module sandbox take it -- is one too.
// (string) -> {url: URL} | {socket: path}, or null when it isn't one
const PLAIN_HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/;
function redisUrlOf(text) {
  if (typeof(text) !== 'string' || text === '') return null;
  if (text.startsWith('/')) return {socket: text};
  let u;
  try { u = new URL(text); } catch (e) { return null; }
  if (u.protocol === 'redis+unix:' || u.protocol === 'unix:') return u.pathname !== '' && u.pathname !== '/' ? {socket: u.pathname} : null;
  if ((u.protocol !== 'redis:' && u.protocol !== 'rediss:') || !PLAIN_HOST.test(u.host.replace(/:\d+$/, ''))) return null;
  try { decodeURIComponent(u.username); decodeURIComponent(u.password); } catch (e) { return null; }
  return {url: u};
}

// What a refusal says of one: the option, never its value
const NOT_A_REDIS_URL = '--redisUrl is not a valid Redis URL (redis:// or rediss://[user:password@]host[:port])';

module.exports = {redisUrlOf, NOT_A_REDIS_URL};
