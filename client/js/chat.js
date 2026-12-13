/**
 * PeerDrop — Realtime Chat & Quick Text / Clipboard qua RTCDataChannel riêng biệt
 *
 * Bảo mật:
 * - Không bao giờ đi qua server.
 * - Toàn bộ nội dung chat / link được render bằng textContent (escape 100%, chống XSS).
 */

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class PeerChatManager {
  constructor({ onChatMessage, onQuickText, onToast, onStatusChange }) {
    this.onChatMessage = onChatMessage;
    this.onQuickText = onQuickText;
    this.onToast = onToast;
    this.onStatusChange = onStatusChange || (() => {});
    /** @type {RTCDataChannel | null} */
    this.channel = null;
    this.fallbackSender = null;
    this.pendingQueue = [];
  }

  setChannel(channel) {
    this.channel = channel;
    if (this.isReady()) {
      this.onStatusChange(true);
      this.flushPending();
    } else {
      this.onStatusChange(false);
    }
  }

  setFallbackSender(fn) {
    this.fallbackSender = typeof fn === 'function' ? fn : null;
  }

  reset() {
    this.channel = null;
    this.pendingQueue = [];
    this.onStatusChange(false);
  }

  isReady() {
    if (this.channel && this.channel.readyState === 'open') return true;
    return false;
  }

  _sendRaw(payloadObj) {
    const raw = JSON.stringify(payloadObj);
    if (this.channel && this.channel.readyState === 'open') {
      this.channel.send(raw);
      return true;
    }
    if (this.fallbackSender && this.fallbackSender(raw)) {
      return true;
    }
    return false;
  }

  flushPending() {
    if (!this.pendingQueue.length) return;
    const copy = this.pendingQueue.splice(0);
    for (const item of copy) {
      if (!this._sendRaw(item)) {
        this.pendingQueue.unshift(item);
        break;
      }
    }
  }

  sendChat(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const payload = {
      kind: 'chat_msg',
      id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text: clean.slice(0, 8000),
      ts: Date.now(),
    };
    if (this._sendRaw(payload)) {
      this.onChatMessage({ ...payload, self: true });
      return true;
    }
    if (this.pendingQueue.length < 20) {
      this.pendingQueue.push(payload);
      this.onChatMessage({ ...payload, self: true, pending: true });
      this.onToast('Đang chờ kênh P2P mở — tin nhắn sẽ tự động gửi ngay khi nối xong.');
      return true;
    }
    this.onToast('Kênh chat P2P chưa sẵn sàng (kiểm tra kết nối 4G/Wi-Fi hoặc TURN).');
    return false;
  }

  sendQuickText(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    const payload = {
      kind: 'quick_text',
      id: `q_${Date.now().toString(36)}`,
      text: clean.slice(0, 16000),
      ts: Date.now(),
    };
    if (this._sendRaw(payload)) {
      this.onQuickText({ ...payload, self: true });
      return true;
    }
    this.onToast('Kênh P2P chưa sẵn sàng để gửi nhanh.');
    return false;
  }

  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg.text !== 'string') return;

    if (msg.kind === 'chat_msg') {
      this.onChatMessage({
        id: msg.id || String(Date.now()),
        text: msg.text,
        ts: msg.ts || Date.now(),
        self: false,
      });
    } else if (msg.kind === 'quick_text') {
      this.onQuickText({
        id: msg.id || String(Date.now()),
        text: msg.text,
        ts: msg.ts || Date.now(),
        self: false,
      });
    }
  }
}
