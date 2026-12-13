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
  constructor({ onChatMessage, onQuickText, onToast }) {
    this.onChatMessage = onChatMessage;
    this.onQuickText = onQuickText;
    this.onToast = onToast;
    /** @type {RTCDataChannel | null} */
    this.channel = null;
  }

  setChannel(channel) {
    this.channel = channel;
  }

  isReady() {
    return Boolean(this.channel && this.channel.readyState === 'open');
  }

  sendChat(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    if (!this.isReady()) {
      this.onToast('Kênh chat P2P chưa sẵn sàng.');
      return false;
    }
    const payload = {
      kind: 'chat_msg',
      id: `m_${Date.now().toString(36)}`,
      text: clean.slice(0, 8000),
      ts: Date.now(),
    };
    this.channel.send(JSON.stringify(payload));
    this.onChatMessage({ ...payload, self: true });
    return true;
  }

  sendQuickText(text) {
    const clean = String(text || '').trim();
    if (!clean) return false;
    if (!this.isReady()) {
      this.onToast('Kênh P2P chưa sẵn sàng để gửi nhanh.');
      return false;
    }
    const payload = {
      kind: 'quick_text',
      id: `q_${Date.now().toString(36)}`,
      text: clean.slice(0, 16000),
      ts: Date.now(),
    };
    this.channel.send(JSON.stringify(payload));
    this.onQuickText({ ...payload, self: true });
    return true;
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
