import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.base.json', root), 'utf8'));

/** Alpha of every pixel of an 8-bit RGBA, non-interlaced PNG (what scripts/make-icons.mjs writes). */
function alpha(png: Buffer): { w: number; h: number; at(x: number, y: number): number } {
  let pos = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('latin1', pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      expect([data[8], data[9], data[12]], '8-bit RGBA, not interlaced').toEqual([8, 6, 0]);
    }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let i = 0; i < stride; i++) {
      const v = raw[y * (stride + 1) + 1 + i]!;
      const a = i >= 4 ? px[y * stride + i - 4]! : 0;
      const b = y > 0 ? px[(y - 1) * stride + i]! : 0;
      const c = i >= 4 && y > 0 ? px[(y - 1) * stride + i - 4]! : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]!;
      px[y * stride + i] = (v + pred) & 0xff;
    }
  }
  return { w, h, at: (x, y) => px[y * stride + x * 4 + 3]! };
}

describe('icons', () => {
  it('the 128 px store icon is 96 x 96 artwork with 16 px clear on every side', () => {
    const icon = alpha(readFileSync(new URL(`static/${manifest.icons['128']}`, root)));
    expect([icon.w, icon.h]).toEqual([128, 128]);
    let box = [128, 128, -1, -1];
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 128; x++) {
        if (icon.at(x, y) > 0) box = [Math.min(box[0]!, x), Math.min(box[1]!, y), Math.max(box[2]!, x), Math.max(box[3]!, y)];
      }
    }
    expect(box).toEqual([16, 16, 111, 111]);
  });

  it('the toolbar has 16 and 32 px icons that fill their canvas', () => {
    expect(Object.keys(manifest.action.default_icon)).toEqual(expect.arrayContaining(['16', '32']));
    for (const size of ['16', '32']) {
      const icon = alpha(readFileSync(new URL(`static/${manifest.action.default_icon[size]}`, root)));
      expect([icon.w, icon.h]).toEqual([Number(size), Number(size)]);
      expect(icon.at(Number(size) >> 1, 0), `${size} px reaches the top edge`).toBeGreaterThan(0);
    }
  });
});
