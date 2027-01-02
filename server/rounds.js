'use strict';
// Replays an aim round from the log the page sends, and works out the score itself.
// The server hands out the seed that places the targets. The page logs every shot (when, where it was aimed, which
// target it claims) or, for tracking drills, when it was on the target plus where it was aimed about 60 times a second.
// Here the same targets are placed again and every claim is checked, so a made-up score is refused.
// The target maths below must stay the same as the page's (test/replay.mjs plays real rounds and compares the two).
//
// Times are whole ticks of 1/10,000 s; angles are in 1/100,000 rad.

const TK = 1e4, AN = 1e5, D2R = Math.PI / 180, EY = 1.6, WZ = -12, STEP = 1 / 240;
const MODES = new Set(['grid', 'flick', 'micro', 'multi', 'track', 'drift', 'orbit', 'reflex', 'sides', 'dart', 'fade', 'sweep', 'split', 'turn']);
const isTrk = m => m === 'track' || m === 'orbit' || m === 'sweep', isFast = m => m === 'flick' || m === 'reflex' || m === 'sides';
const MF = { grid: .7, multi: .7, flick: 1.2, micro: 1.2, reflex: 1.4, drift: 1, sides: 1.2, dart: 1.3, fade: .8, split: .9, turn: 1.5 };
const SHAPE = { sphere: 1.01, disc: 1.03, cube: 1.26 }; // how far past its radius each target shape can be hit
const AREA = { tight: .75, normal: 1, wide: 1.3 }, TRK = { slow: 2.4, normal: 3.6, fast: 5 };

function seeded(str) {
  let h = 2166136261;
  for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return () => { h = Math.imul(h ^ h >>> 15, 2246822507); h = Math.imul(h ^ h >>> 13, 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
const clampN = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
// drill settings: anything but the defaults makes a round custom (pays coins, never ranks)
function params(p) {
  p = p && typeof p === 'object' ? p : {};
  return {
    gridN: Math.round(clampN(p.gridN, 1, 6, 3)), size: clampN(p.size, .5, 1.8, 1), area: AREA[p.area] ? p.area : 'normal',
    spd: TRK[p.spd] ? p.spd : 'normal', life: clampN(p.life, .5, 2, 1), shape: SHAPE[p.shape] ? p.shape : 'sphere',
  };
}
const isDefault = p => p.gridN === 3 && p.size === 1 && p.area === 'normal' && p.spd === 'normal' && p.life === 1;

// distance from a point to the line of sight, and whether the point is in front
function offLine(yaw, pitch, x, y, z) {
  const dx = -Math.sin(yaw) * Math.cos(pitch), dy = Math.sin(pitch), dz = -Math.cos(yaw) * Math.cos(pitch);
  const vy = y - EY, along = x * dx + vy * dy + z * dz;
  if (along <= 0) return Infinity;
  return Math.hypot(x - dx * along, vy - dy * along, z - dz * along);
}
// a value moving at a steady speed and bouncing between two walls
function bounce(p0, v, t, lo, hi) {
  const w = hi - lo; let k = (p0 - lo + v * t) % (2 * w);
  if (k < 0) k += 2 * w;
  return lo + (k > w ? 2 * w - k : k);
}

const bad = why => { const e = new Error(why); e.why = why; throw e; };

function shotRound(mode, rnd, P, dur, log, lv) {
  const a = AREA[P.area], sz = P.size, tg = new Map();
  let ids = 0, fc = 0, prev = null, lastCell = -1, any = false;
  const put = t => { t.id = ids++; tg.set(t.id, t); return t; };
  const far = (p, d) => [...tg.values()].every(t => { const q = t.at(p.t); const dx = q[0] - p.x, dy = q[1] - p.y, dz = 0; return Math.sqrt(dx * dx + dy * dy + dz * dz) > d; });
  const still = (x, y, z) => () => [x, y, z];
  const dir = (yd, pd, dist) => { const y = yd * D2R, p = pd * D2R; return [-Math.sin(y) * Math.cos(p) * dist, EY + Math.sin(p) * dist, -Math.cos(y) * Math.cos(p) * dist]; };
  const wall = (t, d) => { const w = 10 * a, h = 4.2 * a; let p; for (let i = 0; i < 24; i++) { p = { x: (rnd() - .5) * w, y: Math.max(.5, 2.2 + (rnd() - .5) * h), t }; if (far(p, d)) break; } return p; };
  const spawn = {
    grid(t) {
      const used = [...tg.values()].map(x => x.cell), open = [];
      for (let i = 0; i < 20; i++) if (!used.includes(i) && i !== lastCell) open.push(i);
      const c = open[Math.floor(rnd() * open.length)];
      put({ r: .42 * sz, born: t, cell: c, at: still(((c % 5) / 4 - .5) * 7.2 * a, 2.15 + ((Math.floor(c / 5)) / 3 - .5) * 2.9 * a, WZ) });
    },
    multi(t) { const p = wall(t, 1.15); put({ r: .28 * sz, born: t, at: still(p.x, p.y, WZ) }); },
    flick(t) {
      const c = fc++ % 2 === 0, yd = c ? (rnd() - .5) * 3 : (rnd() < .5 ? -1 : 1) * (8 + rnd() * 40) * a, pd = c ? 1 + (rnd() - .5) * 2 : -6 + rnd() * 26 * a;
      put({ r: .45 * sz, born: t, at: still(...dir(yd, Math.max(-7, pd), 12)) });
    },
    micro(t) {
      const pv = prev || { yd: 0, pd: 2 }, an = rnd() * Math.PI * 2, d = 2.5 + rnd() * 4.5;
      let yd = pv.yd + Math.cos(an) * d, pd = pv.pd + Math.sin(an) * d;
      const lim = 18 * a; if (Math.abs(yd) > lim) yd = Math.sign(yd) * lim - (yd - Math.sign(yd) * lim);
      pd = Math.max(-5, Math.min(14 * a, pd)); prev = { yd, pd };
      put({ r: .16 * sz, born: t, at: still(...dir(yd, pd, 10)) });
    },
    drift(t) {
      const p = wall(t, 1.6), hw = 5 * a, y0 = Math.max(.5, 2.2 - 2.1 * a), y1 = 2.2 + 2.1 * a;
      const sp = (1.3 + rnd() * 1.3) * (.9 + Math.min(.35, t / dur * .35)), an = rnd() * Math.PI * 2, vx = Math.cos(an) * sp, vy = Math.sin(an) * sp * .55;
      put({ r: .34 * sz, born: t, at: n => [bounce(p.x, vx, n - t, -hw, hw), bounce(p.y, vy, n - t, y0, y1), WZ] });
    },
    reflex(t) { put({ r: .45 * sz, born: t, at: still(...dir((rnd() - .5) * 90 * a, -6 + rnd() * 28 * a, 11)) }); },
    sides(t) { const sd = fc++ % 2 === 0 ? -1 : 1; put({ r: .42 * sz, born: t, at: still(...dir(sd * (15 + rnd() * 25) * a, -3 + rnd() * 13 * a, 12)) }); },
    dart(t) {
      const w = 10 * a, h = 4.2 * a, x0 = (rnd() - .5) * w, y0 = Math.max(.5, 2.2 + (rnd() - .5) * h), sp = (3.6 + rnd() * 1.8) * (.9 + Math.min(.35, t / dur * .35)), vx = (rnd() < .5 ? -1 : 1) * sp, vy = (rnd() - .5) * sp * .6;
      put({ r: .27 * sz, born: t, at: n => [bounce(x0, vx, n - t, -5 * a, 5 * a), bounce(y0, vy, n - t, Math.max(.5, 2.2 - 2.1 * a), 2.2 + 2.1 * a), WZ] });
    },
    // Split: one big target. Hitting it throws out two small ones, flying apart from where it was
    split(t) { const p = wall(t, 1); put({ r: .62 * sz, born: t, big: 1, at: still(p.x, p.y, WZ) }); },
    halves(t, x, y) {
      const sp = 1.7 + rnd() * 1.1, an = (rnd() - .5) * 1.2, vx = Math.cos(an) * sp, vy = Math.sin(an) * sp;
      for (const k of [-1, 1]) put({ r: .3 * sz, born: t, at: n => [bounce(x, k * vx, n - t, -5 * a, 5 * a), bounce(y, k * vy, n - t, Math.max(.5, 2.2 - 2.1 * a), 2.2 + 2.1 * a), WZ] });
    },
    // About-face: each target is at least a third of a turn away from the last one, all the way round the player
    turn(t) { const yd = (prev ? prev.yd + (rnd() < .5 ? -1 : 1) * (110 + rnd() * 70) : 0); prev = { yd: yd - 360 * Math.round(yd / 360) }; const pd = -2 + rnd() * 14 * a, dz = -Math.cos(prev.yd * D2R) * Math.cos(pd * D2R), d = dz > 0 ? Math.min(11, 5 / dz) : 11; put({ r: .05 * d * sz, born: t, at: still(...dir(prev.yd, pd, d)) }); },   // the wall behind is closer, so those targets are too (and smaller, to look the same size)
    // the target shrinks to a third of its size over its life
    fade(t) {
      const p = wall(t, 1.4), life = (1.6 + rnd() * 1.2) * P.life;
      put({ r: .46 * sz, born: t, end: t + life, k: n => .3 + .7 * Math.max(0, (life - (n - t)) / life), at: still(p.x, p.y, WZ) });
    },
  };
  // targets that ran out by time t are replaced at the moment they ran out, oldest first
  const fadeTo = t => {
    for (;;) {
      let x = null; for (const g of tg.values()) if (!x || g.end < x.end) x = g;
      if (t < x.end) return; tg.delete(x.id); exp++; combo = 0; spawn.fade(x.end);
    }
  };
  let next = .5, exp = 0; // reflex: when the next target appears
  let combo = 0, maxC = 0, hits = 0, shots = 0, pts = 0, bulls = 0, earned = 0, lastT = 0, centred = 0;
  const reacts = [], hitT = [], maxM = 2 + lv.combo * .5;
  // reflex targets come and go on their own clock: catch up to time t
  const reflexTo = t => {
    for (;;) {
      const x = tg.values().next().value;
      if (x) { if (t < x.born + P.life) return; tg.delete(x.id); exp++; combo = 0; next = x.born + P.life + .25 + rnd() * .45; }
      else { if (t < next) return; spawn.reflex(next); any = true; }
    }
  };
  if (mode !== 'reflex') { const n = { grid: P.gridN, multi: 6, drift: 3, fade: 3 }[mode] || 1; for (let i = 0; i < n; i++) spawn[mode](0); }
  if (!Array.isArray(log.s) || log.s.length > 4000) bad('bad_log');
  for (const s of log.s) {
    if (!Array.isArray(s) || s.length !== 5 || s.some(v => !Number.isInteger(v))) bad('bad_log');
    const t = s[0] / TK, yaw = s[1] / AN, pitch = s[2] / AN;
    if (t < lastT || t > dur + .06) bad('bad_time');
    lastT = t; shots++;
    if (mode === 'reflex') reflexTo(t); else if (mode === 'fade') fadeTo(t);
    if (s[3] < 0) { combo = 0; pts = Math.max(0, pts - 25); continue; }
    const g = tg.get(s[3]);
    if (!g) bad('no_target');
    const q = g.at(t), off = offLine(yaw, pitch, q[0], q[1], q[2]);
    const r = g.r * (g.k ? g.k(t) : 1);
    if (!(off <= r * SHAPE[P.shape] + .004)) bad('missed');
    const bull = s[4] === 1 && off <= r * .39 + .002, react = Math.max(0, t - g.born);
    hits++; combo++; maxC = Math.max(maxC, combo); if (bull) bulls++; if (off < r * .03) centred++;
    reacts.push(react); hitT.push(t);
    earned += Math.max(1, Math.round((2 + lv.value) * Math.min(1 + combo * .1, maxM) * (MF[mode] || 1) * (bull ? 1.3 : 1)));
    pts += 100 + (bull ? 50 : 0) + Math.min(combo, 20) * 5 + (isFast(mode) ? Math.max(0, Math.round(150 - react * 200)) : 0);
    if (mode === 'grid') lastCell = g.cell;
    tg.delete(g.id);
    if (mode === 'reflex') next = t + .2 + rnd() * .4; else if (mode === 'split') { if (g.big) spawn.halves(t, q[0], q[1]); else if (!tg.size) spawn.split(t); } else spawn[mode](t);
  }
  // faster than any person: hitting a brand-new target in under a tenth of a second, or 14 hits a second for 5 seconds
  let odd = '';
  if (hits >= 8 && (isFast(mode) || mode === 'micro')) { const m = reacts.slice().sort((x, y) => x - y)[hits >> 1]; if (m < .1) odd = 'reaction'; }
  for (let i = 70; i < hitT.length; i++) if (hitT[i] - hitT[i - 70] < 5) { odd = 'speed'; break; }
  if (hits >= 20 && centred >= hits * .9) odd = odd || 'dead_centre';
  return { hits, shots, pts: Math.round(pts), bulls, earned, maxC, onT: 0, exp, odd, end: lastT };
}

// the tracking target's path, one fixed step at a time, so it is the same on every computer
function trackPath(mode, rnd, P, dur) {
  const a = AREA[P.area], k = { x: 0, y: 2.2, vx: 0, vy: 0, tx: 0, ty: 0, next: 0 }, xs = [0], ys = [2.2], N = Math.ceil((dur + .1) / STEP) + 1;
  for (let n = 0; n < N; n++) {
    const dt = STEP, sp = TRK[P.spd] * (.85 + Math.min(.3, n * STEP / dur * .3));
    k.next -= dt;
    if (mode === 'orbit') {
      if (k.th == null) Object.assign(k, { th: 0, cx: 0, cy: 2.3, tcx: 0, tcy: 2.3, r: 1.6, tr: 1.6, dir: 1 });
      if (k.next <= 0) { k.next = .7 + rnd() * 1.1; k.tr = (1 + rnd() * 1.5) * Math.min(1.2, a); k.tcx = (rnd() - .5) * 6 * a; k.tcy = 1.9 + rnd() * .9; if (rnd() < .4) k.dir = -k.dir; }
      const e = Math.min(1, dt * 1.6); k.r += (k.tr - k.r) * e; k.cx += (k.tcx - k.cx) * e * .6; k.cy += (k.tcy - k.cy) * e * .6; k.th += k.dir * sp * .85 / Math.max(.6, k.r) * dt;
      k.x = k.cx + Math.cos(k.th) * k.r; k.y = Math.max(.7, Math.min(3.9, k.cy + Math.sin(k.th) * k.r * .75));
    } else if (mode === 'sweep') {
      if (k.th == null) Object.assign(k, { th: 0, w: 0, tw: 1, cy: 2.2, tcy: 2.2 });
      if (k.next <= 0) { k.next = 1.1 + rnd() * 1.6; k.tw = .75 + rnd() * .6; k.tcy = 1.6 + rnd() * 1.5; }
      const e = Math.min(1, dt * 1.4); k.w += (k.tw - k.w) * e; k.cy += (k.tcy - k.cy) * e; k.th += sp * k.w * .24 * dt;
      k.x = Math.sin(k.th) * 6.4 * a; k.y = Math.max(.7, Math.min(3.9, k.cy + Math.sin(k.th * 2) * .35));
    } else {
      if (k.next <= 0) { k.next = .4 + rnd() * .9; k.tx = (rnd() < .5 ? -1 : 1) * sp * (.55 + rnd() * .45); k.ty = (rnd() - .5) * sp * .5; }
      const e = Math.min(1, dt * 5); k.vx += (k.tx - k.vx) * e; k.vy += (k.ty - k.vy) * e; k.x += k.vx * dt; k.y += k.vy * dt;
      const lim = 6 * a; if (Math.abs(k.x) > lim) { k.x = Math.sign(k.x) * lim; k.tx = -k.tx; k.vx = -k.vx; } if (k.y < .9 || k.y > 3.7) { k.y = Math.max(.9, Math.min(3.7, k.y)); k.ty = -k.ty; k.vy = -k.vy; }
    }
    xs.push(k.x); ys.push(k.y);
  }
  return t => { const f = t / STEP, i = Math.min(xs.length - 2, Math.floor(f)), g = Math.min(1, f - i); return [xs[i] + (xs[i + 1] - xs[i]) * g, ys[i] + (ys[i + 1] - ys[i]) * g]; };
}

function trackRound(mode, rnd, P, dur, log, lv) {
  const on = log.on, aim = log.a;
  // on: [start, end, start, end, ...]; a: [time, yaw, pitch, ...], each number the change from the one before
  if (!Array.isArray(on) || on.length % 2 || on.length > 8000 || !Array.isArray(aim) || aim.length % 3 || aim.length > 40000) bad('bad_log');
  if (![...on, ...aim].every(Number.isInteger)) bad('bad_log');
  const at = trackPath(mode, rnd, P, dur), r = .5 * P.size, endT = Math.round((dur + .06) * TK);
  let t = 0; const runs = [];
  for (let i = 0; i < on.length; i += 2) { const s = t + on[i], e = s + on[i + 1]; if (on[i] < 0 || on[i + 1] <= 0 || e > endT) bad('bad_time'); runs.push([s, e]); t = e; }
  // every stretch on the target has to be backed by aim samples that really point at it, with no gaps
  let ri = 0, T = 0, Y = 0, H = 0, inside = 0, wrong = 0, tight = 0, last = -1;
  const seen = runs.map(() => 0);
  const gapBad = (from, to, x) => Math.min(to, x[1]) - Math.max(from, x[0]) > 1200;
  for (let i = 0; i < aim.length; i += 3) {
    if (aim[i] < 0) bad('bad_time');
    const was = T; T += aim[i]; Y += aim[i + 1]; H += aim[i + 2];
    if (T > endT) bad('bad_time');
    while (ri < runs.length && runs[ri][1] < T) { if (gapBad(Math.max(was, last), T, runs[ri])) bad('no_samples'); ri++; }
    const x = runs[ri];
    if (x && gapBad(was, T, x)) bad('no_samples');
    if (x && T > x[0] && T <= x[1]) {
      const p = at(T / TK), off = offLine(Y / AN, H / AN, p[0], p[1], -11);
      inside++; seen[ri]++; if (off > r * SHAPE[P.shape] + .01) wrong++; if (off < r * .06) tight++;
    }
    last = T;
  }
  for (; ri < runs.length; ri++) if (gapBad(last, runs[ri][1], runs[ri])) bad('no_samples');
  if (wrong > inside * .01) bad('off_target');
  // points tick in for every quarter second on the target; more than 0.15 s off it starts the streak again
  let combo = 0, maxC = 0, tick = 0, pts = 0, earned = 0, onT = 0, prevEnd = 0; const maxM = 2 + lv.combo * .5;
  for (const [s, e] of runs) {
    if (s - prevEnd > 1500 && combo) { combo = 0; tick = 0; }
    onT += e - s; tick += e - s; prevEnd = e;
    while (tick >= 2500) { tick -= 2500; combo++; maxC = Math.max(maxC, combo); pts += 25 + Math.min(combo, 40) * .625; earned += Math.max(1, Math.round((2 + lv.value) * .5 * Math.min(1 + combo * .1, maxM))); }
  }
  const odd = inside > 600 && tight >= inside * .95 ? 'dead_centre' : '';
  return { hits: 0, shots: 0, pts: Math.round(pts), bulls: 0, earned, maxC, onT: onT / TK, exp: 0, odd, end: Math.max(t, T) / TK };
}

// returns {ok:true, hits, pts, ...} or {ok:false, why}
function replay({ mode, seed, dur, p, log, lv }) {
  try {
    if (!MODES.has(mode) || !log || typeof log !== 'object') return { ok: false, why: 'bad_log' };
    const P = params(p), rnd = seeded(String(seed)), L = { value: lv.value || 0, combo: lv.combo || 0 };
    const o = (isTrk(mode) ? trackRound : shotRound)(mode, rnd, P, dur, log, L);
    return Object.assign(o, { ok: true, custom: !isDefault(P), acc: isTrk(mode) ? Math.round(o.onT / dur * 100) : o.shots ? Math.round(o.hits / o.shots * 100) : 0 });
  } catch (e) { return { ok: false, why: e.why || 'bad_log' }; }
}

// rank points for one full round: the same sums the page shows
function rankGain(rr, mode, dur, o) {
  const a = o.acc / 100, top = { grid: 55, multi: 45, micro: 20, flick: 22, reflex: 22, drift: 40, sides: 22, dart: 20, fade: 38, split: 40, turn: 15 }[mode] || 22;
  const s = isTrk(mode) ? Math.min(100, o.acc * (.85 + .15 * Math.min(1, o.maxC / 40))) : Math.min(100, o.hits / dur * 30 / top * 100 * (.55 + .45 * a));
  const exp = 25 + rr / 25; let d = Math.max(-20, Math.min(35, Math.round((s - exp) * .8)));
  if (d === 0) d = s >= exp ? 1 : -1;
  return Math.max(0, rr + d) - rr;
}

module.exports = { replay, rankGain, seeded, MODES, isTrk };
