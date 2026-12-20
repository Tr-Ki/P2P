/**
 * Serverless Encrypted Signaling Client (MQTT 3.1.1 over WSS)
 * Dùng làm fallback tự động khi triển khai trên static hosting (như Vercel) không có WebSocket server riêng.
 * Mọi gói SDP/ICE đều được mã hóa AES-256-GCM bằng khóa dẫn xuất từ mã phòng 6 ký tự;
 * public WSS broker KHÔNG thể đọc SDP, địa chỉ IP hay thông tin peer, và KHÔNG BAO GIỜ chạm tới dữ liệu file/chat.
 */

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
const ROOM_TTL_MS = 10 * 60 * 1000;
const RADAR_HEARTBEAT_MS = 4500;
const RADAR_PEER_TTL_MS = 13500;
const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function isPrivateIpv4(ip) {
  return (
    ip.startsWith('10.') ||
    ip.startsWith('127.') ||
    ip.startsWith('192.168.') ||
    ip.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    ip === '0.0.0.0'
  );
}

function discoverIpViaStun(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (typeof RTCPeerConnection === 'undefined') {
      resolve('');
      return;
    }
    let settled = false;
    let fallbackIp = '';
    let pc = null;
    const finish = (ip) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { pc?.close(); } catch {}
      resolve(ip || fallbackIp || '');
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    try {
      pc = new RTCPeerConnection({
        iceServers: [
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun.cloudflare.com:3478' },
        ],
      });
      pc.createDataChannel('pd-radar-probe');
      pc.onicecandidate = (ev) => {
        const cand = ev.candidate;
        if (!cand) {
          finish('');
          return;
        }
        const raw = cand.candidate || '';
        const isSrflx = cand.type === 'srflx' || raw.includes(' typ srflx');
        if (!isSrflx) return;
        const addr = cand.address || raw.split(/\s+/)[4] || '';
        if (!addr || addr.endsWith('.local')) return;
        if (IPV4_REGEX.test(addr) && !isPrivateIpv4(addr)) {
          finish(addr);
        } else if (!fallbackIp && addr.includes(':')) {
          fallbackIp = addr;
        }
      };
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .catch(() => finish(''));
    } catch {
      finish('');
    }
  });
}

async function discoverIpViaHttp(timeoutMs = 2200) {
  if (typeof fetch !== 'function') return '';
  const endpoints = [
    'https://api.ipify.org?format=json',
    'https://api.seeip.org/jsonip',
  ];
  for (const url of endpoints) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl?.signal, cache: 'no-store' });
      if (!res.ok) continue;
      const data = await res.json();
      const ip = String(data?.ip || '').trim();
      if (ip && !ip.endsWith('.local')) return ip;
    } catch {
      // Thử endpoint dự phòng
    } finally {
      clearTimeout(timer);
    }
  }
  return '';
}

/**
 * Xác định IP công cộng của bộ định tuyến Wi-Fi để ghép nhóm các thiết bị cùng mạng Wi-Fi.
 * IP chỉ được băm cục bộ bằng SHA-256 (không bao giờ gửi dạng rõ lên broker).
 */
export async function discoverPublicIp(timeoutMs = 2500) {
  const stunPromise = discoverIpViaStun(timeoutMs);
  const httpPromise = discoverIpViaHttp(timeoutMs);
  const [stunIp, httpIp] = await Promise.all([stunPromise, httpPromise]);
  if (httpIp && IPV4_REGEX.test(httpIp) && !isPrivateIpv4(httpIp)) return httpIp;
  if (stunIp && IPV4_REGEX.test(stunIp) && !isPrivateIpv4(stunIp)) return stunIp;
  return httpIp || stunIp || '';
}

export async function deriveRadarChannel(publicIp, cryptoImpl = globalThis.crypto) {
  const normalized = String(publicIp || '').trim().toLowerCase();
  const topicDigest = await cryptoImpl.subtle.digest(
    'SHA-256',
    textEncoder.encode(`peerdrop:lan-topic:v1:${normalized}`)
  );
  const topic = `peerdrop/lan/v1/${toHex(new Uint8Array(topicDigest)).slice(0, 24)}`;

  const keyDigest = await cryptoImpl.subtle.digest(
    'SHA-256',
    textEncoder.encode(`peerdrop:lan-aes:v1:${normalized}`)
  );
  const key = await cryptoImpl.subtle.importKey(
    'raw',
    keyDigest,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return { ip: normalized, topic, key };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeVarInt(len) {
  const out = [];
  let x = len;
  do {
    let b = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) b |= 128;
    out.push(b);
  } while (x > 0);
  return out;
}

export function decodeVarInt(bytes, offset = 0) {
  let multiplier = 1;
  let value = 0;
  let idx = offset;
  for (let i = 0; i < 4; i++) {
    if (idx >= bytes.length) return null;
    const encodedByte = bytes[idx++];
    value += (encodedByte & 127) * multiplier;
    if ((encodedByte & 128) === 0) {
      return { value, nextOffset: idx };
    }
    multiplier *= 128;
  }
  throw new Error('Malformed MQTT Remaining Length');
}

export function encodeUtf8Field(str) {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

export function buildConnectPacket(clientId, keepAliveSec = 30) {
  const varHeader = new Uint8Array([
    0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, // Protocol Name: "MQTT"
    0x04, // Protocol Level: 3.1.1
    0x02, // CleanSession = 1
    (keepAliveSec >> 8) & 0xff,
    keepAliveSec & 0xff,
  ]);
  const payload = encodeUtf8Field(clientId);
  const remLen = encodeVarInt(varHeader.length + payload.length);
  return concatBytes([new Uint8Array([0x10, ...remLen]), varHeader, payload]);
}

export function buildSubscribePacket(packetId, topic) {
  const varHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicField = encodeUtf8Field(topic);
  const qos = new Uint8Array([0x00]);
  const remLen = encodeVarInt(varHeader.length + topicField.length + qos.length);
  return concatBytes([new Uint8Array([0x82, ...remLen]), varHeader, topicField, qos]);
}

export function buildPublishPacket(topic, payloadBytes) {
  const bytes = payloadBytes instanceof Uint8Array ? payloadBytes : textEncoder.encode(String(payloadBytes));
  const varHeader = encodeUtf8Field(topic);
  const remLen = encodeVarInt(varHeader.length + bytes.length);
  return concatBytes([new Uint8Array([0x30, ...remLen]), varHeader, bytes]);
}

export function buildPingReqPacket() {
  return new Uint8Array([0xc0, 0x00]);
}

export function buildDisconnectPacket() {
  return new Uint8Array([0xe0, 0x00]);
}

export function parseMqttPackets(buffer) {
  const packets = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;
    const byte0 = buffer[offset];
    const decoded = decodeVarInt(buffer, offset + 1);
    if (!decoded) break;

    const { value: remLen, nextOffset: bodyStart } = decoded;
    if (bodyStart + remLen > buffer.length) break;

    const body = buffer.subarray(bodyStart, bodyStart + remLen);
    const packetType = (byte0 >> 4) & 0x0f;
    const flags = byte0 & 0x0f;

    if (packetType === 2 && body.length >= 2) {
      packets.push({
        type: 'connack',
        sessionPresent: (body[0] & 0x01) === 1,
        returnCode: body[1],
      });
    } else if (packetType === 3 && body.length >= 2) {
      const qos = (flags >> 1) & 0x03;
      const topicLen = (body[0] << 8) | body[1];
      if (2 + topicLen <= body.length) {
        const topic = textDecoder.decode(body.subarray(2, 2 + topicLen));
        let pos = 2 + topicLen;
        if (qos > 0) pos += 2;
        packets.push({
          type: 'publish',
          topic,
          payload: body.subarray(pos),
        });
      }
    } else if (packetType === 9 && body.length >= 2) {
      packets.push({
        type: 'suback',
        packetId: (body[0] << 8) | body[1],
        returnCode: body.length >= 3 ? body[2] : 0,
      });
    } else if (packetType === 13) {
      packets.push({ type: 'pingresp' });
    }

    offset = bodyStart + remLen;
  }

  return {
    packets,
    remainder: offset === 0 ? buffer : buffer.slice(offset),
  };
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, '0');
  }
  return s;
}

export function generateRoomCode(cryptoImpl = globalThis.crypto) {
  const rnd = new Uint8Array(6);
  cryptoImpl.getRandomValues(rnd);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += ROOM_ALPHABET[rnd[i] % ROOM_ALPHABET.length];
  }
  return code;
}

export async function deriveRoomChannel(roomCode, cryptoImpl = globalThis.crypto) {
  const normalized = String(roomCode || '').trim().toUpperCase();
  const topicDigest = await cryptoImpl.subtle.digest(
    'SHA-256',
    textEncoder.encode(`peerdrop:topic:v1:${normalized}`)
  );
  const topic = `peerdrop/sig/v1/${toHex(new Uint8Array(topicDigest)).slice(0, 24)}`;

  const keyDigest = await cryptoImpl.subtle.digest(
    'SHA-256',
    textEncoder.encode(`peerdrop:aes:v1:${normalized}`)
  );
  const key = await cryptoImpl.subtle.importKey(
    'raw',
    keyDigest,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return { code: normalized, topic, key };
}

export async function encryptEnvelope(key, payloadObj, cryptoImpl = globalThis.crypto) {
  const iv = new Uint8Array(12);
  cryptoImpl.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(payloadObj));
  const encrypted = await cryptoImpl.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return JSON.stringify({
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(encrypted)),
  });
}

export async function decryptEnvelope(key, rawBytes, cryptoImpl = globalThis.crypto) {
  const rawStr = typeof rawBytes === 'string' ? rawBytes : textDecoder.decode(rawBytes);
  const parsed = JSON.parse(rawStr);
  if (!parsed || parsed.v !== 1 || typeof parsed.iv !== 'string' || typeof parsed.ct !== 'string') {
    throw new Error('Invalid signaling envelope');
  }
  const iv = base64ToBytes(parsed.iv);
  const ct = base64ToBytes(parsed.ct);
  const decrypted = await cryptoImpl.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return JSON.parse(textDecoder.decode(decrypted));
}

export class ServerlessSignalClient {
  constructor(options = {}) {
    this.brokers = options.brokers || DEFAULT_BROKERS;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    this.crypto = options.crypto || globalThis.crypto;
    this.onStatusChange = options.onStatusChange || (() => {});
    this.onMessage = options.onMessage || (() => {});
    this.ipResolver = options.ipResolver || discoverPublicIp;

    this.peerId = `p_${Math.random().toString(36).slice(2, 10)}`;
    this.ws = null;
    this.brokerIndex = 0;
    this.connected = false;
    this.connectingPromise = null;
    this.rxBuffer = new Uint8Array(0);
    this.nextPacketId = 1;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.pendingSubacks = new Map();
    this.closedIntentionally = false;
    this._rxQueue = Promise.resolve();

    // Same-Wi-Fi Encrypted Radar state
    this.radar = null;
    this.radarProfile = { name: 'Thiết bị PeerDrop', deviceType: 'desktop', busy: false };
    this.nearbyPeers = new Map();
    this.radarHeartbeatTimer = null;
    this.radarPruneTimer = null;
    this.inviteRetryTimer = null;
    this.seenInviteCodes = new Set();

    this.resetRoomState();
  }

  resetRoomState() {
    clearTimeout(this.joinTimeoutTimer);
    clearTimeout(this.joinAltBrokerTimer);
    clearInterval(this.joinRetryTimer);
    clearInterval(this.inviteRetryTimer);
    this.joinTimeoutTimer = null;
    this.joinAltBrokerTimer = null;
    this.joinRetryTimer = null;
    this.inviteRetryTimer = null;
    this.room = null;
    this.role = null;
    this.remotePeerId = null;
    this.joined = false;
    this.pendingSignals = [];
    this.expiresAt = 0;
    this.localName = '';
  }

  async connect() {
    this.closedIntentionally = false;
    if (this.connected && this.ws && this.ws.readyState === 1) {
      return true;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = this._connectWithFallback().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  async _connectWithFallback() {
    this.onStatusChange('connecting', 'Đang kết nối Signaling Serverless...');
    for (let attempt = 0; attempt < this.brokers.length; attempt++) {
      const url = this.brokers[(this.brokerIndex + attempt) % this.brokers.length];
      try {
        await this._connectSingleBroker(url, 7000);
        this.brokerIndex = (this.brokerIndex + attempt) % this.brokers.length;
        this.onStatusChange('ok', 'Signaling Serverless sẵn sàng');
        return true;
      } catch {
        // Thử broker tiếp theo
      }
    }
    this.onStatusChange('error', 'Không kết nối được Signaling Serverless');
    return false;
  }

  _connectSingleBroker(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      this._teardownSocket();
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._teardownSocket();
        reject(err || new Error('Broker connection failed'));
      };

      const timer = setTimeout(() => fail(new Error('MQTT connect timeout')), timeoutMs);
      let ws;
      try {
        ws = new this.WebSocketImpl(url, 'mqtt');
      } catch (err) {
        fail(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.rxBuffer = new Uint8Array(0);

      ws.onopen = () => {
        const cid = `pd_${Math.random().toString(36).slice(2, 12)}`;
        ws.send(buildConnectPacket(cid, 30));
      };

      ws.onerror = () => fail(new Error('WebSocket error'));

      ws.onclose = () => {
        const wasConnected = this.connected;
        this.connected = false;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        for (const [, pending] of this.pendingSubacks) {
          pending.reject(new Error('Socket closed'));
        }
        this.pendingSubacks.clear();
        if (!settled) {
          fail(new Error('Closed before CONNACK'));
          return;
        }
        if (wasConnected && !this.closedIntentionally) {
          this.onStatusChange('error', 'Mất Signaling Serverless — đang nối lại...');
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            this.connect().then((ok) => {
              if (ok && this.room) {
                this._subscribeTopic(this.room.topic).catch(() => {});
              }
              if (ok && this.radar) {
                this._subscribeTopic(this.radar.topic)
                  .then(() => this._publishRadar({ kind: 'radar_scan', ...this.radarProfile }))
                  .catch(() => {});
              }
            });
          }, 2000);
        }
      };

      ws.onmessage = (ev) => {
        const chunk =
          ev.data instanceof ArrayBuffer
            ? new Uint8Array(ev.data)
            : typeof Uint8Array !== 'undefined' && ArrayBuffer.isView(ev.data)
              ? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
              : null;
        if (!chunk) return;

        this.rxBuffer = concatBytes([this.rxBuffer, chunk]);
        const { packets, remainder } = parseMqttPackets(this.rxBuffer);
        this.rxBuffer = remainder;

        // Xử lý tuần tự qua FIFO queue để welcome -> rtc.start(false) luôn xong trước offer/ice
        for (const pkt of packets) {
          if (pkt.type === 'connack') {
            if (pkt.returnCode !== 0) {
              fail(new Error(`MQTT CONNACK error ${pkt.returnCode}`));
              return;
            }
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.connected = true;
              this.pingTimer = setInterval(() => {
                if (this.ws && this.ws.readyState === 1) {
                  this.ws.send(buildPingReqPacket());
                }
              }, 20000);
              resolve(true);
            }
          } else if (pkt.type === 'suback') {
            const pending = this.pendingSubacks.get(pkt.packetId);
            if (pending) {
              this.pendingSubacks.delete(pkt.packetId);
              pending.resolve(true);
            }
          } else if (pkt.type === 'publish') {
            this._rxQueue = this._rxQueue
              .then(() => this._handlePublish(pkt.topic, pkt.payload))
              .catch(() => {});
          }
        }
      };
    });
  }

  _teardownSocket() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.connected = false;
    if (this.ws) {
      try {
        if (this.ws.readyState === 1) {
          this.ws.send(buildDisconnectPacket());
        }
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  _subscribeTopic(topic) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('MQTT socket not open'));
    }
    const packetId = this.nextPacketId;
    this.nextPacketId = (this.nextPacketId % 65535) + 1;

    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pendingSubacks.delete(packetId);
        reject(new Error('SUBACK timeout'));
      }, 4500);
      this.pendingSubacks.set(packetId, {
        resolve: () => {
          clearTimeout(t);
          resolve(true);
        },
        reject: (err) => {
          clearTimeout(t);
          reject(err);
        },
      });
      this.ws.send(buildSubscribePacket(packetId, topic));
    });
  }

  async _publishEncrypted(obj) {
    if (!this.room || !this.ws || this.ws.readyState !== 1) return;
    const jsonEnvelope = await encryptEnvelope(this.room.key, {
      ...obj,
      from: this.peerId,
    }, this.crypto);
    this.ws.send(buildPublishPacket(this.room.topic, textEncoder.encode(jsonEnvelope)));
  }

  async _publishRadar(obj) {
    if (!this.radar || !this.ws || this.ws.readyState !== 1) return;
    const jsonEnvelope = await encryptEnvelope(this.radar.key, {
      ...obj,
      from: this.peerId,
      ts: Date.now(),
    }, this.crypto);
    this.ws.send(buildPublishPacket(this.radar.topic, textEncoder.encode(jsonEnvelope)));
  }

  _emitNearbyPeers() {
    const now = Date.now();
    for (const [pid, info] of this.nearbyPeers.entries()) {
      if (now - info.lastSeen > RADAR_PEER_TTL_MS || info.busy) {
        this.nearbyPeers.delete(pid);
      }
    }
    const peers = Array.from(this.nearbyPeers.values())
      .map((p) => ({
        peerId: p.peerId,
        name: p.name,
        deviceType: p.deviceType,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.onMessage({ type: 'nearby_peers', peers, mode: 'serverless' });
  }

  async startNearbyRadar(profile = {}) {
    this.radarProfile = {
      name: String(profile.name || this.radarProfile.name || 'Thiết bị PeerDrop').slice(0, 40),
      deviceType: profile.deviceType === 'mobile' ? 'mobile' : 'desktop',
      busy: Boolean(profile.busy),
    };
    const ok = await this.connect();
    if (!ok) return false;

    const ip = await this.ipResolver();
    if (!ip) {
      this._emitNearbyPeers();
      return false;
    }

    const changedNetwork = !this.radar || this.radar.ip !== ip.trim().toLowerCase();
    if (changedNetwork) {
      this.nearbyPeers.clear();
      this.radar = await deriveRadarChannel(ip, this.crypto);
    }

    await this._subscribeTopic(this.radar.topic);

    clearInterval(this.radarHeartbeatTimer);
    clearInterval(this.radarPruneTimer);
    this.radarHeartbeatTimer = setInterval(() => {
      if (this.radar && this.connected) {
        this._publishRadar({
          kind: 'presence',
          name: this.radarProfile.name,
          deviceType: this.radarProfile.deviceType,
          busy: Boolean(this.radarProfile.busy || this.joined),
        }).catch(() => {});
      }
    }, RADAR_HEARTBEAT_MS);
    this.radarPruneTimer = setInterval(() => {
      const before = this.nearbyPeers.size;
      const now = Date.now();
      for (const [pid, info] of this.nearbyPeers.entries()) {
        if (now - info.lastSeen > RADAR_PEER_TTL_MS) {
          this.nearbyPeers.delete(pid);
        }
      }
      if (this.nearbyPeers.size !== before) {
        this._emitNearbyPeers();
      }
    }, 3500);

    await this._publishRadar({
      kind: 'radar_scan',
      name: this.radarProfile.name,
      deviceType: this.radarProfile.deviceType,
      busy: Boolean(this.radarProfile.busy || this.joined),
    });
    this._emitNearbyPeers();
    return true;
  }

  async rescanNearby(profile = {}) {
    return await this.startNearbyRadar(profile);
  }

  async updatePresence(profile = {}) {
    if (profile.name !== undefined) {
      this.radarProfile.name = String(profile.name || 'Thiết bị PeerDrop').slice(0, 40);
    }
    if (profile.deviceType !== undefined) {
      this.radarProfile.deviceType = profile.deviceType === 'mobile' ? 'mobile' : 'desktop';
    }
    if (profile.busy !== undefined) {
      this.radarProfile.busy = Boolean(profile.busy);
    }
    if (this.radar && this.connected) {
      await this._publishRadar({
        kind: 'presence',
        name: this.radarProfile.name,
        deviceType: this.radarProfile.deviceType,
        busy: Boolean(this.radarProfile.busy || this.joined),
      }).catch(() => {});
    }
  }

  async connectNearbyPeer(targetPeerId, name) {
    if (!targetPeerId || !this.radar) return false;
    const hostName = String(name || this.radarProfile.name || 'Thiết bị gửi').slice(0, 40);
    await this.createRoom(hostName);
    if (!this.room?.code) return false;
    const inviteCode = this.room.code;

    const sendInvite = () => {
      this._publishRadar({
        kind: 'nearby_invite',
        target: targetPeerId,
        code: inviteCode,
        fromName: hostName,
      }).catch(() => {});
    };

    sendInvite();
    let attempts = 1;
    clearInterval(this.inviteRetryTimer);
    this.inviteRetryTimer = setInterval(() => {
      if (this.joined || !this.room || this.room.code !== inviteCode || attempts >= 10) {
        clearInterval(this.inviteRetryTimer);
        this.inviteRetryTimer = null;
        return;
      }
      attempts += 1;
      sendInvite();
    }, 1200);
    return true;
  }

  async declineNearbyInvite(targetPeerId, code) {
    if (!targetPeerId || !this.radar) return;
    await this._publishRadar({
      kind: 'nearby_invite_decline',
      target: targetPeerId,
      code: String(code || '').toUpperCase(),
      fromName: this.radarProfile.name,
    }).catch(() => {});
  }

  stopNearbyRadar() {
    clearInterval(this.radarHeartbeatTimer);
    clearInterval(this.radarPruneTimer);
    this.radarHeartbeatTimer = null;
    this.radarPruneTimer = null;
    if (this.radar && this.connected) {
      this._publishRadar({ kind: 'presence_leave' }).catch(() => {});
    }
    this.nearbyPeers.clear();
    this.radar = null;
  }

  async createRoom(name) {
    const ok = await this.connect();
    if (!ok) {
      this.onMessage({ type: 'error', message: 'Không thể kết nối Signaling Serverless.' });
      return;
    }
    this.resetRoomState();
    const code = generateRoomCode(this.crypto);
    this.room = await deriveRoomChannel(code, this.crypto);
    this.role = 'host';
    this.localName = name || 'Thiết bị gửi';
    this.expiresAt = Date.now() + ROOM_TTL_MS;

    await this._subscribeTopic(this.room.topic);
    this.onMessage({
      type: 'room_created',
      code,
      expiresAt: this.expiresAt,
    });
  }

  async joinRoom(rawCode, name) {
    const ok = await this.connect();
    if (!ok) {
      this.onMessage({ type: 'error', message: 'Không thể kết nối Signaling Serverless.' });
      return;
    }
    this.resetRoomState();
    this.room = await deriveRoomChannel(rawCode, this.crypto);
    this.role = 'guest';
    this.localName = name || 'Thiết bị nhận';

    await this._subscribeTopic(this.room.topic);

    const sendHello = () => {
      this._publishEncrypted({
        kind: 'hello',
        name: this.localName,
      }).catch(() => {});
    };

    sendHello();
    this.joinRetryTimer = setInterval(() => {
      if (this.joined || !this.room) {
        clearInterval(this.joinRetryTimer);
        return;
      }
      sendHello();
    }, 1100);

    // Nếu quá 4s chưa thấy host trên broker hiện tại và còn broker dự phòng -> tự đổi sang broker kia thử tìm host
    if (this.brokers.length > 1) {
      this.joinAltBrokerTimer = setTimeout(async () => {
        if (this.joined || !this.room || this.role !== 'guest') return;
        const nextUrl = this.brokers[(this.brokerIndex + 1) % this.brokers.length];
        try {
          await this._connectSingleBroker(nextUrl, 4000);
          if (this.joined || !this.room) return;
          this.brokerIndex = (this.brokerIndex + 1) % this.brokers.length;
          await this._subscribeTopic(this.room.topic);
          sendHello();
        } catch {
          // Giữ trạng thái timeout bên dưới xử lý
        }
      }, 4000);
    }

    this.joinTimeoutTimer = setTimeout(() => {
      clearInterval(this.joinRetryTimer);
      clearTimeout(this.joinAltBrokerTimer);
      if (!this.joined && this.role === 'guest') {
        this.resetRoomState();
        this.onMessage({
          type: 'error',
          message: 'Không tìm thấy phòng hoặc thiết bị tạo phòng đã đóng.',
        });
      }
    }, 9000);
  }

  async sendSignal(signalType, payload) {
    if (!this.room) return;
    await this._publishEncrypted({
      kind: 'signal',
      signalType,
      payload,
    });
  }

  async leaveRoom() {
    if (this.room && this.connected) {
      await this._publishEncrypted({ kind: 'leave' }).catch(() => {});
    }
    this.resetRoomState();
  }

  async _handleRadarPublish(payloadBytes) {
    if (!this.radar) return;
    let msg;
    try {
      msg = await decryptEnvelope(this.radar.key, payloadBytes, this.crypto);
    } catch {
      return;
    }
    if (!msg || msg.from === this.peerId) return;

    if (msg.kind === 'presence_leave') {
      if (this.nearbyPeers.delete(msg.from)) {
        this._emitNearbyPeers();
      }
      return;
    }

    if (msg.kind === 'presence' || msg.kind === 'radar_scan') {
      if (msg.busy) {
        this.nearbyPeers.delete(msg.from);
      } else {
        this.nearbyPeers.set(msg.from, {
          peerId: msg.from,
          name: String(msg.name || 'Thiết bị PeerDrop').slice(0, 40),
          deviceType: msg.deviceType === 'mobile' ? 'mobile' : 'desktop',
          busy: false,
          lastSeen: Date.now(),
        });
      }
      this._emitNearbyPeers();

      if (msg.kind === 'radar_scan') {
        await this._publishRadar({
          kind: 'presence',
          name: this.radarProfile.name,
          deviceType: this.radarProfile.deviceType,
          busy: Boolean(this.radarProfile.busy || this.joined),
        }).catch(() => {});
      }
      return;
    }

    if (msg.kind === 'nearby_invite' && msg.target === this.peerId) {
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length === 6 && !this.joined && !this.radarProfile.busy) {
        // Luôn gửi xác nhận đã nhận lời mời để máy gửi dừng lặp lại
        await this._publishRadar({
          kind: 'nearby_invite_seen',
          target: msg.from,
          code,
          fromName: this.radarProfile.name,
        }).catch(() => {});

        if (!this.seenInviteCodes.has(code)) {
          this.seenInviteCodes.add(code);
          if (this.seenInviteCodes.size > 30) {
            const oldest = this.seenInviteCodes.values().next().value;
            this.seenInviteCodes.delete(oldest);
          }
          this.onMessage({
            type: 'nearby_invite',
            code,
            fromPeerId: msg.from,
            fromName: String(msg.fromName || 'Thiết bị cùng Wi-Fi').slice(0, 40),
          });
        }
      }
      return;
    }

    if (msg.kind === 'nearby_invite_seen' && msg.target === this.peerId) {
      clearInterval(this.inviteRetryTimer);
      this.inviteRetryTimer = null;
      this.onMessage({
        type: 'nearby_invite_delivered',
        peerName: String(msg.fromName || 'Thiết bị kia').slice(0, 40),
        code: String(msg.code || ''),
      });
      return;
    }

    if (msg.kind === 'nearby_invite_decline' && msg.target === this.peerId) {
      clearInterval(this.inviteRetryTimer);
      this.inviteRetryTimer = null;
      if (!this.joined && this.room?.code === msg.code) {
        this.resetRoomState();
      }
      this.onMessage({
        type: 'nearby_invite_declined',
        peerName: String(msg.fromName || 'Thiết bị kia').slice(0, 40),
      });
    }
  }

  async _handlePublish(topic, payloadBytes) {
    if (this.radar && topic === this.radar.topic) {
      await this._handleRadarPublish(payloadBytes);
      return;
    }
    if (!this.room || topic !== this.room.topic) return;
    let msg;
    try {
      msg = await decryptEnvelope(this.room.key, payloadBytes, this.crypto);
    } catch {
      return;
    }
    if (!msg || msg.from === this.peerId) return;

    if (this.role === 'host') {
      if (msg.kind === 'hello') {
        if (Date.now() > this.expiresAt && !this.joined) {
          await this._publishEncrypted({ kind: 'room_expired', target: msg.from });
          return;
        }
        if (this.remotePeerId && this.remotePeerId !== msg.from) {
          await this._publishEncrypted({ kind: 'room_full', target: msg.from });
          return;
        }
        const firstJoin = !this.remotePeerId;
        this.remotePeerId = msg.from;
        this.joined = true;
        await this._publishEncrypted({
          kind: 'welcome',
          target: msg.from,
          name: this.localName,
          expiresAt: this.expiresAt,
        });
        if (firstJoin) {
          await this.onMessage({
            type: 'peer_joined',
            peerName: msg.name || 'Thiết bị nhận',
          });
        }
        return;
      }
    }

    if (this.role === 'guest') {
      if (msg.target && msg.target !== this.peerId) return;

      if (msg.kind === 'room_full') {
        clearInterval(this.joinRetryTimer);
        clearTimeout(this.joinTimeoutTimer);
        this.resetRoomState();
        this.onMessage({ type: 'error', message: 'Phòng đã đủ 2 thiết bị.' });
        return;
      }
      if (msg.kind === 'room_expired') {
        clearInterval(this.joinRetryTimer);
        clearTimeout(this.joinTimeoutTimer);
        this.resetRoomState();
        this.onMessage({ type: 'room_expired', message: 'Mã phòng đã hết hạn.' });
        return;
      }
      if (msg.kind === 'welcome' && !this.joined) {
        clearInterval(this.joinRetryTimer);
        clearTimeout(this.joinTimeoutTimer);
        this.remotePeerId = msg.from;
        this.joined = true;
        await this.onMessage({
          type: 'room_joined',
          code: this.room.code,
          peerName: msg.name || 'Thiết bị gửi',
          expiresAt: msg.expiresAt || Date.now() + ROOM_TTL_MS,
        });
        for (const sig of this.pendingSignals.splice(0)) {
          await this.onMessage(sig);
        }
        return;
      }
      if (msg.kind === 'signal' && !this.joined) {
        this.pendingSignals.push({
          type: 'signal',
          signalType: msg.signalType,
          payload: msg.payload,
        });
        return;
      }
    }

    if (msg.from !== this.remotePeerId) return;

    if (msg.kind === 'signal') {
      await this.onMessage({
        type: 'signal',
        signalType: msg.signalType,
        payload: msg.payload,
      });
    } else if (msg.kind === 'leave') {
      this.resetRoomState();
      await this.onMessage({ type: 'peer_left' });
    }
  }
}
