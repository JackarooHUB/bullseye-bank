'use strict';
// The game's rules, as the server applies them.
// Reward tables (daily bonus, contracts, achievements, level rewards, upgrades) are read straight from the
// game file, so changing a reward in the game changes it here too. The casino maths is ported line for line
// from the game; test/parity.js checks the two agree.
const vm = require('node:vm');
const crypto = require('node:crypto');

// a random number in [0, 1) from the operating system's secure generator
const rand = () => crypto.randomInt(0, 2 ** 47) / 2 ** 47;
const rint = n => crypto.randomInt(0, n);

// "const NAME=<value>" from the game source, read up to the end of the value
function grab(src, name) {
  const at = src.indexOf('const ' + name + '=');
  if (at < 0) throw new Error('rule not found in game file: ' + name);
  let i = at + name.length + 7, depth = 0, q = null;
  const start = i;
  for (; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if ((c === ';' || c === '\n' || c === ',') && depth === 0) break;
  }
  return src.slice(start, i);
}

function load(html) {
  const ev = code => vm.runInNewContext('(' + code + ')', {});
  const T = {
    BON: ev(grab(html, 'BON')),
    CT: ev(grab(html, 'CT')),
    ACH: ev(grab(html, 'ACH')).map(a => ({ id: a.id, r: Number(a.r) || 0, n: a.n })),
    UP: ev(grab(html, 'UP')).map(u => ({ k: u.k, base: u.base, max: u.max })),
    lvCoins: ev(grab(html, 'lvCoins')),
    BET_MIN: ev(grab(html, 'BET_MIN')),
    JP0: ev(grab(html, 'JP0')),
  };
  T.ACHM = Object.fromEntries(T.ACH.map(a => [a.id, a]));
  // the casino games in the game's own order, for picking the day's lucky game the same way the game does
  const gs = html.indexOf('const GAMES=['), ge = html.indexOf('];', gs);
  T.GAME_IDS = [...html.slice(gs, ge).matchAll(/\{id:'([a-z-]+)'/g)].map(m => m[1]);
  return T;
}

// ---- the same seeded generator the game uses to pick each day's contracts
function seeded(str) {
  let h = 2166136261;
  for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return () => { h = Math.imul(h ^ h >>> 15, 2246822507); h = Math.imul(h ^ h >>> 13, 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
// the day's lucky casino game (double jackpot odds), picked exactly like the game's luckyId()
function luckyId(ids, day) { return ids.length ? ids[Math.floor(seeded('lucky-' + day)() * ids.length)] : ''; }
function dailyIds(CT, day) {
  const rnd = seeded('bb-' + day);
  const pick = (arr, n) => { const a = arr.slice(), o = []; while (o.length < n && a.length) o.push(a.splice(Math.floor(rnd() * a.length), 1)[0]); return o; };
  const ids = Object.keys(CT);
  return [...pick(ids.filter(i => CT[i].r), 2), ...pick(ids.filter(i => !CT[i].r), 1)];
}

// ---------- casino maths (from the game) ----------
const SY = ['7', '★', '♠', '♥', '♦', '♣'];
function slotPay([a, b, c]) {
  if (a === b && b === c) return a === '7' ? 25 : a === '★' ? 10 : 5;
  return a === b || b === c || a === c ? 1.7 : 0;
}
const PM = [12, 3, 1.5, 1.3, 1.1, 1, .5, 1, 1.1, 1.3, 1.5, 3, 12];
const mMult = (k, m) => { let x = .97; for (let i = 0; i < k; i++) x *= (25 - i) / (25 - m - i); return k ? x : 1; };
const WO = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23, 10, 5, 24, 16, 33, 1, 20, 14, 31, 9, 22, 18, 29, 7, 28, 12, 35, 3, 26];
const REDS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const rWins = (b, n, pick) => b === 'num' ? n === pick : n !== 0 && (b === 'red' ? REDS.has(n) : b === 'black' ? !REDS.has(n) : b === 'even' ? n % 2 === 0 : b === 'odd' ? n % 2 === 1 : b === 'low' ? n <= 18 : n >= 19);
const R_KINDS = new Set(['num', 'red', 'black', 'even', 'odd', 'low', 'high']);
function bjVal(h) { let v = 0, a = 0; for (const c of h) { v += c.r === 'A' ? 11 : 'JQK'.includes(c.r) || c.r === '10' ? 10 : +c.r; if (c.r === 'A') a++; } while (v > 21 && a) { v -= 10; a--; } return v; }
const bjNat = h => h.length === 2 && bjVal(h) === 21;
function bjShoe() {
  const s = [];
  for (let k = 0; k < 6; k++) for (const su of '♠♥♦♣') for (const r of ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']) s.push({ r, su });
  for (let i = s.length - 1; i > 0; i--) { const j = rint(i + 1); [s[i], s[j]] = [s[j], s[i]]; }
  return s;
}
function hlOpts(v) {
  if (v === 1) return { hi: { p: 12 / 13, ok: x => x > 1 }, lo: { p: 1 / 13, ok: x => x === 1 } };
  if (v === 13) return { hi: { p: 1 / 13, ok: x => x === 13 }, lo: { p: 12 / 13, ok: x => x < 13 } };
  return { hi: { p: (14 - v) / 13, ok: x => x >= v }, lo: { p: v / 13, ok: x => x <= v } };
}
// the house keeps 3% once, on the first right call; later calls in a streak pay the fair odds (same as the game)
const hlStep = (p, n) => (n ? 1 : .97) / p;
const hlDraw = () => ({ v: 1 + rint(13), su: '♠♥♦♣'[rint(4)] });
const Cn = (n, k) => { if (k < 0 || k > n) return 0; let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return r; };
const kP = (p, h) => Cn(p, h) * Cn(40 - p, 10 - h) / Cn(40, 10);
const KPAY=(()=>{const T={},MIN=[0,1,2,2,2,3,3,3,4,4,4],CAP=1000,GOAL=.975;
  /* each pick count gets the biggest table that pays back at most GOAL (97.5%) on average once prizes are rounded down */
  const build=(p,t)=>{const hs=[];for(let h=MIN[p];h<=p;h++)hs.push(h);const m={};let free=hs.slice();
    for(let it=0;it<8;it++){const capped=hs.filter(h=>!free.includes(h)),rest=t-capped.reduce((s,h)=>s+kP(p,h)*CAP/2**(p-h),0),W=free.reduce((s,h)=>s+kP(p,h)**.25,0),k=rest/W;let ch=false;
      free.forEach(h=>{m[h]=k*kP(p,h)**-.75});free=free.filter(h=>{const cp=CAP/2**(p-h);if(m[h]>cp){m[h]=cp;ch=true;return false}return true});if(!ch)break}
    const o={};hs.forEach(h=>{o[h]=m[h]>=100?Math.floor(m[h]):Math.floor(m[h]*10)/10});return o};
  const ev=(p,o)=>Object.keys(o).reduce((s,h)=>s+kP(p,+h)*o[h],0);
  for(let p=1;p<=10;p++){let lo=.9,hi=1.1;for(let i=0;i<40;i++){const mid=(lo+hi)/2;if(ev(p,build(p,mid))<=GOAL)lo=mid;else hi=mid}T[p]=build(p,lo)}
  return T})();
const SCS = [['7', 50, .004], ['★', 15, .01], ['♦', 6, .025], ['♥', 3, .06], ['♣', 2, .09], ['♠', 1, .11]];
function scDeal() {
  let r = rand(), w = null;
  for (const s of SCS) { if (r < s[2]) { w = s; break; } r -= s[2]; }
  const cells = [], cnt = {};
  if (w) { cells.push(w[0], w[0], w[0]); cnt[w[0]] = 3; }
  while (cells.length < 9) { const s = SCS[rint(SCS.length)][0]; if ((cnt[s] || 0) >= 2 || (w && s === w[0])) continue; cnt[s] = (cnt[s] || 0) + 1; cells.push(s); }
  for (let i = cells.length - 1; i > 0; i--) { const j = rint(i + 1); [cells[i], cells[j]] = [cells[j], cells[i]]; }
  return { w: w ? w[0] : null, m: w ? w[1] : 0, cells };
}
const crashPoint = () => Math.max(1, Math.floor(97 / (1 - rand())) / 100);
// a payout in whole coins that is right on average: 19.6 coins pays 20 six times in ten and 19 the rest, so small bets
// get the advertised odds instead of losing the fraction to rounding down every time
const pay = x => { x = Math.round(x * 1e6) / 1e6; const f = Math.floor(x); return f + (rand() < x - f ? 1 : 0); };
const crashAt = ms => Math.exp(.12 * ms / 1000);

module.exports = {
  load, seeded, dailyIds, rand, rint, luckyId,
  SY, slotPay, PM, mMult, WO, REDS, rWins, R_KINDS, bjVal, bjNat, bjShoe, hlOpts, hlStep, hlDraw, KPAY, SCS, scDeal, crashPoint, crashAt, pay,
};
