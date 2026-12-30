'use strict';
// Storage for the game server. Everything is kept in memory (a group of friends is small) and
// every change is written through to disk or a database so it survives restarts.
//   DATABASE_URL set  -> PostgreSQL (use this on hosts whose disk is wiped on redeploy, e.g. Render free)
//   otherwise         -> a SQLite file in DATA_DIR (default ./data)
const path = require('node:path');
const fs = require('node:fs');

// TLS to the database is always checked against the public certificate authorities. ssl settings inside the link are
// taken out first, because they would silently override this.
function pgConfig(link) {
  const u = new URL(link), local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  for (const k of [...u.searchParams.keys()]) if (/^ssl/i.test(k) || k === 'uselibpqcompat') u.searchParams.delete(k);
  return { connectionString: u.toString(), ssl: local ? false : { rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: u.hostname } };
}

async function openStore({ log = console.log } = {}) {
  const docs = new Map(); // path -> { data, ts }
  // documents directly inside each collection ("lb" -> lb/<id>), so a board update doesn't walk every save and wallet
  const colls = new Map();
  const collOf = p => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
  function setDoc(p, v) { docs.set(p, v); const c = collOf(p); if (!colls.has(c)) colls.set(c, new Set()); colls.get(c).add(p); }
  function delDoc(p) { docs.delete(p); colls.get(collOf(p))?.delete(p); }
  let put, del, close, kind, backup = null, trouble = () => {}, failing = false;

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({ ...pgConfig(process.env.DATABASE_URL), max: 4, connectionTimeoutMillis: 15000, idleTimeoutMillis: 30000, query_timeout: 20000 });
    // an idle connection the database closed must not take the server down with it
    pool.on('error', e => log('[store] idle connection closed:', e.message));
    await pool.query('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data JSONB NOT NULL, ts BIGINT NOT NULL)');
    const r = await pool.query('SELECT path, data, ts FROM docs');
    for (const row of r.rows) setDoc(row.path, { data: row.data, ts: Number(row.ts) });
    put = (p, d, ts) => pool.query('INSERT INTO docs (path, data, ts) VALUES ($1, $2, $3) ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, ts = EXCLUDED.ts', [p, JSON.stringify(d), ts]);
    del = p => pool.query('DELETE FROM docs WHERE path = $1', [p]);
    // a copy of every record once a day, kept for 7 days, in case a bug damages the live ones
    backup = async () => {
      const day = new Date().toISOString().slice(0, 10);
      await pool.query('CREATE TABLE IF NOT EXISTS docs_backup (day DATE NOT NULL, path TEXT NOT NULL, data JSONB NOT NULL, ts BIGINT NOT NULL, PRIMARY KEY (day, path))');
      if ((await pool.query('SELECT 1 FROM docs_backup WHERE day = $1 LIMIT 1', [day])).rowCount) return;
      await pool.query('DELETE FROM docs_backup WHERE day < $1::date - 6', [day]);
      const size = Number((await pool.query("SELECT pg_total_relation_size('docs') AS n")).rows[0].n);
      if (size > 45e6) { trouble('The daily backup was skipped: the database has grown too big for a week of copies on the free plan.'); return; }
      const r = await pool.query('INSERT INTO docs_backup (day, path, data, ts) SELECT $1::date, path, data, ts FROM docs', [day]);
      log('[store] backup', day, r.rowCount, 'records');
    };
    close = () => pool.end();
    kind = 'postgres';
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'bullseye.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER NOT NULL)');
    for (const row of db.prepare('SELECT path, data, ts FROM docs').all()) setDoc(row.path, { data: JSON.parse(row.data), ts: Number(row.ts) });
    const up = db.prepare('INSERT INTO docs (path, data, ts) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, ts = excluded.ts');
    const rm = db.prepare('DELETE FROM docs WHERE path = ?');
    put = async (p, d, ts) => { up.run(p, JSON.stringify(d), ts); };
    del = async p => { rm.run(p); };
    close = async () => db.close();
    kind = 'sqlite';
  }

  // writes to one path happen in order, and a failed write is logged rather than crashing the server.
  // A path that changes again while its last write is still waiting is written once, with the newest data:
  // fast betting no longer queues one database write per bet.
  const chains = new Map(), waiting = new Map();
  // A write the database refuses is tried again, waiting a little longer each time (up to a minute), with whatever is newest by then.
  // Memory always has the latest, so nothing is lost while the database is briefly away.
  async function attempt(p) {
    for (let n = 0; ; n++) {
      const f = waiting.get(p); waiting.delete(p);
      if (!f) return;
      try { await f(); if (failing) { failing = false; trouble('Saves are going through again.', true); } return; }
      catch (e) {
        log('[store] write failed', p.split('/')[0], e.message, 'try', n + 1);
        if (n >= 2 && !failing) { failing = true; trouble('Saves are failing: ' + e.message); }
        if (!waiting.has(p)) waiting.set(p, f);
        if (closing && n >= 3) { waiting.delete(p); return; }
        await new Promise(r => setTimeout(r, Math.min(closing ? 1000 : 60000, 500 * 2 ** n)));
      }
    }
  }
  let closing = false;
  const runBackup = () => backup && backup().catch(e => { log('[store] backup failed', e.message); trouble('The daily backup failed: ' + e.message); });
  if (backup) { setTimeout(runBackup, 60000).unref(); setInterval(runBackup, 6 * 3600000).unref(); }
  const queue = (p, fn) => {
    const pending = waiting.has(p);
    waiting.set(p, fn);
    if (pending) return chains.get(p);
    const next = (chains.get(p) || Promise.resolve()).then(() => attempt(p));
    chains.set(p, next);
    next.then(() => { if (chains.get(p) === next) chains.delete(p); });
    return next;
  };

  return {
    kind,
    get: p => docs.get(p),
    set(p, data) { const ts = Date.now(); setDoc(p, { data, ts }); queue(p, () => put(p, data, ts)); },
    // saved for certain: rejects if the database refused it, and nothing changes in memory until it has been written
    async sure(p, data) { const ts = Date.now(); await put(p, data, ts); setDoc(p, { data, ts }); },
    delete(p) { delDoc(p); queue(p, () => del(p)); },
    // documents directly inside a collection, e.g. "lb" -> lb/<id>
    list(coll) {
      const out = [], pre = coll + '/';
      for (const p of colls.get(coll) || []) { const v = docs.get(p); if (v) out.push({ id: p.slice(pre.length), data: v.data }); }
      return out;
    },
    count: () => docs.size,
    // every stored path that starts with a prefix (admin player list)
    paths: pre => [...docs.keys()].filter(p => p.startsWith(pre)),
    onTrouble(fn) { trouble = fn; },
    async flush() { closing = true; await Promise.all([...chains.values()]); },
    close,
  };
}

module.exports = { openStore, pgConfig };
