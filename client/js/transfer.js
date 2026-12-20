import { TRANSFER_CONFIG } from '/config/ice.config.js';
import { inferMimeFromName } from './mime.js';
import { Sha256Stream } from './sha256.js';

export { inferMimeFromName };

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
 * Helper đọc đệ quy danh sách file khi kéo thả cả thư mục (webkitGetAsEntry)
 */
export async function extractFilesFromDataTransfer(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (!entries.length) {
    return Array.from(dataTransfer?.files || []);
  }

  const collected = [];
  async function walk(entry, prefix = '') {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      // Giữ tên tương đối an toàn (hoặc tên gốc)
      collected.push({ file, displayName: prefix ? `${prefix}/${file.name}` : file.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      while (true) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) {
          await walk(child, prefix ? `${prefix}/${entry.name}` : entry.name);
        }
      }
    }
  }

  for (const entry of entries) {
    await walk(entry, '');
  }
  return collected;
}

/**
 * Giao diện thống nhất cho SHA-256 chạy nền trên Web Worker (fallback main-thread nếu cần)
 */
class WorkerHashBridge {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.fallback = new Map();
    try {
      this.worker = new Worker('/js/hash.worker.js', { type: 'module' });
      this.worker.onmessage = (ev) => {
        const { cmd, id, hex } = ev.data || {};
        if (cmd === 'digest_result' && this.pending.has(id)) {
          const resolve = this.pending.get(id);
          this.pending.delete(id);
          resolve(hex);
        }
      };
      this.worker.onerror = () => {
        this.worker = null;
      };
    } catch {
      this.worker = null;
    }
  }

  init(id) {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'init', id });
    } else {
      this.fallback.set(id, new Sha256Stream());
    }
  }

  update(id, uint8OrBuffer, transferOwnership = false) {
    if (this.worker) {
      if (
        transferOwnership &&
        uint8OrBuffer instanceof Uint8Array &&
        uint8OrBuffer.byteOffset === 0 &&
        uint8OrBuffer.byteLength === uint8OrBuffer.buffer.byteLength
      ) {
        this.worker.postMessage({ cmd: 'update', id, data: uint8OrBuffer }, [uint8OrBuffer.buffer]);
      } else {
        // Tạo bản copy nhẹ để postMessage không làm mất quyền đọc buffer đang gửi qua WebRTC
        const copy = new Uint8Array(uint8OrBuffer);
        this.worker.postMessage({ cmd: 'update', id, data: copy }, [copy.buffer]);
      }
    } else {
      const s = this.fallback.get(id);
      if (s) s.update(uint8OrBuffer);
    }
  }

  async digest(id) {
    if (this.worker) {
      return await new Promise((resolve) => {
        this.pending.set(id, resolve);
        this.worker.postMessage({ cmd: 'digest', id });
      });
    }
    const s = this.fallback.get(id);
    this.fallback.delete(id);
    return s ? s.hex() : '';
  }

  dispose(id) {
    if (this.worker) {
      this.worker.postMessage({ cmd: 'dispose', id });
    }
    this.pending.delete(id);
    this.fallback.delete(id);
  }
}

/**
 * Engine truyền file hiệu năng cao:
 * - Cắt mảnh 16KB từ khối đọc trước 1MB (giảm 64x syscall đọc đĩa)
 * - Phân tải song song lên 4 RTCDataChannel (chọn lane có bufferedAmount thấp nhất)
 * - Điều tiết backpressure không ngắt quãng với bufferedAmountLowThreshold
 * - Tính SHA-256 trên Web Worker tách biệt
 * - Sắp xếp lại mảnh theo chunkIndex & ghi thẳng ra đĩa qua File System Access API
 */
export class FileTransferManager {
  constructor({ onTransferUpdate, onThroughputSample, onToast }) {
    this.onTransferUpdate = onTransferUpdate;
    this.onThroughputSample = onThroughputSample || (() => {});
    this.onToast = onToast;

    /** @type {(RTCDataChannel | null)[]} */
    this.channels = [];
    this.activeChunkSize = TRANSFER_CONFIG.CHUNK_SIZE;
    this.hashBridge = new WorkerHashBridge();
    this.sendQueue = [];
    this.isSending = false;
    this.nextFileSeq = 1;
    /** @type {Map<string, any>} */
    this.transfers = new Map();
    /** @type {Map<number, any>} */
    this.seqToTransfer = new Map();
    /** @type {Map<number, Map<number, Uint8Array>>} */
    this.earlyChunksBySeq = new Map();
    /** @type {Set<number>} */
    this.finishedSeqs = new Set();

    /** @type {FileSystemDirectoryHandle | null} */
    this.saveDirHandle = null;
    this.wakeLock = null;
  }

  setChannels(channels, opts = {}) {
    this.channels = (channels || []).filter(Boolean);
    const minChunk = TRANSFER_CONFIG.MIN_CHUNK_SIZE || 16 * 1024;
    const defaultChunk = TRANSFER_CONFIG.CHUNK_SIZE || 64 * 1024;
    if (opts.isRelay) {
      this.activeChunkSize = TRANSFER_CONFIG.RELAY_CHUNK_SIZE || minChunk;
    } else if (Number.isFinite(opts.maxMessageSize) && opts.maxMessageSize > 64) {
      const safeCap = Math.floor((opts.maxMessageSize - 64) / 1024) * 1024;
      this.activeChunkSize = Math.max(minChunk, Math.min(defaultChunk, safeCap));
    } else {
      this.activeChunkSize = defaultChunk;
    }
    for (const ch of this.channels) {
      ch.bufferedAmountLowThreshold = TRANSFER_CONFIG.BUFFERED_LOW_THRESHOLD;
    }
  }

  setSaveDirectoryHandle(dirHandle) {
    this.saveDirHandle = dirHandle;
  }

  isReady() {
    return this._getOpenFileLanes().length > 0;
  }

  _getOpenFileLanes() {
    const open = this.channels.filter((ch) => ch && ch.readyState === 'open');
    return open.length > 0 ? open : [];
  }

  _sendControl(obj) {
    const open = this._getOpenFileLanes();
    if (open.length > 0) {
      open[0].send(JSON.stringify(obj));
    }
  }

  _emit(transfer) {
    this.onTransferUpdate({ ...transfer });
  }

  async _acquireWakeLock() {
    if (this.wakeLock || !navigator.wakeLock?.request) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
      });
    } catch {
      // Ignore wake lock denial
    }
  }

  _releaseWakeLockIfIdle() {
    const anyActive = Array.from(this.transfers.values()).some(
      (t) => t.status === 'active' || t.status === 'queued'
    );
    if (!anyActive && this.wakeLock) {
      this.wakeLock.release().catch(() => {});
      this.wakeLock = null;
    }
  }

  /**
   * Nhận FileList hoặc mảng { file, displayName }
   */
  enqueueFiles(inputList) {
    if (!this.isReady()) {
      this.onToast(
        'Kênh P2P chưa mở xong (hoặc mạng 4G ↔ Wi-Fi cần TURN Relay). Hãy đợi chấm xanh hoặc bấm "Nối lại P2P".'
      );
      return;
    }
    const rawItems = Array.from(inputList || []);
    if (!rawItems.length) return;

    for (const entry of rawItems) {
      const file = entry.file || entry;
      const displayName = entry.displayName || file.name;
      const id = `tx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const fileSeq = this.nextFileSeq++;
      const mime = inferMimeFromName(displayName, file.type);
      const isPreviewable = (mime.startsWith('image/') || mime.startsWith('video/')) && file.size < 40 * 1024 * 1024;
      const previewUrl = isPreviewable && typeof URL?.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
      const item = {
        id,
        fileSeq,
        direction: 'send',
        file,
        name: displayName,
        size: file.size,
        mime,
        transferred: 0,
        pct: 0,
        speedBps: 0,
        etaSec: null,
        status: 'queued',
        paused: false,
        cancelled: false,
        sha256: null,
        hashMatch: null,
        downloadUrl: null,
        previewUrl,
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
    if (t.ackWaiter) {
      t.ackWaiter();
      t.ackWaiter = null;
    }
    clearTimeout(t.finalizeWatchdog);
    t.finalizeWatchdog = null;
    if (t.fileSeq) {
      this.finishedSeqs.add(t.fileSeq);
      this.seqToTransfer.delete(t.fileSeq);
      this.earlyChunksBySeq.delete(t.fileSeq);
    }
    this._sendControl({ kind: 'file_cancel', id });
    this.hashBridge.dispose(id);
    if (t.writable) {
      t.writable.abort().catch(() => {});
      t.writable = null;
    }
    t.pendingChunks?.clear();
    t.chunks = null;
    this._emit(t);
    this._releaseWakeLockIfIdle();
  }

  async _waitIfPaused(t) {
    if (!t.paused) return;
    await new Promise((resolve) => {
      t.resumeWaiter = resolve;
    });
  }

  /**
   * Chọn lane WebRTC ít tắc nghẽn nhất trong 4 lane; vòng lặp while bảo đảm không bao giờ tràn bộ đệm SCTP.
   */
  async _pickLeastBufferedLaneAndSend(frameBytes, item) {
    while (true) {
      if (item?.cancelled) throw new Error('CANCELLED');
      const lanes = this._getOpenFileLanes();
      if (!lanes.length) throw new Error('DataChannel đã đóng.');

      let best = lanes[0];
      for (let i = 1; i < lanes.length; i++) {
        if (lanes[i].bufferedAmount < best.bufferedAmount) {
          best = lanes[i];
        }
      }

      if (best.bufferedAmount <= TRANSFER_CONFIG.MAX_BUFFERED_AMOUNT) {
        best.send(frameBytes);
        return;
      }

      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          for (const l of lanes) {
            l.removeEventListener('bufferedamountlow', finish);
            l.removeEventListener('close', finish);
          }
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 15);
        for (const l of lanes) {
          l.addEventListener('bufferedamountlow', finish);
          l.addEventListener('close', finish);
        }
      });
    }
  }

  /**
   * Đợi tất cả các lane xả hết bộ đệm gửi trước khi đóng gói file_done / sang file kế tiếp.
   */
  async _drainAllLanes(item, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (!item?.cancelled && Date.now() < deadline) {
      const lanes = this._getOpenFileLanes();
      if (!lanes.length) return;
      const maxBuffered = lanes.reduce((m, l) => Math.max(m, l.bufferedAmount || 0), 0);
      if (maxBuffered === 0) return;

      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          for (const l of lanes) {
            l.removeEventListener('bufferedamountlow', finish);
            l.removeEventListener('close', finish);
          }
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 30);
        for (const l of lanes) {
          l.addEventListener('bufferedamountlow', finish);
          l.addEventListener('close', finish);
        }
      });
    }
  }

  async _waitForReceiverAck(item, timeoutMs = 15000) {
    if (item.cancelled || item.hashMatch !== null || !this.isReady()) return;
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        if (item.ackWaiter === finish) item.ackWaiter = null;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      item.ackWaiter = finish;
    });
  }

  async _processQueue() {
    if (this.isSending || !this.sendQueue.length || !this.isReady()) return;
    this.isSending = true;
    await this._acquireWakeLock();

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

      this.hashBridge.init(item.id);

      this._sendControl({
        kind: 'file_meta',
        id: item.id,
        fileSeq: item.fileSeq,
        name: item.name,
        size: item.size,
        mime: item.mime,
      });

      const chunkSize = this.activeChunkSize || TRANSFER_CONFIG.CHUNK_SIZE;
      const slabSize = TRANSFER_CONFIG.SLAB_SIZE;
      let offset = 0;
      let chunkIndex = 0;
      const startTs = performance.now();
      let lastUiTs = startTs;
      let lastSampleBytes = 0;
      let lastSampleTs = startTs;

      // Double-buffering: đọc trước khối 4 MB kế tiếp song song với lúc 4 lane đang đẩy dữ liệu
      let nextSlabPromise =
        item.size > 0 ? item.file.slice(0, Math.min(slabSize, item.size)).arrayBuffer() : null;

      while (offset < item.size) {
        await this._waitIfPaused(item);
        if (item.cancelled || !this.isReady()) break;

        const slabBuf = await nextSlabPromise;
        const slabBytes = new Uint8Array(slabBuf);
        const nextOffset = offset + slabBytes.length;
        nextSlabPromise =
          nextOffset < item.size
            ? item.file.slice(nextOffset, Math.min(nextOffset + slabSize, item.size)).arrayBuffer()
            : null;

        // Băm SHA-256 nguyên khối 4 MB trong Web Worker song song với luồng gửi WebRTC
        this.hashBridge.update(item.id, slabBytes);

        let slabPos = 0;
        while (slabPos < slabBytes.length) {
          await this._waitIfPaused(item);
          if (item.cancelled || !this.isReady()) break;

          const end = Math.min(slabPos + chunkSize, slabBytes.length);
          const payload = slabBytes.subarray(slabPos, end);

          // Đóng gói frame: [4B fileSeq][4B chunkIndex][payload <= 64KB]
          const frame = new Uint8Array(8 + payload.length);
          const view = new DataView(frame.buffer);
          view.setUint32(0, item.fileSeq, false);
          view.setUint32(4, chunkIndex, false);
          frame.set(payload, 8);

          await this._pickLeastBufferedLaneAndSend(frame, item);

          chunkIndex += 1;
          slabPos = end;
          offset += payload.length;
          item.transferred = offset;

          if ((chunkIndex & 7) === 0 || offset >= item.size) {
            const now = performance.now();
            if (now - lastUiTs >= 100 || offset >= item.size) {
              lastUiTs = now;
              const elapsed = Math.max(0.05, (now - startTs) / 1000);
              const speedBps = offset / elapsed;
              item.speedBps = speedBps;
              item.pct = item.size > 0 ? Math.min(100, Math.round((offset / item.size) * 100)) : 100;
              item.etaSec = speedBps > 0 ? (item.size - offset) / speedBps : null;
              this._emit(item);

              const dt = (now - lastSampleTs) / 1000;
              if (dt >= 0.25) {
                this.onThroughputSample((offset - lastSampleBytes) / dt);
                lastSampleBytes = offset;
                lastSampleTs = now;
              }
            }
          }
        }
      }

      if (!item.cancelled && this.isReady()) {
        await this._drainAllLanes(item);
        const digestHex = await this.hashBridge.digest(item.id);
        item.sha256 = digestHex;
        item.pct = 100;
        item.etaSec = 0;
        item.status = 'done';
        this._sendControl({
          kind: 'file_done',
          id: item.id,
          totalChunks: chunkIndex,
          sha256: digestHex,
        });
        this._emit(item);
        // Đợi bên nhận xác nhận ghi xong & giải phóng RAM trước khi đổ file tiếp theo (tránh tranh chấp đa lane)
        if (this.sendQueue.length > 0) {
          await this._waitForReceiverAck(item, 15000);
        }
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
      this._releaseWakeLockIfIdle();
      void this._processQueue();
    }
  }

  /**
   * Nhận message từ bất kỳ lane nào (JSON control trên lane 0, binary chunk trên lane 0..3)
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

    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : null;

    if (bytes && bytes.byteLength >= 8) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const fileSeq = view.getUint32(0, false);
      const chunkIndex = view.getUint32(4, false);
      const payload = bytes.subarray(8);
      if (this.finishedSeqs.has(fileSeq)) return;

      const item = this.seqToTransfer.get(fileSeq);
      if (!item) {
        // Chunk trên lane phụ đến trước file_meta trên lane 0 → giữ tạm, không bao giờ đánh rơi
        let earlyMap = this.earlyChunksBySeq.get(fileSeq);
        if (!earlyMap) {
          earlyMap = new Map();
          this.earlyChunksBySeq.set(fileSeq, earlyMap);
        }
        earlyMap.set(chunkIndex, payload);
        return;
      }
      if (item.cancelled) return;

      item.pendingChunks.set(chunkIndex, payload);
      this._scheduleDrain(item);
    }
  }

  _scheduleDrain(item) {
    if (item.drainScheduled || item.cancelled) return;
    item.drainScheduled = true;
    item.writeChain = item.writeChain.then(async () => {
      item.drainScheduled = false;
      await this._drainOrderedChunks(item);
    });
  }

  _handleControlMessage(msg) {
    if (msg.kind === 'file_meta') {
      void this._acquireWakeLock();
      const rawName = String(msg.name || 'peerdrop_file');
      const baseName = sanitizeFilename(rawName.split('/').pop());
      const resolvedMime = inferMimeFromName(baseName, msg.mime);
      const item = {
        id: msg.id,
        fileSeq: Number(msg.fileSeq || 0),
        direction: 'receive',
        name: sanitizeFilename(rawName),
        baseName,
        size: Number(msg.size || 0),
        mime: resolvedMime,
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
        expectedChunkIndex: 0,
        pendingChunks: new Map(),
        drainScheduled: false,
        doneMeta: null,
        finalizing: false,
        finalizeWatchdog: null,
        writeChain: Promise.resolve(),
        chunks: this.saveDirHandle ? null : [],
        writable: null,
        startTs: performance.now(),
        lastUiTs: performance.now(),
        lastSampleBytes: 0,
        lastSampleTs: performance.now(),
      };

      this.hashBridge.init(item.id);
      this.transfers.set(item.id, item);
      if (item.fileSeq) {
        this.finishedSeqs.delete(item.fileSeq);
        this.seqToTransfer.set(item.fileSeq, item);
        const earlyMap = this.earlyChunksBySeq.get(item.fileSeq);
        if (earlyMap) {
          for (const [idx, buf] of earlyMap.entries()) {
            item.pendingChunks.set(idx, buf);
          }
          this.earlyChunksBySeq.delete(item.fileSeq);
        }
      }

      if (this.saveDirHandle) {
        item.writeChain = item.writeChain.then(async () => {
          try {
            const fh = await this.saveDirHandle.getFileHandle(baseName, { create: true });
            item.writable = await fh.createWritable();
            item.storageMode = 'fs-access';
          } catch {
            item.storageMode = 'blob';
            item.chunks = [];
          }
        });
      } else if (item.size >= 512 * 1024 * 1024) {
        this.onToast(
          `File "${baseName}" (${formatBytes(item.size)}) khá lớn. Hãy chọn thư mục lưu trực tiếp để tránh tràn RAM.`
        );
      }

      if (item.pendingChunks.size > 0) {
        this._scheduleDrain(item);
      }

      this._emit(item);
      return;
    }

    if (msg.kind === 'file_done') {
      const item = this.transfers.get(msg.id);
      if (!item || item.cancelled) return;
      item.doneMeta = {
        totalChunks: Number.isFinite(Number(msg.totalChunks)) ? Number(msg.totalChunks) : null,
        sha256: msg.sha256 || null,
      };
      item.writeChain = item.writeChain.then(() => this._maybeFinalizeIncoming(item));
      return;
    }

    if (msg.kind === 'file_sha256_ack') {
      const item = this.transfers.get(msg.id);
      if (item) {
        item.hashMatch = Boolean(msg.match);
        if (item.ackWaiter) {
          item.ackWaiter();
          item.ackWaiter = null;
        }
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
        clearTimeout(item.finalizeWatchdog);
        item.finalizeWatchdog = null;
        if (item.fileSeq) {
          this.finishedSeqs.add(item.fileSeq);
          this.seqToTransfer.delete(item.fileSeq);
          this.earlyChunksBySeq.delete(item.fileSeq);
        }
        this.hashBridge.dispose(item.id);
        if (item.writable) {
          item.writable.abort().catch(() => {});
          item.writable = null;
        }
        item.pendingChunks?.clear();
        item.chunks = null;
        this._emit(item);
        this._releaseWakeLockIfIdle();
      }
    }
  }

  /**
   * Ghi tuần tự các chunk đúng thứ tự `expectedChunkIndex`, gộp theo mẻ <= 1MB
   * để giảm tối đa số lần ghi đĩa & IPC sang Web Worker SHA-256.
   */
  async _drainOrderedChunks(item) {
    const MAX_COALESCE_BYTES = 1024 * 1024;
    while (!item.cancelled && item.pendingChunks.has(item.expectedChunkIndex)) {
      const batch = [];
      let batchBytes = 0;

      while (
        !item.cancelled &&
        item.pendingChunks.has(item.expectedChunkIndex) &&
        batchBytes < MAX_COALESCE_BYTES
      ) {
        const payload = item.pendingChunks.get(item.expectedChunkIndex);
        item.pendingChunks.delete(item.expectedChunkIndex);
        item.expectedChunkIndex += 1;
        batch.push(payload);
        batchBytes += payload.byteLength;
      }

      if (!batch.length) break;

      if (item.writable) {
        if (batch.length === 1) {
          this.hashBridge.update(item.id, batch[0]);
          await item.writable.write(batch[0]);
        } else {
          const merged = new Uint8Array(batchBytes);
          let pos = 0;
          for (let i = 0; i < batch.length; i++) {
            merged.set(batch[i], pos);
            pos += batch[i].byteLength;
          }
          this.hashBridge.update(item.id, merged);
          await item.writable.write(merged);
        }
      } else if (item.chunks) {
        if (batch.length === 1) {
          this.hashBridge.update(item.id, batch[0]);
          item.chunks.push(batch[0]);
        } else {
          const hashBuf = new Uint8Array(batchBytes);
          let pos = 0;
          for (let i = 0; i < batch.length; i++) {
            const p = batch[i];
            item.chunks.push(p);
            hashBuf.set(p, pos);
            pos += p.byteLength;
          }
          this.hashBridge.update(item.id, hashBuf, true);
        }
      }

      item.transferred += batchBytes;
      const now = performance.now();
      if (now - item.lastUiTs >= 100 || item.transferred >= item.size) {
        item.lastUiTs = now;
        const elapsed = Math.max(0.05, (now - item.startTs) / 1000);
        const speedBps = item.transferred / elapsed;
        item.speedBps = speedBps;
        item.pct = item.size > 0 ? Math.min(100, Math.round((item.transferred / item.size) * 100)) : 100;
        item.etaSec = speedBps > 0 ? (item.size - item.transferred) / speedBps : null;
        this._emit(item);

        const dt = (now - item.lastSampleTs) / 1000;
        if (dt >= 0.25) {
          this.onThroughputSample((item.transferred - item.lastSampleBytes) / dt);
          item.lastSampleBytes = item.transferred;
          item.lastSampleTs = now;
        }
      }
    }

    if (item.doneMeta && !item.finalizing) {
      await this._maybeFinalizeIncoming(item);
    }
  }

  _scheduleFinalizeWatchdog(item) {
    clearTimeout(item.finalizeWatchdog);
    item.finalizeWatchdog = setTimeout(() => {
      if (item.cancelled || item.finalizing || !item.doneMeta) return;
      item.finalizing = true;
      item.writeChain = item.writeChain.then(() =>
        this._finalizeIncomingFile(item, item.doneMeta.sha256)
      );
    }, 15000);
  }

  async _maybeFinalizeIncoming(item) {
    if (item.cancelled || item.finalizing || !item.doneMeta) return;
    const { totalChunks, sha256 } = item.doneMeta;
    if (totalChunks !== null && item.expectedChunkIndex < totalChunks) {
      this._scheduleFinalizeWatchdog(item);
      return;
    }
    clearTimeout(item.finalizeWatchdog);
    item.finalizeWatchdog = null;
    item.finalizing = true;
    await this._finalizeIncomingFile(item, sha256);
  }

  async _finalizeIncomingFile(item, expectedSha256) {
    if (item.cancelled) return;
    await this._drainOrderedChunks(item);

    const computedSha = await this.hashBridge.digest(item.id);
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
      const a = document.createElement('a');
      a.href = item.downloadUrl;
      a.download = item.baseName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }

    item.status = 'done';
    if (item.fileSeq) {
      this.finishedSeqs.add(item.fileSeq);
      this.seqToTransfer.delete(item.fileSeq);
      this.earlyChunksBySeq.delete(item.fileSeq);
    }

    this._sendControl({
      kind: 'file_sha256_ack',
      id: item.id,
      match: item.hashMatch,
    });

    if (!item.hashMatch) {
      this.onToast(`Cảnh báo: Mã SHA-256 của "${item.baseName}" không khớp!`);
    }
    this._emit(item);
    this._releaseWakeLockIfIdle();
  }

  reset() {
    for (const item of this.transfers.values()) {
      this.hashBridge.dispose(item.id);
      if (item.downloadUrl) URL.revokeObjectURL(item.downloadUrl);
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      if (item.writable) item.writable.abort().catch(() => {});
      clearTimeout(item.finalizeWatchdog);
      if (item.ackWaiter) item.ackWaiter();
      item.pendingChunks?.clear();
    }
    this.transfers.clear();
    this.seqToTransfer.clear();
    this.earlyChunksBySeq.clear();
    this.finishedSeqs.clear();
    this.sendQueue = [];
    this.isSending = false;
    this.channels = [];
    this._releaseWakeLockIfIdle();
  }
}
