import { Sha256Stream } from './sha256.js';

/**
 * Web Worker tách riêng việc tính SHA-256 cho file lớn (>= 1GB)
 * để luồng giao diện chính và vòng lặp gửi WebRTC luôn mượt ở 60-120fps.
 */
const streams = new Map();

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || !msg.id) return;

  if (msg.cmd === 'init') {
    streams.set(msg.id, new Sha256Stream());
    return;
  }

  if (msg.cmd === 'update') {
    const s = streams.get(msg.id);
    if (s && msg.data) {
      s.update(msg.data);
    }
    return;
  }

  if (msg.cmd === 'digest') {
    const s = streams.get(msg.id);
    const hex = s ? s.hex() : '';
    streams.delete(msg.id);
    self.postMessage({ cmd: 'digest_result', id: msg.id, hex });
    return;
  }

  if (msg.cmd === 'dispose') {
    streams.delete(msg.id);
  }
};
