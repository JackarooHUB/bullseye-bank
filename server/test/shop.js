// The shop: prices, ownership, and the one-time refund for items from the old locker.
// node test/shop.js   (prints PASS/FAIL per check; exits 1 if any fail)
const fs = require('fs'), path = require('path');
const { createWallets } = require('../wallet');
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'game', 'index.html'), 'utf8');
const mem = new Map();
const store = { get: p => mem.has(p) ? { data: mem.get(p) } : null, set: (p, d) => mem.set(p, JSON.parse(JSON.stringify(d))), list: () => [], paths: pre => [...mem.keys()].filter(k => k.startsWith(pre)) };
const make = () => createWallets({ store, html, log: () => {}, pushTo: () => {} });
let W = make(), bad = 0;
const t = (c, op, a) => { try { return W.handle(c, op, a); } catch (e) { return { err: e.code }; } };
const check = (name, ok, info = '') => { if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (info ? '  (' + info + ')' : '')); };
const save = (u, own, coins = 100) => store.set('data/users/' + u + '/save', { json: JSON.stringify({ coins, cos: { own } }) });
const COS = Object.values(require('../rules').load(html).COS);
check('the page has a catalogue the server can read', COS.length === 4 && COS.every(c => Object.keys(c).length >= 9));

// refunds
save('u_old', { 'av:viper': true, 'title:legend': true, 'wpn:rail': true, 'fx:mag': true });
save('u_new', {}); save('u_junk', { 'av:nope': true, '__proto__x': true, 'constructor': true });
W.get('u_old');
W.shopMove();
const old = { uid: 'u_old' };
check('old items are refunded at what they cost', W.get('u_old').coins === 100 + 200 + 6000 + 9500 + 200, 'has ' + W.get('u_old').coins);
check('players without old items get nothing', W.get('u_new').coins === 100 && W.get('u_junk').coins === 100);
save('u_late', { 'wpn:rail': true, 'av:crown': true }); W.shopMove(); W = make(); W.shopMove();
check('adding old items to a save later pays nothing, even after a restart', W.get('u_late').coins === 100);
check('the refund is paid once', W.get('u_old').coins === 16000);
check('the player is told once', t(old, 'hello', { sess: 'a' }).back === 15900 && t(old, 'hello', { sess: 'a' }).back === undefined);

// buying
check('buying takes the price', t(old, 'shop.buy', { k: 'av', id: 'fox' }).spent === 500 && W.get('u_old').coins === 15500);
check('...and only once', t(old, 'shop.buy', { k: 'av', id: 'fox' }).err === 'owned' && W.get('u_old').coins === 15500);
check('it is still owned after a restart', (W = make(), t(old, 'hello', { sess: 'b' }).own.join() === 'av:fox'));
check('too expensive is refused', t(old, 'shop.buy', { k: 'av', id: 'void' }).err === 'not_enough_coins' && W.get('u_old').coins === 15500);
check('free and made-up items cannot be bought', [['av', 'cadet'], ['title', 'new'], ['title', 'lv5'], ['av', 'nope'], ['wpn', 'rail'], ['__proto__', 'x'], ['av', '__proto__'], ['av', 'constructor'], ['av', null], [null, 'fox']].every(([k, id]) => /^(unknown|owned)$/.test(t(old, 'shop.buy', { k, id }).err)) && W.get('u_old').coins === 15500);

// showing off
check('bought items show on the boards', W.wears('u_old', 'av', 'fox') === 'fox');
check('items a player does not own turn into the free one', W.wears('u_old', 'av', 'void') === 'cadet' && W.wears('u_old', 'title', 'house') === 'new' && W.wears('u_old', 'av', 'ronin') === 'cadet' && W.wears('u_old', 'av', undefined) === 'cadet');
check('banners and celebrations follow the same rule', W.wears('u_old', 'bn', 'hole') === 'plain' && W.wears('u_old', 'cl', 'nova') === 'classic' && W.wears('u_old', 'bn', '__proto__') === 'plain' && W.wears('u_old', 'cl', { a: 1 }) === 'classic');
W.get('u_old').coins = 550000;
check('they are bought like anything else', t(old, 'shop.buy', { k: 'bn', id: 'hole' }).spent === 400000 && t(old, 'shop.buy', { k: 'cl', id: 'flush' }).spent === 150000 && W.get('u_old').coins === 0 && W.wears('u_old', 'bn', 'hole') === 'hole' && W.wears('u_old', 'cl', 'flush') === 'flush');
check('an avatar id does not open a celebration with the same name', t(old, 'shop.buy', { k: 'av', id: 'thunder' }).err === 'not_enough_coins' && W.wears('u_old', 'cl', 'thunder') === 'classic');
W.get('u_old').xb = 1e9;
check('no level gives an item for free', W.wears('u_old', 'av', 'gem') === 'cadet');
W.get('u_old').coins = 1000001;
check('the most expensive avatar can be saved up for and bought', t(old, 'shop.buy', { k: 'av', id: 'gem' }).spent === 1000000 && W.get('u_old').coins === 1 && W.wears('u_old', 'av', 'gem') === 'gem');
const RAR = Object.fromEntries([...html.matchAll(/"id":"([a-z0-9]+)","n":"[^"]*","r":"(common|rare|epic|legend)","p":(\d+)/g)].map(m => [m[1], [m[2], +m[3]]]));
const span = r => { const p = Object.values(RAR).filter(x => x[0] === r && x[1] > 0).map(x => x[1]); return [Math.min(...p), Math.max(...p)]; };
const S = ['common', 'rare', 'epic', 'legend'].map(span);
check('every rarity costs more than the one below it', S.every((x, i) => !i || x[0] >= S[i - 1][1] * 1.9), JSON.stringify(S));
const PATHI = [['av', 'astro'], ['title', 'sone'], ['bn', 'circuit'], ['cl', 'hoops']];
check('only the starter items and the season path items have no price', Object.values(RAR).filter(x => !x[1]).length === 7 + PATHI.length);
check('season path items cannot be bought or worn before they are earned', PATHI.every(([k, id]) => t(old, 'shop.buy', { k, id }).err === 'unknown' && W.wears('u_old', k, id) !== id));
console.log(bad ? bad + ' FAILED' : 'all passed'); process.exit(bad ? 1 : 0);
