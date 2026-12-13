import { TRANSFER_CONFIG } from '/config/ice.config.js';
import { Sha256Stream } from './sha256.js';

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 1) return '<1s';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}p ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}g ${m % 60}p`;
}

function sanitizeFilename(name) {
  return String(name || 'peerdrop_file')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .slice(0, 180) || 'peerdrop_file';
}

/**
 * Quản lý truyền nhiều file qua RTCDataChannel (chunk 16KB + backpressure + SHA-256 + streaming disk).
 */
export class FileTransferManager {
  constructor({ onTransferUpdate, onToast }) {
    this.onTransferUpdate = onTransferUpdate;
    this.onToast = onToast;
    /** @type {RTCDataChannel | null} */
    this.channel = null;

    this.sendQueue = [];
    this.isSending = false;
    /** @type {Map<string, any>} */
    this.transfers = new Map();

    // DirectoryHandle (File System Access API) để ghi luồng thẳng ra ổ đĩa với file >= 1GB
    /** @type {FileSystemDirectoryHandle | null} */
    this.saveDirHandle = null;

    // Trạng thái file đang nhận hiện tại (tuần tự trên ordered DataChannel)
    this.currentIncomingId = null;
    this.incomingWriteChain = Promise.resolve();
  }

  setChannel(channel) {
    this.channel = channel;
    if (channel) {
      channel.bufferedAmountLowThreshold = TRANSFER_CONFIG.BUFFERED_LOW_THRESHOLD;
    }
  }

  setSaveDirectoryHandle(dirHandle) {
    this.saveDirHandle = dirHandle;
  }

  isReady() {
    return Boolean(this.channel && this.channel.readyState === 'open');
  }

  _sendControl(obj) {
    if (this.isReady()) {
      this.channel.send(JSON.stringify(obj));
    }
  }

  _emit(transfer) {
    this.onTransferUpdate({ ...transfer });
  }

  enqueueFiles(fileList) {
    if (!this.isReady()) {
      this.onToast('Kênh P2P chưa sẵn sàng để gửi file.');
      return;
    }
    const files = Array.from(fileList || []);
    if (!files.length) return;

    for (const file of files) {
      const id = `tx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const item = {
        id,
        direction: 'send',
        file,
        name: file.name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
        transferred: 0,
        pct: 0,
        speedBps: 0,
        etaSec: null,
        status: 'queued', // queued | active | paused | done | cancelled | error
        paused: false,
        cancelled: false,
        sha256: null,
        hashMatch: null,
        downloadUrl: null,
        storageMode: 'stream',
        resumeWaiter: null,
      };
      this.transfers.set(id, item);
      this.sendQueue.push(item);
      this._emit(item);
    }
    void this._processQueue();
  }

  pauseTransfer(id) {
    const t = this.transfers.get(id);
    if (!t || (t.status !== 'active' && t.status !== 'queued')) return;
    t.paused = true;
    t.status = 'paused';
    this._emit(t);
    this._sendControl({ kind: 'file_pause', id });
  }

  resumeTransfer(id) {
    const t = this.transfers.get(id);
    if (!t || t.status !== 'paused') return;
    t.paused = false;
    t.status = t.direction === 'send' && !this.isSending ? 'queued' : 'active';
    this._emit(t);
    if (t.resumeWaiter) {
      t.resumeWaiter();
      t.resumeWaiter = null;
    }
    this._sendControl({ kind: 'file_resume', id });
  }

  cancelTransfer(id) {
    const t = this.transfers.get(id);
    if (!t || t.status === 'done' || t.status === 'cancelled') return;
    t.cancelled = true;
    t.paused = false;
    t.status = 'cancelled';
    if (t.resumeWaiter) {
      t.resumeWaiter();
      t.resumeWaiter = null;
    }
    this._sendControl({ kind: 'file_cancel', id });
    if (t.writable) {
      t.writable.abort().catch(() => {});
      t.writable = null;
    }
    t.chunks = null;
    if (this.currentIncomingId === id) {
      this.currentIncomingId = null;
    }
    this._emit(t);
  }

  async _waitIfPaused(t) {
    if (!t.paused) return;
    await new Promise((resolve) => {
      t.resumeWaiter = resolve;
    });
  }

  /**
   * Đợi xả bộ đệm WebRTC khi bufferedAmount vượt ngưỡng MAX_BUFFERED_AMOUNT (1MB)
   */
  async _sendBinaryWithBackpressure(buf) {
    if (!this.isReady()) throw new Error('DataChannel đã đóng.');
    const ch = this.channel;
    if (ch.bufferedAmount > TRANSFER_CONFIG.MAX_BUFFERED_AMOUNT) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          ch.removeEventListener('bufferedamountlow', onLow);
          ch.removeEventListener('close', onLow);
          clearTimeout(fallbackTimer);
          resolve();
        };
        const onLow = () => finish();
        const fallbackTimer = setTimeout(finish, 80);
        ch.addEventListener('bufferedamountlow', onLow);
        ch.addEventListener('close', onLow);
      });
    }
    if (!this.isReady()) throw new Error('DataChannel đã đóng.');
    ch.send(buf);
  }

  async _processQueue() {
    if (this.isSending || !this.sendQueue.length || !this.isReady()) return;
    this.isSending = true;

    const item = this.sendQueue.shift();
    if (!item || item.cancelled) {
      this.isSending = false;
      void this._processQueue();
      return;
    }

    try {
      await this._waitIfPaused(item);
      if (item.cancelled) throw new Error('CANCELLED');

      item.status = 'active';
      this._emit(item);

      this._sendControl({
        kind: 'file_meta',
        id: item.id,
        name: item.name,
        size: item.size,
        mime: item.mime,
      });

      const hasher = new Sha256Stream();
      const chunkSize = TRANSFER_CONFIG.CHUNK_SIZE;
      let offset = 0;
      const startTs = performance.now();
      let lastUiTs = startTs;

      while (offset < item.size) {
        await this._waitIfPaused(item);
        if (item.cancelled || !this.isReady()) break;

        const slice = item.file.slice(offset, offset + chunkSize);
        const buf = await slice.arrayBuffer();
        hasher.update(buf);

        await this._sendBinaryWithBackpressure(buf);
        offset += buf.byteLength;
        item.transferred = offset;

        const now = performance.now();
        if (now - lastUiTs >= 100 || offset >= item.size) {
          lastUiTs = now;
          const elapsed = Math.max(0.05, (now - startTs) / 1000);
          const speedBps = offset / elapsed;
          item.speedBps = speedBps;
          item.pct = item.size > 0 ? Math.min(100, Math.round((offset / item.size) * 100)) : 100;
          item.etaSec = speedBps > 0 ? (item.size - offset) / speedBps : null;
          this._emit(item);
        }
      }

      if (!item.cancelled && this.isReady()) {
        const digestHex = hasher.hex();
        item.sha256 = digestHex;
        item.pct = 100;
        item.etaSec = 0;
        item.status = 'done';
        this._sendControl({
          kind: 'file_done',
          id: item.id,
          sha256: digestHex,
        });
        this._emit(item);
      } else if (item.cancelled) {
        item.status = 'cancelled';
        this._emit(item);
      } else {
        item.status = 'error';
        this._emit(item);
      }
    } catch (err) {
      if (err?.message !== 'CANCELLED') {
        item.status = 'error';
        this._emit(item);
      }
    } finally {
      this.isSending = false;
      void this._processQueue();
    }
  }

  /**
   * Xử lý dữ liệu đến trên DataChannel file (JSON control hoặc ArrayBuffer chunk)
   */
  handleMessage(data) {
    if (typeof data === 'string') {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      this._handleControlMessage(msg);
      return;
    }

    if (data instanceof ArrayBuffer) {
      const id = this.currentIncomingId;
      if (!id) return;
      this.incomingWriteChain = this.incomingWriteChain.then(() =>
        this._appendIncomingChunk(id, data)
      );
    }
  }

  _handleControlMessage(msg) {
    if (msg.kind === 'file_meta') {
      const safeName = sanitizeFilename(msg.name);
      const item = {
        id: msg.id,
        direction: 'receive',
        name: safeName,
        size: Number(msg.size || 0),
        mime: msg.mime || 'application/octet-stream',
        transferred: 0,
        pct: 0,
        speedBps: 0,
        etaSec: null,
        status: 'active',
        paused: false,
        cancelled: false,
        sha256: null,
        expectedSha256: null,
        hashMatch: null,
        downloadUrl: null,
        storageMode: this.saveDirHandle ? 'fs-access' : 'blob',
        hasher: new Sha256Stream(),
        chunks: this.saveDirHandle ? null : [],
        writable: null,
        startTs: performance.now(),
        lastUiTs: performance.now(),
      };

      this.transfers.set(item.id, item);
      this.currentIncomingId = item.id;

      if (this.saveDirHandle) {
        this.incomingWriteChain = this.incomingWriteChain.then(async () => {
          try {
            const fh = await this.saveDirHandle.getFileHandle(safeName, { create: true });
            item.writable = await fh.createWritable();
            item.storageMode = 'fs-access';
          } catch {
            // Fallback sang Blob nếu người dùng thu hồi quyền hoặc trình duyệt từ chối
            item.storageMode = 'blob';
            item.chunks = [];
          }
        });
      } else if (item.size >= 512 * 1024 * 1024) {
        this.onToast(
          `File "${safeName}" (${formatBytes(item.size)}) khá lớn. Hãy chọn thư mục lưu trực tiếp để tránh tràn RAM.`
        );
      }

      this._emit(item);
      return;
    }

    if (msg.kind === 'file_done') {
      const item = this.transfers.get(msg.id);
      if (!item) return;
      this.incomingWriteChain = this.incomingWriteChain.then(() =>
        this._finalizeIncomingFile(item, msg.sha256)
      );
      return;
    }

    if (msg.kind === 'file_sha256_ack') {
      const item = this.transfers.get(msg.id);
      if (item) {
        item.hashMatch = Boolean(msg.match);
        this._emit(item);
      }
      return;
    }

    if (msg.kind === 'file_pause') {
      const item = this.transfers.get(msg.id);
      if (item && item.status === 'active') {
        item.paused = true;
        item.status = 'paused';
        this._emit(item);
      }
      return;
    }

    if (msg.kind === 'file_resume') {
      const item = this.transfers.get(msg.id);
      if (item && item.status === 'paused') {
        item.paused = false;
        item.status = 'active';
        if (item.resumeWaiter) {
          item.resumeWaiter();
          item.resumeWaiter = null;
        }
        this._emit(item);
      }
      return;
    }

    if (msg.kind === 'file_cancel') {
      const item = this.transfers.get(msg.id);
      if (item && item.status !== 'done' && item.status !== 'cancelled') {
        item.cancelled = true;
        item.status = 'cancelled';
        if (item.writable) {
          item.writable.abort().catch(() => {});
          item.writable = null;
        }
        item.chunks = null;
        if (this.currentIncomingId === msg.id) {
          this.currentIncomingId = null;
        }
        this._emit(item);
      }
    }
  }

  async _appendIncomingChunk(id, buf) {
    const item = this.transfers.get(id);
    if (!item || item.cancelled) return;

    item.hasher.update(buf);

    if (item.writable) {
      await item.writable.write(buf);
    } else if (item.chunks) {
      item.chunks.push(buf);
    }

    item.transferred += buf.byteLength;
    const now = performance.now();
    if (now - item.lastUiTs >= 100 || item.transferred >= item.size) {
      item.lastUiTs = now;
      const elapsed = Math.max(0.05, (now - item.startTs) / 1000);
      const speedBps = item.transferred / elapsed;
      item.speedBps = speedBps;
      item.pct = item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : 100;
      item.etaSec = speedBps > 0 ? (item.size - item.transferred) / speedBps : null;
      this._emit(item);
    }
  }

  async _finalizeIncomingFile(item, expectedSha256) {
    if (item.cancelled) return;

    const computedSha = item.hasher.hex();
    item.sha256 = computedSha;
    item.expectedSha256 = expectedSha256 || null;
    item.hashMatch = expectedSha256 ? computedSha === expectedSha256 : true;
    item.pct = 100;
    item.etaSec = 0;

    if (item.writable) {
      await item.writable.close();
      item.writable = null;
    } else if (item.chunks) {
      const blob = new Blob(item.chunks, { type: item.mime });
      item.chunks = null;
      item.downloadUrl = URL.createObjectURL(blob);
      // Tự động lưu về máy nếu kích thước bình thường
      const a = document.createElement('a');
      a.href = item.downloadUrl;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }

    item.status = 'done';
    if (this.currentIncomingId === item.id) {
      this.currentIncomingId = null;
    }

    this._sendControl({
      kind: 'file_sha256_ack',
      id: item.id,
      match: item.hashMatch,
    });

    if (!item.hashMatch) {
      this.onToast(`Cảnh báo: Mã SHA-256 của "${item.name}" không khớp!`);
    }
    this._emit(item);
  }

  reset() {
    for (const item of this.transfers.values()) {
      if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
      if (item.writable) item.writable.abort().catch(() => {});
    }
    this.transfers.clear();
    this.sendQueue = [];
    this.isSending = false;
    this.currentIncomingId = null;
    this.channel = null;
  }
}
