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

// Rate limiting: signaling thuần tối đa 100 msg / 10s; gói E2E relay trong phòng tối đa 1200 msg / 10s
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_MESSAGES = 100;
const SOCKET_MAX_RELAY_MESSAGES = 1200;
const IP_CREATE_WINDOW_MS = 60_000;
const IP_MAX_CREATES = 20;

export function createPeerDropServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  app.use('/config', express.static(CONFIG_DIR));
  app.get('/vendor/html5-qrcode.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'html5-qrcode', 'html5-qrcode.min.js'));
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'peerdrop-signaling',
      activeRooms: roomManager.size(),
      onlinePeers: roomManager.peers.size,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  app.use(express.static(CLIENT_DIR));

  app.get('*', (_req, res) => {
    res.sendFile(path.join(CLIENT_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: MAX_SIGNAL_MESSAGE_BYTES,
    perMessageDeflate: false, // Giảm độ trễ CPU cho gói SDP/ICE nhỏ
  });

  const roomManager = new RoomManager(ROOM_TTL_MS);
  const ipCreateHits = new Map();

  function sendJson(socket, obj) {
    if (socket && socket.readyState === 1) {
      socket.send(JSON.stringify(obj));
    }
  }

  function broadcastNearbyBucket(bucket) {
    for (const [sock, info] of roomManager.peers.entries()) {
      if (info.bucket === bucket) {
        sendJson(sock, {
          type: 'nearby_peers',
          peers: roomManager.getNearbyPeers(sock),
        });
      }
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

  // WebSocket Heartbeat giữ kết nối ổn định qua Proxy/Mobile và phát hiện peer mất mạng nhanh
  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20_000);
  heartbeatTimer.unref();

  wss.on('connection', (socket, req) => {
    // Tắt thuật toán Nagle để gói SDP/ICE đi ngay lập tức (giảm độ trễ bắt tay 40-200ms)
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
    });

    const forwarded = req.headers['x-forwarded-for'];
    const clientIp =
      typeof forwarded === 'string' && forwarded.length > 0
        ? forwarded.split(',')[0].trim()
        : req.socket?.remoteAddress || 'unknown';

    const peerInfo = roomManager.registerPeer(socket, clientIp);
    sendJson(socket, { type: 'welcome', peerId: peerInfo.peerId });
    broadcastNearbyBucket(peerInfo.bucket);

    let msgWindowStart = Date.now();
    let msgCount = 0;
    let relayCount = 0;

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
        relayCount = 0;
      }

      const validated = validateSignalingPayload(rawData.toString('utf8'));
      if (!validated.ok) {
        sendJson(socket, { type: 'error', message: validated.error });
        return;
      }

      const msg = validated.message;
      const isRelayPacket = msg.type === 'signal' && msg.signalType === 'relay';
      if (isRelayPacket) {
        relayCount += 1;
        if (relayCount > SOCKET_MAX_RELAY_MESSAGES) {
          sendJson(socket, { type: 'error', message: 'Gửi dữ liệu relay quá nhanh. Vui lòng chậm lại.' });
          return;
        }
      } else {
        msgCount += 1;
        if (msgCount > SOCKET_MAX_MESSAGES) {
          sendJson(socket, { type: 'error', message: 'Gửi tín hiệu quá nhanh. Vui lòng chậm lại.' });
          return;
        }
      }

      if (msg.type === 'ping') {
        sendJson(socket, { type: 'pong', ts: now });
        return;
      }

      if (msg.type === 'set_presence') {
        const updated = roomManager.updatePresence(socket, msg);
        if (updated) broadcastNearbyBucket(updated.bucket);
        return;
      }

      if (msg.type === 'nearby_connect') {
        if (isCreateRateLimited(clientIp)) {
          sendJson(socket, { type: 'error', message: 'Kết nối quá nhiều lần. Thử lại sau ít phút.' });
          return;
        }
        const target = roomManager.findPeerSocketById(msg.targetPeerId);
        if (!target || target.info.bucket !== peerInfo.bucket || target.socket === socket) {
          sendJson(socket, { type: 'error', message: 'Thiết bị mục tiêu không còn trực tuyến cùng mạng.' });
          return;
        }
        if (roomManager.socketToRoom.has(target.socket)) {
          sendJson(socket, { type: 'error', message: 'Thiết bị kia đang trong một phiên P2P khác.' });
          return;
        }
        // Tự động ghép 2 thiết bị cùng mạng qua phòng 1 lần
        const room = roomManager.createRoom(socket, msg.name);
        const joined = roomManager.joinRoom(target.socket, room.code, target.info.name);
        if (!joined.ok) {
          sendJson(socket, { type: 'error', message: joined.error });
          return;
        }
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
        broadcastNearbyBucket(peerInfo.bucket);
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
        broadcastNearbyBucket(peerInfo.bucket);
        return;
      }

      if (msg.type === 'join_room') {
        const result = roomManager.joinRoom(socket, msg.code, msg.name);
        if (!result.ok) {
          sendJson(socket, { type: 'error', message: result.error });
          return;
        }
        const { room } = result;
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
        broadcastNearbyBucket(peerInfo.bucket);
        return;
      }

      if (msg.type === 'signal') {
        const pair = roomManager.getPeer(socket);
        if (!pair || !pair.peer) {
          sendJson(socket, { type: 'error', message: 'Chưa có thiết bị đối tác trong phòng.' });
          return;
        }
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
        broadcastNearbyBucket(peerInfo.bucket);
      }
    });

    socket.on('close', () => {
      const left = roomManager.leaveRoom(socket);
      if (left?.otherPeer) {
        sendJson(left.otherPeer, { type: 'peer_left' });
      }
      const removed = roomManager.removePeer(socket);
      if (removed) broadcastNearbyBucket(removed.bucket);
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
    console.log('\n  PeerDrop Pro Signaling Server (Zero-Data Relay · TCP_NODELAY)');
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
