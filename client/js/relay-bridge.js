/**
 * PeerDrop Tier-3 Automatic E2E Encrypted Relay Bridge
 *
 * Chỉ tự động kích hoạt khi WebRTC trực tiếp (STUN) VÀ WebRTC TURN Relay đều bị
 * tường lửa / Symmetric NAT 4G/5G chặn hoàn toàn sau ~8 giây.
 * Cung cấp giao diện tương thích 100% RTCDataChannel (ordered, backpressure, retry/ACK)
 * qua kênh signaling đã mã hóa AES-256-GCM để Chat, Ảnh và File luôn gửi được mọi lúc mọi nơi.
 */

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

function base64ToArrayBuffer(b64) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out.buffer;
}

class VirtualRelayChannel {
  constructor(channelName, bridge) {
    this.label = channelName;
    this.bridge = bridge;
    this.readyState = 'closed';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 256 * 1024;
    this._listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  _emit(type) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn({ type, target: this });
      } catch {}
    }
  }

  _open() {
    this.readyState = 'open';
  }

  _close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.bufferedAmount = 0;
    this._emit('close');
  }

  send(data) {
    if (this.readyState !== 'open') {
      throw new Error('Relay bridge channel is not open');
    }
    if (typeof data === 'string') {
      const byteLen = data.length;
      this.bufferedAmount += byteLen;
      this.bridge._enqueueOutbound(this.label, 's', data, byteLen);
      return;
    }
    const u8 =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : null;
    if (!u8) return;
    const byteLen = u8.byteLength;
    this.bufferedAmount += byteLen;
    this.bridge._enqueueOutbound(this.label, 'b', bytesToBase64(u8), byteLen);
  }

  _onAcked(byteLen) {
    const prev = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, prev - byteLen);
    if (prev > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
      this._emit('bufferedamountlow');
    } else if (this.bufferedAmount === 0 && prev > 0) {
      this._emit('bufferedamountlow');
    }
  }
}

export class RelayFallbackBridge {
  constructor({ sendRelaySignal, onFileMessage, onChatMessage, onActivate }) {
    this.sendRelaySignal = sendRelaySignal;
    this.onFileMessage = onFileMessage;
    this.onChatMessage = onChatMessage;
    this.onActivate = onActivate || (() => {});

    this.active = false;
    this.fileChannel = new VirtualRelayChannel('file', this);
    this.chatChannel = new VirtualRelayChannel('chat', this);

    this.nextSeq = 1;
    this.pendingSend = [];
    this.inFlight = new Map();
    this.expectedRxSeq = 1;
    this.rxBuffer = new Map();
    this.retryTimer = null;
    this.maxInFlight = 8;
  }

  activate(announceToPeer = true) {
    if (this.active) return;
    this.active = true;
    this.fileChannel._open();
    this.chatChannel._open();
    clearInterval(this.retryTimer);
    this.retryTimer = setInterval(() => this._retryTimedOut(), 1600);
    if (announceToPeer) {
      this.sendRelaySignal({ kind: 'relay_open' });
    }
    this.onActivate(this.fileChannel, this.chatChannel);
  }

  deactivate() {
    if (!this.active && !this.pendingSend.length && !this.inFlight.size) return;
    this.active = false;
    clearInterval(this.retryTimer);
    this.retryTimer = null;
    this.pendingSend = [];
    this.inFlight.clear();
    this.rxBuffer.clear();
    this.nextSeq = 1;
    this.expectedRxSeq = 1;
    this.fileChannel._close();
    this.chatChannel._close();
  }

  _enqueueOutbound(chName, t, d, byteLen) {
    const seq = this.nextSeq++;
    this.pendingSend.push({ seq, chName, t, d, byteLen, retries: 0, sentAt: 0 });
    this._pumpOutbound();
  }

  _pumpOutbound() {
    if (!this.active) return;
    while (this.inFlight.size < this.maxInFlight && this.pendingSend.length > 0) {
      const pkt = this.pendingSend.shift();
      pkt.sentAt = Date.now();
      this.inFlight.set(pkt.seq, pkt);
      this.sendRelaySignal({
        kind: 'relay_data',
        seq: pkt.seq,
        ch: pkt.chName,
        t: pkt.t,
        d: pkt.d,
      });
    }
  }

  _retryTimedOut() {
    if (!this.active || !this.inFlight.size) return;
    const now = Date.now();
    for (const pkt of this.inFlight.values()) {
      if (now - pkt.sentAt >= 1500) {
        if (pkt.retries >= 10) {
          this.inFlight.delete(pkt.seq);
          continue;
        }
        pkt.retries += 1;
        pkt.sentAt = now;
        this.sendRelaySignal({
          kind: 'relay_data',
          seq: pkt.seq,
          ch: pkt.chName,
          t: pkt.t,
          d: pkt.d,
        });
      }
    }
  }

  handleSignalPayload(payload) {
    if (!payload || typeof payload !== 'object') return;

    if (payload.kind === 'relay_open') {
      if (!this.active) {
        this.activate(false);
      }
      return;
    }

    if (payload.kind === 'relay_ack') {
      const seq = Number(payload.seq);
      const item = this.inFlight.get(seq);
      if (item) {
        this.inFlight.delete(seq);
        const ch = item.chName === 'chat' ? this.chatChannel : this.fileChannel;
        ch._onAcked(item.byteLen);
        this._pumpOutbound();
      }
      return;
    }

    if (payload.kind === 'relay_data') {
      if (!this.active) {
        this.activate(false);
      }
      const seq = Number(payload.seq);
      if (!Number.isInteger(seq) || seq < 1) return;

      // Luôn gửi ACK lại ngay lập tức (kể cả gói trùng lặp)
      this.sendRelaySignal({ kind: 'relay_ack', seq });

      if (seq < this.expectedRxSeq || this.rxBuffer.has(seq)) {
        return;
      }
      this.rxBuffer.set(seq, payload);

      while (this.rxBuffer.has(this.expectedRxSeq)) {
        const pkt = this.rxBuffer.get(this.expectedRxSeq);
        this.rxBuffer.delete(this.expectedRxSeq);
        this.expectedRxSeq += 1;

        const data = pkt.t === 'b' ? base64ToArrayBuffer(pkt.d) : String(pkt.d);
        if (pkt.ch === 'chat') {
          this.onChatMessage(String(data));
        } else {
          this.onFileMessage(data, 0);
        }
      }
    }
  }
}
