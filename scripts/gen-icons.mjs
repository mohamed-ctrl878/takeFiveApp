// Renders the PWA icons (PNG) from apps/web-driver/public/icon.svg into the three apps' public folders.
// Usage: node scripts/gen-icons.mjs
import sharp from 'sharp';
import { readFileSync } from 'node:fs';

const svg = readFileSync(new URL('../apps/web-driver/public/icon.svg', import.meta.url));
const apps = ['web-driver', 'web-scanner', 'web-admin'];
const plain = (size) => sharp(svg, { density: 384 }).resize(size, size).png().toBuffer();
// Maskable: full-bleed white background, artwork inside the 80% safe zone.
const maskable = async (size) => {
  const inner = await sharp(svg, { density: 384 }).resize(Math.round(size * 0.8), Math.round(size * 0.8)).png().toBuffer();
  return sharp({ create: { width: size, height: size, channels: 4, background: '#ffffff' } }).composite([{ input: inner, gravity: 'center' }]).png().toBuffer();
};
const out = { 'pwa-192.png': await plain(192), 'pwa-512.png': await plain(512), 'maskable-512.png': await maskable(512), 'apple-touch-icon.png': await maskable(180) };
for (const app of apps) for (const [name, buf] of Object.entries(out)) await sharp(buf).toFile(new URL(`../apps/${app}/public/${name}`, import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
console.log('icons written:', Object.keys(out).join(', '));
