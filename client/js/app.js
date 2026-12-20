import { SIGNALING_CONFIG } from '/config/ice.config.js';
import { PeerChatManager } from './chat.js';
import { loadSavedTurnConfig, saveCustomTurnConfig } from './ice-runtime.js';
import { decodeManualBundle, encodeManualBundle, waitForIceGatheringComplete } from './manual.js';
import { RelayFallbackBridge } from './relay-bridge.js';
import { ServerlessSignalClient } from './serverless-signal.js';
import {
  extractFilesFromDataTransfer,
  FileTransferManager,
  formatBytes,
  formatEta,
} from './transfer.js';
import { PeerDropWebRTC } from './webrtc.js';

const $ = (id) => document.getElementById(id);

// ==================== TOAST, THEME, SPARKLINE & PWA ====================
function showToast(message) {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = String(message);
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3800);
}

function initTheme() {
  const saved = localStorage.getItem('peerdrop_theme_v2') || 'light';
  const apply = (mode) => {
    document.documentElement.setAttribute('data-theme', mode);
    $('themeLabel').textContent = mode === 'dark' ? 'Aurora Sáng' : 'Nebula Tối';
    const meta = document.getElementById('metaThemeColor');
    if (meta) meta.setAttribute('content', mode === 'dark' ? '#0f1b3d' : '#eaf2ff');
  };
  apply(saved);

  $('themeToggleBtn').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    localStorage.setItem('peerdrop_theme_v2', next);
    apply(next);
    drawSparkline();
  });
}

function initGlassSpotlight() {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
  let rafId = 0;
  let activeCard = null;
  let lastX = 0;
  let lastY = 0;

  document.addEventListener(
    'pointermove',
    (e) => {
      const card = e.target?.closest?.('.card, .dropzone');
      if (!card) return;
      activeCard = card;
      lastX = e.clientX;
      lastY = e.clientY;
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (!activeCard) return;
          const rect = activeCard.getBoundingClientRect();
          activeCard.style.setProperty('--mx', `${Math.round(lastX - rect.left)}px`);
          activeCard.style.setProperty('--my', `${Math.round(lastY - rect.top)}px`);
        });
      }
    },
    { passive: true }
  );
}

let deferredPwaPrompt = null;
function initPWA() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone) {
    $('installPwaBtn').classList.add('hidden');
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
    $('installPwaBtn').classList.remove('hidden');
    $('installPwaLabel').textContent = 'Cài App ngay';
  });

  $('installPwaBtn').addEventListener('click', async () => {
    if (deferredPwaPrompt) {
      deferredPwaPrompt.prompt();
      await deferredPwaPrompt.userChoice;
      deferredPwaPrompt = null;
      return;
    }
    $('pwaHelpModal').classList.remove('hidden');
  });

  $('closePwaHelpBtn').addEventListener('click', () => {
    $('pwaHelpModal').classList.add('hidden');
  });
}

const speedHistory = new Array(24).fill(0);
function pushThroughputSample(bps) {
  const mbs = bps / (1024 * 1024);
  speedHistory.push(mbs);
  if (speedHistory.length > 24) speedHistory.shift();
  $('liveSpeedLabel').textContent = `${mbs.toFixed(1)} MB/s`;
  drawSparkline();
}

function drawSparkline() {
  const canvas = $('throughputSparkline');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const maxVal = Math.max(1, ...speedHistory);
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, isDark ? 'rgba(56, 189, 248, 0.36)' : 'rgba(37, 99, 235, 0.28)');
  grad.addColorStop(1, 'rgba(56, 189, 248, 0.0)');

  ctx.beginPath();
  for (let i = 0; i < speedHistory.length; i++) {
    const x = (i / (speedHistory.length - 1)) * w;
    const y = h - 2 - (speedHistory[i] / maxVal) * (h - 4);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = isDark ? '#38bdf8' : '#2563eb';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
}

// ==================== APP STATE ====================
let ws = null;
let wsReconnectTimer = null;
let serverlessClient = null;
let signalingMode = 'ws';
let activeRoomCode = '';
let roomExpiresAt = 0;
let roomCountdownTimer = null;
let manualModeActive = false;
let qrScanner = null;
let pendingSharedText = '';
let pendingNearbyInvite = null;
let urlLinksHandled = false;
const initialParams = new URLSearchParams(location.search);
const initialForceRelay = initialParams.get('forceRelay') === '1';
const initialForceBridge = initialParams.get('forceBridge') === '1';

function detectDeviceType() {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ? 'mobile' : 'desktop';
}

function getDeviceName(fallback) {
  return $('deviceNameInput').value.trim() || fallback;
}

function sendPresenceUpdate(busy = false) {
  const name = getDeviceName(detectDeviceType() === 'mobile' ? 'Điện thoại' : 'Máy tính');
  const deviceType = detectDeviceType();
  if (signalingMode === 'serverless' && serverlessClient) {
    serverlessClient.updatePresence({ name, deviceType, busy }).catch(() => {});
    return;
  }
  if (ws && ws.readyState === 1) {
    ws.send(
      JSON.stringify({
        type: 'set_presence',
        name,
        deviceType,
        discoverable: !busy,
      })
    );
  }
}

function setSignalStatus(state, label) {
  const dot = $('signalDot');
  dot.className = 'dot ' + (state === 'ok' ? 'dot-ok' : state === 'error' ? 'dot-danger' : 'dot-warn');
  $('signalText').textContent = label;
}

function setP2pStatus(state, label) {
  const dot = $('p2pStatusDot');
  dot.className =
    'dot ' +
    (state === 'connected'
      ? 'dot-ok'
      : state === 'disconnected'
        ? 'dot-danger'
        : 'dot-warn');
  $('p2pStatusText').textContent = label;
}

function showConnectedWorkspace(peerName) {
  $('pairingScreen').classList.add('hidden');
  $('connectedScreen').classList.remove('hidden');
  $('remotePeerName').textContent = peerName || 'Thiết bị đối tác';
  sendPresenceUpdate(true);
}

function showPairingScreen() {
  $('connectedScreen').classList.add('hidden');
  $('pairingScreen').classList.remove('hidden');
  $('natWarningBanner').classList.add('hidden');
  $('createInitialBox').classList.remove('hidden');
  $('waitingBox').classList.add('hidden');
  $('sasCodeValue').textContent = '----';
  $('transportStatsPill').textContent = 'Đường truyền: --';
  $('liveSpeedLabel').textContent = '0.0 MB/s';
  speedHistory.fill(0);
  drawSparkline();
  $('transferList').innerHTML = '';
  $('quickTextList').innerHTML = '';
  $('chatMessages').innerHTML =
    '<div style="margin:auto;font-size:12px;color:var(--text-muted);">Chưa có tin nhắn nào.</div>';
  clearInterval(roomCountdownTimer);
  activeRoomCode = '';
  relayBridge.deactivate();
  chatManager.reset();
  sendPresenceUpdate(false);
}

// ==================== MANAGERS (WEBRTC + TRANSFER + CHAT) ====================
const transferManager = new FileTransferManager({
  onTransferUpdate: renderTransferItem,
  onThroughputSample: pushThroughputSample,
  onToast: showToast,
});

const chatManager = new PeerChatManager({
  onChatMessage: appendChatBubble,
  onQuickText: prependQuickTextItem,
  onToast: showToast,
  onStatusChange: (isReady) => {
    const badge = $('chatStatusBadge');
    if (!badge) return;
    badge.classList.toggle('ready', isReady);
    badge.textContent = isReady ? 'Chat P2P Sẵn sàng ✓' : 'Đang mở kênh...';
    if (isReady) {
      document.querySelectorAll('#chatMessages .chat-bubble.pending').forEach((el) => {
        el.classList.remove('pending');
      });
    }
  },
});

chatManager.setFallbackSender((raw) => {
  const lanes = transferManager._getOpenFileLanes();
  if (!lanes.length) return false;
  lanes[0].send(raw);
  return true;
});

function sendSignalingPacket(signalType, payload) {
  if (manualModeActive) return;
  if (signalingMode === 'serverless' && serverlessClient) {
    serverlessClient.sendSignal(signalType, payload).catch(() => {});
  } else if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'signal', signalType, payload }));
  }
}

const relayBridge = new RelayFallbackBridge({
  sendRelaySignal: (payload) => sendSignalingPacket('relay', payload),
  onFileMessage: (data, lane) => transferManager.handleMessage(data, lane),
  onChatMessage: (raw) => chatManager.handleMessage(raw),
  onActivate: (fileCh, chatCh) => {
    transferManager.setChannels([fileCh], { isRelay: true });
    chatManager.setChannel(chatCh);
    $('natWarningBanner')?.classList.add('hidden');
    setP2pStatus('connected', 'Đã kết nối qua E2E Relay (Tự động vượt 4G)');
    $('transportStatsPill').textContent = 'E2E Relay · AES-256-GCM · WSS';
    updateLaneConduitHud(1);
    showToast('Đã tự động kích hoạt đường truyền dự phòng mã hóa đầu cuối cho mạng 4G/Firewall!');
  },
});

const rtc = new PeerDropWebRTC({
  onSignal: sendSignalingPacket,
  onStateChange: (state, label) => {
    if (relayBridge.active && state !== 'connected') return;
    setP2pStatus(state, label);
    if (state === 'reconnecting') {
      showToast(label);
    }
  },
  onIceDiagnostics: ({ host, srflx, relay, hasTurn, iceState, openLanes, chatReady, timedOut }) => {
    const banner = $('natWarningBanner');
    if (!banner) return;
    if ((openLanes > 0 && chatReady) || relayBridge.active) {
      banner.classList.add('hidden');
      return;
    }
    if (timedOut || iceState === 'failed') {
      // Tự động kích hoạt đường truyền dự phòng E2E AES-256 nếu P2P bị nhà mạng 4G/Firewall chặn hoàn toàn
      if (!manualModeActive && (signalingMode === 'serverless' || (ws && ws.readyState === 1))) {
        relayBridge.activate(true);
        return;
      }
      banner.classList.remove('hidden');
      $('natWarningTitle').textContent = hasTurn
        ? 'Đang gặp trễ / lỗi kết nối P2P giữa 2 mạng'
        : 'Chưa nối được P2P trực tiếp giữa 4G ↔ Wi-Fi (Symmetric NAT)';
      $('natWarningDetail').textContent = hasTurn
        ? `Ứng viên ICE: LAN=${host}, STUN=${srflx}, TURN=${relay} (state=${iceState}). Bấm "Thử nối lại ICE" hoặc kiểm tra thông số TURN.`
        : `Ứng viên ICE: LAN=${host}, STUN=${srflx}, TURN=0. Bấm "Thêm TURN 4G" hoặc phát Wi-Fi Hotspot.`;
    }
  },
  onStatsUpdate: ({ candidateType, protocol, rttMs, mbps, openLanes }) => {
    if (relayBridge.active) return;
    const labelMap = {
      host: 'LAN trực tiếp (host)',
      srflx: 'NAT Traversal (srflx)',
      prflx: 'Peer Reflexive (prflx)',
      relay: 'TURN Relay (relay)',
    };
    const pathName = labelMap[candidateType] || candidateType;
    const rttText = rttMs !== null ? ` · ${rttMs}ms` : '';
    const lanesText = openLanes ? ` · ${openLanes} Lanes` : '';
    $('transportStatsPill').textContent = `${pathName} · ${String(protocol).toUpperCase()}${rttText}${lanesText}`;
    updateLaneConduitHud(openLanes || 0);
    if (mbps > 0.05) {
      pushThroughputSample((mbps * 1_000_000) / 8);
    }
  },
  onVerificationCode: (code) => {
    $('sasCodeValue').textContent = code;
  },
  onFileChannelsOpen: (channels, firstTime) => {
    if (relayBridge.active && transferManager.isSending) {
      return;
    }
    if (relayBridge.active) {
      relayBridge.deactivate();
    }
    transferManager.setChannels(channels, {
      maxMessageSize: rtc.getMaxMessageSize(),
      isRelay: false,
    });
    $('natWarningBanner')?.classList.add('hidden');
    setP2pStatus('connected', 'Đã kết nối P2P trực tiếp');
    updateLaneConduitHud(channels.filter((c) => c && c.readyState === 'open').length);
    if (!chatManager.isReady() && transferManager.isReady()) {
      chatManager.onStatusChange(true);
      chatManager.flushPending();
    }
    if (firstTime) {
      showToast('Kênh truyền 4-Lane P2P đã sẵn sàng!');
    }
  },
  onFileMessage: (data) => transferManager.handleMessage(data),
  onChatChannelOpen: (ch) => {
    if (relayBridge.active && transferManager.isSending) return;
    chatManager.setChannel(ch);
    // Nếu vừa mở app từ Web Share Target trên điện thoại, tự điền sẵn vào Quick Text
    if (pendingSharedText) {
      $('quickTextInput').value = pendingSharedText;
      pendingSharedText = '';
    }
  },
  onChatMessage: (raw) => chatManager.handleMessage(raw),
});

// ==================== NEARBY RADAR RENDERER ====================
function renderNearbyPeers(peers) {
  const list = $('nearbyPeersList');
  const hint = $('nearbyHintText');
  list.textContent = '';

  if (!peers || peers.length === 0) {
    hint.textContent =
      'Chưa phát hiện thiết bị khác mở PeerDrop trên cùng mạng Wi-Fi. Bạn vẫn có thể dùng mã 6 ký tự hoặc QR.';
    return;
  }

  hint.textContent = `Tìm thấy ${peers.length} thiết bị cùng mạng — chạm để kết nối P2P ngay lập tức:`;
  for (const p of peers) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nearby-peer-btn';

    const icon = document.createElement('span');
    icon.innerHTML =
      p.deviceType === 'mobile'
        ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" stroke-width="2"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M12 18h.01"/></svg>'
        : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--cyan)" stroke-width="2"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>';

    const name = document.createElement('span');
    name.textContent = p.name;

    const action = document.createElement('span');
    action.style.fontSize = '11px';
    action.style.color = 'var(--cyan)';
    action.textContent = 'Kết nối →';

    btn.append(icon, name, action);
    btn.addEventListener('click', async () => {
      const myName = getDeviceName(detectDeviceType() === 'mobile' ? 'Điện thoại' : 'Máy tính');
      if (signalingMode === 'serverless' && serverlessClient) {
        showToast(`Đang gửi lời mời kết nối tới "${p.name}"...`);
        await serverlessClient.connectNearbyPeer(p.peerId, myName);
        return;
      }
      if (ws && ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: 'nearby_connect',
            targetPeerId: p.peerId,
            name: myName,
          })
        );
      }
    });
    list.appendChild(btn);
  }
}

// ==================== SIGNALING WEBSOCKET ====================
let wsConnectAttempts = 0;

function resolveSignalingWsUrl() {
  const params = new URLSearchParams(location.search);
  const override = params.get('ws')?.trim();
  if (override && (override.startsWith('ws://') || override.startsWith('wss://'))) {
    return override;
  }
  if (SIGNALING_CONFIG?.WS_URL) {
    return SIGNALING_CONFIG.WS_URL;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function handleUrlDeepLinks() {
  if (urlLinksHandled) return;
  urlLinksHandled = true;
  const params = new URLSearchParams(location.search);
  // Hỗ trợ PWA Web Share Target trên Android
  const sUrl = params.get('shared_url') || '';
  const sText = params.get('shared_text') || '';
  const sTitle = params.get('shared_title') || '';
  if (sUrl || sText || sTitle) {
    pendingSharedText = [sTitle, sText, sUrl].filter(Boolean).join(' — ');
  }

  const sharedRoom = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (sharedRoom.length === 6 && !activeRoomCode) {
    $('joinCodeInput').value = sharedRoom;
    history.replaceState({}, '', location.pathname);
    joinRoomWithCode(sharedRoom);
  }
}

async function initServerlessSignaling() {
  signalingMode = 'serverless';
  const hint = $('nearbyHintText');
  if (hint && !$('nearbyPeersList').children.length) {
    hint.textContent =
      'Đang tự động quét thiết bị mở PeerDrop trên cùng mạng Wi-Fi (mã hóa ẩn danh SHA-256)...';
  }

  if (!serverlessClient) {
    serverlessClient = new ServerlessSignalClient({
      onStatusChange: (state, label) => {
        setSignalStatus(state, label);
      },
      onMessage: handleSignalingMessage,
    });
  }

  const ok = await serverlessClient.connect();
  if (ok) {
    handleUrlDeepLinks();
    const myName = getDeviceName(detectDeviceType() === 'mobile' ? 'Điện thoại' : 'Máy tính');
    serverlessClient
      .startNearbyRadar({
        name: myName,
        deviceType: detectDeviceType(),
        busy: !$('connectedScreen').classList.contains('hidden'),
      })
      .catch(() => {});
  }
}

async function triggerNearbyRescan() {
  const btn = $('rescanRadarBtn');
  const hint = $('nearbyHintText');
  if (btn) {
    btn.classList.add('scanning');
    btn.disabled = true;
  }
  if (hint) {
    hint.textContent = 'Đang phát sóng quét các thiết bị PeerDrop trên cùng mạng Wi-Fi...';
  }
  try {
    const myName = getDeviceName(detectDeviceType() === 'mobile' ? 'Điện thoại' : 'Máy tính');
    if (signalingMode === 'serverless' && serverlessClient) {
      await serverlessClient.rescanNearby({
        name: myName,
        deviceType: detectDeviceType(),
        busy: !$('connectedScreen').classList.contains('hidden'),
      });
    } else {
      sendPresenceUpdate(false);
    }
  } finally {
    setTimeout(() => {
      if (btn) {
        btn.classList.remove('scanning');
        btn.disabled = false;
      }
      if (hint && !$('nearbyPeersList').children.length) {
        hint.textContent =
          'Chưa phát hiện thiết bị khác mở PeerDrop trên cùng mạng Wi-Fi. Bấm "Quét Wi-Fi" lại hoặc dùng mã 6 ký tự / QR.';
      }
    }, 900);
  }
}

async function handleSignalingMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'error') {
    showToast(msg.message);
    return;
  }

  if (msg.type === 'nearby_peers') {
    renderNearbyPeers(msg.peers);
    return;
  }

  if (msg.type === 'nearby_invite') {
    pendingNearbyInvite = {
      code: msg.code,
      fromPeerId: msg.fromPeerId,
      fromName: msg.fromName || 'Thiết bị cùng Wi-Fi',
    };
    $('nearbyInviteText').textContent = `"${pendingNearbyInvite.fromName}" muốn kết nối P2P trực tiếp với bạn (phòng ${pendingNearbyInvite.code}).`;
    $('nearbyInviteModal').classList.remove('hidden');
    if (typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(120); } catch {}
    }
    showToast(`Lời mời kết nối từ "${pendingNearbyInvite.fromName}"!`);
    return;
  }

  if (msg.type === 'nearby_invite_delivered') {
    showToast(`"${msg.peerName}" đã nhận lời mời — đang chờ chấp nhận...`);
    return;
  }

  if (msg.type === 'nearby_invite_declined') {
    showToast(`"${msg.peerName}" đã từ chối lời mời kết nối.`);
    if ($('connectedScreen').classList.contains('hidden')) {
      showPairingScreen();
    }
    return;
  }

  if (msg.type === 'room_created') {
    activeRoomCode = msg.code;
    roomExpiresAt = msg.expiresAt;
    $('createInitialBox').classList.add('hidden');
    $('waitingBox').classList.remove('hidden');
    $('roomCodeDisplay').textContent = msg.code;

    const shareUrl = `${location.origin}/?room=${msg.code}`;
    if (window.QRCode?.toCanvas) {
      window.QRCode.toCanvas($('roomQrCanvas'), shareUrl, { width: 176, margin: 1 });
    }
    startRoomCountdown();
    return;
  }

  if (msg.type === 'peer_joined') {
    manualModeActive = false;
    clearInterval(roomCountdownTimer);
    showConnectedWorkspace(msg.peerName);
    if (initialForceBridge) {
      relayBridge.activate(true);
      return;
    }
    rtc.forceRelay = initialForceRelay;
    await rtc.start(true);
    return;
  }

  if (msg.type === 'room_joined') {
    manualModeActive = false;
    activeRoomCode = msg.code;
    showConnectedWorkspace(msg.peerName);
    if (initialForceBridge) {
      relayBridge.activate(true);
      return;
    }
    rtc.forceRelay = initialForceRelay;
    await rtc.start(false);
    return;
  }

  if (msg.type === 'signal') {
    if (msg.signalType === 'relay') {
      relayBridge.handleSignalPayload(msg.payload);
      return;
    }
    await rtc.handleSignal(msg.signalType, msg.payload);
    return;
  }

  if (msg.type === 'room_expired') {
    showToast(msg.message || 'Mã phòng đã hết hạn.');
    if ($('connectedScreen').classList.contains('hidden')) {
      showPairingScreen();
    }
    return;
  }

  if (msg.type === 'peer_left') {
    showToast('Thiết bị bên kia đã rời phòng.');
    rtc.close(true);
    transferManager.reset();
    showPairingScreen();
  }
}

let wsSignalRxChain = Promise.resolve();
function connectSignaling() {
  clearTimeout(wsReconnectTimer);
  const wsUrl = resolveSignalingWsUrl();
  const isVercelStaticOnly =
    location.hostname.endsWith('.vercel.app') &&
    !SIGNALING_CONFIG?.WS_URL &&
    !new URLSearchParams(location.search).get('ws');

  if (isVercelStaticOnly) {
    initServerlessSignaling();
    return;
  }

  signalingMode = 'ws';
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    wsConnectAttempts = 0;
    setSignalStatus('ok', 'Signaling sẵn sàng');
    sendPresenceUpdate();
    handleUrlDeepLinks();
  };

  ws.onclose = () => {
    wsConnectAttempts += 1;
    if (wsConnectAttempts >= 1 && !SIGNALING_CONFIG?.WS_URL && !new URLSearchParams(location.search).get('ws')) {
      initServerlessSignaling();
      return;
    }
    setSignalStatus('error', 'Mất Signaling — đang thử lại...');
    wsReconnectTimer = setTimeout(connectSignaling, 2000);
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    wsSignalRxChain = wsSignalRxChain
      .then(() => handleSignalingMessage(msg))
      .catch(() => {});
  };
}

function startRoomCountdown() {
  clearInterval(roomCountdownTimer);
  const update = () => {
    const remMs = Math.max(0, roomExpiresAt - Date.now());
    const totalSec = Math.ceil(remMs / 1000);
    const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const ss = String(totalSec % 60).padStart(2, '0');
    $('roomTimerText').textContent =
      remMs > 0
        ? `Đang chờ thiết bị thứ 2 kết nối (hết hạn sau ${mm}:${ss})...`
        : 'Mã phòng đã hết hạn.';
    if (remMs <= 0) clearInterval(roomCountdownTimer);
  };
  update();
  roomCountdownTimer = setInterval(update, 1000);
}

async function joinRoomWithCode(rawCode) {
  const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) {
    showToast('Vui lòng nhập đủ 6 ký tự mã phòng.');
    return;
  }
  const peerName = getDeviceName('Thiết bị nhận');
  if (signalingMode === 'serverless' && serverlessClient) {
    await serverlessClient.joinRoom(code, peerName);
    return;
  }
  if (!ws || ws.readyState !== 1) {
    showToast('Signaling chưa sẵn sàng, vui lòng đợi 1 giây.');
    return;
  }
  ws.send(JSON.stringify({ type: 'join_room', code, name: peerName }));
}

// ==================== QR CAMERA SCANNER ====================
async function openQrScanner(onDecoded) {
  if (!window.Html5Qrcode) {
    showToast('Không tải được thư viện quét QR.');
    return;
  }
  $('qrScannerModal').classList.remove('hidden');
  qrScanner = new window.Html5Qrcode('qrReaderMount');
  try {
    await qrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 230, height: 230 } },
      async (decodedText) => {
        await closeQrScanner();
        onDecoded(decodedText);
      },
      () => {}
    );
  } catch {
    showToast('Không mở được camera (hãy cấp quyền camera hoặc dùng HTTPS/localhost).');
    await closeQrScanner();
  }
}

async function closeQrScanner() {
  $('qrScannerModal').classList.add('hidden');
  if (qrScanner) {
    try {
      await qrScanner.stop();
      qrScanner.clear();
    } catch {}
    qrScanner = null;
  }
}

function handleScannedPairingText(decodedText) {
  try {
    const url = new URL(decodedText);
    const room = url.searchParams.get('room');
    if (room) {
      $('joinCodeInput').value = room.toUpperCase();
      joinRoomWithCode(room);
      return;
    }
  } catch {}
  const maybeCode = decodedText.trim().toUpperCase();
  if (/^[A-Z0-9]{6}$/.test(maybeCode)) {
    $('joinCodeInput').value = maybeCode;
    joinRoomWithCode(maybeCode);
  } else {
    showToast('QR không chứa mã phòng PeerDrop hợp lệ.');
  }
}

// ==================== SERVERLESS MANUAL PAIRING ====================
async function handleManualCreateOffer() {
  manualModeActive = true;
  await rtc.start(true);
  await waitForIceGatheringComplete(rtc.pc, 3500);
  const localDesc = rtc.pc.localDescription;
  const bundle = encodeManualBundle({
    type: localDesc.type,
    sdp: localDesc.sdp,
    name: getDeviceName('Host Thủ Công'),
  });
  $('manualOfferOut').value = bundle;
  $('manualOfferOutputWrap').classList.remove('hidden');
  if (window.QRCode?.toCanvas) {
    window.QRCode.toCanvas($('manualOfferQrCanvas'), bundle, { width: 176, margin: 1 }, () => {});
  }
  showToast('Đã tạo gói Offer thủ công (không qua server).');
}

async function handleManualAcceptOffer() {
  try {
    manualModeActive = true;
    const offerPkg = decodeManualBundle($('manualOfferIn').value);
    if (offerPkg.type !== 'offer') throw new Error('Gói dán vào không phải Offer.');

    await rtc.start(false);
    await rtc.handleSignal('offer', { type: offerPkg.type, sdp: offerPkg.sdp });
    await waitForIceGatheringComplete(rtc.pc, 3500);

    const localDesc = rtc.pc.localDescription;
    const answerBundle = encodeManualBundle({
      type: localDesc.type,
      sdp: localDesc.sdp,
      name: getDeviceName('Guest Thủ Công'),
    });
    $('manualAnswerOut').value = answerBundle;
    $('manualAnswerOutputWrap').classList.remove('hidden');
    if (window.QRCode?.toCanvas) {
      window.QRCode.toCanvas($('manualAnswerQrCanvas'), answerBundle, { width: 176, margin: 1 }, () => {});
    }
    showConnectedWorkspace(offerPkg.name || 'Host Thủ Công');
    showToast('Đã tạo Answer — hãy gửi lại cho máy Host.');
  } catch (err) {
    showToast(err?.message || 'Offer không hợp lệ.');
  }
}

async function handleManualApplyAnswer() {
  try {
    const answerPkg = decodeManualBundle($('manualAnswerIn').value);
    if (answerPkg.type !== 'answer') throw new Error('Gói dán vào không phải Answer.');
    await rtc.handleSignal('answer', { type: answerPkg.type, sdp: answerPkg.sdp });
    showConnectedWorkspace(answerPkg.name || 'Guest Thủ Công');
    showToast('Đang hoàn tất kết nối P2P thủ công...');
  } catch (err) {
    showToast(err?.message || 'Answer không hợp lệ.');
  }
}

function updateLaneConduitHud(openLanes) {
  const hud = $('laneConduitHud');
  if (!hud) return;
  const hasActive = Array.from(transferManager.transfers.values()).some((t) => t.status === 'active');
  hud.querySelectorAll('.lane-node').forEach((node, idx) => {
    const isOpen = idx < openLanes;
    node.classList.toggle('active', isOpen);
    node.classList.toggle('streaming', isOpen && hasActive);
  });
}

function openMediaLightbox(tx, mediaUrl) {
  const mount = $('lightboxMediaMount');
  mount.textContent = '';
  const el = document.createElement(tx.mime.startsWith('image/') ? 'img' : 'video');
  el.src = mediaUrl;
  if (tx.mime.startsWith('video/')) {
    el.controls = true;
    el.autoplay = true;
  } else {
    el.alt = tx.name;
  }
  mount.appendChild(el);
  $('lightboxTitle').textContent = tx.baseName || tx.name;
  const dlBtn = $('lightboxDownloadBtn');
  dlBtn.href = mediaUrl;
  dlBtn.download = tx.baseName || tx.name;
  const hashNote = tx.sha256 ? ` · SHA-256: ${tx.sha256.slice(0, 12)}...` : '';
  $('lightboxMetaText').textContent = `${formatBytes(tx.size)} · ${tx.mime}${hashNote}`;
  $('mediaLightboxModal').classList.remove('hidden');
}

function closeMediaLightbox() {
  $('mediaLightboxModal').classList.add('hidden');
  $('lightboxMediaMount').textContent = '';
}

// ==================== UI RENDERERS (XSS-SAFE DOM) ====================
function formatTransferInfoText(tx) {
  const speedText = tx.speedBps > 0 && tx.status === 'active' ? ` · ${formatBytes(tx.speedBps)}/s` : '';
  const etaText = tx.etaSec !== null && tx.status === 'active' ? ` · còn ${formatEta(tx.etaSec)}` : '';
  const statusLabels = {
    queued: 'Đang chờ',
    active: 'Đang truyền',
    paused: 'Tạm dừng',
    done: tx.storageMode === 'fs-access' && tx.direction === 'receive' ? 'Đã ghi ra đĩa' : 'Hoàn tất',
    cancelled: 'Đã hủy',
    error: 'Lỗi truyền',
  };
  return `${formatBytes(tx.transferred)} / ${formatBytes(tx.size)} · ${statusLabels[tx.status] || tx.status}${speedText}${etaText}`;
}

function renderTransferItem(tx) {
  const list = $('transferList');
  let row = document.getElementById(`tx_${tx.id}`);

  // Fast-path: đang truyền liên tục thì chỉ cập nhật text & thanh tiến độ (tránh tạo lại DOM 10 lần/giây)
  if (row && row.dataset.status === tx.status && tx.status === 'active') {
    if (row._pctEl) row._pctEl.textContent = `${tx.pct}%`;
    if (row._fillEl) row._fillEl.style.width = `${tx.pct}%`;
    if (row._infoEl) row._infoEl.textContent = formatTransferInfoText(tx);
    return;
  }

  updateLaneConduitHud(rtc.fileChannels?.filter((c) => c && c.readyState === 'open').length || 0);
  if (!row) {
    row = document.createElement('div');
    row.id = `tx_${tx.id}`;
    row.className = 'transfer-item';
    list.prepend(row);
  }

  row.dataset.status = tx.status;
  row.textContent = '';

  const head = document.createElement('div');
  head.className = 'transfer-head';

  const nameEl = document.createElement('span');
  nameEl.className = 'transfer-name';
  nameEl.textContent = `${tx.direction === 'send' ? '↑ Gửi' : '↓ Nhận'}: ${tx.name}`;

  const pctEl = document.createElement('span');
  pctEl.className = 'mono';
  pctEl.style.fontSize = '12px';
  pctEl.textContent = `${tx.pct}%`;
  row._pctEl = pctEl;

  head.append(nameEl, pctEl);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  fill.className = 'progress-fill' + (tx.status === 'done' ? ' done' : '');
  fill.style.width = `${tx.pct}%`;
  row._fillEl = fill;
  track.appendChild(fill);

  const meta = document.createElement('div');
  meta.className = 'transfer-meta';

  const infoSpan = document.createElement('span');
  infoSpan.className = 'mono';
  infoSpan.textContent = formatTransferInfoText(tx);
  row._infoEl = infoSpan;

  const actions = document.createElement('div');
  actions.className = 'row-gap';

  if (tx.status === 'active' || tx.status === 'queued') {
    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'btn btn-outline btn-sm';
    pauseBtn.textContent = 'Tạm dừng';
    pauseBtn.addEventListener('click', () => transferManager.pauseTransfer(tx.id));
    actions.appendChild(pauseBtn);
  } else if (tx.status === 'paused') {
    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'btn btn-sm';
    resumeBtn.textContent = 'Tiếp tục';
    resumeBtn.addEventListener('click', () => transferManager.resumeTransfer(tx.id));
    actions.appendChild(resumeBtn);
  }

  if (tx.status === 'active' || tx.status === 'queued' || tx.status === 'paused') {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-danger btn-sm';
    cancelBtn.textContent = 'Hủy';
    cancelBtn.addEventListener('click', () => transferManager.cancelTransfer(tx.id));
    actions.appendChild(cancelBtn);
  }

  if (tx.status === 'done' && tx.sha256) {
    const shaBadge = document.createElement('span');
    const isOk = tx.hashMatch !== false;
    shaBadge.className = 'sha-badge mono ' + (isOk ? 'sha-ok' : 'sha-fail');
    const shortHash = `${tx.sha256.slice(0, 8)}...${tx.sha256.slice(-6)}`;
    shaBadge.title = `SHA-256: ${tx.sha256}`;
    shaBadge.textContent =
      tx.hashMatch === true
        ? `SHA-256 Khớp ✓ (${shortHash})`
        : tx.hashMatch === false
          ? `SHA-256 Sai lệch ⚠`
          : `SHA-256: ${shortHash}`;
    actions.appendChild(shaBadge);
  }

  const mediaUrl = tx.downloadUrl || tx.previewUrl;
  const isPreviewableMedia =
    Boolean(mediaUrl) &&
    tx.size < 40 * 1024 * 1024 &&
    (tx.mime.startsWith('image/') || tx.mime.startsWith('video/'));

  if (isPreviewableMedia && tx.status === 'done') {
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'btn btn-outline btn-sm';
    viewBtn.textContent = tx.mime.startsWith('image/') ? 'Xem ảnh' : 'Xem video';
    viewBtn.addEventListener('click', () => openMediaLightbox(tx, mediaUrl));
    actions.appendChild(viewBtn);
  }

  if (tx.status === 'done' && tx.downloadUrl) {
    const dlLink = document.createElement('a');
    dlLink.href = tx.downloadUrl;
    dlLink.download = tx.baseName || tx.name;
    dlLink.className = 'btn btn-accent btn-sm';
    dlLink.style.textDecoration = 'none';
    dlLink.textContent = 'Tải lại';
    actions.appendChild(dlLink);
  }

  meta.append(infoSpan, actions);
  row.append(head, track, meta);

  // Xem trước trực tiếp ảnh/video nhẹ (hoạt động cho cả bên nhận và bên gửi)
  if (tx.status === 'done' && isPreviewableMedia) {
    const box = document.createElement('div');
    box.className = 'media-preview-box';
    const media = document.createElement(tx.mime.startsWith('image/') ? 'img' : 'video');
    media.src = mediaUrl;
    media.className = 'media-preview';
    if (tx.mime.startsWith('video/')) {
      media.controls = true;
    } else {
      media.alt = tx.name;
      media.title = 'Bấm để phóng to toàn màn hình';
      media.addEventListener('click', () => openMediaLightbox(tx, mediaUrl));
    }
    box.appendChild(media);
    row.appendChild(box);
  }
}

function appendSafeTextWithLinks(container, text) {
  const urlRegex = /(https?:\/\/[^\s<>"']+)/g;
  let lastIdx = 0;
  for (const match of text.matchAll(urlRegex)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      container.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
    }
    const a = document.createElement('a');
    a.href = match[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = match[0];
    container.appendChild(a);
    lastIdx = idx + match[0].length;
  }
  if (lastIdx < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function appendChatBubble(msg) {
  const box = $('chatMessages');
  if (box.children.length === 1 && box.children[0].textContent.includes('Chưa có tin nhắn')) {
    box.innerHTML = '';
  }
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble ${msg.self ? 'self' : 'peer'}${msg.pending ? ' pending' : ''}`;
  appendSafeTextWithLinks(bubble, msg.text);
  box.appendChild(bubble);
  box.scrollTop = box.scrollHeight;
}

function syncTurnUiBadge() {
  const cfg = loadSavedTurnConfig();
  const label = $('turnBadgeLabel');
  if (label) {
    label.textContent = cfg ? 'TURN 4G ✓' : 'TURN 4G';
  }
}

function openTurnConfigModal() {
  const cfg = loadSavedTurnConfig() || { mode: 'metered' };
  $('turnModeSelect').value = cfg.mode === 'manual' ? 'manual' : 'metered';
  $('turnMeteredFields').classList.toggle('hidden', $('turnModeSelect').value !== 'metered');
  $('turnManualFields').classList.toggle('hidden', $('turnModeSelect').value !== 'manual');
  $('turnMeteredDomain').value = cfg.domain || '';
  $('turnMeteredKey').value = cfg.apiKey || '';
  $('turnManualUrls').value = cfg.urls || '';
  $('turnManualUser').value = cfg.username || '';
  $('turnManualPass').value = cfg.credential || '';
  $('turnConfigModal').classList.remove('hidden');
}

function prependQuickTextItem(item) {
  const list = $('quickTextList');
  const row = document.createElement('div');
  row.className = 'quick-item';

  const span = document.createElement('span');
  span.className = 'quick-item-text';
  span.textContent = `${item.self ? 'Bạn' : 'Peer'}: ${item.text}`;
  span.title = item.text;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-outline btn-sm';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(item.text);
    showToast('Đã sao chép văn bản.');
  });

  row.append(span, copyBtn);
  list.prepend(row);
}

// ==================== EVENT BINDINGS ====================
function bindEvents() {
  $('deviceNameInput').addEventListener('change', () => sendPresenceUpdate(false));
  $('rescanRadarBtn')?.addEventListener('click', () => {
    void triggerNearbyRescan();
  });
  window.addEventListener('pagehide', () => {
    serverlessClient?.stopNearbyRadar();
  });

  $('tabSignalingMode').addEventListener('click', () => {
    $('tabSignalingMode').classList.add('active');
    $('tabSignalingMode').setAttribute('aria-selected', 'true');
    $('tabManualMode').classList.remove('active');
    $('tabManualMode').setAttribute('aria-selected', 'false');
    $('signalingPanel').classList.remove('hidden');
    $('nearbyRadarSection').classList.remove('hidden');
    $('manualPanel').classList.add('hidden');
  });

  $('tabManualMode').addEventListener('click', () => {
    $('tabManualMode').classList.add('active');
    $('tabManualMode').setAttribute('aria-selected', 'true');
    $('tabSignalingMode').classList.remove('active');
    $('tabSignalingMode').setAttribute('aria-selected', 'false');
    $('manualPanel').classList.remove('hidden');
    $('signalingPanel').classList.add('hidden');
    $('nearbyRadarSection').classList.add('hidden');
  });

  $('createRoomBtn').addEventListener('click', async () => {
    const hostName = getDeviceName('Thiết bị gửi');
    if (signalingMode === 'serverless' && serverlessClient) {
      await serverlessClient.createRoom(hostName);
      return;
    }
    if (!ws || ws.readyState !== 1) {
      showToast('Signaling chưa kết nối.');
      return;
    }
    ws.send(JSON.stringify({ type: 'create_room', name: hostName }));
  });

  $('cancelRoomBtn').addEventListener('click', () => {
    if (signalingMode === 'serverless' && serverlessClient) {
      serverlessClient.leaveRoom().catch(() => {});
    } else if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'leave_room' }));
    }
    showPairingScreen();
  });

  $('copyRoomCodeBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText(activeRoomCode);
    showToast(`Đã sao chép mã phòng ${activeRoomCode}`);
  });

  $('copyRoomLinkBtn').addEventListener('click', async () => {
    const link = `${location.origin}/?room=${activeRoomCode}`;
    await navigator.clipboard.writeText(link);
    showToast('Đã sao chép đường dẫn mời vào phòng.');
  });

  $('joinCodeInput').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });

  $('joinRoomForm').addEventListener('submit', (e) => {
    e.preventDefault();
    joinRoomWithCode($('joinCodeInput').value);
  });

  $('scanQrBtn').addEventListener('click', () => openQrScanner(handleScannedPairingText));
  $('closeQrModalBtn').addEventListener('click', closeQrScanner);
  $('acceptNearbyInviteBtn')?.addEventListener('click', () => {
    const inv = pendingNearbyInvite;
    pendingNearbyInvite = null;
    $('nearbyInviteModal').classList.add('hidden');
    if (inv?.code) {
      $('joinCodeInput').value = inv.code;
      joinRoomWithCode(inv.code);
    }
  });
  $('declineNearbyInviteBtn')?.addEventListener('click', () => {
    const inv = pendingNearbyInvite;
    pendingNearbyInvite = null;
    $('nearbyInviteModal').classList.add('hidden');
    if (inv?.fromPeerId && signalingMode === 'serverless' && serverlessClient) {
      serverlessClient.declineNearbyInvite(inv.fromPeerId, inv.code).catch(() => {});
    }
  });
  $('closeLightboxBtn').addEventListener('click', closeMediaLightbox);
  $('mediaLightboxModal').addEventListener('click', (e) => {
    if (e.target === $('mediaLightboxModal')) closeMediaLightbox();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('mediaLightboxModal').classList.contains('hidden')) {
      closeMediaLightbox();
    }
  });

  $('manualCreateOfferBtn').addEventListener('click', handleManualCreateOffer);
  $('manualAcceptOfferBtn').addEventListener('click', handleManualAcceptOffer);
  $('manualApplyAnswerBtn').addEventListener('click', handleManualApplyAnswer);

  $('copyManualOfferBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('manualOfferOut').value);
    showToast('Đã sao chép SDP Offer.');
  });
  $('copyManualAnswerBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('manualAnswerOut').value);
    showToast('Đã sao chép SDP Answer.');
  });
  $('showManualOfferQrBtn').addEventListener('click', () => {
    $('manualOfferQrBox').classList.toggle('hidden');
  });
  $('showManualAnswerQrBtn').addEventListener('click', () => {
    $('manualAnswerQrBox').classList.toggle('hidden');
  });
  $('scanManualOfferQrBtn').addEventListener('click', () =>
    openQrScanner((txt) => {
      $('manualOfferIn').value = txt;
      showToast('Đã quét SDP Offer.');
    })
  );
  $('scanManualAnswerQrBtn').addEventListener('click', () =>
    openQrScanner((txt) => {
      $('manualAnswerIn').value = txt;
      showToast('Đã quét SDP Answer.');
    })
  );

  $('disconnectBtn').addEventListener('click', () => {
    if (signalingMode === 'serverless' && serverlessClient) {
      serverlessClient.leaveRoom().catch(() => {});
    } else if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'leave_room' }));
    }
    relayBridge.deactivate();
    rtc.close(true);
    transferManager.reset();
    chatManager.reset();
    showPairingScreen();
  });

  const handleIceRestart = async () => {
    showToast('Đang khởi tạo lại đường truyền ICE P2P...');
    await rtc.requestIceRestart();
  };
  $('iceRestartBtn').addEventListener('click', handleIceRestart);
  $('retryIceFromBannerBtn').addEventListener('click', handleIceRestart);

  $('openTurnConfigBtn').addEventListener('click', openTurnConfigModal);
  $('openTurnFromWarnBtn').addEventListener('click', openTurnConfigModal);
  $('closeTurnModalBtn').addEventListener('click', () => $('turnConfigModal').classList.add('hidden'));
  $('turnModeSelect').addEventListener('change', (e) => {
    const mode = e.target.value;
    $('turnMeteredFields').classList.toggle('hidden', mode !== 'metered');
    $('turnManualFields').classList.toggle('hidden', mode !== 'manual');
  });
  $('saveTurnConfigBtn').addEventListener('click', async () => {
    const mode = $('turnModeSelect').value;
    const payload =
      mode === 'metered'
        ? {
            mode: 'metered',
            domain: $('turnMeteredDomain').value.trim(),
            apiKey: $('turnMeteredKey').value.trim(),
          }
        : {
            mode: 'manual',
            urls: $('turnManualUrls').value.trim(),
            username: $('turnManualUser').value.trim(),
            credential: $('turnManualPass').value.trim(),
          };
    saveCustomTurnConfig(payload);
    syncTurnUiBadge();
    $('turnConfigModal').classList.add('hidden');
    showToast('Đã lưu cấu hình TURN! Nếu đang kết nối, hãy bấm "Nối lại P2P".');
  });
  $('clearTurnConfigBtn').addEventListener('click', () => {
    saveCustomTurnConfig(null);
    syncTurnUiBadge();
    $('turnConfigModal').classList.add('hidden');
    showToast('Đã xóa cấu hình TURN tùy chỉnh.');
  });

  $('pickSaveDirBtn').addEventListener('click', async () => {
    if (!window.showDirectoryPicker) {
      showToast('Trình duyệt này chưa hỗ trợ File System Access API — sẽ dùng tải Blob tự động.');
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      transferManager.setSaveDirectoryHandle(handle);
      $('saveDirLabel').textContent = `Đang lưu vào: ${handle.name}`;
      showToast(`File nhận sẽ ghi thẳng ra thư mục "${handle.name}" (không tốn RAM).`);
    } catch {}
  });

  // Dropzone & multi-file / folder pickers
  const dz = $('fileDropzone');
  const picker = $('filePickerInput');
  const folderPicker = $('folderPickerInput');

  dz.addEventListener('click', () => picker.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      picker.click();
    }
  });
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    const items = await extractFilesFromDataTransfer(e.dataTransfer);
    transferManager.enqueueFiles(items);
  });
  picker.addEventListener('change', (e) => {
    transferManager.enqueueFiles(e.target.files);
    e.target.value = '';
  });

  $('pickFolderSendBtn').addEventListener('click', () => folderPicker.click());
  folderPicker.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []).map((f) => ({
      file: f,
      displayName: f.webkitRelativePath || f.name,
    }));
    transferManager.enqueueFiles(files);
    e.target.value = '';
  });

  // Quick text & clipboard
  $('sendQuickTextBtn').addEventListener('click', () => {
    const inp = $('quickTextInput');
    if (chatManager.sendQuickText(inp.value)) inp.value = '';
  });
  $('quickTextInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('sendQuickTextBtn').click();
    }
  });
  $('pasteSendClipboardBtn').addEventListener('click', async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip.trim()) {
        showToast('Clipboard đang trống.');
        return;
      }
      if (chatManager.sendQuickText(clip)) {
        showToast('Đã gửi nội dung Clipboard.');
      }
    } catch {
      showToast('Trình duyệt chưa cấp quyền đọc Clipboard — hãy dán thủ công vào ô.');
    }
  });

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('chatInput');
    if (chatManager.sendChat(inp.value)) {
      inp.value = '';
    }
  });

  // Mobile bottom navigation
  document.querySelectorAll('[data-mob-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-mob-tab');
      document.querySelectorAll('[data-mob-tab]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      if (target === 'files') {
        $('wsFilePanel').scrollIntoView({ behavior: 'smooth' });
      } else if (target === 'chat') {
        $('wsChatPanel').scrollIntoView({ behavior: 'smooth' });
      } else {
        $('wsQuickPanel').scrollIntoView({ behavior: 'smooth' });
      }
    });
  });
}

initTheme();
initGlassSpotlight();
initPWA();
syncTurnUiBadge();
bindEvents();
drawSparkline();
connectSignaling();
