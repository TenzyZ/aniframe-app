import { describe, expect, it, vi } from 'vitest';
import type { LayerItem, VectorStroke } from '../../../types/editor';
import { createDefaultAnimationTimeline } from '../../../utils/animationEngine';
import { buildMcpToolDefinitions } from '../mcpCatalog';
import {
  computeMcpRevision,
  dispatchMcpTool,
  type McpEditorAdapter,
  type McpEditorSnapshot,
} from '../mcpDispatcher';
import type { DispatchOptions } from '../mcpToolKit';
import type { CopyRegionAdapter, CopyRegionRequest } from '../tools/copyRegion';
import { layer } from './layerToolsFixture';

// The tool registry belongs to someone else: this adds the tool whether or not it is listed there yet.
vi.mock('../tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools')>();
  const { copyRegionTools } = await import('../tools/copyRegion');
  const others = actual.MCP_TOOL_MODULES.filter((tool) => !copyRegionTools.some((own) => own.name === tool.name));
  return { ...actual, MCP_TOOL_MODULES: [...others, ...copyRegionTools] };
});

const stroke = (id: string, points: [number, number][], extra: Partial<VectorStroke> = {}): VectorStroke => ({
  id,
  layerId: 'lines',
  tool: 'brush',
  knots: points.map(([x, y]) => ({ x, y, pressure: 1, width: 4, timestamp: 0 })),
  color: '#112233',
  baseWidth: 4,
  opacity: 1,
  bounds: {
    minX: Math.min(...points.map((p) => p[0])) - 2,
    minY: Math.min(...points.map((p) => p[1])) - 2,
    maxX: Math.max(...points.map((p) => p[0])) + 2,
    maxY: Math.max(...points.map((p) => p[1])) + 2,
  },
  ...extra,
});

const STROKES = [
  stroke('eye', [[10, 10], [30, 10]]),
  stroke('mouth', [[300, 300], [340, 310]]),
  stroke('face', [[0, 0], [400, 0], [400, 400], [0, 400]], { closed: true, fillColor: '#ffeecc' }),
  stroke('gone', [[12, 12], [20, 12]], { deleted: true }),
];

function editor(extra: LayerItem[] = [], options: DispatchOptions = {}) {
  let history = 1;
  const layers: LayerItem[] = [
    layer('art'),
    layer('ink'),
    layer('lines', { type: 'vector', vectorStrokes: STROKES }),
    layer('hair', { type: 'vector', vectorStrokes: [] }),
    ...extra,
  ];
  const snapshot: McpEditorSnapshot = {
    docId: 'doc-1', name: 'Doc', width: 800, height: 600, colorMode: 'color', layers, activeLayerId: 'ink', timeline: null,
  };
  const dirtyRect = { x: 5, y: 6, width: 7, height: 8 };
  const copyPixels = vi.fn<CopyRegionAdapter['copyPixels']>(async (_docId, _request, stillAllowed) => {
    await stillAllowed();
    history++;
    return { modified: true, dirtyRect };
  });
  const commit = vi.fn(async (_docId: string, _layerId: string, edit: { add?: VectorStroke[] }, _label: string) => {
    history++;
    return { addedIds: (edit.add ?? []).map((_, i) => `new-${i}`) };
  });
  const undoTo = vi.fn(async (_docId: string, index: number) => {
    history = index;
  });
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
    groups: { copyRegion: { copyPixels }, vector: { commit } },
  } as unknown as McpEditorAdapter;
  const ctx = { sessionId: 's1', requestId: 'q1', docId: 'doc-1' };
  const revision = async () => computeMcpRevision(snapshot, await adapter.getHistoryKey('doc-1'));
  const call = async (args: Record<string, unknown>) =>
    dispatchMcpTool(ctx, 'layer_copy_region', { expectedRevision: await revision(), ...args }, adapter, options);
  const error = async (args: Record<string, unknown>) => {
    const res = await call(args);
    return res.isError ? String(res.structuredContent?.error) : '';
  };
  const bump = () => history++;
  return { adapter, snapshot, copyPixels, commit, undoTo, ctx, call, error, revision, bump };
}

const pixels = { layerId: 'art', targetLayerId: 'ink' };
const strokes = { layerId: 'lines', targetLayerId: 'hair' };
const request = (e: ReturnType<typeof editor>): CopyRegionRequest => e.copyPixels.mock.calls[0][1];
const added = (e: ReturnType<typeof editor>): VectorStroke[] => e.commit.mock.calls[0][2].add!;
const rectangle = (x: number, y: number, width: number, height: number, extra = {}) =>
  ({ shape: 'rectangle', x, y, width, height, ...extra });

describe('layer_copy_region', () => {
  it('stays small in the tool list', () => {
    const definition = buildMcpToolDefinitions('link').find((tool) => tool.name === 'layer_copy_region')!;
    expect(definition.title).toBe('Copy part of a layer');
    expect(JSON.stringify(definition).length).toBeLessThan(1010);
  });

  it('copies the whole layer on top, unmoved, unless told otherwise', async () => {
    const e = editor();
    const res = await e.call(pixels);
    expect(request(e)).toEqual({ sourceId: 'art', targetId: 'ink', region: null, dx: 0, dy: 0, replace: false });
    expect(res.structuredContent).toMatchObject({ targetLayerId: 'ink', x: 5, y: 6, width: 7, height: 8, modified: true });
  });

  it('passes the region, the offset and the mode on', async () => {
    const e = editor();
    await e.call({ layerId: 'art', targetLayerId: 'art', region: rectangle(1, 2, 3, 4, { feather: 2 }), dx: -40, dy: 12, mode: 'replace' });
    expect(request(e)).toEqual({
      sourceId: 'art', targetId: 'art', dx: -40, dy: 12, replace: true,
      region: { shape: 'rectangle', x: 1, y: 2, width: 3, height: 4, expand: 0, feather: 2, invert: false },
    });
  });

  it('refuses arguments it cannot use', async () => {
    const e = editor();
    for (const bad of [
      { layerId: 'art' },
      { ...pixels, dx: 1.5 },
      { ...pixels, mode: 'add' },
      { ...pixels, region: { shape: 'rectangle', x: 1 } },
      { ...pixels, layerId: 'nope' },
      { ...pixels, targetLayerId: 'nope' },
    ]) {
      expect(await e.error(bad), JSON.stringify(bad)).not.toBe('');
    }
    expect(e.copyPixels).not.toHaveBeenCalled();
  });

  it.each([
    [layer('target', { locked: true }), /locked/],
    [layer('target', { parentId: 'locked-folder' }), /locked/],
    [layer('target', { alphaLocked: true }), /transparency locked/],
    [layer('target', { visible: false }), /hidden/],
    [layer('target', { type: 'text' }), /only paint on raster/],
    [layer('target', { isToneLayer: true }), /tone/],
    [layer('layer-bg'), /Background/],
  ])('does not paint a protected target (%#)', async (target, message) => {
    const e = editor([target, layer('locked-folder', { type: 'folder', locked: true })]);
    expect(await e.error({ layerId: 'art', targetLayerId: target.id })).toMatch(message);
    expect(e.copyPixels).not.toHaveBeenCalled();
  });

  it('copies from any layer with pixels, locked or not, and from nothing else', async () => {
    const extra = [
      layer('locked', { locked: true }), layer('label', { type: 'text' }), layer('layer-bg'),
      layer('folder', { type: 'folder' }), layer('adjust', { type: 'adjustment' }),
    ];
    for (const layerId of ['locked', 'label', 'layer-bg', 'lines']) {
      expect(await editor(extra).error({ layerId, targetLayerId: 'ink' }), layerId).toBe('');
    }
    for (const layerId of ['folder', 'adjust']) {
      expect(await editor(extra).error({ layerId, targetLayerId: 'ink' }), layerId).toMatch(/no pixels/);
    }
  });

  it('works on cels that are not on screen, on both sides', async () => {
    const e = editor([layer('cel-2'), layer('cel-3')]);
    e.snapshot.timeline = { ...createDefaultAnimationTimeline(), totalFrames: 3, currentFrame: 0, cels: { 0: 'ink', 1: 'cel-2', 2: 'cel-3' } };
    expect(await e.error({ layerId: 'cel-2', targetLayerId: 'cel-3' })).toBe('');
    expect(e.snapshot.timeline.currentFrame).toBe(0);
    expect(e.snapshot.activeLayerId).toBe('ink');
  });

  it('is one undo step', async () => {
    const e = editor();
    await e.call(pixels);
    const undone = await dispatchMcpTool(e.ctx, 'agent_undo', { expectedRevision: await e.revision() }, e.adapter);
    expect(undone.isError).toBeFalsy();
    expect(e.undoTo).toHaveBeenCalledOnce();
    expect(e.undoTo.mock.calls[0].slice(0, 2)).toEqual(['doc-1', 1]);
  });

  it('says when nothing was copied and records nothing', async () => {
    const e = editor();
    e.copyPixels.mockResolvedValueOnce({ modified: false, dirtyRect: { x: 0, y: 0, width: 0, height: 0 } });
    const before = await e.revision();
    const res = await e.call(pixels);
    expect(res.structuredContent).toMatchObject({ modified: false, targetLayerId: 'ink', revision: before });
    expect(JSON.stringify(res.content)).toContain('Nothing was changed.');
    expect(e.adapter.afterAgentEdit).not.toHaveBeenCalled();
  });

  it('says that an empty region changed nothing', async () => {
    const e = editor();
    e.copyPixels.mockRejectedValueOnce(new Error('The region is empty: it covers nothing on the canvas.'));
    expect(await e.error(pixels)).toMatch(/region is empty.*Nothing was changed\./);
  });

  it('stops when access is turned off before the write', async () => {
    let revoked = false;
    const e = editor([], { isRevoked: () => revoked });
    let wrote = false;
    e.copyPixels.mockImplementationOnce(async (_docId, _request, stillAllowed) => {
      revoked = true;
      await stillAllowed();
      wrote = true;
      return { modified: true, dirtyRect: { x: 0, y: 0, width: 1, height: 1 } };
    });
    expect(await e.error(pixels)).toMatch(/turned off/);
    expect(wrote).toBe(false);
  });

  it.each([
    ['the document changed', (e: ReturnType<typeof editor>) => e.bump(), /changed meanwhile/],
    ['the artist locked the target', (e: ReturnType<typeof editor>) => { e.snapshot.layers[1].locked = true; }, /locked/],
  ])('stops when %s while the region was selected', async (_name, meanwhile, message) => {
    const e = editor();
    let wrote = false;
    e.copyPixels.mockImplementationOnce(async (_docId, _request, stillAllowed) => {
      meanwhile(e);
      await stillAllowed();
      wrote = true;
      return { modified: true, dirtyRect: { x: 0, y: 0, width: 1, height: 1 } };
    });
    expect(await e.error(pixels)).toMatch(message);
    expect(wrote).toBe(false);
  });
});

describe('layer_copy_region between vector layers', () => {
  it('copies the whole strokes that touch the area, moved and with new IDs', async () => {
    const e = editor();
    const res = await e.call({ ...strokes, region: rectangle(5, 5, 20, 20), dx: 100, dy: 50 });
    // The face's outline is far off, but its fill covers the area.
    expect(added(e).map((s) => s.color)).toHaveLength(2);
    const eye = added(e)[0];
    expect(eye).toMatchObject({ id: '', layerId: 'hair', bounds: { minX: 108, minY: 58, maxX: 132, maxY: 62 } });
    expect(eye.knots.map((k) => [k.x, k.y])).toEqual([[110, 60], [130, 60]]);
    expect(e.commit).toHaveBeenCalledExactlyOnceWith('doc-1', 'hair', expect.anything(), 'Agent: copy area');
    expect(res.structuredContent).toMatchObject({ targetLayerId: 'hair', modified: true, x: 98, y: 48 });
    expect(e.copyPixels).not.toHaveBeenCalled();
    expect(STROKES[0].knots[0].x).toBe(10);
  });

  it('takes every stroke for the whole layer, but not deleted ones', async () => {
    for (const region of [undefined, { shape: 'layer_pixels' }]) {
      const e = editor();
      await e.call({ ...strokes, region });
      expect(added(e)).toHaveLength(3);
    }
  });

  it('measures a polygon, expand and invert against the painted width', async () => {
    const cases: [Record<string, unknown>, number][] = [
      // 3 px above the eye's centre line: half its width is 2.
      [rectangle(10, 100, 10, 10), 1],
      [rectangle(10, 13, 10, 10), 1],
      [rectangle(10, 13, 10, 10, { expand: 2 }), 2],
      [{ shape: 'polygon', points: [[290, 290], [350, 290], [350, 320], [290, 320]] }, 2],
      // Outside everything but the face and the mouth.
      [rectangle(0, 0, 200, 200, { invert: true }), 2],
    ];
    for (const [region, count] of cases) {
      const e = editor();
      await e.call({ ...strokes, region });
      expect(added(e), JSON.stringify(region)).toHaveLength(count);
    }
  });

  it('commits nothing when the area is empty or the strokes leave the canvas', async () => {
    for (const args of [
      { ...strokes, region: { shape: 'layer_pixels', invert: true } },
      { ...strokes, dx: 5000 },
      { ...strokes, dy: -5000 },
    ]) {
      const e = editor();
      const res = await e.call(args);
      expect(res.structuredContent).toMatchObject({ modified: false });
      expect(e.commit).not.toHaveBeenCalled();
    }
  });

  it('refuses what whole strokes cannot do', async () => {
    const e = editor();
    for (const extra of [
      { region: { shape: 'magic_wand', x: 1, y: 1 } },
      { region: rectangle(0, 0, 5, 5, { feather: 1 }) },
      { mode: 'replace' },
    ]) {
      expect(await e.error({ ...strokes, ...extra })).toMatch(/copied whole/);
    }
    expect(await e.error({ layerId: 'art', targetLayerId: 'hair' })).toMatch(/line_trace/);
    expect(e.commit).not.toHaveBeenCalled();
    expect(e.copyPixels).not.toHaveBeenCalled();
  });

  it('copies vector strokes onto a raster layer as pixels', async () => {
    const e = editor();
    await e.call({ layerId: 'lines', targetLayerId: 'ink' });
    expect(e.copyPixels).toHaveBeenCalledOnce();
    expect(e.commit).not.toHaveBeenCalled();
  });

  it('keeps the protections of the target', async () => {
    for (const extra of [{ locked: true }, { visible: false }]) {
      const e = editor();
      Object.assign(e.snapshot.layers[3], extra);
      expect(await e.error(strokes)).toMatch(/locked|hidden/);
      expect(e.commit).not.toHaveBeenCalled();
    }
  });

  it('stops when the document changed meanwhile', async () => {
    const e = editor();
    const read = e.adapter.getHistoryKey;
    let keys = 0;
    // The sixth look is the commit guard's check: the live view's two, this file's, the dispatcher's and
    // the guard's come first.
    e.adapter.getHistoryKey = async (docId) => {
      if (++keys === 6) e.bump();
      return read(docId);
    };
    expect(await e.error(strokes)).toMatch(/changed meanwhile/);
    expect(e.commit).not.toHaveBeenCalled();
  });
});
