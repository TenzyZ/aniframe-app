/** Turns scanned or photographed line art into ink on transparency. */

/** Marks fainter than this against their paper are never made solid, so that grain stays faint. */
const MIN_SOLID_CONTRAST = 64;

export interface InkOptions {
  /** `global` cuts at `threshold`; `adaptive` cuts `bias` below the average around each pixel. */
  method: 'adaptive' | 'global';
  threshold: number;
  /** Side of the square the adaptive average is taken over, in pixels. */
  window: number;
  bias: number;
  /**
   * Grey levels below the cut over which ink fades in. Left out, the fade follows the scan: ink is
   * solid at the darkness of its own line cores, and a partly covered pixel is partly ink.
   */
  softness?: number;
  /** Specks of up to this many pixels are removed; 0 keeps them. */
  despeckle: number;
  color: [number, number, number];
}

export function extractInk(rgba: Uint8ClampedArray, width: number, height: number, options: InkOptions): Uint8ClampedArray {
  const count = width * height;
  const lum = new Uint8Array(count);
  for (let p = 0; p < count; p++) {
    lum[p] = Math.round(0.299 * rgba[p * 4] + 0.587 * rgba[p * 4 + 1] + 0.114 * rgba[p * 4 + 2]);
  }

  // The scan as it looks on white paper, which is what its transparent parts are.
  const seen = new Uint8Array(count);
  for (let p = 0; p < count; p++) {
    const a = rgba[p * 4 + 3] / 255;
    seen[p] = Math.round(lum[p] * a + 255 * (1 - a));
  }

  const half = Math.max(1, Math.floor(options.window / 2));
  const solidBelow = options.threshold / 2;
  // Ink is what is more than `floor` grey levels darker than the paper, solid `range` levels darker.
  let paper = options.method === 'adaptive' ? localMean(seen, width, height, half) : null;
  let level = options.threshold;
  let floor = 0;
  let range: number;
  if (options.softness !== undefined) {
    if (paper) for (let p = 0; p < count; p++) paper[p] -= options.bias;
    range = Math.max(1, options.softness);
  } else {
    if (paper) {
      // Ink beside a pixel must not count as its paper, or lines fade next to other lines.
      const ink = new Uint8Array(count);
      for (let p = 0; p < count; p++) ink[p] = seen[p] < paper[p] - options.bias || seen[p] < solidBelow ? 1 : 0;
      const around = localMean(seen, width, height, half, ink);
      for (let p = 0; p < count; p++) if (!Number.isNaN(around[p])) paper[p] = around[p];
      floor = options.bias;
    } else {
      level = averageFrom(seen, options.threshold);
      floor = level - options.threshold;
    }
    range = inkContrast(seen, paper, level, floor, width);
  }

  const alpha = new Uint8ClampedArray(count);
  for (let p = 0; p < count; p++) {
    const own = rgba[p * 4 + 3];
    if (!own) continue;
    const darker = (paper ? paper[p] : level) - lum[p];
    // Very dark pixels are ink even where their surroundings are just as dark, as in solid blacks.
    const solid = (solidBelow - lum[p]) / (options.threshold / 10);
    const ink = Math.max(solid, darker > floor ? darker / range : 0);
    alpha[p] = Math.max(0, Math.min(1, ink)) * own;
  }

  if (options.despeckle > 0) removeSpecks(alpha, width, height, options.despeckle);

  const out = new Uint8ClampedArray(count * 4);
  for (let p = 0; p < count; p++) {
    if (alpha[p]) out.set([...options.color, alpha[p]], p * 4);
  }
  return out;
}

/**
 * The average of the pixels around each one, without those marked in `skip`; NaN where all are.
 * Running column sums keep the working memory to one row, whatever the size of the scan.
 */
function localMean(values: Uint8Array, width: number, height: number, half: number, skip?: Uint8Array): Float32Array {
  const sums = new Float64Array(width);
  const counts = new Float64Array(width);
  const addRow = (y: number, sign: 1 | -1) => {
    for (let x = 0, p = y * width; x < width; x++, p++) {
      if (skip?.[p]) continue;
      sums[x] += sign * values[p];
      counts[x] += sign;
    }
  };
  const out = new Float32Array(width * height);
  for (let y = 0; y < Math.min(height, half); y++) addRow(y, 1);
  for (let y = 0; y < height; y++) {
    if (y + half < height) addRow(y + half, 1);
    if (y > half) addRow(y - half - 1, -1);
    let sum = 0;
    let n = 0;
    for (let x = 0; x < Math.min(width, half); x++) {
      sum += sums[x];
      n += counts[x];
    }
    for (let x = 0; x < width; x++) {
      if (x + half < width) {
        sum += sums[x + half];
        n += counts[x + half];
      }
      if (x > half) {
        sum -= sums[x - half - 1];
        n -= counts[x - half - 1];
      }
      out[y * width + x] = n ? sum / n : NaN;
    }
  }
  return out;
}

/** The paper of a scan cut at one level: the average of everything at or above it. */
function averageFrom(values: Uint8Array, threshold: number): number {
  let sum = 0;
  let n = 0;
  for (const value of values) {
    if (value < threshold) continue;
    sum += value;
    n++;
  }
  return n ? sum / n : threshold;
}

/**
 * How much darker than its paper the core of a normal line is: the middle value over the ridges of
 * the ink, so that neither soft edges nor a few black blots decide it.
 */
function inkContrast(
  seen: Uint8Array,
  paper: Float32Array | null,
  level: number,
  floor: number,
  width: number
): number {
  const darker = (p: number) => (paper ? paper[p] : level) - seen[p];
  const ridge = (c: number, a: number, b: number) => c >= a && c >= b && (c > a || c > b);
  const found = new Uint32Array(256);
  let total = 0;
  for (let p = 0; p < seen.length; p++) {
    const c = darker(p);
    if (c <= floor) continue;
    const x = p % width;
    const across = ridge(c, x > 0 ? darker(p - 1) : c, x + 1 < width ? darker(p + 1) : c);
    if (!across && !ridge(c, p >= width ? darker(p - width) : c, p + width < seen.length ? darker(p + width) : c)) continue;
    found[Math.min(255, Math.round(c))]++;
    total++;
  }
  let middle = 0;
  for (let below = 0; middle < 255 && (below += found[middle]) * 2 < total; ) middle++;
  // A little under the middle, so that half of the cores do not stop just short of solid.
  return Math.max(MIN_SOLID_CONTRAST, middle * 0.9);
}

/** Clears the connected (including diagonal) groups of at most `area` pixels. */
function removeSpecks(alpha: Uint8ClampedArray, width: number, height: number, area: number) {
  const seen = new Uint8Array(alpha.length);
  const queue = new Int32Array(alpha.length);
  for (let start = 0; start < alpha.length; start++) {
    if (!alpha[start] || seen[start]) continue;
    let size = 1;
    queue[0] = start;
    seen[start] = 1;
    for (let next = 0; next < size; next++) {
      const x = queue[next] % width;
      const y = (queue[next] - x) / width;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const q = ny * width + nx;
          if (!alpha[q] || seen[q]) continue;
          seen[q] = 1;
          queue[size++] = q;
        }
      }
    }
    if (size <= area) for (let i = 0; i < size; i++) alpha[queue[i]] = 0;
  }
}
