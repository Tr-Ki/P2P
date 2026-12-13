import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { escapeHtml, PeerChatManager } from '../client/js/chat.js';
import { buildTurnIceServersFromConfig, resolveDynamicIceConfig } from '../client/js/ice-runtime.js';

test('PWA manifest is valid JSON with proper share_target enctype', () => {
  const manifestPath = path.resolve(process.cwd(), 'client/manifest.webmanifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.share_target.method, 'GET');
  assert.equal(manifest.share_target.enctype, 'application/x-www-form-urlencoded');
});

test('PeerChatManager queues outgoing chat during handshake and flushes on open', () => {
  const sent = [];
  const bubbles = [];
  const statuses = [];
  const toasts = [];

  const chat = new PeerChatManager({
    onChatMessage: (m) => bubbles.push(m),
    onQuickText: () => {},
    onToast: (t) => toasts.push(t),
    onStatusChange: (ready) => statuses.push(ready),
  });

  // 1. Before channel opens -> queued, never dropped
  assert.equal(chat.sendChat('Hello before open'), true);
  assert.equal(sent.length, 0);
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].pending, true);
  assert.ok(toasts[0].includes('tự động gửi'));

  // 2. When channel opens -> auto-flushes queued message
  chat.setChannel({
    readyState: 'open',
    send: (raw) => sent.push(JSON.parse(raw)),
  });
  assert.deepEqual(statuses, [true]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'chat_msg');
  assert.equal(sent[0].text, 'Hello before open');

  // 3. Fallback sender works even if primary chatChannel closes while file lane is open
  chat.setChannel(null);
  chat.setFallbackSender((raw) => {
    sent.push(JSON.parse(raw));
    return true;
  });
  assert.equal(chat.sendChat('Fallback over lane'), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, 'Fallback over lane');

  // 4. XSS escaping works
  assert.equal(escapeHtml('<script>"alert"</script>'), '&lt;script&gt;&quot;alert&quot;&lt;/script&gt;');
});

test('resolveDynamicIceConfig merges Metered TURN API or manual TURN URLs cleanly', async () => {
  const base = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

  const manual = buildTurnIceServersFromConfig({
    mode: 'manual',
    urls: 'turn:turn.example.com:3478?transport=tcp\nturns:turn.example.com:5349',
    username: 'u1',
    credential: 'p1',
  });
  assert.equal(manual.length, 1);
  assert.deepEqual(manual[0].urls, [
    'turn:turn.example.com:3478?transport=tcp',
    'turns:turn.example.com:5349',
  ]);

  const resMetered = await resolveDynamicIceConfig(base, {
    savedConfig: { mode: 'metered', domain: 'demo.metered.live', apiKey: 'secret_key' },
    fetchFn: async (url) => {
      assert.ok(url.startsWith('https://demo.metered.live/api/v1/turn/credentials?apiKey=secret_key'));
      return {
        ok: true,
        json: async () => [{ urls: 'turn:relay.metered.ca:443', username: 'k', credential: 'c' }],
      };
    },
  });
  assert.equal(resMetered.hasTurn, true);
  assert.equal(resMetered.iceConfig.iceServers.length, 2);
});
