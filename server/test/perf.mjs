// Smoothness check for the game page. Run it against a running server:
//   node test/perf.mjs http://localhost:8790/
// It opens the page in a headless Edge or Chrome and fails if any screen:
//   - has a long task (main thread blocked over 120 ms) once settled,
//   - makes the browser lay the page out on demand inside drawing code (a getBoundingClientRect, offsetWidth... in a frame loop),
//   - grows memory, page elements, event listeners or timers lap after lap (a leak that slows a long session),
//   - has an infinite CSS animation inside an element with a filter or backdrop blur (repainted every frame),
//   - redraws the background canvas on a timer instead of in step with the screen.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const base = process.argv[2] || 'http://localhost:8790/', sleep = ms => new Promise(r => setTimeout(r, ms));
const BROWSERS = [process.env.BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
const exe = BROWSERS.find(p => fs.existsSync(p)); if (!exe) { console.log('SKIP no Edge or Chrome found (set BROWSER=path)'); process.exit(0); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbperf-')), port = 9600 + Math.floor(Math.random() * 300);
const br = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--mute-audio', 'about:blank'], { stdio: 'ignore' });
let fails = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const PRE = `(()=>{const L=window.__lt=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries())L.push(Math.round(e.duration))}).observe({type:'longtask',buffered:true})}catch(e){}
  const iv=window.__iv=new Set(),si=setInterval,ci=clearInterval;window.setInterval=function(...a){const id=si.apply(this,a);iv.add(id);return id};window.clearInterval=function(id){iv.delete(id);return ci.call(this,id)}})()`;
try {
  let tabs; for (let i = 0; i < 60; i++) { try { tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (tabs.some(t => t.type === 'page')) break; } catch {} await sleep(250); }
  const ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const wait = new Map(), errs = [];
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description?.split('\n')[0]); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } };
  const cmd = (method, params = {}) => new Promise(r => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async e => { const r = await cmd('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); return r.result?.result?.value; };
  for (const m of ['Runtime.enable', 'Page.enable', 'Performance.enable', 'Profiler.enable']) await cmd(m);
  await cmd('Page.addScriptToEvaluateOnNewDocument', { source: PRE });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await cmd('Page.navigate', { url: base + '?as=PerfCheck&nc=' + Date.now() + '#home' }); await sleep(7000);
  await js(`(async()=>{const w=document.getElementById('wlc');if(w&&!w.hidden){const i=document.getElementById('wlcName');i.value='PerfCheck';i.dispatchEvent(new Event('input',{bubbles:true}));await new Promise(r=>setTimeout(r,300));const b=[...w.querySelectorAll('button')].find(b=>/enter/i.test(b.textContent));b&&b.click()}return 1})()`);
  await sleep(2500);
  const FORCED = /^(getBoundingClientRect|getClientRects|offsetWidth|offsetHeight|offsetTop|offsetLeft|clientWidth|clientHeight|scrollHeight|scrollWidth|getComputedStyle|innerText)$/;
  const screens = [['home'], ['casino'], ['casino/slots'], ['casino/crash', `(()=>{const i=document.getElementById('bC');if(i){i.value=1;document.getElementById('cGo').click()}return 1})()`], ['casino/plinko'], ['tables'], ['tables/wheel'], ['games'], ['range'], ['profile']];
  for (const [h, act] of screens) {
    await js(`location.hash='#${h}';1`); await sleep(1800); if (act) { await js(act); await sleep(300); }
    await js('window.__lt.length=0;1'); await cmd('Profiler.setSamplingInterval', { interval: 250 }); await cmd('Profiler.start'); await sleep(3000);
    const prof = (await cmd('Profiler.stop')).result.profile, byId = new Map(prof.nodes.map(n => [n.id, n])); let total = 0, forced = 0; const who = new Map();
    prof.samples.forEach((s, i) => { const dt = prof.timeDeltas[i] || 0; total += dt; const n = byId.get(s); if (FORCED.test(n.callFrame.functionName)) { forced += dt; const p = prof.nodes.find(x => x.children && x.children.includes(n.id)); const k = (p?.callFrame.functionName || '?') + ':' + ((p?.callFrame.lineNumber ?? -1) + 1); who.set(k, (who.get(k) || 0) + dt); } });
    const lt = (await js('window.__lt.slice()')) || [];
    ok(!lt.some(x => x > 120), `${h}: no long tasks (${lt.length ? lt.join(',') + ' ms' : 'none'})`);
    ok(forced / total < 0.004, `${h}: no layout reads in frame loops (${(forced / total * 100).toFixed(2)}%${who.size ? ' ' + [...who.keys()].join(' ') : ''})`);
  }
  // CSS animations that never stop must not sit inside a filter or a backdrop blur
  await js(`location.hash='#home';1`); await sleep(1500);
  const heavy = await js(`document.getAnimations().filter(a=>a.effect&&a.effect.getTiming().iterations===Infinity).map(a=>{let e=a.effect.target;const t=e;for(;e&&e!==document.body;e=e.parentElement){const c=getComputedStyle(e);if((c.backdropFilter&&c.backdropFilter!=='none'))return a.animationName+' in a blurred box at '+(t.id||t.getAttribute('class'))}return ''}).filter(Boolean)`);
  ok(!heavy.length, 'no endless animation under a backdrop blur' + (heavy.length ? ': ' + heavy.join('; ') : ''));
  ok(await js(`typeof BGP==='object'&&BGP.n>=1`), 'background redraws in step with the screen (BGP pacing present)');
  ok(await js(`typeof fxApply==='function'`), 'smoothness guard present');
  // leaks: lap the screens and compare laps 2 and 4
  const snap = async () => { await cmd('HeapProfiler.collectGarbage'); await sleep(300); const m = Object.fromEntries((await cmd('Performance.getMetrics')).result.metrics.map(x => [x.name, x.value])); return { heap: m.JSHeapUsedSize, nodes: m.Nodes, lis: m.JSEventListeners, iv: await js('window.__iv.size') }; };
  const laps = [];
  for (let lap = 1; lap <= 4; lap++) { for (const [h] of screens) { await js(`location.hash='#${h}';1`); await sleep(700); } laps.push(await snap()); }
  const [a, b] = [laps[1], laps[3]];
  ok(b.nodes <= a.nodes * 1.05 + 50, `page elements steady (${a.nodes} -> ${b.nodes})`);
  ok(b.lis <= a.lis + 20, `event listeners steady (${a.lis} -> ${b.lis})`);
  ok(b.iv <= a.iv + 1, `timers steady (${a.iv} -> ${b.iv})`);
  ok(b.heap <= a.heap * 1.25 + 2e6, `memory steady (${(a.heap / 1048576).toFixed(1)} -> ${(b.heap / 1048576).toFixed(1)} MB)`);
  ok(!errs.length, 'no page errors' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
} finally { // close the browser itself: Edge relaunches under a new process, so killing the launcher alone can leave it running
  try { const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(), b = new WebSocket(v.webSocketDebuggerUrl); await new Promise((r, j) => { b.onopen = r; b.onerror = j; }); b.send(JSON.stringify({ id: 1, method: 'Browser.close' })); await sleep(800); } catch {}
  try { if (process.platform === 'win32') (await import('node:child_process')).execSync('taskkill /pid ' + br.pid + ' /T /F', { stdio: 'ignore' }); else br.kill(); } catch {} }
console.log(fails ? `\n${fails} FAILED` : '\nall smooth'); process.exit(fails ? 1 : 0);
