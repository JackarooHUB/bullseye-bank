// Which address a visitor is counted under, and that the counts hold.
process.env.RENDER = '1'; process.env.MAX_CONNS_PER_IP = '3'; process.env.MAX_JOINS_PER_MIN = '6';
const { ipOf, home, createLimits } = require('../limits'); let bad = 0; const ok = (c, m) => { if (!c) bad++; console.log(c ? 'ok  ' : 'BAD ', m); };
const req = h => ({ headers: h, socket: { remoteAddress: '127.0.0.1' } });
ok(ipOf(req({ 'cf-connecting-ip': '203.0.113.5', 'x-forwarded-for': '1.1.1.1' })) === '203.0.113.5', 'Cloudflare\'s header is used');
ok(ipOf(req({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.5, 172.70.0.1, 10.0.0.1' })) === '203.0.113.5', 'made-up forwarded addresses are skipped');
ok(home('2001:db8:1:2:aaaa::1') === home('2001:0db8:0001:0002:ffff:1:2:3') && home('2001:db8:1:2::1') !== home('2001:db8:1:3::1'), 'one IPv6 home counts as one address');
ok(home('::ffff:203.0.113.5') === '203.0.113.5' && home('2001:db8::1') === home('2001:db8:0:0:5::'), 'short and mapped forms');
const l = createLimits(), r = [1, 2, 3, 4].map(() => l.enter('203.0.113.5', 0)); ok(r.join() === ',,,too_many_open', 'a 4th open connection is refused');
l.leave('203.0.113.5'); ok(l.enter('203.0.113.5', 0) === '' && l.enter('203.0.113.9', 0) === '', 'leaving frees a place, others are not affected'); l.enter('203.0.113.5', 0); ok(l.enter('203.0.113.5', 0) === 'too_many_joins', 'too many joins a minute');
ok([1, 2, 3, 4, 5, 6, 7, 8].every(() => l.enter('', 0) === ''), 'if no address is known nobody is locked out'); ok(l.enter('9.9.9.9', 1000) === 'full', 'the total limit');
console.log(bad ? bad + ' BAD' : 'all passed'); process.exit(bad ? 1 : 0);
