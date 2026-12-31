// Regenerate public/ Apex A icons from public/icon.svg.
// Recipe: reports/wave2-04-icons.md — ink #0A0F1A, apple-touch full-bleed
// flattened, maskable full-bleed glyph at 75%, favicon 64. (scripts/make-icons.mjs
// does web/ + public/ together; this keeps the legacy entry point correct.)
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const INK = { r: 0x0a, g: 0x0f, b: 0x1a, alpha: 1 };
const source = fs.readFileSync(path.resolve('public/icon.svg'), 'utf8');
const glyph = source.replace(/^[\s\S]*?<rect[^>]*\/>/, '').replace(/<\/svg>\s*$/, '');
const wrap = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${inner}</svg>`;
const fullBleed = wrap(`<rect width="64" height="64" fill="#0A0F1A"/>${glyph}`);
const maskable = wrap(`<rect width="64" height="64" fill="#0A0F1A"/><g transform="translate(32 32) scale(0.75) translate(-32 -32)">${glyph}</g>`);

async function render(svg, size, flatten = false) {
  let img = sharp(Buffer.from(svg), { density: Math.ceil(72 * (size / 64) * 2) }).resize(size, size);
  if (flatten) img = img.flatten({ background: INK });
  return img.png().toBuffer();
}

async function generate() {
  const out = [
    ['favicon.png', await render(source, 64)],
    ['apple-touch-icon.png', await render(fullBleed, 180, true)],
    ['pwa-192x192.png', await render(source, 192)],
    ['pwa-512x512.png', await render(source, 512)],
    ['pwa-maskable-512x512.png', await render(maskable, 512, true)],
  ];
  for (const [name, buf] of out) {
    fs.writeFileSync(path.resolve('public', name), buf);
    console.log(`Generated public/${name}`);
  }
  console.log('All icons generated successfully!');
}

generate().catch(err => { console.error('Error generating icons:', err); process.exit(1); });
