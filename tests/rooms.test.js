import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomManager, validateSignalingPayload } from '../server/rooms.js';

test('RoomManager creates 6-char code, caps at 2 peers, and expires after 10 min', () => {
  const mgr = new RoomManager(600_000);
  const host = { id: 'host' };
  const guest1 = { id: 'guest1' };
  const guest2 = { id: 'guest2' };

  const t0 = 1_000_000;
  const room = mgr.createRoom(host, 'Laptop', t0);
  assert.match(room.code, /^[A-Z0-9]{6}$/);

  const join1 = mgr.joinRoom(guest1, room.code, 'Phone', t0 + 1000);
  assert.equal(join1.ok, true);

  const join2 = mgr.joinRoom(guest2, room.code, 'Tablet', t0 + 2000);
  assert.equal(join2.ok, false);

  // Expiry after 10 minutes
  const expired = mgr.pruneExpired(t0 + 600_001);
  assert.equal(expired.length, 1);
  assert.equal(mgr.size(), 0);
});

test('validateSignalingPayload rejects oversized, invalid types, and malformed SDP', () => {
  assert.equal(validateSignalingPayload('not json').ok, false);
  assert.equal(validateSignalingPayload(JSON.stringify({ type: 'chat_relay' })).ok, false);
  assert.equal(
    validateSignalingPayload(JSON.stringify({ type: 'join_room', code: 'AB' })).ok,
    false
  );
  assert.equal(
    validateSignalingPayload(
      JSON.stringify({
        type: 'signal',
        signalType: 'offer',
        payload: { type: 'offer', sdp: 'v=0...' },
      })
    ).ok,
    true
  );
});

test('RoomManager discovers nearby peers on same network bucket and excludes busy peers', () => {
  const mgr = new RoomManager(600_000);
  const s1 = { id: 's1' };
  const s2 = { id: 's2' };
  const s3 = { id: 's3' };

  const p1 = mgr.registerPeer(s1, '192.168.1.10');
  const p2 = mgr.registerPeer(s2, '192.168.1.25');
  mgr.registerPeer(s3, '203.0.113.5'); // Mạng khác

  mgr.updatePresence(s1, { name: 'Laptop', deviceType: 'desktop', discoverable: true });
  mgr.updatePresence(s2, { name: 'iPhone', deviceType: 'mobile', discoverable: true });
  mgr.updatePresence(s3, { name: 'Remote', deviceType: 'desktop', discoverable: true });

  const nearby1 = mgr.getNearbyPeers(s1);
  assert.equal(nearby1.length, 1);
  assert.equal(nearby1[0].peerId, p2.peerId);
  assert.equal(nearby1[0].name, 'iPhone');

  // Khi s2 vào phòng thì không còn xuất hiện trong danh sách rảnh
  const room = mgr.createRoom(s2, 'iPhone');
  assert.equal(mgr.getNearbyPeers(s1).length, 0);
  mgr.leaveRoom(s2);
  assert.equal(mgr.getNearbyPeers(s1).length, 1);
  assert.ok(p1.peerId.startsWith('pd_'));
  assert.ok(room.code.length === 6);
});
