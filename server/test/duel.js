const fs = require('fs'), path = require('path');
// a duel has to run before scores count: each report comes 30 seconds after the last step
let now = Date.now(); Date.now = () => now;
const { createWallets } = require('../wallet');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8');
const mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [] };
const W = createWallets({ store, html, log: () => {}, pushTo: () => {} });
const A = { uid: 'u_a', sess: 'a' }, B = { uid: 'u_b', sess: 'b' };
const t = (c, op, a) => { if (op === 'esc.report') now += 30000; try { return W.handle(c, op, a); } catch (e) { return 'refused ' + e.code; } };
const bal = c => W.get(c.uid).coins;
console.log('start', bal(A), bal(B));
// 1) staked duel, A wins
t(A, 'esc.take', { id: 'duel1', stake: 40 }); t(B, 'esc.take', { id: 'duel1', stake: 40 });
console.log('third stake on same duel:', t({ uid: 'u_c' }, 'esc.take', { id: 'duel1', stake: 1 }));
t(A, 'esc.start', { id: 'duel1' }); t(B, 'esc.start', { id: 'duel1' });
t(A, 'esc.report', { id: 'duel1', score: 900 }); t(B, 'esc.report', { id: 'duel1', score: 500 });
console.log('A re-reports higher:', JSON.stringify(t(A, 'esc.report', { id: 'duel1', score: 99999 })).slice(0, 20), '(ignored: first report counts)');
console.log('A settles', t(A, 'esc.settle', { id: 'duel1' }).paid, 'B settles', t(B, 'esc.settle', { id: 'duel1' }).paid);
console.log('A settles again:', t(A, 'esc.settle', { id: 'duel1' }));
console.log('after duel1', bal(A), bal(B));
// 2) B leaves before it starts: stake back
t(A, 'esc.take', { id: 'duel2', stake: 30 }); t(B, 'esc.take', { id: 'duel2', stake: 30 });
console.log('cancelled: A gets', t(A, 'esc.settle', { id: 'duel2' }).paid, 'B gets', t(B, 'esc.settle', { id: 'duel2' }).paid);
// 3) friendly duel pay once
t(A, 'esc.start', { id: 'duel3' }); t(B, 'esc.start', { id: 'duel3' }); t(A, 'esc.report', { id: 'duel3', score: 5 }); t(B, 'esc.report', { id: 'duel3', score: 5 });
console.log('friendly draw pays', t(A, 'claim', { k: 'duelpay', id: 'duel3' }).paid, 'second claim:', t(A, 'claim', { k: 'duelpay', id: 'duel3' }));
console.log('end', bal(A), bal(B));
