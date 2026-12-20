# PeerDrop — Truyền File & Chat P2P Trực Tiếp Qua WebRTC

[![Live on Vercel](https://img.shields.io/badge/Live_Demo-Vercel-000000?style=for-the-badge&logo=vercel)](https://peerdrop-p2p.vercel.app)

- **Trải nghiệm trực tuyến ngay (Vercel)**: **https://peerdrop-p2p.vercel.app**
  > Mở link trên điện thoại hoặc máy tính và dùng ngay **mã phòng 6 ký tự / quét QR** mà không cần cài đặt gì thêm. Trên Vercel (hosting tĩnh), PeerDrop tự động sử dụng **Signaling Serverless mã hóa đầu cuối AES-256-GCM qua WSS** (`serverless-signal.js`). Bạn vẫn có thể dùng chế độ **Không cần Server (Thủ công)** hoặc gắn WebSocket server riêng vào `SIGNALING_CONFIG.WS_URL` trong [config/ice.config.js](./config/ice.config.js) (hoặc thêm `?ws=wss://...` vào URL) khi tự host trên Render/Fly.io/VPS.

**PeerDrop** là ứng dụng web P2P cho phép truyền nhiều file/thư mục dung lượng lớn (≥ 1GB), chat realtime và gửi nhanh text/link/clipboard trực tiếp giữa 2 thiết bị (Máy tính ↔ Điện thoại, Điện thoại ↔ Điện thoại, Máy tính ↔ Máy tính) qua **WebRTC (`RTCPeerConnection` + `RTCDataChannel`)**.

---

## Tính năng nổi bật

- **Đường truyền 4-Lane Parallel WebRTC tối ưu tốc độ tối đa**:
  - Phân tải song song qua **4 `RTCDataChannel` (`peerdrop-files-0..3`)**, luôn chọn lane có `bufferedAmount` thấp nhất để chống nghẽn Head-of-Line.
  - **Kích thước mảnh thích ứng 64 KB** (tự động kẹp theo `pc.sctp.maxMessageSize`, giữ 16 KB cho kênh dự phòng Tier-3 Relay) giúp giảm 4× số frame và overhead SCTP/DTLS.
  - **Đọc đĩa gối đầu 4 MB (Double-Buffered Prefetch)**: đọc trước khối 4 MB kế tiếp song song lúc mạng đang truyền.
  - **Cửa sổ bay 8 MB** (`2 MB/lane × 4 lanes`, `bufferedAmountLowThreshold = 1 MB`) kèm vòng lặp backpressure chặt chống tràn bộ đệm SCTP.
  - **Gom mẻ ≤ 1 MB phía máy nhận** trước khi ghi ra đĩa (`File System Access API`) và băm **SHA-256 trên Web Worker** (`client/js/hash.worker.js`, zero-copy transfer), giữ giao diện mượt ở 60–120fps.
  - **Truyền nhiều file/video liên tiếp an toàn tuyệt đối**: đệm mảnh đến sớm (`earlyChunksBySeq`), chờ đủ `totalChunks` trước khi chốt file, xả sạch 4 lane và đồng bộ ACK SHA-256 giữa từng file.
- **Kết nối tự động xuyên mọi mạng (Wi-Fi ↔ 4G/5G, 4G ↔ 4G) — 3 tầng dự phòng**:
  1. **Tầng 1 — P2P trực tiếp (LAN / Multi-STUN)**: Google STUN + Cloudflare STUN (`iceCandidatePoolSize: 8`).
  2. **Tầng 2 — TURN Relay tích hợp sẵn**: Cấu hình sẵn TURN UDP/TCP/TLS (cổng 3478 & 443) và nút **TURN 4G** ngay trên giao diện cho phép nhập Metered/Coturn riêng nếu muốn.
  3. **Tầng 3 — Automatic E2E Encrypted WSS Relay (`relay-bridge.js`)**: Tự động kích hoạt khi 4G/Firewall doanh nghiệp chặn hoàn toàn UDP/TURN, giữ nguyên mã hóa đầu cuối **AES-256-GCM**, cửa sổ pipeline `maxInFlight = 8` và cơ chế ACK/retry đầy đủ.
- **Bảo mật & Toàn vẹn dữ liệu**:
  - Mã hóa **DTLS** mặc định của WebRTC + **AES-256-GCM** cho signaling serverless và kênh dự phòng.
  - Đối chiếu mã xác nhận **SAS 4 chữ số** (Short Authentication String từ DTLS fingerprint) trên cả hai thiết bị chống MITM.
  - Tính và so sánh **SHA-256** theo luồng O(1) RAM ở cả hai phía cho mọi file.
  - Mã phòng 6 ký tự tự hết hạn sau 10 phút, tối đa 2 thiết bị; thoát XSS toàn bộ nội dung chat.
- **Giao diện Aurora Glassmorphism & Mobile-First**:
  - Giao diện sáng **Aurora Glassmorphism** rực rỡ mặc định + chế độ chuyển 1 chạm **Nebula Tối**, hiệu ứng spotlight kính theo con trỏ, tôn trọng `prefers-reduced-motion`.
  - **Tối ưu thao tác trên điện thoại**: mở link trên điện thoại hiển thị ngay phần **Tạo phòng mới / Vào phòng có sẵn / Quét QR Camera** ở trên cùng màn hình để ghép đôi tức thì.
  - **Radar tự tìm & quét thiết bị cùng mạng Wi-Fi (hoạt động cả trên Vercel lẫn Local Node.js)**: tự động phát hiện thiết bị mở PeerDrop trên cùng Wi-Fi (băm ẩn danh IP bằng SHA-256 + mã hóa AES-256-GCM, không lộ IP), có nút **Quét Wi-Fi** thủ công và ghép đôi 1 chạm không cần nhập mã hay quét QR.
  - **Cài như App trên điện thoại (PWA + Share Target + Wake Lock)**: hỗ trợ cài lên màn hình chính iOS/Android, nhận nội dung qua **Android Web Share Target**, giữ màn hình sáng khi đang truyền file lớn.

---

## Kiến trúc thư mục

```text
PeerDrop/
├── config/
│   └── ice.config.js               # Cấu hình Multi-STUN/TURN, chunk 64KB/16KB, slab 4MB & backpressure
├── scripts/
│   └── build-static.js             # Đóng gói bản tĩnh vào dist/ cho Vercel
├── vercel.json                     # Cấu hình deploy static trên Vercel
├── server/
│   ├── index.js                    # Express static + WebSocket Signaling server + Rate limit
│   └── rooms.js                    # Quản lý phòng 6 ký tự (tối đa 2 peer, TTL 10 phút) & Nearby Radar
├── client/
│   ├── index.html                  # Giao diện 2 màn hình: Ghép đôi & Không gian truyền file/Chat
│   ├── manifest.webmanifest        # Cấu hình PWA & Android Web Share Target
│   ├── sw.js                       # Service Worker cache shell offline
│   ├── icon.svg                    # Biểu tượng ứng dụng (kèm icon PNG 192/512/apple-touch-icon)
│   ├── css/style.css               # Aurora Glassmorphism, Nebula Tối, Mobile Instant-Pairing First
│   ├── vendor/qrcode.js            # Bản browser của thư viện qrcode
│   └── js/
│       ├── app.js                  # Điều phối UI, QR generate/scan, Lightbox, Toast, PWA & Spotlight
│       ├── webrtc.js               # Vòng đời Offer → Answer → ICE, SAS 4 số, getStats(), maxMessageSize
│       ├── transfer.js             # Engine 4-lane 64KB, prefetch 4MB, coalesced drain, FS Access API
│       ├── hash.worker.js          # Web Worker tính SHA-256 tách luồng
│       ├── sha256.js               # Streaming SHA-256 O(1) RAM cho file >= 1GB
│       ├── chat.js                 # Chat realtime & Quick Text qua DataChannel riêng (chống XSS)
│       ├── ice-runtime.js          # Hợp nhất cấu hình TURN mặc định & TURN tùy chỉnh (Metered/Manual)
│       ├── relay-bridge.js         # Tier-3 Automatic E2E Encrypted WSS Relay Fallback
│       ├── serverless-signal.js    # Signaling Serverless MQTT-over-WSS mã hóa AES-256-GCM
│       ├── manual.js               # Chế độ không cần server (copy-paste / QR SDP)
│       └── mime.js                 # Suy luận MIME chuẩn cho ảnh/video từ điện thoại
└── tests/                          # 18 unit tests (phòng, signaling, Wi-Fi radar, relay, MIME, SHA-256, multi-file)
```

---

## 1. Chạy trên máy cá nhân (Local)

Yêu cầu **Node.js 18+**. Chỉ cần một lệnh:

```bash
npm install && npm start
```

Mở trình duyệt tại `http://localhost:3000`.

Chạy toàn bộ bộ kiểm thử tự động (**18 unit tests**):

```bash
npm test
```

Đóng gói bản tĩnh `dist/` cho Vercel:

```bash
npm run build
```

---

## 2. Test trên điện thoại cùng mạng Wi-Fi

Khi chạy `npm start`, terminal tự động hiển thị địa chỉ mạng LAN (ví dụ `http://192.168.1.25:3000`) kèm **mã QR** để bạn quét nhanh bằng điện thoại.

### Lưu ý khi dùng mạng LAN HTTP vs HTTPS
- **WebRTC P2P, tạo phòng, nhập mã 6 ký tự, truyền file & chat**: hoạt động bình thường qua `http://192.168.x.x:3000` trên cùng Wi-Fi.
- **Mở Camera quét QR trong web** (`html5-qrcode`) và **File System Access API** yêu cầu ngữ cảnh bảo mật (**HTTPS** hoặc `localhost`). Để dùng camera quét QR trực tiếp trên điện thoại:
  - Dùng thẳng bản HTTPS trên Vercel: **https://peerdrop-p2p.vercel.app**
  - Hoặc tạo tunnel HTTPS cho máy local bằng Cloudflare Tunnel:
    ```bash
    cloudflared tunnel --url http://localhost:3000
    ```
  - Hoặc quét QR bằng ứng dụng Camera mặc định của iPhone/Android để mở thẳng link `/?room=XXXXXX`.

---

## 3. Hướng dẫn Deploy (Vercel / Render / Fly.io / VPS)

### Deploy lên Vercel (nhanh nhất, miễn phí)
1. Kết nối repo GitHub vào Vercel.
2. Vercel tự đọc `vercel.json` (`npm run build` → thư mục `dist/`).
3. Mọi tính năng (tạo mã phòng 6 ký tự, QR code, kết nối 4G/5G ↔ Wi-Fi, truyền file 4-lane, chat) hoạt động ngay nhờ Signaling Serverless mã hóa AES-256-GCM.

### Deploy có WebSocket Signaling riêng (Render / Fly.io / VPS)
- **Render**: Tạo Web Service với Build Command `npm install`, Start Command `npm start`.
- **Fly.io**: Chạy `fly launch` (cổng `3000`) rồi `fly deploy`.
- **VPS (Ubuntu + Nginx + PM2)**:
  ```bash
  npm install --omit=dev
  pm2 start server/index.js --name peerdrop
  ```
  Cấu hình Nginx reverse proxy hỗ trợ WebSocket `/ws` và SSL Certbot:
  ```nginx
  server {
      listen 443 ssl http2;
      server_name peerdrop.yourdomain.com;

      location /ws {
          proxy_pass http://127.0.0.1:3000;
          proxy_http_version 1.1;
          proxy_set_header Upgrade $http_upgrade;
          proxy_set_header Connection "upgrade";
          proxy_set_header Host $host;
      }

      location / {
          proxy_pass http://127.0.0.1:3000;
          proxy_set_header Host $host;
      }
  }
  ```

---

## 4. Tùy chỉnh TURN Server riêng (`coturn` / Metered)

PeerDrop **đã tích hợp sẵn** cụm Multi-STUN, TURN mặc định và cơ chế dự phòng Tier-3 E2E Relay nên người dùng phổ thông không cần cài đặt gì thêm. Nếu bạn muốn băng thông relay tối đa riêng cho doanh nghiệp/cá nhân:

- **Cách nhanh (không cần sửa code)**: Bấm nút **TURN 4G** trên góc trên bên phải ứng dụng để nhập tài khoản **Metered TURN** hoặc thông số **Coturn** thủ công.
- **Cách tự dựng `coturn` trên VPS Ubuntu**:
  1. Cài đặt: `sudo apt update && sudo apt install -y coturn` và đặt `TURNSERVER_ENABLED=1` trong `/etc/default/coturn`.
  2. Cấu hình `/etc/turnserver.conf`:
     ```ini
     listening-port=3478
     tls-listening-port=5349
     fingerprint
     lt-cred-mech
     realm=turn.yourdomain.com
     user=peerdrop:YOUR_STRONG_PASSWORD
     cert=/etc/letsencrypt/live/turn.yourdomain.com/fullchain.pem
     pkey=/etc/letsencrypt/live/turn.yourdomain.com/privkey.pem
     no-multicast-peers
     no-loopback-peers
     ```
  3. Mở cổng `3478/udp`, `3478/tcp`, `5349/tcp` và dải UDP relay (ví dụ `49152:65535/udp`), sau đó `sudo systemctl restart coturn`.
  4. Khai báo vào `ICE_CONFIG.iceServers` trong [config/ice.config.js](./config/ice.config.js) hoặc nhập trực tiếp qua nút **TURN 4G** trên web.
