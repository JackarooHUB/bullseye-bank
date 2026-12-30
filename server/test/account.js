// Recovery codes and linked computers, against a real server on a throwaway database:
// restoring, wrong and replaced codes, guessing, stolen-code limits, signing out, two computers at once, and restarts.
const { spawn } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto'), WebSocket = require('ws');
const PORT = 18000 + Math.floor(Math.random() * 2000), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbacct-')), sleep = ms => new Promise(r => setTimeout(r, ms));
let srv, skew = 0, fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
// the clock is moved for the 7-day rule by preloading a small file
fs.writeFileSync(path.join(dir, 'clock.js'), 'const n=Date.now,k=Number(process.env.SKEW||0);Date.now=()=>n()+k;');
async function start() { srv = spawn(process.execPath, ['-r', path.join(dir, 'clock.js'), path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: dir, DATABASE_URL: '', SKEW: skew }, stdio: 'ignore' }); for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return; } catch { /* starting */ } await sleep(100); } throw new Error('server did not start'); }
async function stop() { await new Promise(r => { srv.once('exit', r); srv.kill(); }); }
const key = () => crypto.randomBytes(32).toString('hex');
function join(secret, x = {}) { return new Promise((res, rej) => { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`), c = { ws, secret, push: [], out: false, closed: false }, wait = new Map(); let n = 0;
  c.req = (t, a) => new Promise(r => { if (c.closed) return r({ err: 'closed' }); const id = 'q' + ++n; wait.set(id, r); ws.send(JSON.stringify({ t, id, a })); });
  c.acct = async (op, a) => { const m = await c.req('acct', { op, ...a }); return m.ok ? m.data : 'refused ' + m.err; };
  ws.on('message', b => { if (JSON.parse(b).t === 'bye') ws.close(); });   // as the page does
  ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', secret, ...x }))); ws.on('error', rej); ws.on('close', () => { c.closed = true; res(c); });
  ws.on('message', b => { const m = JSON.parse(b); if (m.t === 'welcome') { c.uid = m.uid; c.admin = m.admin; res(c); } if (m.t === 'signedout') c.out = true; if (m.t === 'push') c.push.push(m.k); if (m.t === 'res' && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } }); }); }
const save = (c, name) => c.req('set', { p: `data/users/${c.uid}/save`, d: { json: JSON.stringify({ coins: 1, cos: { name } }), ts: Date.now() } });
const bye = async (...l) => { l.forEach(c => c.ws.close()); await sleep(80); };
(async () => {
  await start();
  const kA = key(), kB = key(), A = await join(kA), B = await join(kB);
  await A.req('w', { op: 'hello', sess: 'a', tz: 0 }); await B.req('w', { op: 'hello', sess: 'b', tz: 0 }); await save(A, 'Ann');
  let s = await A.acct('status'); ok(s.made === 0 && s.devices === 1 && s.wait === 0, 'a new account has no code and one computer');
  const m1 = await A.acct('make'), m2 = await A.acct('make');
  ok(/^([2-9A-HJKMNP-Z]{4}-){3}[2-9A-HJKMNP-Z]{4}$/.test(m1.code) && m1.code !== m2.code, 'codes are four groups of four, different each time');
  ok(!('code' in await A.acct('status')), 'the code is never sent again');
  const kC = key();
  ok(await B.acct('restore', { code: m1.code, key: kC }) === 'refused bad_code', 'a replaced code stops working');
  ok(await A.acct('restore', { code: m2.code, key: key() }) === 'refused same_account', 'restoring your own account is refused');
  ok(await B.acct('restore', { code: m2.code, key: 'short' }) === 'refused bad_key', 'a weak key is refused');
  ok(await B.acct('restore', { code: m2.code, key: kB }) === 'refused bad_key', "another account's key can't be re-pointed");
  for (const c of [null, {}, [], 5, '', 'x'.repeat(5000), '../sys/rec', '__proto__']) if (await B.acct('restore', { code: c, key: kC }) !== 'refused bad_code' && B.bad === undefined) { B.bad = 1; }
  await bye(B); const B2 = await join(kB); ok(B2.uid === B.uid, 'failed tries leave the account as it was');
  const r = await B2.acct('restore', { code: ' ' + m2.code.toLowerCase().replace(/-/g, ' ') + ' ', key: kC });
  ok(r.uid === A.uid, 'the right code works, in lower case and without dashes'); await sleep(50);
  ok(A.push.includes('newdev'), 'the first computer is told straight away');
  const C = await join(kC); ok(C.uid === A.uid, 'the new computer opens the same account'); await sleep(50);
  const got = await C.req('get', { p: `data/users/${A.uid}/save` }); ok(got.ok && /Ann/.test(got.data.data.json), 'and reads its save');
  ok(A.push.includes('elsewhere') && !C.push.includes('elsewhere'), 'the computer opened last takes over');
  ok((await save(A, 'Old')).err === 'elsewhere' && (await save(C, 'Ann2')).ok, 'only that one can save');
  await bye(A); const A2 = await join(kA, { again: true }); await sleep(50);
  ok(A2.push.includes('elsewhere') && !C.push.includes('elsewhere') && (await save(A2, 'Old')).err === 'elsewhere', "a reconnect doesn't take over from the one in use");
  await bye(A2); const A3 = await join(kA); await sleep(50); ok(C.push.includes('elsewhere') && (await save(A3, 'Ann3')).ok, 'opening it again does');
  // the stolen-code case
  ok(await C.acct('make') === 'refused new_device' && await C.acct('others') === 'refused new_device', "a newly linked computer can't change the code or sign others out");
  ok(await B2.acct('nope') === 'refused unknown', 'unknown requests are refused');
  let last; for (let i = 0; i < 10; i++) last = await B2.acct('restore', { code: 'AAAA-BBBB-CCCC-DDD' + (i % 8 + 2), key: key() }); ok(last === 'refused slow_down', 'guessing is stopped after 8 tries');
  ok(await B2.req('get', { p: 'sys/acct/' + A.uid }).then(m => m.err) === 'not_permitted' && await B2.req('set', { p: 'sys/acct/' + A.uid, d: {} }).then(m => m.err) === 'not_permitted', "recovery records can't be read or written by players");
  // the owner notices, signs it out and makes a new code
  await A3.acct('others'); await sleep(80); ok(C.out && C.closed, 'signing out the others disconnects them at once');
  const C2 = await join(kC); ok(C2.out && !C2.uid, 'and they stay out');
  const m3 = await A3.acct('make'), kD = key(); ok(await A3.acct('status').then(x => x.devices) === 1, 'one computer left');
  ok((await B2.acct('restore', { code: m3.code, key: kD })) === 'refused slow_down', 'the guesser is still blocked');
  await bye(B2, A3); const B3 = await join(kB); ok((await B3.acct('restore', { code: m3.code, key: kD })).uid === A.uid, 'the new code links another computer');
  // two at once must not lose either link
  const E = await join(key()), F = await join(key()), kE = key(), kF = key(); await Promise.all([E.acct('restore', { code: m3.code, key: kE }), F.acct('restore', { code: m3.code, key: kF })]);
  await bye(B3, E, F); await stop(); skew = 8 * 86400000; await start();
  const D = await join(kD), E2 = await join(kE), F2 = await join(kF); ok(D.uid === A.uid && E2.uid === A.uid && F2.uid === A.uid, 'every link survives a restart');
  ok((await D.acct('status')).wait === 0 && (await D.acct('others')).devices === 1, 'after 7 days a linked computer is trusted: it can sign out the lost first one');
  ok((await join(kA)).out, 'the first computer is signed out'); ok((await join(kD)).uid === A.uid, 'the trusted one still works');
  ok(await D.acct('make').then(x => !!x.code), 'and can make a new code');
  const m4 = (await D.acct('make')).code, res = []; for (let i = 0; i < 11; i++) { const g = await join(key()); res.push(await g.acct('restore', { code: m4, key: key() })); g.ws.close(); }
  ok(res.filter(x => x.uid).length === 9 && res[10] === 'refused too_many' && !D.closed, 'at most 10 linked computers, and nobody is dropped to make room');
  await stop();
  const raw = fs.readdirSync(dir).filter(f => /bullseye/.test(f)).map(f => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
  ok(![m1.code, m2.code, m3.code].some(c => raw.includes(c) || raw.includes(c.replace(/-/g, ''))) && ![kA, kC, kD].some(k => raw.includes(k)), 'no code or key is stored readable');
  console.log(fails ? `\n${fails} FAILED` : '\nall account checks passed'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error('FAIL', e); try { srv.kill(); } catch { /* gone */ } process.exit(1); });
