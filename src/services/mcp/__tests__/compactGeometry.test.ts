import { expect, it, vi } from 'vitest';
import { expandStrokeGeometry } from '../compactGeometry';
import { toNativeStrokes } from '../mcpDispatcher';
import { MCP_LIMITS } from '../mcpSchema';
import { editor, layer } from './layerToolsFixture';

it('renders tuples with pressure exactly like legacy point objects', () => {
  const compact = [{ size: 4, points: [[1, 2], [3, 4, 0]] }];
  const legacy = [{ size: 4, points: [{ x: 1, y: 2 }, { x: 3, y: 4, pressure: 0 }] }];
  expect(toNativeStrokes(expandStrokeGeometry({ strokes: compact }).strokes)).toEqual(toNativeStrokes(legacy));
});

it('reuses one polyline at different positions and with different brush sizes', async () => {
  const e = editor([layer('ink')]);
  e.adapter.drawStrokes = vi.fn(async () => ({ modified: true }));
  const result = await e.call('draw_strokes', expandStrokeGeometry({
    layerId: 'ink',
    geometry: [{ id: 'lash', points: [[0, 0, 0], [3, 8]] }],
    strokes: [{ size: 4, geometryId: 'lash' }, { size: 2, geometryId: 'lash', dx: 5, dy: -1 }],
  }));
  expect(result.structuredContent?.error).toBeUndefined();
  expect(e.adapter.drawStrokes).toHaveBeenCalledWith(expect.anything(), 'ink', [
    expect.objectContaining({ size: 4, points: [{ x: 0, y: 0, pressure: 0 }, { x: 3, y: 8, pressure: 1 }] }),
    expect.objectContaining({ size: 2, points: [{ x: 5, y: -1, pressure: 0 }, { x: 8, y: 7, pressure: 1 }] }),
  ], []);
});

it('preserves object points and zero pressure alongside tuples, without mutating the input', () => {
  const source = { x: 1, y: 5, pressure: 0 };
  const stroke = { tool: 'pen', size: 5, dx: 0.5, points: [source, [7, 9, 1]] };
  const { strokes } = expandStrokeGeometry({ strokes: [stroke] });
  expect(toNativeStrokes(strokes)[0].points).toEqual([
    { x: 1.5, y: 5, pressure: 0.7 }, { x: 7.5, y: 9, pressure: 1 },
  ]);
  expect(source.x).toBe(1);
});

it.each([
  [1], [1, 2, 0, 3], [1, NaN], [Infinity, 2], ['1', 2], [1, 2, null], [1, 2, -0.01], [1, 2, 1.1],
  { x: 1, y: 2, extra: true }, { x: 0, y: NaN }, null,
].map((bad) => ({ bad })))('rejects malformed points: $bad', ({ bad }) => {
  expect(() => expandStrokeGeometry({ strokes: [{ size: 2, points: [bad] }] })).toThrow(/points/);
});

it('counts every placement and reflection without amplifying unbounded input', () => {
  const points = Array(MCP_LIMITS.maxPointsTotal / 4).fill([4, 2]);
  const geometry = [{ id: 'a', points }];
  const mirror = { axis: 'vertical', at: 0 };
  const stroke = { size: 1, geometryId: 'a' };
  expect(() => expandStrokeGeometry({ geometry, mirror, strokes: [stroke, stroke] })).not.toThrow();
  expect(() => expandStrokeGeometry({ geometry, mirror, strokes: [stroke, stroke, stroke] })).toThrow(/4096/);
  expect(() => expandStrokeGeometry({ geometry, mirror, strokes: Array(33).fill(stroke) })).toThrow(/mirror/);
  expect(() => expandStrokeGeometry({
    geometry: [{ id: 'a', points: Array(4096).fill([1, 2]) }, { id: 'b', points: [[1, 1]] }],
    strokes: [stroke],
  })).toThrow(/4096/);
});

it('rejects duplicate, missing, ambiguous, recursive and out-of-range placements', () => {
  const a = { id: 'a', points: [[1, 2]] };
  const stroke = { size: 1, geometryId: 'a' };
  expect(() => expandStrokeGeometry({ geometry: [a, a], strokes: [stroke] })).toThrow(/Duplicate/);
  expect(() => expandStrokeGeometry({ strokes: [stroke] })).toThrow(/Unknown/);
  expect(() => expandStrokeGeometry({ geometry: [a], strokes: [{ ...stroke, points: a.points }] })).toThrow(/exactly one/);
  expect(() => expandStrokeGeometry({ geometry: [{ ...a, geometryId: 'a' }], strokes: [stroke] })).toThrow(/known field/);
  expect(() => expandStrokeGeometry({ geometry: [a], strokes: [{ ...stroke, dx: MCP_LIMITS.maxCoordinate }] })).toThrow(/at most/);
});
