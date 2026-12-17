'use strict';
// Storage for the game server. Everything is kept in memory (a group of friends is small) and
// every change is written through to disk or a database so it survives restarts.
//   DATABASE_URL set  -> PostgreSQL (use this on hosts whose disk is wiped on redeploy, e.g. Render free)
//   otherwise         -> a SQLite file in DATA_DIR (default ./data)
const path = require('node:path');
const fs = require('node:fs');

async function openStore() {
  const docs = new Map(); // path -> { data, ts }
  let put, del, close, kind;

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const ssl = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false };
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl, max: 4 });
    await pool.query('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, data JSONB NOT NULL, ts BIGINT NOT NULL)');
    const r = await pool.query('SELECT path, data, ts FROM docs');
    for (const row of r.rows) docs.set(row.path, { data: row.data, ts: Number(row.ts) });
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
    for (const row of db.prepare('SELECT path, data, ts FROM docs').all()) docs.set(row.path, { data: JSON.parse(row.data), ts: Number(row.ts) });
    const up = db.prepare('INSERT INTO docs (path, data, ts) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data, ts = excluded.ts');
    const rm = db.prepare('DELETE FROM docs WHERE path = ?');
    put = async (p, d, ts) => { up.run(p, JSON.stringify(d), ts); };
    del = async p => { rm.run(p); };
    close = async () => db.close();
    kind = 'sqlite';
  }

  // writes to one path happen in order, and a failed write is logged rather than crashing the server
  const chains = new Map();
  const queue = (p, fn) => {
    const next = (chains.get(p) || Promise.resolve()).then(fn).catch(e => console.error('[store] write failed', p, e.message));
    chains.set(p, next);
    next.then(() => { if (chains.get(p) === next) chains.delete(p); });
    return next;
  };

  return {
    kind,
    get: p => docs.get(p),
    set(p, data) { const ts = Date.now(); docs.set(p, { data, ts }); queue(p, () => put(p, data, ts)); },
    delete(p) { docs.delete(p); queue(p, () => del(p)); },
    // documents directly inside a collection, e.g. "lb" -> lb/<id>
    list(coll) {
      const out = [];
      const pre = coll + '/';
      const depth = coll.split('/').length + 1;
      for (const [p, v] of docs) if (p.startsWith(pre) && p.split('/').length === depth) out.push({ id: p.slice(pre.length), data: v.data });
      return out;
    },
    count: () => docs.size,
    async flush() { await Promise.all([...chains.values()]); },
    close,
  };
}

module.exports = { openStore };
