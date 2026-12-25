import { describe, expect, it, vi } from 'vitest';
import { extractInk, type InkOptions } from '../scanCleanup';
import { extractInkAsync } from '../scanCleanupAsync';

const options: InkOptions = {
  method: 'adaptive', threshold: 160, window: 15, bias: 20, softness: 60, despeckle: 0, color: [0, 0, 0],
};

/** An opaque grey scan; `grey(x, y)` gives each pixel's value. */
function scan(width: number, height: number, grey: (x: number, y: number) => number) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rgba.set([grey(x, y), grey(x, y), grey(x, y), 255], (y * width + x) * 4);
  }
  return rgba;
}

const alpha = (rgba: Uint8ClampedArray, width: number, x: number, y: number) => rgba[(y * width + x) * 4 + 3];

describe('scanned line art', () => {
  it('removes paper and keeps soft edges on a line', () => {
    // Paper 240, a black line at x=10 with a mid-grey antialiased edge beside it.
    const source = scan(21, 9, (x) => (x === 10 ? 10 : x === 11 ? 175 : 240));
    const ink = extractInk(source, 21, 9, { ...options, method: 'global', threshold: 200 });
    expect(alpha(ink, 21, 2, 4)).toBe(0);
    expect(alpha(ink, 21, 10, 4)).toBe(255);
    expect(alpha(ink, 21, 11, 4)).toBeGreaterThan(60);
    expect(alpha(ink, 21, 11, 4)).toBeLessThan(200);
    expect(Array.from(ink.subarray((4 * 21 + 10) * 4, (4 * 21 + 10) * 4 + 3))).toEqual([0, 0, 0]);
  });

  it('adapts to uneven lighting that a single threshold cannot', () => {
    // Paper falls from 250 to 90 across the scan; lines are 80 darker than the paper around them.
    const width = 160;
    const paper = (x: number) => 250 - x;
    const source = scan(width, 9, (x) => (x === 20 || x === 140 ? paper(x) - 80 : paper(x)));
    const ink = extractInk(source, width, 9, { ...options, softness: 20 });
    expect(alpha(ink, width, 20, 4)).toBeGreaterThan(200);
    expect(alpha(ink, width, 140, 4)).toBeGreaterThan(200);
    expect(alpha(ink, width, 80, 4)).toBe(0);
    expect(alpha(ink, width, 150, 4)).toBe(0);
  });

  it('keeps the inside of a solid black area', () => {
    const source = scan(60, 60, (x, y) => (x >= 10 && x < 50 && y >= 10 && y < 50 ? 5 : 240));
    const ink = extractInk(source, 60, 60, options);
    expect(alpha(ink, 60, 30, 30)).toBe(255);
    expect(alpha(ink, 60, 2, 2)).toBe(0);
  });

  it('removes specks up to the given area and keeps lines', () => {
    const source = scan(30, 30, (x, y) => (y === 5 || (x >= 20 && x < 22 && y >= 20 && y < 22) ? 0 : 255));
    const kept = extractInk(source, 30, 30, { ...options, method: 'global' });
    const cleaned = extractInk(source, 30, 30, { ...options, method: 'global', despeckle: 4 });
    expect(alpha(kept, 30, 20, 20)).toBe(255);
    expect(alpha(cleaned, 30, 20, 20)).toBe(0);
    expect(alpha(cleaned, 30, 3, 5)).toBe(255);
  });

  it('works in a worker, off the window thread, where there is one', async () => {
    const terminate = vi.fn();
    const posted: unknown[] = [];
    vi.stubGlobal('Worker', class {
      onmessage: ((event: { data: Uint8ClampedArray }) => void) | null = null;
      postMessage(job: { rgba: Uint8ClampedArray; width: number; height: number; options: InkOptions }) {
        posted.push(job);
        queueMicrotask(() => this.onmessage!({ data: extractInk(job.rgba, job.width, job.height, job.options) }));
      }
      terminate = terminate;
    });
    const source = scan(3, 1, (x) => (x === 1 ? 0 : 255));
    const ink = await extractInkAsync(source, 3, 1, { ...options, method: 'global' });
    expect([alpha(ink, 3, 0, 0), alpha(ink, 3, 1, 0)]).toEqual([0, 255]);
    expect(posted).toHaveLength(1);
    expect(terminate).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    expect(alpha(await extractInkAsync(scan(1, 1, () => 0), 1, 1, options), 1, 0, 0)).toBe(255);
  });

  it('treats transparency as paper and recolours the ink', () => {
    const source = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 128]);
    const ink = extractInk(source, 3, 1, { ...options, method: 'global', color: [200, 10, 20] });
    expect(ink[3]).toBe(0);
    expect(Array.from(ink.subarray(4, 8))).toEqual([200, 10, 20, 255]);
    expect(ink[11]).toBeGreaterThan(0);
    expect(ink[11]).toBeLessThan(255);
  });
});

describe('scanned line art with the default edge, which follows the scan', () => {
  const { softness: _given, ...auto } = options;
  const defaults: InkOptions = { ...auto, window: 31 };
  /** How much of each pixel an antialiased line covers, around the column it sits on. */
  const coverage: Record<number, number> = { [-2]: 0.25, [-1]: 0.5, 0: 1, 1: 1, 2: 0.75 };
  const width = 80;
  const line = (paper: (x: number) => number, core: number) =>
    scan(width, 40, (x) => Math.round(paper(x) - (paper(40) - core) * (coverage[x - 40] ?? 0)));

  it.each([
    ['grey ink', () => 220, 90],
    ['grey ink on uneven paper', (x: number) => 240 - x / 2, 90],
    ['pencil', () => 235, 150],
    ['black ink', () => 250, 20],
  ])('makes the core of %s solid, its edges partial and the paper clear', (_name, paper, core) => {
    const ink = extractInk(line(paper, core), width, 40, defaults);
    const at = (dx: number) => alpha(ink, width, 40 + dx, 20);
    expect(Math.min(at(0), at(1))).toBeGreaterThanOrEqual(240);
    for (const dx of [-2, -1, 2]) {
      expect(at(dx)).toBeGreaterThanOrEqual(40);
      expect(at(dx)).toBeLessThanOrEqual(215);
    }
    expect(at(-2)).toBeLessThan(at(-1));
    expect(at(-1)).toBeLessThan(at(2));
    for (const x of [0, 20, 36, 44, 60, 79]) expect(alpha(ink, width, x, 20)).toBe(0);
  });

  it('leaves noisy paper without ink clear', () => {
    let seed = 7;
    const noisy = scan(120, 120, () => 228 + ((seed = (seed * 48271) % 2147483647) % 21));
    for (const method of ['adaptive', 'global'] as const) {
      const ink = extractInk(noisy, 120, 120, { ...defaults, method });
      expect(ink.some((value) => value > 0)).toBe(false);
    }
  });

  it('keeps grey lines solid beside black blots, and a faint line beside them visible', () => {
    const blot = (x: number, y: number) => x >= 100 && x < 112 && y >= 10 && y < 22;
    const source = scan(130, 90, (x, y) => (blot(x, y) ? 5 : x === 30 || x === 31 ? 90 : x === 70 ? 165 : 220));
    const ink = extractInk(source, 130, 90, defaults);
    expect(alpha(ink, 130, 30, 45)).toBeGreaterThanOrEqual(240);
    expect(alpha(ink, 130, 105, 15)).toBe(255);
    expect(alpha(ink, 130, 70, 45)).toBeGreaterThan(80);
    expect(alpha(ink, 130, 70, 45)).toBeLessThan(215);
  });

  it('keeps ink that is already on transparency as it is', () => {
    const source = new Uint8ClampedArray(41 * 4);
    source.set([0, 0, 0, 64, 0, 0, 0, 255, 0, 0, 0, 128], 19 * 4);
    const ink = extractInk(source, 41, 1, defaults);
    expect([18, 19, 20, 21, 22].map((x) => alpha(ink, 41, x, 0))).toEqual([0, 64, 255, 128, 0]);
  });

  it('cuts at the threshold with the global method, with a solid core and soft edges below it', () => {
    const ink = extractInk(line(() => 220, 90), width, 40, { ...defaults, method: 'global' });
    expect(alpha(ink, width, 40, 20)).toBeGreaterThanOrEqual(240);
    expect(alpha(ink, width, 42, 20)).toBeGreaterThanOrEqual(240 - 40);
    expect(alpha(ink, width, 39, 20)).toBeGreaterThanOrEqual(40);
    expect(alpha(ink, width, 39, 20)).toBeLessThanOrEqual(215);
    expect(alpha(ink, width, 20, 20)).toBe(0);
  });
});
