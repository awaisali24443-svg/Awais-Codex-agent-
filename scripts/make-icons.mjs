/**
 * Regenerate the Apex A icon set from `web/icon.svg` into web/ (the live
 * PWA root; v1's public/ is archived under archive/v1-legacy/).
 * Recipe: reports/wave2-04-icons.md — ink #0A0F1A,
 * any-purpose = rounded tile as drawn, apple-touch = full-bleed flattened,
 * maskable = full-bleed with glyph at 75%, favicon 64.
 *   npm run icons
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const INK = { r: 0x0a, g: 0x0f, b: 0x1a, alpha: 1 };
const source = fs.readFileSync(path.join('web', 'icon.svg'), 'utf8');
// Glyph = everything inside the svg except the tile rect.
const glyph = source.replace(/^[\s\S]*?<rect[^>]*\/>/, '').replace(/<\/svg>\s*$/, '');
const wrap = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${inner}</svg>`;
const fullBleed = wrap(`<rect width="64" height="64" fill="#0A0F1A"/>${glyph}`);
const maskable = wrap(`<rect width="64" height="64" fill="#0A0F1A"/><g transform="translate(32 32) scale(0.75) translate(-32 -32)">${glyph}</g>`);

async function render(svg, size, flatten = false) {
  let img = sharp(Buffer.from(svg), { density: Math.ceil(72 * (size / 64) * 2) }).resize(size, size);
  if (flatten) img = img.flatten({ background: INK });
  return img.png().toBuffer();
}
async function write(target, buffer) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, buffer);
  console.log(`  ${target} (${(buffer.length / 1024).toFixed(1)} KB)`);
}

const files = [
  ['favicon.png', await render(source, 64)],
  ['apple-touch-icon.png', await render(fullBleed, 180, true)],
  ['pwa-192x192.png', await render(source, 192)],
  ['pwa-512x512.png', await render(source, 512)],
  ['pwa-maskable-512x512.png', await render(maskable, 512, true)],
];
for (const dir of ['web']) {
  console.log(`icons -> ${dir}/`);
  await write(path.join(dir, 'icon.svg'), Buffer.from(source));
  for (const [name, buf] of files) await write(path.join(dir, name), buf);
}
