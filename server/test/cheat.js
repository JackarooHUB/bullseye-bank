// Leaderboard cheating: made-up scores, edited logs, impossible aim and reused seeds must all be refused.
const fs = require('fs'), path = require('path');
let now = Date.now(); Date.now = () => now;
const RD = require('../rounds'), { createWallets } = require('../wallet');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8'), mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const W = createWallets({ store, html, log: () => {}, pushTo: () => {} });
let bad = 0; const ok = (c, m) => { if (!c) bad++; console.log(c ? 'ok  ' : 'BAD ', m); };
const call = (c, op, a) => { try { return W.handle(c, op, a || {}); } catch (e) { return { err: e.code || e.message }; } };
const P = n => { const c = { uid: 'u_' + n, sess: n }; c.ns = call(c, 'hello', { sess: n, tz: 0 }).ns; return c; };
const { micro } = require('./play');
const round = (c, a = {}, b = {}) => { const seed = a.seed || c.ns[0], s = call(c, 'run.start', { k: 'range', len: 60, mode: 'micro', seed, ...a }); now += (b.wait ?? 60) * 1000; const log = 'log' in b ? b.log : { s: micro(seed, 100) }; delete b.wait; const r = call(c, 'run.end', { tok: s.tok, t: 60, earned: 1e6, ...b, log }); if (r.ns) c.ns = r.ns; return Object.assign(r, { start: s }); };
const best = c => W.lbOf(c.uid, 1e9).micro;

let c = P('honest'), r = round(c); ok(r.counted && !r.why && r.pts > 5000 && best(c) === r.pts && r.rk.games === 1, `an honest round counts (${r.pts} pts, +${r.rk.rr} RR)`);
c = P('nolog'); r = round(c, {}, { log: null, pts: 99999 }); ok(!r.counted && best(c) === 0 && r.rk.rr === 0, 'a score without a log is refused');
c = P('miss'); { const l = micro(c.ns[0], 100); l[50][1] += 4000; r = round(c, {}, { log: { s: l } }); ok(r.why === 'missed' && best(c) === 0, 'a claimed hit that missed the target is refused'); }
c = P('ghost'); { const l = micro(c.ns[0], 100); l.push([590000, 0, 0, 500, 1]); r = round(c, {}, { log: { s: l } }); ok(r.why === 'no_target', 'hitting a target that was never there is refused'); }
c = P('twice'); { const l = micro(c.ns[0], 100); l.splice(51, 0, l[50].slice()); r = round(c, {}, { log: { s: l } }); ok(!!r.why, 'hitting one target twice is refused'); }
c = P('fast'); r = round(c, {}, { wait: 10 }); ok(r.why === 'too_fast' && best(c) === 0, 'a 60-second round sent after 10 seconds is refused');
c = P('own'); r = round(c, { seed: 'mine' }, { log: { s: micro('mine', 100) } }); ok(r.why === 'no_seed' && best(c) === 0, 'targets the player picked themselves don\'t count');
c = P('again'); { const seed = c.ns[0]; round(c); const b = best(c); r = round(c, { seed }, { log: { s: micro(seed, 110) } }); ok(r.why === 'no_seed' && best(c) === b, 'practising the same targets and sending them again is refused'); }
c = P('robot'); r = round(c, {}, { log: { s: micro(c.ns[0], 600, 900) } }); ok(r.why === 'odd' && best(c) === 0 && W.adminView(c.uid).odd.n === 1, 'inhuman speed is kept off the boards and shown to the owner');
c = P('perfect'); r = round(c, {}, { log: { s: micro(c.ns[0], 100, 5000, 0) } }); ok(r.why === 'odd', 'a hundred hits in the exact centre is kept off the boards');
c = P('custom'); r = round(c, {}, { p: { size: 1.8 } }); ok(!r.counted && best(c) === 0, 'bigger targets don\'t count for the boards');
c = P('junk'); for (const log of [{ s: 'x' }, { s: [[1, 2]] }, { s: [[NaN, 0, 0, 0, 0]] }, { s: Array(5000).fill([1, 0, 0, -1, 0]) }, [], 7, { s: [[1e9, 0, 0, -1, 0]] }]) { r = round(c, {}, { log }); ok(r.why && best(c) === 0, 'junk log refused: ' + r.why); }
// tracking: claiming to be on target without aiming at it
c = P('trk'); { const a = []; for (let i = 0; i < 3600; i++) a.push(166, 0, 0); r = round(c, { mode: 'track' }, { log: { on: [0, 597000], a } }); ok(r.why === 'off_target', 'claiming to be on a moving target while looking straight ahead is refused'); }
c = P('trk2'); r = round(c, { mode: 'track' }, { log: { on: [0, 600000], a: [] } }); ok(r.why === 'no_samples', 'time on target with no aim behind it is refused');
// daily challenge: three tries, checked scores only
c = P('day'); for (let i = 0; i < 4; i++) { r = round(c, { kind: 'daily' }, { log: null, wait: 30, t: 30 }); if (i === 3) ok(r.start.err === 'no_tries', 'a fourth daily try is refused'); }
ok(!(W.dcOf(c.uid).best > 0), 'an unchecked daily score is never posted'); c = P('day2'); ok(call(c, 'claim', { k: 'dc' }).err === 'not_yet', 'the daily reward needs a finished try');
// duels: only replayed scores decide, no second go
{ const a = P('dA'), b = P('dB'), id = 'duelcheat'; for (const x of [a, b]) { call(x, 'esc.take', { id, stake: 40 }); call(x, 'esc.start', { id }); }
  const g = { k: 'range', len: 30, mode: 'micro', kind: 'duel', id }, sa = call(a, 'run.start', g), sb = call(b, 'run.start', g); ok(call(b, 'run.start', g).err === 'already_played', 'a duel round can\'t be started twice');
  now += 30000; call(a, 'run.end', { tok: sa.tok, t: 30, log: { s: micro('du-' + id, 20) } }); call(b, 'run.end', { tok: sb.tok, t: 30, pts: 1e6, log: null }); call(b, 'esc.report', { id, score: 1e6 });
  const pa = call(a, 'esc.settle', { id }), pb = call(b, 'esc.settle', { id }); ok(pa.paid === 80 && pb.paid === 0, `a made-up duel score loses the pot (${pa.paid} / ${pb.paid})`); }
{ const a = P('dC'), b = P('dD'), id = 'duelsilent'; for (const x of [a, b]) { call(x, 'esc.take', { id, stake: 40 }); call(x, 'esc.start', { id }); }
  const s = call(a, 'run.start', { k: 'range', len: 30, mode: 'micro', kind: 'duel', id }); now += 30000; call(a, 'run.end', { tok: s.tok, t: 30, log: { s: micro('du-' + id, 20) } }); ok(call(b, 'esc.settle', { id }).paid === 0, 'the loser can\'t get the stake back by staying silent'); }
{ const s = JSON.parse(W.patchSave('u_nolog', JSON.stringify({ coins: 9e9, rk: { rr: 9999, peak: 9999, games: 1 } }))); ok(s.rk.rr === 0 && s.coins < 1e6, 'an edited save can\'t raise a rank'); }
// Fade: a target shrinks, so a wide shot only counts while it is still big, and a target that ran out can't be hit
{
  const seed = 'fade-check', r = RD.seeded(seed), x = (r() - .5) * 10, y = Math.max(.5, 2.2 + (r() - .5) * 4.2), life = 1.6 + r() * 1.2, L = { value: 0, combo: 0 };
  const shot = (t, off) => { const tx = x, ty = y - 1.6 + off, tz = -12, yaw = Math.atan2(-tx, -tz), pitch = Math.asin(ty / Math.hypot(tx, ty, tz)); return RD.replay({ mode: 'fade', seed, dur: 60, p: {}, log: { s: [[Math.round(t * 1e4), Math.round(yaw * 1e5), Math.round(pitch * 1e5), 0, 0]] }, lv: L }); };
  const a = shot(.1, .3), b = shot(life * .95, .3), c = shot(life * .95, .05), d = shot(life + .05, 0);
  for (const [n, good] of [['a wide shot at a full-size Fade target counts', a.ok && a.hits === 1], ['the same shot is refused once it has shrunk', !b.ok && b.why === 'missed'], ['a close shot at the small target counts', c.ok && c.hits === 1], ['a Fade target that ran out is refused', !d.ok && d.why === 'no_target']]) { console.log(good ? 'PASS' : 'FAIL', n); if (!good) bad++; }
}

console.log(bad ? bad + ' BAD' : 'all refused'); process.exit(bad ? 1 : 0);
