/**
 * PeerDrop — ICE (STUN / TURN) & P2P Transfer Configuration
 *
 * File cấu hình tách riêng để dễ dàng bổ sung TURN server (ví dụ: coturn)
 * khi cần vượt Symmetric NAT / Firewall doanh nghiệp mà KHÔNG sửa code logic.
 */

export const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    // Để thêm TURN server (coturn), bỏ comment và điền thông tin máy chủ của bạn:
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
  iceCandidatePoolSize: 4,
};

export const TRANSFER_CONFIG = {
  // Kích thước mỗi mảnh cắt file theo yêu cầu: 16 KB
  CHUNK_SIZE: 16 * 1024,
  // Ngưỡng trần bộ đệm gửi (backpressure ceiling): 1 MB
  MAX_BUFFERED_AMOUNT: 1024 * 1024,
  // Ngưỡng kích hoạt sự kiện bufferedamountlow để tiếp tục đẩy chunk: 256 KB
  BUFFERED_LOW_THRESHOLD: 256 * 1024,
  // Tên 2 RTCDataChannel tách biệt (truyền file & chat realtime)
  FILES_CHANNEL_LABEL: 'peerdrop-files',
  CHAT_CHANNEL_LABEL: 'peerdrop-chat',
};
