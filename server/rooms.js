import crypto from 'node:crypto';

export const ROOM_CODE_LENGTH = 6;
export const ROOM_TTL_MS = 10 * 60 * 1000; // 10 phút hết hạn
export const MAX_PEERS_PER_ROOM = 2;
export const MAX_SIGNAL_MESSAGE_BYTES = 64 * 1024; // 64 KB
export const MAX_NAME_LENGTH = 40;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[A-Z0-9]{6}$/;
const ALLOWED_SIGNAL_TYPES = new Set(['offer', 'answer', 'ice']);
const ALLOWED_MESSAGE_TYPES = new Set([
  'create_room',
  'join_room',
  'signal',
  'leave_room',
  'ping',
]);

export function sanitizeDisplayName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);
  return cleaned || fallback;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ROOM_CODE_LENGTH);
}

export function validateSignalingPayload(rawText) {
  if (typeof rawText !== 'string') {
    return { ok: false, error: 'Payload phải là chuỗi JSON hợp lệ.' };
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_SIGNAL_MESSAGE_BYTES) {
    return { ok: false, error: 'Kích thước thông điệp vượt quá giới hạn 64 KB.' };
  }

  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'JSON không hợp lệ.' };
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, error: 'Cấu trúc thông điệp không hợp lệ.' };
  }

  if (!ALLOWED_MESSAGE_TYPES.has(msg.type)) {
    return { ok: false, error: 'Loại thông điệp signaling không được hỗ trợ.' };
  }

  if (msg.type === 'join_room') {
    const code = normalizeRoomCode(msg.code);
    if (!ROOM_CODE_REGEX.test(code)) {
      return { ok: false, error: 'Mã phòng phải gồm đúng 6 ký tự chữ/số.' };
    }
    return {
      ok: true,
      message: {
        type: 'join_room',
        code,
        name: sanitizeDisplayName(msg.name, 'Thiết bị nhận'),
      },
    };
  }

  if (msg.type === 'create_room') {
    return {
      ok: true,
      message: {
        type: 'create_room',
        name: sanitizeDisplayName(msg.name, 'Thiết bị gửi'),
      },
    };
  }

  if (msg.type === 'signal') {
    if (!ALLOWED_SIGNAL_TYPES.has(msg.signalType)) {
      return { ok: false, error: 'Loại tín hiệu WebRTC không hợp lệ.' };
    }
    if (!msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) {
      return { ok: false, error: 'Thiếu payload SDP/ICE hợp lệ.' };
    }
    if (msg.signalType === 'offer' || msg.signalType === 'answer') {
      if (typeof msg.payload.sdp !== 'string' || msg.payload.sdp.length > 48 * 1024) {
        return { ok: false, error: 'SDP không hợp lệ hoặc quá lớn.' };
      }
      if (msg.payload.type !== msg.signalType) {
        return { ok: false, error: 'Loại SDP không khớp với signalType.' };
      }
    } else if (msg.signalType === 'ice') {
      if (typeof msg.payload.candidate !== 'string' || msg.payload.candidate.length > 2048) {
        return { ok: false, error: 'ICE candidate không hợp lệ.' };
      }
    }
    return {
      ok: true,
      message: {
        type: 'signal',
        signalType: msg.signalType,
        payload: msg.payload,
      },
    };
  }

  return { ok: true, message: { type: msg.type } };
}

export class RoomManager {
  constructor(ttlMs = ROOM_TTL_MS) {
    this.ttlMs = ttlMs;
    /** @type {Map<string, {code:string, host:any, guest:any, hostName:string, guestName:string, createdAt:number, expiresAt:number}>} */
    this.rooms = new Map();
    /** @type {Map<any, string>} */
    this.socketToRoom = new Map();
  }

  generateCode() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Không thể tạo mã phòng duy nhất.');
  }

  pruneExpired(now = Date.now()) {
    const expired = [];
    for (const [code, room] of this.rooms.entries()) {
      if (now >= room.expiresAt) {
        expired.push(room);
        this.rooms.delete(code);
        if (room.host) this.socketToRoom.delete(room.host);
        if (room.guest) this.socketToRoom.delete(room.guest);
      }
    }
    return expired;
  }

  createRoom(socket, hostName, now = Date.now()) {
    this.leaveRoom(socket);
    this.pruneExpired(now);

    const code = this.generateCode();
    const room = {
      code,
      host: socket,
      guest: null,
      hostName: sanitizeDisplayName(hostName, 'Thiết bị gửi'),
      guestName: '',
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.rooms.set(code, room);
    this.socketToRoom.set(socket, code);
    return room;
  }

  joinRoom(socket, rawCode, guestName, now = Date.now()) {
    this.pruneExpired(now);
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, error: 'Mã phòng không tồn tại hoặc đã hết hạn (10 phút).' };
    }
    if (room.host === socket || room.guest === socket) {
      return { ok: false, error: 'Bạn đã ở trong phòng này rồi.' };
    }
    if (room.guest !== null) {
      return { ok: false, error: 'Phòng đã đủ tối đa 2 thiết bị.' };
    }

    this.leaveRoom(socket);
    room.guest = socket;
    room.guestName = sanitizeDisplayName(guestName, 'Thiết bị nhận');
    this.socketToRoom.set(socket, code);
    return { ok: true, room };
  }

  getPeer(socket) {
    const code = this.socketToRoom.get(socket);
    if (!code) return null;
    const room = this.rooms.get(code);
    if (!room) return null;
    if (Date.now() >= room.expiresAt) {
      this.pruneExpired();
      return null;
    }
    if (room.host === socket) return { room, peer: room.guest };
    if (room.guest === socket) return { room, peer: room.host };
    return null;
  }

  leaveRoom(socket) {
    const code = this.socketToRoom.get(socket);
    if (!code) return null;
    this.socketToRoom.delete(socket);
    const room = this.rooms.get(code);
    if (!room) return null;

    let otherPeer = null;
    if (room.host === socket) {
      otherPeer = room.guest;
      if (otherPeer) this.socketToRoom.delete(otherPeer);
      this.rooms.delete(code);
    } else if (room.guest === socket) {
      otherPeer = room.host;
      room.guest = null;
      room.guestName = '';
    }
    return { code, otherPeer };
  }

  size() {
    return this.rooms.size;
  }
}
