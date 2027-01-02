// Plays real rounds in the real page and checks the server works out the same score from the log.
// Every round is paused twice, so the countdown after a pause is checked too.
// All fourteen drills run at once, each in its own window with its own player, so it takes about 90 seconds.
// usage: node test/replay.mjs [drill ...]      (needs Microsoft Edge)
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url)), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-replay-'));
const PORT = 8841, DBG = 9441, sleep = ms => new Promise(r => setTimeout(r, ms));
// the game's code is private to its script, so the test uses a copy with one way in
const game = fs.readFileSync(path.join(here, '..', '..', 'game', 'index.html'), 'utf8'), END = 'applyCos();applyRank();route();hud();tabTitle();\n}';
if (game.split(END).length !== 2) throw new Error('end of the game script not found');
fs.writeFileSync(path.join(tmp, 'game.html'), game.replace(END, END.slice(0, -1) + 'window.__t=x=>eval(x);\n}'));
const srv = spawn(process.execPath, [path.join(here, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: tmp, GAME_FILE: path.join(tmp, 'game.html'), DATABASE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', d => out += d); srv.stderr.on('data', d => out += d);
const edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${tmp}/edge`, '--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--mute-audio', '--window-size=900,600', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
let bad = 0, ws; const ALL = ['grid', 'flick', 'micro', 'multi', 'drift', 'reflex', 'track', 'orbit', 'sides', 'dart', 'fade', 'sweep', 'split', 'turn'], MODES = process.argv.length > 2 ? process.argv.slice(2) : ALL;
// plays like a person: moves towards the target, shoots a few times a second, misses some
const BOT = `(()=>{let next=0,nx=0,ny=0,nt=0;const go=()=>{requestAnimationFrame(go);if(!R.on)return;if(R.paused){resume();return}if(R.t>(window.__p||0)*20+15&&(window.__p||0)<2){window.__p=(window.__p||0)+1;pause();return}if(R.cd>0||!R.tg.length)return;
  const trk=isTrk(R.mode),t=R.tg[0],p=t.m.position,dx=p.x,dy=p.y-1.6,dz=p.z,Y=Math.atan2(-dx,-dz),P=Math.asin(dy/Math.hypot(dx,dy,dz)),n=performance.now();
  if(n>nt){nt=n+300;const w=trk?.05:.6*t.r/12;nx=(Math.random()-.5)*w*2;ny=(Math.random()-.5)*w*2}
  const k=trk?.35:1;yaw+=(Y+nx-yaw)*k;pitch+=(P+ny-pitch)*k;
  if(!trk&&n>next&&R.t-t.born>.16){if(Math.random()<.12){yaw+=.2}shoot();next=n+(R.mode==='fade'?700:180)+Math.random()*160}};go();return 1})()`;
try {
  let ver; for (let i = 0; i < 60; i++) { try { ver = await (await fetch(`http://127.0.0.1:${DBG}/json/version`)).json(); if ((await fetch(`http://localhost:${PORT}/health`)).ok) break; } catch { /* starting */ } await sleep(250); }
  ws = new WebSocket(ver.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const wait = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } };
  const cmd = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  await Promise.all(MODES.map(async (mode, n) => {
    const { result: { targetId } } = await cmd('Target.createTarget', { url: 'about:blank', newWindow: true });
    const { result: { sessionId } } = await cmd('Target.attachToTarget', { targetId, flatten: true });
    const js = async x => { const r = await cmd('Runtime.evaluate', { expression: '__t(' + JSON.stringify(x) + ')', awaitPromise: true, returnByValue: true }, sessionId); if (r.result?.exceptionDetails) throw new Error(mode + ': ' + JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails).slice(0, 300)); return r.result?.result?.value; };
    await cmd('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await cmd('Page.navigate', { url: `http://localhost:${PORT}/?as=rp${n}#range` }, sessionId);
    for (let i = 0; i < 40; i++) { await sleep(500); try { if (await js('SYNCED&&RS.ns.length>0&&!!window.THREE')) break; } catch { /* loading */ } }
    await js(`window.__w=document.getElementById('wlc');if(__w)__w.hidden=true;window.__r=null;{const o=rsTake;rsTake=x=>{if(x&&'paid' in x)window.__r=x;return o(x)}}S.fs=false;S.mode='${mode}';A.focusPause=false;S.sens=A.sens;pickShow(false);startRound();1`);
    await js(BOT);
    for (let i = 0; i < 100; i++) { await sleep(1000); if (await js('!R.on&&!!window.__r')) break; }
    const r = JSON.parse(await js('JSON.stringify({r:window.__r,pts:Math.round(R.pts),earned:R.earned,hits:R.hits,shots:R.shots,t:R.t,fps:Math.round(PR.fps),rk:S.rk,exp:R.exp,on:R.on,p:R.paused})'));
    const x = r.r || {}, near = Math.abs((x.pts || 0) - r.pts) <= (isTrk(mode) ? 120 : r.hits + 2), ok = near && !x.why && x.counted && Math.abs(x.paid - r.earned) <= (isTrk(mode) ? 12 : 0) && r.pts > 500;
    if (!ok) bad++;
    console.log(ok ? 'ok  ' : 'BAD ', mode.padEnd(7), `page ${r.pts} / server ${x.pts}`, `coins ${r.earned} / ${x.paid}`, `hits ${r.hits}/${r.shots}`, 'fps', r.fps, r.exp ? 'got away ' + r.exp : '', 'rank', JSON.stringify(x.rk), x.why || '', ok ? '' : JSON.stringify(r).slice(0, 300));
  }));
} catch (e) { bad++; console.log('BAD ', e.message); } finally {
  try { ws.send(JSON.stringify({ id: 99999, method: 'Browser.close' })); } catch { /* closed */ } await sleep(800);
  for (const p of [edge, srv]) try { execSync(`taskkill /PID ${p.pid} /T /F`, { stdio: 'ignore' }); } catch { /* gone */ }
  await sleep(500); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* busy */ }
}
function isTrk(m) { return m === 'track' || m === 'orbit' || m === 'sweep'; }
const odd = out.split('\n').filter(l => /error|refused|not counted|odd round/i.test(l)); if (odd.length) console.log(odd.slice(0, 12).join('\n'));
console.log(bad ? bad + ' BAD' : 'every round matches'); process.exit(bad ? 1 : 0);
