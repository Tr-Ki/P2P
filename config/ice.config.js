/**
 * PeerDrop — ICE (STUN / TURN) & High-Throughput P2P Transfer Configuration
 *
 * File cấu hình tách riêng để dễ dàng bổ sung TURN server (ví dụ: coturn / Metered TURN)
 * khi cần vượt Symmetric NAT (mạng 4G/5G ↔ Wi-Fi) hoặc Firewall doanh nghiệp mà KHÔNG sửa code logic.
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
    // Để thêm TURN server cố định (coturn / Metered), bỏ comment và điền thông tin máy chủ của bạn:
    // {
    //   urls: [
    //     'turn:turn.yourdomain.com:3478?transport=udp',
    //     'turn:turn.yourdomain.com:3478?transport=tcp',
    //     'turns:turn.yourdomain.com:5349?transport=tcp',
    //   ],
    //   username: 'peerdrop',
    //   credential: 'your-strong-turn-secret',
    // },
  ],
  // Pre-gather ICE candidates sớm để giảm độ trễ bắt tay khi peer vào phòng
  iceCandidatePoolSize: 6,
};

export const TRANSFER_CONFIG = {
  // Kích thước mỗi mảnh gửi qua WebRTC DataChannel: 16 KB (tối ưu cho SCTP MTU)
  CHUNK_SIZE: 16 * 1024,
  // Đọc trước từ ổ đĩa theo khối 1 MB (64 chunks) để giảm 64x overhead File.slice()
  SLAB_SIZE: 1024 * 1024,
  // Số lượng DataChannel song song cho luồng truyền file (multi-lane pipelining)
  DATA_LANES: 4,
  // Ngưỡng trần bộ đệm gửi mỗi lane (backpressure ceiling): 1.5 MB
  MAX_BUFFERED_AMOUNT: 1536 * 1024,
  // Ngưỡng kích hoạt sự kiện bufferedamountlow để giữ ống truyền luôn đầy: 256 KB
  BUFFERED_LOW_THRESHOLD: 256 * 1024,
  // Tiền tố kênh truyền file song song & kênh chat tách biệt
  FILES_CHANNEL_PREFIX: 'peerdrop-files-',
  CHAT_CHANNEL_LABEL: 'peerdrop-chat',
};
