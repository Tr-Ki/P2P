import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

// 1. Copy /client -> /dist
fs.cpSync(path.join(ROOT, 'client'), DIST, { recursive: true });

// 2. Copy /config -> /dist/config
fs.cpSync(path.join(ROOT, 'config'), path.join(DIST, 'config'), { recursive: true });

// 3. Copy html5-qrcode.min.js -> /dist/vendor/html5-qrcode.min.js
const vendorDir = path.join(DIST, 'vendor');
fs.mkdirSync(vendorDir, { recursive: true });
fs.copyFileSync(
  path.join(ROOT, 'node_modules', 'html5-qrcode', 'html5-qrcode.min.js'),
  path.join(vendorDir, 'html5-qrcode.min.js')
);

console.log('Built static PeerDrop bundle into dist/ for Vercel.');
