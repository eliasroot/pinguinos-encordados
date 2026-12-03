// Servidor de Pingüinos Encordados. Sin dependencias: solo Node 18+.
// Sirve /public y crea salas de 2 jugadores por WebSocket en /ws?room=codigo
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const rooms = new Map();

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/health') return res.end('ok');
  const f = path.join(PUB, u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname));
  if (!f.startsWith(PUB + path.sep)) return res.writeHead(403).end();
  fs.readFile(f, (e, b) => {
    if (e) return res.writeHead(404).end('No encontrado');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' }).end(b);
  });
});

function frame(op, buf) {
  const n = buf.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, buf]);
}
const text = (c, s) => { if (!c.sock.destroyed) c.sock.write(frame(1, Buffer.from(s))); };

function announce(room) {
  for (const c of room) text(c, JSON.stringify({ peers: room.size - 1 }));
}
function leave(c) {
  if (c.gone) return; c.gone = true; clearInterval(c.ping);
  c.room.delete(c);
  if (c.room.size === 0) rooms.delete(c.code); else announce(c.room);
}

function onFrame(c, op, data) {
  if (op === 1) { // texto: reenviar tal cual al otro jugador
    for (const o of c.room) if (o !== c) text(o, data.toString());
  } else if (op === 8) { c.sock.end(frame(8, Buffer.alloc(0))); }
  else if (op === 9) c.sock.write(frame(10, data));
}

function parse(c, chunk) {
  c.buf = Buffer.concat([c.buf, chunk]);
  for (;;) {
    const b = c.buf; if (b.length < 2) return;
    const op = b[0] & 15, fin = b[0] & 128;
    let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 8192 || !(b[1] & 128)) return c.sock.destroy();
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4), data = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    c.buf = b.subarray(off + 4 + len);
    if (fin) onFrame(c, op, data);
  }
}

srv.on('upgrade', (req, sock) => {
  const u = new URL(req.url, 'http://x');
  const code = u.searchParams.get('room') || '', key = req.headers['sec-websocket-key'];
  if (u.pathname !== '/ws' || !key || !/^[a-z0-9]{3,12}$/.test(code)) return sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);

  let room = rooms.get(code);
  if (room && room.size >= 2) { // sala llena: cerrar con código 4001
    const cc = Buffer.alloc(2); cc.writeUInt16BE(4001);
    return sock.end(frame(8, cc));
  }
  if (!room) { room = new Set(); rooms.set(code, room); }
  const c = { sock, room, code, buf: Buffer.alloc(0), gone: false };
  c.ping = setInterval(() => { if (!sock.destroyed) sock.write(frame(9, Buffer.alloc(0))); }, 20000);
  room.add(c);
  sock.on('data', d => parse(c, d));
  sock.on('close', () => leave(c));
  sock.on('error', () => sock.destroy());
  announce(room);
});

srv.listen(PORT, () => console.log('Pingüinos Encordados en http://localhost:' + PORT));
