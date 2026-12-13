# PeerDrop — Truyền File & Chat P2P Trực Tiếp Qua WebRTC

[![Live on Vercel](https://img.shields.io/badge/Live_Demo-Vercel-000000?style=for-the-badge&logo=vercel)](https://peerdrop-p2p.vercel.app)

- 🌐 **Trải nghiệm trực tuyến (Vercel)**: **https://peerdrop-p2p.vercel.app**
  > **Lưu ý khi dùng trên Vercel**: Vercel chỉ host giao diện tĩnh (không hỗ trợ WebSocket server chạy liên tục). Trên link Vercel, bạn dùng chế độ **Không cần Server (Thủ công)** (copy-paste hoặc quét QR gói SDP) hoàn toàn bình thường; hoặc gắn URL Signaling WebSocket (Render/Fly.io) vào `SIGNALING_CONFIG.WS_URL` trong [config/ice.config.js](./config/ice.config.js) (hoặc thêm `?ws=wss://...` vào URL) để dùng phòng 6 ký tự và Radar Wi-Fi.

**PeerDrop** là ứng dụng web P2P tối giản cho phép truyền nhiều file dung lượng lớn (≥ 1GB), chat realtime và gửi nhanh text/link/clipboard trực tiếp giữa 2 thiết bị (Máy tính ↔ Điện thoại hoặc Máy tính ↔ Máy tính) thông qua **WebRTC (`RTCPeerConnection` + `RTCDataChannel`)**.

- **Truyền file hiệu năng cao (4-Lane Parallel WebRTC)**:
  - Chia luồng song song qua **4 `RTCDataChannel` (`peerdrop-files-0..3`)**, chọn lane có `bufferedAmount` thấp nhất để tối đa băng thông và chống nghẽn Head-of-Line.
  - Đọc trước theo khối **1 MB (Slab Read-Ahead)** rồi cắt mảnh **16 KB**, giảm 64 lần overhead `File.slice()`.
  - Tách việc tính **SHA-256** sang **Web Worker** (`client/js/hash.worker.js`), giữ UI mượt 60–120fps ngay cả khi gửi file ≥ 1GB.
  - Giữ màn hình không ngủ (**Wake Lock API**) trong lúc truyền trên điện thoại.
- **Radar thiết bị cùng mạng Wi-Fi (1-Click Nearby Pairing)**: Tự động phát hiện thiết bị đang mở PeerDrop trong cùng dải mạng/IP (băm ẩn danh SHA-256 trên server, không lộ IP) để ghép đôi 1 chạm không cần nhập mã.
- **Giảm độ trễ Signaling**: Bật `TCP_NODELAY` trên socket WebSocket, tắt nén deflate cho gói nhỏ, `iceCandidatePoolSize: 6` và heartbeat 20s.
- **Cài như App trên điện thoại (PWA + Share Target)**: Đầy đủ icon PNG (`192x192`, `512x512`, `apple-touch-icon`), hướng dẫn cài cho iPhone Safari, và hỗ trợ **Android Web Share Target** để bấm *Chia sẻ → PeerDrop* từ bất kỳ ứng dụng nào.

> **Nguyên tắc Zero-Data Relay**: Máy chủ Node.js (`Express` + `ws`) chỉ làm nhiệm vụ Signaling (trao đổi SDP Offer/Answer và ICE candidate để 2 thiết bị tìm thấy nhau). Toàn bộ dữ liệu file và tin nhắn đi **trực tiếp P2P** được mã hóa DTLS, không đi qua và không lưu trên server.

---

## Kiến trúc thư mục

```text
PeerDrop/
├── config/
│   └── ice.config.js          # Cấu hình STUN/TURN & tham số chunk (16KB) / backpressure
├── server/
│   ├── index.js               # Express static + WebSocket Signaling server + Rate limit
│   └── rooms.js               # Quản lý mã phòng 6 ký tự (tối đa 2 peer, TTL 10 phút)
├── client/
│   ├── index.html             # Giao diện 2 màn hình: Ghép đôi & Truyền file/Chat
│   ├── manifest.webmanifest   # Cấu hình cài đặt PWA
│   ├── sw.js                  # Service Worker hỗ trợ offline shell
│   ├── icon.svg               # Biểu tượng ứng dụng
│   ├── css/style.css          # Mobile-first, dark/light mode
│   ├── vendor/qrcode.js       # Bản browser của thư viện qrcode
│   └── js/
│       ├── app.js             # Điều phối UI, QR generate/scan, Toast & PWA
│       ├── webrtc.js          # Vòng đời Offer → Answer → ICE, SAS 4 số, getStats()
│       ├── transfer.js        # Cắt chunk 16KB, backpressure, Pause/Resume/Cancel, FS Access API
│       ├── chat.js            # Chat realtime & Quick Text qua DataChannel riêng (chống XSS)
│       ├── manual.js          # Chế độ không cần server (copy-paste / QR SDP)
│       └── sha256.js          # Streaming SHA-256 O(1) RAM cho file >= 1GB
└── tests/                     # Unit tests & kiểm thử 2 tab trình duyệt
```

---

## 1. Chạy trên máy cá nhân (Local)

Yêu cầu **Node.js 18+**. Chỉ cần một lệnh:

```bash
npm install && npm start
```

Mở trình duyệt tại `http://localhost:3000`.

Chạy bộ unit test (kiểm tra logic phòng, validation signaling, và streaming SHA-256):

```bash
npm test
```

---

## 2. Test trên điện thoại cùng mạng Wi-Fi

Khi chạy `npm start`, terminal tự động hiển thị địa chỉ mạng LAN (ví dụ `http://192.168.1.25:3000`) kèm **mã QR** để bạn quét nhanh bằng điện thoại.

### Lưu ý quan trọng trên điện thoại (LAN HTTP vs HTTPS)
- **WebRTC P2P, tạo phòng, nhập mã 6 ký tự, truyền file & chat**: hoạt động bình thường qua `http://192.168.x.x:3000` trên cùng Wi-Fi.
- **Mở Camera quét QR trên điện thoại** (`html5-qrcode`) và **File System Access API** yêu cầu ngữ cảnh bảo mật (**HTTPS** hoặc `localhost`). Nếu bạn muốn test quét QR trực tiếp bằng camera trên điện thoại, hãy:
  - Dùng tunnel HTTPS nhanh như Cloudflare Tunnel:
    ```bash
    cloudflared tunnel --url http://localhost:3000
    ```
  - Hoặc mở link mời `http://192.168.x.x:3000/?room=XXXXXX` từ ứng dụng Camera mặc định của iPhone/Android (Camera hệ thống quét QR sẽ mở trình duyệt thẳng vào phòng mà không cần web xin quyền camera!).

---

## 3. Hướng dẫn Deploy (Render / Fly.io / VPS)

### Deploy lên Render
1. Đưa mã nguồn lên GitHub.
2. Tạo **Web Service** mới trên Render:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - Render tự cấp HTTPS (`https://...`) và hỗ trợ WebSocket (`wss://...`) sẵn.

### Deploy lên Fly.io
1. Chạy `fly launch` trong thư mục dự án (chọn Node.js, cổng nội bộ `3000`).
2. Deploy bằng `fly deploy`. Fly.io tự cấu hình TLS + WebSocket `/ws`.

### Deploy lên VPS (Ubuntu + Nginx + PM2)
1. Cài Node.js 20+, chạy bằng PM2:
   ```bash
   npm install --omit=dev
   pm2 start server/index.js --name peerdrop
   ```
2. Cấu hình Nginx reverse proxy hỗ trợ WebSocket `/ws` và SSL Certbot:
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

## 4. Hướng dẫn thêm TURN Server (`coturn`)

Mặc định PeerDrop dùng STUN `stun:stun.l.google.com:19302` (đủ cho mạng gia đình, Wi-Fi cùng mạng, phần lớn mạng 4G). Khi gặp **Symmetric NAT** hoặc **Firewall doanh nghiệp**, WebRTC cần TURN server (`relay`).

### Bước 1: Cài `coturn` trên VPS Ubuntu
```bash
sudo apt update && sudo apt install -y coturn
```
Mở `/etc/default/coturn`, đặt `TURNSERVER_ENABLED=1`.

Cấu hình `/etc/turnserver.conf`:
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
Mở firewall cổng `3478/udp`, `3478/tcp`, `5349/tcp` và dải relay UDP (ví dụ `49152:65535/udp`), sau đó `sudo systemctl restart coturn`.

### Bước 2: Khai báo trong `config/ice.config.js`
Mở [config/ice.config.js](./config/ice.config.js) và bỏ comment khối `turn:` rồi điền thông tin máy chủ `coturn` của bạn. Không cần sửa bất kỳ dòng code WebRTC nào khác.
