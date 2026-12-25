import { describe, expect, it } from 'vitest';
import { finishMask, rasterizePolygon } from '../regionMask';

describe('region masks', () => {
  it('fills a rectangle with soft fractional edges', () => {
    const mask = rasterizePolygon([[0.5, 0], [2, 0], [2, 1], [0.5, 1]], 4, 2);
    expect([...mask]).toEqual([128, 255, 0, 0, 0, 0, 0, 0]);
  });

  it('inverts and feathers', () => {
    const hard = rasterizePolygon([[0, 0], [4, 0], [4, 1], [0, 1]], 8, 1);
    expect([...finishMask(hard.slice(), 8, 1, 0, true)]).toEqual([0, 0, 0, 0, 255, 255, 255, 255]);
    const soft = finishMask(hard, 8, 1, 2, false);
    expect(soft[3]).toBeLessThan(255);
    expect(soft[4]).toBeGreaterThan(0);
  });
});
