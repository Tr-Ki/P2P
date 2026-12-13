import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import {
  MAX_SIGNAL_MESSAGE_BYTES,
  ROOM_TTL_MS,
  RoomManager,
  validateSignalingPayload,
} from './rooms.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT_DIR, 'client');
const CONFIG_DIR = path.join(ROOT_DIR, 'config');
const NODE_MODULES_DIR = path.join(ROOT_DIR, 'node_modules');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

// Rate limiting: mỗi socket tối đa 80 signaling messages / 10 giây; mỗi IP tối đa 15 lần tạo phòng / phút
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_MESSAGES = 80;
const IP_CREATE_WINDOW_MS = 60_000;
const IP_MAX_CREATES = 15;

export function createPeerDropServer() {
  const app = express();
  app.disable('x-powered-by');

  // Security headers (nhẹ, không cản trở WebRTC / Camera QR / File System Access API)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  // Phục vụ file cấu hình ICE/Transfer dùng chung và vendor html5-qrcode
  app.use('/config', express.static(CONFIG_DIR));
  app.get('/vendor/html5-qrcode.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'html5-qrcode', 'html5-qrcode.min.js'));
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'peerdrop-signaling',
      activeRooms: roomManager.size(),
      uptimeSec: Math.round(process.uptime()),
    });
  });

  app.use(express.static(CLIENT_DIR));

  // Fallback SPA route cho link chia sẻ (?room=XXXXXX)
  app.get('*', (_req, res) => {
    res.sendFile(path.join(CLIENT_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_SIGNAL_MESSAGE_BYTES,
  });

  const roomManager = new RoomManager(ROOM_TTL_MS);
  const ipCreateHits = new Map();

  function sendJson(socket, obj) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(obj));
    }
  }

  function isCreateRateLimited(ip) {
    const now = Date.now();
    const record = ipCreateHits.get(ip);
    if (!record || now >= record.resetAt) {
      ipCreateHits.set(ip, { count: 1, resetAt: now + IP_CREATE_WINDOW_MS });
      return false;
    }
    record.count += 1;
    return record.count > IP_MAX_CREATES;
  }

  const pruneTimer = setInterval(() => {
    const expired = roomManager.pruneExpired();
    for (const room of expired) {
      sendJson(room.host, { type: 'room_expired', message: 'Phiên phòng đã hết hạn sau 10 phút.' });
      sendJson(room.guest, { type: 'room_expired', message: 'Phiên phòng đã hết hạn sau 10 phút.' });
    }
    const now = Date.now();
    for (const [ip, rec] of ipCreateHits.entries()) {
      if (now >= rec.resetAt) ipCreateHits.delete(ip);
    }
  }, 30_000);
  pruneTimer.unref();

  wss.on('connection', (socket, req) => {
    const clientIp = req.socket?.remoteAddress || 'unknown';
    let msgWindowStart = Date.now();
    let msgCount = 0;

    socket.on('message', (rawData, isBinary) => {
      // Server signaling CHỈ nhận text JSON (SDP/ICE), tuyệt đối từ chối binary (file)
      if (isBinary) {
        sendJson(socket, { type: 'error', message: 'Signaling server không nhận dữ liệu binary.' });
        return;
      }

      const now = Date.now();
      if (now - msgWindowStart >= SOCKET_WINDOW_MS) {
        msgWindowStart = now;
        msgCount = 0;
      }
      msgCount += 1;
      if (msgCount > SOCKET_MAX_MESSAGES) {
        sendJson(socket, { type: 'error', message: 'Gửi tín hiệu quá nhanh. Vui lòng chậm lại.' });
        return;
      }

      const validated = validateSignalingPayload(rawData.toString('utf8'));
      if (!validated.ok) {
        sendJson(socket, { type: 'error', message: validated.error });
        return;
      }

      const msg = validated.message;

      if (msg.type === 'ping') {
        sendJson(socket, { type: 'pong' });
        return;
      }

      if (msg.type === 'create_room') {
        if (isCreateRateLimited(clientIp)) {
          sendJson(socket, { type: 'error', message: 'Tạo phòng quá nhiều lần. Thử lại sau ít phút.' });
          return;
        }
        const room = roomManager.createRoom(socket, msg.name);
        sendJson(socket, {
          type: 'room_created',
          code: room.code,
          expiresAt: room.expiresAt,
        });
        return;
      }

      if (msg.type === 'join_room') {
        const result = roomManager.joinRoom(socket, msg.code, msg.name);
        if (!result.ok) {
          sendJson(socket, { type: 'error', message: result.error });
          return;
        }
        const { room } = result;
        // Thông báo cho cả 2 phía để bắt đầu bắt tay WebRTC: Host tạo Offer, Guest chờ Offer
        sendJson(room.guest, {
          type: 'room_joined',
          code: room.code,
          peerName: room.hostName,
        });
        sendJson(room.host, {
          type: 'peer_joined',
          code: room.code,
          peerName: room.guestName,
        });
        return;
      }

      if (msg.type === 'signal') {
        const pair = roomManager.getPeer(socket);
        if (!pair || !pair.peer) {
          sendJson(socket, { type: 'error', message: 'Chưa có thiết bị đối tác trong phòng.' });
          return;
        }
        // Chuyển tiếp thuần túy SDP Offer/Answer hoặc ICE candidate, KHÔNG lưu trữ
        sendJson(pair.peer, {
          type: 'signal',
          signalType: msg.signalType,
          payload: msg.payload,
        });
        return;
      }

      if (msg.type === 'leave_room') {
        const left = roomManager.leaveRoom(socket);
        if (left?.otherPeer) {
          sendJson(left.otherPeer, { type: 'peer_left' });
        }
      }
    });

    socket.on('close', () => {
      const left = roomManager.leaveRoom(socket);
      if (left?.otherPeer) {
        sendJson(left.otherPeer, { type: 'peer_left' });
      }
    });
  });

  return { app, server, wss, roomManager };
}

function getLanAddresses() {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  return urls;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { server } = createPeerDropServer();
  server.listen(PORT, HOST, async () => {
    const localUrl = `http://localhost:${PORT}`;
    const lanUrls = getLanAddresses();
    console.log('\n  PeerDrop Signaling Server (Zero-Data Relay)');
    console.log(`  Local : ${localUrl}`);
    for (const lan of lanUrls) {
      console.log(`  Wi-Fi : ${lan}`);
    }
    if (lanUrls[0]) {
      try {
        const qr = await QRCode.toString(lanUrls[0], { type: 'terminal', small: true });
        console.log('\n  Quét mã QR để mở trên điện thoại cùng Wi-Fi:\n');
        console.log(qr);
      } catch {
        // Ignore terminal QR print failure
      }
    }
  });
}
