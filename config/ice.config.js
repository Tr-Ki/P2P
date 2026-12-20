/**
 * PeerDrop — ICE (STUN / TURN) & High-Throughput P2P Transfer Configuration
 *
 * Bao gồm sẵn cụm Multi-STUN (Google + Cloudflare) và TURN Relay mặc định cổng 80/443/3478
 * để kết nối tự động giữa 4G/5G ↔ Wi-Fi hoặc 4G ↔ 4G mà người dùng không cần cài đặt thêm.
 * Người dùng nâng cao vẫn có thể tự thêm Coturn / Metered riêng ở đây hoặc qua nút "TURN 4G" trên web.
 */

export const SIGNALING_CONFIG = {
  // Để trống ('') để dùng WebSocket cùng domain (/ws) khi chạy local, Render, Fly.io hoặc VPS.
  // Khi deploy static lên Vercel, ứng dụng tự động dùng Signaling Serverless mã hóa AES-256-GCM qua WSS.
  WS_URL: '',
};

export const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:turn.evan-brass.net:3478' },
    {
      urls: [
        'turn:turn.evan-brass.net:3478?transport=udp',
        'turn:turn.evan-brass.net:3478?transport=tcp',
        'turns:turn.evan-brass.net:443?transport=tcp',
      ],
      username: 'user',
      credential: 'password',
    },
  ],
  // Pre-gather ICE candidates sớm để giảm độ trễ bắt tay khi peer vào phòng
  iceCandidatePoolSize: 8,
};

export const TRANSFER_CONFIG = {
  // Kích thước mảnh mặc định cho WebRTC DataChannel: 64 KB (tự hạ về 16 KB nếu SCTP maxMessageSize nhỏ hơn)
  CHUNK_SIZE: 64 * 1024,
  MIN_CHUNK_SIZE: 16 * 1024,
  // Kích thước mảnh riêng cho kênh dự phòng Tier-3 E2E WSS Relay (an toàn với giới hạn gói MQTT)
  RELAY_CHUNK_SIZE: 16 * 1024,
  // Đọc trước từ ổ đĩa theo khối 4 MB kết hợp double-buffering (đọc gối đầu song song với mạng)
  SLAB_SIZE: 4 * 1024 * 1024,
  // Số lượng DataChannel song song cho luồng truyền file (multi-lane pipelining)
  DATA_LANES: 4,
  // Ngưỡng trần bộ đệm gửi mỗi lane (backpressure ceiling): 2 MB x 4 lanes = 8 MB cửa sổ bay
  MAX_BUFFERED_AMOUNT: 2 * 1024 * 1024,
  // Ngưỡng kích hoạt sự kiện bufferedamountlow để giữ ống truyền luôn bão hòa: 1 MB
  BUFFERED_LOW_THRESHOLD: 1024 * 1024,
  // Tiền tố kênh truyền file song song & kênh chat tách biệt
  FILES_CHANNEL_PREFIX: 'peerdrop-files-',
  CHAT_CHANNEL_LABEL: 'peerdrop-chat',
};
