'use strict';
// Honest Precision rounds for the tests: works out where the targets are from the seed, the way a player sees them on the page.
const RD = require('../rounds');
exports.micro = (seed, n, gap = 5000, wob = .003) => {
  const r = RD.seeded(seed), D = Math.PI / 180, s = []; let yd = 0, pd = 2;
  for (let i = 0; i < n; i++) {
    const an = r() * Math.PI * 2, d = 2.5 + r() * 4.5; let y = yd + Math.cos(an) * d, p = pd + Math.sin(an) * d;
    if (Math.abs(y) > 18) y = Math.sign(y) * 18 - (y - Math.sign(y) * 18);
    p = Math.max(-5, Math.min(14, p)); yd = y; pd = p;
    s.push([(i + 1) * gap, Math.round((y * D + (i % 3 - 1) * wob) * 1e5), Math.round((p * D + wob) * 1e5), i, 0]);
  }
  return s;
};
