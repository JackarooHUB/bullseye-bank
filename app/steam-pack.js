'use strict';
// Collects the finished game (page, network layer, 3D engine, fonts, sounds) into steam-game/, so the Steam build has
// everything it needs to start: Steam doesn't allow a game to fetch itself from somewhere else. The page is taken from
// this project's own server, started for a moment with an empty data folder, so it is exactly what the website serves.
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const OUT = path.join(__dirname, 'steam-game'), SRV = path.join(__dirname, '..', 'server'), PUB = path.join(SRV, 'public');
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.ogg': 'audio/ogg', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };
(async () => {
  const port = 18000 + Math.floor(Math.random() * 2000), data = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-pack-'));
  const env = { ...process.env, PORT: String(port), DATA_DIR: data, DATABASE_URL: '' }; delete env.GAME_FILE;
  const srv = spawn(process.execPath, [path.join(SRV, 'server.js')], { env, stdio: 'ignore' });
  try {
    let page = '';
    for (let i = 0; i < 50 && !page; i++) { try { page = await (await fetch(`http://127.0.0.1:${port}/`)).text(); } catch { await new Promise(r => setTimeout(r, 200)); } }
    if (!page.includes('</html>') && !page.includes('<body>')) throw new Error('the game page did not come back whole');
    if (/src="https?:|href="https?:[^"]*\.css/.test(page)) throw new Error('the page still loads something from another site');
    fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT);
    fs.writeFileSync(path.join(OUT, 'index.html'), page);
    const list = { '/': ['index.html', 'text/html; charset=utf-8'] };
    (function walk(dir) { for (const f of fs.readdirSync(path.join(PUB, dir), { withFileTypes: true })) {
      const rel = dir ? dir + '/' + f.name : f.name; if (f.isDirectory()) { walk(rel); continue; }
      const type = TYPES[path.extname(f.name)]; if (!type) throw new Error('unknown kind of file: ' + rel);
      fs.mkdirSync(path.join(OUT, dir), { recursive: true }); fs.copyFileSync(path.join(PUB, rel), path.join(OUT, rel)); list['/' + rel] = [rel, type];
    } })('');
    fs.writeFileSync(path.join(OUT, 'files.json'), JSON.stringify(list));
    console.log('packed', Object.keys(list).length, 'files into steam-game/');
  } finally { srv.kill(); setTimeout(() => fs.rmSync(data, { recursive: true, force: true }), 300); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
