// Servidor de Pingüinos Encordados. Sin dependencias: solo Node 18+.
// - Abres la página, pulsas "Jugar online" y se genera un enlace de invitación.
// - El enlace es válido mientras la sala no haya empezado, no haya expirado (30 min) y no esté llena (máx 7).
// - Se eliminó la restricción de "un solo uso por sesión" para evitar que el enlace aparezca como "vencido" 
//   si el anfitrión lo prueba, si hay previsualizaciones del navegador o si el amigo necesita reconectar.
// - Opcional: define HOST_KEY para que crear salas pida una clave.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const HOST_KEY = process.env.HOST_KEY || ''; // opcional: si no la defines, cualquiera puede crear una sala
const LINK_TTL = 30 * 60e3, ROOM_TTL = 3 * 3600e3, MAX_GUESTS = 7;
// Mensajes permitidos por rol (modo clásico + Carrera Gravitacional online)
const HOST_MSGS = ['st', 'cfg', 'gstart', 'gfl', 'gx', 'gw', 'gq'], GUEST_MSGS = ['hello', 'inp', 'gf'];
const GAME = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const sessions = new Map(), rooms = new Map(), tokens = new Map(), fails = new Map();
const rid = n => crypto.randomBytes(n).toString('base64url');
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const COOKIE = /(?:^|;\s*)pe_s=([\w-]{16,})/;

// Conexión con MongoDB
const mongoose = require('mongoose');

const MONGO_URI = process.env.MONGO_URI;
mongoose.connect(MONGO_URI)
.then(() => console.log('Conectado a MongoDB exitosamente'))
.catch(err => console.error('Error al conectar MongoDB:', err.message));

// Esquema del Jugador
const jugadorSchema = new mongoose.Schema({
  googleId: { type: String, unique: true },
  email: String,
  nombreJugador: String,
  idJuego: { type: String, unique: true },
  fechaRegistro: { type: Date, default: Date.now },
  ropa: { type: Array, default: [] },
  armas: { type: Array, default: [] },
  amigos: { type: Array, default: [] },
  solicitudesAmistad: { type: Array, default: [] },
  premios: { type: Array, default: [] }
});

const Jugador = mongoose.model('Jugador', jugadorSchema);

function session(req, res) {
  const m = COOKIE.exec(req.headers.cookie || '');
  let s = m && sessions.get(m[1]);
  if (!s) {
    s = { id: rid(18), host: !HOST_KEY, t: Date.now() }; sessions.set(s.id, s);
    res.setHeader('Set-Cookie', 'pe_s=' + s.id + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400' + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''));
  }
  return s;
}
const page = (t, m, extra = '') => '<!DOCTYPE html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + t + '</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1630;color:#eaf3ff;font-family:system-ui,sans-serif;text-align:center"><main style="padding:24px;max-width:340px"><h1 style="font-size:24px">' + t + '</h1><p style="color:#93a9cc">' + m + '</p>' + extra + '</main>';
const LOGIN = page('Pingüinos Encordados', 'Entra con la clave de anfitrión para crear una sala.',
  '<input id="k" type="password" placeholder="Clave de anfitrión" style="padding:10px;border-radius:8px;border:0;width:100%;box-sizing:border-box"><button onclick="go()" style="margin-top:10px;padding:10px 20px;border:0;border-radius:8px;background:#ffd166;font-weight:800">Entrar</button><script>async function go(){const r=await fetch("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key:k.value})});if(r.ok)location.reload();else alert(r.status===429?"Demasiados intentos. Espera unos minutos.":"Clave incorrecta")}k.onkeydown=e=>{if(e.key==="Enter")go()}</script>');
const send = (res, code, type, body) => res.writeHead(code, { 'Content-Type': type }).end(body);
const serveGame = (res, cfg) => send(res, 200, 'text/html; charset=utf-8', GAME.replace('<head>', '<head><script>window.PE=' + JSON.stringify(cfg) + '</script>'));
const body = r => new Promise(ok => { let b = ''; r.on('data', d => { b += d; if (b.length > 1024) r.destroy(); }); r.on('end', () => { try { ok(JSON.parse(b)); } catch (e) { ok({}); } }); });

/* ---------- salas y enlaces ---------- */
function newToken(room) { 
  const t = rid(12); 
  tokens.set(t, room); 
  room.tok.set(t, { exp: Date.now() + LINK_TTL }); 
  return t; 
}

function pushLink(room) {
  if (!room.host) return;
  // Limpiar tokens expirados
  for (const [t, v] of room.tok) {
    if (v.exp < Date.now()) {
      room.tok.delete(t);
      tokens.delete(t);
    }
  }
  // Si no hay tokens y la sala no ha empezado y hay espacio, crear uno nuevo
  if (room.tok.size === 0 && !room.started && room.guests.size < MAX_GUESTS) {
    newToken(room);
  }
  // Enviar el primer token válido al anfitrión
  const firstToken = room.tok.keys().next().value;
  text(room.host, JSON.stringify({ link: firstToken && !room.started ? '/j/' + firstToken : null }));
}

function destroy(room) {
  if (room.dead) return; room.dead = true; rooms.delete(room.code);
  for (const t of room.tok.keys()) tokens.delete(t);
  const cc = Buffer.alloc(2); cc.writeUInt16BE(4002);
  for (const c of room.conns) if (!c.sock.destroyed) c.sock.end(frame(8, cc));
}

const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex'); res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff');
  if (u.pathname === '/health') return res.end('ok');
  const s = session(req, res);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();

  if (req.method === 'POST' && u.pathname === '/api/login') {
    const f = fails.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - f.t > 10 * 60e3) { f.n = 0; f.t = Date.now(); }
    if (f.n >= 8) return res.writeHead(429).end();
    const b = await body(req);
    if (crypto.timingSafeEqual(sha(b.key), sha(HOST_KEY))) { s.host = true; fails.delete(ip); return res.writeHead(204).end(); }
    f.n++; fails.set(ip, f); return res.writeHead(401).end();
  }
  if (req.method === 'POST' && u.pathname === '/api/room') {
    if (!s.host) return res.writeHead(401).end();
    for (const r of rooms.values()) if (r.hostSid === s.id) destroy(r); // una sala por anfitrión
    const room = { code: rid(9), hostSid: s.id, tok: new Map(), guests: new Set(), gc: new Map(), conns: new Set(), host: null, started: false, born: Date.now() };
    rooms.set(room.code, room);
    setTimeout(() => { if (!room.host) destroy(room); }, 60e3);
    return send(res, 200, 'application/json', JSON.stringify({ code: room.code, link: '/j/' + newToken(room) }));
  }
  if (req.method !== 'GET') return res.writeHead(405).end();
  if (u.pathname === '/') return s.host ? serveGame(res, { role: 'host' }) : send(res, 200, 'text/html; charset=utf-8', LOGIN);

  const m = /^\/j\/([\w-]{16})$/.exec(u.pathname), room = m && tokens.get(m[1]), v = room && room.tok.get(m[1]);
  if (!v || room.dead) return send(res, 410, 'text/html; charset=utf-8', page('Enlace vencido', 'Este enlace ya se usó o la sala se cerró. Pide uno nuevo al anfitrión.'));
  
  // Se permite el acceso mientras el enlace sea válido, la sala no haya empezado y no esté llena.
  // Esto evita que el enlace se marque como "vencido" si el anfitrión lo prueba o si hay previsualizaciones del navegador.
  if (room.started || v.exp < Date.now() || room.guests.size >= MAX_GUESTS) {
    return send(res, 410, 'text/html; charset=utf-8', page('Enlace vencido', 'Este enlace ya se usó o la sala se cerró. Pide uno nuevo al anfitrión.'));
  }
  
  if (!room.guests.has(s.id)) {
    room.guests.add(s.id);
    pushLink(room);
  }
  serveGame(res, { role: 'guest', room: room.code });
});

/* ---------- WebSocket ---------- */
function frame(op, buf) {
  const n = buf.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, buf]);
}
const text = (c, s) => { if (!c.sock.destroyed) c.sock.write(frame(1, Buffer.from(s))); };
const announce = room => { for (const c of room.conns) text(c, JSON.stringify({ peers: room.conns.size - 1 })); };

function leave(c) {
  if (c.gone) return; c.gone = true; clearInterval(c.ping);
  const room = c.room; room.conns.delete(c);
  if (room.dead) return;
  if (c.role === 'host') { room.host = null; return destroy(room); } // el anfitrión sale: el enlace muere
  if (room.gc.get(c.sid) === c) room.gc.delete(c.sid);
  if (!room.started) { // el invitado se fue antes de empezar: libera su lugar
    room.guests.delete(c.sid);
    pushLink(room);
  }
  announce(room);
}

function onFrame(c, op, data) {
  const room = c.room;
  if (op === 1) { // texto: solo mensajes permitidos según el rol
    const s = data.toString(), host = c.role === 'host';
    if (!(host ? HOST_MSGS : GUEST_MSGS).some(n => s.startsWith('{"n":"' + n + '"'))) return;
    if (host && !room.started && (s.startsWith('{"n":"gstart"') || s.startsWith('{"n":"st","d":{"ph":"play"'))) { // empezó: se sellan los enlaces sin usar
      room.started = true;
      for (const [t, v] of room.tok) { room.tok.delete(t); tokens.delete(t); }
      pushLink(room);
    }
    for (const o of room.conns) if (o !== c && (host || o.role === 'host')) text(o, s);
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
  const u = new URL(req.url, 'http://x'), key = req.headers['sec-websocket-key'];
  const bad = code => sock.end('HTTP/1.1 ' + code + '\r\n\r\n');
  const m = COOKIE.exec(req.headers.cookie || ''), s = m && sessions.get(m[1]);
  const room = rooms.get(u.searchParams.get('room') || ''), role = u.searchParams.get('role');
  try { if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return bad('403 Forbidden'); } catch (e) { return bad('403 Forbidden'); }
  if (u.pathname !== '/ws' || !key || !s || !room || !['host', 'guest'].includes(role)) return bad('400 Bad Request');
  if (role === 'host' ? !(s.host && room.hostSid === s.id) : !room.guests.has(s.id)) return bad('403 Forbidden');
  const old = role === 'host' ? room.host : room.gc.get(s.id);
  if (old) { leaveSilently(old); }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { sock, room, role, sid: s.id, buf: Buffer.alloc(0), gone: false };
  c.ping = setInterval(() => { if (!sock.destroyed) sock.write(frame(9, Buffer.alloc(0))); }, 20000);
  room.conns.add(c);
  if (role === 'host') room.host = c; else room.gc.set(s.id, c);
  sock.on('data', d => parse(c, d));
  sock.on('close', () => leave(c));
  sock.on('error', () => sock.destroy());
  announce(room);
  if (role === 'host') pushLink(room);
});
function leaveSilently(c) { c.gone = true; clearInterval(c.ping); c.room.conns.delete(c); c.sock.destroy(); }

setInterval(() => { // limpieza: salas viejas, enlaces sin usar vencidos, sesiones de más de 24 h
  const now = Date.now();
  for (const r of rooms.values()) { if (now - r.born > ROOM_TTL) destroy(r); else pushLink(r); }
  for (const [k, s] of sessions) if (now - s.t > 24 * 3600e3) sessions.delete(k);
}, 60e3).unref();

srv.listen(PORT, () => {
  console.log('Pingüinos Encordados en http://localhost:' + PORT);
  if (!HOST_KEY) console.log('Sin clave de anfitrión: cualquiera con la dirección puede crear salas.');
});
