'use strict';
// Storage for the game server. Everything is kept in memory (a group of friends is small) and
// every change is written through to disk or a database so it survives restarts.
//   DATABASE_URL set  -> PostgreSQL (use this on hosts whose disk is wiped on redeploy, e.g. Render free)
//   otherwise         -> a SQLite file in DATA_DIR (default ./data)
const path = require('node:path');
const fs = require('node:fs');

async function openStore() {
  const docs = new Map(); // path -> { data, ts }
  // documents directly inside each collection ("lb" -> lb/<id>), so a board update doesn't walk every save and wallet
  const colls = new Map();
  const collOf = p => { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
  function setDoc(p, v) { docs.set(p, v); const c = collOf(p); if (!colls.has(c)) colls.set(c, new Set()); colls.get(c).add(p); }
  function delDoc(p) { docs.delete(p); colls.get(collOf(p))?.delete(p); }
  let put, del, close, kind;

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const ssl = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false };
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl, max: 4 });
    await pool.query('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data JSONB NOT NULL, ts BIGINT NOT NULL)');
    const r = await pool.query('SELECT path, data, ts FROM docs');
    for (const row of r.rows) setDoc(row.path, { data: row.data, ts: Number(row.ts) });
    put = (p, d, ts) => pool.query('INSERT INTO docs (path, data, ts) VALUES ($1, $2, $3) ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, ts = EXCLUDED.ts', [p, JSON.stringify(d), ts]);
    del = p => pool.query('DELETE FROM docs WHERE path = $1', [p]);
    close = () => pool.end();
    kind = 'postgres';
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'bullseye.db'));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER NOT NULL)');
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
  const queue = (p, fn) => {
    const pending = waiting.has(p);
    waiting.set(p, fn);
    if (pending) return chains.get(p);
    const next = (chains.get(p) || Promise.resolve()).then(() => { const f = waiting.get(p); waiting.delete(p); return f(); })
      .catch(e => console.error('[store] write failed', p, e.message));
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
    async flush() { await Promise.all([...chains.values()]); },
    close,
  };
}

module.exports = { openStore };
