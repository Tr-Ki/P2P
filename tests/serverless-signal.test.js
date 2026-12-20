import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import {
  buildConnectPacket,
  buildPublishPacket,
  buildSubscribePacket,
  decryptEnvelope,
  deriveRoomChannel,
  encodeVarInt,
  encryptEnvelope,
  parseMqttPackets,
  ServerlessSignalClient,
} from '../client/js/serverless-signal.js';

test('MQTT varint encodes multi-byte remaining lengths cleanly', () => {
  assert.deepEqual(encodeVarInt(0), [0]);
  assert.deepEqual(encodeVarInt(127), [127]);
  assert.deepEqual(encodeVarInt(128), [128, 1]);
  assert.deepEqual(encodeVarInt(16384), [128, 128, 1]);
});

test('MQTT codec builds and parses fragmented + coalesced packets', () => {
  const connack = new Uint8Array([0x20, 0x02, 0x00, 0x00]);
  const suback = new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]);
  const pub = buildPublishPacket('peerdrop/sig/v1/test', new TextEncoder().encode('{"ok":true}'));

  const connectPkt = buildConnectPacket('pd_unit01', 30);
  assert.equal(connectPkt[0], 0x10);
  const subPkt = buildSubscribePacket(7, 'peerdrop/sig/v1/test');
  assert.equal(subPkt[0], 0x82);

  // Combine all three frames and split awkwardly across a packet boundary
  const stream = new Uint8Array(connack.length + suback.length + pub.length);
  stream.set(connack, 0);
  stream.set(suback, connack.length);
  stream.set(pub, connack.length + suback.length);

  const part1 = stream.slice(0, 12);
  const part2 = stream.slice(12);

  const r1 = parseMqttPackets(part1);
  assert.equal(r1.packets.length, 2);
  assert.equal(r1.packets[0].type, 'connack');
  assert.equal(r1.packets[1].type, 'suback');
  assert.equal(r1.packets[1].packetId, 7 - 6); // packetId 1

  const merged = new Uint8Array(r1.remainder.length + part2.length);
  merged.set(r1.remainder, 0);
  merged.set(part2, r1.remainder.length);
  const r2 = parseMqttPackets(merged);
  assert.equal(r2.packets.length, 1);
  assert.equal(r2.packets[0].type, 'publish');
  assert.equal(r2.packets[0].topic, 'peerdrop/sig/v1/test');
  assert.equal(new TextDecoder().decode(r2.packets[0].payload), '{"ok":true}');
  assert.equal(r2.remainder.length, 0);
});

test('AES-GCM room signaling envelope isolates rooms cryptographically', async () => {
  const chA = await deriveRoomChannel('AB12CD', webcrypto);
  const chB = await deriveRoomChannel('XY98ZT', webcrypto);
  assert.notEqual(chA.topic, chB.topic);

  const sealed = await encryptEnvelope(chA.key, { kind: 'signal', sdp: 'v=0...' }, webcrypto);
  const opened = await decryptEnvelope(chA.key, sealed, webcrypto);
  assert.equal(opened.sdp, 'v=0...');

  await assert.rejects(() => decryptEnvelope(chB.key, sealed, webcrypto));
});

test('ServerlessSignalClient completes host-guest pairing and rejects 3rd peer', async () => {
  const subs = new Map();

  class MockMqttWs {
    constructor() {
      this.readyState = 0;
      this.binaryType = 'arraybuffer';
      this.topics = new Set();
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const type = (bytes[0] >> 4) & 0x0f;
      if (type === 1) {
        // CONNECT -> CONNACK
        this._emit(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
      } else if (type === 8) {
        // SUBSCRIBE -> SUBACK
        const packetId = (bytes[2] << 8) | bytes[3];
        const tLen = (bytes[4] << 8) | bytes[5];
        const topic = new TextDecoder().decode(bytes.subarray(6, 6 + tLen));
        this.topics.add(topic);
        if (!subs.has(topic)) subs.set(topic, new Set());
        subs.get(topic).add(this);
        this._emit(new Uint8Array([0x90, 0x03, (packetId >> 8) & 0xff, packetId & 0xff, 0x00]));
      } else if (type === 3) {
        // PUBLISH -> fan out to topic subscribers
        let pos = 1;
        while ((bytes[pos++] & 128) !== 0) {}
        const tLen = (bytes[pos] << 8) | bytes[pos + 1];
        const topic = new TextDecoder().decode(bytes.subarray(pos + 2, pos + 2 + tLen));
        const payload = bytes.subarray(pos + 2 + tLen);
        const pkt = buildPublishPacket(topic, payload);
        for (const peerWs of subs.get(topic) || []) {
          peerWs._emit(pkt);
        }
      }
    }
    _emit(uint8) {
      queueMicrotask(() => {
        const copy = uint8.slice().buffer;
        this.onmessage?.({ data: copy });
      });
    }
    close() {
      this.readyState = 3;
      for (const topic of this.topics) subs.get(topic)?.delete(this);
      this.onclose?.();
    }
  }

  const hostEvents = [];
  const guestEvents = [];
  const intruderEvents = [];

  const host = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockMqttWs,
    crypto: webcrypto,
    onMessage: (m) => hostEvents.push(m),
  });
  const guest = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockMqttWs,
    crypto: webcrypto,
    onMessage: (m) => guestEvents.push(m),
  });
  const intruder = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockMqttWs,
    crypto: webcrypto,
    onMessage: (m) => intruderEvents.push(m),
  });

  await host.createRoom('Host PC');
  const created = hostEvents.find((e) => e.type === 'room_created');
  assert.ok(created && created.code.length === 6);

  await guest.joinRoom(created.code, 'Guest Phone');
  await new Promise((r) => setTimeout(r, 80));

  assert.ok(hostEvents.some((e) => e.type === 'peer_joined' && e.peerName === 'Guest Phone'));
  assert.ok(guestEvents.some((e) => e.type === 'room_joined' && e.code === created.code));

  await host.sendSignal('offer', { type: 'offer', sdp: 'fake-offer' });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(
    guestEvents.some((e) => e.type === 'signal' && e.signalType === 'offer' && e.payload.sdp === 'fake-offer')
  );

  await intruder.joinRoom(created.code, 'Third Device');
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(intruderEvents.some((e) => e.type === 'error' && e.message.includes('đủ 2 thiết bị')));

  clearTimeout(host.joinTimeoutTimer);
  clearTimeout(guest.joinTimeoutTimer);
  clearTimeout(intruder.joinTimeoutTimer);
  host._teardownSocket();
  guest._teardownSocket();
  intruder._teardownSocket();
});

test('ServerlessSignalClient discovers peers on same Wi-Fi via encrypted Radar, isolates other Wi-Fi, and pairs in 1 tap', async () => {
  const subs = new Map();
  class MockRadarMqttWs {
    constructor() {
      this.readyState = 0;
      this.topics = new Set();
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.();
      }, 5);
    }
    send(data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const packetType = (bytes[0] >> 4) & 0x0f;
      if (packetType === 1) {
        this._emit(new Uint8Array([0x20, 0x02, 0x00, 0x00]));
      } else if (packetType === 8) {
        let idx = 1;
        while ((bytes[idx] & 128) !== 0) idx++;
        idx++;
        const pidHi = bytes[idx++];
        const pidLo = bytes[idx++];
        const tLen = (bytes[idx] << 8) | bytes[idx + 1];
        idx += 2;
        const topic = new TextDecoder().decode(bytes.subarray(idx, idx + tLen));
        this.topics.add(topic);
        if (!subs.has(topic)) subs.set(topic, new Set());
        subs.get(topic).add(this);
        this._emit(new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]));
      } else if (packetType === 3) {
        let idx = 1;
        while ((bytes[idx] & 128) !== 0) idx++;
        idx++;
        const tLen = (bytes[idx] << 8) | bytes[idx + 1];
        idx += 2;
        const topic = new TextDecoder().decode(bytes.subarray(idx, idx + tLen));
        const payload = bytes.subarray(idx + tLen);
        const outPkt = buildPublishPacket(topic, payload);
        for (const client of subs.get(topic) || []) {
          client._emit(outPkt);
        }
      }
    }
    _emit(uint8) {
      queueMicrotask(() => {
        this.onmessage?.({ data: uint8.slice().buffer });
      });
    }
    close() {
      this.readyState = 3;
      for (const topic of this.topics) subs.get(topic)?.delete(this);
      this.onclose?.();
    }
  }

  const laptopEvents = [];
  const phoneEvents = [];
  const otherWifiEvents = [];

  const laptop = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockRadarMqttWs,
    crypto: webcrypto,
    ipResolver: async () => '203.0.113.42',
    onMessage: (m) => laptopEvents.push(m),
  });
  const phone = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockRadarMqttWs,
    crypto: webcrypto,
    ipResolver: async () => '203.0.113.42',
    onMessage: (m) => phoneEvents.push(m),
  });
  const otherWifi = new ServerlessSignalClient({
    brokers: ['wss://mock.local/mqtt'],
    WebSocketImpl: MockRadarMqttWs,
    crypto: webcrypto,
    ipResolver: async () => '198.51.100.99',
    onMessage: (m) => otherWifiEvents.push(m),
  });

  await laptop.startNearbyRadar({ name: 'Laptop Của Tôi', deviceType: 'desktop' });
  await phone.startNearbyRadar({ name: 'iPhone 16', deviceType: 'mobile' });
  await otherWifi.startNearbyRadar({ name: 'Máy Wi-Fi Khác', deviceType: 'desktop' });
  await new Promise((r) => setTimeout(r, 90));

  const laptopLatestNearby = [...laptopEvents].reverse().find((e) => e.type === 'nearby_peers');
  const phoneLatestNearby = [...phoneEvents].reverse().find((e) => e.type === 'nearby_peers');
  const otherLatestNearby = [...otherWifiEvents].reverse().find((e) => e.type === 'nearby_peers');

  assert.equal(laptopLatestNearby.peers.length, 1);
  assert.equal(laptopLatestNearby.peers[0].name, 'iPhone 16');
  assert.equal(phoneLatestNearby.peers.length, 1);
  assert.equal(phoneLatestNearby.peers[0].name, 'Laptop Của Tôi');
  assert.equal(otherLatestNearby.peers.length, 0);

  // Even if iPhone previously created an unjoined waiting room, it must STILL receive incoming Wi-Fi invite
  await phone.createRoom('iPhone 16');

  // 1-tap invite from Laptop -> iPhone
  const invited = await laptop.connectNearbyPeer(phone.peerId, 'Laptop Của Tôi');
  assert.equal(invited, true);
  await new Promise((r) => setTimeout(r, 120));

  const incomingInvite = phoneEvents.find((e) => e.type === 'nearby_invite');
  assert.ok(incomingInvite && incomingInvite.code.length === 6);
  assert.equal(incomingInvite.fromName, 'Laptop Của Tôi');
  assert.ok(laptopEvents.some((e) => e.type === 'nearby_invite_delivered' && e.peerName === 'iPhone 16'));

  // iPhone accepts invite -> both enter P2P room cleanly
  await phone.joinRoom(incomingInvite.code, 'iPhone 16');
  await new Promise((r) => setTimeout(r, 120));

  assert.ok(laptopEvents.some((e) => e.type === 'peer_joined' && e.peerName === 'iPhone 16'));
  assert.ok(phoneEvents.some((e) => e.type === 'room_joined' && e.peerName === 'Laptop Của Tôi'));

  // Also test decline flow cleanly
  laptop.resetRoomState();
  phone.resetRoomState();
  await laptop.connectNearbyPeer(phone.peerId, 'Laptop Của Tôi');
  await new Promise((r) => setTimeout(r, 80));
  const secondInvite = [...phoneEvents].reverse().find((e) => e.type === 'nearby_invite');
  assert.ok(secondInvite && secondInvite.code !== incomingInvite.code);
  await phone.declineNearbyInvite(secondInvite.fromPeerId, secondInvite.code);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(laptopEvents.some((e) => e.type === 'nearby_invite_declined' && e.peerName === 'iPhone 16'));

  laptop.stopNearbyRadar();
  phone.stopNearbyRadar();
  otherWifi.stopNearbyRadar();
  laptop._teardownSocket();
  phone._teardownSocket();
  otherWifi._teardownSocket();
});
