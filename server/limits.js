'use strict';
// How much one network address may ask of the server. Counts live in memory only and addresses are never logged or stored.
const num = (k, d) => { const v = Number(process.env[k]); return v > 0 ? v : d; };
const L = {
  total: num('MAX_CONNS', 1000),        // open connections altogether
  perIp: num('MAX_CONNS_PER_IP', 20),   // open connections from one address (a house or classroom shares one)
  joins: num('MAX_JOINS_PER_MIN', 60),  // new connections a minute from one address
  accts: num('MAX_NEW_PER_HOUR', 15),   // brand-new accounts an hour from one address
  http: num('MAX_HTTP_PER_MIN', 240),   // page and file requests a minute from one address
};
const LOCAL = /^(::1|127\.|::ffff:127\.)/;

function createLimits() {
  const open = new Map(), win = new Map();
  // on Render every request comes through Cloudflare, which sets this header itself (a visitor can't fake it)
  const ipOf = req => (process.env.RENDER && req.headers['cf-connecting-ip']) || req.socket.remoteAddress || '?';
  const free = ip => LOCAL.test(ip) && !process.env.LIMIT_LOCAL;
  function hit(ip, what, max, ms) {
    if (free(ip)) return true;
    const k = what + ip, now = Date.now(); let e = win.get(k);
    if (!e || now - e.t > ms) { e = { t: now, n: 0, ms }; win.set(k, e); }
    return ++e.n <= max;
  }
  setInterval(() => { const now = Date.now(); for (const [k, e] of win) if (now - e.t > e.ms) win.delete(k); }, 60000).unref();
  return {
    ipOf,
    http: ip => hit(ip, 'h', L.http, 60000),
    newAccount: ip => hit(ip, 'a', L.accts, 3600000),
    // '' = welcome, otherwise the reason it isn't
    enter(ip, total) {
      if (total >= L.total) return 'full';
      if (!hit(ip, 'j', L.joins, 60000)) return 'too_many_joins';
      if (!free(ip) && (open.get(ip) || 0) >= L.perIp) return 'too_many_open';
      open.set(ip, (open.get(ip) || 0) + 1); return '';
    },
    leave(ip) { const n = (open.get(ip) || 1) - 1; if (n > 0) open.set(ip, n); else open.delete(ip); },
  };
}
module.exports = { createLimits, L };
