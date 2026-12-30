'use strict';
// Problem reports for the owner: server crashes, database trouble and errors on players' pages.
// - the last 60 are kept in the database and shown in the admin panel ("Problems")
// - if ALERT_WEBHOOK is set to a Discord webhook link, new ones are also posted to that channel
// Reports hold only the error text and where it happened: no player ids, names, codes or addresses.
const HOOK = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const KEEP = 60, EVERY = 3600000, PER_HOUR = 12;

const clean = (s, n) => String(s == null ? '' : s).replace(/[\p{C}]+/gu, ' ')
  .replace(/u_[0-9a-f]{24}/g, 'a player').replace(/[0-9a-f]{32,}/gi, '…').replace(/\b(postgres(?:ql)?:\/\/)\S+/gi, '$1…').replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '…')
  .replace(/\s+/g, ' ').trim().slice(0, n);

function createAlerts({ store, log, hook = process.env.ALERT_WEBHOOK || '', onNew = () => {} }) {
  const d = store.get('sys/alerts');
  let list = d && Array.isArray(d.data.list) ? d.data.list : [];
  const sent = new Map(); let hour = 0, count = 0;
  const on = HOOK.test(hook);
  if (hook && !on) log('[alerts] ALERT_WEBHOOK is not a Discord webhook link, so it is ignored');

  async function post(e) {
    if (!on) return;
    const now = Date.now(), key = e.k + e.m;
    if (now - (sent.get(key) || 0) < EVERY) return;
    if (now - hour > EVERY) { hour = now; count = 0; }
    if (++count > PER_HOUR) return;
    sent.set(key, now); if (sent.size > 500) sent.clear();
    try {
      const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ content: ('**Bullseye bank: ' + e.k + '**\n' + e.m.replace(/[`*_~|<>@]/g, ' ') + (e.w ? '\n' + e.w.replace(/[`*_~|<>@]/g, ' ') : '')).slice(0, 1500), allowed_mentions: { parse: [] } }) });
      if (!r.ok) log('[alerts] Discord answered', r.status);
    } catch (x) { log('[alerts] could not reach Discord:', x.name); }
  }
  // the same problem again only raises its count. now=true waits until it is stored and sent (used while crashing)
  async function add(kind, msg, where, now) {
    const k = clean(kind, 40), m = clean(msg, 300) || 'unknown', w = clean(where, 300), t = Date.now();
    let e = list.find(x => x.k === k && x.m === m);
    if (e) { e.n++; e.t = t; if (w) e.w = w; list = [e, ...list.filter(x => x !== e)]; } else { e = { k, m, w, n: 1, t, t0: t }; list = [e, ...list].slice(0, KEEP); }
    if (e.n === 1) try { onNew(e); } catch { /* page handler */ }
    const saved = now ? store.sure('sys/alerts', { list }).catch(() => {}) : store.set('sys/alerts', { list });
    const p = post(e);
    if (now) await Promise.race([Promise.all([saved, p]), new Promise(r => setTimeout(r, 5000))]);
  }
  return { add, list: () => list, clear() { list = []; store.set('sys/alerts', { list }); }, discord: on };
}
module.exports = { createAlerts, clean };
