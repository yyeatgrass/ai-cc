import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const iconsDir = resolve(__dirname, '../public/icons');
mkdirSync(iconsDir, { recursive: true });

// Minimal CRC32 + PNG encoder (RGBA, 8-bit) so icon generation has zero native deps.
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 5x7 bitmap glyph for 'C'
const GLYPH_C = [
  '01110',
  '10001',
  '10000',
  '10000',
  '10000',
  '10001',
  '01110',
];

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Signed distance to rounded rectangle
      const cx = x + 0.5 - size / 2;
      const cy = y + 0.5 - size / 2;
      const half = size / 2 - 0.5;
      const qx = Math.abs(cx) - (half - radius);
      const qy = Math.abs(cy) - (half - radius);
      const dist =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        radius;

      const alpha = Math.max(0, Math.min(1, 0.5 - dist));
      if (alpha <= 0) continue;

      // Diagonal indigo -> cyan-slate gradient
      const t = (x + y) / (2 * size);
      let r = Math.round(37 + t * 24);
      let g = Math.round(45 + t * 72);
      let b = Math.round(135 + t * 95);

      // Subtle inner caption bar near the bottom
      const nx = x / size;
      const ny = y / size;
      if (ny >= 0.76 && ny <= 0.84 && nx >= 0.2 && nx <= 0.8) {
        r = 125;
        g = 211;
        b = 252;
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(alpha * 255);
    }
  }

  // Draw crisp "CC" letters in the upper-middle area
  const drawGlyph = (originX, originY, scale) => {
    for (let gy = 0; gy < GLYPH_C.length; gy++) {
      for (let gx = 0; gx < GLYPH_C[gy].length; gx++) {
        if (GLYPH_C[gy][gx] !== '1') continue;
        const x0 = Math.floor(originX + gx * scale);
        const y0 = Math.floor(originY + gy * scale);
        const x1 = Math.max(x0 + 1, Math.ceil(originX + (gx + 1) * scale));
        const y1 = Math.max(y0 + 1, Math.ceil(originY + (gy + 1) * scale));
        for (let py = y0; py < y1; py++) {
          for (let px = x0; px < x1; px++) {
            if (px < 0 || px >= size || py < 0 || py >= size) continue;
            const idx = (py * size + px) * 4;
            rgba[idx] = 248;
            rgba[idx + 1] = 250;
            rgba[idx + 2] = 252;
            rgba[idx + 3] = 255;
          }
        }
      }
    }
  };

  const scale = size / 16;
  const glyphW = 5 * scale;
  const gap = 1.5 * scale;
  const totalW = glyphW * 2 + gap;
  const startX = (size - totalW) / 2;
  const startY = size * 0.22;
  drawGlyph(startX, startY, scale);
  drawGlyph(startX + glyphW + gap, startY, scale);

  return encodePng(size, size, rgba);
}

for (const size of [16, 48, 128]) {
  const out = resolve(iconsDir, `icon${size}.png`);
  writeFileSync(out, renderIcon(size));
  console.log(`Generated ${out}`);
}
