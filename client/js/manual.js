/**
 * PeerDrop — Serverless Manual Pairing Mode (Không cần Signaling Server)
 *
 * Cho phép 2 thiết bị kết nối trực tiếp bằng cách copy-paste hoặc quét QR
 * chứa gói SDP Offer / Answer đã gom sẵn ICE candidates.
 */

export function encodeManualBundle(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return 'PD1:' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeManualBundle(raw) {
  const clean = String(raw || '').trim();
  const body = clean.startsWith('PD1:') ? clean.slice(4) : clean;
  const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed.sdp !== 'string' || (parsed.type !== 'offer' && parsed.type !== 'answer')) {
    throw new Error('Chuỗi SDP thủ công không hợp lệ.');
  }
  return parsed;
}

/**
 * Chờ ICE gathering hoàn tất (tối đa timeoutMs) để SDP chứa toàn bộ ICE candidates
 * giúp trao đổi 1 lần duy nhất mà không cần Signaling Server.
 */
export function waitForIceGatheringComplete(pc, timeoutMs = 3500) {
  if (!pc || pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.removeEventListener('icegatheringstatechange', onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}
