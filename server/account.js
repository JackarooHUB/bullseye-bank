'use strict';
// Accounts and recovery codes.
// Every computer has its own random key. By default a key's hash is the account ID, so the first computer needs nothing
// stored. A recovery code links another computer's key to an existing account:
//   sys/rec/<hash of code>  -> { u }                     whose code it is
//   sys/keys/<hash of key>  -> { u }                     a linked computer's account
//   sys/acct/<account>      -> { rec, at, keys, lock }   the current code's hash, linked computers, and whether the first
//                                                        computer was signed out (lock)
// Codes and keys are only ever stored as hashes, so a copy of the database can't be used to sign in.
const crypto = require('node:crypto');
const ABC = '23456789ABCDEFGHJKMNPQRSTUVWXYZ', LEN = 16;   // no 0/O or 1/I/L; about 79 bits
const HOLD = 7 * 86400000;    // a newly linked computer can't change the code or sign others out for this long
const MAX_KEYS = 10, TRIES = 8, TRY_MS = 600000;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const keyHash = secret => sha('bullseye:' + secret);
const codeHash = code => sha('bullseye-recovery:' + code);
const okSecret = s => typeof s === 'string' && s.length >= 32 && s.length <= 200;
const tidy = v => String(v == null ? '' : v).slice(0, 80).toUpperCase().replace(/[^A-Z0-9]/g, '');
const fail = code => { const e = new Error(code); e.code = code; throw e; };

function createAccounts({ store, banned = () => false, onLinked = () => {}, onSignedOut = () => {} }) {
  const doc = p => { const d = store.get(p); return d ? d.data : null; };
  const acctOf = u => Object.assign({ rec: '', at: 0, keys: [], lock: false }, doc('sys/acct/' + u));
  const firstUid = kh => 'u_' + kh.slice(0, 24);

  // which account a key belongs to; out = this computer was signed out of it
  function resolve(secret) {
    const kh = keyHash(secret), link = doc('sys/keys/' + kh), uid = link ? link.u : firstUid(kh), a = acctOf(uid);
    return { kh, uid, out: link ? !a.keys.some(k => k.h === kh) : a.lock };
  }
  const linkOf = (a, kh) => a.keys.find(k => k.h === kh);
  const waitFor = (a, kh) => { const k = linkOf(a, kh); return k ? Math.max(0, k.at + HOLD - Date.now()) : 0; };
  function status(c) {
    const a = acctOf(c.uid), last = a.keys[a.keys.length - 1];
    return { made: a.rec ? a.at : 0, devices: a.keys.length + (a.lock ? 0 : 1), wait: waitFor(a, c.kh), last: last ? last.at : 0, lastMe: !!last && last.h === c.kh };
  }

  async function make(c) {
    const a = acctOf(c.uid);
    if (waitFor(a, c.kh)) fail('new_device');
    let code = ''; for (let i = 0; i < LEN; i++) code += ABC[crypto.randomInt(ABC.length)];
    const h = codeHash(code), old = a.rec;
    // both writes must reach the database before the player is shown the code
    await store.sure('sys/rec/' + h, { u: c.uid });
    await store.sure('sys/acct/' + c.uid, { ...a, rec: h, at: Date.now() });
    if (old) store.delete('sys/rec/' + old);
    return { ...status(c), code: code.match(/.{4}/g).join("-") };
  }

  // c is signed in to some account; its computer's new key gets linked to the code's account
  async function restore(c, code, secret) {
    const now = Date.now();
    c.tries = (c.tries || []).filter(t => now - t < TRY_MS);
    if (c.tries.length >= TRIES) fail('slow_down');
    const h = codeHash(tidy(code)), r = tidy(code).length === LEN ? doc('sys/rec/' + h) : null, a = r && acctOf(r.u);
    if (!r || a.rec !== h) { c.tries.push(now); fail('bad_code'); }
    if (r.u === c.uid) fail('same_account');
    if (banned(r.u)) fail('banned');
    if (!okSecret(secret)) fail('bad_key');
    const kh = keyHash(secret);
    if (doc('sys/keys/' + kh) || doc('data/users/' + firstUid(kh) + '/wallet')) fail('bad_key');
    // full: refused rather than dropping the oldest, which is likely to be the player's own main computer
    if (a.keys.length >= MAX_KEYS) fail('too_many');
    const keys = a.keys.concat({ h: kh, at: now });
    await store.sure('sys/keys/' + kh, { u: r.u });
    await store.sure('sys/acct/' + r.u, { ...a, keys });
    onLinked(r.u);
    return { uid: r.u };
  }

  // keep only this computer signed in
  async function others(c) {
    const a = acctOf(c.uid), me = linkOf(a, c.kh);
    if (waitFor(a, c.kh)) fail('new_device');
    await store.sure('sys/acct/' + c.uid, { ...a, keys: me ? [me] : [], lock: !!me });
    onSignedOut(c.uid, x => x !== c.kh);
    return status(c);
  }

  // one change at a time, so two requests can't overwrite each other's record
  let chain = Promise.resolve();
  function handle(c, op, a) {
    const run = () => op === 'status' ? status(c) : op === 'make' ? make(c) : op === 'restore' ? restore(c, a.code, a.key) : op === 'others' ? others(c) : fail('unknown');
    const p = chain.then(() => { if (resolveOut(c)) fail('signed_out'); return run(); });
    chain = p.catch(() => {});
    return p;
  }
  const resolveOut = c => { const a = acctOf(c.uid); return doc('sys/keys/' + c.kh) ? !linkOf(a, c.kh) : a.lock; };
  return { resolve, handle };
}
module.exports = { createAccounts, okSecret, HOLD };
