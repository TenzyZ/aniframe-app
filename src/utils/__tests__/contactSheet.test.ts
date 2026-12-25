import { describe, expect, it } from 'vitest';
import { addOnionGhosts, composeContactSheet, gridLayout, layoutContactSheet } from '../contactSheet';

const solid = (width: number, height: number, pixel: number[]) => {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set(pixel, i);
  return { width, height, rgba };
};

describe('contact sheet', () => {
  it.each([[1, 1920, 1080], [7, 1920, 1080], [24, 1920, 1080], [24, 1080, 1920], [3, 100, 100]])(
    'keeps %i frames of %ix%i within 1024 px',
    (count, width, height) => {
      const layout = layoutContactSheet(count, width, height, 1024);
      expect(layout.width).toBeLessThanOrEqual(1024);
      expect(layout.height).toBeLessThanOrEqual(1024);
      expect(layout.columns * layout.rows).toBeGreaterThanOrEqual(count);
      expect(layout.tileWidth).toBeLessThanOrEqual(width);
    }
  );

  it('places tiles in reading order with a label under each', () => {
    const layout = layoutContactSheet(2, 40, 40, 1024);
    const sheet = composeContactSheet(layout, [
      { image: solid(40, 40, [200, 0, 0, 255]), label: 'F0 X4' },
      { image: solid(40, 40, [0, 200, 0, 255]), label: 'F4 -' },
    ]);
    const at = (x: number, y: number) => [...sheet.rgba.slice((y * sheet.width + x) * 4, (y * sheet.width + x) * 4 + 3)];
    expect(at(6, 6)).toEqual([200, 0, 0]);
    expect(at(6 + layout.tileWidth + 6, 6)).toEqual([0, 200, 0]);
    // The top left pixel of the "F" under the first tile.
    expect(at(6, 6 + layout.tileHeight + 4)).toEqual([255, 255, 255]);
  });

  it('lays out set rows and columns, shrinking tiles to stay within the width', () => {
    const five = gridLayout(5, 2, 1920, 1080, 192);
    expect([five.tileWidth, five.tileHeight]).toEqual([192, 108]);
    const six = gridLayout(6, 2, 1920, 1080, 192);
    expect(six.width).toBeLessThanOrEqual(1024);
    expect(six.tileWidth).toBeGreaterThan(150);
    expect([six.columns, six.rows]).toEqual([6, 2]);
    // Swatches are drawn from one pixel, so tiles may grow.
    expect(gridLayout(2, 1, 1, 1, 64).tileWidth).toBe(64);
  });

  it('tints ghost paint and leaves the rest of the picture alone', () => {
    const picture = solid(2, 1, [255, 255, 255, 255]);
    picture.rgba.set([0, 0, 0, 255], 4);
    const ghost = solid(2, 1, [0, 0, 0, 255]);
    const out = addOnionGhosts(picture, [{ image: ghost, tint: [255, 0, 0] }]);
    expect([...out.rgba]).toEqual([255, 102, 102, 255, 0, 0, 0, 255]);
    const empty = addOnionGhosts(picture, [{ image: solid(2, 1, [0, 0, 0, 0]), tint: [255, 0, 0] }]);
    expect([...empty.rgba]).toEqual([...picture.rgba]);
  });
});
