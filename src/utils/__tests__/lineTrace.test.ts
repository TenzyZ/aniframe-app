import { describe, expect, it, vi } from 'vitest';
import { traceLinesAsync } from '../lineTraceAsync';
import { traceLines, type TracedStroke, type TraceOptions } from '../lineTrace';

type Point = [number, number, number];

/**
 * Round capsules of varying width and even-odd polygons, 4x4 supersampled. One bit a sample, so
 * overlaps are not counted twice.
 */
function canvas(width: number, height: number) {
  const bits = new Uint16Array(width * height);
  const sample = (s: number) => (s + 0.5) / 4;
  const capsule = (a: Point, b: Point) => {
    const [ax, ay, aw] = a;
    const [bx, by, bw] = b;
    const reach = Math.max(aw, bw) / 2 + 1;
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    for (let y = Math.max(0, Math.floor(Math.min(ay, by) - reach)); y < Math.min(height, Math.max(ay, by) + reach); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(ax, bx) - reach)); x < Math.min(width, Math.max(ax, bx) + reach); x++) {
        for (let s = 0; s < 16; s++) {
          const px = x + sample(s % 4);
          const py = y + sample(s >> 2);
          const t = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length)) : 0;
          if (Math.hypot(px - ax - dx * t, py - ay - dy * t) <= (aw + (bw - aw) * t) / 2) bits[y * width + x] |= 1 << s;
        }
      }
    }
  };
  const line = (points: Point[]) => {
    if (points.length === 1) capsule(points[0], points[0]);
    for (let i = 1; i < points.length; i++) capsule(points[i - 1], points[i]);
  };
  const polygon = (loops: [number, number][][]) => {
    for (let y = 0; y < height; y++) {
      for (let sy = 0; sy < 4; sy++) {
        const py = y + sample(sy);
        const crossings: number[] = [];
        for (const loop of loops) {
          loop.forEach(([x0, y0], i) => {
            const [x1, y1] = loop[(i + 1) % loop.length];
            if ((y0 <= py) !== (y1 <= py)) crossings.push(x0 + ((py - y0) * (x1 - x0)) / (y1 - y0));
          });
        }
        crossings.sort((a, b) => a - b);
        for (let i = 0; i + 1 < crossings.length; i += 2) {
          for (let x = Math.max(0, Math.floor(crossings[i])); x < Math.min(width, crossings[i + 1]); x++) {
            for (let sx = 0; sx < 4; sx++) {
              const px = x + sample(sx);
              if (px >= crossings[i] && px < crossings[i + 1]) bits[y * width + x] |= 1 << (sy * 4 + sx);
            }
          }
        }
      }
    }
  };
  const coverage = () => {
    const out = new Float32Array(bits.length);
    for (let p = 0; p < bits.length; p++) {
      let n = 0;
      for (let b = bits[p]; b; b &= b - 1) n++;
      out[p] = n / 16;
    }
    return out;
  };
  /** Ink of one colour on transparency. */
  const rgba = (color: [number, number, number] = [0, 0, 0]) => {
    const out = new Uint8ClampedArray(width * height * 4);
    coverage().forEach((c, p) => {
      if (c) out.set([...color, Math.round(c * 255)], p * 4);
    });
    return out;
  };
  return { width, height, line, polygon, coverage, rgba };
}

const lerp = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);

/** The curve the engine draws through the knots: centripetal Catmull-Rom with monotone radius. */
function engineCurve(knots: Point[], closed: boolean): Point[] {
  const n = knots.length;
  if (n < 2) return knots;
  const ring = closed && n > 2;
  const at = (i: number) => knots[(i + n) % n];
  const out: Point[] = [];
  for (let i = 0; i < (ring ? n : n - 1); i++) {
    const p1 = at(i);
    const p2 = at(i + 1);
    const p0 = ring || i > 0 ? at(i - 1) : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], p1[2]];
    const p3 = ring || i + 2 < n ? at(i + 2) : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], p2[2]];
    const gap = (a: number[], b: number[]) => Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1]));
    const h0 = Math.max(1e-4, gap(p0, p1));
    const h1 = Math.max(1e-4, gap(p1, p2));
    const h2 = Math.max(1e-4, gap(p2, p3));
    const radius = [p0, p1, p2, p3].map((p) => Math.max(0.5, p[2] / 2));
    const s1 = (radius[2] - radius[1]) / h1;
    const slope = (s0: number, ha: number, hb: number) => {
      if (s0 * s1 <= 0) return 0;
      const w1 = 2 * hb + ha;
      const w2 = hb + 2 * ha;
      return (w1 + w2) / (w1 / s0 + w2 / s1);
    };
    const m1 = ring || i > 0 ? slope((radius[1] - radius[0]) / h0, h0, h1) : s1;
    const s2 = (radius[3] - radius[2]) / h2;
    const m2 = ring || i + 2 < n ? (s1 * s2 <= 0 ? 0 : (3 * (h1 + h2)) / ((2 * h2 + h1) / s1 + (h2 + 2 * h1) / s2)) : s1;
    const steps = Math.max(2, Math.min(24, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 4)));
    for (let s = i ? 1 : 0; s <= steps; s++) {
      const u = s / steps;
      const t = h0 + u * h1;
      const a1 = lerp(p0, p1, t / h0);
      const a2 = lerp(p1, p2, (t - h0) / h1);
      const a3 = lerp(p2, p3, (t - h0 - h1) / h2);
      const b1 = lerp(a1, a2, t / (h0 + h1));
      const b2 = lerp(a2, a3, (t - h0) / (h1 + h2));
      const c = lerp(b1, b2, (t - h0) / h1);
      const u2 = u * u;
      const u3 = u2 * u;
      const r =
        (2 * u3 - 3 * u2 + 1) * radius[1] + (u3 - 2 * u2 + u) * m1 * h1 + (-2 * u3 + 3 * u2) * radius[2] + (u3 - u2) * m2 * h1;
      out.push([c[0], c[1], 2 * Math.max(Math.min(radius[1], radius[2]), Math.min(Math.max(radius[1], radius[2]), r))]);
    }
  }
  return out;
}

function render(strokes: TracedStroke[], width: number, height: number) {
  const picture = canvas(width, height);
  for (const stroke of strokes) {
    if (stroke.holes) {
      picture.polygon([stroke.knots, ...stroke.holes].map((loop) => loop.map((k) => [k[0], k[1]] as [number, number])));
    } else {
      picture.line(engineCurve(stroke.knots, stroke.closed));
    }
  }
  return picture.coverage();
}

/** Shares of the source ink that is covered, and of the painting that lies outside it, within 1 px. */
function match(source: Float32Array, traced: Float32Array, width: number) {
  const height = source.length / width;
  const near = (map: Float32Array, p: number) => {
    const x = p % width;
    const y = (p - x) / width;
    for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) if (map[ny * width + nx] >= 0.5) return true;
    }
    return false;
  };
  let ink = 0;
  let covered = 0;
  let painted = 0;
  let outside = 0;
  for (let p = 0; p < source.length; p++) {
    if (source[p] >= 0.5) {
      ink++;
      if (near(traced, p)) covered++;
    }
    if (traced[p] >= 0.5) {
      painted++;
      if (!near(source, p)) outside++;
    }
  }
  return { covered: ink ? covered / ink : 1, outside: painted ? outside / painted : 0 };
}

/** Average difference in width between the traced curves and the nearest source line. */
function widthError(sources: Point[][], strokes: TracedStroke[]) {
  const truth = sources.flatMap((s) => s.slice(1).map((b, i) => [s[i], b]));
  let sum = 0;
  let n = 0;
  for (const stroke of strokes.filter((s) => !s.holes)) {
    for (const [x, y, w] of engineCurve(stroke.knots, stroke.closed)) {
      let best = Infinity;
      let width = 0;
      for (const [a, b] of truth) {
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot(x - a[0] - dx * t, y - a[1] - dy * t);
        if (d < best) {
          best = d;
          width = a[2] + (b[2] - a[2]) * t;
        }
      }
      sum += Math.abs(width - w);
      n++;
    }
  }
  return sum / n;
}

function curve(at: (t: number) => [number, number], width: (t: number) => number, steps = 120): Point[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [...at(t), width(t)] as Point;
  });
}
const segment = (x0: number, y0: number, x1: number, y1: number, w0: number, w1 = w0) =>
  curve((t) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t], (t) => w0 + (w1 - w0) * t);

function traceDrawing(width: number, height: number, sources: Point[][], options: TraceOptions = {}) {
  const picture = canvas(width, height);
  sources.forEach((s) => picture.line(s));
  const result = traceLines(picture.rgba(), width, height, options);
  const source = picture.coverage();
  return { ...result, ...match(source, render(result.strokes, width, height), width) };
}

function expectClean(sources: Point[][], size: [number, number], count: number) {
  const result = traceDrawing(size[0], size[1], sources);
  expect(result.strokes).toHaveLength(count);
  expect(result.covered).toBeGreaterThanOrEqual(0.97);
  expect(result.outside).toBeLessThanOrEqual(0.03);
  expect(widthError(sources, result.strokes)).toBeLessThanOrEqual(0.75);
  return result;
}

describe('single lines', () => {
  it('traces a straight line as a few knots', () => {
    const { strokes } = expectClean([segment(20, 30, 180, 90, 5)], [200, 120], 1);
    expect(strokes[0].knots.length).toBeLessThanOrEqual(4);
    expect(strokes[0].closed).toBe(false);
  });

  it('traces a curve', () => {
    expectClean([curve((t) => [20 + 260 * t, 150 - Math.sin(t * Math.PI) * 110], () => 6)], [300, 180], 1);
  });

  it('follows a taper from 1 to 9 px to its thin tip without overshooting', () => {
    const { strokes } = expectClean([segment(20, 40, 280, 120, 9, 1)], [300, 160], 1);
    const tips = [strokes[0].knots[0], strokes[0].knots[strokes[0].knots.length - 1]];
    const thin = tips.reduce((a, b) => (a[2] < b[2] ? a : b));
    expect(Math.hypot(thin[0] - 280, thin[1] - 120)).toBeLessThan(5);
    expect(thin[2]).toBeLessThan(2.5);
  });

  it('closes a loop', () => {
    const ring = curve((t) => [100 + 70 * Math.cos(t * 2 * Math.PI), 100 + 55 * Math.sin(t * 2 * Math.PI)], () => 5);
    const { strokes } = expectClean([ring], [200, 200], 1);
    expect(strokes[0].closed).toBe(true);
  });

  it('keeps a 1 px line, ink on the border and both ends of each', () => {
    expectClean([segment(10, 10.3, 180, 60.7, 1)], [200, 80], 1);
    expectClean([segment(0, 2, 120, 2, 4), segment(2, 20, 2, 80, 4)], [120, 80], 2);
  });

  it('keeps a 400 px smooth curve to 12 knots at the default detail', () => {
    const wave = curve((t) => [30 + 340 * t, 100 + 60 * Math.sin(t * 2 * Math.PI)], (t) => 3 + 4 * Math.sin(t * Math.PI), 400);
    const { strokes } = expectClean([wave], [400, 200], 1);
    expect(strokes[0].knots.length).toBeLessThanOrEqual(12);
  });
});

describe('lines that meet', () => {
  it('keeps crossing lines as two strokes', () => {
    expectClean([segment(20, 20, 180, 180, 6), segment(180, 30, 20, 160, 4)], [200, 200], 2);
  });

  it('keeps lines crossing at a shallow angle as two strokes', () => {
    expectClean([segment(20, 60, 380, 130, 7), segment(20, 130, 380, 60, 7)], [400, 200], 2);
  });

  it('traces a T as two strokes', () => {
    expectClean([segment(20, 40, 180, 40, 6), segment(100, 40, 100, 170, 5)], [200, 200], 2);
  });

  it('keeps three strands crossing as three strokes', () => {
    const strands = [segment(30, 100, 270, 100, 6), segment(80, 20, 220, 180, 5), segment(220, 25, 80, 175, 4)];
    expectClean(strands, [300, 200], 3);
  });

  it('keeps a fan of 40 tapered hair strands apart', () => {
    const strands = Array.from({ length: 40 }, (_, i) => {
      const x = 130 + i * 24;
      const lean = (i % 2 ? 1 : -1) * (50 + (i % 5) * 9);
      return curve((t) => [x + lean * t + Math.sin(t * Math.PI) * 14, 520 - 430 * t - (i % 3) * 9 * t], (t) => 7 - 6 * t);
    });
    const result = traceDrawing(1200, 540, strands);
    expect(result.strokes.length).toBeGreaterThanOrEqual(38);
    expect(result.strokes.length).toBeLessThanOrEqual(42);
    expect(result.covered).toBeGreaterThanOrEqual(0.97);
    expect(result.outside).toBeLessThanOrEqual(0.03);
  });
});

describe('solid ink', () => {
  it('fills a black area with its hole and lets two lines leave it without a gap', () => {
    const picture = canvas(300, 220);
    const circle = (cx: number, cy: number, r: number) =>
      Array.from({ length: 80 }, (_, i) => [cx + r * Math.cos((i / 40) * Math.PI), cy + r * Math.sin((i / 40) * Math.PI)] as [number, number]);
    picture.polygon([circle(100, 110, 60), circle(110, 102, 14)]);
    const lines = [segment(150, 110, 285, 60, 6), segment(150, 135, 285, 190, 5, 2)];
    lines.forEach((l) => picture.line(l));
    const { strokes } = traceLines(picture.rgba(), 300, 220, {});
    const shapes = strokes.filter((s) => s.holes);
    expect(shapes).toHaveLength(1);
    expect(shapes[0].holes).toHaveLength(1);
    expect(strokes.filter((s) => !s.holes)).toHaveLength(2);
    const result = match(picture.coverage(), render(strokes, 300, 220), 300);
    expect(result.covered).toBeGreaterThanOrEqual(0.99);
    expect(result.outside).toBeLessThanOrEqual(0.01);
  });

  it('puts the edge of a shape where the soft edge is half covered', () => {
    const picture = canvas(120, 100);
    picture.polygon([[[20.25, 20.75], [90.75, 20.75], [90.75, 70.5], [20.25, 70.5]]]);
    const [shape] = traceLines(picture.rgba(), 120, 100, {}).strokes;
    const xs = shape.knots.map((k) => k[0]);
    const ys = shape.knots.map((k) => k[1]);
    expect(Math.abs(Math.min(...xs) - 20.25)).toBeLessThan(0.3);
    expect(Math.abs(Math.max(...xs) - 90.75)).toBeLessThan(0.3);
    expect(Math.abs(Math.min(...ys) - 20.75)).toBeLessThan(0.3);
    expect(Math.abs(Math.max(...ys) - 70.5)).toBeLessThan(0.3);
    expect(shape.knots.length).toBeLessThanOrEqual(10);
  });
});

describe('loose bits and pictures', () => {
  it('finds nothing in empty input', () => {
    expect(traceLines(new Uint8ClampedArray(40 * 30 * 4), 40, 30, {})).toEqual({ strokes: [], dropped: 0 });
  });

  it('keeps a dot as one knot and counts the specks it drops', () => {
    const picture = canvas(120, 60);
    picture.line([[30, 30, 9]]);
    picture.line([[80, 20, 2]]);
    picture.line([[90, 40, 2]]);
    const result = traceLines(picture.rgba(), 120, 60, {});
    expect(result.strokes).toHaveLength(1);
    expect(result.strokes[0].knots).toHaveLength(1);
    expect(result.strokes[0].knots[0][2]).toBeCloseTo(9, 0);
    expect(result.dropped).toBe(2);
    expect(traceLines(picture.rgba(), 120, 60, { minLength: 0 }).strokes).toHaveLength(3);
  });

  it('keeps the colour of ink on transparency, or takes the one asked for', () => {
    const picture = canvas(120, 60);
    picture.line(segment(10, 30, 110, 30, 6));
    expect(traceLines(picture.rgba([200, 40, 10]), 120, 60, {}).strokes[0].color).toBe('#C8280A');
    expect(traceLines(picture.rgba([200, 40, 10]), 120, 60, { color: '#112233' }).strokes[0].color).toBe('#112233');
  });

  it('reads an opaque scan: no strokes from paper noise or from the edge between two papers', () => {
    const width = 320;
    const height = 200;
    const picture = canvas(width, height);
    const lines = [segment(30, 40, 290, 60, 5), segment(30, 150, 290, 110, 3)];
    lines.forEach((l) => picture.line(l));
    const cover = picture.coverage();
    const rgba = new Uint8ClampedArray(width * height * 4);
    let seed = 7;
    for (let p = 0; p < cover.length; p++) {
      seed = (seed * 48271) % 2147483647;
      const paper = (p % width > 60 + Math.floor(p / width) ? 242 : 212) + (seed % 13) - 6;
      const v = paper + (40 - paper) * cover[p];
      rgba.set([v, v, v, 255], p * 4);
    }
    const { strokes } = traceLines(rgba, width, height, {});
    expect(strokes).toHaveLength(2);
    expect(strokes.map((s) => s.color)).toEqual(['#000000', '#000000']);
    const result = match(cover, render(strokes, width, height), width);
    expect(result.covered).toBeGreaterThanOrEqual(0.97);
    expect(result.outside).toBeLessThanOrEqual(0.03);
    for (let p = 0; p < cover.length; p++) rgba.set([230, 230, 230, 255], p * 4);
    expect(traceLines(rgba, width, height, {}).strokes).toHaveLength(0);
  });
});

it('reads a scan that was rotated on its layer, with see-through corners', () => {
  const width = 360;
  const height = 260;
  const picture = canvas(width, height);
  [segment(110, 110, 250, 130, 5), segment(120, 170, 240, 150, 3)].forEach((l) => picture.line(l));
  const cover = picture.coverage();
  const sheet = canvas(width, height);
  sheet.polygon([[[60, 10], [350, 70], [300, 250], [10, 190]]]);
  const rgba = new Uint8ClampedArray(width * height * 4);
  sheet.coverage().forEach((shown, p) => {
    const v = Math.round(222 + (40 - 222) * cover[p]);
    if (shown) rgba.set([v, v, v, Math.round(shown * 255)], p * 4);
  });
  const { strokes } = traceLines(rgba, width, height, {});
  expect(strokes.map((s) => [s.holes, s.color])).toEqual([[undefined, '#000000'], [undefined, '#000000']]);
  expect(match(cover, render(strokes, width, height), width).covered).toBeGreaterThanOrEqual(0.97);
});

it('still traces pale shapes on transparency as shapes', () => {
  const picture = canvas(200, 160);
  picture.polygon([[[100, 20], [180, 140], [20, 140]]]);
  const { strokes } = traceLines(picture.rgba([240, 220, 205]), 200, 160, {});
  expect(strokes).toHaveLength(1);
  expect(strokes[0]).toMatchObject({ holes: [], color: '#F0DCCD' });
});

it('gives up on a picture that takes too long, before the call itself is cut off', async () => {
  vi.useFakeTimers();
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    postMessage = vi.fn();
    terminate = terminate;
  });
  try {
    const waiting = expect(traceLinesAsync(new Uint8ClampedArray(4), 1, 1, {})).rejects.toThrow(/too long.*crop/);
    await vi.advanceTimersByTimeAsync(20_000);
    await waiting;
    expect(terminate).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('finds no lines in the grain of a blank page', () => {
  const rgba = new Uint8ClampedArray(400 * 300 * 4);
  let seed = 11;
  for (let p = 0; p < 400 * 300; p++) {
    seed = (seed * 48271) % 2147483647;
    const v = 225 + (seed % 61) - 30;
    rgba.set([v, v, v, 255], p * 4);
  }
  expect(traceLines(rgba, 400, 300, {}).strokes).toHaveLength(0);
});

it('traces a dense 1920x1080 page quickly', () => {
  const picture = canvas(1920, 1080);
  for (let row = 0; row < 40; row++) {
    for (let column = 0; column < 40; column++) {
      const x = 8 + column * 47;
      const y = 8 + row * 26;
      picture.line([[x, y + (row % 3) * 4, 3], [x + 20, y + 14 - (column % 4) * 3, 2.5], [x + 38, y + 8, 2]]);
    }
  }
  const rgba = picture.rgba();
  const started = Date.now();
  const { strokes } = traceLines(rgba, 1920, 1080, {});
  expect(Date.now() - started).toBeLessThan(8000);
  expect(strokes.length).toBeGreaterThanOrEqual(1500);
}, 60_000);
