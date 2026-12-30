// Load test: a real server with more and more simulated players who bet, save, chat, play rounds and watch the boards.
// usage: node test/load.mjs [players,players,...]      default 50,150,300 (about 45 seconds)
// Never point this at the live server.
import { spawn } from 'node:child_process'; import { createRequire } from 'node:module';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url), WebSocket = require('ws'), { micro } = require('./play.js');
const here = path.dirname(fileURLToPath(import.meta.url)), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-load-')), PORT = 8851;
const steps = (process.argv[2] || '50,150,300').split(',').map(Number), sleep = ms => new Promise(r => setTimeout(r, ms));
const probe = 'data:text/javascript,' + encodeURIComponent('let l=performance.now(),d=0;setInterval(()=>{const n=performance.now();d=Math.max(d,n-l-20);l=n},20).unref();setInterval(()=>{const u=process.cpuUsage();process.send&&process.send({cpu:(u.user+u.system)/1e3,mem:process.memoryUsage().rss/1048576,lag:d});d=0},500).unref()');
const srv = spawn(process.execPath, ['--import', probe, process.env.SERVER || path.join(here, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: tmp, DATABASE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
let st = { cpu: 0, mem: 0 }, lagMax = 0, out = ''; srv.on('message', m => { st = m; lagMax = Math.max(lagMax, m.lag); }); srv.stdout.on('data', d => { out = (out + d).slice(-20000); }); srv.stderr.on('data', d => { out += d; });
for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://localhost:${PORT}/health`)).ok) break; } catch { /* starting */ } await sleep(200); }
let lat = [], inB = 0, errs = 0, kinds = {}, why = {}, dropped = 0; const pad = 'x'.repeat(30000), all = [];
function player(n) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`), wait = new Map(); let q = 0, uid = '', ns = []; const T = [];
  const req = (t, a) => new Promise(r => { const id = 'q' + (++q), t0 = performance.now(); wait.set(id, m => { lat.push(performance.now() - t0); if (!m.ok && !/slow_down|level_too_low|repeat/.test(m.err)) { errs++; why[t + ' ' + m.err] = (why[t + ' ' + m.err] || 0) + 1; } r(m.data || {}); }); if (ws.readyState === 1) ws.send(JSON.stringify({ t, id, a })); });
  const every = (ms, f) => { T.push(setTimeout(() => { f(); T.push(setInterval(f, ms)); }, Math.random() * ms)); };
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', v: 2, secret: ('load' + n).padEnd(40, 'z') })));
  ws.on('close', () => { dropped++; T.forEach(clearInterval); }); ws.on('error', () => {});
  ws.on('message', async b => {
    inB += b.length; const m = JSON.parse(b); { const k = m.t === 'push' ? 'push ' + m.k : m.t; kinds[k] = (kinds[k] || 0) + b.length; } if (m.t === 'res') { wait.get(m.id)?.(m); wait.delete(m.id); return; } if (m.t !== 'welcome') return;
    uid = m.uid; const h = await req('w', { op: 'hello', sess: 's' + n, tz: 0 }); ns = h.ns || [];
    for (const [i, c] of [['a', { c: 'lb', o: ['rr', 'desc'], l: 50 }], ['b', { c: 'lb', o: ['grid', 'desc'], l: 50 }], ['c', { c: 'dc', w: ['day', '2026-01-01'], l: 300 }]]) req('sub', { sub: i, q: c });
    await req('join', { room: '' });
    every(10000, () => req('presence', { room: '', patch: { name: 'P' + n, rr: Math.random() * 900 | 0, busy: Math.random() < .5 } }));
    every(3000, () => req('w', { op: 'bet', g: 'dice', bet: 1, t: 50, m: 'u' }));
    every(6000, () => req('set', { p: `data/users/${uid}/save`, d: { json: JSON.stringify({ coins: 5, pad }), ts: Date.now() } }));
    every(45000, () => req('set', { p: 'lb/' + uid, d: { name: 'Tester', av: 'rookie' } }));
    every(30000, () => req('chat', { op: 'say', x: 'hello ' + Math.random() }));
    every(20000, async () => { const seed = ns.shift(), r = await req('w', { op: 'run.start', k: 'range', len: 60, mode: 'micro', seed }); if (r.ns) ns = r.ns; const e = await req('w', { op: 'run.end', tok: r.tok, t: 0, log: { s: micro(String(seed), 200, 1000) } }); if (e.ns) ns = e.ns; });
  });
  all.push(ws);
}
const pc = (a, p) => { a = a.slice().sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, a.length * p | 0)] : 0; };
console.log('players   answer p50 / p95 / worst      cpu    longest pause   memory   sent per player');
for (const n of steps) {
  while (all.length < n) { player(all.length); if (all.length % 10 === 0) await sleep(40); }
  await sleep(4000); lat = []; inB = 0; kinds = {}; lagMax = 0; const c0 = st.cpu, t0 = performance.now(); await sleep(9000);
  const s = (performance.now() - t0) / 1000;
  console.log(String(n).padStart(5), `   ${pc(lat, .5).toFixed(1)} / ${pc(lat, .95).toFixed(1)} / ${pc(lat, 1).toFixed(0)} ms`.padEnd(32), `${((st.cpu - c0) / s / 10).toFixed(1)}%`.padEnd(8), `${lagMax.toFixed(0)} ms`.padEnd(14), `${st.mem.toFixed(0)} MB`.padEnd(8), `${(inB / s / n / 1024).toFixed(1)} KB/s  `, Object.entries(kinds).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => k + ' ' + (v / s / n / 1024).toFixed(1)).join(', '));
}
console.log('refused:', errs, errs ? JSON.stringify(why) : '', ' dropped:', dropped); const bad = out.split('\n').filter(l => /error|crash/i.test(l)); if (bad.length) console.log(bad.slice(0, 5).join('\n'));
const failed = errs || dropped || bad.length;
srv.kill(); all.forEach(w => w.terminate()); await sleep(500); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* busy */ } process.exit(failed ? 1 : 0);
