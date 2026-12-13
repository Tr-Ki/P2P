import assert from 'node:assert/strict';
import test from 'node:test';
import { RelayFallbackBridge } from '../client/js/relay-bridge.js';

test('RelayFallbackBridge transfers sequenced binary chunks, chat strings, and backpressure ACKs cleanly', () => {
  const rxFilesA = [];
  const rxChatsA = [];
  const rxFilesB = [];
  const rxChatsB = [];

  let peerA;
  let peerB;

  peerA = new RelayFallbackBridge({
    sendRelaySignal: (p) => queueMicrotask(() => peerB.handleSignalPayload(p)),
    onFileMessage: (d) => rxFilesA.push(d),
    onChatMessage: (s) => rxChatsA.push(s),
  });

  peerB = new RelayFallbackBridge({
    sendRelaySignal: (p) => queueMicrotask(() => peerA.handleSignalPayload(p)),
    onFileMessage: (d) => rxFilesB.push(d),
    onChatMessage: (s) => rxChatsB.push(s),
  });

  peerA.activate(true);

  return new Promise((resolve) => {
    let lowFired = false;
    peerA.fileChannel.bufferedAmountLowThreshold = 1024;
    peerA.fileChannel.addEventListener('bufferedamountlow', () => {
      lowFired = true;
    });

    const sampleBytes = new Uint8Array(2048);
    for (let i = 0; i < sampleBytes.length; i++) sampleBytes[i] = i & 0xff;

    peerA.chatChannel.send('Hello across 4G CGNAT!');
    peerA.fileChannel.send(JSON.stringify({ kind: 'file_meta', name: 'photo.jpeg' }));
    peerA.fileChannel.send(sampleBytes);

    setTimeout(() => {
      assert.equal(peerB.active, true);
      assert.deepEqual(rxChatsB, ['Hello across 4G CGNAT!']);
      assert.equal(rxFilesB.length, 2);
      assert.equal(JSON.parse(rxFilesB[0]).name, 'photo.jpeg');
      assert.equal(rxFilesB[1].byteLength, 2048);
      assert.deepEqual(new Uint8Array(rxFilesB[1]), sampleBytes);
      assert.equal(peerA.fileChannel.bufferedAmount, 0);
      assert.equal(lowFired, true);
      peerA.deactivate();
      peerB.deactivate();
      resolve();
    }, 60);
  });
});
