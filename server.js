'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const SHARED_DIR = path.resolve(__dirname, 'shared');
const PROTOCOL_VERSION = 1;
const rooms = new Map();
const connectionAttempts = new Map();

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.svg': 'image/svg+xml'
});

function securityHeaders(response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' wss: ws:; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
}

function sendFile(response, root, relative) {
  const file = path.resolve(root, `.${relative}`);
  if (!file.startsWith(`${root}${path.sep}`) && file !== root) {
    response.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(file, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404).end('Not found');
      return;
    }
    response.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
    response.setHeader('Cache-Control', path.extname(file) === '.html' ? 'no-store' : 'public, max-age=0, must-revalidate');
    response.writeHead(200);
    fs.createReadStream(file).pipe(response);
  });
}

function validPublicId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

function allowAttempt(ip) {
  const now = Date.now();
  const recent = (connectionAttempts.get(ip) || []).filter(time => now - time < 60000);
  if (recent.length >= 40) return false;
  recent.push(now);
  connectionAttempts.set(ip, recent);
  return true;
}

function iceServers(publicId) {
  const servers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const urls = String(process.env.TURN_URLS || '').split(',').map(value => value.trim()).filter(Boolean);
  const secret = process.env.TURN_SECRET;
  if (urls.length && secret) {
    const username = `${Math.floor(Date.now() / 1000) + 3600}:${publicId}`;
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    servers.push({ urls, username, credential });
  }
  return servers;
}

const server = http.createServer((request, response) => {
  securityHeaders(response);
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (url.pathname === '/healthz') {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.writeHead(200).end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  const manifestMatch = url.pathname.match(/^\/play\/([A-Za-z0-9_-]{16,64})\/manifest\.webmanifest$/);
  if (manifestMatch) {
    const id = manifestMatch[1];
    response.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.writeHead(200).end(JSON.stringify({
      name: 'Pokémon Wonderful 遠端控制', short_name: 'PW 遠端',
      start_url: `/play/${id}`, scope: `/play/${id}`,
      display: 'standalone', background_color: '#071226', theme_color: '#071226',
      icons: [{ src: '/remote-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }]
    }));
    return;
  }
  if (url.pathname.startsWith('/play/')) {
    const publicId = decodeURIComponent(url.pathname.slice('/play/'.length)).replace(/\/$/, '');
    if (!validPublicId(publicId)) {
      response.writeHead(404).end('Not found');
      return;
    }
    sendFile(response, PUBLIC_DIR, '/index.html');
    return;
  }
  if (url.pathname.startsWith('/shared/')) {
    sendFile(response, SHARED_DIR, url.pathname.slice('/shared'.length));
    return;
  }
  if (url.pathname === '/') {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.writeHead(200).end('Pokémon Wonderful 遠端服務');
    return;
  }
  sendFile(response, PUBLIC_DIR, url.pathname);
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

function roomFor(publicId) {
  if (!rooms.has(publicId)) rooms.set(publicId, { desktop: null, phones: new Set() });
  return rooms.get(publicId);
}

function safeSend(socket, message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function relay(socket, message) {
  const room = rooms.get(socket.publicId);
  if (!room) return;
  if (socket.role === 'desktop') {
    for (const phone of room.phones) safeSend(phone, message);
  } else if (room.desktop) {
    safeSend(room.desktop, message);
  }
}

wss.on('connection', socket => {
  socket.role = null;
  socket.publicId = null;
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', raw => {
    if (typeof raw !== 'object' || raw.length > 1024 * 1024) return;
    let message;
    try { message = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!message || message.v !== PROTOCOL_VERSION || !validPublicId(message.publicId)) return;
    if (!socket.role) {
      if (!['register-desktop', 'register-phone'].includes(message.type)) return;
      socket.publicId = message.publicId;
      socket.role = message.type === 'register-desktop' ? 'desktop' : 'phone';
      const room = roomFor(socket.publicId);
      if (socket.role === 'desktop') {
        if (room.desktop && room.desktop !== socket) room.desktop.close(4001, 'desktop-replaced');
        room.desktop = socket;
        for (const phone of room.phones) safeSend(phone, { type: 'desktop-online', v: PROTOCOL_VERSION, publicId: socket.publicId });
      } else {
        if (room.phones.size >= 8) return socket.close(4008, 'too-many-pending-clients');
        room.phones.add(socket);
      }
      safeSend(socket, { type: 'service-info', v: PROTOCOL_VERSION, publicId: socket.publicId, iceServers: iceServers(socket.publicId), desktopOnline: Boolean(room.desktop) });
      return;
    }
    if (message.publicId !== socket.publicId) return;
    if (message.type === 'ping') {
      safeSend(socket, { type: 'pong', v: PROTOCOL_VERSION, publicId: socket.publicId, sentAt: message.sentAt });
      return;
    }
    const allowed = socket.role === 'desktop'
      ? ['pair-approved', 'pair-denied', 'auth-challenge', 'auth-ok', 'signal', 'session-closed']
      : ['pair-request', 'auth-hello', 'auth-proof', 'signal', 'phone-left'];
    if (!allowed.includes(message.type)) return;
    relay(socket, message);
  });
  socket.on('close', () => {
    const room = rooms.get(socket.publicId);
    if (!room) return;
    if (socket.role === 'desktop' && room.desktop === socket) {
      room.desktop = null;
      for (const phone of room.phones) safeSend(phone, { type: 'desktop-offline', v: PROTOCOL_VERSION, publicId: socket.publicId });
    } else room.phones.delete(socket);
    if (!room.desktop && !room.phones.size) rooms.delete(socket.publicId);
  });
});

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const ip = request.socket.remoteAddress || 'unknown';
  if (url.pathname !== '/ws' || !allowAttempt(ip)) return socket.destroy();
  wss.handleUpgrade(request, socket, head, webSocket => wss.emit('connection', webSocket, request));
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pokémon Wonderful remote signaling listening on :${PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const socket of wss.clients) socket.close(1001, 'server-shutdown');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
