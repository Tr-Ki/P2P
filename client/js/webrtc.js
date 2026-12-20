import { ICE_CONFIG, TRANSFER_CONFIG } from '/config/ice.config.js';
import { resolveDynamicIceConfig } from './ice-runtime.js';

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
 * Quản lý vòng đời kết nối WebRTC P2P hiệu năng cao:
 *   Bước 1: Tạo RTCPeerConnection với Multi-STUN + Dynamic TURN (nếu cấu hình)
 *   Bước 2: Host mở 4 RTCDataChannel song song cho File + 1 kênh Chat riêng
 *   Bước 3: Signaling chỉ chuyển SDP Offer/Answer, ICE candidates & ICE restart request
 *   Bước 4: DTLS trực tiếp, SAS 4 chữ số, chẩn đoán Symmetric NAT 4G ↔ Wi-Fi & getStats()
 */
export class PeerDropWebRTC {
  constructor({
    onSignal,
    onStateChange,
    onStatsUpdate,
    onVerificationCode,
    onFileChannelsOpen,
    onFileMessage,
    onChatChannelOpen,
    onChatMessage,
    onIceDiagnostics,
  }) {
    this.onSignal = onSignal;
    this.onStateChange = onStateChange;
    this.onStatsUpdate = onStatsUpdate;
    this.onVerificationCode = onVerificationCode;
    this.onFileChannelsOpen = onFileChannelsOpen;
    this.onFileMessage = onFileMessage;
    this.onChatChannelOpen = onChatChannelOpen;
    this.onChatMessage = onChatMessage;
    this.onIceDiagnostics = onIceDiagnostics || (() => {});
    this.forceRelay = false;

    /** @type {RTCPeerConnection | null} */
    this.pc = null;
    /** @type {(RTCDataChannel | null)[]} */
    this.fileChannels = new Array(TRANSFER_CONFIG.DATA_LANES).fill(null);
    /** @type {RTCDataChannel | null} */
    this.chatChannel = null;

    this.isInitiator = false;
    this.isStarting = false;
    this.pendingSignals = [];
    this.pendingIce = [];
    this.statsTimer = null;
    this.reconnectTimer = null;
    this.iceWatchdogTimer = null;
    this.localFingerprint = '';
    this.remoteFingerprint = '';
    this.sasComputed = false;
    this.fileReadyNotified = false;
    this.chatReadyNotified = false;
    this.lastStatsSnapshot = null;
    this.candidateCounts = { host: 0, srflx: 0, relay: 0 };
    this.hasTurnConfigured = false;
    this.sessionToken = 0;
  }

  /**
   * Khởi tạo RTCPeerConnection.
   * @param {boolean} isInitiator true nếu là Host (tạo Offer), false nếu là Guest (chờ Offer)
   */
  async start(isInitiator) {
    this.close(false);
    const myToken = ++this.sessionToken;
    this.isInitiator = isInitiator;
    this.isStarting = true;
    this.sasComputed = false;
    this.fileReadyNotified = false;
    this.chatReadyNotified = false;
    this.lastStatsSnapshot = null;
    this.candidateCounts = { host: 0, srflx: 0, relay: 0 };
    this.onStateChange('connecting', 'Đang bắt tay WebRTC P2P...');

    // Bước 1: Hợp nhất cấu hình STUN/TURN mặc định + TURN runtime (nếu người dùng đã cấu hình)
    const { iceConfig, hasTurn } = await resolveDynamicIceConfig(ICE_CONFIG, {
      forceRelay: this.forceRelay,
    });
    if (myToken !== this.sessionToken) return;
    this.hasTurnConfigured = hasTurn;

    const pc = new RTCPeerConnection(iceConfig);
    this.pc = pc;

    // Watchdog 9 giây: nếu DataChannel chưa mở qua 4G/Wi-Fi, báo chẩn đoán NAT rõ ràng
    this.iceWatchdogTimer = setTimeout(() => {
      if (myToken !== this.sessionToken || !this.pc) return;
      this._emitDiagnostics(true);
    }, 9000);

    // Bước 2: Lắng nghe ICE candidate cục bộ và gửi qua Signaling
    pc.onicecandidate = (ev) => {
      if (myToken !== this.sessionToken) return;
      if (ev.candidate) {
        const candType = ev.candidate.type || '';
        if (candType === 'host' || candType === 'srflx' || candType === 'relay') {
          this.candidateCounts[candType] += 1;
          this._emitDiagnostics(false);
        }
        this.onSignal('ice', ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (myToken !== this.sessionToken || !this.pc) return;
      const state = this.pc.iceConnectionState;
      this._emitDiagnostics(false);
      if (state === 'disconnected') {
        this.onStateChange('reconnecting', 'Đường truyền tạm gián đoạn — đang thử kết nối lại...');
        this._scheduleIceRestart();
      } else if (state === 'failed') {
        this.onStateChange('reconnecting', 'ICE thất bại — đang thử khởi tạo lại đường truyền...');
        this.requestIceRestart();
      } else if (state === 'connected' || state === 'completed') {
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.iceWatchdogTimer);
        this.onStateChange('connected', 'Đã kết nối P2P trực tiếp');
        this._pollStatsOnce();
      }
    };

    pc.onconnectionstatechange = () => {
      if (myToken !== this.sessionToken || !this.pc) return;
      const state = this.pc.connectionState;
      this._emitDiagnostics(false);
      if (state === 'connected') {
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.iceWatchdogTimer);
        this.onStateChange('connected', 'Đã kết nối P2P trực tiếp');
        this._startStatsPolling();
      } else if (state === 'failed') {
        this.onStateChange('disconnected', 'Mất kết nối P2P (cần ICE Restart / TURN Relay)');
        this._emitDiagnostics(true);
      }
    };

    // Bước 3: Host tạo 4 DataChannel song song cho File + 1 DataChannel riêng cho Chat → tạo Offer
    if (isInitiator) {
      for (let lane = 0; lane < TRANSFER_CONFIG.DATA_LANES; lane++) {
        const ch = pc.createDataChannel(`${TRANSFER_CONFIG.FILES_CHANNEL_PREFIX}${lane}`, {
          ordered: true,
        });
        this.fileChannels[lane] = ch;
        this._bindFileChannel(ch, lane);
      }

      this.chatChannel = pc.createDataChannel(TRANSFER_CONFIG.CHAT_CHANNEL_LABEL, {
        ordered: true,
      });
      this._bindChatChannel(this.chatChannel);

      const offer = await pc.createOffer();
      if (myToken !== this.sessionToken) return;
      await pc.setLocalDescription(offer);
      if (myToken !== this.sessionToken) return;
      this.localFingerprint = extractSdpFingerprint(offer.sdp);
      this.isStarting = false;
      this.onSignal('offer', { type: offer.type, sdp: offer.sdp });
    } else {
      // Guest nhận các DataChannel do Host mở thông qua sự kiện ondatachannel
      pc.ondatachannel = (ev) => {
        if (myToken !== this.sessionToken) return;
        const ch = ev.channel;
        if (ch.label.startsWith(TRANSFER_CONFIG.FILES_CHANNEL_PREFIX)) {
          const lane = Number(ch.label.slice(TRANSFER_CONFIG.FILES_CHANNEL_PREFIX.length));
          if (Number.isInteger(lane) && lane >= 0 && lane < TRANSFER_CONFIG.DATA_LANES) {
            this.fileChannels[lane] = ch;
            this._bindFileChannel(ch, lane);
          }
        } else if (ch.label === TRANSFER_CONFIG.CHAT_CHANNEL_LABEL) {
          this.chatChannel = ch;
          this._bindChatChannel(ch);
        }
      };
      this.isStarting = false;
    }

    // Xả toàn bộ gói signal (offer/answer/ice) đến sớm trong lúc chờ TURN/start()
    while (this.pendingSignals.length > 0 && myToken === this.sessionToken) {
      const queued = this.pendingSignals.shift();
      await this.handleSignal(queued.signalType, queued.payload);
    }
  }

  /**
   * Xử lý thông điệp SDP Offer / Answer / ICE / Restart Request từ peer kia.
   */
  async handleSignal(signalType, payload) {
    if (this.isStarting || (!this.pc && this.sessionToken > 0 && signalType !== 'restart_request')) {
      this.pendingSignals.push({ signalType, payload });
      return;
    }
    if (!this.pc) return;

    if (signalType === 'restart_request') {
      if (this.isInitiator) {
        await this._attemptIceRestart();
      }
      return;
    }

    if (signalType === 'offer') {
      await this.pc.setRemoteDescription(new RTCSessionDescription(payload));
      this.remoteFingerprint = extractSdpFingerprint(payload.sdp);
      await this._flushPendingIce();

      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.localFingerprint = extractSdpFingerprint(answer.sdp);
      this.onSignal('answer', { type: answer.type, sdp: answer.sdp });
      await this._maybeEmitSas();
    } else if (signalType === 'answer') {
      await this.pc.setRemoteDescription(new RTCSessionDescription(payload));
      this.remoteFingerprint = extractSdpFingerprint(payload.sdp);
      await this._flushPendingIce();
      await this._maybeEmitSas();
    } else if (signalType === 'ice') {
      if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
        try {
          if (payload && payload.candidate !== undefined) {
            await this.pc.addIceCandidate(new RTCIceCandidate(payload));
          }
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
        if (cand && cand.candidate !== undefined) {
          await this.pc.addIceCandidate(new RTCIceCandidate(cand));
        }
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

  _hasAnyOpenFileLane() {
    return this.fileChannels.some((c) => c && c.readyState === 'open');
  }

  getMaxMessageSize() {
    const raw = this.pc?.sctp?.maxMessageSize;
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }

  _bindFileChannel(ch, lane) {
    ch.binaryType = 'arraybuffer';
    ch.bufferedAmountLowThreshold = TRANSFER_CONFIG.BUFFERED_LOW_THRESHOLD;

    const handleOpen = () => {
      clearTimeout(this.iceWatchdogTimer);
      this._maybeEmitSas();
      this._emitDiagnostics(false);
      // Mở bất kỳ lane nào (không khóa cứng lane 0) đều kích hoạt sẵn sàng + cập nhật đủ 4 lane
      if (this._hasAnyOpenFileLane()) {
        const firstTime = !this.fileReadyNotified;
        this.fileReadyNotified = true;
        this.onFileChannelsOpen(this.fileChannels, firstTime);
      }
    };

    ch.onopen = handleOpen;
    ch.onmessage = (ev) => {
      // Cho phép fallback nếu tin nhắn chat đi qua file channel trong tình huống đặc biệt
      if (
        typeof ev.data === 'string' &&
        (ev.data.includes('"kind":"chat_msg"') || ev.data.includes('"kind":"quick_text"'))
      ) {
        this.onChatMessage(ev.data);
        return;
      }
      this.onFileMessage(ev.data, lane);
    };
    ch.onclose = () => {
      this._emitDiagnostics(false);
      if (!this._hasAnyOpenFileLane()) {
        this.onStateChange('disconnected', 'Kênh truyền file đã đóng');
      }
    };

    // Spec WebRTC: ev.channel tại thời điểm ondatachannel có thể đã sẵn sàng 'open'
    if (ch.readyState === 'open') {
      handleOpen();
    }
  }

  _bindChatChannel(ch) {
    const handleOpen = () => {
      clearTimeout(this.iceWatchdogTimer);
      this._maybeEmitSas();
      this._emitDiagnostics(false);
      if (!this.chatReadyNotified || ch.readyState === 'open') {
        this.chatReadyNotified = true;
        this.onChatChannelOpen(ch);
      }
    };

    ch.onopen = handleOpen;
    ch.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        this.onChatMessage(ev.data);
      }
    };
    ch.onclose = () => {
      this._emitDiagnostics(false);
    };

    if (ch.readyState === 'open') {
      handleOpen();
    }
  }

  _emitDiagnostics(timedOut) {
    const openLanes = this.fileChannels.filter((c) => c && c.readyState === 'open').length;
    const chatReady = Boolean(this.chatChannel && this.chatChannel.readyState === 'open');
    this.onIceDiagnostics({
      ...this.candidateCounts,
      hasTurn: this.hasTurnConfigured,
      iceState: this.pc?.iceConnectionState || 'new',
      connState: this.pc?.connectionState || 'new',
      openLanes,
      chatReady,
      timedOut: Boolean(timedOut) && openLanes === 0 && !chatReady,
    });
  }

  _scheduleIceRestart() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.requestIceRestart();
    }, 2200);
  }

  async requestIceRestart() {
    if (!this.pc) return;
    if (this.isInitiator) {
      await this._attemptIceRestart();
    } else {
      this.onSignal('restart_request', { reason: 'ice_retry' });
    }
  }

  async _attemptIceRestart() {
    if (!this.pc || !this.isInitiator) return;
    if (this.pc.signalingState !== 'stable') return;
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
    this.statsTimer = setInterval(() => this._pollStatsOnce(), 1500);
  }

  /**
   * Đọc RTCPeerConnection.getStats() để xác định loại đường truyền, RTT và băng thông thực tế.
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

        const now = performance.now();
        const totalBytes =
          (selectedPair.bytesSent || 0) + (selectedPair.bytesReceived || 0);
        let mbps = 0;
        if (this.lastStatsSnapshot) {
          const dt = (now - this.lastStatsSnapshot.ts) / 1000;
          const dBytes = Math.max(0, totalBytes - this.lastStatsSnapshot.totalBytes);
          if (dt > 0.1) {
            mbps = (dBytes * 8) / (dt * 1_000_000);
          }
        }
        this.lastStatsSnapshot = { ts: now, totalBytes };

        const openLanes = this.fileChannels.filter((c) => c && c.readyState === 'open').length;
        this.onStatsUpdate({ candidateType, protocol, rttMs, mbps, openLanes });
      }
    } catch {
      // Ignore stats failure
    }
  }

  close(notify = true) {
    this.sessionToken += 1;
    this.isStarting = false;
    clearInterval(this.statsTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.iceWatchdogTimer);
    this.pendingSignals = [];
    this.pendingIce = [];
    this.localFingerprint = '';
    this.remoteFingerprint = '';
    this.sasComputed = false;
    this.fileReadyNotified = false;
    this.chatReadyNotified = false;
    this.lastStatsSnapshot = null;

    for (let i = 0; i < this.fileChannels.length; i++) {
      const ch = this.fileChannels[i];
      if (ch) {
        try { ch.close(); } catch {}
        this.fileChannels[i] = null;
      }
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
