import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrushSettings, LayerItem, Point, VectorStroke } from '../../types/editor';

const native = vi.hoisted(() => ({
  commitNativeVectorEdit: vi.fn(async (..._args: unknown[]) => ({ modified: true, strokes: [], addedIds: [] })),
}));
vi.mock('../../utils/nativeEngineBridge', () => native);
vi.mock('../../utils/documentStore', () => ({ documentStore: { getActiveDocumentId: () => 'doc-1' } }));

import {
  commitVectorStrokeOrErase,
  deleteStroke,
  penStroke,
  recolorStroke,
  setStrokeWidth,
} from '../drawing/useVectorDrawing';

const knot = (x: number, y: number) => ({ x, y, pressure: 1, width: 4, timestamp: 0 });
const stroke = (id: string, points: [number, number][], extra: Partial<VectorStroke> = {}): VectorStroke => ({
  id,
  layerId: 'v1',
  tool: 'brush',
  knots: points.map(([x, y]) => knot(x, y)),
  color: '#123456',
  baseWidth: 4,
  opacity: 1,
  bounds: {
    minX: Math.min(...points.map((p) => p[0])),
    minY: Math.min(...points.map((p) => p[1])),
    maxX: Math.max(...points.map((p) => p[0])),
    maxY: Math.max(...points.map((p) => p[1])),
  },
  ...extra,
});

const brush = { size: 8, opacity: 0.5, hardness: 0.4, color: '#ff0000' } as BrushSettings;
const point = (x: number, y: number): Point => ({ x, y, pressure: 0.5, width: 6 }) as Point;

function draw(strokes: VectorStroke[], points: Point[], isEraser = false) {
  const layer = { id: 'v1', type: 'vector', vectorStrokes: strokes } as LayerItem;
  const result = commitVectorStrokeOrErase({
    activeLayer: layer,
    currentLayerId: 'v1',
    allPoints: points,
    bs: brush,
    isEraser,
    isPencil: false,
    strokeColor: '#ff0000',
    strokeId: 'new-1',
  });
  expect(layer.vectorStrokes).toBe(strokes);
  const call = native.commitNativeVectorEdit.mock.calls[0];
  return { result, call, edit: call?.[2] as { add?: VectorStroke[]; replace?: { id: string; with: VectorStroke[] }[] } };
}

beforeEach(() => vi.clearAllMocks());

describe('drawing on a vector layer by hand', () => {
  it('adds one stroke, without sending or mutating the other strokes', () => {
    const existing = [stroke('a', [[0, 0], [10, 10]])];
    const { call, edit } = draw(existing, [point(20, 20), point(60, 20), point(90, 40)]);
    expect(call.slice(0, 2)).toEqual(['doc-1', 'v1']);
    expect(edit.replace).toBeUndefined();
    expect(edit.add).toHaveLength(1);
    expect(edit.add![0]).toMatchObject({
      id: 'new-1', tool: 'brush', color: '#ff0000', baseWidth: 8, opacity: 0.5, hardness: 0.4,
    });
    expect(edit.add![0].knots[0]).toMatchObject({ x: 20, y: 20, width: 6 });
  });

  it('cuts only the stroke the eraser touches, keeping its style', () => {
    const cross = stroke('cut', [[0, 50], [50, 50], [100, 50]], { hardness: 0.3, name: 'strand' } as Partial<VectorStroke>);
    const other = stroke('keep', [[30, 0], [30, 100]]);
    const { edit } = draw([cross, other], [point(70, 40), point(70, 60)], true);
    expect(edit.add).toBeUndefined();
    expect(edit.replace).toHaveLength(1);
    const { id, with: pieces } = edit.replace![0];
    expect(id).toBe('cut');
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toMatchObject({ id: 'cut', color: '#123456', hardness: 0.3, name: 'strand' });
    expect(pieces[0].knots[pieces[0].knots.length - 1].x).toBeCloseTo(30);
  });

  it('erases along a curve, not along the straight line between its anchors', () => {
    const arch = stroke('arch', [[0, 100], [100, 100]], { curveType: 'bezier', tool: 'pen' });
    arch.knots[0].handleOut = { x: 0, y: 0 };
    arch.knots[1].handleIn = { x: 100, y: 0 };
    arch.bounds = { minX: 0, minY: 25, maxX: 100, maxY: 100 };
    // The straight chord between the anchors runs through here; the curve does not.
    draw([arch], [point(50, 100)], true);
    expect(native.commitNativeVectorEdit).not.toHaveBeenCalled();
    const { edit } = draw([arch], [point(50, 25)], true);
    expect(edit.replace![0].id).toBe('arch');
  });

  it('keeps the paint of a filled shape when its outline is cut', () => {
    const shape = stroke('shape', [[0, 0], [100, 0], [100, 100], [0, 100]], { closed: true, fillColor: '#00ff00' });
    const across = stroke('across', [[20, -40], [20, 140]]);
    const { edit } = draw([shape, across], [point(50, -5), point(50, 5)], true);
    const pieces = edit.replace![0].with;
    expect(pieces[0]).toMatchObject({ id: 'shape', color: 'none', fillColor: '#00ff00', closed: true });
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.slice(1).every((p) => !p.fillColor && p.color === '#123456' && p.id !== 'shape')).toBe(true);
    // The part of the outline that was under the eraser is gone.
    expect(pieces.slice(1).some((p) => p.knots.some((k) => k.y === 0 && k.x > 21))).toBe(false);
  });

  it('records nothing when the eraser touches no stroke', () => {
    draw([stroke('a', [[0, 0], [10, 10]])], [point(500, 500)], true);
    expect(native.commitNativeVectorEdit).not.toHaveBeenCalled();
  });
});

describe('editing one stroke by hand', () => {
  const styled = () =>
    stroke('s1', [[0, 0], [50, 0], [100, 0]], {
      fillColor: '#00ff00', closed: true, name: 'leaf', baseWidth: 4,
      contours: [{ knots: [knot(10, 10), knot(20, 10), knot(20, 20)] }],
    });
  const edited = () => native.commitNativeVectorEdit.mock.calls[0][2] as { replace: { id: string; with: VectorStroke[] }[] };

  it('moving an anchor keeps the stroke\'s ID, style and pressure widths', () => {
    const original = styled();
    original.knots[1].width = 9;
    const knots = original.knots.map((k, i) => (i === 1 ? { ...k, y: 30 } : k));
    const next = penStroke({
      original, layerId: 'v1', strokeId: 'other', knots, closed: true,
      color: '#ffffff', fillColor: null, width: 20, opacity: 0.1,
    });
    expect(next).toMatchObject({
      id: 's1', tool: 'brush', color: '#123456', baseWidth: 4, opacity: 1,
      fillColor: '#00ff00', name: 'leaf', closed: true, contours: original.contours,
    });
    expect(next.knots.map((k) => k.width)).toEqual([4, 9, 4]);
    expect(next.knots[1].y).toBe(30);
    expect(next.curveType).toBeUndefined();
  });

  it('a new pen path takes the pen settings', () => {
    const next = penStroke({
      layerId: 'v1', strokeId: 'n', knots: [knot(0, 0), knot(10, 10)], closed: false,
      color: '#ffffff', fillColor: null, width: 6, opacity: 0.5,
    });
    expect(next).toMatchObject({ id: 'n', tool: 'pen', curveType: 'bezier', color: '#ffffff', baseWidth: 6, opacity: 0.5 });
    expect(next.knots.map((k) => k.width)).toEqual([6, 6]);
  });

  it('deletes, recolours and changes the width of just that stroke', () => {
    const target = styled();
    target.knots[1].width = 8;
    deleteStroke('v1', target);
    expect(edited().replace).toEqual([{ id: 's1', with: [] }]);
    vi.clearAllMocks();
    recolorStroke('v1', target, '#ff00ff');
    expect(edited().replace[0].with[0]).toMatchObject({ id: 's1', color: '#ff00ff', fillColor: '#00ff00' });
    vi.clearAllMocks();
    recolorStroke('v1', { ...target, color: 'none' }, '#ff00ff');
    expect(edited().replace[0].with[0]).toMatchObject({ color: 'none', fillColor: '#ff00ff' });
    vi.clearAllMocks();
    setStrokeWidth('v1', target, 10);
    const wide = edited().replace[0].with[0];
    expect(wide.baseWidth).toBe(10);
    expect(wide.knots.map((k) => k.width)).toEqual([10, 20, 10]);
    expect(wide.contours![0].knots[0].width).toBe(10);
  });
});
