import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTestXml } from '../../../utils/__tests__/svgTestXml';
import type { LayerItem, VectorStroke } from '../../../types/editor';
import { computeMcpRevision, dispatchMcpTool, type McpEditorAdapter, type McpEditorSnapshot } from '../mcpDispatcher';
import { layer } from './layerToolsFixture';

const stroke = (id: string, points: [number, number][], extra: Partial<VectorStroke> = {}): VectorStroke => ({
  id,
  layerId: 'hair',
  tool: 'brush',
  knots: points.map(([x, y]) => ({ x, y, pressure: 1, width: 4, timestamp: 0 })),
  color: '#112233',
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

type Edit = {
  add?: VectorStroke[];
  replace?: { id: string; with: VectorStroke[] }[];
  front?: string[];
  back?: string[];
};

function editor(strokes: VectorStroke[] = []) {
  let history = 1;
  const layers: LayerItem[] = [
    layer('hair', { type: 'vector', vectorStrokes: strokes }),
    layer('ink'),
  ];
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 800, height: 600, colorMode: 'color', layers, activeLayerId: 'ink', timeline: null,
  };
  const commit = vi.fn(async (_docId: string, _layerId: string, _edit: Edit, _label: string) => {
    history++;
    return { modified: true, addedIds: (_edit.add ?? []).map((s, i) => s.id || `new-${i}`) };
  });
  const addLayer = vi.fn(async (_docId: string, _request: { name: string; aboveLayerId: string | null }, edit: Edit) => {
    history++;
    return { layerId: 'fresh', addedIds: (edit.add ?? []).map((_, i) => `new-${i}`) };
  });
  const undoTo = vi.fn(async (_docId: string, index: number) => {
    history = index;
  });
  const readImage = vi.fn(async (_path: string) => new TextEncoder().encode('<svg width="8" height="8"><circle r="3"/></svg>'));
  const adapter = {
    getActiveDocId: () => 'doc-1',
    getSnapshot: () => snapshot,
    getHistoryKey: async () => `${history}:e${history}`,
    getHistoryPosition: async (_docId: string, id: string) => Number(id.slice(1)),
    getBusyReason: async () => null,
    isLayerEffectivelyVisible: (id: string) => snapshot.layers.find((l) => l.id === id)?.visible ?? false,
    getColors: () => ({ foreground: '#aa3311', background: '#ffffff', recent: [], palettes: [] }),
    afterAgentEdit: vi.fn(),
    undoTo,
    groups: { vector: { commit, addLayer }, files: { readImage } },
  } as unknown as McpEditorAdapter;
  const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (name: string, args: Record<string, unknown>, options = {}) =>
    dispatchMcpTool(ctx, name, { expectedRevision: await revision(), ...args }, adapter, options);
  const read = (args: Record<string, unknown>) => dispatchMcpTool(ctx, 'vector_list', args, adapter);
  const error = async (name: string, args: Record<string, unknown>) => {
    const res = await call(name, args);
    return res.isError ? String(res.structuredContent?.error) : '';
  };
  return { adapter, snapshot, commit, addLayer, undoTo, call, read, error, readImage };
}

const edit = (e: ReturnType<typeof editor>) => e.commit.mock.calls[0][2];

describe('svg_import', () => {
  const data = '<svg width="20" height="10"><line id="ink" x2="5" y2="4" stroke="currentColor"/><text>note</text></svg>';
  beforeEach(() => {
    vi.stubGlobal('DOMParser', class {
      parseFromString(xml: string, mime: string) {
        expect(mime).toBe('image/svg+xml');
        return { documentElement: parseTestXml(xml), getElementsByTagName: () => [] };
      }
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('imports inline XML as editable strokes with placement, IDs and a list of omissions', async () => {
    const e = editor();
    const res = await e.call('svg_import', { layerId: 'hair', data, fit: 'original', x: 10, y: 20 });
    expect(res.structuredContent).toMatchObject({
      layerId: 'hair', ids: ['new-0'], skipped: [{ what: 'line ends drawn round', count: 1 }, { what: 'text', count: 1 }],
    });
    expect(edit(e).add![0]).toMatchObject({
      name: 'ink', color: '#aa3311', knots: [{ x: 10, y: 20 }, { x: 15, y: 24 }],
    });
    expect(e.commit).toHaveBeenCalledTimes(1);
    expect(e.readImage).not.toHaveBeenCalled();
    expect(e.snapshot.activeLayerId).toBe('ink');
  });

  it('only reads local SVG paths with file consent, and creates the layer and contents together', async () => {
    const e = editor();
    const args = { newLayer: { name: 'Logo', aboveLayerId: 'ink' }, path: 'C:/logo.svg' };
    expect((await e.call('svg_import', args)).isError).toBe(true);
    expect((await e.call('svg_import', args, { noFileConsent: true })).isError).toBe(true);
    expect((await e.call('svg_import', { ...args, path: 'C:/private.png' }, { link: true })).isError).toBe(true);
    expect(e.readImage).not.toHaveBeenCalled();
    const res = await e.call('svg_import', args, { link: true });
    expect(res.structuredContent).toMatchObject({ layerId: 'fresh', ids: ['new-0'], skipped: [] });
    expect(e.readImage).toHaveBeenCalledWith(args.path);
    expect(e.addLayer).toHaveBeenCalledTimes(1);
    expect(e.addLayer.mock.calls[0][1]).toEqual(args.newLayer);
    expect(e.commit).not.toHaveBeenCalled();
  });

  it('refuses ambiguous input, non-vector layers and invalid SVG without creating anything', async () => {
    const e = editor();
    for (const args of [
      { data, path: 'C:/x.svg', layerId: 'hair' }, { layerId: 'hair' }, { data }, { data, layerId: 'ink' },
      { data, layerId: 'hair', newLayer: { name: 'Two' } }, { data: '<html/>', newLayer: { name: 'Empty' } },
    ]) expect(await e.error('svg_import', args)).toMatch(/nothing was changed/i);
    expect(e.commit).not.toHaveBeenCalled();
    expect(e.addLayer).not.toHaveBeenCalled();
    expect(e.readImage).not.toHaveBeenCalled();
  });

  it('rechecks the artist and access after reading, before committing a single stroke', async () => {
    const e = editor();
    let revoked = false;
    e.readImage.mockImplementationOnce(async () => {
      revoked = true;
      return new TextEncoder().encode(data);
    });
    const res = await e.call('svg_import', { path: 'C:/x.svg', layerId: 'hair' }, { link: true, isRevoked: () => revoked });
    expect(res.structuredContent?.error).toMatch(/turned off/i);
    expect(e.commit).not.toHaveBeenCalled();
  });
});

describe('vector_draw', () => {
  it('turns compact points, handles and holes into strokes on the layer it names', async () => {
    const e = editor();
    const res = await e.call('vector_draw', {
      layerId: 'hair',
      strokes: [
        { points: [[10, 10], [50, 20, 0.5], [90, 10]], width: 8, name: 'fringe' },
        {
          points: [{ x: 0, y: 0, out: [20, -10] }, { x: 100, y: 0, in: [80, -10] }, [50, 80]],
          closed: true, color: 'none', fill: '#ffcc00', fillRule: 'evenodd', holes: [[[40, 10], [60, 10], [50, 30]]],
        },
        { points: [[0, 0], [10, 0], [10, 10]], straight: true },
      ],
    });
    expect(res.isError).toBeFalsy();
    expect(e.commit).toHaveBeenCalledTimes(1);
    expect(e.commit.mock.calls[0].slice(0, 2)).toEqual(['doc-1', 'hair']);
    const [fringe, shape, corner] = edit(e).add!;
    expect(fringe).toMatchObject({ id: '', tool: 'pen', color: '#AA3311', baseWidth: 8, opacity: 1, closed: false, name: 'fringe' });
    expect(fringe.curveType).toBeUndefined();
    expect(fringe.knots.map((k) => [k.x, k.y, k.pressure, k.width])).toEqual([[10, 10, 1, 8], [50, 20, 0.5, 4], [90, 10, 1, 8]]);
    expect(shape).toMatchObject({ color: 'none', fillColor: '#FFCC00', fillRule: 'evenodd', curveType: 'bezier', closed: true });
    expect(shape.knots[0].handleOut).toEqual({ x: 20, y: -10 });
    expect(shape.knots[1].handleIn).toEqual({ x: 80, y: -10 });
    expect(shape.contours![0].knots).toHaveLength(3);
    expect(corner.curveType).toBe('bezier');
    expect(res.structuredContent).toMatchObject({ layerId: 'hair', ids: ['new-0', 'new-1', 'new-2'] });
    expect(e.snapshot.activeLayerId).toBe('ink');
    expect((await e.call('agent_undo', {})).isError).toBeFalsy();
  });

  it('refuses a hole whose points make no sense, although the tool list does not spell them out', async () => {
    const e = editor();
    const points = [[0, 0], [40, 0], [40, 40]];
    for (const hole of [[[1]], [{ x: 5 }], [[1, 'a']], [{ x: 1, y: 1, in: ['a', 2] }], [{ x: 1, y: 1, out: [3] }], ['x'], [null]]) {
      expect(await e.error('vector_draw', { layerId: 'hair', strokes: [{ points, fill: '#112233', holes: [hole] }] }), JSON.stringify(hole)).toMatch(/holes\[0\]/);
    }
    expect(e.commit).not.toHaveBeenCalled();
    const curved = [{ x: 10, y: 10, out: [14, 6] }, [20, 10, 0.5], { x: 15, y: 20, in: [18, 20] }];
    expect(await e.error('vector_draw', { layerId: 'hair', strokes: [{ points, fill: '#112233', holes: [curved] }] })).toBe('');
    expect(edit(e).add![0].contours![0].knots).toMatchObject([{ x: 10, handleOut: { x: 14, y: 6 } }, { y: 10, pressure: 0.5 }, { handleIn: { x: 18, y: 20 } }]);
  });

  it('makes a new vector layer in the same step', async () => {
    const e = editor();
    const res = await e.call('vector_draw', {
      newLayer: { name: 'Lines', aboveLayerId: 'ink' }, strokes: [{ points: [[1, 1], [9, 9]] }],
    });
    expect(e.addLayer).toHaveBeenCalledWith('doc-1', { name: 'Lines', aboveLayerId: 'ink' }, expect.anything(), expect.any(String));
    expect(res.structuredContent).toMatchObject({ layerId: 'fresh', ids: ['new-0'] });
    expect(e.commit).not.toHaveBeenCalled();
  });

  it('refuses what cannot take strokes, saying nothing changed', async () => {
    const e = editor();
    const strokes = [{ points: [[1, 1], [9, 9]] }];
    expect(await e.error('vector_draw', { layerId: 'ink', strokes })).toMatch(/raster layer.*Nothing was changed/);
    expect(await e.error('vector_draw', { strokes })).toMatch(/layerId or newLayer/);
    expect(await e.error('vector_draw', { layerId: 'hair', newLayer: { name: 'x' }, strokes })).toMatch(/layerId or newLayer/);
    expect(await e.error('vector_draw', { newLayer: { name: 'x', aboveLayerId: 'gone' }, strokes })).toMatch(/gone/);
    expect(await e.error('vector_draw', { layerId: 'hair', strokes: [{ points: [[1]] }] })).not.toBe('');
    e.snapshot.layers[0].locked = true;
    expect(await e.error('vector_draw', { layerId: 'hair', strokes })).toMatch(/locked/);
    expect(e.commit).not.toHaveBeenCalled();
  });
});

describe('vector_list', () => {
  const strands = () => [
    stroke('a', [[0, 0], [10, 10]], { name: 'left' } as Partial<VectorStroke>),
    stroke('b', [[100, 100], [120, 140]]),
    stroke('c', [[300, 300], [320, 320]], { closed: true, fillColor: '#ff0000' }),
  ];

  it('describes strokes by ID, filtered by area or IDs and paged', async () => {
    const e = editor(strands());
    const all = await e.read({ layerId: 'hair' });
    expect(all.structuredContent).toMatchObject({ total: 3, strokes: [
      { id: 'a', name: 'left', color: '#112233', width: 4, points: 2, closed: false, bounds: [0, 0, 10, 10] },
      { id: 'b' }, { id: 'c', fill: '#ff0000', closed: true },
    ] });
    expect(all.structuredContent).not.toHaveProperty('nextOffset');
    const near = await e.read({ layerId: 'hair', area: { x: 90, y: 90, width: 20, height: 20 } });
    expect(near.structuredContent).toMatchObject({ total: 1, strokes: [{ id: 'b' }] });
    const page = await e.read({ layerId: 'hair', limit: 2 });
    expect(page.structuredContent).toMatchObject({ total: 3, nextOffset: 2 });
    const rest = await e.read({ layerId: 'hair', offset: 2 });
    expect(rest.structuredContent).toMatchObject({ strokes: [{ id: 'c' }] });
    const geometry = await e.read({ layerId: 'hair', ids: ['b'], points: true });
    expect(geometry.structuredContent).toMatchObject({ strokes: [{ id: 'b', geometry: [[100, 100], [120, 140]] }] });
    expect((await e.read({ layerId: 'hair', ids: ['zz'] })).isError).toBe(true);
  });

  it('includes the far edge of a stroke at fractional coordinates', async () => {
    const e = editor([stroke('a', [[0.5, -3.2], [10.5, 2.8]])]);
    const result = await e.read({ layerId: 'hair', area: { x: 10.25, y: 2.5, width: 1, height: 1 } });
    expect(result.structuredContent).toMatchObject({ total: 1, strokes: [{ id: 'a', bounds: [0, -4, 11, 7] }] });
  });

  it('never floods the answer with a big layer', async () => {
    const long = Array.from({ length: 3000 }, (_, i) => [i % 700, i % 500] as [number, number]);
    const e = editor([stroke('a', long), stroke('b', long), stroke('c', long)]);
    const res = await e.read({ layerId: 'hair', points: true });
    expect(res.structuredContent).toMatchObject({ total: 3, nextOffset: 1 });
    expect((res.structuredContent as { strokes: unknown[] }).strokes).toHaveLength(1);
  });
});

describe('vector_edit', () => {
  const strands = () => [
    stroke('s1', [[10, 10], [10, 90]]),
    stroke('s2', [[50, 10], [50, 90]]),
    stroke('s3', [[90, 10], [90, 90]]),
  ];

  it('corrects one strand and sends nothing about the others', async () => {
    const e = editor(strands());
    const res = await e.call('vector_edit', {
      layerId: 'hair', changes: [{ id: 's2', points: [[50, 10], [70, 50], [50, 90]] }],
    });
    expect(res.isError).toBeFalsy();
    expect(edit(e)).toEqual({ replace: [{ id: 's2', with: [expect.objectContaining({ id: 's2' })] }] });
    const next = edit(e).replace![0].with[0];
    expect(next.knots.map((k) => [k.x, k.y, k.width])).toEqual([[50, 10, 4], [70, 50, 4], [50, 90, 4]]);
    expect(next.color).toBe('#112233');
  });

  it('moves, scales, rotates, restyles, reorders and deletes by ID in one step', async () => {
    const e = editor(strands());
    await e.call('vector_edit', {
      layerId: 'hair',
      changes: [
        { id: 's1', move: [5, -5] },
        { id: 's1', color: '#FF0000', width: 8, opacity: 0.5, fill: '#00ff00' },
        { id: 's2', scale: 2, about: [50, 10] },
        { id: 's2', rotate: 90, about: [50, 10], order: 'front' },
        { id: 's3', delete: true },
      ],
    });
    expect(e.commit).toHaveBeenCalledTimes(1);
    const [s1, s2, s3] = edit(e).replace!;
    expect(s1.with[0]).toMatchObject({ color: '#FF0000', baseWidth: 8, opacity: 0.5, fillColor: '#00FF00' });
    expect(s1.with[0].knots.map((k) => [k.x, k.y, k.width])).toEqual([[15, 5, 8], [15, 85, 8]]);
    // Twice as long from the top anchor, then a quarter turn clockwise: it points left.
    const end = s2.with[0].knots[1];
    expect([end.x, end.y]).toEqual([expect.closeTo(-110, 6), expect.closeTo(10, 6)]);
    expect(s2.with[0].baseWidth).toBe(8);
    expect(s3).toEqual({ id: 's3', with: [] });
    expect(edit(e).front).toEqual(['s2']);
  });

  it('changes nothing when one ID is unknown', async () => {
    const e = editor(strands());
    const message = await e.error('vector_edit', { layerId: 'hair', changes: [{ id: 's1', delete: true }, { id: 'nope', delete: true }] });
    expect(message).toMatch(/nope.*Nothing was changed/);
    expect(await e.error('vector_edit', { layerId: 'hair', changes: [{ id: 's1' }] })).toMatch(/Nothing was changed/);
    expect(await e.error('vector_edit', { layerId: 'hair', changes: [{ id: 's1', delete: true }, { id: 's1', move: [1, 1] }] })).toMatch(/deleted/);
    expect(e.commit).not.toHaveBeenCalled();
  });
});

describe('batch_edit with vector layers', () => {
  it('puts a new layer above one an earlier step made', async () => {
    const e = editor();
    e.addLayer.mockImplementationOnce(async () => {
      e.snapshot.layers.unshift(layer('fresh', { type: 'vector' }));
      return { layerId: 'fresh', addedIds: ['new-0'] };
    });
    const strokes = [{ points: [[1, 1], [9, 9]] }];
    const steps = [
      { tool: 'vector_draw', arguments: { newLayer: { name: 'Hair' }, strokes }, as: 'hair' },
      { tool: 'vector_draw', arguments: { newLayer: { name: 'Shine', aboveLayerId: '$hair' }, strokes } },
    ];
    expect(await e.error('batch_edit', { steps })).toBe('');
    expect(e.addLayer.mock.calls[1][1]).toEqual({ name: 'Shine', aboveLayerId: 'fresh' });
  });
});

describe('layer_delete', () => {
  it('removes a vector layer like any other', async () => {
    const e = editor([stroke('s1', [[10, 10], [10, 90]])]);
    const deleteLayer = vi.fn(async () => {});
    Object.assign(e.adapter, { deleteLayer });
    expect((await e.call('layer_delete', { layerId: 'hair' })).structuredContent).toMatchObject({ deletedLayerIds: ['hair'] });
    expect(deleteLayer).toHaveBeenCalledWith('doc-1', 'hair');
  });
});
