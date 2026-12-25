import { describe, expect, it } from 'vitest';
import { PANEL_ASPECTS, fitRect, layoutStoryboard, paintStoryboardPage, wrapText, type Rect } from '../storyboardLayout';

const notes = (count: number, lines = ['C01 · 48 frames', 'Camera: wide', 'Action: she runs across the yard']) =>
  Array.from({ length: count }, () => lines);

const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe('storyboard layout', () => {
  it.each([
    [1920, 1080, 1], [1920, 1080, 6], [1920, 1080, 24], [1080, 1920, 9], [4096, 4096, 24], [800, 600, 12],
  ])('fits %ix%i with %i panels without overlaps, in every shape', (width, height, count) => {
    for (const aspect of Object.values(PANEL_ASPECTS)) {
      const layout = layoutStoryboard(width, height, aspect, notes(count))!;
      expect(layout.panels).toHaveLength(count);
      const blocks = layout.panels.map(({ picture, text, lines }) => {
        expect(picture.width / picture.height).toBeCloseTo(aspect, 0);
        expect(text.y).toBeGreaterThan(picture.y + picture.height);
        return {
          x: text.x,
          y: picture.y,
          width: text.width,
          height: text.y - picture.y + Math.ceil(lines.length * layout.fontSize * 1.25),
        };
      });
      for (const [i, block] of blocks.entries()) {
        expect(block.x).toBeGreaterThanOrEqual(0);
        expect(block.x + block.width).toBeLessThanOrEqual(width);
        expect(block.y + block.height).toBeLessThanOrEqual(height);
        for (const other of blocks.slice(i + 1)) expect(overlaps(block, other)).toBe(false);
      }
      expect(layout.fontSize).toBeGreaterThanOrEqual(10);
    }
  });

  it('lines the notes up with the picture, and keeps the cell width under a tall one', () => {
    for (const aspect of [16 / 9, 4 / 3]) {
      for (const { picture, text } of layoutStoryboard(1920, 1080, aspect, notes(6))!.panels) {
        expect(text).toMatchObject({ x: picture.x, width: picture.width });
      }
    }
    for (const { picture, text } of layoutStoryboard(1920, 1080, 9 / 16, notes(2))!.panels) {
      expect(text.width).toBeGreaterThan(picture.width * 1.5);
      expect(text.x + text.width / 2).toBeCloseTo(picture.x + picture.width / 2, -1);
    }
  });

  it('shortens notes that do not fit and says so', () => {
    const layout = layoutStoryboard(640, 360, 16 / 9, notes(12, ['C01', 'word '.repeat(300)]))!;
    expect(layout.panels[0].truncated).toBe(true);
    expect(layout.panels[0].lines.join('\n')).toMatch(/…$/);
    expect(layoutStoryboard(1920, 1080, 16 / 9, notes(2))!.panels[0].truncated).toBe(false);
  });

  it('gives up when the canvas is too small', () => {
    expect(layoutStoryboard(100, 100, 16 / 9, notes(24))).toBeNull();
  });

  it('wraps at spaces, splits long words and gives wide characters more room', () => {
    expect(wrapText('one two three', 5)).toEqual(['one two', 'three']);
    expect(wrapText('abcdefghij', 3)).toEqual(['abcde', 'fghij']);
    expect(wrapText('あいうえおか', 3)).toEqual(['あいう', 'えおか']);
  });

  it('centres the biggest rectangle of an aspect', () => {
    expect(fitRect({ x: 0, y: 0, width: 100, height: 100 }, 2)).toEqual({ x: 0, y: 25, width: 100, height: 50 });
  });

  it('paints a white page with a border outside each picture', () => {
    const rgba = paintStoryboardPage(10, 10, [{ x: 2, y: 2, width: 4, height: 4 }]);
    const at = (x: number, y: number) => [...rgba.slice((y * 10 + x) * 4, (y * 10 + x) * 4 + 4)];
    expect(at(0, 0)).toEqual([255, 255, 255, 255]);
    expect(at(1, 1)).toEqual([51, 51, 51, 255]);
    expect(at(6, 6)).toEqual([51, 51, 51, 255]);
    expect(at(2, 2)).toEqual([255, 255, 255, 255]);
    expect(at(5, 5)).toEqual([255, 255, 255, 255]);
    expect(at(7, 7)).toEqual([255, 255, 255, 255]);
  });
});
