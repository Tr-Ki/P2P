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

    this.resetRoomState();
  }

  resetRoomState() {
    clearTimeout(this.joinTimeoutTimer);
    clearTimeout(this.joinAltBrokerTimer);
    clearInterval(this.joinRetryTimer);
    this.joinTimeoutTimer = null;
    this.joinAltBrokerTimer = null;
    this.joinRetryTimer = null;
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

  async _handlePublish(topic, payloadBytes) {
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
