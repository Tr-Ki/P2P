import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.cwd());

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '/config/ice.config.js') {
      return {
        url: pathToFileURL(path.join(ROOT, 'config', 'ice.config.js')).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

// Minimal DOM shims for Blob download anchor in Node test environment
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    createElement: () => ({ click() {}, set href(v) {}, set download(v) {} }),
    body: { appendChild() {}, removeChild() {} },
  };
}
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
}

const { FileTransferManager } = await import('../client/js/transfer.js');

function makeMockFile(name, bytes, type = '') {
  return new File([bytes], name, { type });
}

class MockLanePair {
  constructor(delayMs = 0) {
    this.delayMs = delayMs;
    this.a = this._makeEnd('a');
    this.b = this._makeEnd('b');
    this.a._peer = this.b;
    this.b._peer = this.a;
  }

  _makeEnd(side) {
    const listeners = new Map();
    const delayMs = this.delayMs;
    const end = {
      side,
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 256 * 1024,
      onmessage: null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      _emit(type) {
        for (const fn of listeners.get(type) || []) fn({ type, target: end });
      },
      send(data) {
        const size = typeof data === 'string' ? data.length : data.byteLength;
        const copy =
          typeof data === 'string'
            ? data
            : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        end.bufferedAmount += size;
        setTimeout(() => {
          const prev = end.bufferedAmount;
          end.bufferedAmount = Math.max(0, prev - size);
          if (
            (prev > end.bufferedAmountLowThreshold && end.bufferedAmount <= end.bufferedAmountLowThreshold) ||
            (end.bufferedAmount === 0 && prev > 0)
          ) {
            end._emit('bufferedamountlow');
          }
          if (end._peer.onmessage) {
            end._peer.onmessage({ data: copy });
          }
        }, delayMs);
      },
    };
    return end;
  }
}

test('FileTransferManager transfers multiple files sequentially across 4 staggered lanes with 100% SHA-256 match', async () => {
  // Lane 0 deliberately slower than Lanes 1/2/3 to stress out-of-order multi-lane delivery
  const pairs = [
    new MockLanePair(15),
    new MockLanePair(2),
    new MockLanePair(3),
    new MockLanePair(5),
  ];

  const senderUpdates = new Map();
  const receiverUpdates = new Map();

  const sender = new FileTransferManager({
    onTransferUpdate: (t) => senderUpdates.set(t.id, t),
    onToast: () => {},
  });
  const receiver = new FileTransferManager({
    onTransferUpdate: (t) => receiverUpdates.set(t.id, t),
    onToast: () => {},
  });

  for (const p of pairs) {
    p.a.onmessage = (ev) => sender.handleMessage(ev.data);
    p.b.onmessage = (ev) => receiver.handleMessage(ev.data);
  }
  sender.setChannels(pairs.map((p) => p.a));
  receiver.setChannels(pairs.map((p) => p.b));

  const buf1 = crypto.randomBytes(64 * 1024 + 123);
  const buf2 = crypto.randomBytes(48 * 1024 + 77);
  const buf3 = crypto.randomBytes(32 * 1024 + 19);

  const expectedHashes = [buf1, buf2, buf3].map((b) =>
    crypto.createHash('sha256').update(b).digest('hex')
  );

  sender.enqueueFiles([
    makeMockFile('video_1.mp4', buf1, 'video/mp4'),
    makeMockFile('IMG_2.jpg', buf2, 'image/jpeg'),
    makeMockFile('video_3.mp4', buf3, 'video/mp4'),
  ]);

  // Wait until receiver finishes all 3 files
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const doneRx = Array.from(receiverUpdates.values()).filter((t) => t.status === 'done');
    const ackedTx = Array.from(senderUpdates.values()).filter((t) => t.hashMatch === true);
    if (doneRx.length === 3 && ackedTx.length === 3) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const rxList = Array.from(receiverUpdates.values()).sort((a, b) => a.fileSeq - b.fileSeq);
  assert.equal(rxList.length, 3);
  assert.deepEqual(
    rxList.map((t) => t.name),
    ['video_1.mp4', 'IMG_2.jpg', 'video_3.mp4']
  );
  assert.deepEqual(
    rxList.map((t) => t.transferred),
    [buf1.byteLength, buf2.byteLength, buf3.byteLength]
  );
  assert.deepEqual(
    rxList.map((t) => t.hashMatch),
    [true, true, true]
  );
  assert.deepEqual(
    rxList.map((t) => t.sha256),
    expectedHashes
  );

  sender.reset();
  receiver.reset();
});

test('Receiver buffers chunks arriving before file_meta and waits for trailing chunks arriving after file_done', async () => {
  const receiverUpdates = new Map();
  const receiver = new FileTransferManager({
    onTransferUpdate: (t) => receiverUpdates.set(t.id, t),
    onToast: () => {},
  });

  const payload0 = crypto.randomBytes(16 * 1024);
  const payload1 = crypto.randomBytes(16 * 1024);
  const payload2 = crypto.randomBytes(4096);
  const fullBuf = Buffer.concat([payload0, payload1, payload2]);
  const expectedSha = crypto.createHash('sha256').update(fullBuf).digest('hex');

  const packFrame = (fileSeq, chunkIndex, payload) => {
    const frame = new Uint8Array(8 + payload.length);
    const view = new DataView(frame.buffer);
    view.setUint32(0, fileSeq, false);
    view.setUint32(4, chunkIndex, false);
    frame.set(payload, 8);
    return frame.buffer;
  };

  // 1. Chunk 0 and Chunk 1 arrive BEFORE file_meta!
  receiver.handleMessage(packFrame(2, 0, payload0));
  receiver.handleMessage(packFrame(2, 1, payload1));

  // 2. file_meta arrives later on Lane 0
  receiver.handleMessage(
    JSON.stringify({
      kind: 'file_meta',
      id: 'tx_ooo_test',
      fileSeq: 2,
      name: 'IMG_late_meta.jpg',
      size: fullBuf.byteLength,
      mime: 'image/jpeg',
    })
  );

  // 3. file_done arrives BEFORE Chunk 2!
  receiver.handleMessage(
    JSON.stringify({
      kind: 'file_done',
      id: 'tx_ooo_test',
      totalChunks: 3,
      sha256: expectedSha,
    })
  );

  await new Promise((r) => setTimeout(r, 30));
  // Must NOT have finalized prematurely yet!
  assert.notEqual(receiverUpdates.get('tx_ooo_test')?.status, 'done');

  // 4. Final trailing Chunk 2 arrives on another lane
  receiver.handleMessage(packFrame(2, 2, payload2));

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && receiverUpdates.get('tx_ooo_test')?.status !== 'done') {
    await new Promise((r) => setTimeout(r, 15));
  }

  const finalItem = receiverUpdates.get('tx_ooo_test');
  assert.equal(finalItem.status, 'done');
  assert.equal(finalItem.transferred, fullBuf.byteLength);
  assert.equal(finalItem.hashMatch, true);
  assert.equal(finalItem.sha256, expectedSha);

  receiver.reset();
});

test('FileTransferManager adapts chunk size safely for WebRTC SCTP vs Tier-3 Relay and handles >4MB multi-slab prefetch', async () => {
  const mgr = new FileTransferManager({ onTransferUpdate: () => {}, onToast: () => {} });
  const dummy = { readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0 };

  mgr.setChannels([dummy], { isRelay: true });
  assert.equal(mgr.activeChunkSize, 16 * 1024);

  mgr.setChannels([dummy], { maxMessageSize: 262144, isRelay: false });
  assert.equal(mgr.activeChunkSize, 64 * 1024);

  mgr.setChannels([dummy], { maxMessageSize: 32768, isRelay: false });
  assert.equal(mgr.activeChunkSize, 31 * 1024);

  mgr.reset();

  // Multi-slab (>4MB) prefetch transfer verification
  const pairs = Array.from({ length: 4 }, (_, i) => new MockLanePair(i === 0 ? 8 : 2));
  const rxUpdates = new Map();
  const sender = new FileTransferManager({ onTransferUpdate: () => {}, onToast: () => {} });
  const receiver = new FileTransferManager({
    onTransferUpdate: (t) => rxUpdates.set(t.id, t),
    onToast: () => {},
  });
  for (const p of pairs) {
    p.a.onmessage = (ev) => sender.handleMessage(ev.data);
    p.b.onmessage = (ev) => receiver.handleMessage(ev.data);
  }
  sender.setChannels(pairs.map((p) => p.a), { maxMessageSize: 262144 });
  receiver.setChannels(pairs.map((p) => p.b), { maxMessageSize: 262144 });

  const bigBuf = crypto.randomBytes(5 * 1024 * 1024 + 333);
  const expectedSha = crypto.createHash('sha256').update(bigBuf).digest('hex');
  sender.enqueueFiles([makeMockFile('big_video.mp4', bigBuf, 'video/mp4')]);

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const done = Array.from(rxUpdates.values()).find((t) => t.status === 'done');
    if (done) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const rxItem = Array.from(rxUpdates.values())[0];
  assert.equal(rxItem.status, 'done');
  assert.equal(rxItem.transferred, bigBuf.byteLength);
  assert.equal(rxItem.hashMatch, true);
  assert.equal(rxItem.sha256, expectedSha);

  sender.reset();
  receiver.reset();
});
