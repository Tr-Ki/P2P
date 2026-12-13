import { ICE_CONFIG, TRANSFER_CONFIG } from '/config/ice.config.js';

/**
 * Trích xuất DTLS fingerprint từ SDP (dùng để tạo mã xác nhận SAS 4 chữ số chống MITM)
 */
export function extractSdpFingerprint(sdp) {
  if (!sdp) return '';
  const match = sdp.match(/a=fingerprint:sha-256\s+([A-Fa-f0-9:]+)/);
  return match ? match[1].toUpperCase() : '';
}

/**
 * Tạo mã xác nhận 4 chữ số (Short Authentication String) giống nhau trên cả 2 thiết bị
 * dựa trên SHA-256 của cặp DTLS fingerprint đã sắp xếp.
 */
export async function computeSas4Digits(fpA, fpB) {
  if (!fpA || !fpB) return '----';
  const sorted = [fpA, fpB].sort().join('|');
  const data = new TextEncoder().encode(sorted);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const view = new DataView(digest);
  const num = view.getUint32(0, false) % 10000;
  return String(num).padStart(4, '0');
}

/**
 * Quản lý vòng đời kết nối WebRTC P2P:
 *   Bước 1: Tạo RTCPeerConnection với cấu hình STUN/TURN từ /config/ice.config.js
 *   Bước 2: Host tạo 2 RTCDataChannel riêng biệt (Files + Chat) và tạo SDP Offer
 *   Bước 3: Signaling server chỉ chuyển SDP Offer/Answer & ICE candidates giữa 2 peer
 *   Bước 4: Thiết lập kết nối DTLS P2P trực tiếp, sinh mã xác nhận 4 chữ số & đọc getStats()
 */
export class PeerDropWebRTC {
  constructor({
    onSignal,
    onStateChange,
    onStatsUpdate,
    onVerificationCode,
    onFileChannelOpen,
    onFileMessage,
    onChatChannelOpen,
    onChatMessage,
  }) {
    this.onSignal = onSignal;
    this.onStateChange = onStateChange;
    this.onStatsUpdate = onStatsUpdate;
    this.onVerificationCode = onVerificationCode;
    this.onFileChannelOpen = onFileChannelOpen;
    this.onFileMessage = onFileMessage;
    this.onChatChannelOpen = onChatChannelOpen;
    this.onChatMessage = onChatMessage;

    /** @type {RTCPeerConnection | null} */
    this.pc = null;
    /** @type {RTCDataChannel | null} */
    this.fileChannel = null;
    /** @type {RTCDataChannel | null} */
    this.chatChannel = null;

    this.isInitiator = false;
    this.pendingIce = [];
    this.statsTimer = null;
    this.reconnectTimer = null;
    this.localFingerprint = '';
    this.remoteFingerprint = '';
    this.sasComputed = false;
  }

  /**
   * Khởi tạo RTCPeerConnection.
   * @param {boolean} isInitiator true nếu là Host (tạo Offer), false nếu là Guest (chờ Offer)
   */
  async start(isInitiator) {
    this.close(false);
    this.isInitiator = isInitiator;
    this.sasComputed = false;
    this.onStateChange('connecting', 'Đang bắt tay WebRTC P2P...');

    // Bước 1: Tạo RTCPeerConnection (mã hóa DTLS được bật mặc định theo chuẩn WebRTC)
    this.pc = new RTCPeerConnection(ICE_CONFIG);

    // Bước 2: Lắng nghe ICE candidate cục bộ và gửi qua Signaling để peer kia tìm đường nối
    this.pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        this.onSignal('ice', ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate);
      }
    };

    // Theo dõi trạng thái kết nối để tự động thử ICE Restart khi rớt mạng tạm thời
    this.pc.oniceconnectionstatechange = () => {
      if (!this.pc) return;
      const state = this.pc.iceConnectionState;
      if (state === 'disconnected') {
        this.onStateChange('reconnecting', 'Đường truyền tạm gián đoạn — đang thử kết nối lại...');
        this._scheduleIceRestart();
      } else if (state === 'failed') {
        this.onStateChange('reconnecting', 'ICE thất bại — đang thử khởi tạo lại đường truyền...');
        this._attemptIceRestart();
      } else if (state === 'connected' || state === 'completed') {
        clearTimeout(this.reconnectTimer);
        this.onStateChange('connected', 'Đã kết nối P2P trực tiếp');
        this._pollStatsOnce();
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      const state = this.pc.connectionState;
      if (state === 'connected') {
        clearTimeout(this.reconnectTimer);
        this.onStateChange('connected', 'Đã kết nối P2P trực tiếp');
        this._startStatsPolling();
      } else if (state === 'failed') {
        this.onStateChange('disconnected', 'Mất kết nối P2P');
      }
    };

    // Bước 3: Host chủ động tạo 2 DataChannel tách biệt + tạo SDP Offer
    if (isInitiator) {
      this.fileChannel = this.pc.createDataChannel(TRANSFER_CONFIG.FILES_CHANNEL_LABEL, {
        ordered: true,
      });
      this._bindFileChannel(this.fileChannel);

      this.chatChannel = this.pc.createDataChannel(TRANSFER_CONFIG.CHAT_CHANNEL_LABEL, {
        ordered: true,
      });
      this._bindChatChannel(this.chatChannel);

      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.localFingerprint = extractSdpFingerprint(offer.sdp);
      this.onSignal('offer', { type: offer.type, sdp: offer.sdp });
    } else {
      // Guest nhận DataChannel do Host mở thông qua sự kiện ondatachannel
      this.pc.ondatachannel = (ev) => {
        const ch = ev.channel;
        if (ch.label === TRANSFER_CONFIG.FILES_CHANNEL_LABEL) {
          this.fileChannel = ch;
          this._bindFileChannel(ch);
        } else if (ch.label === TRANSFER_CONFIG.CHAT_CHANNEL_LABEL) {
          this.chatChannel = ch;
          this._bindChatChannel(ch);
        }
      };
    }
  }

  /**
   * Xử lý thông điệp SDP Offer / Answer hoặc ICE candidate nhận từ peer kia.
   */
  async handleSignal(signalType, payload) {
    if (!this.pc) return;

    if (signalType === 'offer') {
      // Guest nhận Offer → setRemoteDescription → tạo Answer → gửi lại cho Host
      await this.pc.setRemoteDescription(new RTCSessionDescription(payload));
      this.remoteFingerprint = extractSdpFingerprint(payload.sdp);
      await this._flushPendingIce();

      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.localFingerprint = extractSdpFingerprint(answer.sdp);
      this.onSignal('answer', { type: answer.type, sdp: answer.sdp });
      await this._maybeEmitSas();
    } else if (signalType === 'answer') {
      // Host nhận Answer → setRemoteDescription → hoàn tất trao đổi SDP
      await this.pc.setRemoteDescription(new RTCSessionDescription(payload));
      this.remoteFingerprint = extractSdpFingerprint(payload.sdp);
      await this._flushPendingIce();
      await this._maybeEmitSas();
    } else if (signalType === 'ice') {
      // Nếu chưa có remoteDescription thì tạm giữ ICE candidate vào hàng đợi
      if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
        try {
          await this.pc.addIceCandidate(new RTCIceCandidate(payload));
        } catch {
          // Ignore stale ICE candidate
        }
      } else {
        this.pendingIce.push(payload);
      }
    }
  }

  async _flushPendingIce() {
    if (!this.pc || !this.pc.remoteDescription) return;
    while (this.pendingIce.length > 0) {
      const cand = this.pendingIce.shift();
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // Ignore stale candidate
      }
    }
  }

  async _maybeEmitSas() {
    if (this.sasComputed || !this.localFingerprint || !this.remoteFingerprint) return;
    this.sasComputed = true;
    const code = await computeSas4Digits(this.localFingerprint, this.remoteFingerprint);
    this.onVerificationCode(code);
  }

  _bindFileChannel(ch) {
    ch.binaryType = 'arraybuffer';
    ch.bufferedAmountLowThreshold = TRANSFER_CONFIG.BUFFERED_LOW_THRESHOLD;
    ch.onopen = () => {
      this._maybeEmitSas();
      this.onFileChannelOpen(ch);
    };
    ch.onmessage = (ev) => this.onFileMessage(ev.data);
    ch.onclose = () => {
      this.onStateChange('disconnected', 'Kênh truyền file đã đóng');
    };
  }

  _bindChatChannel(ch) {
    ch.onopen = () => {
      this._maybeEmitSas();
      this.onChatChannelOpen(ch);
    };
    ch.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        this.onChatMessage(ev.data);
      }
    };
  }

  _scheduleIceRestart() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this._attemptIceRestart();
    }, 2500);
  }

  async _attemptIceRestart() {
    if (!this.pc || !this.isInitiator) return;
    try {
      const offer = await this.pc.createOffer({ iceRestart: true });
      await this.pc.setLocalDescription(offer);
      this.onSignal('offer', { type: offer.type, sdp: offer.sdp });
    } catch {
      // Ignore if peer connection already closed
    }
  }

  _startStatsPolling() {
    clearInterval(this.statsTimer);
    this._pollStatsOnce();
    this.statsTimer = setInterval(() => this._pollStatsOnce(), 2000);
  }

  /**
   * Đọc RTCPeerConnection.getStats() để xác định loại đường truyền thực tế:
   * - host: Mạng LAN / Wi-Fi nội bộ trực tiếp
   * - srflx / prflx: Qua NAT traversal (STUN)
   * - relay: Qua TURN relay server
   */
  async _pollStatsOnce() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      let selectedPair = null;
      const localCandidates = new Map();
      const remoteCandidates = new Map();

      stats.forEach((report) => {
        if (report.type === 'local-candidate') {
          localCandidates.set(report.id, report);
        } else if (report.type === 'remote-candidate') {
          remoteCandidates.set(report.id, report);
        } else if (report.type === 'transport' && report.selectedCandidatePairId) {
          const pair = stats.get(report.selectedCandidatePairId);
          if (pair) selectedPair = pair;
        }
      });

      if (!selectedPair) {
        stats.forEach((report) => {
          if (
            report.type === 'candidate-pair' &&
            (report.nominated || report.state === 'succeeded')
          ) {
            selectedPair = report;
          }
        });
      }

      if (selectedPair) {
        const local = localCandidates.get(selectedPair.localCandidateId);
        const remote = remoteCandidates.get(selectedPair.remoteCandidateId);
        const candidateType = local?.candidateType || remote?.candidateType || 'unknown';
        const protocol = local?.protocol || 'udp';
        const rttMs =
          typeof selectedPair.currentRoundTripTime === 'number'
            ? Math.round(selectedPair.currentRoundTripTime * 1000)
            : null;
        this.onStatsUpdate({ candidateType, protocol, rttMs });
      }
    } catch {
      // Ignore stats failure
    }
  }

  close(notify = true) {
    clearInterval(this.statsTimer);
    clearTimeout(this.reconnectTimer);
    this.pendingIce = [];
    this.localFingerprint = '';
    this.remoteFingerprint = '';
    this.sasComputed = false;

    if (this.fileChannel) {
      try { this.fileChannel.close(); } catch {}
      this.fileChannel = null;
    }
    if (this.chatChannel) {
      try { this.chatChannel.close(); } catch {}
      this.chatChannel = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
    if (notify) {
      this.onStateChange('idle', 'Chưa kết nối');
    }
  }
}
