import { describe, expect, it } from 'vitest';
import { zlibSync } from 'fflate';
import { encodeRgbaPng } from '../../services/mcp/pngEncode';
import { compositeOver, cropRgba, decodePng, unionRect } from '../pixelPatch';

const px = (...pixels: number[][]) => new Uint8ClampedArray(pixels.flat());

/** A PNG with one filter type on every row, which `encodeRgbaPng` never writes. */
function filteredPng(width: number, height: number, rgba: Uint8ClampedArray, filter: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const b = y ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y ? rgba[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter];
      raw[y * (stride + 1) + 1 + x] = (rgba[y * stride + x] - predicted) & 255;
    }
  }
  const png = encodeRgbaPng(width, height, rgba);
  const data = zlibSync(raw);
  // Signature and IHDR are 33 bytes; swap the IDAT chunk (CRCs are not checked).
  const out = new Uint8Array(33 + 12 + data.length + 12);
  out.set(png.subarray(0, 33));
  new DataView(out.buffer).setUint32(33, data.length);
  out.set([73, 68, 65, 84], 37);
  out.set(data, 41);
  out.set(png.subarray(png.length - 12), out.length - 12);
  return out;
}

describe('pixel patches', () => {
  const pixels = px([255, 0, 0, 255], [0, 255, 0, 1], [9, 8, 7, 0], [200, 100, 50, 128], [1, 2, 3, 4], [250, 251, 252, 253]);

  it('decodes a PNG to the exact straight-alpha pixels, whatever its row filter', () => {
    for (let filter = 0; filter < 5; filter++) {
      const image = decodePng(filteredPng(3, 2, pixels, filter));
      expect([image.width, image.height]).toEqual([3, 2]);
      expect(Array.from(image.rgba)).toEqual(Array.from(pixels));
    }
  });

  it('refuses what it cannot read exactly', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow(/PNG/);
    const interlaced = encodeRgbaPng(1, 1, px([0, 0, 0, 0]));
    interlaced[28] = 1;
    expect(() => decodePng(interlaced)).toThrow(/interlaced/);
  });

  it('crops with transparency outside the source', () => {
    const source = { x: 10, y: 10, width: 1, height: 1, rgba: px([1, 2, 3, 255]) };
    const out = cropRgba(source, { x: 9, y: 10, width: 2, height: 1 });
    expect(Array.from(out)).toEqual([0, 0, 0, 0, 1, 2, 3, 255]);
  });

  it('composites straight alpha and leaves untouched pixels exact', () => {
    const under = px([0, 0, 255, 255], [10, 20, 30, 40], [0, 0, 0, 0]);
    const over = px([255, 0, 0, 128], [0, 0, 0, 0], [5, 6, 7, 9]);
    expect(Array.from(compositeOver(under, over))).toEqual([128, 0, 127, 255, 10, 20, 30, 40, 5, 6, 7, 9]);
  });

  it('joins two rectangles', () => {
    expect(unionRect(null, { x: 1, y: 2, width: 3, height: 4 })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(unionRect({ x: 0, y: 0, width: 2, height: 2 }, { x: 5, y: 1, width: 1, height: 4 })).toEqual({ x: 0, y: 0, width: 6, height: 5 });
  });
});
