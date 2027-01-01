// The weekly tournament: tries, checked scores, ties, prizes paid once, trophies, bans, and a restart in the middle of paying.
const fs = require('fs'), path = require('path');
let now = Date.UTC(2027, 0, 6, 12); Date.now = () => now; // a Wednesday
const { createWallets } = require('../wallet'), { modeOf, startOf, WEEK } = require('../weekly'), { micro } = require('./play');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8'), mem = new Map(), cp = x => JSON.parse(JSON.stringify(x));
const store = { get: p => mem.has(p) ? { data: cp(mem.get(p)) } : null, set: (p, d) => mem.set(p, cp(d)), delete: p => mem.delete(p), list: c => [...mem].filter(([k]) => k.startsWith(c + '/') && k.split('/').length === 2).map(([k, d]) => ({ id: k.slice(c.length + 1), data: cp(d) })) };
const bans = new Set(); let told = 0; const make = () => createWallets({ store, html, log: () => {}, pushTo: () => {}, banned: u => bans.has(u), onWeek: () => told++ });
let W = make(), bad = 0; const ok = (c, m) => { if (!c) bad++; console.log(c ? 'ok  ' : 'BAD ', m); };
const call = (c, op, a) => { try { return W.handle(c, op, a || {}); } catch (e) { return { err: e.code || e.message }; } };
const P = (n, tz = 0) => { const c = { uid: 'u_' + n, sess: n }; call(c, 'hello', { sess: n, tz }); return c; };
const start = c => call(c, 'run.start', { k: 'range', len: 150, mode: 'grid', kind: 'week', seed: 'mine' });
const seedOf = () => mem.get('sys/week').seed;
const play = (c, hits, o = {}) => { const s = start(c); if (s.err) return s; now += (o.wait ?? 60) * 1000; return call(c, 'run.end', { tok: s.tok, t: o.t ?? 60, quit: o.quit, log: 'log' in o ? o.log : { s: micro(seedOf(), hits) }, pts: 1e6 }); };
const coins = c => call(c, 'bal').coins, view = c => call(c, 'week');

// all eight drills take their turn, and the week starts on a Monday
const eight = new Set(Array.from({ length: 8 }, (_, i) => modeOf(startOf(now) + i * WEEK))); ok(eight.size === 8 && new Date(startOf(now)).getUTCDay() === 1, 'eight weeks, eight drills, each starting on a Monday');
while (modeOf(startOf(now)) !== 'micro') now += WEEK; // the test can play Precision
const a = P('ann'), b = P('bob'), c = P('cat'), d = P('dan'), x = P('cheat'), z = P('ban');
let v = view(a); ok(v.mode === 'micro' && v.of === 0 && v.me.left === 3 && v.ends - now > 0 && v.next === modeOf(startOf(now) + WEEK), 'a new week is empty and says what comes next');
let r = play(a, 80); ok(r.wk && r.wk.best === r.pts && r.pts > 5000 && r.wk.place === 1 && r.wk.left === 2 && r.wk.pb === 1, `a checked round goes on the board (${r.pts} pts)`);
const first = r.pts; r = play(a, 40); ok(r.wk.best === first && !r.wk.pb && r.wk.left === 1, 'a worse try keeps the best score');
ok(!r.counted && Object.values(W.lbOf('u_ann', 0)).length && W.lbOf('u_ann', 0).micro === 0, 'tournament rounds stay off the drill boards');
r = play(a, 0, { wait: .5, t: .5, quit: 1, log: { s: [] } }); ok(r.wk.left === 1, 'leaving in the first second gives the try back');
r = play(a, 0, { wait: 20, t: 20, quit: 1, log: { s: [] } }); ok(r.wk.left === 0, 'quitting later uses it up'); ok(start(a).err === 'no_tries', 'a fourth try the same day is refused');
now += 86400000; ok(view(a).me.left === 3, 'three new tries the next day');
r = play(x, 0, { log: null }); ok(r.why === 'no_log' && r.wk.best === 0 && r.wk.of === 1, 'a score without a log is refused');
r = play(x, 0, { log: { s: micro('mine', 80) } }); ok(r.why && r.wk.best === 0, 'targets the player picked themselves are refused');
r = play(x, 0, { log: { s: micro(seedOf(), 600, 900) } }); ok(r.wk.best === 0, 'inhuman speed is refused');
ok(start(x).err === 'no_tries', 'and those used up the tries');
now += 1000; play(b, 100); play(c, 80); play(z, 110); play(d, 20);
v = view(c); ok(v.me.place === 4 && v.top[2].u === 'u_ann' && v.top[2].s === v.top[3].s, 'on a tie, whoever got there first is ahead');
bans.add('u_ban'); W.week.resort(); v = view(b); ok(v.of === 4 && v.me.place === 1 && v.me.prize === 5000, 'a banned player disappears from the board');
ok(!JSON.stringify(v.top).includes('coins'), 'the board never shows coins');
// the last minute, and a round that runs past the end
now = startOf(now) + WEEK - 70000; ok(start(b).err === 'week_ending', 'no new rounds in the last minute');
now -= 10000; const late = start(b), seed = seedOf(), had = { a: coins(a), b: coins(b), c: coins(c), d: coins(d), x: coins(x), z: coins(z) };
now += 90000; const saved = new Map([...mem].map(([k, q]) => [k, cp(q)])); W.week.cur();
const got = { a: coins(a) - had.a, b: coins(b) - had.b, c: coins(c) - had.c, d: coins(d) - had.d, x: coins(x) - had.x, z: coins(z) - had.z };
ok(JSON.stringify(got) === JSON.stringify({ a: 3000, b: 5000, c: 2000, d: 1000, x: 0, z: 0 }), 'prizes: 5,000, 3,000, 2,000, 1,000 for the top ten, nothing without a score ' + JSON.stringify(got));
W.week.cur(); now += 60000; W.week.cur(); ok(coins(b) - had.b === 5000, 'and only once'); ok(told >= 2, 'everyone online is told');
v = view(b); ok(v.got === 1 && v.was.place === 1 && v.was.prize === 5000 && v.tr[0] === 1 && v.last.top[0].u === 'u_bob' && v.of === 0 && v.me.best === 0, 'the winner sees the result and a gold trophy, and the new week starts empty');
call(b, 'week.seen'); ok(!view(b).got, 'the result is shown once'); ok(JSON.stringify(W.lbOf('u_cat', 0).tr) === '[0,0,1]', 'third place gets bronze');
r = call(b, 'run.end', { tok: late.tok, t: 60, log: { s: micro(seed, 118) } }); ok(r.wk.late && view(b).of === 0, 'a round from last week doesn\'t count for this one');
ok(seedOf() !== seed && ![...mem.keys()].some(k => k.startsWith('wk/')), 'the new week has new targets and a clean board');
// a server that stopped halfway through paying: ann's wallet was saved, the rest wasn't
{ const paid = cp(mem.get('data/users/u_bob/wallet')); mem.clear(); for (const [k, q] of saved) mem.set(k, q); paid.coins = had.b + 5000; paid.wkd = saved.get('sys/week').id; mem.set('data/users/u_bob/wallet', paid);
  W = make(); W.week.cur(); ok(coins(b) - had.b === 5000 && coins(a) - had.a === 3000 && coins(c) - had.c === 2000, 'after a restart in the middle of paying, nobody is paid twice or missed'); }
W = make(); v = view(a); ok(v.last.of === 4 && v.of === 0, 'a restart keeps the week');
while (modeOf(startOf(now)) !== 'micro') now += WEEK; view(a); ok(view(a).last.of === 4, 'weeks nobody played keep the last podium');
play(a, 90); W = make(); ok(view(b).of === 1 && view(a).me.best > 0, 'scores survive a restart'); W.week.drop('u_ann'); ok(view(b).of === 0 && view(a).me.best === 0, 'the owner can remove a score');
console.log(bad ? bad + ' BAD' : 'tournament ok'); process.exit(bad ? 1 : 0);
