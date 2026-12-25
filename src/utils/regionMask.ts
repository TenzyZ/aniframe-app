/** 8-bit coverage maps (0..255, one byte per document pixel) for painting layer masks. */

const SUBROWS = 4;

/** Anti-aliased even-odd fill of a polygon. */
export function rasterizePolygon(points: ReadonlyArray<readonly [number, number]>, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const ys = points.map((p) => p[1]);
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(height, Math.ceil(Math.max(...ys)));
  const row = new Float32Array(width);
  for (let y = top; y < bottom; y++) {
    row.fill(0);
    for (let s = 0; s < SUBROWS; s++) {
      const sy = y + (s + 0.5) / SUBROWS;
      const hits: number[] = [];
      for (let i = 0; i < points.length; i++) {
        const [ax, ay] = points[i];
        const [bx, by] = points[(i + 1) % points.length];
        if (ay <= sy !== by <= sy) hits.push(ax + ((sy - ay) / (by - ay)) * (bx - ax));
      }
      hits.sort((a, b) => a - b);
      for (let h = 0; h + 1 < hits.length; h += 2) {
        const from = Math.max(0, hits[h]);
        const to = Math.min(width, hits[h + 1]);
        for (let x = Math.floor(from); x < to; x++) row[x] += Math.min(x + 1, to) - Math.max(x, from);
      }
    }
    for (let x = 0; x < width; x++) out[y * width + x] = Math.round((row[x] / SUBROWS) * 255);
  }
  return out;
}

/** One pass of a box blur along a line of `length` pixels, `stride` apart. */
function blurLine(data: Uint8Array, start: number, stride: number, length: number, radius: number, copy: Uint8Array) {
  for (let i = 0; i < length; i++) copy[i] = data[start + i * stride];
  const at = (i: number) => copy[Math.max(0, Math.min(length - 1, i))];
  let sum = 0;
  for (let i = -radius; i <= radius; i++) sum += at(i);
  for (let i = 0; i < length; i++) {
    data[start + i * stride] = Math.round(sum / (radius * 2 + 1));
    sum += at(i + radius + 1) - at(i - radius);
  }
}

/** Softens the edge by about `feather` pixels, then swaps inside and outside if `invert`. */
export function finishMask(mask: Uint8Array, width: number, height: number, feather: number, invert: boolean): Uint8Array {
  if (feather > 0) {
    const radius = Math.max(1, Math.round(feather / 2));
    const copy = new Uint8Array(Math.max(width, height));
    for (let pass = 0; pass < 3; pass++) {
      for (let y = 0; y < height; y++) blurLine(mask, y * width, 1, width, radius, copy);
      for (let x = 0; x < width; x++) blurLine(mask, x, width, height, radius, copy);
    }
  }
  if (invert) for (let i = 0; i < mask.length; i++) mask[i] = 255 - mask[i];
  return mask;
}
