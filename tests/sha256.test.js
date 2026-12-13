import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { Sha256Stream } from '../client/js/sha256.js';

test('Sha256Stream matches Node crypto across 16KB chunk boundaries', () => {
  const payload = crypto.randomBytes(128 * 1024 + 37); // ~128KB lẻ biên
  const expected = crypto.createHash('sha256').update(payload).digest('hex');

  const stream = new Sha256Stream();
  const chunkSize = 16 * 1024;
  for (let i = 0; i < payload.length; i += chunkSize) {
    stream.update(payload.subarray(i, i + chunkSize));
  }
  assert.equal(stream.hex(), expected);
});

test('Sha256Stream handles empty buffer', () => {
  const expected = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const stream = new Sha256Stream();
  assert.equal(stream.hex(), expected);
});
