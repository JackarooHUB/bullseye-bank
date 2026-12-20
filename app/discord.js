'use strict';
// Discord "now playing" status (Rich Presence) through the Discord app's local pipe on this PC.
// Nothing leaves the computer except to the Discord app itself. If Discord isn't running, this quietly does nothing
// and tries again every 20 seconds. Only a fixed set of fields is ever sent: no coins, no bets, no other players' names.
const net = require('node:net');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const IMAGES = new Set(['logo', 'aim', 'casino', 'tables', 'duel', 'mini', 'home']);
const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : '');

function createPresence({ clientId, site, pipe, log = () => {} }) {
  let sock = null, ready = false, buf = Buffer.alloc(0), retry = null, want = null, sentAt = 0, timer = null, stopped = false, nonce = 0;
  const on = () => !!clientId && !stopped;

  function frame(op, data) {
    const body = Buffer.from(JSON.stringify(data), 'utf8'), head = Buffer.alloc(8);
    head.writeInt32LE(op, 0); head.writeInt32LE(body.length, 4);
    return Buffer.concat([head, body]);
  }
  function write(op, data) { if (sock && !sock.destroyed) try { sock.write(frame(op, data)); } catch { /* closed */ } }

  function connect(i = 0) {
    if (!on() || sock) return;
    const path = pipe || `\\\\?\\pipe\\discord-ipc-${i}`;
    const s = net.createConnection(path);
    let opened = false;
    s.once('connect', () => { opened = true; sock = s; buf = Buffer.alloc(0); write(OP.HANDSHAKE, { v: 1, client_id: String(clientId) }); });
    s.on('data', d => { buf = Buffer.concat([buf, d]); read(); });
    s.on('error', () => {});
    s.on('close', () => {
      if (sock === s) { sock = null; ready = false; }
      if (!opened && !pipe && i < 9) return connect(i + 1);   // try the next pipe number
      schedule();
    });
  }
  function schedule() { if (!on() || retry) return; retry = setTimeout(() => { retry = null; connect(); }, 20000); retry.unref && retry.unref(); }

  function read() {
    while (buf.length >= 8) {
      const op = buf.readInt32LE(0), len = buf.readInt32LE(4);
      if (buf.length < 8 + len) return;
      let msg = null; try { msg = JSON.parse(buf.subarray(8, 8 + len).toString('utf8')); } catch { /* bad frame */ }
      buf = buf.subarray(8 + len);
      if (op === OP.PING) write(OP.PONG, msg || {});
      else if (op === OP.CLOSE) { try { sock.destroy(); } catch {} }
      else if (op === OP.FRAME && msg) {
        if (msg.evt === 'READY') { ready = true; log('[discord] connected'); push(true); }
        else if (msg.evt === 'ERROR') log('[discord]', msg.data && msg.data.message);
      }
    }
  }

  // the page's description of what the player is doing -> a Discord activity (only these fields, all clipped)
  function activity(a) {
    if (!a) return null;
    const out = { details: clip(a.details, 120) || 'Playing', state: clip(a.state, 120) || undefined, instance: false,
      assets: { large_image: 'logo', large_text: 'Bullseye bank' },
      buttons: site ? [{ label: 'Play Bullseye bank', url: site }] : undefined };
    if (IMAGES.has(a.icon) && a.icon !== 'logo') { out.assets.small_image = a.icon; out.assets.small_text = clip(a.iconText, 60) || undefined; }
    const st = Number(a.start);
    if (Number.isFinite(st) && st > 1e12 && st <= Date.now() + 60000) out.timestamps = { start: Math.floor(st) };
    return out;
  }
  // Discord allows about five updates in 20 seconds: send at most one every 4 seconds, always the newest
  function push(now) {
    if (!ready || want === undefined) return;
    const wait = now ? 0 : Math.max(0, 4000 - (Date.now() - sentAt));
    clearTimeout(timer);
    timer = setTimeout(() => {
      sentAt = Date.now();
      write(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: activity(want) }, nonce: String(++nonce) });
    }, wait);
  }

  return {
    set(a) { if (!on()) return; want = a && typeof a === 'object' ? a : null; if (!sock) connect(); else push(false); },
    clear() { want = null; push(true); },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(retry); try { sock && sock.destroy(); } catch {} sock = null; },
    _activity: activity,
  };
}

module.exports = { createPresence, IMAGES };
