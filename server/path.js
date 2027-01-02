'use strict';
// The season path: 20 free steps that start again each calendar month (UTC). Training points come only from rounds the
// server checked and from daily tasks, never from betting. Coins and looks only: nothing on it changes the odds.
const STEP = 75;
const ITEMS = { 5: ['title', 'sone', 1500], 10: ['cl', 'hoops', 2500], 15: ['bn', 'circuit', 4000], 20: ['av', 'astro', 8000] };
const COINS = [200, 200, 300, 300, 0, 400, 400, 500, 500, 0, 600, 600, 700, 700, 0, 800, 900, 1000, 1500, 0];
const TOP = COINS.length;
const monthOf = t => new Date(t).toISOString().slice(0, 7);

function createPath({ log = () => {}, now = () => Date.now(), onPoints = () => {} } = {}) {
  const reached = p => Math.min(TOP, Math.floor(p.x / STEP));
  // hands over every step reached and not taken yet. An item the player already has pays coins instead
  function take(w) {
    const p = w.sp, got = []; let coins = 0;
    for (let n = p.got + 1; n <= reached(p); n++) {
      const it = ITEMS[n];
      if (!it) { coins += COINS[n - 1]; got.push({ n, c: COINS[n - 1] }); continue; }
      const key = it[0] + ':' + it[1];
      if (w.own && w.own[key]) { coins += it[2]; got.push({ n, c: it[2] }); } else { w.own = Object.assign({}, w.own, { [key]: now() }); got.push({ n, k: it[0], id: it[1] }); }
    }
    p.got = Math.max(p.got, reached(p)); w.coins += coins;
    return { paid: coins, got };
  }
  function cur(w) {
    const m = monthOf(now());
    if (!w.sp) w.sp = { m, x: 0, got: 0 };
    else if (w.sp.m !== m) {
      // the month is over: anything reached but not collected is paid now, so nobody loses a reward
      const r = take(w), was = w.sp.m; w.sp = { m, x: 0, got: 0 };
      if (r.got.length) { w.spl = { m: was, c: r.paid, n: r.got.length, it: r.got.filter(g => g.id).map(g => [g.k, g.id]) }; log('[path] month over', was, r.got.length, 'steps paid', r.paid); }
    }
    return w.sp;
  }
  return {
    add(uid, w, n) { n = Math.max(0, Math.round(n)); if (!n) return 0; const p = cur(w); p.x = Math.min(1e5, p.x + n); try { onPoints(uid, n); } catch (e) { log('[path]', e.message); } return n; },
    claim(w) { cur(w); return take(w); },
    view(w) {
      const p = cur(w), t = new Date(now()), o = { m: p.m, x: p.x, got: p.got, at: reached(p), step: STEP, ends: Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1), rw: COINS.map((c, i) => (ITEMS[i + 1] ? { k: ITEMS[i + 1][0], id: ITEMS[i + 1][1], c: ITEMS[i + 1][2] } : { c })) };
      if (w.spl) { o.last = w.spl; delete w.spl; }
      return o;
    },
  };
}
module.exports = { createPath, STEP, TOP, ITEMS, COINS };
