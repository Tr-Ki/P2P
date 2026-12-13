import assert from 'node:assert/strict';
import test from 'node:test';
import { inferMimeFromName } from '../client/js/mime.js';

test('inferMimeFromName resolves mobile image/video MIME when raw type is empty or generic', () => {
  assert.equal(inferMimeFromName('Messenger_creation_351AAEFA.jpeg', ''), 'image/jpeg');
  assert.equal(inferMimeFromName('IMG_2026.PNG', 'application/octet-stream'), 'image/png');
  assert.equal(inferMimeFromName('clip.mp4', ''), 'video/mp4');
  assert.equal(inferMimeFromName('doc.pdf', ''), 'application/pdf');
  assert.equal(inferMimeFromName('custom.webp', 'image/webp'), 'image/webp');
  assert.equal(inferMimeFromName('archive.bin', ''), 'application/octet-stream');
});
